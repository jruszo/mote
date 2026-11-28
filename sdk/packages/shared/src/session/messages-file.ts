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
 * ```
 *
 * - The first line is the session header.
 * - `message` records are the transcript, in order.
 * - The last `system_prompt` record wins; `null` clears it.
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

export interface ParsedMessagesFile<TMessage = unknown> {
	messages: TMessage[];
	systemPrompt?: string;
	header?: Record<string, unknown>;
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

/**
 * Parse a JSONL transcript. Returns undefined when the contents hold no
 * transcript records at all.
 */
export function parseMessagesFile<TMessage = unknown>(
	contents: string,
): ParsedMessagesFile<TMessage> | undefined {
	const messages: TMessage[] = [];
	let systemPrompt: string | undefined;
	let header: Record<string, unknown> | undefined;
	let recognized = false;
	let cursor = contents.charCodeAt(0) === 0xfeff ? 1 : 0;
	while (cursor < contents.length) {
		let end = contents.indexOf("\n", cursor);
		if (end === -1) end = contents.length;
		const line = contents.slice(cursor, end).trim();
		cursor = end + 1;
		if (!line) continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(record)) continue;
		if (record.type === "message") {
			recognized = true;
			if (record.message !== undefined) {
				messages.push(record.message as TMessage);
			}
		} else if (record.type === "system_prompt") {
			recognized = true;
			systemPrompt =
				typeof record.system_prompt === "string"
					? record.system_prompt
					: undefined;
		} else if (record.type === "session") {
			recognized = true;
			header ??= record;
		}
	}
	if (!recognized) {
		return undefined;
	}
	return {
		messages,
		...(systemPrompt !== undefined ? { systemPrompt } : {}),
		...(header ? { header } : {}),
	};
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

/** Serialize a complete JSONL transcript. */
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
