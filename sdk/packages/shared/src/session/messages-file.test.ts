import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { messagesFilePath } from "../storage/messages-file-path";
import {
	isMessagesFileName,
	messagesFileStem,
	parseMessagesFile,
	serializeCompactionRecord,
	serializeMessageRecord,
	serializeMessagesFile,
	serializeSystemPromptRecord,
} from "./messages-file";

const user = { role: "user", content: "hi" };
const assistant = {
	role: "assistant",
	content: [{ type: "text", text: "yo" }],
};

describe("parseMessagesFile", () => {
	it("round-trips a JSONL transcript", () => {
		const contents = serializeMessagesFile({
			header: { agent: "lead", sessionId: "s1", origin: { source: "cli" } },
			messages: [user, assistant],
			systemPrompt: "sys",
		});
		expect(parseMessagesFile(contents)).toEqual({
			messages: [user, assistant],
			systemPrompt: "sys",
			header: {
				type: "session",
				version: 1,
				agent: "lead",
				sessionId: "s1",
				origin: { source: "cli" },
			},
			compactions: 0,
		});
	});

	it("reads a header-only JSONL transcript as empty", () => {
		const contents = serializeMessagesFile({ header: {}, messages: [] });
		expect(parseMessagesFile(contents)).toMatchObject({
			messages: [],
		});
	});

	it("uses the last system prompt record, and null clears it", () => {
		const header = serializeMessagesFile({ header: {}, messages: [user] });
		expect(
			parseMessagesFile(
				header +
					serializeSystemPromptRecord("one") +
					serializeSystemPromptRecord("two"),
			)?.systemPrompt,
		).toBe("two");
		expect(
			parseMessagesFile(
				header +
					serializeSystemPromptRecord("one") +
					serializeSystemPromptRecord(null),
			),
		).not.toHaveProperty("systemPrompt");
	});

	it("skips a truncated last line", () => {
		const contents =
			serializeMessagesFile({ header: {}, messages: [user] }) +
			serializeMessageRecord(assistant).slice(0, 20);
		expect(parseMessagesFile(contents)?.messages).toEqual([user]);
	});

	it("ignores legacy single-document JSON", () => {
		expect(
			parseMessagesFile(JSON.stringify({ version: 1, messages: [user] })),
		).toBeUndefined();
		expect(parseMessagesFile(JSON.stringify([user]))).toBeUndefined();
	});

	it("recovers messages when the header line is damaged", () => {
		const contents = `{"type":"sess\n${serializeMessageRecord(user)}`;
		expect(parseMessagesFile(contents)).toMatchObject({
			messages: [user],
		});
	});

	it("tolerates a byte order mark and leading whitespace", () => {
		const contents = `﻿\n  ${serializeMessagesFile({ header: {}, messages: [user] })}`;
		expect(parseMessagesFile(contents)?.messages).toEqual([user]);
	});

	it("returns undefined for empty or unrecognizable contents", () => {
		expect(parseMessagesFile("")).toBeUndefined();
		expect(parseMessagesFile("  \n")).toBeUndefined();
		expect(parseMessagesFile("not json\nat all")).toBeUndefined();
	});
});

describe("messages file names", () => {
	it("recognizes the JSONL transcript suffix", () => {
		expect(isMessagesFileName("a.messages.jsonl")).toBe(true);
		expect(isMessagesFileName("a.messages.json")).toBe(false);
		expect(messagesFileStem("a__b.messages.jsonl")).toBe("a__b");
		expect(messagesFileStem("a.messages.json")).toBeUndefined();
		expect(messagesFilePath("/tmp/s", "s1")).toBe(
			join("/tmp/s", "s1.messages.jsonl"),
		);
	});
});

describe("compaction records", () => {
	const summary = { role: "user", content: "summary of earlier work" };
	const later = { role: "assistant", content: "after compaction" };
	const compacted =
		serializeMessagesFile({ header: {}, messages: [user, assistant] }) +
		serializeCompactionRecord({ carried: 2, reason: "auto" }) +
		serializeMessageRecord(summary) +
		serializeMessageRecord(assistant) +
		serializeMessageRecord(later);

	it("reads history without the carried copies", () => {
		expect(parseMessagesFile(compacted)?.messages).toEqual([
			user,
			assistant,
			later,
		]);
	});

	it("reads the active context from the last compaction on", () => {
		const twice =
			compacted +
			serializeCompactionRecord({ carried: 1 }) +
			serializeMessageRecord(summary);
		expect(parseMessagesFile(twice, { view: "active" })).toMatchObject({
			messages: [summary],
			compactions: 2,
		});
		expect(parseMessagesFile(compacted, { view: "active" })?.messages).toEqual([
			summary,
			assistant,
			later,
		]);
	});

	it("treats a file without compaction as its own active context", () => {
		const plain = serializeMessagesFile({ header: {}, messages: [user] });
		expect(parseMessagesFile(plain, { view: "active" })?.messages).toEqual([
			user,
		]);
	});
});
