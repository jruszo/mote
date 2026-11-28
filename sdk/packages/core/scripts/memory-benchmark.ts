#!/usr/bin/env bun
/**
 * Long-run memory benchmark for the agent loop.
 *
 * Drives a real `SessionRuntime` (core orchestrator + `@cline/agents`
 * runtime) with a scripted in-memory model, so no provider or network is
 * involved. Every turn streams text deltas, calls one `cache-oversized` tool
 * that returns a large result, and persists the transcript through the real
 * `SessionManifestStore` the way the local runtime host does on every
 * `iteration_end`. Auto-compaction is enabled with the basic strategy so the
 * per-turn token estimation runs. By default no model limit is configured, so
 * it never actually compacts: the transcript grows for the whole run, which
 * is the long-task case this benchmark exists for. With `--max-input-tokens`
 * the model has that input limit, compaction runs whenever the context fills
 * up, and each compaction is recorded in the transcript as the host does.
 *
 * Usage (from sdk/packages/core, after `bun run build:sdk`):
 *   bun scripts/memory-benchmark.ts [options]
 *   bun scripts/memory-benchmark.ts --compare before.json after.json
 *
 * Options:
 *   --turns <n>         Model turns per run (default 200)
 *   --deltas <n>        Text deltas streamed per turn (default 150)
 *   --delta-chars <n>   Characters per text delta (default 24)
 *   --tool-chars <n>    Characters per tool result (default 30000)
 *   --no-persist        Skip per-iteration transcript persistence
 *   --max-input-tokens <n>
 *                       Give the model this input limit so auto-compaction
 *                       runs (default: no limit, never compacts)
 *   --runs <n>          Isolated runs; the median is reported (default 3)
 *   --label <text>      Label stored in the result (default "run")
 *   --out <file>        Write the JSON result to this file
 *   --heap-snapshot <file>
 *                       With --single, write a V8-format heap snapshot taken
 *                       after the run (session still alive, after a full GC);
 *                       open it in Chrome DevTools > Memory.
 *
 * Each run happens in a fresh child process so heaps do not leak between
 * runs. Under Bun, memory figures come from the allocator (`bun:jsc`
 * `memoryUsage()`), which includes string storage outside the JS heap and
 * tracks the true peak; under Node they come from `process.memoryUsage()`
 * sampled every few streamed deltas. "Retained" is measured after a forced
 * full GC.
 */

import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createAgentRuntime } from "@cline/agents";
import type { AgentModel, AgentModelEvent } from "@cline/shared";
import { createTool, parseMessagesFile } from "@cline/shared";
import { createContextCompactionPrepareTurn } from "../src/extensions/context/compaction";
import { SessionRuntime } from "../src/runtime/orchestration/session-runtime-orchestrator";
import type { SessionRow } from "../src/session/models/session-row";
import { SessionManifestStore } from "../src/session/stores/session-manifest-store";
import type { SessionPersistenceAdapter } from "../src/types/session";

interface BenchmarkOptions {
	turns: number;
	deltas: number;
	deltaChars: number;
	toolChars: number;
	/** Persist the transcript on every iteration, as the local host does. */
	persist: boolean;
	/** Write a heap snapshot here after the run (Bun only). */
	heapSnapshotPath?: string;
	/** Model input limit; set to make auto-compaction run. */
	maxInputTokens?: number;
}

interface RunMetrics {
	wallMs: number;
	peakHeapUsedMB: number;
	peakRssMB: number;
	retainedHeapMB: number;
	/** Live (reachable) heap after a full GC, minus the pre-run baseline. */
	liveGrowthMB: number;
	baselineHeapMB: number;
	/** Average wall time of the first and last 10% of turns. */
	earlyTurnMs: number;
	lateTurnMs: number;
	/** Heap used at the end of each 10% of the run, in MB. */
	heapCurveMB: number[];
	persistedFileBytes: number;
	/** Messages held in memory at the end (the active context). */
	transcriptMessages: number;
	/** Messages in the persisted history. */
	historyMessages: number;
	/** Compaction records in the persisted transcript. */
	compactions: number;
}

interface BenchmarkResult {
	label: string;
	runtime: string;
	options: BenchmarkOptions;
	runs: RunMetrics[];
	median: RunMetrics;
}

const MB = 1024 * 1024;

function mb(bytes: number): number {
	return Math.round((bytes / MB) * 10) / 10;
}

interface AllocatorUsage {
	current: number;
	peak: number;
}

const jsc = (() => {
	try {
		return createRequire(import.meta.url)("bun:jsc") as {
			memoryUsage: () => AllocatorUsage;
			heapStats: () => { heapSize: number; extraMemorySize: number };
		};
	} catch {
		return undefined;
	}
})();

