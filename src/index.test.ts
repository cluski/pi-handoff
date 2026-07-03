import { describe, expect, it } from "vitest";
import { entryToMessage, getHandoffMessages, parseHandoffArgs } from "./index.js";

const messageEntry = (id: string, role: "user" | "assistant", text: string) =>
	({
		id,
		type: "message",
		message: {
			role,
			content: [{ type: "text", text }],
			timestamp: Date.parse("2026-07-03T00:00:00.000Z"),
		},
	}) as any;

describe("parseHandoffArgs", () => {
	it("treats missing args as direct handoff with no extra instruction", () => {
		expect(parseHandoffArgs("   ")).toEqual({ edit: false, instruction: "" });
	});

	it("extracts edit flags and preserves the remaining instruction", () => {
		expect(parseHandoffArgs("--edit focus on tests")).toEqual({
			edit: true,
			instruction: "focus on tests",
		});
		expect(parseHandoffArgs("focus -e on tests")).toEqual({
			edit: true,
			instruction: "focus on tests",
		});
	});
});

describe("entryToMessage", () => {
	it("passes message entries through", () => {
		const entry = messageEntry("m1", "user", "ship it");

		expect(entryToMessage(entry)).toBe(entry.message);
	});

	it("converts compaction entries to compaction summary messages", () => {
		expect(
			entryToMessage({
				id: "c1",
				type: "compaction",
				summary: "Earlier context",
				tokensBefore: 1234,
				firstKeptEntryId: "m2",
				timestamp: "2026-07-03T00:00:00.000Z",
			} as any),
		).toEqual({
			role: "compactionSummary",
			summary: "Earlier context",
			tokensBefore: 1234,
			timestamp: Date.parse("2026-07-03T00:00:00.000Z"),
		});
	});
});

describe("getHandoffMessages", () => {
	it("returns all message entries when there is no compaction", () => {
		const branch = [messageEntry("m1", "user", "hello"), messageEntry("m2", "assistant", "hi")];

		expect(getHandoffMessages(branch).map((message) => message.role)).toEqual(["user", "assistant"]);
	});

	it("uses the latest compaction summary, retained entries, and later entries", () => {
		const branch = [
			messageEntry("old", "user", "old context"),
			messageEntry("kept", "assistant", "kept context"),
			{
				id: "compact",
				type: "compaction",
				summary: "compacted context",
				tokensBefore: 9000,
				firstKeptEntryId: "kept",
				timestamp: "2026-07-03T00:00:00.000Z",
			},
			messageEntry("new", "user", "new task"),
		] as any[];

		const handoff = getHandoffMessages(branch);

		expect(handoff.map((message) => message.role)).toEqual(["compactionSummary", "assistant", "user"]);
		expect(handoff[0]).toMatchObject({ summary: "compacted context", tokensBefore: 9000 });
	});
});
