// Push straight to Apple: the app registers its device, approvals and finished turns go to Apple's servers (a
// local HTTP/2 stand-in here) with a provider token signed by the owner's key, a settled approval replaces its
// banner quietly, a token Apple calls gone is removed, and nothing a known secret is in what leaves.
import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject, verify } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { Core } from "../../src/app.ts";
import { registerSecret } from "../../src/log.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { ApiSocketClient, http } from "../api/client.ts";
import { collect, tempDir, testConfig, testCore } from "../helpers.ts";
import { FakeApns } from "./fake-apns.ts";

const TOKEN_A = "a1".repeat(32);
const TOKEN_GONE = "b2".repeat(32);
let apple: FakeApns;
let publicKey: KeyObject;
let core: Core;
let server: GatewayServer;
let cleanup: () => Promise<void>;
const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
const models = createModels();
models.setProvider(faux.provider);

before(async () => {
	const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	publicKey = keys.publicKey;
	// As secrets.env holds it: the .p8 file base64-encoded.
	process.env.APNS_TEST_KEY = Buffer.from(keys.privateKey.export({ type: "pkcs8", format: "pem" }) as string).toString("base64");
	apple = await FakeApns.start();
	const t = await tempDir();
	cleanup = t.cleanup;
	const config = testConfig(t.dir, undefined, { apns: { keyId: "KEY1234567", teamId: "TEAM123456", keyEnv: "APNS_TEST_KEY" } });
	core = await testCore(t.dir, { models, config, apnsHosts: { production: apple.url, development: apple.url }, pushSettleMs: 10 });
	server = await startServer(core, { host: "127.0.0.1", port: 0, federationPort: null });
});

after(async () => {
	await server.close();
	await core.close();
	await apple.close();
	delete process.env.APNS_TEST_KEY;
	await cleanup();
});

const api = () => http(server.port);

test("the app registers its device; the hello says push is on; the token is never listed back", async () => {
	const h = await api()<{ features: string[] }>("GET /");
	assert.ok(h.features.includes("push.apns"));
	const r = await api()<{ device: { id: string; tokenEnd: string; platform: string; environment: string; bundleId: string }; pushEnabled: boolean }>("POST /devices", {
		token: TOKEN_A,
		platform: "ios",
		environment: "development",
		bundleId: "com.example.nhermes",
		name: "Phone",
	});
	assert.equal(r.pushEnabled, true);
	assert.equal(r.device.tokenEnd, TOKEN_A.slice(-6));
	// Registering again (every connection does) keeps the same device.
	const again = await api()<{ device: { id: string } }>("POST /devices", { token: TOKEN_A.toUpperCase(), platform: "ios", environment: "development", bundleId: "com.example.nhermes" });
	assert.equal(again.device.id, r.device.id);
	const list = await api()<{ items: { id: string; name: string }[] }>("GET /devices");
	assert.deepEqual(list.items.map((d) => [d.id, d.name]), [[r.device.id, "Phone"]]);
	assert.ok(!JSON.stringify(list).includes(TOKEN_A), "the whole token never comes back");
	await assert.rejects(api()("POST /devices", { token: "not-hex", platform: "ios", environment: "development", bundleId: "com.example.nhermes" }), (e: { code: string }) => e.code === "invalid_params");
	const t = await api()<{ ok: boolean }>(`POST /devices/${r.device.id}/test`);
	assert.equal(t.ok, true);
	const test = await apple.next((s) => s.body.nh.kind === "test");
	assert.equal(test.headers["apns-topic"], "com.example.nhermes");
});