/** Bytes currently in use: allocator bytes under Bun, JS heap under Node. */
function memoryInUse(): number {
	return jsc ? jsc.memoryUsage().current : process.memoryUsage().heapUsed;
}

/** Bytes reachable after GC: JS heap plus engine-tracked string storage. */
function liveBytes(): number {
	if (!jsc) return process.memoryUsage().heapUsed;
	const stats = jsc.heapStats();
	return stats.heapSize + stats.extraMemorySize;
}

function forceGc(): void {
	const bun = (globalThis as { Bun?: { gc?: (sync: boolean) => void } }).Bun;
	if (bun?.gc) {
		bun.gc(true);
		return;
	}
	(globalThis as { gc?: () => void }).gc?.();
}

function makeReport(page: number, chars: number): string {
	// Distinct text per page so the engine cannot share one string.
	const line = `page ${page}: row data for the long-task memory benchmark | `;
	const lines: string[] = [];
	let length = 0;
	let row = 0;
	while (length < chars) {
		const text = `${row++} ${line}${page * 7919 + row}\n`;
		lines.push(text);
		length += text.length;
	}
	return lines.join("").slice(0, chars);
}

async function runOnce(options: BenchmarkOptions): Promise<RunMetrics> {
	const root = await mkdtemp(join(tmpdir(), "mote-memory-benchmark-"));
	const sessionId = "memory-benchmark";
	const messagesPath = join(root, `${sessionId}.messages.jsonl`);
	const row = {
		sessionId,
		source: "cli",
		status: "running",
		startedAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		messagesPath,
	} as unknown as SessionRow;
	const adapter = {
		ensureSessionsDir: () => root,
		getSession: async () => row,
		upsertSession: async () => {},
	} as unknown as SessionPersistenceAdapter;
	const store = new SessionManifestStore(adapter);

	let peakHeap = 0;
	let peakRss = 0;
	const sample = (): void => {
		const inUse = memoryInUse();
		if (inUse > peakHeap) peakHeap = inUse;
		const rss = process.memoryUsage.rss();
		if (rss > peakRss) peakRss = rss;
	};

	const deltaText = "x".repeat(Math.max(1, options.deltaChars - 1));
	const turnDurations: number[] = [];
	const heapCurve: number[] = [];
	const curveEvery = Math.max(1, Math.floor(options.turns / 10));
	let turnStartedAt = performance.now();
	let modelCalls = 0;

	const model: AgentModel = {
		async stream() {
			const call = modelCalls++;
			if (call > 0) {
				turnDurations.push(performance.now() - turnStartedAt);
				if (call % curveEvery === 0) {
					heapCurve.push(mb(memoryInUse()));
				}
			}
			turnStartedAt = performance.now();
			const isLast = call >= options.turns - 1;
			return (async function* (): AsyncIterable<AgentModelEvent> {
				for (let i = 0; i < options.deltas; i++) {
					yield { type: "text-delta", text: `${deltaText}${i % 10}` };
					if (i % 10 === 0) sample();
				}
				yield {
					type: "usage",
					usage: { inputTokens: 1000 + call * 50, outputTokens: 200 },
				};
				if (isLast) {
					yield { type: "finish", reason: "stop" };
					return;
				}
				yield {
					type: "tool-call-delta",
					toolCallId: `call_${call}`,
					toolName: "fetch_report",
					inputText: JSON.stringify({ page: call }),
				};
				yield { type: "finish", reason: "tool-calls" };
			})();
		},
	};

	const tool = createTool<{ page: number }, unknown>({
		name: "fetch_report",
		description: "Fetch one page of a large report.",
		inputSchema: {
			type: "object",
			properties: { page: { type: "number" } },
			required: ["page"],
		},
		resultPolicy: "cache-oversized",
		execute: async ({ page }) => ({
			content: [{ type: "text", text: makeReport(page, options.toolChars) }],
		}),
	});

	const config = {
		providerId: "anthropic",
		modelId: "claude-benchmark",
		apiKey: "benchmark",
		sessionId,
		systemPrompt: "You are a benchmark agent.",
		maxIterations: options.turns + 5,
		tools: [tool],
		...(options.maxInputTokens
			? {
					knownModels: {
						"claude-benchmark": {
							id: "claude-benchmark",
							maxInputTokens: options.maxInputTokens,
						},
					},
				}
			: {}),
	};
	const prepareTurn = createContextCompactionPrepareTurn({
		...config,
		compaction: { enabled: true, strategy: "basic" },
	});
	const pendingWrites: Promise<void>[] = [];
	// Mirrors the local host: a compaction is recorded before the model call.
	const onTranscriptCompacted = async (compaction: {
		messages: never[];
		compacted: never[];
		systemPrompt?: string;
	}) => {
		if (!options.persist) return;
		// Queued after the iteration writes already in flight, like the host.
		await store.persistSessionCompaction(sessionId, {
			...compaction,
			reason: "auto",
		});
	};
	const session = new SessionRuntime(
		{ ...config, prepareTurn, onTranscriptCompacted } as never,
		{
			createAgentRuntimeImpl: (runtimeConfig) =>
				createAgentRuntime({ ...runtimeConfig, model }),
		},
	);

	session.subscribeEvents((event) => {
		if (
			options.persist &&
			(event as { type?: string }).type === "iteration_end"
		) {
			// Mirrors agent-events.ts: fire-and-forget on every iteration.
			pendingWrites.push(
				store
					.persistSessionMessages(
						sessionId,
						session.getMessages(),
						config.systemPrompt,
					)
					.catch(() => {}),
			);
		}
	});

	forceGc();
	const baselineHeap = memoryInUse();
	const baselineLive = liveBytes();
	const startedAt = performance.now();
	try {
		await session.run("Produce the long report.");
		await Promise.all(pendingWrites);
	} finally {
		await session.shutdown();
	}
	const wallMs = performance.now() - startedAt;
	turnDurations.push(performance.now() - turnStartedAt);
	sample();
	if (jsc) peakHeap = Math.max(peakHeap, jsc.memoryUsage().peak);

	const transcriptMessages = session.getMessages().length;
	forceGc();
	if (options.heapSnapshotPath) {
		const bun = (
			globalThis as {
				Bun?: { generateHeapSnapshot?: (format: "v8") => string };
			}
		).Bun;
		if (!bun?.generateHeapSnapshot) {
			throw new Error("--heap-snapshot needs Bun");
		}
		await writeFile(options.heapSnapshotPath, bun.generateHeapSnapshot("v8"));
	}
	const retainedHeap = memoryInUse();
	const liveGrowth = liveBytes() - baselineLive;
	const persistedFileBytes = options.persist
		? (await stat(messagesPath)).size
		: 0;
	let historyMessages = transcriptMessages;
	let compactions = 0;
	if (options.persist) {
		// Guard the measurement: the persisted active context must round-trip
		// to what the session holds.
		const contents = await readFile(messagesPath, "utf8");
		const active = parseMessagesFile(contents, { view: "active" });
		if (active?.messages.length !== transcriptMessages) {
			throw new Error(
				`Persisted active context has ${active?.messages.length ?? 0} messages; expected ${transcriptMessages}`,
			);
		}
		compactions = active.compactions;
		historyMessages = parseMessagesFile(contents)?.messages.length ?? 0;
	}
	await rm(root, { recursive: true, force: true });

	const window = Math.max(1, Math.floor(turnDurations.length / 10));
	const average = (values: number[]): number =>
		values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);

	return {
		wallMs: Math.round(wallMs),
		peakHeapUsedMB: mb(peakHeap),
		peakRssMB: mb(peakRss),
		retainedHeapMB: mb(retainedHeap),
		liveGrowthMB: mb(liveGrowth),
		baselineHeapMB: mb(baselineHeap),
		earlyTurnMs: Math.round(average(turnDurations.slice(0, window)) * 10) / 10,
		lateTurnMs: Math.round(average(turnDurations.slice(-window)) * 10) / 10,
		heapCurveMB: heapCurve,
		persistedFileBytes,
		transcriptMessages,
		historyMessages,
		compactions,
	};
}

