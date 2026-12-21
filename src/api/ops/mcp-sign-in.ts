// Signing in to an MCP server that uses OAuth (docs/API.md "MCP server sign-ins"): the session of
// core.mcpSignIns on this machine, or on the member that owns the profile `profileId` names, forwarded over the member
// link behind that machine's "Let my other machines manage this one" switch. The owner only. Only the session
// (link, prompt, progress, the pasted address) travels; tokens never do.
import type { McpSignInSession } from "../../mcp/sign-in.ts";
import { manageCall } from "../../federation/manage-client.ts";
import { refuseShared, SharedMcpHome } from "../../mcp/manage.ts";
import { ApiError } from "../errors.ts";
import type { Op, OpContext } from "../ops.ts";
import type { Params } from "../params.ts";
import { mcpTarget } from "./profiles.ts";

const enc = encodeURIComponent;

/** Runs a call here, or on the member that owns the named profile: its /federation/manage/mcp/:name/sign-in route `tail`. */
async function on<T>(p: Params, cx: OpContext, method: string, tail: string, body: Record<string, unknown> | undefined, here: () => T | Promise<T>): Promise<T> {
	const profile = mcpTarget(p, cx);
	if (!profile) return (refuseShared(cx.core, p.str("name")), here());
	return manageCall<T>(cx.core, profile.remote!.node, method, `/federation/manage/mcp/${enc(p.str("name"))}/sign-in${tail}`, body, 20_000);
}

/** A sign-in that is already open is told as `conflict` with its id in `details.open`, so the client can join it. */
async function start(p: Params, cx: OpContext) {
	const name = p.str("name");
	try {
		return { login: await on<McpSignInSession>(p, cx, "POST", "", {}, () => cx.core.mcpSignIns.start(name, "app")) };
	} catch (error) {
		// A local session's own error, or a member's answer passed through (both carry the HTTP status).
		if (error instanceof SharedMcpHome || (error as { status?: number }).status !== 409) throw error;
		const profile = mcpTarget(p, cx);
		const open = profile ? await memberOpen(cx, profile.remote!.node, name) : cx.core.mcpSignIns.openFor(name);
		throw new ApiError("conflict", (error as Error).message, open ? { open } : undefined);
	}
}

async function memberOpen(cx: OpContext, node: string, name: string): Promise<string | undefined> {
	try {
		const r = await manageCall<{ auth?: { open?: string } }>(cx.core, node, "GET", `/federation/manage/mcp/${enc(name)}`, undefined, 5000);
		return r.auth?.open;
	} catch {
		return undefined;
	}
}

export const mcpSignInOps: Op[] = [
	{ name: "mcp.signIn", http: "POST /mcp/servers/:name/sign-in", handle: start },
	{
		name: "mcp.signInGet",
		http: "GET /mcp/servers/:name/sign-in/:id",
		handle: async (p, cx) => {
			const name = p.str("name");
			const id = p.str("id");
			return { login: await on<McpSignInSession>(p, cx, "GET", `/${enc(id)}`, undefined, () => cx.core.mcpSignIns.get(name, id)) };
		},
	},
	{
		name: "mcp.signInAnswer",
		http: "POST /mcp/servers/:name/sign-in/:id/answer",
		handle: async (p, cx) => {
			const name = p.str("name");
			const id = p.str("id");
			const value = p.optStr("value");
			if (value === undefined) throw new ApiError("invalid_params", "value is required.");
			return { login: await on<McpSignInSession>(p, cx, "POST", `/${enc(id)}/answer`, { value }, () => cx.core.mcpSignIns.answer(name, id, value)) };
		},
	},
	{
		name: "mcp.signInCancel",
		http: "DELETE /mcp/servers/:name/sign-in/:id",
		handle: async (p, cx) => {
			const name = p.str("name");
			const id = p.str("id");
			return { login: await on<McpSignInSession>(p, cx, "DELETE", `/${enc(id)}`, undefined, () => cx.core.mcpSignIns.cancel(name, id, "app")) };
		},
	},
	{
		name: "mcp.signOut",
		http: "DELETE /mcp/servers/:name/sign-in",
		handle: async (p, cx) => {
			const name = p.str("name");
			await on(p, cx, "DELETE", "", undefined, () => cx.core.mcpSignIns.signOut(name, "app"));
			return { signedOut: true };
		},
	},
];
