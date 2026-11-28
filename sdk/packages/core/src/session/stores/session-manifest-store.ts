import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type * as LlmsProviders from "@cline/llms";
import type { BasicLogger } from "@cline/shared";
import { ensureHookLogDir } from "@cline/shared/storage";
import { nowIso, SessionArtifacts } from "../../services/session-artifacts";
import {
	messagesFileHeaderFromContext,
	normalizeStoredMessageForPersistence,
	resolveMessagesFileContext,
	writeEmptyMessagesFile,
} from "../../services/session-data";
import type {
	SessionMessagesArtifactUploader,
	SessionPersistenceAdapter,
} from "../../types/session";
import {
	type SessionManifest,
	SessionManifestSchema,
} from "../models/session-manifest";
import type { SessionRow } from "../models/session-row";
import { JsonlTranscriptWriter } from "./jsonl-transcript-writer";

function isSafeSessionArtifactId(sessionId: string): boolean {
	return (
		sessionId !== "." &&
		sessionId !== ".." &&
		!sessionId.includes("/") &&
		!sessionId.includes("\\")
	);
}

function sessionRowFromManifest(
	manifest: SessionManifest,
	messagesPath: string,
): SessionRow {
	return {
		sessionId: manifest.session_id,
		source: manifest.source,
		pid: manifest.pid,
		startedAt: manifest.started_at,
		endedAt: manifest.ended_at ?? null,
		exitCode: manifest.exit_code ?? null,
		status: manifest.status,
		statusLock: 0,
		interactive: manifest.interactive,
		provider: manifest.provider,
		model: manifest.model,
		cwd: manifest.cwd,
		workspaceRoot: manifest.workspace_root,
		teamName: manifest.team_name ?? null,
		enableTools: manifest.enable_tools,
		enableSpawn: manifest.enable_spawn,
		enableTeams: manifest.enable_teams,
		parentSessionId: null,
		parentAgentId: null,
		agentId: null,
		conversationId: null,
		isSubagent: false,
		prompt: manifest.prompt ?? null,
		metadata: manifest.metadata ?? null,
		hookPath: "",
		messagesPath,
		updatedAt: nowIso(),
	};
}

/** A compaction to record in a session transcript. */
export interface SessionTranscriptCompaction {
	/**
	 * The active context being replaced, persisted first so the history
	 * keeps everything said before the cut.
	 */
	messages: LlmsProviders.MessageWithMetadata[];
	/** The compacted context that replaces it. */
	compacted: LlmsProviders.MessageWithMetadata[];
	systemPrompt?: string;
	/** What triggered it, e.g. `auto`, `manual`, `imported`. */
	reason?: string;
}

interface PendingSessionMessageWrite {
	messages: LlmsProviders.MessageWithMetadata[];
	systemPrompt?: string;
	/** Set for a compaction, which is never coalesced with other writes. */
	compaction?: SessionTranscriptCompaction;
	waiters: Array<{
		resolve: () => void;
		reject: (error: unknown) => void;
	}>;
}

interface SessionMessageWriteState {
	/** Writes that arrived while one was in flight, in order. */
	queue: PendingSessionMessageWrite[];
}

export class SessionManifestStore {
	readonly artifacts: SessionArtifacts;
	private readonly messageWrites = new Map<string, SessionMessageWriteState>();
	private readonly transcriptWriter = new JsonlTranscriptWriter();

	constructor(
		private readonly adapter: SessionPersistenceAdapter,
		private readonly messagesArtifactUploader?: SessionMessagesArtifactUploader,
		private readonly logger?: BasicLogger,
	) {
		this.artifacts = new SessionArtifacts(() => this.ensureSessionsDir());
	}

	ensureSessionsDir(): string {
		return this.adapter.ensureSessionsDir();
	}

	initializeMessagesFile(
		row: SessionRow,
		path: string,
		startedAt: string,
	): void {
		this.transcriptWriter.forget(path);
		writeEmptyMessagesFile(path, startedAt, resolveMessagesFileContext(row));
	}

