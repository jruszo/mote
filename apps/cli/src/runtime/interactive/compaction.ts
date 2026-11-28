import {
	createContextCompactionPrepareTurn,
	type ProviderConfig,
	type ProviderSettings,
	type ProviderSettingsManager,
	type ReasoningSettings,
	toProviderConfig,
} from "@cline/core";
import type { MessageWithMetadata } from "@cline/shared";
import type { Config } from "../../utils/types";

const FALLBACK_MANUAL_COMPACTION_MAX_INPUT_TOKENS = 64_000;

function resolveCompactionReasoningSettings(
	config: Config,
	stored: ProviderSettings | undefined,
): ReasoningSettings | undefined {
	if (config.reasoningEffort) {
		return { enabled: true, effort: config.reasoningEffort };
	}
	return stored?.reasoning;
}

export function resolveCompactionProviderConfig(
	config: Config,
	providerSettingsManager: ProviderSettingsManager,
): ProviderConfig {
	const stored = providerSettingsManager.getProviderSettings(config.providerId);
	const providerConfig = toProviderConfig({
		...(stored ?? {}),
		provider: config.providerId,
		model: config.modelId,
		apiKey: config.apiKey || stored?.apiKey,
		baseUrl: config.baseUrl ?? stored?.baseUrl,
		headers: config.headers ?? stored?.headers,
		reasoning: resolveCompactionReasoningSettings(config, stored),
	} satisfies ProviderSettings);
	const base = {
		...providerConfig,
		...(config.providerConfig ?? {}),
	};
	return {
		...base,
		providerId: base.providerId ?? config.providerId,
		modelId: base.modelId ?? config.modelId,
		knownModels: base.knownModels ?? config.knownModels,
	};
}

export async function compactInteractiveMessages(input: {
	config: Config;
	providerSettingsManager: ProviderSettingsManager;
	sessionId: string;
	messages: MessageWithMetadata[];
	abortSignal?: AbortSignal;
}): Promise<{
	/** The compacted context, or undefined when nothing was compacted. */
	compaction?: { messages: MessageWithMetadata[]; systemPrompt?: string };
}> {
	const modelInfo = input.config.knownModels?.[input.config.modelId];
	const compactionModelInfo = modelInfo
		? {
				...modelInfo,
				id: modelInfo.id ?? input.config.modelId,
			}
		: {
				id: input.config.modelId,
				maxInputTokens: FALLBACK_MANUAL_COMPACTION_MAX_INPUT_TOKENS,
			};
	const compact = createContextCompactionPrepareTurn(
		{
			providerConfig: resolveCompactionProviderConfig(
				input.config,
				input.providerSettingsManager,
			),
			providerId: input.config.providerId,
			modelId: input.config.modelId,
			compaction: {
				...input.config.compaction,
				enabled: true,
			},
			logger: input.config.logger,
			// Forward telemetry + sessionId so manual compactions emit
			// `task.compaction_executed` / `task.compaction_skipped` events
			// alongside auto compactions.
			telemetry: input.config.telemetry,
			sessionId: input.sessionId,
		},
		{ mode: "manual" },
	);
	if (!compact) {
		return {};
	}
	// `messages` is the session's active context (the summary of any earlier
	// compaction plus what followed it), so `/compact` compacts what the model
	// currently sees rather than re-reading the whole history.
	const conversationMessages = input.messages.filter(
		(message) => message.metadata?.displayOnly !== true,
	);
	const result = await compact({
		agentId: "cli",
		conversationId: input.sessionId,
		parentAgentId: null,
		iteration: 0,
		messages: conversationMessages,
		apiMessages: conversationMessages,
		abortSignal: input.abortSignal ?? new AbortController().signal,
		systemPrompt: "",
		tools: [],
		model: {
			id: input.config.modelId,
			provider: input.config.providerId,
			info: compactionModelInfo,
		},
	});
	if (!result?.messages) {
		return {};
	}
	return {
		compaction: {
			messages: result.messages,
			...(result.systemPrompt !== undefined
				? { systemPrompt: result.systemPrompt }
				: {}),
		},
	};
}