test("an approval goes to Apple with a signed provider token, and is replaced quietly once answered", async (t) => {
	core.config.defaults.approvals = "smart";
	t.after(() => void (core.config.defaults.approvals = "yolo"));
	const app = await ApiSocketClient.connect(server.port);
	const { session } = await app.call<{ session: { id: string } }>("sessions.create", {});
	await app.call("sessions.subscribe", { id: session.id });
	const events = collect(core.hub, session.id);
	faux.setResponses([fauxAssistantMessage([fauxText("Checking the folder."), fauxToolCall("bash", { command: "mkdir tidy" })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Cleaned.\n\nNothing else changed.")])]);
	await app.call("sessions.submit", { id: session.id, text: "clean tmpdir" });
	const ask = await app.waitEvent("approval.requested");
	const approvalId = (ask.data.approval as { id: string }).id;
	const push = await apple.next((s) => s.body.nh.approvalId === approvalId && s.body.nh.kind === "approval");
	assert.equal(push.headers[":path"], `/3/device/${TOKEN_A}`);
	assert.equal(push.headers["apns-push-type"], "alert");
	assert.equal(push.headers["apns-priority"], "10");
	assert.equal(push.headers["apns-collapse-id"], `approval-${approvalId}`);
	assert.equal(push.body.aps.category, "NH_APPROVAL");
	assert.deepEqual(push.body.aps.alert, { title: "Main · Approval · clean tmpdir", body: "run mkdir (it may change something)" });
	assert.equal(push.body.aps["interruption-level"], "time-sensitive");
	assert.equal(push.body.nh.sessionId, session.id);
	assert.equal(push.body.nh.gateway, core.members.self().id);
	// The provider token: ES256 over header.claims, signed with the owner's key.
	const [h, c, sig] = String(push.headers.authorization).replace(/^bearer /, "").split(".") as [string, string, string];
	assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), { alg: "ES256", kid: "KEY1234567" });
	assert.equal(JSON.parse(Buffer.from(c, "base64url").toString()).iss, "TEAM123456");
	assert.ok(verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")));

	await app.call("approvals.answer", { id: approvalId, choice: "once" });
	const settled = await apple.next((s) => s.body.nh.approvalId === approvalId && s.body.nh.kind === "settled");
	assert.equal(settled.headers["apns-collapse-id"], `approval-${approvalId}`, "it replaces the approval's banner");
	assert.equal(settled.headers["apns-priority"], "5");
	assert.equal(settled.body.aps["interruption-level"], "passive");
	assert.equal(settled.body.aps.sound, undefined);
	assert.deepEqual(settled.body.aps.alert, { title: "Main · clean tmpdir", body: "Approval answered." });
	const done = await apple.next((s) => s.body.nh.kind === "turn" && s.body.nh.sessionId === session.id);
	assert.deepEqual(done.body.aps.alert, { title: "Main · clean tmpdir", body: "Cleaned.\n\nNothing else changed." });
	const all = await events.until((e) => e.type === "run.finished");
	assert.ok(all.type === "run.finished" && all.text === "Checking the folder.\n\nCleaned.\n\nNothing else changed.", "the full run still includes progress");
	events.off();
	await app.close();
});

test("a reboot names why it asks and keeps the shell command in the chat; a word in an argument does not ask", async () => {
	const app = await ApiSocketClient.connect(server.port);
	try {
		const { session } = await app.call<{ session: { id: string } }>("sessions.create", { title: "System   logs" });
		await app.call("sessions.subscribe", { id: session.id });
		// Reading about a reboot runs; rebooting asks in every mode, YOLO included.
		const command = "./missing/reboot";
		faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "printf 'last reboot for example'" }), fauxToolCall("bash", { command })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Skipped.")])]);
		await app.call("sessions.submit", { id: session.id, text: "Find the latest entries" });
		const ask = (await app.waitEvent("approval.requested")).data.approval as { id: string; command: string; choices: string[] };
		assert.equal(ask.command, command);
		assert.deepEqual(ask.choices, ["once", "deny"]);
		const alert = await apple.next((s) => s.body.nh.approvalId === ask.id);
		assert.deepEqual(alert.body.aps.alert, { title: "Main · Approval · System logs", body: "shut down or reboot the machine" });
		await app.call("approvals.answer", { id: ask.id, choice: "deny" });
		await app.waitEvent("turn.finished");
	} finally {
		await app.close();
	}
});

test("an empty description keeps the command private and the quiet replacement uses the latest title", async () => {
	const { id } = await core.sessions.create("main");
	const controller = new AbortController();
	try {
		const pending = core.approvals.ask({ sessionId: id, profile: "main", toolName: "bash", command: "echo private-input", description: "", keys: ["echo"], choices: ["once", "chat", "deny"] }, controller.signal);
		const first = await apple.next((s) => s.body.nh.sessionId === id && s.body.nh.kind === "approval");
		assert.deepEqual(first.body.aps.alert, { title: "Main · Approval", body: "A command is waiting for your decision." });
		core.sessions.update(id, { title: "Folder permissions" });
		controller.abort();
		assert.equal(await pending, "deny");
		const settled = await apple.next((s) => s.body.nh.sessionId === id && s.body.nh.kind === "settled");
		assert.deepEqual(settled.body.aps.alert, { title: "Main · Folder permissions", body: "Approval no longer pending." });
	} finally {
		controller.abort();
	}
});

test("a card that gives more than one call has no button on its notification: it is answered in the chat", async () => {
	const { id } = await core.sessions.create("main");
	const controller = new AbortController();
	const pending = core.approvals.ask({ sessionId: id, profile: "main", toolName: "http_request", command: "http_request GET https://api.example.com with WEATHER_API_KEY", description: "let Main use the key", keys: [], choices: ["once", "deny"], allowLabel: "Let Main use WEATHER_API_KEY with api.example.com" }, controller.signal);
	const push = await apple.next((s) => s.body.nh.sessionId === id && s.body.nh.kind === "approval");
	assert.equal(push.body.aps.category, "NH_QUESTION");
	assert.equal(push.body.aps["interruption-level"], "time-sensitive");
	controller.abort();
	assert.equal(await pending, "deny");
});

test("a failure leads with its reason and redacts the topic before shortening it", async () => {
	const secret = "example-long-private-value-123456";
	registerSecret(secret);
	const session = await core.sessions.create("main", { title: `Network check ${secret}` });
	faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: `Connection failed for ${secret}.` })]);
	await core.sessions.submit(session.id, "Check the status");
	const error = await apple.next((s) => s.body.nh.sessionId === session.id && s.body.nh.kind === "error");
	assert.deepEqual(error.body.aps.alert, { title: "Main · Failed · Network check [redacted]", body: "Connection failed for [redacted]." });
});

