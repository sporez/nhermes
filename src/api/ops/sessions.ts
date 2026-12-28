// Profiles and chats as a catalogue (docs/API.md "Profiles", "Sessions"): listing, opening, creating, renaming,
// pinning, archiving, deleting, and a chat's own model, reasoning, speed and Bypass switch.
import { THINKING_LEVELS, type ThinkingLevel } from "../../config.ts";
import type { ProjectAssignment, SessionKind, SessionRow } from "../../core/sessions.ts";
import { memberSource } from "../../federation/members.ts";
import { ApiError } from "../errors.ts";
import { profileOf, localSession, sessionOf, visibleProfiles } from "../lookup.ts";
import type { Op, OpContext } from "../ops.ts";
import { modeParam, type Params } from "../params.ts";
import { profileJson, sessionJson } from "../shapes/chat.ts";

/** Kinds a chat list leaves out unless asked: a profile's own session for a group chat and a delegated task. */
const UNLISTED: SessionKind[] = ["room", "delegate", "bot", "bot-work"];
const KINDS: SessionKind[] = ["chat", "job", "delegate", "room", "bot", "bot-work"];

function ownerOnly(cx: OpContext, what: string): void {
	if (cx.caller.kind === "member") throw new ApiError("not_allowed", `A network member cannot ${what}.`);
}

/** `provider/id` or `{provider, id}`, checked against the models this gateway has. */
/** A model to switch to. One for a chat with a member's profile is the member's to check (`local` false). */
function modelParam(cx: OpContext, p: Params, local = true): { provider: string; modelId: string } | undefined {
	const raw = p.raw.model;
	if (raw === undefined || raw === null) return undefined;
	let provider = "";
	let id = "";
	if (typeof raw === "string") {
		const i = raw.indexOf("/");
		provider = i > 0 ? raw.slice(0, i) : "";
		id = i > 0 ? raw.slice(i + 1) : raw;
	} else if (typeof raw === "object" && !Array.isArray(raw)) {
		const o = raw as Record<string, unknown>;
		provider = typeof o.provider === "string" ? o.provider : "";
		id = typeof o.id === "string" ? o.id : "";
	}
	if (!provider || !id || (local && !cx.core.models.getModel(provider, id))) throw new ApiError("invalid_params", `There is no model ${provider ? `${provider}/` : ""}${id} on this gateway.`);
	return { provider, modelId: id };
}

async function list(p: Params, cx: OpContext) {
	ownerOnly(cx, "list chats");
	const profileId = p.optStr("profileId");
	const profile = profileId ? profileOf(cx, profileId) : undefined;
	const limit = p.optInt("limit", { min: 1, max: 200 }) ?? 50;
	const offset = Number(p.optStr("cursor") ?? "0");
	if (!Number.isInteger(offset) || offset < 0) throw new ApiError("invalid_params", "cursor is not one this gateway gave out.");
	const q = p.optStr("q")?.trim();
	const archived = p.optEnum("archived", ["exclude", "only", "include"] as const) ?? (q ? "include" : "exclude");
	const order = p.optEnum("order", ["recent", "created"] as const) ?? "recent";
	const kinds = p.optList("kinds") as SessionKind[] | undefined;
	if (kinds?.some((k) => !KINDS.includes(k))) throw new ApiError("invalid_params", `kinds must be among: ${KINDS.join(", ")}.`);
	// A hidden session with an approval waiting is listed, so its card can be reached from the chat list.
	const waiting = [...new Set(cx.core.approvals.allPending().map((a) => a.sessionId))];
	const visible = new Set(visibleProfiles(cx).map((b) => b.name));
	const { rows, total } = cx.core.sessions.list(profile?.name, { projectId: p.optStr("projectId"), source: p.optStr("source"), limit, offset, archived, order, search: q || undefined, ...(kinds ? { kinds } : { exceptKinds: UNLISTED, exceptUnless: waiting }) });
	const items = await Promise.all(rows.filter((r) => visible.has(r.profile)).map((r) => sessionJson(cx.core, r)));
	return { items, total, nextCursor: offset + rows.length < total ? String(offset + rows.length) : null };
}

/** A project belongs to the gateway where the owner grouped the chats. A member can only
 * ask us to consult that gateway for a chat it relays, never name a project here. */
