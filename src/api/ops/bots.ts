// Persistent bots (docs/API.md "Bots"): background assistants made from a profile, their opportunities, cycles and
// activity. Owner only; the work is src/bots/bots.ts. Changes are announced as `bot.updated` and `bot.deleted`.
import type { BotInput } from "../../bots/settings.ts";
import type { Feedback, OwnerChange, SourceConfig } from "../../bots/store.ts";
import type { BuiltinInput } from "../../bots/access.ts";
import { parseBuiltin, parseServers } from "../../bots/store.ts";
import type { ServerInput } from "../../bots/servers.ts";
import { ApiError } from "../errors.ts";
import type { Op, OpContext } from "../ops.ts";
import type { Params } from "../params.ts";
import { sessionJson } from "../shapes/chat.ts";
import { activityJson, botJson, cycleJson, opportunityJson } from "../shapes/bots.ts";

/** The fields of a create or an update, as the bot service takes them. */
function input(p: Params): BotInput {
	const raw = p.raw;
	const out: BotInput = {};
	if (raw.profileId !== undefined) out.profile = p.str("profileId");
	if (raw.name !== undefined) out.name = p.str("name");
	if (raw.role !== undefined) out.role = typeof raw.role === "string" ? raw.role : p.str("role");
	if (raw.focus !== undefined) out.focus = typeof raw.focus === "string" ? raw.focus : p.str("focus");
	if (raw.model !== undefined) out.model = raw.model === null ? null : p.str("model");
	if (raw.intervalMinutes !== undefined) out.intervalMinutes = Number(raw.intervalMinutes);
	if (raw.dailyTokens !== undefined) out.dailyTokens = Number(raw.dailyTokens);
	if (raw.enabled !== undefined) out.enabled = p.optBool("enabled");
	if (raw.reachOut !== undefined) out.reachOut = p.optBool("reachOut");
	if (raw.canWrite !== undefined) out.canWrite = p.optBool("canWrite");
	if (raw.backgroundWrite !== undefined) out.backgroundWrite = p.optBool("backgroundWrite");
	if (raw.wakeLimit !== undefined) out.wakeLimit = Number(raw.wakeLimit);
	if (raw.appearance !== undefined) out.appearance = p.optObject("appearance") as BotInput["appearance"];
	if (raw.sources !== undefined) {
		if (!Array.isArray(raw.sources)) throw new ApiError("invalid_params", "sources must be a list.");
		out.sources = raw.sources.map((s: unknown): SourceConfig => {
			const o = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
			if (o.kind !== "chats" || !Array.isArray(o.profileIds)) throw new ApiError("invalid_params", 'A source is {"kind": "chats", "profileIds": [...]}.');
			return { kind: "chats", profiles: o.profileIds.map(String) };
		});
	}
	return out;
}

/** `mcpServers` and `builtinTools`, checked against what the gateway has; one that stays on keeps what the owner agreed to. */
async function reach(p: Params, cx: OpContext, botId?: string): Promise<Pick<BotInput, "servers" | "builtin">> {
	const { bots } = cx.core;
	const row = botId ? bots.require(botId) : undefined;
	return {
		...(p.raw.mcpServers === undefined ? {} : { servers: await bots.servers.check(p.raw.mcpServers as ServerInput[], row ? parseServers(row) : []) }),
		...(p.raw.builtinTools === undefined ? {} : { builtin: bots.access.checkBuiltin(p.raw.builtinTools as BuiltinInput[], row ? parseBuiltin(row) : []) }),
	};
}

function page<T extends { id: string }>(items: T[], limit: number) {
	return { items, nextCursor: items.length === limit ? items.at(-1)!.id : null };
}

function cursor(p: Params): number | undefined {
	const c = p.optStr("cursor");
	if (c === undefined) return undefined;
	const n = Number(c);
	if (!Number.isInteger(n) || n < 0) throw new ApiError("invalid_params", "cursor is not one this gateway gave out.");
	return n;
}

