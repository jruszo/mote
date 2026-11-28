# Memory usage on long-running tasks

Status: review findings plus the P0 fixes on branch `perf/memory-p0`.
The benchmark that measures the effect, and its results, are at the end.

## Why memory grows on long tasks

Two effects stack:

1. **Retention.** The canonical transcript is never trimmed, and it is held
   in several representations at once (agent runtime state, core
   `ConversationStore`, compaction state, VS Code `ClineMessage[]`, the
   webview's parsed copy).
2. **Churn.** The full history is cloned or serialized per event, per turn
   and per iteration. V8 and JavaScriptCore rarely return heap to the OS,
   so resident memory follows the allocation high-water mark, not the
   steady state.

The benchmark below shows churn is the dominant problem: live (reachable)
memory grows by ~32 MB over a 200-turn run, while the process footprint
reaches ~790 MB.

## Findings

### P0: high impact, local changes

1. **Every runtime event cloned the whole transcript.**
   `AgentRuntime.snapshot()` (`sdk/packages/agents/src/agent-runtime.ts`)
   ran `cloneMessages(this.state.messages)` and is called from ~40 emit
   sites, including `assistant-text-delta`, `assistant-reasoning-delta` and
   `tool-call-delta`. The cost scaled with history size times streamed
   tokens.

2. **The full transcript was rewritten as pretty JSON every iteration.**
   `persistSessionMessages`
   (`sdk/packages/core/src/session/stores/session-manifest-store.ts`)
   built `JSON.stringify(payload, null, 2)` on every primary
   `iteration_end`. Calls were fire-and-forget, so overlapping writes and
   uploads could keep several full payload strings alive at once.

3. **The token-estimate cache never hit.**
   `createTokenEstimator()`
   (`sdk/packages/core/src/extensions/context/compaction-shared.ts`) keyed a
   `WeakMap` by message object identity, but messages are re-created every
   turn, so every turn re-serialized every message. The compaction pass
   also serialized the entire request once more per turn through
   `estimateRequestInputTokens`.

4. **Oversized tool results were stored twice.**
   For `cache-oversized` tools (MCP, Composio, artifact publishing) the
   canonical message keeps the full output, and the orchestrator also put a
   YAML copy of it into the 16 MB-per-session `ToolResultCache`.

5. **VS Code rebuilt and serialized the entire extension state for every
   streamed chunk.** `SdkSessionEventCoordinator` posted the full
   `ExtensionState` (including every `clineMessage`) whenever an event
   produced messages, including partial streaming deltas that the webview
   already receives through the partial-message stream.

Found while measuring (not in the original review, but the largest churn
source in the benchmark):

6. **Object tool outputs were re-serialized on every transcript
   conversion.** `toPersistedToolResultContent`
   (`sdk/packages/core/src/session/persisted-tool-result-content.ts`) ran
   `JSON.stringify(output)` for each object-shaped tool result every time
   the transcript was converted to the core message shape, which happens on
   every `message-added` (for the whole history) and twice per model turn.

7. **Every oversized tool result was re-truncated on every request.**
   `MessageBuilder.buildForApi` cut each oversized result into a fresh
   middle-truncated copy on every turn, for the whole history.

### P1: structural follow-ups

- **Append-only transcript persistence.** After the P0 changes, rewriting
  the full `messages.json` per iteration is the largest remaining cost
  (about 70% of the remaining wall time and ~150 MB of footprint in the
  benchmark). A JSONL transcript would make each write proportional to the
  new messages. This changes the on-disk format several clients read, so
  it needs its own change.
- **One transcript, many copies.** The orchestrator rebuilds the
  `ConversationStore` mirror from the full snapshot on every
  `message-added`. Sync incrementally, or keep a single store.
- **Compaction is projection-only.** The canonical prefix stays in memory
  forever, and each turn re-hashes the compacted prefix (SHA-256 over JSON)
  and deep-copies it with `JSON.parse(JSON.stringify(...))`
  (`session/models/session-compaction.ts`). Evict the compacted prefix to
  disk and keep a rolling per-index hash.
- **Hook proxies ship full snapshots for non-streaming events.**
  `hub-client-contributions.ts` already skips streaming events (#14091), but
  `message-added`, `tool-*` and `turn-*` still serialize the full snapshot
  over IPC. Send messages only to hooks that need them.
- **The LLM gateway serializes the whole request per call**
  (`llms/src/providers/gateway.ts`, `estimateRequestInputTokens`).
- **Idle teammates keep full histories.** `SessionRuntime`s in the team
  `agents` map stay resident after their task ends.
- **Smaller items.** Base64 images remain in history forever;
  `cloud/hub-client.ts` `structuredClone`s every snapshot.

### Decision needed: full tool output in the canonical transcript

The canonical transcript intentionally keeps full tool output
(`session-runtime-result-cache.test.ts` asserts it). Executors already cap
built-in tool output at 48k characters, but MCP and other `cache-oversized`
tools are unbounded. Storing only the model-facing preview plus the
recovery URI would bound live memory, at the cost of losing the full output
in UI history and persisted sessions. This was left unchanged.

### Already in good shape

- Executors cap command, search and read output at 48k characters.
- `ToolResultCache` is size-bounded and evicts idle entries.
- The CLI TUI keeps at most 500 transcript entries.
- The hub event log is capped at 64 MB / 200k rows.
- `session_snapshot` events omit the transcript.
- Team run records are truncated before they are kept.

## Changes on this branch

| # | Change | Where |
|---|--------|-------|
| 1 | `snapshot.messages` is a lazy, memoized getter over a point-in-time copy of the message list (shared until the list changes). Events whose listeners never read it, which includes every streaming delta in practice, no longer clone the transcript. Readers still get an isolated copy. Also removed a redundant double clone in `prepareTurn`. | `agents/src/agent-runtime.ts` |
| 2 | Message persistence is coalesced per session: one write and upload in flight, later requests replace the pending payload, and each promise settles once a write with its messages or newer ones has finished. The file is written without indentation. The write stays synchronous so in-process readers never see a partial file. | `core/src/session/stores/session-manifest-store.ts` |
| 3 | The token estimator also caches by message id plus a structural fingerprint (lengths and sampled characters, no string copies), so re-created messages hit the cache. Compaction estimates the request as overhead plus memoized per-message costs instead of serializing the whole request. | `core/src/extensions/context/compaction-shared.ts`, `compaction.ts` |
| 4 | `ToolResultCache.storeLazy` keeps a renderer over the output already retained by the transcript; the YAML recovery copy is built only when a model reads the cache URI. | `core/src/session/services/tool-result-cache.ts`, `session-runtime-orchestrator.ts` |
| 5 | Partial-only streaming updates no longer trigger a full extension-state post; the partial-message stream carries them, and the next non-partial message or turn end posts the authoritative state. | `apps/vscode/src/sdk/sdk-session-event-coordinator.ts` |
| 6 | Object tool outputs are serialized once per output object (`WeakMap`); the shared string is the one the `ConversationStore` already retains. | `core/src/session/persisted-tool-result-content.ts` |
| 7 | Middle-truncation of oversized results is memoized by source string and limit, bounded to 32M source characters, and cleared on conversation reset. | `core/src/session/services/message-builder.ts` |

## Measuring

`sdk/packages/core/scripts/memory-benchmark.ts` drives a real
`SessionRuntime` (core orchestrator plus the `@cline/agents` runtime) with
a scripted in-memory model: no provider, no network. Every turn streams
text deltas, calls one `cache-oversized` tool returning a 30k-character
result, and persists the transcript through the real
`SessionManifestStore`, as the local host does on every `iteration_end`.
Basic auto-compaction is enabled so per-turn token estimation runs, but no
model limit is set, so it never compacts and the transcript grows for the
whole run.

Each run executes in a fresh child process. Under Bun, memory comes from
the allocator (`bun:jsc` `memoryUsage()`), which includes string storage
and tracks the true peak. "Live heap growth" is reachable memory after a
full GC, minus the pre-run baseline.

```sh
cd sdk/packages/core
bun run build:sdk                      # from the repo root, after SDK changes
bun scripts/memory-benchmark.ts --label before --out /tmp/before.json
bun scripts/memory-benchmark.ts --label after --out /tmp/after.json
bun scripts/memory-benchmark.ts --compare /tmp/before.json /tmp/after.json
```

Options: `--turns` (200), `--deltas` per turn (150), `--delta-chars` (24),
`--tool-chars` (30000), `--runs` (3, median reported), `--no-persist` to
isolate persistence cost.

## Results

Bun 1.4.2, Linux x86_64, default options (200 turns, 150 deltas per turn,
30k-character tool results, 3 runs, median). "Before" is `main` at
`cbc7d1419`.

| Metric | Before | After | Change |
|---|---:|---:|---:|
| Wall time | 8919 ms | 2040 ms | -77.1% |
| Peak memory in use | 791.5 MB | 464.2 MB | -41.4% |
| Peak RSS | 761.6 MB | 464.2 MB | -39.0% |
| Allocator footprint after GC | 681.5 MB | 442.0 MB | -35.1% |
| Live heap growth after GC | 31.9 MB | 33.6 MB | +5.3% |
| Early turn time | 7.0 ms | 3.0 ms | -57.1% |
| Late turn time | 81.2 ms | 17.7 ms | -78.2% |
| Persisted transcript | 7.05 MB | 6.97 MB | -1.1% |

- **Turn cost.** Late turns were 11.6× slower than early ones before and
  5.9× after. The remaining growth is mostly the full-file persistence
  rewrite: with `--no-persist` the same run takes ~0.6 s and peaks at
  ~326 MB, about 120 MB above the process baseline.
- **Live growth.** The +1.7 MB is the truncation memo (one cut copy per
  oversized result). It is bounded and reset with the conversation.
- **File size.** The transcript barely shrinks because tool output strings
  dominate it; dropping indentation matters more for transcripts with many
  small messages.