function assignment(p: Params, cx: OpContext, row?: SessionRow): ProjectAssignment | undefined {
	if (p.raw.projectId === undefined && p.raw.projectPrivate === undefined && p.raw.projectRelay === undefined) return;
	if (row && cx.core.sessions.isRunning(row.id)) throw new ApiError("conflict", "Wait for the current reply to finish before changing projects.");
	if (cx.caller.kind === "member") {
		const relay = row ? row.source === memberSource(cx.caller.member.node_id, true) : p.optBool("relay") === true;
		if (relay && (row?.kind ?? p.optStr("kind") ?? "chat") === "chat" && p.raw.projectRelay === true && p.raw.projectId === undefined && p.raw.projectPrivate === undefined) return { projectRelay: true };
		throw new ApiError("not_allowed", "Only the owner can assign a project.");
	}
	if (p.raw.projectRelay !== undefined || (row && row.kind !== "chat") || (row?.source ?? p.optStr("source"))?.startsWith("member:")) {
		throw new ApiError("not_allowed", "Assign a regular chat on the gateway where you started it.");
	}
	const projectId = p.raw.projectId === null ? null : p.optStr("projectId");
	if (projectId != null && !cx.core.projects.get(projectId)) throw new ApiError("not_found", "That project no longer exists.");
	const projectPrivate = p.optBool("projectPrivate");
	if (projectPrivate && !(projectId === undefined ? row?.project_id : projectId)) throw new ApiError("invalid_params", "Choose a project before making the chat private.");
	return { projectId, projectPrivate };
}

async function create(p: Params, cx: OpContext) {
	const project = assignment(p, cx);
	const profile = profileOf(cx, p.optStr("profileId"));
	const title = p.optStr("title")?.trim() || undefined;
	// A quick chat's options (docs/API.md "Quick chats").
	const quick = { ephemeral: p.optBool("ephemeral") === true, context: p.optBool("context") !== false };
	const kind = p.optEnum("kind", ["chat", "room"] as const) ?? "chat";
	if (kind === "room" && cx.caller.kind === "owner") throw new ApiError("invalid_params", "A group chat's sessions are made by the group chat itself.");
	if (profile.remote) {
		if (cx.caller.kind === "member") throw new ApiError("profile_not_found", `No profile with id ${profile.name}.`);
		return { session: await sessionJson(cx.core, await cx.core.memberChats.create(profile, { ...project, ...quick, title, source: p.optStr("source") ?? "app" })) };
	}
	const source = cx.caller.kind === "member" ? memberSource(cx.caller.member.node_id, p.optBool("relay") === true) : (p.optStr("source") ?? "app");
	// The chat's own mode. From a member, the mode the work ran in there: it runs here no looser than that, nor
	// than this machine's profile (src/agent/extensions.ts workMode).
	const mode = modeParam(p);
	let row = await cx.core.sessions.create(profile.name, { ...project, ...quick, kind, source, title });
	if (mode) row = cx.core.sessions.setMode(row.id, mode);
	await cx.core.sessions.live(row.id);
	return { session: await sessionJson(cx.core, row) };
}