export const botOps: Op[] = [
	{ name: "bots.list", http: "GET /bots", handle: (_p, cx) => ({ items: cx.core.bots.list().map(botJson) }) },
	{ name: "bots.get", http: "GET /bots/:id", handle: (p, cx) => ({ bot: botJson(cx.core.bots.view(p.str("id"))) }) },
	{
		name: "bots.create",
		http: "POST /bots",
		handle: async (p, cx) => {
			const { row } = cx.core.bots.create({ ...input(p), ...(await reach(p, cx)) });
			await cx.core.bots.ensureChat(row.id);
			return { bot: botJson(cx.core.bots.view(row.id)) };
		},
	},
	{
		// The bot's one ongoing chat: an ordinary session from here on (sessions.subscribe, sessions.submit, …).
		name: "bots.chat",
		http: "POST /bots/:id/chat",
		handle: async (p, cx) => ({ session: await sessionJson(cx.core, await cx.core.bots.ensureChat(cx.core.bots.require(p.str("id")).id)) }),
	},
	{ name: "bots.seen", http: "POST /bots/:id/seen", handle: (p, cx) => ({ bot: botJson(cx.core.bots.seen(p.str("id"))) }) },
	{ name: "bots.update", http: "PATCH /bots/:id", handle: async (p, cx) => ({ bot: botJson(cx.core.bots.update(p.str("id"), { ...input(p), ...(await reach(p, cx, p.str("id"))) })) }) },
	/** What a bot can be given: the MCP servers and the gateway's own tools, with what reads and what makes changes. */
	{ name: "bots.servers", http: "GET /bot-servers", handle: async (_p, cx) => ({ items: await cx.core.bots.servers.choices(), builtin: cx.core.bots.access.choices() }) },
	{
		name: "bots.delete",
		http: "DELETE /bots/:id",
		handle: async (p, cx) => {
			await cx.core.bots.remove(p.str("id"));
			return {};
		},
	},
	{ name: "bots.reflect", http: "POST /bots/:id/reflect", handle: (p, cx) => ({ bot: botJson(cx.core.bots.reflectNow(p.str("id"))) }) },
	{
		name: "bots.opportunities",
		http: "GET /bots/:id/opportunities",
		handle: (p, cx) => {
			const id = cx.core.bots.require(p.str("id")).id;
			const status = p.optStr("status") ?? "open";
			if (status !== "open" && status !== "closed" && status !== "all") throw new ApiError("invalid_params", "status must be open, closed or all.");
			return { items: cx.core.bots.store.opportunities(id, status, p.optInt("limit", { min: 1, max: 500 }) ?? 200).map(opportunityJson) };
		},
	},
	{
		name: "bots.opportunity",
		http: "PATCH /bots/:id/opportunities/:opportunityId",
		handle: (p, cx) => {
			const status = p.optStr("status");
			if (status !== undefined && status !== "active" && status !== "resolved" && status !== "dismissed") throw new ApiError("invalid_params", "status must be active, resolved or dismissed.");
			const raw = p.raw.feedback;
			if (raw !== undefined && raw !== null && raw !== "useful" && raw !== "not_useful") throw new ApiError("invalid_params", "feedback must be useful, not_useful or null.");
			const change: OwnerChange = { ...(status ? { status: status as OwnerChange["status"] } : {}), ...(raw !== undefined ? { feedback: raw as Feedback | null } : {}), ...(p.optStr("note") !== undefined ? { note: p.optStr("note") } : {}) };
			return { opportunity: opportunityJson(cx.core.bots.changeOpportunity(p.str("id"), p.str("opportunityId"), change)) };
		},
	},
	{
		name: "bots.cycles",
		http: "GET /bots/:id/cycles",
		handle: (p, cx) => {
			const id = cx.core.bots.require(p.str("id")).id;
			const limit = p.optInt("limit", { min: 1, max: 200 }) ?? 50;
			return page(cx.core.bots.store.cycles(id, { before: cursor(p), limit }).map(cycleJson), limit);
		},
	},
	{
		name: "bots.activity",
		http: "GET /bots/:id/activity",
		handle: (p, cx) => {
			const id = cx.core.bots.require(p.str("id")).id;
			const limit = p.optInt("limit", { min: 1, max: 500 }) ?? 100;
			return page(cx.core.bots.store.activities(id, { before: cursor(p), limit }).map(activityJson), limit);
		},
	},
];
