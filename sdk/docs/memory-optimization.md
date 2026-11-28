# Memory usage on long-running tasks

Status: review findings, the P0 fixes, append-only JSONL transcript
persistence, and a windowed transcript that keeps only the active context in
memory (change 12, design in [`windowed-transcript.md`](windowed-transcript.md)),
on branch `perf/memory-p0`. The benchmark that measures the effect, and its
results, are at the end.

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

- ~~**Append-only transcript persistence.**~~ Done (change 8 below). After
  the P0 changes, rewriting the full `messages.json` per iteration was the
  largest remaining cost: about 60% of the remaining wall time and ~140 MB
  of footprint in the benchmark.
- **Remote artifact uploads still send the whole file.** When a session
  has remote blob storage configured, each write reads the full JSONL file
  back and uploads it. Uploading only the new records (append or multipart)
  would remove that cost for enterprise sessions.
- **One transcript, many copies.** Partly done (change 9): the
  `ConversationStore` sync no longer deep-clones and re-converts the
  transcript, but it still rebuilds the store's array on every
  `message-added`. Sync incrementally, or keep a single store.
- ~~**`buildForApi` runs twice per turn.**~~ Done (change 10): the
  `beforeModel` bridge reuses the `prepareTurn` bridge's build when nothing
  changed the request in between.
- **Two transcript representations.** The agents runtime keeps raw tool
  outputs; Core's `ConversationStore` keeps the persisted form, which for
  object outputs (MCP results) is a JSON string. A heap snapshot shows each
  object output held twice (raw + JSON), plus an 8k truncated copy and a 2k
  budget cut (bounded memos): about 2.3× the output size. Removing the
  duplicate means one canonical representation.
- ~~**Request copies per turn.**~~ Done (change 11): requests share frozen
  transcript messages instead of copying the transcript twice per turn.
- ~~**Compaction is projection-only.**~~ Done (change 12): a compaction
  replaces the in-memory transcript and is recorded in the JSONL file; the
  replaced history lives only on disk. The sidecar, its prefix hashing and
  its deep copies are gone.
- **Run results keep every tool output.** `AgentResult.toolCalls` records
  each tool call of a run with its full output
  (`SessionRuntime.currentRunToolCalls`). With the windowed transcript this
  is the largest remaining growth on long autonomous runs: about 121 MB of
  the 258 MB live growth at 2,000 tool calls (the raw output, plus its JSON
  copy whose memo is keyed by the output). Automation results, hub replies
  and cron reports ship these outputs, so bounding them is a contract
  change.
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
| 8 | Transcripts are JSONL (`<id>.messages.jsonl`), replacing the single-document `messages.json`: a header line, one record per message, and `system_prompt` records (last wins). Each write appends only new messages. When an existing message changed or the list shrank (rewind, metadata merged into a turn), the file is truncated after the last unchanged message and the rest re-appended. The first write in a process, or a write after the file changed size behind the writer, rewrites the whole file. | `shared/src/session/messages-file.ts`, `core/src/session/stores/jsonl-transcript-writer.ts`, `session-manifest-store.ts`, readers in core, CLI and desktop |
| 9 | Per-turn work over the whole history (see below). | `agents/src/agent-runtime.ts`, `core/src/runtime/orchestration/session-runtime-orchestrator.ts`, `runtime/config/agent-message-codec.ts`, `session/services/message-builder.ts`, `session/stores/jsonl-transcript-writer.ts`, `extensions/context/compaction.ts` |
| 12 | Windowed transcript: a compaction replaces the in-memory transcript (`replaceTranscript`) and is appended to the JSONL file as a `compaction` record plus the compacted messages. The file keeps the full history (`history` view) and the session holds only its active context (`active` view); resume, restart and fork seed sessions with the active context; manual `/compact` compacts the current context. The compaction sidecar is removed. See [`windowed-transcript.md`](windowed-transcript.md). | `shared/src/session/messages-file.ts`, `agents/src/agent-runtime.ts`, `core/src/session/stores/jsonl-transcript-writer.ts`, `session-manifest-store.ts`, `runtime/orchestration/session-runtime-orchestrator.ts`, `runtime/host/local-runtime-host.ts`, hub handlers, CLI, VS Code and desktop clients |