async function update(p: Params, cx: OpContext) {
	const id = p.str("id");
	const row = sessionOf(cx, id);
	const project = assignment(p, cx, row);
	const title = p.optStr("title");
	if (title !== undefined && !title.trim()) throw new ApiError("invalid_params", "A title cannot be empty.");
	const pinned = p.optBool("pinned");
	const archived = p.optBool("archived");
	const mode = modeParam(p);
	const model = modelParam(cx, p, !row.remote_node);
	const thinking = p.optEnum("thinking", THINKING_LEVELS as readonly ThinkingLevel[]);
	const fast = p.optBool("fast");
	const keep = quickChange(p, row);
	if (cx.caller.kind === "member" && (mode !== undefined || pinned !== undefined || archived !== undefined)) throw new ApiError("not_allowed", "A network member can change only a chat's title, model, reasoning and speed, and keep it.");
	if (row.remote_node) {
		// Pins and archiving are this gateway's; the title is kept on both sides; the rest is the member's.
		if (mode !== undefined) throw new ApiError("not_allowed", "Approvals for a chat with another machine's profile are that machine's; its mode cannot be changed from here.");
		const link = Boolean(project?.projectId && !row.project_id);
		if (keep) await cx.core.memberChats.forward(row, "sessions.update", { ephemeral: false });
		if (keep) await cx.core.sessions.keep(id);
		if (title !== undefined || model || thinking || fast !== undefined || link) await cx.core.memberChats.forward(row, "sessions.update", { ...(link ? { projectRelay: true } : {}), ...(title !== undefined ? { title } : {}), ...(model ? { model: { provider: model.provider, id: model.modelId } } : {}), ...(thinking ? { thinking } : {}), ...(fast !== undefined ? { fast } : {}) });
		if (project) cx.core.sessions.assign(id, project);
		if (title !== undefined || pinned !== undefined || archived !== undefined) cx.core.sessions.update(id, { title, pinned, archived });
		return { session: await sessionJson(cx.core, cx.core.sessions.require(id)) };
	}
	if (keep) await cx.core.sessions.keep(id);
	if (project) cx.core.sessions.assign(id, project);
	if (title !== undefined || pinned !== undefined || archived !== undefined) cx.core.sessions.update(id, { title, pinned, archived });
	if (mode !== undefined) cx.core.sessions.setMode(id, mode);
	if (model) {
		await cx.core.engine.configure(row.conversation_id, { model });
		cx.core.sessions.markOverride(id, "model");
	}
	if (thinking) {
		await cx.core.engine.configure(row.conversation_id, { thinkingLevel: thinking as never });
		cx.core.sessions.markOverride(id, "thinking");
	}
	if (fast !== undefined) cx.core.sessions.setFast(id, fast);
	if (model || thinking || fast !== undefined) cx.core.hub.publishGlobal({ type: "sessions.changed", profile: row.profile, sessionId: id });
	return { session: await sessionJson(cx.core, cx.core.sessions.require(id)) };
}

/**
 * `ephemeral: false` keeps an ephemeral chat (true): a kept chat is never made ephemeral again. `context` is set
 * when the chat is created and stays: memory a chat has seen cannot be taken back, and the prompt stays cacheable.
 */
function quickChange(p: Params, row: SessionRow): boolean {
	const ephemeral = p.optBool("ephemeral");
	const context = p.optBool("context");
	if (context !== undefined && context !== (row.context !== 0)) throw new ApiError("invalid_params", "Memory can only be turned on or off when the chat is started. Start a new chat instead.");
	if (ephemeral && !row.ephemeral) throw new ApiError("not_allowed", "A kept chat cannot be made temporary.");
	return ephemeral === false && row.ephemeral === 1;
}

export const sessionOps: Op[] = [
	{ name: "profiles.list", http: "GET /profiles", members: true, handle: (_p, cx) => ({ items: visibleProfiles(cx).map((b) => profileJson(cx.core, b, cx.caller)) }) },
	{ name: "profiles.get", http: "GET /profiles/:id", members: true, handle: (p, cx) => ({ profile: profileJson(cx.core, profileOf(cx, p.str("id")), cx.caller) }) },
	{ name: "sessions.list", http: "GET /sessions", handle: list },
	{ name: "sessions.get", http: "GET /sessions/:id", members: true, handle: async (p, cx) => ({ session: await sessionJson(cx.core, sessionOf(cx, p.str("id"))) }) },
	{ name: "sessions.create", http: "POST /sessions", members: true, handle: create },
	{ name: "sessions.update", http: "PATCH /sessions/:id", members: true, handle: update },
	{
		name: "sessions.delete",
		http: "DELETE /sessions/:id",
		members: true,
		handle: async (p, cx) => {
			const row = sessionOf(cx, p.str("id"));
			cx.socket?.unsubscribe(row.id);
			await cx.core.sessions.delete(row.id);
			return { deleted: true };
		},
	},
	{
		name: "sessions.toolResult",
		http: "GET /sessions/:id/items/:itemId/result",
		members: true,
		forward: true,
		handle: async (p, cx) => {
			const row = localSession(cx, p.str("id"));
			const itemId = p.str("itemId");
			const { turns } = await cx.core.sessions.turns(row.id);
			for (const t of turns) for (const item of t.items) if (item.type === "tool" && item.id === itemId) return { text: item.result, ...(item.json !== undefined ? { json: item.json } : {}) };
			throw new ApiError("not_found", "That chat has no tool call with that id.");
		},
	},
];
