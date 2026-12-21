// Signing in to an MCP server that uses OAuth, through the client API (docs/API.md "MCP server sign-ins"): the
// owner starts, joins, answers, cancels and signs out, hears `mcp.changed`, and the same calls reach a network
// member's server over the member link behind that machine's manage switch, with no token anywhere. The fake OAuth
// server plays the authorization server; the test plays the browser.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createCore, type Core } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { setLogLevel, setLogSink } from "../../src/log.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { TOKEN, tempDir } from "../helpers.ts";
import { FakeOAuthServer } from "../mcp/oauth-server.ts";
import { ApiCallError, ApiSocketClient, http } from "./client.ts";

type Obj = Record<string, any>;
type Gw = { core: Core; server: GatewayServer; api: ReturnType<typeof http> };

const lines: string[] = [];
beforeEach(() => {
	lines.length = 0;
	setLogLevel("debug");
	setLogSink((l) => void lines.push(l));
});
afterEach(() => {
	setLogLevel("error");
	setLogSink((l) => process.stderr.write(l + "\n"));
});

async function gateway(root: string, name: string, yaml: string): Promise<Gw> {
	process.env.NHERMES_TOKEN = TOKEN;
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "config.yaml");
	writeFileSync(path, `server:\n  host: 127.0.0.1\n  port: 0\nnode:\n  name: ${name}\ndefaults:\n  model: faux/faux-1\n${yaml}`);
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const core = await createCore(loadConfig(path), { models, mcpTuning: { probeGapMs: 0, backoffBaseMs: 20, backoffCapMs: 80 } });
	const server = await startServer(core, { host: "127.0.0.1", port: 0 });
	return { core, server, api: http(server.port) };
}

const pay = (fake: FakeOAuthServer) => `mcp:\n  servers:\n    pay:\n      url: ${fake.url}\n      auth:\n        type: oauth\nprofiles:\n  - name: payer\n    default: true\n    tools: [mcp:pay]\n`;

/** Resolves once `ready` holds, checked now and at every `mcp.changed` this gateway publishes. */
function until(core: Core, ready: () => boolean): Promise<void> {
	return new Promise((resolve) => {
		const off = core.hub.onGlobal((e) => e.type === "mcp.changed" && ready() && (off(), resolve()));
		if (ready()) (off(), resolve());
	});
}
const state = (g: Gw, name = "pay") => g.core.mcp.statusOf(g.core.config.mcp.servers.find((s) => s.name === name)!).state;
const link = async (g: Gw, id: string) => {
	await until(g.core, () => g.core.mcpSignIns.get("pay", id).events.some((e) => e.type === "auth_url"));
	return g.core.mcpSignIns.get("pay", id).events.find((e) => e.type === "auth_url") as { url: string };
};
const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ApiCallError);
/** Nothing an authorization server hands out may appear in an answer or a log line. */
function noSecrets(fake: FakeOAuthServer, texts: string[], extra: string[] = []) {
	const secrets = [fake.accessToken, fake.currentRefreshToken, ...extra].filter((s): s is string => Boolean(s));
	assert.ok(secrets.length >= 2);
	for (const t of texts) for (const s of secrets) assert.ok(!t.includes(s), "a token or code is in an answer or a log");
}

