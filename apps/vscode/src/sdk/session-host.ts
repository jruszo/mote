import type {
	ClineCoreListHistoryOptions,
	ClineCoreStartInput,
	CompareCheckpointInput,
	CompareCheckpointResult,
	CoreSessionEvent,
	HookEventPayload,
	PendingPromptMutationResult,
	PendingPromptsDeleteInput,
	PendingPromptsListInput,
	PendingPromptsUpdateInput,
	ReadSessionMessagesOptions,
	RestoreInput,
	RestoreResult,
	SendSessionInput,
	SessionAccumulatedUsage,
	SessionCompactionInput,
	SessionHistoryRecord,
	SessionPendingPrompt,
	SessionRecord,
	StartSessionInput,
	StartSessionResult,
} from "@cline/core"
import type { AgentResult } from "@cline/shared"

export interface SdkSessionHost {
	readonly runtimeAddress: string | undefined
	start(input: StartSessionInput): Promise<StartSessionResult>
	start(input: ClineCoreStartInput): Promise<StartSessionResult>
	send(input: SendSessionInput): Promise<AgentResult | undefined>
	getAccumulatedUsage(sessionId: string): Promise<SessionAccumulatedUsage | undefined>
	abort(sessionId: string, reason?: unknown): Promise<void>
	stop(sessionId: string): Promise<void>
	dispose(reason?: string): Promise<void>
	get(sessionId: string): Promise<SessionRecord | undefined>
	list(limit?: number, options?: Omit<ClineCoreListHistoryOptions, "limit">): Promise<SessionHistoryRecord[]>
	listHistory(options?: ClineCoreListHistoryOptions): Promise<SessionHistoryRecord[]>
	delete(sessionId: string): Promise<boolean>
	/**
	 * The persisted transcript: its `history` (default, every message as
	 * produced) or its `active` context (after the last compaction).
	 */
	readMessages(sessionId: string, options?: ReadSessionMessagesOptions): Promise<SdkInitialMessages>
	/**
	 * The session's active context (or, with `{ view: "history" }`, its whole
	 * history), preferring the live in-memory conversation when the session is
	 * still resident, so an in-flight (or just-aborted) turn is not lost to the
	 * persisted transcript lagging behind.
	 */
	readLiveMessages?(sessionId: string, options?: ReadSessionMessagesOptions): Promise<SdkInitialMessages>
	/** Replace the session's active context with a compaction of it (manual compact). */
	applySessionCompaction?(sessionId: string, input: SessionCompactionInput): Promise<{ updated: boolean }>
	restore(input: RestoreInput): Promise<RestoreResult>
	/** Diffs a checkpoint snapshot against the current working tree. */
	compareCheckpoint?(input: CompareCheckpointInput): Promise<CompareCheckpointResult>
	update(
		sessionId: string,
		updates: {
			prompt?: string | null
			metadata?: Record<string, unknown> | null
			title?: string | null
		},
	): Promise<{ updated: boolean }>
	handleHookEvent(payload: HookEventPayload): Promise<void>
	pendingPrompts(action: "list", input: PendingPromptsListInput): Promise<SessionPendingPrompt[]>
	pendingPrompts(action: "update", input: PendingPromptsUpdateInput): Promise<PendingPromptMutationResult>
	pendingPrompts(action: "delete", input: PendingPromptsDeleteInput): Promise<PendingPromptMutationResult>
	subscribe(listener: (event: CoreSessionEvent) => void): () => void
	updateSessionModel?(sessionId: string, modelId: string): Promise<void>
}

export type SdkInitialMessages = NonNullable<StartSessionInput["initialMessages"]>

/**
 * Reads the conversation a session continues from: its active context (the
 * messages after its last compaction). The persisted transcript is written
 * after Core reports a turn done, so a host that tracks live sessions is
 * asked for the in-memory conversation first; the persisted active context
 * is the answer for a host that does not, or for a session that is no longer
 * resident. Use this to seed a session that continues the conversation.
 */
export function readCurrentContext(
	sessionHost: Pick<SdkSessionHost, "readMessages" | "readLiveMessages">,
	sessionId: string,
): Promise<SdkInitialMessages> {
	return sessionHost.readLiveMessages?.(sessionId) ?? sessionHost.readMessages(sessionId, { view: "active" })
}

/**
 * Reads a session's whole history, as the user sees it, including messages of
 * a resident session not persisted yet. Every reader that maps a visible
 * message to its position in the conversation (edits, checkpoints) must use
 * this, so that a lookup and the edit it enables agree on which messages
 * exist.
 */
export function readHistoryMessages(
	sessionHost: Pick<SdkSessionHost, "readMessages" | "readLiveMessages">,
	sessionId: string,
): Promise<SdkInitialMessages> {
	return sessionHost.readLiveMessages?.(sessionId, { view: "history" }) ?? sessionHost.readMessages(sessionId)
}
