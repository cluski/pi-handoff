import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { complete, type Message } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { BorderedLoader, convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";

const SYSTEM_PROMPT = `You are a session handoff assistant for an AI coding agent.

Summarize the current conversation into a self-contained kickoff prompt for a fresh session.

The new session should be able to continue the work without seeing the old conversation. Preserve concrete, actionable details and avoid generic filler.

Include:
- The user's original request and any later changes or clarifications
- The current task and intended outcome
- Important directories, files, commands, URLs, APIs, libraries, and constraints
- Work already completed, decisions made, and important findings
- Current state of the workspace, including edits, tests, build status, and known failures if available
- Remaining tasks, blockers, open questions, and suggested next steps

Format the response as the exact prompt to send to the new session. Do not include a preamble such as "Here is the handoff".`;

export function entryToMessage(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") {
		return entry.message;
	}

	if (entry.type === "compaction") {
		return {
			role: "compactionSummary",
			summary: entry.summary,
			tokensBefore: entry.tokensBefore,
			timestamp: new Date(entry.timestamp).getTime(),
		};
	}

	return undefined;
}

export function getHandoffMessages(branch: SessionEntry[]): AgentMessage[] {
	let compactionIndex = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i].type === "compaction") {
			compactionIndex = i;
			break;
		}
	}

	if (compactionIndex < 0) {
		return branch.map(entryToMessage).filter((message) => message !== undefined);
	}

	const compaction = branch[compactionIndex];
	const firstKeptIndex =
		compaction.type === "compaction" ? branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId) : -1;
	const compactedBranch = [
		compaction,
		...(firstKeptIndex >= 0 ? branch.slice(firstKeptIndex, compactionIndex) : []),
		...branch.slice(compactionIndex + 1),
	];

	return compactedBranch.map(entryToMessage).filter((message) => message !== undefined);
}

export function parseHandoffArgs(args: string): { edit: boolean; instruction: string } {
	const parts = args.trim().split(/\s+/).filter(Boolean);
	const flags = new Set(["--edit", "-e"]);
	const edit = parts.some((part) => flags.has(part));
	const instruction = parts.filter((part) => !flags.has(part)).join(" ");

	return { edit, instruction };
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("handoff", {
		description: "Summarize this session and continue in a new session",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("handoff requires interactive mode", "error");
				return;
			}

			if (!ctx.model) {
				ctx.ui.notify("No model selected", "error");
				return;
			}

			await ctx.waitForIdle();

			const { edit, instruction } = parseHandoffArgs(args);
			const messages = getHandoffMessages(ctx.sessionManager.getBranch());
			if (messages.length === 0) {
				ctx.ui.notify("No conversation to hand off", "warning");
				return;
			}

			const llmMessages = convertToLlm(messages);
			const conversationText = serializeConversation(llmMessages);

			const handoffPrompt = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
				const loader = new BorderedLoader(tui, theme, "Generating handoff...");
				loader.onAbort = () => done(null);

				const generate = async () => {
					const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model!);
					if (!auth.ok || !auth.apiKey) {
						throw new Error(auth.ok ? `No API key for ${ctx.model!.provider}` : auth.error);
					}

					const userMessage: Message = {
						role: "user",
						content: [
							{
								type: "text",
								text: [
									"## Conversation History",
									"",
									conversationText,
									"",
									"## Additional Handoff Instruction",
									"",
									instruction || "No additional instruction. Infer the current task and next steps from the conversation.",
								].join("\n"),
							},
						],
						timestamp: Date.now(),
					};

					const response = await complete(
						ctx.model!,
						{ systemPrompt: SYSTEM_PROMPT, messages: [userMessage] },
						{ apiKey: auth.apiKey, headers: auth.headers, env: auth.env, signal: loader.signal },
					);

					if (response.stopReason === "aborted") {
						return null;
					}

					return response.content
						.filter((content): content is { type: "text"; text: string } => content.type === "text")
						.map((content) => content.text)
						.join("\n")
						.trim();
				};

				generate()
					.then(done)
					.catch((error) => {
						console.error("Handoff generation failed:", error);
						done(null);
					});

				return loader;
			});

			if (!handoffPrompt) {
				ctx.ui.notify("Handoff cancelled", "info");
				return;
			}

			const kickoff = edit ? await ctx.ui.editor("Edit handoff prompt", handoffPrompt) : handoffPrompt;
			if (kickoff === undefined) {
				ctx.ui.notify("Handoff cancelled", "info");
				return;
			}

			const result = await ctx.newSession({
				setup: async (sessionManager) => {
					sessionManager.appendCustomMessageEntry("handoff", kickoff, false, {
						source: "pi-handoff",
						createdAt: new Date().toISOString(),
					});
				},
				withSession: async (replacementCtx) => {
					replacementCtx.ui.notify("Handoff context added. Enter your next message to continue.", "info");
				},
			});

			if (result.cancelled) {
				ctx.ui.notify("New session cancelled", "info");
			}
		},
	});
}
