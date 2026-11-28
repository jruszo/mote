import {
	appendFileSync,
	closeSync,
	mkdirSync,
	openSync,
	readSync,
	statSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
	type MessagesFileHeader,
	serializeCompactionRecord,
	serializeMessageRecord,
	serializeMessagesFileHeader,
	serializeSystemPromptRecord,
} from "@cline/shared";

type HeaderFields = Omit<MessagesFileHeader, "type" | "version">;

interface SystemPromptRecord {
	/** Byte offset where the record starts. */
	offset: number;
	value: string | null;
}

interface TrackedTranscriptFile {
	/** File size after our last write; a mismatch means someone else wrote. */
	size: number;
	/**
	 * Byte offset where the active segment starts: right after the header, or
	 * after the last compaction record and nothing before it is ever touched.
	 */
	segmentStart: number;
	/**
	 * How many leading messages of the active segment the last compaction
	 * record carries. A change inside them cannot be written in place: the
	 * history view skips exactly that many records after the marker.
	 */
	carried: number;
	/**
	 * Fingerprint of each message in the active segment, as passed in
	 * (pre-normalization).
	 */
	fingerprints: string[];
	/**
	 * The message objects last written, by index. A message passed again as
	 * the same object is taken as unchanged without fingerprinting it; stored
	 * transcript messages are not mutated in place.
	 */
	objects: unknown[];
	/** Byte offset of the end of each message's line. */
	ends: number[];
	systemPrompts: SystemPromptRecord[];
}

export interface JsonlTranscriptWriteInput<TMessage> {
	path: string;
	header: HeaderFields;
	messages: readonly TMessage[];
	systemPrompt?: string;
	/** Converts a message to its persisted form. Called once per written line. */
	normalize: (message: TMessage) => unknown;
}

export interface JsonlTranscriptCompactInput<TMessage>
	extends JsonlTranscriptWriteInput<TMessage> {
	/** The compacted context that replaces `messages` from now on. */
	compacted: readonly TMessage[];
	reason?: string;
	ts?: string;
}

export type JsonlTranscriptWriteResult =
	| { mode: "full"; bytes: number }
	| {
			mode: "resumed";
			/** Bytes kept: history plus the unchanged part of the active segment. */
			keptBytes: number;
			bytes: number;
	  }
	| {
			/**
			 * The carried messages changed (for example the transcript was
			 * restored to its state before a compaction), so a new compaction
			 * record now carries the whole active context.
			 */
			mode: "reset";
			bytes: number;
	  }
	| {
			mode: "append";
			/** Index of the first message (re)written. */
			fromIndex: number;
			/** Set when existing records were cut off before appending. */
			truncatedTo?: number;
			bytes: number;
	  }
	| { mode: "unchanged" };

const STRING_SAMPLES = 16;
const FINGERPRINT_MAX_DEPTH = 64;

/**
 * Cheap structural fingerprint used to decide whether a message already on
 * disk is still the same message. It covers the full shape (keys, array
 * lengths, string lengths, numbers, booleans) and samples up to 16 evenly
 * spaced characters of each string, so it costs roughly one walk of the
 * object graph and never copies or scans long strings. Messages are not
 * edited in place in practice; when they are (metadata merged into the
 * latest assistant turn, history rewinds), the shape or length changes.
 */
