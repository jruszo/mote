# Windowed transcript: keep only the active context in memory

Status: stage 1 done on `perf/memory-p0` (`memory-optimization.md`, change
12). Builds on the JSONL transcript (change 8).

## Problem

Compaction shortens the model request but not the transcript. After a
compaction, the agents runtime and Core's conversation store still hold every
message of the session, and each turn projects the stored compaction state
(`SessionCompactionState`, a sidecar file) over that full history again,
re-hashing the replaced prefix to check it has not changed. Memory therefore
grows with session length (about 1.3 GB at 2,000 turns in the benchmark), even
though the model never sees more than one context window.

## Design

The in-memory transcript **is** the active context: what the next request is
built from. Older history lives only in the JSONL file and is read from disk
when something needs it (scrolling back, export, search, checkpoint restore).

### File format

A compaction appends a marker record followed by the compacted context as
ordinary message records:

```jsonl
{"type":"session","version":1,...}
{"type":"message","message":{...}}        <- history
...
{"type":"compaction","carried":3,"ts":"2026-11-28T10:00:00.000Z"}
{"type":"message","message":{...summary}} <- carried: the compacted context
{"type":"message","message":{...}}        <- carried
{"type":"message","message":{...}}        <- carried
{"type":"message","message":{...}}        <- new messages after compaction
```

- **Active context** = every message record after the last `compaction`
  record (the carried ones included).
- **History** = every message record that is not carried, i.e. the original
  messages in the order they were produced. This is what UIs, export and
  search read, so a session looks the same before and after compaction.
- A file with no `compaction` record is its own active context.
- The separate compaction sidecar (`compaction_path`, `SessionCompactionState`,
  prefix hashes, stale-write guards) is removed. The marker's position in the
  file is the cut, so there is nothing to validate.

### Writer

`JsonlTranscriptWriter` tracks the *active segment* (bytes after the last
marker) instead of the whole file:

- Appends and divergence truncation only ever touch the active segment.
- The first write of a file in a process scans the file for the last marker
  (chunked, without loading the file) and rewrites only what follows it.
- `compact()` first flushes the current active messages (so history holds
  everything said before the cut), then appends the marker and the compacted
  messages, which become the new active segment.
- The first write of a compacted file in a process compares the incoming
  messages with the active segment's records line by line (one read of the
  active segment, never of the history) and appends only what is new.
- If a carried message changes (the transcript was restored to an earlier
  state, for example the auth-retry path), the writer cannot rewrite it in
  place: the history view skips exactly `carried` records. It appends a new
  marker with reason `reset` instead, leaving the old segment as it was. The
  new marker carries as many messages as the old segment held, so nothing
  written as history is lost; restoring to older messages can repeat some of
  them in the history view. The active context is always exact.
- Message fingerprints ignore `undefined`-valued keys, which JSON drops;
  copies made by spreading add them, and counting them made identical
  carried messages look changed.

### Runtime

- `AgentRuntimePrepareTurnResult.replaceTranscript: true` tells the agents
  runtime that the returned messages are the new transcript, not just this
  request's messages. Core's compaction sets it; other `prepareTurn` users keep
  today's request-only behaviour.
- Core's compaction wrapper persists the marker and the compacted messages
  through the host, then returns `replaceTranscript: true`. Core's conversation
  store follows the runtime transcript as it already does.
- Resuming a session reads only the active context from the file (streamed
  line by line, so the whole history is never in memory at once) and seeds the
  runtime with it.
- Manual `/compact` compacts the current active context, not the whole
  history, and appends a marker like automatic compaction does.

### What reads history

| Reader | Reads |
| --- | --- |
| Model requests, compaction, hooks | active context (memory) |
| `getMessages()`, `readLiveSessionMessages` | active context (memory) |
| Resume, restart (mode or provider switch), fork, hub `session.resume` | active context (`view: "active"`) |
| `readSessionMessages`, hub `session.messages`, UIs, export, search | history (file) |
| Edit-and-regenerate and checkpoint lookups (VS Code) | history plus resident messages not persisted yet (`readLiveSessionMessages(id, { view: "history" })`) |
| Checkpoint restore, desktop fork before a run | history (file), as before |

