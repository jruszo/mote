import {
	appendFileSync,
	mkdirSync,
	statSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
	type MessagesFileHeader,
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
	headerEnd: number;
	/** Fingerprint of each persisted message, as passed in (pre-normalization). */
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

export type JsonlTranscriptWriteResult =
	| { mode: "full"; bytes: number }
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
					visit(key, depth + 1);
					visit((node as Record<string, unknown>)[key], depth + 1);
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

/**
 * Writes session transcripts as JSONL, appending only what changed since the
 * previous write of the same file in this process.
 *
 * For each write the incoming message list is compared, by fingerprint, with
 * what this writer last put on disk. Messages past the first difference are
 * cut off (`truncate` to that line's offset) and re-appended; an unchanged
 * prefix is never re-serialized. The first write of a file in a process, or
 * any write after the file changed size behind our back, rewrites the whole
 * file. Writes are synchronous so in-process readers never observe a partial
 * record.
 */
export class JsonlTranscriptWriter {
	private readonly files = new Map<string, TrackedTranscriptFile>();

	constructor(private readonly maxTrackedFiles = 64) {}

	/** Drop tracking for a file, forcing the next write to rewrite it. */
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
			const { state, bytes } = this.writeFull(input);
			this.track(path, state);
			return { mode: "full", bytes };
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

	private writeFull<TMessage>(input: JsonlTranscriptWriteInput<TMessage>): {
		state: TrackedTranscriptFile;
		bytes: number;
	} {
		const header = serializeMessagesFileHeader(input.header);
		const parts: string[] = [header];
		let offset = byteLength(header);
		const state: TrackedTranscriptFile = {
			size: 0,
			headerEnd: offset,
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
		const keepUntil = !divergent
			? state.size
			: firstDifferent === 0
				? state.headerEnd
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