function median(runs: RunMetrics[]): RunMetrics {
	const pick = (key: keyof RunMetrics): number => {
		const values = runs.map((run) => run[key] as number).sort((a, b) => a - b);
		return values[Math.floor(values.length / 2)] ?? 0;
	};
	const middle = [...runs].sort((a, b) => a.wallMs - b.wallMs)[
		Math.floor(runs.length / 2)
	];
	return {
		wallMs: pick("wallMs"),
		peakHeapUsedMB: pick("peakHeapUsedMB"),
		peakRssMB: pick("peakRssMB"),
		retainedHeapMB: pick("retainedHeapMB"),
		liveGrowthMB: pick("liveGrowthMB"),
		baselineHeapMB: pick("baselineHeapMB"),
		earlyTurnMs: pick("earlyTurnMs"),
		lateTurnMs: pick("lateTurnMs"),
		heapCurveMB: middle?.heapCurveMB ?? [],
		persistedFileBytes: pick("persistedFileBytes"),
		transcriptMessages: pick("transcriptMessages"),
		historyMessages: pick("historyMessages"),
		compactions: pick("compactions"),
	};
}

function formatComparison(before: BenchmarkResult, after: BenchmarkResult) {
	const rows: Array<[string, keyof RunMetrics, string]> = [
		["Wall time", "wallMs", "ms"],
		["Peak memory in use", "peakHeapUsedMB", "MB"],
		["Peak RSS", "peakRssMB", "MB"],
		["Allocator footprint after GC", "retainedHeapMB", "MB"],
		["Live heap growth after GC", "liveGrowthMB", "MB"],
		["Early turn time", "earlyTurnMs", "ms"],
		["Late turn time", "lateTurnMs", "ms"],
		["Persisted transcript", "persistedFileBytes", "bytes"],
		["Messages in memory", "transcriptMessages", ""],
		["Messages in history", "historyMessages", ""],
		["Compactions", "compactions", ""],
	];
	const lines = [
		`| Metric | ${before.label} | ${after.label} | Change |`,
		"|---|---:|---:|---:|",
	];
	for (const [name, key, unit] of rows) {
		// Results from before a metric existed report it as 0.
		const a = (before.median[key] as number | undefined) ?? 0;
		const b = (after.median[key] as number | undefined) ?? 0;
		const change = a === 0 ? "n/a" : `${(((b - a) / a) * 100).toFixed(1)}%`;
		const suffix = unit ? ` ${unit}` : "";
		lines.push(`| ${name} | ${a}${suffix} | ${b}${suffix} | ${change} |`);
	}
	return lines.join("\n");
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			turns: { type: "string", default: "200" },
			deltas: { type: "string", default: "150" },
			"delta-chars": { type: "string", default: "24" },
			"tool-chars": { type: "string", default: "30000" },
			runs: { type: "string", default: "3" },
			label: { type: "string", default: "run" },
			out: { type: "string" },
			"no-persist": { type: "boolean", default: false },
			single: { type: "boolean", default: false },
			"heap-snapshot": { type: "string" },
			"max-input-tokens": { type: "string" },
			compare: { type: "boolean", default: false },
		},
		allowPositionals: true,
		strict: true,
	});

	if (values.compare) {
		const [beforePath, afterPath] = process.argv
			.slice(2)
			.filter((arg) => !arg.startsWith("--"));
		if (!beforePath || !afterPath) {
			throw new Error("--compare needs two result files");
		}
		const before = JSON.parse(
			await readFile(beforePath, "utf8"),
		) as BenchmarkResult;
		const after = JSON.parse(
			await readFile(afterPath, "utf8"),
		) as BenchmarkResult;
		console.log(formatComparison(before, after));
		return;
	}

	const options: BenchmarkOptions = {
		turns: Number(values.turns),
		deltas: Number(values.deltas),
		deltaChars: Number(values["delta-chars"]),
		toolChars: Number(values["tool-chars"]),
		persist: !values["no-persist"],
		heapSnapshotPath: values["heap-snapshot"],
		...(values["max-input-tokens"]
			? { maxInputTokens: Number(values["max-input-tokens"]) }
			: {}),
	};

	if (values.single) {
		const metrics = await runOnce(options);
		process.stdout.write(`${JSON.stringify(metrics)}\n`);
		return;
	}

	const runs: RunMetrics[] = [];
	const count = Math.max(1, Number(values.runs));
	for (let i = 0; i < count; i++) {
		const child = spawnSync(
			process.execPath,
			[
				fileURLToPath(import.meta.url),
				"--single",
				"--turns",
				String(options.turns),
				"--deltas",
				String(options.deltas),
				"--delta-chars",
				String(options.deltaChars),
				"--tool-chars",
				String(options.toolChars),
				...(options.persist ? [] : ["--no-persist"]),
				...(options.maxInputTokens
					? ["--max-input-tokens", String(options.maxInputTokens)]
					: []),
			],
			{ encoding: "utf8", maxBuffer: 16 * MB },
		);
		if (child.status !== 0) {
			throw new Error(
				`benchmark run ${i + 1} failed:\n${child.stderr || child.stdout}`,
			);
		}
		const line = child.stdout.trim().split("\n").at(-1) ?? "";
		const metrics = JSON.parse(line) as RunMetrics;
		runs.push(metrics);
		console.error(
			`run ${i + 1}/${count}: ${metrics.wallMs} ms, peak heap ${metrics.peakHeapUsedMB} MB, retained ${metrics.retainedHeapMB} MB`,
		);
	}

	const result: BenchmarkResult = {
		label: values.label ?? "run",
		runtime: process.versions.bun
			? `bun ${process.versions.bun}`
			: `node ${process.version}`,
		options,
		runs,
		median: median(runs),
	};
	if (values.out) {
		await writeFile(values.out, `${JSON.stringify(result, null, 2)}\n`);
	}
	console.log(JSON.stringify(result.median, null, 2));
}

await main();