User-run numbering survives compaction because summary messages carry
`userRunSpan`, which checkpoints already rely on.

## API

- `RuntimeHost.readSessionMessages(id, { view })`, hub `session.messages`
  with `view`, `ClineCore.readMessages(id, { view })`.
- `RuntimeHost.readLiveSessionMessages(id, { view })` and
  `ClineCore.readLiveMessages`: active context by default, history with
  unpersisted messages for `view: "history"`.
- `RuntimeHost.applySessionCompaction(id, { messages, systemPrompt })` and hub
  `session.compaction.apply` replace `updateSessionCompactionState`,
  `readSessionCompactionState` and `session.compaction.get/update`.
- `StartSessionInput.initialCompactionState` is gone; seed with the active
  context.
- `SessionCompactionState`, `createSessionCompactionState`,
  `projectSessionCompactionState`, `createCompactionStateAwarePrepareTurn`
  and the `<id>.compaction.json` sidecar are removed (no installed base, no
  compatibility reader).

## Results

`bun scripts/memory-benchmark.ts --max-input-tokens 200000` gives the model a
200k-token input limit, so auto-compaction (basic strategy) runs when the
context fills up and each compaction is recorded in the transcript as the
host does. Median of 3; the no-limit control is the same code without a
limit (median of 2). Raw results: `benchmarks/memory-2000turns-windowed.json`
and `benchmarks/memory-windowed.json`.

| Metric (2,000 turns) | Original | No limit | 200k limit | vs no limit |
|---|---:|---:|---:|---:|
| Wall time | 977.6 s | 72.6–87.3 s | 2.5 s | -97% |
| Peak memory in use | 2375 MB | 1323–1345 MB | 484 MB | -64% |
| Allocator footprint after GC | 1618 MB | 1147–1243 MB | 475 MB | -60% |
| Live heap growth after GC | 230 MB | 302 MB | 258 MB | -15% |
| Late turn time | 1018.7 ms | 90.3 ms | 1.1 ms | -99% |
| Messages in memory | 4000 | 4000 | 56 | |
| Messages in history (file) | 4000 | 4000 | 4000 | |
| Compactions | 0 | 0 | 58 | |

Late turns now cost the same as early ones (1.1 vs 1.7 ms), because each
request is built from the active context only. At 200 turns the context
crosses the limit only a few times (5 compactions, 60 messages in memory):
348 ms and 298 MB peak, against 406 ms and 293 MB without a limit; at that
size the peak is mostly the process baseline (about 200 MB).

**What still grows.** A heap snapshot after the 2,000-turn run shows 121 MB
of the remaining growth is two strings per tool call: each 30k-character
output, raw and as JSON. They are retained by `AgentResult.toolCalls`
(`SessionRuntime.currentRunToolCalls`), which records every tool call of a
run with its full output, and the JSON copy survives because its memo is
keyed by the output object. The benchmark is a single run of 2,000 tool
calls, which is what a long autonomous task looks like; interactive
sessions reset the list each prompt. Bounding it changes what run results
contain (automation results, hub replies and cron reports ship every
output), so it is left for a separate change.

## Limits

- Nothing improves until the first compaction: before it, the whole
  conversation is the context. Sessions whose model has no known input limit
  never compact.
- Large tool outputs inside the active context are still held in full; spilling
  them to disk is a separate change.
- Carried messages are written twice on disk (once in history, once after the
  marker). Compaction is rare, so the extra bytes are small next to the history.

## Stages

1. File format, segment-aware writer, transcript replacement on compaction,
   resume from the active context, manual `/compact` on the current context,
   sidecar removed. Done.
2. UIs fetch older history page by page instead of loading it all.
3. Bound the per-run tool-call records (see "What still grows").
