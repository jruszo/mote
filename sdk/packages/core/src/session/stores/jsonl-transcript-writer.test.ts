import {
	appendFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMessagesFile } from "@cline/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	findActiveSegmentStart,
	JsonlTranscriptWriter,
	transcriptMessageFingerprint,
} from "./jsonl-transcript-writer";

type Message = { id?: string; role: string; content: unknown; meta?: unknown };

const header = { agent: "lead", sessionId: "s1", origin: { source: "cli" } };

describe("JsonlTranscriptWriter", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
	});

	function setup() {
		const dir = mkdtempSync(join(tmpdir(), "jsonl-transcript-"));
		dirs.push(dir);
		const path = join(dir, "s1.messages.jsonl");
		const writer = new JsonlTranscriptWriter();
		const normalize = vi.fn((message: Message) => ({ ...message }));
		const write = (messages: Message[], systemPrompt?: string) =>
			writer.write({ path, header, messages, systemPrompt, normalize });
		const read = () => parseMessagesFile<Message>(readFileSync(path, "utf8"));
		return { path, writer, normalize, write, read };
	}

	const msg = (n: number, extra: Partial<Message> = {}): Message => ({
		id: `m${n}`,
		role: n % 2 ? "user" : "assistant",
		content: `message ${n}`,
		...extra,
	});

	it("rewrites on first write, then appends only new messages", () => {
		const { path, write, read, normalize } = setup();
		expect(write([msg(1), msg(2)], "sys")).toMatchObject({ mode: "full" });
		expect(normalize).toHaveBeenCalledTimes(2);

		normalize.mockClear();
		const before = readFileSync(path, "utf8");
		const result = write([msg(1), msg(2), msg(3)], "sys");
		// Pure additions leave existing bytes, including the trailing system
		// prompt record, untouched.
		expect(readFileSync(path, "utf8").startsWith(before)).toBe(true);
		expect(result).toMatchObject({ mode: "append", fromIndex: 2 });
		expect(result).not.toHaveProperty("truncatedTo");
		// The unchanged prefix is never re-serialized.
		expect(normalize).toHaveBeenCalledTimes(1);
		expect(normalize).toHaveBeenCalledWith(msg(3));

		const parsed = read();
		expect(parsed?.header).toMatchObject({ type: "session", ...header });
		expect(parsed?.messages).toEqual([msg(1), msg(2), msg(3)]);
		expect(parsed?.systemPrompt).toBe("sys");
	});

	it("treats a message passed again as the same object as unchanged", () => {
		const { write, read } = setup();
		const first = msg(1);
		write([first, msg(2)]);
		// Stored transcript messages are immutable; an in-place edit to an
		// object already written is not looked for.
		first.content = "edited in place";
		expect(write([first, msg(2)])).toEqual({ mode: "unchanged" });
		expect(read()?.messages[0]?.content).toBe("message 1");
		// A new object with changed content is detected.
		write([{ ...first }, msg(2)]);
		expect(read()?.messages[0]?.content).toBe("edited in place");
	});

	it("skips the write when nothing changed", () => {
		const { path, write } = setup();
		write([msg(1)], "sys");
		const before = readFileSync(path, "utf8");
		expect(write([{ ...msg(1) }], "sys")).toEqual({ mode: "unchanged" });
		expect(readFileSync(path, "utf8")).toBe(before);
	});

	it("rewrites from the first changed message when history is edited", () => {
		const { write, read, normalize } = setup();
		write([msg(1), msg(2), msg(3)]);
		normalize.mockClear();

		// Metadata merged into an earlier message changes its shape.
		const edited = msg(2, { meta: { usage: 12 } });
		const result = write([msg(1), edited, msg(3), msg(4)]);
		expect(result).toMatchObject({ mode: "append", fromIndex: 1 });
		expect(result).toHaveProperty("truncatedTo");
		expect(normalize).toHaveBeenCalledTimes(3);
		expect(read()?.messages).toEqual([msg(1), edited, msg(3), msg(4)]);
	});

	it("detects same-length content edits", () => {
		const { write, read } = setup();
		write([msg(1, { content: "a".repeat(5_000) })]);
		// The writer samples 16 evenly spaced characters per string (index 2666
		// is the 9th for a 5,000-character string); an edit that touches no
		// sampled character and keeps every length would go unnoticed.
		const changed = `${"a".repeat(2_666)}b${"a".repeat(2_333)}`;
		write([msg(1, { content: changed })]);
		expect(read()?.messages[0]?.content).toBe(changed);
	});

	it("truncates when the transcript shrinks (rewind)", () => {
		const { write, read } = setup();
		write([msg(1), msg(2), msg(3)], "sys");
		expect(write([msg(1)], "sys")).toMatchObject({
			mode: "append",
			fromIndex: 1,
		});
		const parsed = read();
		expect(parsed?.messages).toEqual([msg(1)]);
		expect(parsed?.systemPrompt).toBe("sys");

		write([], "sys");
		expect(read()?.messages).toEqual([]);
		expect(read()?.systemPrompt).toBe("sys");
	});

	it("records system prompt changes and clears", () => {
		const { write, read } = setup();
		write([msg(1)], "one");
		write([msg(1)], "two");
		expect(read()?.systemPrompt).toBe("two");
		write([msg(1)]);
		expect(read()?.systemPrompt).toBeUndefined();
		write([msg(1), msg(2)], "three");
		expect(read()).toMatchObject({
			messages: [msg(1), msg(2)],
			systemPrompt: "three",
		});
	});

	it("re-appends a system prompt that a truncation cut off", () => {
		const { write, read } = setup();
		write([msg(1)]);
		write([msg(1), msg(2)], "late");
		// The prompt record sits after message 2; rewinding cuts it off.
		write([msg(1)], "late");
		expect(read()).toMatchObject({ messages: [msg(1)], systemPrompt: "late" });
	});

	it("rewrites the whole file when another writer changed it", () => {
		const { path, write, read } = setup();
		write([msg(1), msg(2)]);
		appendFileSync(path, '{"type":"message","message":{"role":"user"}}\n');
		expect(write([msg(1), msg(2), msg(3)])).toMatchObject({ mode: "full" });
		expect(read()?.messages).toEqual([msg(1), msg(2), msg(3)]);
	});

	it("rewrites the whole file after forget()", () => {
		const { path, writer, write, read } = setup();
		write([msg(1)]);
		writeFileSync(path, "");
		writer.forget(path);
		write([msg(1), msg(2)]);
		expect(read()?.messages).toEqual([msg(1), msg(2)]);
	});

	it("keeps normalized fields (such as generated ids) stable across appends", () => {
		const dir = mkdtempSync(join(tmpdir(), "jsonl-transcript-"));
		dirs.push(dir);
		const path = join(dir, "s1.messages.jsonl");
		const writer = new JsonlTranscriptWriter();
		let next = 0;
		const normalize = (message: Message) => ({
			...message,
			id: message.id ?? `generated-${next++}`,
		});
		const noId = { role: "user", content: "no id" };
		writer.write({ path, header, messages: [noId], normalize });
		writer.write({
			path,
			header,
			messages: [{ ...noId }, msg(2)],
			normalize,
		});
		const parsed = parseMessagesFile<Message>(readFileSync(path, "utf8"));
		expect(parsed?.messages.map((m) => m.id)).toEqual(["generated-0", "m2"]);
	});

	it("handles multi-byte content when computing offsets", () => {
		const { write, read } = setup();
		const wide = msg(1, { content: "héllo 🌍 世界" });
		write([wide, msg(2)]);
		write([wide, msg(2, { content: "changed 🚀" })]);
		write([wide, msg(2, { content: "changed 🚀" }), msg(3)]);
		expect(read()?.messages).toEqual([
			wide,
			msg(2, { content: "changed 🚀" }),
			msg(3),
		]);
	});

	it("evicts tracking for the least recently written files", () => {
		const dir = mkdtempSync(join(tmpdir(), "jsonl-transcript-"));
		dirs.push(dir);
		const writer = new JsonlTranscriptWriter(2);
		const normalize = (message: Message) => message;
		const paths = ["a", "b", "c"].map((name) =>
			join(dir, `${name}.messages.jsonl`),
		);
		for (const path of paths) {
			writer.write({ path, header, messages: [msg(1)], normalize });
		}
		// "a" was evicted, so its next write is a full rewrite.
		expect(
			writer.write({
				path: paths[0],
				header,
				messages: [msg(1), msg(2)],
				normalize,
			}),
		).toMatchObject({ mode: "full" });
		expect(
			writer.write({
				path: paths[2],
				header,
				messages: [msg(1), msg(2)],
				normalize,
			}),
		).toMatchObject({ mode: "append" });
	});
});

