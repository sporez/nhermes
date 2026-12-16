// The network on the client API: the owner sees this gateway and its members without their keys, sets what
// other machines may do here, invites, previews and joins, replaces a pair key, removes and leaves, and sees
// an unreachable machine as such. A network member may not call any of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiClient } from "../../src/remote/api-client.ts";
import { ApiSocketClient } from "./client.ts";
import { code, type Gateway, gateways } from "./network.ts";

type Obj = Record<string, any>;

const names = (n: Obj) => (n.members as Obj[]).map((m) => m.name);
const member = (n: Obj, name: string) => (n.members as Obj[]).find((m) => m.name === name)!;
/** Every pair secret a gateway holds. */
const secrets = (g: Gateway) => g.core.db.all<{ secret: string; prev_secret: string | null }>("SELECT secret, prev_secret FROM members").flatMap((r) => [r.secret, r.prev_secret].filter((s): s is string => !!s));

test("invite, preview and join through the app, then refresh, rotate a key, remove and leave", async () => {
	const n = await gateways(["alpha", "beta", "gamma"], { join: false });
	const [a, b, c] = n.list as [Gateway, Gateway, Gateway];
	const app = await ApiSocketClient.connect(c.port);
	const seen: string[] = [];
	const net = async (p: Promise<Obj>) => {
		const r = await p;
		seen.push(JSON.stringify(r));
		return r;
	};
	try {
		assert.ok((await a.api<Obj>("GET /")).features.includes("network"));
		const lone = await net(a.api("GET /network"));
		assert.deepEqual(lone, { self: a.core.members.self(), federationPort: a.server.pskPort, members: [], managed: false, acceptKeys: false, acceptBotEdits: false, acceptLogins: false });
		assert.ok(lone.federationPort! > 0);

		const before = Date.now();
		const invite = await a.api<Obj>("POST /network/invite");
		assert.match(invite.code, /^nh1\./);
		assert.ok(invite.expiresAt > before + 9 * 60_000 && invite.expiresAt <= Date.now() + 10 * 60_000, "milliseconds, about ten minutes on");
		await b.core.members.join(invite.code);

		const code2 = (await a.api<Obj>("POST /network/invite", { url: `http://127.0.0.1:${a.port}` })).code;
		assert.deepEqual(await app.call("network.preview", { code: code2 }), { preview: { name: "alpha", url: `http://127.0.0.1:${a.port}`, machines: 2 } });
		const joined = await net(app.call<Obj>("network.join", { code: code2 }));
		assert.deepEqual(names(joined), ["alpha", "beta"]);
		const alpha = member(joined, "alpha");
		assert.deepEqual(Object.keys(alpha).sort(), ["encrypted", "federationPort", "id", "joinedAt", "lastError", "lastSeenAt", "name", "reachable", "url"]);
		assert.deepEqual([alpha.id, alpha.reachable, alpha.encrypted, alpha.lastError, alpha.federationPort], [a.core.members.self().id, true, true, null, a.server.pskPort]);
		assert.ok(alpha.joinedAt >= before && alpha.lastSeenAt >= before);
		await assert.rejects(app.call("network.join", { code: code2 }), (e: { code: string }) => e.code === "conflict", "already in a network");
		await a.core.members.flush();
		assert.deepEqual(names(await net(a.api("GET /network"))), ["beta", "gamma"]);

		// The same code again is used up, and nonsense is not a code.
		await c.core.members.leave();
		await a.core.members.flush();
		assert.equal(await code(app.call("network.join", { code: code2 })), "not_allowed");
		assert.equal(await code(app.call("network.preview", { code: "nonsense" })), "invalid_params");
		assert.equal(await code(app.call("network.preview", {})), "invalid_params");
		assert.equal(await code(a.api("POST /network/invite", { url: "not an address" })), "invalid_params");
		await app.call("network.join", { code: (await a.api<Obj>("POST /network/invite")).code });
		await a.core.members.flush();

		// Rotating replaces the pair key and the link keeps working.
		const old = a.core.members.byName("beta")!.secret;
		assert.deepEqual(names(await net(a.api("POST /network/members/beta/rotate"))), ["beta", "gamma"]);
		assert.notEqual(a.core.members.byName("beta")!.secret, old);
		const fresh = await net(a.api("POST /network/refresh"));
		assert.deepEqual((fresh.members as Obj[]).map((m) => m.reachable), [true, true]);
		assert.equal(await code(a.api("POST /network/members/nobody/rotate")), "not_found");
		assert.equal(await code(a.api("DELETE /network/members/nobody")), "not_found");

		// A machine that is off shows as unreachable, with why, and cannot have its key replaced.
		await b.server.close();
		const offline = await net(a.api("POST /network/refresh"));
		assert.deepEqual([member(offline, "beta").reachable, member(offline, "gamma").reachable], [false, true]);
		assert.match(member(offline, "beta").lastError, /reachable/);
		assert.equal(await code(a.api("POST /network/members/beta/rotate")), "member_offline");

		// Removing it works while it is off; the others forget it too.
		assert.deepEqual(names(await net(a.api("DELETE /network/members/beta"))), ["gamma"]);
		await a.core.members.flush();
		assert.deepEqual(names(await net(app.call<Obj>("network.refresh"))), ["alpha"]);

		const left = await net(app.call<Obj>("network.leave"));
		assert.deepEqual(left.members, []);
		assert.deepEqual(names(await net(a.api("GET /network"))), [], "the others are told");
		assert.deepEqual(names(await net(app.call<Obj>("network.leave"))), [], "leaving twice does nothing");

		const all = seen.join("\n");
		for (const s of [old, ...n.list.flatMap(secrets)]) assert.ok(!all.includes(s), "no pair secret in any answer");
	} finally {
		await app.close();
		await n.close();
	}
});

