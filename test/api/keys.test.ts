// Keys beyond setting them (test/api/manage.test.ts): set on other machines too or on one of them only, sent
// to them later, told apart by their last characters, and marked when the service's environment sets them. A value never comes
// back, the gateway token goes nowhere, and a network member may not call any of it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ApiClient } from "../../src/remote/api-client.ts";
import { TOKEN } from "../helpers.ts";
import { ApiSocketClient } from "./client.ts";
import { code, type Gateway, gateways } from "./network.ts";

type Obj = Record<string, any>;

const file = (g: Gateway) => {
	try {
		return readFileSync(g.core.config.secretsPath, "utf8");
	} catch {
		return "";
	}
};

test("a key set here and on other machines, sent later, with each machine's own answer", async () => {
	process.env.NHERMES_TOKEN = TOKEN;
	const n = await gateways(["alpha", "beta", "gamma"]);
	const [a, b, c] = n.list as [Gateway, Gateway, Gateway];
	const app = await ApiSocketClient.connect(a.port);
	const answers: string[] = [];
	const keep = async (p: Promise<Obj>) => {
		const r = await p;
		answers.push(JSON.stringify(r));
		return r;
	};
	const value = "sk-shared-value-abcdef-123456";
	try {
		assert.ok((await a.api<Obj>("GET /")).features.includes("keys.send"));
		b.core.members.setAcceptsSecrets(true);

		const plain = await keep(a.api("PUT /keys/SHARED_KEY_T", { value: "sk-first-value-0000000000" }));
		assert.deepEqual(plain.members, []);
		assert.ok(!file(b).includes("SHARED_KEY_T"));

		const set = await keep(a.api("PUT /keys/SHARED_KEY_T", { value, alsoOn: ["beta", "gamma", "nobody", "beta"] }));
		assert.equal(set.key.source, "file");
		assert.deepEqual(set.members.map((m: Obj) => [m.name, m.ok]), [["beta", true], ["gamma", false], ["nobody", false]]);
		assert.match(set.members[1].error, /does not accept keys/);
		assert.equal(set.members[2].error, "not a member");
		assert.ok(file(a).includes(value) && file(b).includes(value) && !file(c).includes(value));

		c.core.members.setAcceptsSecrets(true);
		assert.deepEqual(await keep(app.call<Obj>("keys.send", { name: "SHARED_KEY_T", to: ["gamma"] })), { members: [{ name: "gamma", ok: true }] });
		assert.ok(file(c).includes(value));

		await b.server.close();
		const offline = await keep(a.api("POST /keys/SHARED_KEY_T/send", { to: ["beta", "gamma"] }));
		assert.deepEqual(offline.members.map((m: Obj) => m.ok), [false, true]);
		assert.match(offline.members[0].error, /reachable/);

		assert.deepEqual(await keep(a.api("POST /keys/SHARED_KEY_T/hint")), { hint: "…3456" });
		assert.deepEqual(await app.call("keys.hint", { name: "SHARED_KEY_T" }), { hint: "…3456" });

		assert.equal(await code(a.api("POST /keys/SHARED_KEY_T/send")), "invalid_params");
		assert.equal(await code(a.api("POST /keys/SHARED_KEY_T/send", { to: [] })), "invalid_params");
		assert.equal(await code(a.api("POST /keys/NOT_SET_KEY_T/send", { to: ["gamma"] })), "not_found");
		assert.equal(await code(a.api("POST /keys/NOT_SET_KEY_T/hint")), "not_found");
		await assert.rejects(a.api("POST /keys/NHERMES_TOKEN/send", { to: ["gamma"] }), (e: { code: string; message: string }) => e.code === "invalid_params" && /own gateway token/.test(e.message));
		assert.equal(await code(a.api("PUT /keys/NHERMES_TOKEN", { value: "another-token-0123456789", alsoOn: ["gamma"] })), "not_allowed");
		assert.equal(process.env.NHERMES_TOKEN, TOKEN);
		assert.ok(!file(c).includes("NHERMES_TOKEN"));

		for (const v of [value, "sk-first-value-0000000000", TOKEN]) assert.ok(!answers.join("\n").includes(v), "no value ever comes back");
	} finally {
		delete process.env.SHARED_KEY_T;
		await app.close();
		await n.close();
	}
});

