// Provider sign-ins on the client API: the owner lists providers, signs this machine in (a device code, prompts,
// a pasted address), cancels and signs out, profiles on a provider that needs signing in say so, and the same calls
// reach a network member that allows it. A member never calls them and never sees which sign-ins are missing.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ProfileConfig } from "../../src/config.ts";
import { ApiClient } from "../../src/remote/api-client.ts";
import { startServer } from "../../src/server.ts";
import { fauxModels, tempDir, testConfig, testCore } from "../helpers.ts";
import { ApiSocketClient, http } from "./client.ts";
import { fakeLogins } from "./fake-logins.ts";

type Obj = Record<string, any>;

async function gateway(dir: string, name: string, spare: string[] = [], extra: ProfileConfig[] = []) {
	const d = join(dir, name);
	const fake = fakeLogins(fauxModels().models, spare);
	const config = testConfig(d, [{ name: `${name}main`, default: true }, { name: `${name}ops`, model: "dev/dev-1" }, ...extra], { node: { name } });
	const core = await testCore(d, { models: fake.models, config });
	const server = await startServer(core, { host: "127.0.0.1", port: 0 });
	return { core, config, server, fake, port: server.port, api: http(server.port) };
}

async function alone(spare: string[] = [], extra: ProfileConfig[] = []) {
	const t = await tempDir();
	const g = await gateway(t.dir, "alpha", spare, extra);
	return {
		...g,
		close: async () => {
			await g.server.close();
			await g.core.close();
			await t.cleanup();
		},
	};
}

const login = async (p: Promise<Obj>) => (await p).login as Obj;
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code: string }) => e.code);
const provider = async (api: ReturnType<typeof http>, id: string) => ((await api<Obj>("GET /logins")).providers as Obj[]).find((p) => p.id === id)!;
const signInOf = async (api: ReturnType<typeof http>, id: string) => ((await api<Obj>(`GET /profiles/${id}`)).profile as Obj).signIn as Obj | undefined;
/** Resolves with the `n`th `logins.changed` event the socket has had. */
const changed = (app: ApiSocketClient, n: number) => app.waitEvent((e) => e.event === "logins.changed" && app.eventsOf("logins.changed").indexOf(e) === n - 1);

test("the app lists providers, signs one in with a device code, and signs it out", async () => {
	const g = await alone();
	const app = await ApiSocketClient.connect(g.port);
	try {
		assert.ok((await g.api<Obj>("GET /")).features.includes("logins"));
		const expires = 1793125639000;
		writeFileSync(g.config.pi.authPath, JSON.stringify({ paste: { type: "oauth", access: "a", refresh: "r", expires }, ask: { type: "oauth", expires: Number.MAX_SAFE_INTEGER } }));
		g.fake.signedIn.add("paste").add("ask");
		assert.deepEqual(await provider(g.api, "dev"), { id: "dev", name: "Device Co", oauth: { label: "Sign in to Device Co", subscription: true }, apiKey: false, status: { kind: "none" } });
		assert.deepEqual((await provider(g.api, "paste")).status, { kind: "oauth", expires });
		assert.deepEqual((await provider(g.api, "ask")).status, { kind: "oauth" }, "a sign-in that never runs out has no time");
		assert.deepEqual(await provider(g.api, "keyonly"), { id: "keyonly", name: "Key Co", oauth: null, apiKey: true, keyEnv: "KEYONLY_API_KEY", status: { kind: "none" } });
		assert.deepEqual(await signInOf(g.api, "alphaops"), { provider: "dev", name: "Device Co", reason: "not signed in", kind: "oauth" });
		assert.equal(await signInOf(g.api, "alphamain"), undefined);
		const profiles = ((await app.call<Obj>("profiles.list")).items as Obj[]).map((b) => [b.id, b.signIn?.provider]);
		assert.deepEqual(profiles, [["alphamain", undefined], ["alphaops", "dev"]]);

		const before = Date.now();
		const started = await login(g.api("POST /logins", { provider: "dev" }));
		assert.equal(started.provider, "dev");
		assert.equal(started.state, "waiting");
		assert.ok(started.startedAt >= before && started.startedAt <= Date.now(), "milliseconds");
		assert.deepEqual(started.events.map((e: Obj) => e.type), ["info", "device_code", "progress"]);
		const { at, ...shown } = started.events[1];
		assert.ok(at >= before);
		assert.deepEqual(shown, { type: "device_code", userCode: "ABCD-1234", verificationUri: "https://example.com/device", expiresInSeconds: 900 });
		assert.equal((await provider(g.api, "dev")).open, started.id);
		assert.deepEqual(await login(app.call("logins.get", { id: started.id })), started);
		assert.equal(await code(g.api("POST /logins", { provider: "dev" })), "conflict");

		g.fake.approve();
		assert.deepEqual((await changed(app, 1)).data, { provider: "dev" });
		const done = await login(g.api(`GET /logins/${started.id}`));
		assert.deepEqual([done.state, done.message], ["done", "Signed in to Device Co"]);
		assert.ok(done.finishedAt >= started.startedAt);
		assert.equal((await provider(g.api, "dev")).status.kind, "oauth");
		assert.equal((await provider(g.api, "dev")).open, undefined);
		assert.equal(await signInOf(g.api, "alphaops"), undefined);

		// A refresh that fails is a change too, and marks the profiles; a working call clears it.
		g.core.logins.modelOutcome({ provider: "dev", stopReason: "error", errorMessage: "OAuth refresh failed for dev" });
		await changed(app, 2);
		assert.match((await provider(g.api, "dev")).lastError, /OAuth refresh failed/);
		assert.equal((await signInOf(g.api, "alphaops"))!.reason, "needs signing in again");
		g.core.logins.modelOutcome({ provider: "dev", stopReason: "stop" });
		await changed(app, 3);
		assert.equal(await signInOf(g.api, "alphaops"), undefined);

		assert.deepEqual(await g.api("DELETE /logins/providers/dev"), { loggedOut: true });
		await changed(app, 4);
		assert.equal((await provider(g.api, "dev")).status.kind, "none");
		assert.equal((await signInOf(g.api, "alphaops"))!.reason, "not signed in");
	} finally {
		await app.close();
		await g.close();
	}
});

