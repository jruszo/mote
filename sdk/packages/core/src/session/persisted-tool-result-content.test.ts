import { describe, expect, it } from "vitest";
import { toPersistedToolResultContent } from "./persisted-tool-result-content";

describe("toPersistedToolResultContent", () => {
	it("serializes an object output once and reuses the result", () => {
		const output = { content: [{ type: "text", text: "x".repeat(1_000) }] };
		const first = toPersistedToolResultContent(output);
		expect(first).toBe(JSON.stringify(output));
		expect(toPersistedToolResultContent(output)).toBe(first);
	});

	it("keeps string and array outputs as-is", () => {
		const array = [{ type: "text", text: "a" }];
		expect(toPersistedToolResultContent("plain")).toBe("plain");
		expect(toPersistedToolResultContent(array)).toBe(array);
	});

	it("serializes distinct objects independently", () => {
		expect(toPersistedToolResultContent({ a: 1 })).toBe('{"a":1}');
		expect(toPersistedToolResultContent({ a: 2 })).toBe('{"a":2}');
		expect(toPersistedToolResultContent(null)).toBe("null");
	});
});