test("the app signs in to an OAuth MCP server with a pasted address, joins an open sign-in, cancels, and signs out", async () => {
	const { dir, cleanup } = await tempDir();
	const fake = await FakeOAuthServer.start([{ name: "echo" }]);
	const g = await gateway(dir, "alpha", pay(fake));
	const app = await ApiSocketClient.connect(g.server.port);
	try {
		assert.ok((await g.api<Obj>("GET /")).features.includes("mcp.oauth"));
		await until(g.core, () => state(g) === "needs_sign_in");
		const before = (await g.api<Obj>("GET /mcp/servers/pay")).server;
		assert.deepEqual([before.auth.type, before.auth.signedIn, before.status.state], ["oauth", false, "needs_sign_in"]);

		const login = (await g.api<Obj>("POST /mcp/servers/pay/sign-in")).login;
		assert.deepEqual([login.server, login.state, login.provider], ["pay", "waiting", undefined]);
		const again = await failure(g.api("POST /mcp/servers/pay/sign-in"));
		assert.deepEqual([again?.code, again?.status, again?.details], ["conflict", 409, { open: login.id }], "a second start is told which sign-in is open");
		assert.equal(((await g.api<Obj>("GET /mcp/servers/pay")).server.auth as Obj).open, login.id);
		assert.deepEqual((await app.waitEvent("mcp.changed")).data, { name: "pay" });

		const url = (await link(g, login.id)).url;
		const redirect = await fake.authorize(url);
		await until(g.core, () => g.core.mcpSignIns.get("pay", login.id).state === "prompt");
		assert.equal((await g.api<Obj>(`GET /mcp/servers/pay/sign-in/${login.id}`)).login.prompt.type, "manual_code");
		assert.equal((await failure(g.api(`POST /mcp/servers/pay/sign-in/${login.id}/answer`, { value: "not an address" })))?.code, "invalid_params");
		assert.equal((await app.call<Obj>("mcp.signInGet", { name: "pay", id: login.id })).login.state, "prompt", "a wrong paste keeps the prompt");
		const answered = await g.api<Obj>(`POST /mcp/servers/pay/sign-in/${login.id}/answer`, { value: redirect.replace(/^http:\/\//, "") });
		assert.equal(answered.login.server, "pay");
		await until(g.core, () => state(g) === "online");
		const done = await g.api<Obj>(`GET /mcp/servers/pay/sign-in/${login.id}`);
		assert.equal(done.login.state, "done");
		const after = await g.api<Obj>("GET /mcp/servers/pay");
		assert.deepEqual([after.server.auth.signedIn, after.server.auth.open, after.server.toolCount], [true, undefined, 1]);
		assert.ok(after.server.auth.expiresAt > 1e12, "times leave as milliseconds");
		noSecrets(fake, [JSON.stringify(done), JSON.stringify(after), JSON.stringify(answered), lines.join("\n")], [new URL(redirect).searchParams.get("code") ?? ""]);
		assert.deepEqual((await g.api<Obj>(`DELETE /mcp/servers/pay/sign-in/${login.id}`)).login, done.login, "a finished sign-in is answered unchanged");

		// With renewal refused, a new sign-in shows its link; cancelling an ended-or-open one answers with its state.
		fake.refuseRefresh = true;
		const second = (await g.api<Obj>("POST /mcp/servers/pay/sign-in")).login;
		assert.equal((await app.call<Obj>("mcp.signInCancel", { name: "pay", id: second.id })).login.state, "cancelled");
		assert.equal((await failure(g.api("GET /mcp/servers/pay/sign-in/nope")))?.code, "not_found");
		assert.equal((await failure(g.api("POST /mcp/servers/missing/sign-in")))?.code, "not_found");

		assert.deepEqual(await app.call("mcp.signOut", { name: "pay" }), { signedOut: true });
		await until(g.core, () => state(g) === "needs_sign_in");
		assert.equal(((await g.api<Obj>("GET /mcp/servers/pay")).server.auth as Obj).signedIn, false);
		assert.ok(fake.revoked.length > 0, "the server was told to forget the tokens");
		assert.ok(!readFileSync(join(dir, "alpha", "data", "mcp-auth.json"), "utf8").includes(fake.accessToken ?? "-"), "the token file lost them");
	} finally {
		await app.close();
		await g.server.close();
		await g.core.close();
		await fake.stop();
		await cleanup();
	}
});

async function network(dir: string, fake: FakeOAuthServer, managed: boolean) {
	const a = await gateway(dir, "alpha", "profiles:\n  - name: main\n    default: true\n");
	const b = await gateway(dir, "beta", pay(fake));
	await b.core.members.join(a.core.members.invite().code);
	await Promise.all([a.core.roster.sync(), b.core.roster.sync()]);
	if (managed) b.core.members.setManaged(true);
	const close = async () => {
		for (const g of [a, b]) (await g.server.close(), await g.core.close());
		await fake.stop();
	};
	return { a, b, close };
}

test("a member's server is signed in over the member link with the switch on, and no token crosses it or is logged", async () => {
	const { dir, cleanup } = await tempDir();
	const fake = await FakeOAuthServer.start([{ name: "echo" }]);
	const { a, b, close } = await network(dir, fake, true);
	try {
		const profileId = "payer-beta";
		await until(b.core, () => state(b) === "needs_sign_in");
		const seen = (await a.api<Obj>("GET /mcp/servers", { profileId })).items as Obj[];
		assert.equal(seen[0]?.auth.signedIn, false);
		const login = (await a.api<Obj>("POST /mcp/servers/pay/sign-in", { profileId })).login;
		assert.equal(login.server, "pay");
		assert.equal(b.core.mcpSignIns.openFor("pay"), login.id, "the session runs on beta");
		assert.equal(a.core.mcpSignIns.openFor("pay"), undefined);
		assert.equal((await failure(a.api("POST /mcp/servers/pay/sign-in", { profileId })))?.details?.open, login.id);
		const redirect = await fake.authorize((await link(b, login.id)).url);
		await until(b.core, () => b.core.mcpSignIns.get("pay", login.id).state === "prompt");
		const answered = await a.api<Obj>(`POST /mcp/servers/pay/sign-in/${login.id}/answer`, { profileId, value: redirect });
		await until(b.core, () => state(b) === "online");
		const done = await a.api<Obj>(`GET /mcp/servers/pay/sign-in/${login.id}`, { profileId });
		assert.equal(done.login.state, "done");
		const server = ((await a.api<Obj>("GET /mcp/servers/pay", { profileId })).server as Obj);
		assert.equal(server.auth.signedIn, true);
		assert.ok(lines.some((l) => l.includes("member:alpha")), "beta logs the member's name");
		noSecrets(fake, [JSON.stringify([login, answered, done, server]), lines.join("\n")], [new URL(redirect).searchParams.get("code") ?? ""]);

		assert.deepEqual(await a.api("DELETE /mcp/servers/pay/sign-in", { profileId }), { signedOut: true });
		await until(b.core, () => state(b) === "needs_sign_in");
	} finally {
		await close();
		await cleanup();
	}
});

test("a member's server cannot be signed in to or out of while its manage switch is off", async () => {
	const { dir, cleanup } = await tempDir();
	const fake = await FakeOAuthServer.start([{ name: "echo" }]);
	const { a, b, close } = await network(dir, fake, false);
	try {
		const profileId = "payer-beta";
		for (const [route, params] of [["POST /mcp/servers/pay/sign-in", {}], ["GET /mcp/servers/pay/sign-in/x", {}], ["POST /mcp/servers/pay/sign-in/x/answer", { value: "v" }], ["DELETE /mcp/servers/pay/sign-in/x", {}], ["DELETE /mcp/servers/pay/sign-in", {}]] as const) {
			const e = await failure(a.api(route, { ...params, profileId }));
			assert.equal(e?.code, "not_allowed", route);
			assert.match(e?.message ?? "", /Let my other machines manage this one/);
		}
		assert.equal(b.core.mcpSignIns.openFor("pay"), undefined, "nothing started on beta");
		assert.ok(readdirSync(join(dir, "beta")).every((f) => f !== "mcp-auth.json"));
	} finally {
		await close();
		await cleanup();
	}
});
