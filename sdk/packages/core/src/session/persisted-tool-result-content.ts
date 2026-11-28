import type { ToolResultContent } from "@cline/shared";

/**
 * Preserve the runtime tool-output serialization used by canonical session
 * persistence. This intentionally remains internal to Core because the
 * historical codec accepts a wider runtime value set than the public
 * `ToolResultContent` type describes.
 */
export function toPersistedToolResultContent(
	output: unknown,
): ToolResultContent["content"] {
	if (typeof output === "string") {
		return output;
	}
	if (Array.isArray(output)) {
		// Structured local and provider tool outputs are persisted as arrays even
		// when their entries are not media/text blocks (for example Cline
		// ToolOperationResult objects and Anthropic web_search_result objects).
		return output as ToolResultContent["content"];
	}
	// Keep this identical to the canonical AgentMessage codec. Undefined and
	// circular values intentionally retain that codec's existing behavior.
	if (output === null || typeof output !== "object") {
		return JSON.stringify(output) as ToolResultContent["content"];
	}
	// The transcript is re-encoded on every message and every turn, so an
	// object output would otherwise be re-serialized into a fresh copy each
	// time. Tool outputs are not mutated once produced, so the serialized
	// form can be shared for as long as the output object itself is alive.
	const cached = serializedOutputs.get(output);
	if (cached !== undefined) {
		return cached as ToolResultContent["content"];
	}
	const serialized = JSON.stringify(output);
	if (typeof serialized === "string") {
		serializedOutputs.set(output, serialized);
	}
	return serialized as ToolResultContent["content"];
}

const serializedOutputs = new WeakMap<object, string>();