test("the one switch, set over either transport or by an older app's name for it, and refused when wrong", async () => {
	const n = await gateways(["alpha"]);
	const g = n.list[0]!;
	const app = await ApiSocketClient.connect(g.port);
	try {
		const on = await g.api<Obj>("PATCH /network", { managed: true });
		assert.deepEqual([on.managed, on.acceptKeys, on.acceptBotEdits, on.acceptLogins], [true, true, true, true], "one switch, reported under the older names too");
		assert.equal(g.core.members.managed(), true);
		// An older app sets one of the three switches it knows: that sets the one switch.
		const off = await app.call<Obj>("network.update", { acceptBotEdits: false });
		assert.equal(off.managed, false);
		assert.equal(await code(g.api("PATCH /network", {})), "invalid_params");
		assert.equal(await code(g.api("PATCH /network", { acceptKeys: true, acceptLogins: false })), "invalid_params", "two different values for the one switch");
		assert.equal(await code(g.api("PATCH /network", { managed: "yes" })), "invalid_params");
		assert.equal(g.core.members.managed(), false, "a bad value changes nothing");
	} finally {
		await app.close();
		await n.close();
	}
});

test("a network member may not call the network operations", async () => {
	const n = await gateways(["alpha", "beta"]);
	const [a, b] = n.list as [Gateway, Gateway];
	const asMember = await ApiClient.open(b.core.members.target(a.core.members.self().id)!, "alpha");
	try {
		for (const op of ["network.get", "network.update", "network.invite", "network.preview", "network.join", "network.leave", "network.remove", "network.rotate", "network.refresh"]) {
			await assert.rejects(asMember.call(op, { name: "beta", acceptKeys: true }), (e: { code: string }) => e.code === "unknown_op", op);
		}
		assert.equal(a.core.members.managed(), false);
		assert.deepEqual(a.core.members.list().map((m) => m.name), ["beta"]);
	} finally {
		asMember.close();
		await n.close();
	}
});