export function transcriptMessageFingerprint(value: unknown): string {
	let a = 0x811c9dc5;
	let b = 0x2545f491;
	let size = 0;
	const mix = (input: number): void => {
		a ^= input & 0xffffffff;
		a = Math.imul(a, 0x01000193);
		b ^= input & 0xffffffff;
		b = Math.imul(b, 0x5bd1e995);
		b ^= b >>> 15;
	};
	const visit = (node: unknown, depth: number): void => {
		if (depth > FINGERPRINT_MAX_DEPTH) {
			mix(0xdead);
			return;
		}
		switch (typeof node) {
			case "string": {
				const length = node.length;
				size += length;
				mix(1);
				mix(length);
				if (length <= STRING_SAMPLES) {
					for (let i = 0; i < length; i++) mix(node.charCodeAt(i));
				} else {
					const step = (length - 1) / (STRING_SAMPLES - 1);
					for (let i = 0; i < STRING_SAMPLES; i++) {
						mix(node.charCodeAt(Math.round(i * step)));
					}
				}
				return;
			}
			case "number":
				mix(2);
				mix(node | 0);
				mix(Math.round((node % 1) * 1e9));
				return;
			case "boolean":
				mix(node ? 3 : 4);
				return;
			case "undefined":
				mix(5);
				return;
			case "object": {
				if (node === null) {
					mix(6);
					return;
				}
				if (Array.isArray(node)) {
					mix(7);
					mix(node.length);
					for (const item of node) visit(item, depth + 1);
					return;
				}
				mix(8);
				for (const key of Object.keys(node)) {
					const child = (node as Record<string, unknown>)[key];
					// JSON drops undefined-valued keys, so they do not change
					// what is on disk; copies made by spreading often add them.
					if (child === undefined) continue;
					visit(key, depth + 1);
					visit(child, depth + 1);
				}
				return;
			}
			default:
				mix(9);
		}
	};
	visit(value, 0);
	return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}:${size}`;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

function fileSize(path: string): number | undefined {
	try {
		return statSync(path).size;
	} catch {
		return undefined;
	}
}

const COMPACTION_MARKER = Buffer.from('\n{"type":"compaction"', "utf8");
const MESSAGE_LINE_PREFIX = '{"type":"message"';
const SYSTEM_PROMPT_LINE_PREFIX = '{"type":"system_prompt"';
const SCAN_CHUNK_BYTES = 1 << 20;

export interface ActiveSegment {
	/** Byte offset just past the last compaction record's line. */
	start: number;
	/** That record's `carried` count. */
	carried: number;
}

function readCarried(line: string): number {
	try {
		const carried = (JSON.parse(line) as { carried?: unknown }).carried;
		return typeof carried === "number" &&
			Number.isInteger(carried) &&
			carried > 0
			? carried
			: 0;
	} catch {
		return 0;
	}
}

/**
 * Locate the active segment of a transcript: what follows its last
 * compaction record. Undefined when the file has no compaction record (or
 * does not exist). Reads the file in fixed-size chunks, so it never holds
 * more than one chunk of a long transcript. Message records cannot contain
 * the marker: JSON strings escape newlines, so a line can only start with
 * `{"type":"compaction"` when it is a compaction record.
 */
export function findActiveSegment(path: string): ActiveSegment | undefined {
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch {
		return undefined;
	}
	try {
		const buffer = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
		const overlap = COMPACTION_MARKER.length - 1;
		let lastMarker = -1;
		let position = 0;
		let carry = 0;
		for (;;) {
			const read = readSync(fd, buffer, carry, buffer.length - carry, position);
			if (read <= 0) break;
			const filled = carry + read;
			const at = buffer.subarray(0, filled).lastIndexOf(COMPACTION_MARKER);
			if (at !== -1) lastMarker = position - carry + at;
			position += read;
			carry = Math.min(overlap, filled);
			buffer.copy(buffer, 0, filled - carry, filled);
		}
		if (lastMarker === -1) return undefined;
		// Read the marker's line up to its newline.
		const lineStart = lastMarker + 1;
		const chunks: Buffer[] = [];
		let offset = lineStart;
		for (;;) {
			const read = readSync(fd, buffer, 0, buffer.length, offset);
			if (read <= 0) return undefined;
			const newline = buffer.subarray(0, read).indexOf(0x0a);
			if (newline !== -1) {
				chunks.push(Buffer.from(buffer.subarray(0, newline)));
				return {
					start: offset + newline + 1,
					carried: readCarried(Buffer.concat(chunks).toString("utf8")),
				};
			}
			chunks.push(Buffer.from(buffer.subarray(0, read)));
			offset += read;
		}
	} finally {
		closeSync(fd);
	}
}

/** Byte offset just past the last compaction record, or undefined. */
export function findActiveSegmentStart(path: string): number | undefined {
	return findActiveSegment(path)?.start;
}

function readFrom(path: string, start: number): string {
	const fd = openSync(path, "r");
	try {
		const size = statSync(path).size;
		const buffer = Buffer.allocUnsafe(Math.max(0, size - start));
		let read = 0;
		while (read < buffer.length) {
			const n = readSync(fd, buffer, read, buffer.length - read, start + read);
			if (n <= 0) break;
			read += n;
		}
		return buffer.subarray(0, read).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

/**
 * Writes session transcripts as JSONL, appending only what changed since the
 * previous write of the same file in this process.
 *
 * The messages passed in are the session's active context: everything after
 * the file's last compaction record (or the whole transcript when it has
 * none). History before that record is never rewritten.
 *
 * For each write the incoming message list is compared, by fingerprint, with
 * what this writer last put on disk. Messages past the first difference are
 * cut off (`truncate` to that line's offset) and re-appended; an unchanged
 * prefix is never re-serialized. The first write of a file in a process, or
 * any write after the file changed size behind our back, compares against
 * the active segment on disk instead (the whole file is rewritten only when
 * it has no compaction record). Writes are synchronous so in-process readers
 * never observe a partial record.
 */
export class JsonlTranscriptWriter {
	private readonly files = new Map<string, TrackedTranscriptFile>();

	constructor(private readonly maxTrackedFiles = 64) {}

	/** Drop tracking for a file, forcing the next write to re-read it. */
	forget(path: string): void {
		this.files.delete(path);
	}

	write<TMessage>(
		input: JsonlTranscriptWriteInput<TMessage>,
	): JsonlTranscriptWriteResult {
		const { path } = input;
		const tracked = this.files.get(path);
		// Re-insert to keep the map in least-recently-written order.
		this.files.delete(path);
		try {
			if (tracked && fileSize(path) === tracked.size) {
				const result = this.writeIncremental(tracked, input);
				this.track(path, tracked);
				return result;
			}
			const segment = findActiveSegment(path);
			if (segment) {
				const { state, result } = this.adoptSegment(input, segment);
				this.track(path, state);
				return result;
			}
			const { state, bytes } = this.writeFull(input);
			this.track(path, state);
			return { mode: "full", bytes };
		} catch (error) {
			this.files.delete(path);
			throw error;
		}
	}

	/**
	 * Record a compaction: persist `messages` (so history keeps everything
	 * said before the cut), then append a compaction record and the
	 * compacted messages, which become the active segment that later writes
	 * compare against.
	 */
	compact<TMessage>(
		input: JsonlTranscriptCompactInput<TMessage>,
	): JsonlTranscriptWriteResult {
		this.write(input);
		const { path } = input;
		const state = this.files.get(path);
		if (!state) {
			throw new Error(`Transcript ${path} is not tracked after writing it`);
		}
		try {
			const bytes = this.appendSegment(
				input,
				state,
				input.compacted,
				input.reason,
				input.ts,
			);
			return { mode: "append", fromIndex: 0, bytes };
		} catch (error) {
			this.files.delete(path);
			throw error;
		}
	}

	private track(path: string, state: TrackedTranscriptFile): void {
		this.files.set(path, state);
		while (this.files.size > this.maxTrackedFiles) {
			const oldest = this.files.keys().next().value;
			if (oldest === undefined) break;
			this.files.delete(oldest);
		}
	}

	/**
	 * Append a compaction record carrying the first `carried` of `messages`
	 * (all of them by default), then the messages and the system prompt. The
	 * messages become the active segment.
	 */
	private appendSegment<TMessage>(
		input: JsonlTranscriptWriteInput<TMessage>,
		state: TrackedTranscriptFile,
		messages: readonly TMessage[],
		reason?: string,
		ts?: string,
		carried = messages.length,
	): number {
		const marker = serializeCompactionRecord({
			carried,
			ts: ts ?? new Date().toISOString(),
			...(reason ? { reason } : {}),
		});
		const parts = [marker];
		let offset = state.size + byteLength(marker);
		state.segmentStart = offset;
		state.carried = carried;
		state.fingerprints = [];
		state.objects = [];
		state.ends = [];
		for (const message of messages) {
			const line = serializeMessageRecord(input.normalize(message));
			parts.push(line);
			offset += byteLength(line);
			state.fingerprints.push(transcriptMessageFingerprint(message));
			state.objects.push(message);
			state.ends.push(offset);
		}
		// Each segment states its system prompt, so a reader or a later
		// process never depends on records before the cut.
		const wantedPrompt = input.systemPrompt || null;
		const line = serializeSystemPromptRecord(wantedPrompt);
		parts.push(line);
		state.systemPrompts.push({ offset, value: wantedPrompt });
		offset += byteLength(line);
		appendFileSync(input.path, parts.join(""), "utf8");
		const bytes = offset - state.size;
		state.size = offset;
		return bytes;
	}

	/**
	 * Start a new segment from `messages` after the current one: used when a
	 * carried message changed (for example the transcript was restored to an
	 * earlier state), which cannot be written in place because the history
	 * view could not tell it apart from new history. The current segment is
	 * left as it is, so nothing already written as history is lost. The new
	 * record carries as many messages as that segment held (`persistedCount`);
	 * messages beyond that were never on disk and count as history. A restore
	 * to older messages can therefore repeat some of them in the history; the
	 * active context is always exact.
	 */
	private resetSegment<TMessage>(
		input: JsonlTranscriptWriteInput<TMessage>,
		state: TrackedTranscriptFile,
		persistedCount: number,
	): JsonlTranscriptWriteResult {
		const bytes = this.appendSegment(
			input,
			state,
			input.messages,
			"reset",
			undefined,
			Math.min(input.messages.length, persistedCount),
		);
		return { mode: "reset", bytes };
	}

	private writeFull<TMessage>(input: JsonlTranscriptWriteInput<TMessage>): {
		state: TrackedTranscriptFile;
		bytes: number;
	} {
		const header = serializeMessagesFileHeader(input.header);
		const parts: string[] = [header];
		let offset = byteLength(header);
		const state: TrackedTranscriptFile = {
			size: 0,
			segmentStart: offset,
			carried: 0,
			fingerprints: [],
			objects: [],
			ends: [],
			systemPrompts: [],
		};
		for (const message of input.messages) {
			const line = serializeMessageRecord(input.normalize(message));
			parts.push(line);
			offset += byteLength(line);
			state.fingerprints.push(transcriptMessageFingerprint(message));
			state.objects.push(message);
			state.ends.push(offset);
		}
		if (input.systemPrompt) {
			const line = serializeSystemPromptRecord(input.systemPrompt);
			parts.push(line);
			state.systemPrompts.push({ offset, value: input.systemPrompt });
			offset += byteLength(line);
		}
		mkdirSync(dirname(input.path), { recursive: true });
		writeFileSync(input.path, parts.join(""), "utf8");
		state.size = offset;
		return { state, bytes: offset };
	}

	/**
	 * First write of a compacted file in this process: compare the incoming
	 * messages with the active segment's records (by serialized line, which
	 * costs one read of the active segment, never of the history), keep the
	 * unchanged part and append the rest.
	 */
	private adoptSegment<TMessage>(
		input: JsonlTranscriptWriteInput<TMessage>,
		segment: ActiveSegment,
	): { state: TrackedTranscriptFile; result: JsonlTranscriptWriteResult } {
		const existing: Array<{ line: string; end: number }> = [];
		const systemPrompts: SystemPromptRecord[] = [];
		const text = readFrom(input.path, segment.start);
		let offset = segment.start;
		let cursor = 0;
		while (cursor < text.length) {
			const newline = text.indexOf("\n", cursor);
			// A last line without its newline is an interrupted write: it
			// never matches an incoming record, so it gets cut off.
			const lineEnd = newline === -1 ? text.length : newline + 1;
			const line = text.slice(cursor, lineEnd);
			const end = offset + byteLength(line);
			if (line.startsWith(MESSAGE_LINE_PREFIX)) {
				existing.push({ line, end });
			} else if (line.startsWith(SYSTEM_PROMPT_LINE_PREFIX)) {
				try {
					const value = (JSON.parse(line) as { system_prompt?: unknown })
						.system_prompt;
					systemPrompts.push({
						offset,
						value: typeof value === "string" ? value : null,
					});
				} catch {}
			}
			offset = end;
			cursor = lineEnd;
		}
		const state: TrackedTranscriptFile = {
			size: offset,
			segmentStart: segment.start,
			carried: segment.carried,
			fingerprints: [],
			objects: [],
			ends: [],
			systemPrompts,
		};
		const { messages } = input;
		const lines = messages.map((message) =>
			serializeMessageRecord(input.normalize(message)),
		);
		let same = 0;
		while (
			same < lines.length &&
			same < existing.length &&
			lines[same] === existing[same].line
		) {
			same++;
		}
		const divergent = same < existing.length;
		if (divergent && same < segment.carried) {
			return {
				state,
				result: this.resetSegment(input, state, existing.length),
			};
		}
		for (let i = 0; i < same; i++) {
			state.fingerprints.push(transcriptMessageFingerprint(messages[i]));
			state.objects.push(messages[i]);
			state.ends.push(existing[i].end);
		}
		if (divergent) {
			const keepUntil = same === 0 ? segment.start : existing[same - 1].end;
			truncateSync(input.path, keepUntil);
			state.size = keepUntil;
			state.systemPrompts = systemPrompts.filter(
				(record) => record.offset < keepUntil,
			);
		}
		const keptBytes = state.size;
		const parts: string[] = [];
		let size = state.size;
		for (let i = same; i < messages.length; i++) {
			parts.push(lines[i]);
			size += byteLength(lines[i]);
			state.fingerprints.push(transcriptMessageFingerprint(messages[i]));
			state.objects.push(messages[i]);
			state.ends.push(size);
		}
		// System prompt records before the segment are not read, so restate
		// the prompt unless the segment itself records the wanted one.
		const persistedPrompt = state.systemPrompts.at(-1)?.value;
		const wantedPrompt = input.systemPrompt || null;
		if (persistedPrompt === undefined || persistedPrompt !== wantedPrompt) {
			const line = serializeSystemPromptRecord(wantedPrompt);
			parts.push(line);
			state.systemPrompts.push({ offset: size, value: wantedPrompt });
			size += byteLength(line);
		}
		if (parts.length > 0) {
			appendFileSync(input.path, parts.join(""), "utf8");
		}
		const bytes = size - state.size;
		state.size = size;
		return { state, result: { mode: "resumed", keptBytes, bytes } };
	}

	private writeIncremental<TMessage>(
		state: TrackedTranscriptFile,
		input: JsonlTranscriptWriteInput<TMessage>,
	): JsonlTranscriptWriteResult {
		const { messages } = input;
		const incoming: string[] = new Array(messages.length);
		const shared = Math.min(messages.length, state.fingerprints.length);
		let firstDifferent = shared;
		for (let i = 0; i < messages.length; i++) {
			incoming[i] =
				i < shared && messages[i] === state.objects[i]
					? state.fingerprints[i]
					: transcriptMessageFingerprint(messages[i]);
			if (i < shared && firstDifferent === shared) {
				if (incoming[i] !== state.fingerprints[i]) firstDifferent = i;
			}
		}

		// When a persisted message changed or the list shrank, cut the file
		// right after the last unchanged message. Pure additions keep the whole
		// file, including any system prompt record after the last message.
		let truncatedTo: number | undefined;
		const divergent = firstDifferent < state.fingerprints.length;
		if (divergent && firstDifferent < state.carried) {
			return this.resetSegment(input, state, state.fingerprints.length);
		}
		const keepUntil = !divergent
			? state.size
			: firstDifferent === 0
				? state.segmentStart
				: state.ends[firstDifferent - 1];
		if (keepUntil < state.size) {
			truncateSync(input.path, keepUntil);
			truncatedTo = keepUntil;
			state.size = keepUntil;
			state.fingerprints.length = firstDifferent;
			state.objects.length = firstDifferent;
			state.ends.length = firstDifferent;
			state.systemPrompts = state.systemPrompts.filter(
				(record) => record.offset < keepUntil,
			);
		}

		const parts: string[] = [];
		let offset = state.size;
		for (let i = firstDifferent; i < messages.length; i++) {
			const line = serializeMessageRecord(input.normalize(messages[i]));
			parts.push(line);
			offset += byteLength(line);
			state.fingerprints.push(incoming[i]);
			state.objects.push(messages[i]);
			state.ends.push(offset);
		}
		const persistedPrompt = state.systemPrompts.at(-1)?.value ?? null;
		const wantedPrompt = input.systemPrompt || null;
		if (persistedPrompt !== wantedPrompt) {
			const line = serializeSystemPromptRecord(wantedPrompt);
			parts.push(line);
			state.systemPrompts.push({ offset, value: wantedPrompt });
			offset += byteLength(line);
		}

		if (parts.length === 0) {
			return truncatedTo === undefined
				? { mode: "unchanged" }
				: { mode: "append", fromIndex: firstDifferent, truncatedTo, bytes: 0 };
		}
		appendFileSync(input.path, parts.join(""), "utf8");
		const bytes = offset - state.size;
		state.size = offset;
		return {
			mode: "append",
			fromIndex: firstDifferent,
			...(truncatedTo !== undefined ? { truncatedTo } : {}),
			bytes,
		};
	}
}
