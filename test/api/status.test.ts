// The owner's view of what is going on, on the client API: every profile's open spaces in one list, watched,
// controlled and closed, and the permission reviews, newest first with the last day's totals. A network
// member may not call any of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiClient } from "../../src/remote/api-client.ts";
import type { CuaRun } from "../../src/spaces/cua.ts";
import { ApiSocketClient } from "./client.ts";
import { code, type Gateway, gateways } from "./network.ts";

type Obj = Record<string, any>;

function memoryCua() {
	const boxes = new Set<string>();
	const views: string[][] = [];
	const run: CuaRun = async (args) => {
		if (args[1] === "create") boxes.add(args[args.indexOf("--name") + 1]!);
		if (args[1] === "rm") boxes.delete(args.at(-1)!);
		if (args[1] === "ls") return { code: 0, stdout: JSON.stringify([...boxes].map((name) => ({ name }))), stderr: "" };
		if (args[1] === "view") {
			views.push(args);
			return { code: 0, stdout: JSON.stringify({ url: "http://127.0.0.1:9/viewer/#ticket=T", expires_at_unix: 2_000_000_000 }), stderr: "" };
		}
		return { code: 0, stdout: "{}", stderr: "" };
	};
	return { boxes, views, run };
}

test("every profile's open spaces in one list, watched, controlled and closed", async () => {
	const cua = memoryCua();
	let now = 1_800_000_000_000;
	const n = await gateways(["alpha"], { profiles: [{ name: "main", default: true }, { name: "ops" }], core: { spaces: { run: cua.run, now: () => now } } });
	const g = n.list[0]!;
	const app = await ApiSocketClient.connect(g.port);
	try {
		const features = (await g.api<Obj>("GET /")).features as string[];
		assert.ok(features.includes("spaces.all") && features.includes("reviews"));
		assert.deepEqual(await g.api("GET /spaces"), { spaces: [], idleMinutes: 30 });
		const one = await g.core.spaces.open("main");
		now += 60_000;
		const two = await g.core.spaces.open("ops");
		now += 60_000;
		g.core.spaces.touch(one.id);
		assert.deepEqual(await app.call("spaces.list"), {
			spaces: [
				{ id: one.id, openedAt: 1_800_000_000_000, watching: 0, controlling: 0, profileId: "main", lastUsedAt: 1_800_000_120_000 },
				{ id: two.id, openedAt: 1_800_000_060_000, watching: 0, controlling: 0, profileId: "ops", lastUsedAt: 1_800_000_060_000 },
			],
			idleMinutes: 30,
		});

		const watch = (await g.api<Obj>(`POST /spaces/${two.id}/view`)).view;
		assert.match(watch.path, /^\/spaces\/view\/[A-Za-z0-9_-]{24}\/viewer\/#ticket=T$/);
		assert.equal(watch.expiresAt, 2_000_000_000_000);
		await app.call("spaces.view", { id: one.id, control: true });
		assert.deepEqual(cua.views.map((v) => v.includes("--view-only")), [true, false]);

		// A followed chat of that profile hears of a close made from the list.
		const chat = await g.core.sessions.create("ops");
		await app.call("sessions.subscribe", { id: chat.id });
		assert.deepEqual(await g.api(`DELETE /spaces/${two.id}`), {});
		const event = await app.waitEvent((e) => e.event === "spaces.changed" && e.sessionId === chat.id);
		assert.deepEqual(event.data.spaces, []);
		assert.equal(cua.boxes.size, 1);
		assert.deepEqual(await app.call("spaces.close", { id: one.id }), {});
		assert.deepEqual((await g.api<Obj>("GET /spaces")).spaces, []);

		assert.equal(await code(g.api(`DELETE /spaces/${two.id}`)), "not_found");
		assert.equal(await code(g.api("POST /spaces/s-0000/view")), "not_found");
		assert.equal(await code(app.call("spaces.close", {})), "invalid_params");
		assert.equal(await code(app.call("spaces.view", { id: "s-0000" })), "not_found");
	} finally {
		await app.close();
		await n.close();
	}
});

test("permission reviews: newest first, filtered and limited, with the last day's totals and whether review is on", async () => {
	const n = await gateways(["alpha"]);
	const g = n.list[0]!;
	delete process.env.TEST_JEV_KEY;
	try {
		assert.deepEqual(await g.api("GET /reviews"), { items: [], lastDay: { autoAllowed: 0, asked: 0, unavailable: 0 }, active: false });
		const record = (command: string, outcome: Parameters<typeof g.core.reviewLog.record>[0]["outcome"]) =>
			g.core.reviewLog.record({ sessionId: "20261101_000000_child1", attentionId: "20261101_000000_root01", profile: "alphamain", tool: "bash", command, reasons: "run mkdir (it may change something)", outcome });
		const old = record("mkdir /tmp/old", { kind: "allow", reason: "fine", elapsedMs: 100, probabilities: { allow: 0.95, deny: 0.05 }, confidence: 0.9 });
		g.core.db.run("UPDATE reviews SET at = at - 90000 WHERE id = ?", old);
		const asked = record("mkdir /tmp/a", { kind: "ask", reason: "not what was asked", elapsedMs: 200, probabilities: { allow: 0.2, deny: 0.8 }, confidence: 0.7 });
		g.core.reviewLog.ownerAnswered(asked, "deny");
		record("mkdir /tmp/b", { kind: "ask", reason: "Jev review unavailable", error: "no answer", elapsedMs: 3000 });
		const before = Date.now() - 10_000;
		record("mkdir /tmp/c", { kind: "allow", reason: "fine", elapsedMs: 90, probabilities: { allow: 0.9, deny: 0.1 }, confidence: 0.8 });

		process.env.TEST_JEV_KEY = "sk-test-jev-key-1234567890";
		const all = await g.api<Obj>("GET /reviews");
		assert.equal(all.active, true);
		assert.deepEqual(all.lastDay, { autoAllowed: 1, asked: 1, unavailable: 1 });
		assert.deepEqual(all.items.map((r: Obj) => [r.command, r.outcome]), [["mkdir /tmp/c", "auto_allowed"], ["mkdir /tmp/b", "unavailable"], ["mkdir /tmp/a", "asked"], ["mkdir /tmp/old", "auto_allowed"]]);
		const { at, id, ...rest } = all.items[2];
		assert.equal(id, asked);
		assert.ok(at >= before - 60_000 && at <= Date.now(), "milliseconds");
		assert.deepEqual(rest, {
			sessionId: "20261101_000000_root01",
			callSessionId: "20261101_000000_child1",
			profileId: "alphamain",
			tool: "bash",
			command: "mkdir /tmp/a",
			reasons: "run mkdir (it may change something)",
			outcome: "asked",
			pAllow: 0.2,
			pDeny: 0.8,
			confidence: 0.7,
			detail: "not what was asked",
			elapsedMs: 200,
			ownerChoice: "deny",
		});
		assert.deepEqual([all.items[1].pAllow, all.items[1].ownerChoice], [null, null]);
		assert.deepEqual((await g.api<Obj>("GET /reviews", { outcome: "auto_allowed" })).items.map((r: Obj) => r.command), ["mkdir /tmp/c", "mkdir /tmp/old"]);
		assert.equal((await g.api<Obj>("GET /reviews", { limit: 2 })).items.length, 2);
		assert.equal(await code(g.api("GET /reviews", { outcome: "allowed" })), "invalid_params");
		assert.equal(await code(g.api("GET /reviews", { limit: 501 })), "invalid_params");
	} finally {
		delete process.env.TEST_JEV_KEY;
		await n.close();
	}
});

test("a network member may not call the spaces list or the reviews", async () => {
	const n = await gateways(["alpha", "beta"]);
	const [a, b] = n.list as [Gateway, Gateway];
	const asMember = await ApiClient.open(b.core.members.target(a.core.members.self().id)!, "alpha");
	try {
		for (const op of ["spaces.list", "spaces.close", "spaces.view", "reviews.list"]) {
			await assert.rejects(asMember.call(op, { id: "s-0000" }), (e: { code: string }) => e.code === "unknown_op", op);
		}
	} finally {
		asMember.close();
		await n.close();
	}
});
