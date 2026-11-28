// Provider sign-ins (docs/API.md "Provider sign-ins"): the sign-in flows of core/logins.ts on this machine,
// or on the network member `node` names, forwarded over the member link as the panel does (that machine's
// owner must allow it). The owner only. Codes, links, prompts and answers travel; credentials never do.
import type { LoginProvider, LoginSession } from "../../core/logins.ts";
import { memberLogins } from "../../federation/logins.ts";
import { ApiError } from "../errors.ts";
import { networkNode } from "../lookup.ts";
import type { Op, OpContext } from "../ops.ts";
import type { Params } from "../params.ts";

/** Runs a call on this machine, or on the member `node` names: its /federation/logins route `sub`. */
async function on<T>(p: Params, cx: OpContext, method: string, sub: string, body: Record<string, unknown> | undefined, here: () => T | Promise<T>): Promise<T> {
	const node = networkNode(p, cx);
	return node ? ((await memberLogins(cx.core, node, method, sub, body)) as T) : here();
}

const path = (id: string) => `/${encodeURIComponent(id)}`;

export const loginOps: Op[] = [
	{
		name: "logins.list",
		http: "GET /logins",
		handle: (p, cx) => on<{ providers: LoginProvider[] }>(p, cx, "GET", "", undefined, async () => ({ providers: await cx.core.logins.list() })),
	},
	{
		name: "logins.start",
		http: "POST /logins",
		handle: async (p, cx) => {
			const provider = p.str("provider");
			return { login: await on<LoginSession>(p, cx, "POST", "", { provider }, () => cx.core.logins.start(provider, "app")) };
		},
	},
	{
		name: "logins.get",
		http: "GET /logins/:id",
		handle: async (p, cx) => {
			const id = p.str("id");
			return { login: await on<LoginSession>(p, cx, "GET", path(id), undefined, () => cx.core.logins.get(id)) };
		},
	},
	{
		name: "logins.answer",
		http: "POST /logins/:id/answer",
		handle: async (p, cx) => {
			const id = p.str("id");
			// An empty answer is one: some prompts take blank for their default.
			const value = p.optStr("value");
			if (value === undefined) throw new ApiError("invalid_params", "value is required.");
			return { login: await on<LoginSession>(p, cx, "POST", `${path(id)}/answer`, { value }, () => cx.core.logins.answer(id, value)) };
		},
	},
	{
		name: "logins.cancel",
		http: "DELETE /logins/:id",
		handle: async (p, cx) => {
			const id = p.str("id");
			return { login: await on<LoginSession>(p, cx, "DELETE", path(id), undefined, () => cx.core.logins.cancel(id, "app")) };
		},
	},
	{
		name: "logins.logout",
		http: "DELETE /logins/providers/:provider",
		handle: async (p, cx) => {
			const provider = p.str("provider");
			await on(p, cx, "DELETE", `/providers/${encodeURIComponent(provider)}`, undefined, () => cx.core.logins.logout(provider, "app"));
			return { loggedOut: true };
		},
	},
];
