import { createAgentRuntime } from "@cline/agents";
import {
	type AgentConfig,
	type AgentMessage,
	type AgentModel,
	createTool,
} from "@cline/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageBuilder } from "../../session/services/message-builder";
import { SessionRuntime } from "./session-runtime-orchestrator";

function textOf(message: AgentMessage | undefined): string {
	return (message?.content ?? [])
		.map((part) => ("text" in part ? String(part.text) : ""))
		.join("");
}

function createSession(
	overrides: Partial<AgentConfig>,
	seen: AgentMessage[][],
): SessionRuntime {
	let calls = 0;
	const model: AgentModel = {
		async stream(request) {
			const call = calls++;
			seen.push(request.messages.map((message) => structuredClone(message)));
			return (async function* () {
				if (call === 0) {
					yield {
						type: "tool-call-delta" as const,
						toolCallId: "call_0",
						toolName: "lookup",
						inputText: JSON.stringify({ key: "a" }),
					};
					yield { type: "finish" as const, reason: "tool-calls" as const };
				} else {
					yield { type: "text-delta" as const, text: "done" };
					yield { type: "finish" as const, reason: "stop" as const };
				}
			})();
		},
	};
	const lookup = createTool<{ key: string }, string>({
		name: "lookup",
		description: "Look a key up.",
		inputSchema: {
			type: "object",
			properties: { key: { type: "string" } },
			required: ["key"],
		},
		execute: async ({ key }) => `value for ${key}`,
	});
	return new SessionRuntime(
		{
			providerId: "anthropic",
			modelId: "claude-3-5-sonnet",
			apiKey: "test",
			sessionId: "request-build",
			systemPrompt: "test",
			tools: [lookup as never],
			prepareTurn: async () => undefined,
			...overrides,
		},
		{
			createAgentRuntimeImpl: (config) =>
				createAgentRuntime({ ...config, model }),
		},
	);
}

describe("SessionRuntime provider request build", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("builds the provider request once per model call when nothing edits it", async () => {
		const build = vi.spyOn(MessageBuilder.prototype, "buildForApi");
		const seen: AgentMessage[][] = [];
		const session = createSession({}, seen);
		try {
			const result = await session.run("look it up");
			expect(result.text).toBe("done");
		} finally {
			await session.shutdown();
		}

		expect(seen).toHaveLength(2);
		// One build per request: the prepareTurn bridge's build is reused by
		// the beforeModel bridge instead of being repeated.
		expect(build).toHaveBeenCalledTimes(2);
		expect(textOf(seen[0][0])).toContain("look it up");
		const toolResult = seen[1].find((message) => message.role === "tool");
		expect(JSON.stringify(toolResult?.content)).toContain("value for a");
	});

	it("rebuilds from the edited request when a hook edits it in place", async () => {
		const build = vi.spyOn(MessageBuilder.prototype, "buildForApi");
		const seen: AgentMessage[][] = [];
		const session = createSession(
			{
				hooks: {
					beforeModel: async ({ request }) => {
						const part = request.messages[0]?.content[0];
						if (part && "text" in part) {
							(part as { text: string }).text = "edited by hook";
						}
						return undefined;
					},
				},
			},
			seen,
		);
		try {
			await session.run("look it up");
		} finally {
			await session.shutdown();
		}

		expect(seen).toHaveLength(2);
		// The in-place edit is detected, so each request is built again from
		// the edited messages and the model sees the edit.
		expect(build).toHaveBeenCalledTimes(4);
		expect(textOf(seen[0][0])).toContain("edited by hook");
		expect(textOf(seen[1][0])).toContain("edited by hook");
		// The transcript itself is not changed by the edit.
		expect(JSON.stringify(session.getMessages()[0])).toContain("look it up");
	});

	it("rebuilds when compaction replaces the request messages", async () => {
		const build = vi.spyOn(MessageBuilder.prototype, "buildForApi");
		const seen: AgentMessage[][] = [];
		const session = createSession(
			{
				prepareTurn: async (context) => ({
					messages: [
						{ role: "user", content: "compacted summary" },
						...context.messages.slice(1),
					],
				}),
			},
			seen,
		);
		try {
			await session.run("look it up");
		} finally {
			await session.shutdown();
		}

		expect(seen).toHaveLength(2);
		expect(build).toHaveBeenCalledTimes(4);
		expect(textOf(seen[0][0])).toContain("compacted summary");
	});
});
