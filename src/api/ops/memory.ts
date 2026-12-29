// What profiles and bots remember (docs/API.md "Memory"): the owner lists, searches, adds, changes, moves and removes one
// owner's items, a local profile's, a shared space's or a bot's, as the panel does. The owner only. A member's profile keeps
// its memory on its own machine.
import { botOwner, type MemoryItem, ownerScope, sharedOwner } from "../../memory/memory.ts";
import { ApiError } from "../errors.ts";
import { profileOf } from "../lookup.ts";
import type { Op, OpContext } from "../ops.ts";
import type { Params } from "../params.ts";
import { memoryJson } from "../shapes/memory.ts";

/** The shared spaces this gateway's profiles list, plus any that still hold items, each with the profiles using it. */
function spaces(cx: OpContext): { name: string; profiles: string[] }[] {
	const local = cx.core.profiles.list().filter((b) => !b.isPeer && !b.remote);
	const names = [...new Set([...local.flatMap((b) => b.sharedMemory), ...cx.core.memory.spacesInUse()])].sort();
	return names.map((name) => ({ name, profiles: local.filter((b) => b.sharedMemory.includes(name)).map((b) => b.name) }));
}

const json = (cx: OpContext, m: MemoryItem) => memoryJson(m, (id) => cx.core.bots.store.get(id)?.name);

/** The owner a call names, checked to exist here, with what it may touch. */
function ownerOf(owner: string, cx: OpContext) {
	if (owner.startsWith("shared:")) {
		if (!spaces(cx).some((s) => sharedOwner(s.name) === owner)) throw new ApiError("not_found", `There is no shared memory space ${owner.slice(7)} on this gateway.`);
	} else if (owner.startsWith("bot:")) {
		if (!cx.core.bots.store.list().some((b) => botOwner(b.id) === owner)) throw new ApiError("not_found", "That bot is not on this gateway any more.");
	} else {
		const profile = profileOf(cx, owner);
		if (profile.remote) throw new ApiError("not_available", `${profile.displayName}'s memory is on ${profile.remote.node}. Connect to that machine to see it.`);
	}
	return { owner, ...ownerScope(owner) };
}

/** An item of this owner; another owner's is not found, so one screen never reaches another's. */
function itemOf(p: Params, cx: OpContext, owner: string): MemoryItem {
	const id = p.optInt("id", { min: 1 });
	if (id === undefined) throw new ApiError("invalid_params", "id is required.");
	const item = cx.core.memory.get(id);
	if (!item || item.owner !== owner) throw new ApiError("not_found", `No memory ${id} here.`);
	return item;
}

function text(p: Params, key: string): string | undefined {
	const v = p.optStr(key);
	if (v !== undefined && !v.trim()) throw new ApiError("invalid_params", `${key} cannot be blank.`);
	return v;
}

export const memoryOps: Op[] = [
	{
		name: "memory.list",
		http: "GET /memory",
		handle: (p, cx) => {
			const { scope, space } = ownerOf(p.str("owner"), cx);
			const q = p.optStr("q")?.trim();
			const limit = p.optInt("limit", { min: 1, max: 500 });
			// A search answers the best matches, at most 50; the list, pinned first, the newest.
			const items = q ? cx.core.memory.search(scope, q, { limit: limit ?? 50, space }) : cx.core.memory.list(scope, { limit: limit ?? 300, space });
			return { items: items.map((m) => json(cx, m)), nextCursor: null };
		},
	},
	{ name: "memory.spaces", http: "GET /memory/spaces", handle: (_p, cx) => ({ items: spaces(cx), nextCursor: null }) },
	{
		name: "memory.create",
		http: "POST /memory",
		handle: (p, cx) => {
			const { scope, space } = ownerOf(p.str("owner"), cx);
			const body = text(p, "body");
			if (body === undefined) throw new ApiError("invalid_params", "body is required.");
			const item = cx.core.memory.add(scope, { body, title: p.optStr("title"), pinned: p.optBool("pinned"), space, source: "owner" });
			return { memory: json(cx, item) };
		},
	},
	{
		name: "memory.update",
		http: "PATCH /memory/:id",
		handle: (p, cx) => {
			const { owner, scope } = ownerOf(p.str("owner"), cx);
			const item = itemOf(p, cx, owner);
			const patch = { body: text(p, "body"), title: p.optStr("title"), pinned: p.optBool("pinned") };
			const moveTo = p.optStr("moveTo");
			const changes = patch.body !== undefined || patch.title !== undefined || patch.pinned !== undefined;
			if (!changes && moveTo === undefined) throw new ApiError("invalid_params", "Give a body, a title, pinned or moveTo to change.");
			const to = moveTo === undefined ? owner : ownerOf(moveTo, cx).owner;
			const changed = changes ? cx.core.memory.update(scope, item.id, patch) : item;
			return { memory: json(cx, to === owner ? changed : cx.core.memory.move(item.id, to)) };
		},
	},
	{
		name: "memory.delete",
		http: "DELETE /memory/:id",
		handle: (p, cx) => {
			const { owner, scope } = ownerOf(p.str("owner"), cx);
			const item = itemOf(p, cx, owner);
			cx.core.memory.forget(scope, item.id);
			return { deleted: true, id: item.id };
		},
	},
];
