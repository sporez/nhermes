// Memory on the client API: the owner lists, searches, adds, changes and removes what a profile or a shared space
// remembers. One owner's screen never reaches another's items, a member's profile's memory stays on its machine,
// known keys are redacted, and a network member may not call any of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiClient } from "../../src/remote/api-client.ts";
import { registerSecret } from "../../src/log.ts";
import { ApiSocketClient } from "./client.ts";
import { code, gateways } from "./network.ts";

type Obj = Record<string, any>;

test("a profile's memory and a shared space: listed pinned first, searched, added, changed and removed", async () => {
	const n = await gateways(["alpha"], { profiles: [{ name: "main", default: true, sharedMemory: ["house"] }, { name: "ops", sharedMemory: ["house", "lab"] }] });
	const g = n.list[0]!;
	const app = await ApiSocketClient.connect(g.port);
	try {
		assert.ok((await g.api<Obj>("GET /")).features.includes("memory"));
		assert.deepEqual((await g.api<Obj>("GET /memory/spaces")).items, [{ name: "house", profiles: ["main", "ops"] }, { name: "lab", profiles: ["ops"] }]);
		assert.deepEqual(await g.api("GET /memory", { owner: "main" }), { items: [], nextCursor: null });

		const before = Date.now() - 1000;
		const made = (await g.api<Obj>("POST /memory", { owner: "main", body: "  The router is in the closet.  ", title: "Router" })).memory;
		const { id, createdAt, updatedAt, ...rest } = made;
		assert.equal(typeof id, "number");
		assert.ok(createdAt >= before && updatedAt === createdAt, "milliseconds");
		assert.deepEqual(rest, { owner: "main", kind: "fact", title: "Router", body: "The router is in the closet.", tags: [], source: "owner", pinned: false, bot: null });
		const pinned = (await app.call<Obj>("memory.create", { owner: "main", body: "Always answer briefly.", pinned: true })).memory;
		g.core.memory.add({ name: "main", sharedMemory: [] }, { body: "Printers are loud.", kind: "note", tags: ["office", "noise"] });
		const list = (await g.api<Obj>("GET /memory", { owner: "main" })).items as Obj[];
		assert.deepEqual([list[0]!.id, list.length], [pinned.id, 3], "pinned first");
		assert.deepEqual(list.find((m) => m.kind === "note")!.tags, ["office", "noise"]);
		assert.deepEqual(((await g.api<Obj>("GET /memory", { owner: "main", limit: 1 })).items as Obj[]).map((m) => m.id), [pinned.id]);
		assert.deepEqual(((await g.api<Obj>("GET /memory", { owner: "main", q: "closet rout" })).items as Obj[]).map((m) => m.id), [id]);

		const changed = (await g.api<Obj>(`PATCH /memory/${id}`, { owner: "main", body: "The router is in the hall.", pinned: true })).memory;
		assert.deepEqual([changed.body, changed.title, changed.pinned], ["The router is in the hall.", "Router", true]);
		assert.ok(changed.updatedAt >= updatedAt);
		assert.equal((await app.call<Obj>("memory.update", { id, owner: "main", title: "" })).memory.title, "");

		// A shared space is its own owner.
		const shared = (await g.api<Obj>("POST /memory", { owner: "shared:house", body: "Bins go out on Tuesday." })).memory;
		assert.equal(shared.owner, "shared:house");
		assert.deepEqual(((await g.api<Obj>("GET /memory", { owner: "shared:house" })).items as Obj[]).map((m) => m.id), [shared.id]);
		assert.deepEqual(((await g.api<Obj>("GET /memory", { owner: "shared:house", q: "bins" })).items as Obj[]).map((m) => m.id), [shared.id]);
		assert.equal(((await g.api<Obj>("GET /memory", { owner: "main" })).items as Obj[]).length, 3, "the profile's own list leaves the space out");

		// One owner never reaches another's item.
		assert.equal(await code(g.api(`PATCH /memory/${shared.id}`, { owner: "main", body: "x" })), "not_found");
		assert.equal(await code(g.api(`DELETE /memory/${shared.id}`, { owner: "ops" })), "not_found");
		assert.equal(await code(g.api(`DELETE /memory/${id}`, { owner: "shared:house" })), "not_found");

		assert.deepEqual(await g.api(`DELETE /memory/${shared.id}`, { owner: "shared:house" }), { deleted: true, id: shared.id });
		assert.equal(await code(g.api(`DELETE /memory/${shared.id}`, { owner: "shared:house" })), "not_found");
		assert.deepEqual((await app.call<Obj>("memory.delete", { owner: "main", id })), { deleted: true, id });

		// A space no profile lists any more stays reachable while it holds something.
		g.core.memory.add({ name: "(panel)", sharedMemory: ["old"] }, { body: "left over", space: "old" });
		assert.deepEqual((await g.api<Obj>("GET /memory/spaces")).items.at(-1), { name: "old", profiles: [] });
		assert.equal(((await g.api<Obj>("GET /memory", { owner: "shared:old" })).items as Obj[]).length, 1);

		registerSecret("sk-remembered-secret-123456");
		const secret = (await g.api<Obj>("POST /memory", { owner: "main", body: "key sk-remembered-secret-123456", title: "sk-remembered-secret-123456" })).memory;
		assert.deepEqual([secret.body, secret.title], ["key [redacted]", "[redacted]"]);

		for (const [route, params, want] of [
			["GET /memory", {}, "invalid_params"],
			["GET /memory", { owner: "nobody" }, "profile_not_found"],
			["GET /memory", { owner: "shared:nowhere" }, "not_found"],
			["GET /memory", { owner: "shared:" }, "not_found"],
			["GET /memory", { owner: "main", limit: 501 }, "invalid_params"],
			["POST /memory", { owner: "main" }, "invalid_params"],
			["POST /memory", { owner: "main", body: "   " }, "invalid_params"],
			["POST /memory", { owner: "shared:typo", body: "x" }, "not_found"],
			[`PATCH /memory/${pinned.id}`, { owner: "main" }, "invalid_params"],
			[`PATCH /memory/${pinned.id}`, { owner: "main", body: "" }, "invalid_params"],
			["PATCH /memory/abc", { owner: "main", body: "x" }, "invalid_params"],
		] as const) {
			assert.equal(await code(g.api(route, params)), want, `${route} ${JSON.stringify(params)}`);
		}
	} finally {
		await app.close();
		await n.close();
	}
});

test("a member's profile's memory stays on its machine, and a member may not call the memory operations", async () => {
	const n = await gateways(["alpha", "beta"]);
	const [a, b] = n.list;
	const asMember = await ApiClient.open(b!.core.members.target(a!.core.members.self().id)!, "alpha");
	try {
		await assert.rejects(a!.api("GET /memory", { owner: "betamain-beta" }), (e: { code: string; message: string }) => e.code === "not_available" && /on beta/.test(e.message));
		assert.equal(await code(a!.api("POST /memory", { owner: "betamain-beta", body: "x" })), "not_available");
		for (const op of ["memory.list", "memory.create", "memory.update", "memory.delete", "memory.spaces"]) {
			await assert.rejects(asMember.call(op, { owner: "alphamain", body: "x" }), (e: { code: string }) => e.code === "unknown_op", op);
		}
	} finally {
		asMember.close();
		await n.close();
	}
});
