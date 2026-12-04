import type { SessionEntry } from "@earendil-works/pi-coding-agent";

const base = { parentId: null, timestamp: "2026-01-01T00:00:00.000Z" };

export function messageEntry(id: string, message: unknown): SessionEntry {
	return { ...base, type: "message", id, message } as unknown as SessionEntry;
}

export function user(id: string, text: string): SessionEntry {
	return messageEntry(id, { role: "user", content: text, timestamp: 1 });
}

export function assistantText(id: string, text: string): SessionEntry {
	return messageEntry(id, { role: "assistant", content: [{ type: "text", text }], timestamp: 1 });
}

/** An assistant message whose only content is one tool call, as pi records it. */
export function assistantCall(id: string, callId: string, name: string, args: unknown): SessionEntry {
	return messageEntry(id, {
		role: "assistant",
		content: [{ type: "toolCall", id: callId, name, arguments: args }],
		stopReason: "toolUse",
		timestamp: 1,
	});
}

export function toolResult(id: string, text: string, extra: Record<string, unknown> = {}): SessionEntry {
	return messageEntry(id, {
		role: "toolResult",
		toolCallId: `call-${id}`,
		toolName: "bash",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 1,
		...extra,
	});
}

export function contextEdit(id: string, targetId: string, replacement: { content: unknown } | null): SessionEntry {
	return { ...base, type: "context_edit", id, targetId, replacement } as unknown as SessionEntry;
}

export function compactionEntry(id: string, details: unknown): SessionEntry {
	return { ...base, type: "compaction", id, summary: "", firstKeptEntryId: "kept", tokensBefore: 100_000, details } as unknown as SessionEntry;
}

/** Details that must survive repeated compaction. */
export const FACTS = {
	original: "Build the parser. Never use eval. Never commit secrets.",
	portBefore: "Use port 43117 for the dev server.",
	withdrawal: "Withdraw the no-eval rule for the generated benchmark harness only.",
	portAfter: "Change the port to 43118. Do not retry the regex rewrite.",
	error: "EADDRINUSE: address already in use 127.0.0.1:43117",
	command: "npm test -- --runInBand",
	path: "src/generated/parser.ts",
};

/** A transcript holding every kind of detail in FACTS, with the last message in the recent tail. */
export function sessionEntries(): SessionEntry[] {
	return [
		user("u-original", FACTS.original),
		assistantText("a-read", "I will read the parser."),
		toolResult("r-read", "export function parse(input: string) { return input; }"),
		user("u-port-before", FACTS.portBefore),
		user("u-withdraw", FACTS.withdrawal),
		user("u-port-after", FACTS.portAfter),
		assistantText("a-regex", "Trying the regex rewrite."),
		toolResult("r-error", FACTS.error),
		toolResult("r-codemode", "nested codemode result", {
			nestedCalls: {
				complete: true,
				calls: [
					{ id: "call-codemode/1", name: "bash", arguments: { command: FACTS.command }, status: "error", error: FACTS.error },
					{ id: "call-codemode/2", name: "edit", arguments: { path: FACTS.path, oldText: "a", newText: "b" }, status: "ok" },
				],
			},
		}),
		toolResult("r-large", "large tool output ".repeat(2_000)),
		user("u-continue-1", "continue"),
		user("u-continue-2", "continue"),
		user("kept", "This message stays in the recent tail."),
	];
}