describe("JsonlTranscriptWriter compaction", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
	});

	const msg = (n: number): Message => ({
		id: `m${n}`,
		role: n % 2 ? "user" : "assistant",
		content: `message ${n}`,
	});
	const summary: Message = { id: "s", role: "user", content: "summary" };

	function setup() {
		const dir = mkdtempSync(join(tmpdir(), "jsonl-compaction-"));
		dirs.push(dir);
		const path = join(dir, "s1.messages.jsonl");
		const normalize = (message: Message) => ({ ...message });
		const make = () => {
			const writer = new JsonlTranscriptWriter();
			return {
				write: (messages: Message[]) =>
					writer.write({ path, header, messages, normalize }),
				compact: (messages: Message[], compacted: Message[]) =>
					writer.compact({ path, header, messages, compacted, normalize }),
			};
		};
		const read = (view?: "active") =>
			parseMessagesFile<Message>(readFileSync(path, "utf8"), { view });
		return { path, make, read };
	}

	it("keeps history and follows the compacted context", () => {
		const { make, read } = setup();
		const writer = make();
		writer.write([msg(1), msg(2)]);
		// msg(3) was never persisted before the compaction: it is flushed.
		writer.compact([msg(1), msg(2), msg(3)], [summary, msg(3)]);
		expect(writer.write([summary, msg(3), msg(4)])).toMatchObject({
			mode: "append",
			fromIndex: 2,
		});
		expect(read()?.messages).toEqual([msg(1), msg(2), msg(3), msg(4)]);
		expect(read("active")).toMatchObject({
			messages: [summary, msg(3), msg(4)],
			compactions: 1,
		});
	});

	it("never truncates into history when the active context changes", () => {
		const { make, read } = setup();
		const writer = make();
		writer.compact([msg(1), msg(2)], [summary]);
		writer.write([summary, msg(3), msg(4)]);
		// A rewind within the active segment cuts only what follows.
		writer.write([summary, msg(3)]);
		expect(read()?.messages).toEqual([msg(1), msg(2), msg(3)]);
		// A rewind past the carried messages starts a new, empty segment and
		// keeps everything already written as history.
		writer.write([]);
		expect(read()?.messages).toEqual([msg(1), msg(2), msg(3)]);
		expect(read("active")?.messages).toEqual([]);
	});

	it("resumes in a new process without rewriting history", () => {
		const { path, make, read } = setup();
		make().compact([msg(1), msg(2)], [summary]);
		const segmentStart = findActiveSegmentStart(path);
		expect(segmentStart).toBeGreaterThan(0);
		const history = readFileSync(path, "utf8").slice(0, segmentStart);

		const resumed = make();
		const result = resumed.write([summary, msg(3)]);
		expect(result).toMatchObject({ mode: "resumed" });
		// The carried summary already on disk is kept, not rewritten.
		expect(result.mode === "resumed" ? result.keptBytes : 0).toBeGreaterThan(
			segmentStart ?? 0,
		);
		expect(readFileSync(path, "utf8").startsWith(history)).toBe(true);
		expect(resumed.write([summary, msg(3), msg(4)])).toMatchObject({
			mode: "append",
			fromIndex: 2,
		});
		expect(read()?.messages).toEqual([msg(1), msg(2), msg(3), msg(4)]);
		expect(read("active")?.messages).toEqual([summary, msg(3), msg(4)]);
	});

	it("finds the last marker across scan chunks", () => {
		const { path, make, read } = setup();
		const writer = make();
		const big = (n: number): Message => ({
			id: `b${n}`,
			role: "user",
			content: "x".repeat(700_000),
		});
		writer.compact([big(1), big(2)], [summary]);
		writer.compact([summary, big(3), big(4)], [summary, msg(5)]);
		const start = findActiveSegmentStart(path) ?? 0;
		const contents = readFileSync(path, "utf8");
		expect(contents.slice(0, start).endsWith("\n")).toBe(true);
		expect(contents.slice(start)).toBe(
			[
				{ type: "message", message: summary },
				{ type: "message", message: msg(5) },
				{ type: "system_prompt", system_prompt: null },
			]
				.map((record) => `${JSON.stringify(record)}\n`)
				.join(""),
		);
		expect(read()?.messages.map((message) => message.id)).toEqual([
			"b1",
			"b2",
			"b3",
			"b4",
		]);
	});

	it("starts a new segment when a carried message changes", () => {
		const { make, read } = setup();
		const writer = make();
		writer.compact([msg(1), msg(2)], [summary, msg(2)]);
		writer.write([summary, msg(2), msg(3)]);
		// Restored to the state before the compaction (e.g. a retried turn).
		expect(writer.write([msg(1), msg(2)])).toMatchObject({ mode: "reset" });
		expect(read("active")).toMatchObject({
			messages: [msg(1), msg(2)],
			compactions: 2,
		});
		// The restored messages are carried, not new; msg(3) was written as
		// history and stays there.
		expect(read()?.messages).toEqual([msg(1), msg(2), msg(3)]);
		writer.write([msg(1), msg(2), msg(4)]);
		expect(read()?.messages).toEqual([msg(1), msg(2), msg(3), msg(4)]);
	});

	it("keeps messages added since the last write in history on a reset", () => {
		const { make, read } = setup();
		const writer = make();
		writer.compact([msg(1), msg(2)], [summary]);
		writer.write([summary, msg(3)]);
		// The carried summary changed and msg(4) was never written.
		const edited: Message = { ...summary, content: "edited summary" };
		expect(writer.write([edited, msg(3), msg(4)])).toMatchObject({
			mode: "reset",
		});
		expect(read("active")?.messages).toEqual([edited, msg(3), msg(4)]);
		expect(read()?.messages).toEqual([msg(1), msg(2), msg(3), msg(4)]);
	});

	it("starts a new segment when a new process sees changed carried messages", () => {
		const { make, read } = setup();
		make().compact([msg(1), msg(2)], [summary]);
		expect(make().write([msg(1), msg(2)])).toMatchObject({ mode: "reset" });
		// The active context is exact. The segment held one message, so only
		// one restored message is carried: restoring older messages can repeat
		// some of them in the history, but never drops any.
		expect(read("active")?.messages).toEqual([msg(1), msg(2)]);
		expect(read()?.messages).toEqual([msg(1), msg(2), msg(2)]);
	});

	it("keeps the system prompt per segment", () => {
		const { path, read } = setup();
		const writer = new JsonlTranscriptWriter();
		const normalize = (message: Message) => ({ ...message });
		writer.compact({
			path,
			header,
			messages: [msg(1)],
			compacted: [summary],
			systemPrompt: "sys",
			normalize,
		});
		expect(read("active")).toMatchObject({
			messages: [summary],
			systemPrompt: "sys",
		});
		const resumed = new JsonlTranscriptWriter();
		resumed.write({ path, header, messages: [summary], normalize });
		expect(read("active")?.systemPrompt).toBeUndefined();
	});

	it("reports no segment for a file without compaction", () => {
		const { path, make } = setup();
		make().write([msg(1)]);
		expect(findActiveSegmentStart(path)).toBeUndefined();
	});
});

