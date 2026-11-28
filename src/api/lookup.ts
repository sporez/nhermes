// Which bot, chat or network machine a call names. Bots and chats are as the caller may see them: the owner
// sees every bot this gateway lists (its own and the members'), a network member only this machine's
// shareable bots and the chats it started.
import type { Bot } from "../core/bots.ts";
import type { SessionRow } from "../core/sessions.ts";
import { shareable } from "../federation/roster.ts";
import { ApiError } from "./errors.ts";
import { memberSource } from "../federation/members.ts";
import type { Caller, OpContext } from "./ops.ts";
import type { Params } from "./params.ts";

/** Whether a member may see this chat: one it started (or the owner's, relayed from it). */
export function memberOwns(row: SessionRow | undefined, caller: Caller): boolean {
	if (caller.kind === "owner") return true;
	return row !== undefined && (row.source === memberSource(caller.member.node_id) || row.source === memberSource(caller.member.node_id, true));
}

/** The bots a caller sees: the owner every local and member bot (not configured `peer:` agents), a member the shareable ones. */
export function visibleBots(cx: OpContext): Bot[] {
	const all = cx.core.bots.list();
	return cx.caller.kind === "member" ? shareable(all) : all.filter((b) => !b.isPeer || b.remote);
}

/** The network member a call names with `node`; none (or this gateway's own name) is this gateway. */
export function networkNode(p: Params, cx: OpContext): string | undefined {
	const node = p.optStr("node")?.trim();
	if (!node || node === cx.core.members.self().name) return undefined;
	if (!cx.core.members.byName(node)) throw new ApiError("not_found", `There is no machine named ${node} in this gateway's network.`);
	return node;
}

/** The bot an id names, or the default bot when none is given. */
export function botOf(cx: OpContext, id: string | undefined): Bot {
	if (!id) {
		const bot = cx.core.bots.defaultBot();
		if (cx.caller.kind === "member" && bot.private) throw new ApiError("bot_not_found", "This machine shares no default bot.");
		return bot;
	}
	const bot = visibleBots(cx).find((b) => b.name === id);
	if (!bot) throw new ApiError("bot_not_found", `No bot with id ${id}.`);
	return bot;
}

/** The chat an id names, if the caller may see it. */
export function sessionOf(cx: OpContext, id: string): SessionRow {
	const row = cx.core.sessions.get(id);
	if (!row || !memberOwns(row, cx.caller)) throw new ApiError("session_not_found", `No chat with id ${id}.`);
	return row;
}

/** A chat whose conversation is on this machine (a chat with a member's bot is answered by that member). */
export function localSession(cx: OpContext, id: string): SessionRow {
	const row = sessionOf(cx, id);
	if (row.remote_node) throw new ApiError("not_available", "Chats with another machine's bots are not available on this API yet.");
	return row;
}
