import { join } from "node:path";
import { MESSAGES_FILE_SUFFIX } from "../session/messages-file";

/** Path of the transcript for `stem` (a session id or child file stem) in `dir`. */
export function messagesFilePath(dir: string, stem: string): string {
	return join(dir, `${stem}${MESSAGES_FILE_SUFFIX}`);
}
