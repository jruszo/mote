import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import type * as LlmsProviders from "@cline/llms";
import { MessagesFileReader, type MessagesFileView } from "@cline/shared";
import type { HookEventPayload } from "../../hooks";
import type { CoreSessionEvent } from "../../types/events";
import type {
	RuntimeHostSubscribeOptions,
	SessionAccumulatedUsage,
} from "./runtime-host";

export class RuntimeHostEventBus {
	private readonly listeners = new Set<{
		listener: (event: CoreSessionEvent) => void;
		sessionId?: string;
	}>();

	subscribe(
		listener: (event: CoreSessionEvent) => void,
		options?: RuntimeHostSubscribeOptions,
	): () => void {
		const entry = {
			listener,
			sessionId: options?.sessionId?.trim() || undefined,
		};
		this.listeners.add(entry);
		return () => {
			this.listeners.delete(entry);
		};
	}

	emit(event: CoreSessionEvent): void {
		const sessionId = event.payload.sessionId?.trim();
		for (const entry of this.listeners) {
			if (entry.sessionId && entry.sessionId !== sessionId) {
				continue;
			}
			entry.listener(event);
		}
	}

	get size(): number {
		return this.listeners.size;
	}
}

// Returns the persisted messages verbatim. User messages keep their
// runtime-generated <user_input mode="..."> wrappers and <mode_notice>
// elements: they are the durable record of which mode each message was sent
// in, and session restarts re-seed new sessions through this read path, so
// stripping here would launder that history off disk (and out of the model's
// context) a little more on every restart. Display surfaces are responsible
// for their own formatting via formatDisplayUserInput.
//
// The file is streamed line by line and only the requested view is kept:
// `history` (the default) is every message as produced, for display, export
// and search; `active` is the context after the last compaction, which is
// what a resumed session is seeded with.
export async function readPersistedMessagesFile(
	messagesPath?: string | null,
	options?: { view?: MessagesFileView },
): Promise<LlmsProviders.MessageWithMetadata[]> {
	return (await readPersistedTranscript(messagesPath, options)).messages;
}

/**
 * Both views of a transcript from one streamed read: its history and its
 * active context.
 */
export async function readPersistedTranscriptViews(
	messagesPath?: string | null,
): Promise<{
	history: LlmsProviders.MessageWithMetadata[];
	active: LlmsProviders.MessageWithMetadata[];
}> {
	const path = messagesPath?.trim();
	if (!path || !existsSync(path)) return { history: [], active: [] };
	const history = new MessagesFileReader<LlmsProviders.MessageWithMetadata>(
		"history",
	);
	const active = new MessagesFileReader<LlmsProviders.MessageWithMetadata>(
		"active",
	);
	try {
		const lines = createInterface({
			input: createReadStream(path, { encoding: "utf8" }),
			crlfDelay: Number.POSITIVE_INFINITY,
		});
		for await (const line of lines) {
			history.pushLine(line);
			active.pushLine(line);
		}
	} catch {
		return { history: [], active: [] };
	}
	return {
		history: history.result()?.messages ?? [],
		active: active.result()?.messages ?? [],
	};
}

/** Like `readPersistedMessagesFile`, with the recorded system prompt. */
export async function readPersistedTranscript(
	messagesPath?: string | null,
	options?: { view?: MessagesFileView },
): Promise<{
	messages: LlmsProviders.MessageWithMetadata[];
	systemPrompt?: string;
}> {
	const path = messagesPath?.trim();
	if (!path || !existsSync(path)) return { messages: [] };
	const reader = new MessagesFileReader<LlmsProviders.MessageWithMetadata>(
		options?.view,
	);
	try {
		const lines = createInterface({
			input: createReadStream(path, { encoding: "utf8" }),
			crlfDelay: Number.POSITIVE_INFINITY,
		});
		for await (const line of lines) reader.pushLine(line);
	} catch {
		return { messages: [] };
	}
	const parsed = reader.result();
	return {
		messages: parsed?.messages ?? [],
		...(parsed?.systemPrompt !== undefined
			? { systemPrompt: parsed.systemPrompt }
			: {}),
	};
}

export function cloneAccumulatedUsage(
	usage: SessionAccumulatedUsage | undefined,
): SessionAccumulatedUsage | undefined {
	return usage ? { ...usage } : undefined;
}

type HookAuditBackend = {
	queueSpawnRequest(payload: HookEventPayload): Promise<void>;
	upsertSubagentSessionFromHook(
		payload: HookEventPayload,
	): Promise<string | undefined>;
	appendSubagentHookAudit(
		sessionId: string,
		payload: HookEventPayload,
	): Promise<void>;
	applySubagentStatus(
		sessionId: string,
		payload: HookEventPayload,
	): Promise<void>;
};

export async function replaySubagentHookEvent(
	payload: HookEventPayload,
	backend: HookAuditBackend,
): Promise<void> {
	const shouldTouchSessions =
		payload.hookName === "tool_call" || !!payload.parent_agent_id;
	if (!shouldTouchSessions) {
		return;
	}
	await backend.queueSpawnRequest(payload);
	const subSessionId = await backend.upsertSubagentSessionFromHook(payload);
	if (!subSessionId) {
		return;
	}
	await backend.appendSubagentHookAudit(subSessionId, payload);
	await backend.applySubagentStatus(subSessionId, payload);
}