test("a key set on one member only is saved there and nowhere else, or says why not", async () => {
	process.env.NHERMES_TOKEN = TOKEN;
	const n = await gateways(["alpha", "beta", "gamma"]);
	const [a, b, c] = n.list as [Gateway, Gateway, Gateway];
	const app = await ApiSocketClient.connect(a.port);
	const value = "sk-one-member-value-abcdef-654321";
	const put = (body: Obj, name = "MEMBER_KEY_T") => a.api<Obj>(`PUT /keys/${name}`, body);
	try {
		await assert.rejects(put({ node: "beta", value }), (e: { code: string; status: number; message: string }) =>
			e.code === "not_allowed" && e.status === 403 && e.message === "beta does not accept keys from other machines; turn on accepting keys from other machines in its Network settings");
		for (const g of n.list) assert.ok(!file(g).includes("MEMBER_KEY_T"));

		b.core.members.setAcceptsSecrets(true);
		assert.deepEqual(await put({ node: "beta", value }), { node: "beta", restartNeeded: false });
		assert.ok(file(b).includes(value));
		assert.ok(!file(a).includes("MEMBER_KEY_T") && !file(c).includes("MEMBER_KEY_T"));
		assert.ok(!((await a.api<Obj>("GET /keys")).items as Obj[]).some((k) => k.name === "MEMBER_KEY_T"));
		assert.deepEqual(await app.call("keys.set", { name: "MEMBER_KEY_T", node: "beta", value: `${value}-new` }), { node: "beta", restartNeeded: false });
		assert.ok(file(b).includes(`${value}-new`));

		// This gateway's own name is this gateway.
		const here = await put({ node: "alpha", value }, "OWN_NODE_KEY_T");
		assert.deepEqual([here.key.name, here.key.set, here.members], ["OWN_NODE_KEY_T", true, []]);
		assert.ok(file(a).includes("OWN_NODE_KEY_T") && !file(b).includes("OWN_NODE_KEY_T"));

		assert.equal(await code(put({ node: "delta", value })), "not_found");
		assert.equal(await code(put({ node: "beta", value, alsoOn: ["gamma"] })), "invalid_params");
		assert.equal(await code(put({ node: "beta", value: "" })), "invalid_params");
		assert.equal(await code(put({ node: "beta" })), "invalid_params");
		assert.equal(await code(put({ node: "beta", value }, "not-a-name")), "invalid_params");
		assert.equal(await code(put({ node: "beta", value: "another-token-0123456789" }, "NHERMES_TOKEN")), "not_allowed");
		assert.ok(!file(b).includes("NHERMES_TOKEN"));
		assert.ok(!file(c).includes("MEMBER_KEY_T"));

		await b.server.close();
		await assert.rejects(put({ node: "beta", value }), (e: { code: string; message: string }) => e.code === "member_offline" && !e.message.includes(value));
	} finally {
		delete process.env.MEMBER_KEY_T;
		delete process.env.OWN_NODE_KEY_T;
		await app.close();
		await n.close();
	}
});

test("a key the service's environment sets says so and cannot be changed here", async () => {
	process.env.FROM_SERVICE_KEY_T = "set-by-the-service-987654";
	const n = await gateways(["alpha"], { bots: [{ name: "main", default: true, secrets: ["FROM_SERVICE_KEY_T", "NEVER_SET_KEY_T"] }] });
	const g = n.list[0]!;
	try {
		const items = (await g.api<Obj>("GET /keys")).items as Obj[];
		const key = (name: string) => items.find((k) => k.name === name)!;
		assert.deepEqual([key("FROM_SERVICE_KEY_T").source, key("FROM_SERVICE_KEY_T").set, key("FROM_SERVICE_KEY_T").hint], ["environment", true, "…7654"]);
		assert.deepEqual([key("NEVER_SET_KEY_T").source, key("NEVER_SET_KEY_T").set], ["unset", false]);
		assert.equal(await code(g.api("PUT /keys/FROM_SERVICE_KEY_T", { value: "x-new-value-123456" })), "conflict");
		assert.equal(await code(g.api("DELETE /keys/FROM_SERVICE_KEY_T")), "conflict");
		assert.ok(!JSON.stringify(items).includes("set-by-the-service"));
	} finally {
		delete process.env.FROM_SERVICE_KEY_T;
		await n.close();
	}
});

test("a network member may not call the keys operations", async () => {
	const n = await gateways(["alpha", "beta"]);
	const [a, b] = n.list as [Gateway, Gateway];
	const asMember = await ApiClient.open(b.core.members.target(a.core.members.self().id)!, "alpha");
	try {
		for (const op of ["keys.list", "keys.set", "keys.delete", "keys.send", "keys.hint"]) {
			await assert.rejects(asMember.call(op, { name: "X_KEY_T", value: "v-123456789", to: ["beta"] }), (e: { code: string }) => e.code === "unknown_op", op);
		}
	} finally {
		asMember.close();
		await n.close();
	}
});
