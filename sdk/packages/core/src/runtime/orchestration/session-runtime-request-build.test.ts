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

	it("rebuilds from the messages a hook returns", async () => {
		const build = vi.spyOn(MessageBuilder.prototype, "buildForApi");
		const seen: AgentMessage[][] = [];
		const session = createSession(
			{
				hooks: {
					beforeModel: async ({ request }) => ({
						messages: request.messages.map((message, index) =>
							index === 0
								? {
										...message,
										content: [
											{ type: "text" as const, text: "edited by hook" },
										],
									}
								: message,
						),
					}),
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
		// The returned messages differ from the prepareTurn build's input, so
		// each request is built again from them and the model sees the edit.
		expect(build).toHaveBeenCalledTimes(4);
		expect(textOf(seen[0][0])).toContain("edited by hook");
		expect(textOf(seen[1][0])).toContain("edited by hook");
		// The transcript itself is not changed by the edit.
		expect(JSON.stringify(session.getMessages()[0])).toContain("look it up");
	});

	it("rejects in-place edits to request messages", async () => {
		const seen: AgentMessage[][] = [];
		const session = createSession(
			{
				hooks: {
					beforeModel: async ({ request }) => {
						const part = request.messages[0]?.content[0];
						(part as { text: string }).text = "edited in place";
						return undefined;
					},
				},
			},
			seen,
		);
		try {
			// The edit throws inside the hook; the run reports it as its error.
			const result = await session.run("look it up");
			expect(result.text).toMatch(/read only property/i);
		} finally {
			await session.shutdown();
		}
		expect(seen).toHaveLength(0);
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

	it("makes a compaction the transcript and records the replaced messages", async () => {
		const seen: AgentMessage[][] = [];
		const onTranscriptCompacted = vi.fn();
		let compactions = 0;
		const session = createSession(
			{
				prepareTurn: async (context) => {
					// Compact once, before the second model call.
					if (context.iteration < 2 || compactions > 0) return undefined;
					compactions++;
					return {
						messages: [
							{ role: "user", content: "compacted summary" },
							...context.messages.slice(-2),
						],
						replaceTranscript: true,
					};
				},
				onTranscriptCompacted,
			},
			seen,
		);
		try {
			const result = await session.run("look it up");
			expect(result.text).toBe("done");
		} finally {
			await session.shutdown();
		}

		expect(seen).toHaveLength(2);
		expect(textOf(seen[1][0])).toContain("compacted summary");
		// The host was given everything said before the cut.
		expect(onTranscriptCompacted).toHaveBeenCalledTimes(1);
		const [{ messages: replaced, compacted }] =
			onTranscriptCompacted.mock.calls[0];
		expect(replaced).toHaveLength(3);
		expect(JSON.stringify(replaced[0])).toContain("look it up");
		expect(compacted).toHaveLength(3);
		// The transcript is now the compacted context plus the final answer;
		// the original prompt is no longer held in memory.
		const transcript = session.getMessages();
		expect(transcript).toHaveLength(4);
		expect(JSON.stringify(transcript[0])).toContain("compacted summary");
		expect(JSON.stringify(transcript)).not.toContain("look it up");
		expect(JSON.stringify(transcript.at(-1))).toContain("done");
	});
});