test("a profile on a provider that only takes a key says it needs a key, not a sign-in", async () => {
	const g = await alone([], [{ name: "alphawriter", model: "keyonly/k-1" }]);
	const app = await ApiSocketClient.connect(g.port);
	try {
		const need = { provider: "keyonly", name: "Key Co", reason: "not signed in", kind: "key" };
		assert.deepEqual(await signInOf(g.api, "alphawriter"), need);
		const listed = ((await app.call<Obj>("profiles.list")).items as Obj[]).find((b) => b.id === "alphawriter")!;
		assert.deepEqual(listed.signIn, need);
		assert.equal((await signInOf(g.api, "alphaops"))!.kind, "oauth");
	} finally {
		await app.close();
		await g.close();
	}
});

test("prompts are answered, a blank answer counts, and a sign-in can fail or be cancelled", async () => {
	const g = await alone();
	try {
		const ask = await login(g.api("POST /logins", { provider: "ask" }));
		assert.equal(ask.state, "prompt");
		assert.deepEqual(ask.prompt, { type: "select", message: "Which account?", options: [{ id: "personal", label: "Personal" }, { id: "work", label: "Work", description: "An organization's account" }] });
		assert.equal(await code(g.api(`POST /logins/${ask.id}/answer`, { value: "school" })), "invalid_params");
		assert.equal(await code(g.api(`POST /logins/${ask.id}/answer`, {})), "invalid_params");
		await g.api(`POST /logins/${ask.id}/answer`, { value: "work" });
		const second = await login(g.api(`GET /logins/${ask.id}`));
		assert.deepEqual(second.prompt, { type: "text", message: "Server address (blank for the usual one)", placeholder: "example.com" });
		await g.api(`POST /logins/${ask.id}/answer`, { value: "" });
		assert.equal((await login(g.api(`GET /logins/${ask.id}`))).state, "done");
		assert.deepEqual(g.fake.answers, ["work", ""]);
		assert.equal(await code(g.api(`POST /logins/${ask.id}/answer`, { value: "again" })), "conflict");

		const paste = await login(g.api("POST /logins", { provider: "paste" }));
		assert.equal(paste.events[0].type, "auth_url");
		assert.equal(paste.prompt.type, "manual_code");
		const cancelled = await login(g.api(`DELETE /logins/${paste.id}`));
		assert.deepEqual([cancelled.state, cancelled.message, cancelled.prompt], ["cancelled", "Cancelled", undefined]);
		assert.equal((await login(g.api(`GET /logins/${paste.id}`))).state, "cancelled");

		const bad = await login(g.api("POST /logins", { provider: "paste" }));
		await g.api(`POST /logins/${bad.id}/answer`, { value: "https://example.com/nothing" });
		const failed = await login(g.api(`GET /logins/${bad.id}`));
		assert.deepEqual([failed.state, failed.message], ["failed", "That address has no code in it"]);
		assert.equal((await provider(g.api, "paste")).lastError, undefined, "the attempt failed, not the provider");
	} finally {
		await g.close();
	}
});