### Transcript format (change 8)

- **Codec.** `parseMessagesFile` and the `serialize*` helpers in
  `@cline/shared` are the only reader and writer of the format. Every
  consumer uses them: core history and resume, hub notifications, the
  desktop sidecar, the CLI live tests, and `scripts/compact-session.ts`.
  Unparseable lines are skipped, so an interrupted append loses at most its
  last record.
- **No legacy format.** mote is a fresh fork, so the old
  `<id>.messages.json` document is neither read nor written. A session
  directory holding only an old file shows no history.
- **Change detection.** Messages are compared by a structural fingerprint:
  shape, keys, all lengths and numbers, plus 16 sampled characters per
  string. An in-place edit that keeps every length and touches no sampled
  character would not be rewritten. Messages are not edited that way in
  practice.
- **Remote uploads.** The uploaded object is the JSONL file itself, stored
  under the `messages.jsonl` key. Its contents are read from disk only when
  the uploader asks for them.

### Per-turn history work (change 9)

A CPU profile of a 600-turn run (`bun --cpu-prof --cpu-prof-md`) after
change 8 showed every turn walking the whole history several times:

- the transcript writer fingerprinting every message (17%);
- the token estimator fingerprinting every message (15%);
- `Buffer.byteLength` over every string in the budget pass (12%);
- `cloneMessages` plus re-conversion on each `message-added` (7–10%).

Each pass saw objects rebuilt that turn, so no identity cache could hit.
Fixes:

- **Shared transcript reads.** `readSnapshotMessagesShared` (agents) gives
  the orchestrator the snapshot's uncloned message list.
  `resolveRequestMessageOrigin` maps each model-request copy back to the
  transcript message it was copied from. Core converts through
  `sharedAgentMessageToMessageWithMetadata`, memoized per runtime message
  (runtime messages are never mutated once in the transcript). As a result,
  the `ConversationStore` sync and the `prepareTurn` bridge hand out the
  same objects turn after turn. That re-enables `MessageBuilder`'s
  incremental reindex, and the token estimator's identity cache hits for
  the canonical transcript.
- **Copy-on-write budget truncation.** When the history exceeds the
  request text budget (always, in a long session), `truncateToTotalTextBudget`
  used to clone every message and block. It now copies only the ones it
  cuts, so untouched history keeps its identity.
- **Byte-exact cuts.** `truncateMiddleToBytes` tries the widest possible
  cut first, which is the answer for single-byte text, before binary
  searching. Results are memoized by source string, target and marker
  (bounded to 16M source characters).
- **Writer identity skip.** The JSONL writer reuses a message's stored
  fingerprint when the same object is passed again at the same index.
- **Compaction diagnostics.** The debug payload serialized the whole
  request (`JSON.stringify(apiMessages)` plus per-tool-result sizes) on
  every turn. Logger arguments are built even when debug output is
  filtered, so with a configured logger (all real hosts) that was a
  full-history serialization per turn. The benchmark has no logger, so
  this saving is not in its numbers. These fields are now computed only on
  turns that compact.
- **Tried and dropped.** A UTF-8 byte-length cache keyed by string gave no
  measurable speedup and pinned ~110 MB of strings at 1,000 turns (peak
  +228 MB), so it was removed.

### One build per turn and stable projections (change 10)

