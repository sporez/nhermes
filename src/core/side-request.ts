// One tool-free question to a model beside a chat: a name for it (chat-titles.ts), a reply to suggest
// (reply-suggestions.ts). It runs on the model the owner chose for that job, or on the chat's own, and leaves
// nothing in the conversation.
import { splitModel } from "../config.ts";
import type { ConvId, Engine } from "../engine/engine.ts";
import { OAUTH_FAILURE } from "./logins.ts";
import { textOf } from "./transcript.ts";

/** Within the minute a network member's answer is waited for (remote/api-client.ts). */
export const SIDE_REQUEST_MS = 45_000;

/** `reason`: a fixed phrase for the log. A provider's own error can contain private text. */
export type SideAnswer = { text: string } | { reason: string };

/**
 * Reasoning is off wherever the model allows that. The answer's length has no cap: a model that always reasons
 * counts its reasoning against one, and can stop before it has written a word.
 */
export async function askBeside(engine: Engine, conversationId: ConvId, o: { model: string | null; system: string; text(contextWindow: number): string; signal: AbortSignal }): Promise<SideAnswer> {
	const ref = o.model ? splitModel(o.model) : (await engine.agentModel(conversationId)).model;
	if (o.signal.aborted) return { reason: "cancelled" };
	const model = ref && (await engine.models.getAvailable(ref.provider, { signal: o.signal })).find((m) => m.provider === ref.provider && m.id === ref.modelId);
	if (!model || o.signal.aborted) return { reason: "model unavailable" };
	const response = await engine.models.completeSimple(model, {
		systemPrompt: o.system,
		messages: [{ role: "user", content: o.text(model.contextWindow), timestamp: Date.now() }],
	}, { signal: o.signal, maxRetries: 0, cacheRetention: "none" });
	if (response.stopReason !== "stop") return { reason: OAUTH_FAILURE.test(response.errorMessage ?? "") ? "sign-in required" : "model request failed" };
	// Some servers leave a model's reasoning in its text.
	return { text: textOf(response.content).replace(/^\s*<think>[\s\S]*?<\/think>/, "").trim() };
}