test("what cannot be done answers with the API's error codes", async () => {
	const spare = ["spare-1", "spare-2", "spare-3"];
	const g = await alone(spare);
	try {
		assert.equal(await code(g.api("POST /logins", { provider: "nope" })), "not_found");
		assert.equal(await code(g.api("POST /logins", { provider: "keyonly" })), "invalid_params");
		assert.equal(await code(g.api("POST /logins")), "invalid_params");
		assert.equal(await code(g.api("GET /logins/nothing")), "not_found");
		assert.equal(await code(g.api("POST /logins/nothing/answer", { value: "x" })), "not_found");
		assert.equal(await code(g.api("DELETE /logins/nothing")), "not_found");
		assert.equal(await code(g.api("DELETE /logins/providers/nope")), "not_found");
		assert.equal(await code(g.api("GET /logins", { node: "gamma" })), "not_found");
		assert.equal(await code(g.api("GET /logins", { node: "alpha" })), "ok", "this gateway's own name is this gateway");
		for (const id of ["dev", ...spare]) await g.api("POST /logins", { provider: id });
		await assert.rejects(g.api("POST /logins", { provider: "ask" }), (e: { code: string; status: number; message: string }) => e.code === "conflict" && e.status === 409 && /too many/.test(e.message));
	} finally {
		await g.close();
	}
});

test("a member's machine is signed in from the app once it allows it; a member never does it here", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha");
	const b = await gateway(dir, "beta");
	await b.core.members.join(a.core.members.invite().code);
	const asMember = await ApiClient.open(b.core.members.target(a.core.members.self().id)!, "alpha");
	const node = "beta";
	try {
		await assert.rejects(a.api("GET /logins", { node }), (e: { code: string; message: string }) => e.code === "not_allowed" && /^beta doesn't let other machines sign it in/.test(e.message));
		assert.equal(await code(a.api("POST /logins", { node, provider: "dev" })), "not_allowed");
		b.core.members.setManaged(true);

		const providers = (await a.api<Obj>("GET /logins", { node })).providers as Obj[];
		assert.ok(providers.some((p) => p.id === "dev"));
		assert.equal(providers.find((p) => p.id === "keyonly")!.keyEnv, "KEYONLY_API_KEY", "the member names its own provider's key");
		const s = await login(a.api("POST /logins", { node, provider: "ask" }));
		await a.api(`POST /logins/${s.id}/answer`, { node, value: "work" });
		await a.api(`POST /logins/${s.id}/answer`, { node, value: "" });
		assert.equal((await login(a.api(`GET /logins/${s.id}`, { node }))).state, "done");
		assert.deepEqual(b.fake.answers, ["work", ""], "beta's own sign-in got the answers");
		assert.deepEqual([...a.fake.signedIn], []);
		assert.equal(await code(a.api(`GET /logins/${s.id}`)), "not_found", "the sign-in lives on beta");
		assert.equal(await code(a.api(`POST /logins/${s.id}/answer`, { node, value: "x" })), "conflict");

		const open = await login(a.api("POST /logins", { node, provider: "dev" }));
		assert.equal(await code(a.api("POST /logins", { node, provider: "dev" })), "conflict");
		assert.equal((await login(a.api(`DELETE /logins/${open.id}`, { node }))).state, "cancelled");
		assert.deepEqual(await a.api("DELETE /logins/providers/ask", { node }), { loggedOut: true });
		assert.deepEqual([...b.fake.signedIn], []);

		// Alpha, as a member of beta, has none of these, and sees no sign-in marks on the shared profiles.
		const { items } = await asMember.call<{ items: Obj[] }>("profiles.list", {});
		assert.ok(items.some((x) => x.id === "alphaops"));
		assert.ok(items.every((x) => !("signIn" in x)));
		assert.ok(!("signIn" in (await asMember.call<{ profile: Obj }>("profiles.get", { id: "alphaops" })).profile));
		for (const op of ["logins.list", "logins.start", "logins.get", "logins.answer", "logins.cancel", "logins.logout"]) {
			await assert.rejects(asMember.call(op, { provider: "dev", id: "x", value: "" }), (e: { code: string }) => e.code === "unknown_op", op);
		}

		await b.server.close();
		assert.equal(await code(a.api("GET /logins", { node })), "member_offline");
	} finally {
		asMember.close();
		await a.server.close();
		await b.server.close().catch(() => {});
		await a.core.close();
		await b.core.close();
		await cleanup();
	}
});