- **One provider-request build per turn.** The `prepareTurn` bridge builds
  `apiMessages` for compaction and records the request it came from. The
  `beforeModel` bridge reuses that build when compaction returned no
  messages, no hook returned messages, and the request is unchanged: same
  array, same elements, and each element still shallow-equal to the
  transcript message it was copied from (or to a snapshot taken at build
  time). Real hosts always install a `beforeModel` hook (checkpoints), so a
  plain "no hooks" condition would never apply. A hook that edits the
  request in place, or a compaction, falls back to a fresh build. Before
  landing, a verification mode compared the reused request with a fresh
  build on every model call of the benchmark and the core and CLI suites:
  no differences.
- **Stable projections.** `MessageBuilder` reuses the previous turn's
  projection of an unchanged block or message (truncated tool results,
  recovery previews) instead of rebuilding an equal object. The request
  conversion is memoized per projected message, and per-message text byte
  counts are cached by message identity.
- **Cheaper bookkeeping.** `ConversationStore.replaceMessages` skips its
  id-map reinsertion pass when there are no display-only entries.
  `addMissingToolResults` stops copying the blocks of messages without tool
  results. The request-unchanged check allocates nothing.
- **Heap snapshot option.** `--heap-snapshot <file>` (with `--single`)
  writes a V8-format snapshot after the run, which can be opened in Chrome
  DevTools.

### Shared, frozen request messages (change 11)

