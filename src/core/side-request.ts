// One tool-free question to a model beside a chat: a name for it (chat-titles.ts), a reply to suggest
// (reply-suggestions.ts). It runs on the model the owner chose for that job, or on the chat's own, and leaves
// nothing in the conversation. What each request used is recorded for the usage report (usage.ts), which would
// otherwise not know of it.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type SideJobName, splitModel } from "../config.ts";
import type { Engine } from "../engine/engine.ts";
import { logger } from "../log.ts";
import type { AppDb } from "../store/db.ts";
import { OAUTH_FAILURE } from "./logins.ts";
import type { SessionRow } from "./sessions.ts";
import { textOf } from "./transcript.ts";

const log = logger("side-request");

/** Within the minute a network member's answer is waited for (remote/api-client.ts). */
export const SIDE_REQUEST_MS = 45_000;

/** The longest period the usage report covers; older records are dropped. */
const KEPT_S = 366 * 86_400;

/** `reason`: a fixed phrase for the log. A provider's own error can contain private text. */
export type SideAnswer = { text: string } | { reason: string };

export type SideRequest = {
	job: SideJobName;
	/** `provider/model`, or null for the chat's own. */
	model: string | null;
	system: string;
	text(contextWindow: number): string;
	signal: AbortSignal;
};

/**
 * Reasoning is off wherever the model allows that. The answer's length has no cap: a model that always reasons
 * counts its reasoning against one, and can stop before it has written a word.
 */
export async function askBeside(d: { engine: Engine; db: AppDb }, row: SessionRow, o: SideRequest): Promise<SideAnswer> {
	const ref = o.model ? splitModel(o.model) : (await d.engine.agentModel(row.conversation_id)).model;
	if (o.signal.aborted) return { reason: "cancelled" };
	const model = ref && (await d.engine.models.getAvailable(ref.provider, { signal: o.signal })).find((m) => m.provider === ref.provider && m.id === ref.modelId);
	if (!model || o.signal.aborted) return { reason: "model unavailable" };
	let response: AssistantMessage | undefined;
	try {
		response = await d.engine.models.completeSimple(model, {
			systemPrompt: o.system,
			messages: [{ role: "user", content: o.text(model.contextWindow), timestamp: Date.now() }],
		}, { signal: o.signal, maxRetries: 0, cacheRetention: "none" });
	} finally {
		record(d.db, o.job, row.profile, `${model.provider}/${model.id}`, response);
	}
	if (response.stopReason !== "stop") return { reason: OAUTH_FAILURE.test(response.errorMessage ?? "") ? "sign-in required" : "model request failed" };
	// Some servers leave a model's reasoning in its text.
	return { text: textOf(response.content).replace(/^\s*<think>[\s\S]*?<\/think>/, "").trim() };
}

/** One that gave no answer counts too, with what its provider said it used (often nothing when it was cut off). */
function record(db: AppDb, job: SideJobName, profile: string, model: string, response: AssistantMessage | undefined): void {
	const u = response?.usage;
	const now = Date.now() / 1000;
	try {
		db.run(
			"INSERT INTO side_requests (at, job, profile, model, input, output, cache_read, reasoning, cost, failed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			now, job, profile, model, (u?.input ?? 0) + (u?.cacheWrite ?? 0), u?.output ?? 0, u?.cacheRead ?? 0, u?.reasoning ?? 0, u?.cost?.total ?? 0, response?.stopReason === "stop" ? 0 : 1,
		);
		db.run("DELETE FROM side_requests WHERE at < ?", now - KEPT_S);
	} catch {
		// The gateway is closing. The answer matters more than its record.
		log.warn("could not record what a request used", { job });
	}
}