	writeSessionManifest(manifestPath: string, manifest: SessionManifest): void {
		mkdirSync(dirname(manifestPath), { recursive: true });
		writeFileSync(
			manifestPath,
			`${JSON.stringify(SessionManifestSchema.parse(manifest), null, 2)}\n`,
			"utf8",
		);
	}

	readSessionManifest(sessionId: string): SessionManifest | undefined {
		return this.readManifestFile(sessionId).manifest;
	}

	/**
	 * Asynchronously read only the manifest `metadata.title`.
	 *
	 * The session-listing hot path needs nothing from the manifest except the
	 * title, but the manifest JSON can be large (it embeds metadata and prompt
	 * text). This reads the file off the event-loop thread and pulls the title
	 * out of the parsed JSON directly, skipping the full `SessionManifestSchema`
	 * (Zod) validation that `readSessionManifest` performs. On any error (missing
	 * file, malformed JSON, non-string title) it resolves to `undefined` so
	 * callers fall back to the row metadata/prompt title.
	 */
	async readSessionManifestTitle(
		sessionId: string,
	): Promise<string | undefined> {
		const manifestPath = this.artifacts.sessionManifestPath(sessionId, false);
		let raw: string;
		try {
			raw = await readFile(manifestPath, "utf8");
		} catch {
			return undefined;
		}
		try {
			const parsed = JSON.parse(raw) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return undefined;
			}
			const metadata = (parsed as { metadata?: unknown }).metadata;
			if (
				!metadata ||
				typeof metadata !== "object" ||
				Array.isArray(metadata)
			) {
				return undefined;
			}
			const title = (metadata as { title?: unknown }).title;
			return typeof title === "string" ? title : undefined;
		} catch {
			return undefined;
		}
	}

	readManifestFile(sessionId: string): {
		path: string;
		manifest?: SessionManifest;
	} {
		const manifestPath = this.artifacts.sessionManifestPath(sessionId, false);
		if (!existsSync(manifestPath)) {
			return { path: manifestPath };
		}
		try {
			return {
				path: manifestPath,
				manifest: SessionManifestSchema.parse(
					JSON.parse(readFileSync(manifestPath, "utf8")) as SessionManifest,
				),
			};
		} catch {
			return { path: manifestPath };
		}
	}

	readSessionRowFromManifest(sessionId: string): SessionRow | undefined {
		if (!isSafeSessionArtifactId(sessionId)) {
			return undefined;
		}
		const { manifest } = this.readManifestFile(sessionId);
		if (!manifest || manifest.session_id !== sessionId) {
			return undefined;
		}
		return sessionRowFromManifest(
			manifest,
			this.artifacts.sessionMessagesPath(sessionId),
		);
	}

	/**
	 * Resolve the session row backing a message write, re-adopting it from the
	 * on-disk manifest when the index was rebuilt or the artifacts were restored.
	 */
	private async resolveSessionRow(sessionId: string): Promise<SessionRow> {
		const indexed = await this.adapter.getSession(sessionId);
		if (indexed) {
			return indexed;
		}
		const adopted = this.readSessionRowFromManifest(sessionId);
		if (!adopted) {
			throw new Error(
				`Cannot persist messages for unknown session: ${sessionId}`,
			);
		}
		await this.adapter.upsertSession(adopted);
		this.logger?.debug("Re-adopted session row from manifest", { sessionId });
		return adopted;
	}

	/**
	 * Persist the session's active context (see `JsonlTranscriptWriter`).
	 * Writes are coalesced per session: while one write (and its upload) is in
	 * flight, a later request replaces a queued plain write instead of
	 * queueing behind it, so a long run builds at most one serialized
	 * transcript at a time and skips snapshots that a newer one already
	 * supersedes. Each returned promise settles once a write carrying that
	 * request's messages, or a newer set, has finished.
	 */
	persistSessionMessages(
		sessionId: string,
		messages: LlmsProviders.MessageWithMetadata[],
		systemPrompt?: string,
	): Promise<void> {
		return this.enqueueMessageWrite(sessionId, { messages, systemPrompt });
	}

	/**
	 * Record a compaction: the transcript keeps `messages` as history and
	 * `compacted` becomes the active context later writes are relative to.
	 * Ordered with message writes and never coalesced away.
	 */
	persistSessionCompaction(
		sessionId: string,
		compaction: SessionTranscriptCompaction,
	): Promise<void> {
		return this.enqueueMessageWrite(sessionId, {
			messages: compaction.messages,
			systemPrompt: compaction.systemPrompt,
			compaction,
		});
	}

	private enqueueMessageWrite(
		sessionId: string,
		request: Omit<PendingSessionMessageWrite, "waiters">,
	): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const waiter = { resolve, reject };
			const inFlight = this.messageWrites.get(sessionId);
			if (inFlight) {
				const last = inFlight.queue.at(-1);
				if (last && !last.compaction && !request.compaction) {
					last.messages = request.messages;
					last.systemPrompt = request.systemPrompt;
					last.waiters.push(waiter);
				} else {
					inFlight.queue.push({ ...request, waiters: [waiter] });
				}
				return;
			}
			const state: SessionMessageWriteState = { queue: [] };
			this.messageWrites.set(sessionId, state);
			void this.drainMessageWrites(sessionId, state, {
				...request,
				waiters: [waiter],
			});
		});
	}

	private async drainMessageWrites(
		sessionId: string,
		state: SessionMessageWriteState,
		first: PendingSessionMessageWrite,
	): Promise<void> {
		let job: PendingSessionMessageWrite | undefined = first;
		try {
			while (job) {
				try {
					await this.writeSessionMessages(sessionId, job);
					for (const waiter of job.waiters) waiter.resolve();
				} catch (error) {
					for (const waiter of job.waiters) waiter.reject(error);
				}
				job = state.queue.shift();
			}
		} finally {
			this.messageWrites.delete(sessionId);
		}
	}

	private async writeSessionMessages(
		sessionId: string,
		job: PendingSessionMessageWrite,
	): Promise<void> {
		const row = await this.resolveSessionRow(sessionId);
		const path =
			typeof row.messagesPath === "string" && row.messagesPath.trim().length > 0
				? row.messagesPath
				: this.artifacts.sessionMessagesPath(sessionId);
		const input = {
			path,
			header: messagesFileHeaderFromContext(resolveMessagesFileContext(row)),
			messages: job.messages,
			systemPrompt: job.systemPrompt,
			normalize: normalizeStoredMessageForPersistence,
		};
		if (job.compaction) {
			this.transcriptWriter.compact({
				...input,
				compacted: job.compaction.compacted,
				reason: job.compaction.reason,
			});
		} else {
			this.transcriptWriter.write(input);
		}
		if (!this.messagesArtifactUploader) {
			return;
		}
		try {
			// `contents` is read from disk only if the uploader asks for it; most
			// uploaders return early when the session has no remote storage.
			let contents: string | undefined;
			await this.messagesArtifactUploader.uploadMessagesFile({
				sessionId,
				path,
				get contents() {
					contents ??= readFileSync(path, "utf8");
					return contents;
				},
				row,
			});
		} catch (error) {
			this.logger?.debug("Failed to upload persisted session messages", {
				sessionId,
				error,
			});
		}
	}

	appendStaleSessionHookLog(
		detectedAt: string,
		sessionId: string,
		pid: number,
		reason: string,
		source: string,
	): void {
		const envPath = process.env.CLINE_HOOKS_LOG_PATH?.trim() || undefined;
		const logPath = envPath ?? join(ensureHookLogDir(), "hooks.jsonl");
		appendFileSync(
			logPath,
			`${JSON.stringify({
				ts: detectedAt,
				hookName: "session_shutdown",
				reason,
				sessionId,
				pid,
				source,
			})}\n`,
			"utf8",
		);
	}
}