The agents runtime used to copy the whole transcript, one level deep, for
every model request and again when a `beforeModel` hook returned messages
(Core's always does). It now freezes transcript messages one level deep
(message, content array, parts, metadata, model info, metrics) when they
become visible, and requests share them:

- `AgentModelRequest.messages` and the `prepareTurn` context carry the
  transcript's own frozen messages.
- Messages returned by hooks or `prepareTurn` are used as-is when frozen.
  Unfrozen ones (a hook's own objects) are copied once and frozen, so the
  hook keeps ownership of what it returned.
- **Contract change:** hooks and `prepareTurn` change the request by
  returning new messages. An in-place edit now throws a `TypeError`;
  previously it silently changed only that request's copy. Nothing in the
  monorepo edited request messages in place. The shared types and the
  plugin and hook docs say so.
- Core's request-unchanged check is now identity-only (same array, same
  frozen elements). The origin tracking (`resolveRequestMessageOrigin`)
  and the shallow comparison added for change 10 are gone.
- Snapshots still hand readers a mutable copy (`snapshot.messages`, on
  first read).

A/B against change 10, alternating runs of each version (1,000 turns, four
runs each):

| Metric | Change 10 | Change 11 | Change |
|---|---:|---:|---:|
| Peak memory in use | 612–623 MB | 557–559 MB | -10% |
| Allocator footprint after GC | 574–588 MB | 513–540 MB | -9% |
| Live heap growth after GC | 162–166 MB | 158 MB | -4% |
| Wall time | 11.9–12.1 s | 10.5–13.0 s | no change (noise) |

At 2,000 turns (two alternating runs each): peak 1385 and 1422 MB → 1327
and 1338 MB (about -5%), wall time 72.2 and 87.1 s → 67.1 and 82.7 s (about
-6%), live growth 302–312 MB → 302–304 MB. The relative gain is smaller
because retained memory is a larger share of the peak at that size. At
200 turns: 406 ms and 293 MB peak (change 10: 437 ms, 297 MB).

An earlier experiment that skipped request copies entirely (unsafe)
measured -14% peak at 1,000 turns, so this captures most of the available
gain.

One run of a separate 3-run 2,000-turn batch
(`benchmarks/memory-2000turns-cow.json`) peaked at 2,919 MB, against
1,362–1,414 MB for the others. The four alternating runs above did not
reproduce it, and its cause is not known. Treat single-run peaks at this
size with caution.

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
`cbc7d1419`. "P0" is changes 1–7 (commit `0e1cea5cf`). "JSONL" adds
change 8. Raw results are in `sdk/docs/benchmarks/`.

| Metric | Before | P0 | JSONL | JSONL vs before |
|---|---:|---:|---:|---:|
| Wall time | 8919 ms | 2040 ms | 770 ms | -91.4% |
| Peak memory in use | 791.5 MB | 464.2 MB | 326.5 MB | -58.7% |
| Peak RSS | 761.6 MB | 464.2 MB | 326.5 MB | -57.1% |
| Allocator footprint after GC | 681.5 MB | 442.0 MB | 316.9 MB | -53.5% |
| Live heap growth after GC | 31.9 MB | 33.6 MB | 33.5 MB | +5.0% |
| Early turn time | 7.0 ms | 3.0 ms | 2.4 ms | -65.7% |
| Late turn time | 81.2 ms | 17.7 ms | 5.9 ms | -92.7% |
| Persisted transcript | 7.05 MB | 6.97 MB | 6.99 MB | -0.9% |

- **Turn cost.** Late turns were 11.6× slower than early ones before, 5.9×
  after P0, and 2.5× with JSONL. The JSONL run now matches the
  `--no-persist` run (~0.6–0.8 s, ~326 MB peak), so persistence is no
  longer a measurable cost. What remains is the transcript itself and
  per-turn request building.
- **Live growth.** The +1.6 MB is the truncation memo (one cut copy per
  oversized result). It is bounded and reset with the conversation.
- **File size.** The transcript barely shrinks because tool output strings
  dominate it. The benchmark checks that the persisted file round-trips to
  the full transcript.

### Long run: 10× (2,000 turns, 4,000 messages, ~70 MB transcript)

Same options with `--turns 2000`, run against each version's code in its
own worktree. "Original" is one run (it takes 16 minutes); P0 and JSONL are
the median of 3. Raw results: `benchmarks/memory-2000turns-*.json`.

| Metric | Original | P0 | JSONL | JSONL vs original |
|---|---:|---:|---:|---:|
| Wall time | 977.6 s | 314.1 s | 161.1 s | -83.5% |
| Peak memory in use | 2375 MB | 2546 MB | 1540 MB | -35.2% |
| Peak RSS | 2103 MB | 2491 MB | 1530 MB | -27.2% |
| Allocator footprint after GC | 1618 MB | 2025 MB | 1327 MB | -18.0% |
| Live heap growth after GC | 230 MB | 252 MB | 264 MB | +14.8% |
| Early turn time | 42.8 ms | 9.9 ms | 3.8 ms | -91.1% |
| Late turn time | 1018.7 ms | 328.7 ms | 174.7 ms | -82.9% |

- **Persistence is free at this scale too.** The JSONL run with
  `--no-persist` takes 164 s and peaks at 1552 MB, the same as with
  persistence on.
- **P0 alone does not lower peak memory on long runs.** It cuts wall time
  by two thirds, but its full-file rewrites then happen three times as
  often per second. Together with its caches, peak memory ends up 7%
  above the original. JSONL removes the rewrites; that is where the
  long-run memory win comes from.
- **Live growth is higher.** The extra ~34 MB is the caches (truncation
  memo, serialized tool outputs, token estimates). They scale with the
  transcript and are bounded.
- **What remained was quadratic in-memory work.** Late turns were still
  46× slower than early ones. Change 9 below addresses the hot spots.

#### After change 9 (per-turn history work)

Median of 3. Raw results: `benchmarks/memory-2000turns-perturn.json`
and `benchmarks/memory-perturn.json`.

| Metric (2,000 turns) | Original | JSONL | Change 9 | vs original | vs JSONL |
|---|---:|---:|---:|---:|---:|
| Wall time | 977.6 s | 161.1 s | 102.7 s | -89.5% | -36.3% |
| Peak memory in use | 2375 MB | 1540 MB | 1544 MB | -35.0% | +0.2% |
| Peak RSS | 2103 MB | 1530 MB | 1542 MB | -26.7% | +0.7% |
| Allocator footprint after GC | 1618 MB | 1327 MB | 1185 MB | -26.8% | -10.7% |
| Live heap growth after GC | 230 MB | 264 MB | 295 MB | +28.3% | +11.8% |
| Early turn time | 42.8 ms | 3.8 ms | 3.0 ms | -93.0% | -21.1% |
| Late turn time | 1018.7 ms | 174.7 ms | 108.7 ms | -89.3% | -37.8% |

At the default 200 turns, change 9 takes 605 ms (JSONL 770 ms, original
8,919 ms) with the same 324 MB peak, and late turns drop from 5.9 to 3.8 ms.

- **Memory.** Peak is unchanged and the post-GC footprint is lower. Live
  growth is ~31 MB higher, mostly the byte-exact truncation memo (bounded)
  and identity-keyed estimates that now persist instead of being rebuilt.
- **What remains.** Late turns are still ~36× slower than early ones. The
  largest piece is the second `buildForApi` pass per turn (see P1), then
  the `ConversationStore` array rebuild and the token estimator on request
  messages that budget truncation re-cuts each turn.

#### After change 10 (one build per turn, stable projections)

Median of 3. Raw results: `benchmarks/memory-2000turns-singlebuild.json`
and `benchmarks/memory-singlebuild.json`.

| Metric (2,000 turns) | Original | Change 9 | Change 10 | vs original | vs change 9 |
|---|---:|---:|---:|---:|---:|
| Wall time | 977.6 s | 102.7 s | 73.2 s | -92.5% | -28.7% |
| Peak memory in use | 2375 MB | 1544 MB | 1372 MB | -42.2% | -11.1% |
| Peak RSS | 2103 MB | 1542 MB | 1372 MB | -34.8% | -11.0% |
| Allocator footprint after GC | 1618 MB | 1185 MB | 1198 MB | -25.9% | +1.1% |
| Live heap growth after GC | 230 MB | 295 MB | 299 MB | +30.2% | +1.4% |
| Early turn time | 42.8 ms | 3.0 ms | 2.1 ms | -95.1% | -30.0% |
| Late turn time | 1018.7 ms | 108.7 ms | 76.3 ms | -92.5% | -29.8% |

At 200 turns: 437 ms (original 8,919 ms), 297 MB peak (original 791 MB),
late turns 2.6 ms (original 81.2 ms).

- **Where memory stands.** Live growth (299 MB) is about five times the
  raw tool output (60 MB). Strings account for about 2.3× of it: each
  30k-character object output is held raw, as JSON, as an 8k truncated copy
  and as a 2k budget cut (see P1, "Two transcript representations"). The
  rest is per-message objects across the runtime and Core representations
  and their caches. Peak memory is set by per-turn garbage on top of that.
  Bun's `--smol` mode made no difference at 1,000 turns, so the peak is not
  a GC-tuning problem. The next memory wins are a single canonical
  transcript and copy-on-write request messages (P1).

#### After change 12 (windowed transcript)

With a 200k-token model limit (`--max-input-tokens 200000`), so
auto-compaction runs. Median of 3. Raw results:
`benchmarks/memory-2000turns-windowed.json` and
`benchmarks/memory-windowed.json`; details and the no-limit control in
[`windowed-transcript.md`](windowed-transcript.md#results).

| Metric (2,000 turns) | Original | Change 11, no limit | Change 12, 200k limit | vs original |
|---|---:|---:|---:|---:|
| Wall time | 977.6 s | 67.1–82.7 s | 2.5 s | -99.7% |
| Peak memory in use | 2375 MB | 1327–1338 MB | 484 MB | -79.6% |
| Allocator footprint after GC | 1618 MB | 1256–1272 MB | 475 MB | -70.6% |
| Late turn time | 1018.7 ms | 70.9–84.4 ms | 1.1 ms | -99.9% |
| Messages in memory | 4000 | 4000 | 56 | |

The session holds 56 messages at the end; the file holds the full
4,000-message history and 58 compaction records. Without a model limit
(no compaction) change 12 measures the same as change 11. The remaining
growth is mostly per-run tool-call records (P1, "Run results keep every
tool output").

