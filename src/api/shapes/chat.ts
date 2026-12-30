// Wire shapes of the chat resources (docs/API.md "Profiles", "Sessions", "Turns", "Approvals"): one serializer
// per resource, used by lists, gets, events and snapshots alike. Times leave here as Unix milliseconds.
import type { Core } from "../../app.ts";
import { splitModel } from "../../config.ts";
import type { Profile } from "../../core/profiles.ts";
import type { ApprovalRequest, UsageSummary } from "../../core/events.ts";
import type { SessionRow } from "../../core/sessions.ts";
import type { WakeOn, WakeUp } from "../../core/wakeups.ts";
import { type ContentBlock, redactJson, type Turn, type TurnItem } from "../../core/turns.ts";
import { redact } from "../../log.ts";
import { LIMITS } from "../ops/gateway.ts";
import type { Caller } from "../ops.ts";

/** Structured tool results bigger than this are left out (the text still arrives). */
const MAX_JSON_CHARS = 256 * 1024;

const ms = (seconds: number | null | undefined): number | null => (seconds ? Math.round(seconds * 1000) : null);

export function profileJson(core: Core, profile: Profile, caller?: Caller) {
	const local = !profile.remote && !profile.isPeer;
	// For the owner only: which providers this machine is signed in to is not a network member's to know.
	const signIn = local && caller?.kind !== "member" ? core.logins.signInNeeded(profile.model.provider) : undefined;
	return {
		id: profile.name,
		name: profile.remote?.profile ?? profile.name,
		displayName: profile.remote ? (profile.config.displayName ?? profile.displayName) : profile.displayName,
		description: profile.description,
		isDefault: profile.isDefault,
		kind: profile.remote ? "member" : "local",
		node: profile.remote ? { id: profile.remote.nodeId, name: profile.remote.node, online: profile.remote.reachable } : null,
		model: { provider: profile.model.provider, id: profile.model.modelId },
		thinking: profile.thinking,
		fast: profile.fast,
		approvals: { mode: profile.approvals.mode },
		toolGroups: local ? profile.toolGroups : [],
		skillCount: local ? core.skills.catalog(profile).filter((s) => s.active).length : 0,
		audience: profile.audience,
		avatar: null,
		...(signIn ? { signIn } : {}),
	};
}

export async function sessionJson(core: Core, row: SessionRow) {
	const profile = core.profiles.get(row.profile);
	let model = profile ? { provider: profile.model.provider, id: profile.model.modelId } : null;
	let thinking = profile?.thinking ?? null;
	// A chat that chose its own model or reasoning keeps it; the others follow their profile. A chat with a member's
	// profile says what the member last reported for it.
	if (row.remote_node) {
		if (row.remote_model) {
			const m = splitModel(row.remote_model);
			model = { provider: m.provider, id: m.modelId };
		}
		if (row.remote_thinking) thinking = row.remote_thinking as typeof thinking;
	} else if (row.model_override || row.thinking_override) {
		const agent = await core.engine.agentModel(row.conversation_id);
		if (row.model_override && agent.model) model = { provider: agent.model.provider, id: agent.model.modelId };
		if (row.thinking_override) thinking = agent.thinking as typeof thinking;
	}
	return {
		id: row.id,
		profileId: row.profile,
		kind: row.kind,
		title: redact(row.title),
		preview: redact(row.preview),
		source: row.source,
		createdAt: ms(row.created_at),
		lastActiveAt: ms(row.last_active),
		messageCount: row.message_count,
		running: core.sessions.isRunning(row.id),
		archived: row.archived === 1,
		pinned: row.pinned === 1,
		model,
		thinking,
		fast: core.sessions.fast(row),
		mode: row.mode,
		effectiveMode: row.mode ?? (row.bot_id ? core.sessions.profileOf(row.conversation_id) : profile)?.approvals.mode ?? null,
		approvalsWaiting: core.approvals.pendingFor(row.id).length,
		parentId: row.parent_id,
		projectId: row.project_id,
		projectPrivate: Boolean(row.project_private),
		ephemeral: row.ephemeral === 1,
		context: row.context !== 0,
		jobId: row.job_id,
		/** The persistent bot this is the chat (or background work) of. */
		botId: row.bot_id,
		wakeUps: row.remote_node ? core.memberChats.wakeUps(row.id) : core.wakeUps.list(row.id).map(wakeUpJson),
	};
}

/** A wake-up the chat's profile set (wake_me): `at` and `setAt` in Unix milliseconds; `on`, the events it also waits for. */
export type WakeUpJson = { id: string; at: number; note: string; setAt: number; on?: WakeOn };

export const wakeUpJson = (w: WakeUp): WakeUpJson => ({ id: w.id, at: w.at, note: redact(w.note), setAt: w.setAt, ...(w.on ? { on: w.on } : {}) });

function contentJson(blocks: ContentBlock[]) {
	return blocks.map((b) => {
		if (b.type !== "attachment") return b;
		const { path: _path, ...attachment } = b.attachment;
		return { type: "attachment", attachment };
	});
}

export function itemJson(item: TurnItem) {
	if (item.type !== "tool") return item;
	const { result, json, ...rest } = item;
	const max = LIMITS.toolResultChars;
	const out: Record<string, unknown> = {
		...rest,
		isError: item.status === "failed" || item.status === "blocked",
		result: result === null ? null : { text: result.length > max ? result.slice(0, max) : result, truncated: result.length > max, length: result.length },
	};
	if (json !== undefined) {
		const size = JSON.stringify(json).length;
		if (size <= MAX_JSON_CHARS && out.result) (out.result as Record<string, unknown>).json = json;
	}
	return out;
}

export function turnJson(turn: Turn) {
	return { ...turn, user: turn.user ? { ...turn.user, content: contentJson(turn.user.content) } : null, items: turn.items.map(itemJson) };
}

/** A request waiting for the owner: an approval (`kind: "approval"`) a profile's question (`kind: "question"`) or its request for a secret (`kind: "secret"`). */
export function approvalJson(r: ApprovalRequest) {
	const common = {
		id: r.requestId,
		sessionId: r.sessionId,
		profileId: r.profile,
		kind: r.kind,
		toolName: r.toolName,
		description: redact(r.description),
		choices: r.choices,
		createdAt: ms(r.createdAt),
		toolCallId: r.toolCallId ?? null,
		callSessionId: r.callSessionId ?? null,
	};
	if (r.kind === "question") return { ...common, caption: redact(r.caption), questions: redactJson(r.questions) };
	if (r.kind === "secret") return { ...common, caption: redact(r.caption), reason: redact(r.reason), fields: redactJson(r.fields), use: redactJson(r.use) };
	return { ...common, command: redact(r.command), keys: r.keys, chatLabel: r.chatLabel ?? null, allowLabel: r.allowLabel ?? null };
}

export function usageJson(u: UsageSummary) {
	return {
		model: u.model,
		input: u.input,
		output: u.output,
		reasoning: u.reasoning,
		cacheRead: u.cacheRead,
		cacheWrite: u.cacheWrite,
		total: u.total,
		calls: u.calls,
		contextUsed: u.contextUsed,
		contextMax: u.contextMax,
		contextPercent: u.contextMax > 0 ? Math.min(100, Math.round((u.contextUsed / u.contextMax) * 100)) : 0,
		costUsd: Math.round(u.costUsd * 10000) / 10000,
	};
}
