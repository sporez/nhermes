// Private socket calls between a project's gateway and the member running one of its owner chats.
// Check both ends against their own catalogue. No caller supplies a project id or a profile name.
import { memberSource } from "../../federation/members.ts";
import { ApiError } from "../errors.ts";
import { localSession } from "../lookup.ts";
import type { Op } from "../ops.ts";

export const projectContextOps: Op[] = [
	{
		name: "sessions.projectContext",
		members: true,
		handle: (p, cx) => {
			const row = cx.core.sessions.get(p.str("id"));
			if (cx.caller.kind !== "member" || !row || row.kind !== "chat" || row.remote_node !== cx.caller.member.node_id) {
				throw new ApiError("not_allowed", "This machine does not run that project chat.");
			}
			const action = p.optEnum("action", ["prompt", "search", "read", "remember"] as const);
			if (!action) throw new ApiError("invalid_params", "Choose a project action.");
			return cx.core.projectContext.ask(row, {
				action, ref: p.optStr("ref"), page: p.optInt("page", { min: 1 }), query: p.optStr("query"),
				title: p.optStr("title"), body: p.optStr("body"), pinned: p.optBool("pinned"),
			});
		},
	},
	{
		name: "sessions.projectExcerpt",
		members: true,
		handle: async (p, cx) => {
			const row = localSession(cx, p.str("id"));
			if (cx.caller.kind !== "member" || !row.project_relay || row.source !== memberSource(cx.caller.member.node_id, true)) {
				throw new ApiError("not_allowed", "Only the gateway that relayed this project chat can read it.");
			}
			const action = p.optEnum("action", ["search", "read"] as const);
			if (!action) throw new ApiError("invalid_params", "Choose search or read.");
			const text = await cx.core.projectContext.transcript(row, { action, query: p.optStr("query"), page: p.optInt("page", { min: 1 }) });
			return { text };
		},
	},
];