describe("transcriptMessageFingerprint", () => {
	it("ignores undefined-valued keys, which JSON drops", () => {
		const base = { role: "user", content: "hi" };
		expect(transcriptMessageFingerprint({ ...base, metrics: undefined })).toBe(
			transcriptMessageFingerprint(base),
		);
	});

	it("is stable for equal structures and differs for changed ones", () => {
		const base = { role: "user", content: [{ type: "text", text: "hi" }] };
		expect(transcriptMessageFingerprint(base)).toBe(
			transcriptMessageFingerprint(structuredClone(base)),
		);
		for (const changed of [
			{ role: "assistant", content: base.content },
			{ role: "user", content: [{ type: "text", text: "ho" }] },
			{ role: "user", content: [{ type: "text", text: "hi!" }] },
			{ role: "user", content: [...base.content, { type: "text", text: "" }] },
			{ ...base, metrics: { inputTokens: 1 } },
			{ ...base, done: true },
		]) {
			expect(transcriptMessageFingerprint(changed)).not.toBe(
				transcriptMessageFingerprint(base),
			);
		}
	});

	it("distinguishes renamed keys", () => {
		expect(transcriptMessageFingerprint({ ab: 1 })).not.toBe(
			transcriptMessageFingerprint({ ba: 1 }),
		);
	});
});
