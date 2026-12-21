// A profile's open spaces and live views of them (docs/API.md "Watching a space"): the list a client pins in every chat
// with the profile (`spaces.changed` keeps it current), and the link behind a `space` card, made when the owner opens
// it; the owner can also close one. A member's profile's space is viewed through this gateway too: the member makes the
// view for this gateway and it is served here (src/spaces/viewer.ts), so the app only ever talks to the gateway it
// is connected to. The owner also has every profile's open spaces on this gateway in one list (`spaces.*`).
import { SpaceGone, type SpaceInfo } from "../../spaces/spaces.ts";
import { ApiError } from "../errors.ts";
import { localSession } from "../lookup.ts";
import type { Op, OpContext } from "../ops.ts";
import type { Params } from "../params.ts";
import { ownerSpaceJson, spaceJson } from "../shapes/spaces.ts";

/** The open space on this gateway a call names, whichever profile's it is. */
function openSpace(p: Params, cx: OpContext): SpaceInfo {
	const id = p.str("id");
	const space = cx.core.spaces.list().find((s) => s.id === id);
	if (!space) throw new SpaceGone(`Space ${id} is closed.`);
	return space;
}

export const spaceOps: Op[] = [
	{
		name: "spaces.list",
		http: "GET /spaces",
		handle: (_p, cx) => ({ spaces: cx.core.spaces.list().map(ownerSpaceJson), idleMinutes: cx.core.config.spaces.idleMinutes }),
	},
	{
		name: "spaces.close",
		http: "DELETE /spaces/:id",
		handle: async (p, cx) => {
			const space = openSpace(p, cx);
			await cx.core.spaces.close(space.profile, space.id, { byOwner: true });
			return {};
		},
	},
	{
		name: "spaces.view",
		http: "POST /spaces/:id/view",
		handle: async (p, cx) => {
			const space = openSpace(p, cx);
			return { view: await cx.core.viewer.open(space.profile, space.id, { control: p.optBool("control") ?? false }) };
		},
	},
	{
		name: "sessions.spaces",
		http: "GET /sessions/:id/spaces",
		members: true,
		forward: true,
		handle: (p, cx) => ({ spaces: cx.core.spaces.list(localSession(cx, p.str("id")).profile).map(spaceJson) }),
	},
	{
		name: "sessions.closeSpace",
		http: "DELETE /sessions/:id/spaces/:space",
		members: true,
		forward: true,
		handle: async (p, cx) => {
			const row = localSession(cx, p.str("id"));
			const space = p.str("space");
			if (!cx.core.spaces.list(row.profile).some((s) => s.id === space)) throw new SpaceGone(`Space ${space} is closed.`);
			await cx.core.spaces.close(row.profile, space, { byOwner: true });
			return {};
		},
	},
	{
		name: "sessions.viewSpace",
		http: "POST /sessions/:id/spaces/:space/view",
		members: true,
		forward: true,
		remote: async (p, cx, row) => {
			const r = (await cx.core.memberChats.forward(row, "sessions.viewSpace", { space: p.str("space"), control: p.optBool("control") ?? false })) as { view?: { path?: unknown; expiresAt?: unknown } };
			if (typeof r.view?.path !== "string" || typeof r.view.expiresAt !== "number") throw new ApiError("internal", "The other machine gave a view this gateway could not use.");
			return { view: cx.core.viewer.relay(row.remote_node!, r.view.path, r.view.expiresAt) };
		},
		handle: async (p, cx) => {
			const row = localSession(cx, p.str("id"));
			const member = cx.caller.kind === "member" ? cx.caller.member.node_id : undefined;
			return { view: await cx.core.viewer.open(row.profile, p.str("space"), { control: p.optBool("control") ?? false, ...(member ? { member } : {}) }) };
		},
	},
];