test("Markdown reaches the banner as words, taken out before the text is cut and after secrets are", async () => {
	const secret = "apns_test_*secret*_value_7c1d";
	registerSecret(secret);
	const session = await core.sessions.create("main", { title: "Oak" });
	faux.setResponses([fauxAssistantMessage([fauxText(`**Done.** Used \`${secret}\`.\n\n* **Oak** ${"word ".repeat(52)}**and a long bold ending that the cut splits**`)])]);
	await core.sessions.submit(session.id, "Check the oak");
	const done = await apple.next((s) => s.body.nh.sessionId === session.id && s.body.nh.kind === "turn");
	const { body } = done.body.aps.alert as { body: string };
	assert.ok(body.startsWith("Done. Used [redacted].\n\n• Oak word"), body);
	assert.ok(!body.includes("*"), body);
	assert.ok(!JSON.stringify(done.body).includes("secret"));
});

test("a token Apple calls gone is removed; scheduled results and the notify tool go out; no secret leaves", async () => {
	const gone = await api()<{ device: { id: string } }>("POST /devices", { token: TOKEN_GONE, platform: "macos", environment: "production", bundleId: "com.example.nhermes" });
	apple.gone.add(TOKEN_GONE);
	const secret = "apns-test-secret-value-9f2e";
	registerSecret(secret);
	await core.localNotifier.send({ title: "Backup", message: `finished with ${secret}` });
	await apple.next((s) => String(s.headers[":path"]).endsWith(TOKEN_GONE));
	const notice = await apple.next((s) => String(s.headers[":path"]).endsWith(TOKEN_A) && s.body.aps.alert.title === "Backup");
	assert.equal(notice.body.aps.category, "NH_TURN");
	assert.ok(!JSON.stringify(apple.sent).includes(secret), "known secrets are removed before Apple sees anything");
	assert.equal(core.devices.get(gone.device.id), undefined);
	const { items } = await api()<{ items: { id: string }[] }>("GET /devices");
	assert.equal(items.length, 1, "only the device that works is left");
	await api()(`DELETE /devices/${items[0]!.id}`);
	assert.equal((await api()<{ items: unknown[] }>("GET /devices")).items.length, 0);
});

test("a provider that needs signing in again is pushed with the provider and the machine to open", async () => {
	await api()("POST /devices", { token: TOKEN_A, platform: "ios", environment: "development", bundleId: "com.example.nhermes" });
	core.logins.recordFailure("faux", "OAuth refresh failed for faux");
	const push = await apple.next((s) => s.body.nh.kind === "signin");
	const node = core.members.self().name;
	assert.deepEqual(push.body.nh, { kind: "signin", gateway: core.members.self().id, provider: "faux", node });
	assert.equal(push.body.aps.category, "NH_SIGNIN");
	assert.equal(push.body.aps.alert.title, "faux needs signing in");
	assert.equal(push.body.aps.alert.body, `faux on ${node} needs signing in again. Sign in from the app, or the panel's Logins tab.`);
	assert.equal(push.headers["apns-collapse-id"], `signin-${node}-faux`);

	// An MCP server that needs signing in again is pushed the same way, with the server instead of a provider.
	await core.localNotifier.send({ title: "pay needs signing in again", message: "pay needs signing in again.", signIn: { mcpServer: "pay", node } });
	const mcp = await apple.next((s) => s.body.nh.kind === "signin" && s.body.nh.mcpServer === "pay");
	assert.deepEqual(mcp.body.nh, { kind: "signin", gateway: core.members.self().id, mcpServer: "pay", node });
	assert.equal(mcp.headers["apns-collapse-id"], `signin-${node}-mcp-pay`);
});

test("Vory's old notification registrations are removed when the gateway starts", async () => {
	const t = await tempDir();
	const config = testConfig(t.dir);
	mkdirSync(join(config.dataDir, "vory", "push", "devices"), { recursive: true });
	writeFileSync(join(config.dataDir, "vory", "push", "devices", "phone.json"), "{}");
	const c = await testCore(t.dir, { models, config });
	try {
		assert.equal(existsSync(join(config.dataDir, "vory")), false);
	} finally {
		await c.close();
		await t.cleanup();
	}
});
