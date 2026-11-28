/**
 * Session transcript file codec.
 *
 * Transcripts are stored as JSON Lines (`<id>.messages.jsonl`) so a long
 * session can append each new message instead of rewriting the whole history
 * on every iteration:
 *
 * ```
 * {"type":"session","version":1,"agent":"lead","sessionId":"...","origin":{...}}
 * {"type":"message","message":{...}}
 * {"type":"message","message":{...}}
 * {"type":"system_prompt","system_prompt":"..."}
 * {"type":"compaction","carried":2,"ts":"..."}
 * {"type":"message","message":{...}}
 * {"type":"message","message":{...}}
 * ```
 *
 * - The first line is the session header.
 * - `message` records are the transcript, in order.
 * - The last `system_prompt` record wins; `null` clears it.
 * - A `compaction` record marks a compaction. The `carried` message records
 *   right after it are the compacted context (summary plus kept messages)
 *   that replaced everything before the marker.
 *
 * A transcript is read in one of two views:
 *
 * - `history`: every message as originally produced, skipping the carried
 *   copies. This is what a user scrolls through.
 * - `active`: the messages after the last `compaction` record. This is the
 *   context the next model request is built from.
 * - Unparseable lines are skipped, so a write interrupted mid-line loses at
 *   most that line.
 */

export const MESSAGES_FILE_SUFFIX = ".messages.jsonl";
export const MESSAGES_FILE_FORMAT_VERSION = 1;

export interface MessagesFileHeader {
	type: "session";
	version: typeof MESSAGES_FILE_FORMAT_VERSION;
	created_at?: string;
	agent?: string;
	sessionId?: string;
	taskType?: string;
	origin?: Record<string, unknown>;
}

export interface MessagesFileCompactionRecord {
	type: "compaction";
	/** Number of message records right after this one that it carries. */
	carried: number;
	ts?: string;
	/** What triggered it, e.g. `auto`, `manual`, `imported`. */
	reason?: string;
}

/** Which messages a transcript read returns; see the module comment. */
export type MessagesFileView = "history" | "active";

export interface ParsedMessagesFile<TMessage = unknown> {
	messages: TMessage[];
	systemPrompt?: string;
	header?: Record<string, unknown>;
	/** Number of `compaction` records in the file. */
	compactions: number;
}

export function isMessagesFileName(name: string): boolean {
	return name.endsWith(MESSAGES_FILE_SUFFIX);
}

/** File name stem without the transcript suffix, or undefined. */
export function messagesFileStem(name: string): string | undefined {
	return isMessagesFileName(name)
		? name.slice(0, -MESSAGES_FILE_SUFFIX.length)
		: undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCarried(record: Record<string, unknown>): number {
	const carried = record.carried;
	return typeof carried === "number" && Number.isInteger(carried) && carried > 0
		? carried
		: 0;
}

/**
 * Incremental transcript reader: feed it the file line by line (for example
 * from a stream) and read the result at the end. Only the requested view is
 * kept, so reading the active context of a long session never holds its
 * history in memory.
 */
export class MessagesFileReader<TMessage = unknown> {
	private messages: TMessage[] = [];
	private systemPrompt: string | undefined;
	private header: Record<string, unknown> | undefined;
	private recognized = false;
	private compactions = 0;
	/** Carried message records still to skip (history view). */
	private skip = 0;
	private first = true;

	constructor(private readonly view: MessagesFileView = "history") {}

	pushLine(rawLine: string): void {
		let line = rawLine;
		if (this.first) {
			this.first = false;
			if (line.charCodeAt(0) === 0xfeff) line = line.slice(1);
		}
		line = line.trim();
		if (!line) return;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			return;
		}
		if (!isRecord(record)) return;
		switch (record.type) {
			case "message":
				this.recognized = true;
				if (this.skip > 0) {
					this.skip--;
					return;
				}
				if (record.message !== undefined) {
					this.messages.push(record.message as TMessage);
				}
				return;
			case "compaction":
				this.recognized = true;
				this.compactions++;
				if (this.view === "active") {
					this.messages = [];
				} else {
					this.skip = readCarried(record);
				}
				return;
			case "system_prompt":
				this.recognized = true;
				this.systemPrompt =
					typeof record.system_prompt === "string"
						? record.system_prompt
						: undefined;
				return;
			case "session":
				this.recognized = true;
				this.header ??= record;
				return;
		}
	}

	/** The parsed transcript, or undefined when no records were seen. */
	result(): ParsedMessagesFile<TMessage> | undefined {
		if (!this.recognized) {
			return undefined;
		}
		return {
			messages: this.messages,
			...(this.systemPrompt !== undefined
				? { systemPrompt: this.systemPrompt }
				: {}),
			...(this.header ? { header: this.header } : {}),
			compactions: this.compactions,
		};
	}
}

/**
 * Parse a JSONL transcript in the given view (default `history`). Returns
 * undefined when the contents hold no transcript records at all.
 */
export function parseMessagesFile<TMessage = unknown>(
	contents: string,
	options?: { view?: MessagesFileView },
): ParsedMessagesFile<TMessage> | undefined {
	const reader = new MessagesFileReader<TMessage>(options?.view);
	let cursor = 0;
	while (cursor < contents.length) {
		let end = contents.indexOf("\n", cursor);
		if (end === -1) end = contents.length;
		reader.pushLine(contents.slice(cursor, end));
		cursor = end + 1;
	}
	return reader.result();
}

export function serializeMessagesFileHeader(
	header: Omit<MessagesFileHeader, "type" | "version">,
): string {
	return `${JSON.stringify({
		type: "session",
		version: MESSAGES_FILE_FORMAT_VERSION,
		...header,
	})}\n`;
}

export function serializeMessageRecord(message: unknown): string {
	return `${JSON.stringify({ type: "message", message })}\n`;
}

export function serializeSystemPromptRecord(
	systemPrompt: string | null,
): string {
	return `${JSON.stringify({ type: "system_prompt", system_prompt: systemPrompt })}\n`;
}

export function serializeCompactionRecord(
	record: Omit<MessagesFileCompactionRecord, "type">,
): string {
	return `${JSON.stringify({ type: "compaction", ...record })}\n`;
}

/**
 * Serialize a complete JSONL transcript with no compaction: the messages are
 * both its history and its active context.
 */
export function serializeMessagesFile(input: {
	header: Omit<MessagesFileHeader, "type" | "version">;
	messages: readonly unknown[];
	systemPrompt?: string;
}): string {
	let out = serializeMessagesFileHeader(input.header);
	for (const message of input.messages) {
		out += serializeMessageRecord(message);
	}
	if (input.systemPrompt) {
		out += serializeSystemPromptRecord(input.systemPrompt);
	}
	return out;
}
