import type { ClineCore } from "@cline/core";
import type { MessageWithMetadata } from "@cline/shared";

export async function loadInteractiveResumeMessages(
	sessionManager: ClineCore,
	resumeSessionId?: string,
): Promise<MessageWithMetadata[] | undefined> {
	const target = resumeSessionId?.trim();
	if (!target) {
		return undefined;
	}
	// A resumed session continues from its active context (the messages
	// after the last compaction); the history stays on disk for display.
	return await sessionManager.readMessages(target, { view: "active" });
}
