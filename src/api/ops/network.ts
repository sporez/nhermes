// The network of machines (docs/API.md "Network"): the owner sees this gateway and its members, sets what
// other machines may do here, invites, joins, leaves, removes a member, replaces a pair key and refreshes, all
// through federation/members.ts as the panel does. The owner only. Every change answers the network as it is
// afterwards.
import { ApiError } from "../errors.ts";
import type { Op, OpContext } from "../ops.ts";
import type { Params } from "../params.ts";
import { networkJson, updateAllJson } from "../shapes/network.ts";

function update(p: Params, cx: OpContext) {
	const managed = p.optBool("managed");
	if (managed === undefined) throw new ApiError("invalid_params", "Give managed: true or false.");
	cx.core.members.setManaged(managed);
	return networkJson(cx.core);
}

/** The address a join code sends the other machine to, when the owner names one. */
function inviteUrl(p: Params): string | undefined {
	const url = p.optStr("url")?.trim();
	if (!url) return undefined;
	if (!/^https?:\/\/[^/\s]+/i.test(url) || !URL.canParse(url)) throw new ApiError("invalid_params", "url must be an address like http://192.0.2.10:9119.");
	return url;
}

export const networkOps: Op[] = [
	// Every machine's software, from this one (src/federation/update-all.ts).
	{ name: "network.updateStatus", http: "GET /network/software-update", handle: (_p, cx) => updateAllJson(cx.core.updateAll.status()) },
	{ name: "network.startUpdate", http: "POST /network/software-update", handle: (_p, cx) => updateAllJson(cx.core.updateAll.start()) },
	{ name: "network.cancelUpdate", http: "DELETE /network/software-update", handle: (_p, cx) => updateAllJson(cx.core.updateAll.cancel()) },
	{ name: "network.get", http: "GET /network", handle: (_p, cx) => networkJson(cx.core) },
	{ name: "network.update", http: "PATCH /network", handle: update },
	{
		name: "network.invite",
		http: "POST /network/invite",
		handle: (p, cx) => {
			const url = inviteUrl(p);
			if (!cx.core.members.pskPort()) throw new ApiError("conflict", "This gateway has no encrypted port for other machines, so a join code would not work; its log says why.");
			const { code, expiresAt } = cx.core.members.invite({ url });
			return { code, expiresAt: Math.round(expiresAt * 1000) };
		},
	},
	{
		name: "network.preview",
		http: "POST /network/preview",
		handle: async (p, cx) => {
			const r = await cx.core.members.preview(p.str("code"));
			return { preview: { name: r.name, url: r.url, machines: r.members } };
		},
	},
	{
		name: "network.join",
		http: "POST /network/join",
		handle: async (p, cx) => {
			await cx.core.members.join(p.str("code"));
			return networkJson(cx.core);
		},
	},
	{
		name: "network.leave",
		http: "POST /network/leave",
		handle: async (_p, cx) => {
			await cx.core.members.leave();
			return networkJson(cx.core);
		},
	},
	{
		name: "network.remove",
		http: "DELETE /network/members/:name",
		handle: async (p, cx) => {
			await cx.core.members.remove(p.str("name"));
			return networkJson(cx.core);
		},
	},
	{
		name: "network.rotate",
		http: "POST /network/members/:name/rotate",
		handle: async (p, cx) => {
			await cx.core.members.rotate(p.str("name"));
			return networkJson(cx.core);
		},
	},
	{
		// Delivers what is waiting for members and fetches their profiles, which also says who is reachable now.
		name: "network.refresh",
		http: "POST /network/refresh",
		handle: async (_p, cx) => {
			await Promise.all([cx.core.members.flush(), cx.core.roster.sync()]);
			return networkJson(cx.core);
		},
	},
];
