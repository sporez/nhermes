// A reply the owner is reading is not pushed: a finished or failed turn in a chat a connected app has in front is
// held back, and sent again once the app looks elsewhere or its connection drops. Approvals are always sent.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { after, before, test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { Core } from "../../src/app.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { ApiSocketClient, http } from "../api/client.ts";
import { tempDir, testConfig, testCore } from "../helpers.ts";
import { FakeApns } from "./fake-apns.ts";

let apple: FakeApns;
let core: Core;
let server: GatewayServer;
let cleanup: () => Promise<void>;
const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
const models = createModels();
models.setProvider(faux.provider);

before(async () => {
	process.env.APNS_PRESENCE_KEY = Buffer.from(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string).toString("base64");
	apple = await FakeApns.start();
	const t = await tempDir();
	cleanup = t.cleanup;
	const config = testConfig(t.dir, undefined, { apns: { keyId: "KEY1234567", teamId: "TEAM123456", keyEnv: "APNS_PRESENCE_KEY" } });
	core = await testCore(t.dir, { models, config, apnsHosts: { production: apple.url, development: apple.url }, pushSettleMs: 10 });
	server = await startServer(core, { host: "127.0.0.1", port: 0, federationPort: null });
	core.devices.register({ token: "d4".repeat(32), platform: "ios", environment: "development", bundleId: "com.example.nhermes", name: "Phone" });
});

after(async () => {
	await server.close();
	await core.close();
	await apple.close();
	delete process.env.APNS_PRESENCE_KEY;
	await cleanup();
});

/** A chat of this client and a way to run one turn in it. */
async function chat(app: ApiSocketClient) {
	const { session } = await app.call<{ session: { id: string } }>("sessions.create", {});
	await app.call("sessions.subscribe", { id: session.id });
	let turns = 0;
	return {
		id: session.id,
		turn: async (reply: string, stop?: { stopReason: "error"; errorMessage: string }) => {
			faux.setResponses([fauxAssistantMessage([fauxText(reply)], stop)]);
			await app.call("sessions.submit", { id: session.id, text: "hello" });
			turns++;
			await app.waitEvent(() => app.eventsOf("turn.finished", session.id).length >= turns);
		},
	};
}

/** The replies pushed about a chat, after one more in a chat nobody looks at has arrived (so none is still on its way). */
async function pushed(app: ApiSocketClient, id: string): Promise<string[]> {
	const other = await chat(app);
	await other.turn("Elsewhere.");
	await apple.next((s) => s.body.nh.sessionId === other.id);
	return apple.sent.filter((s) => s.body.nh.sessionId === id).map((s) => s.body.aps.alert.body);
}

test("a turn in the chat on screen is not pushed; one in another chat, or once it left the screen, is", async () => {
	const mac = await ApiSocketClient.connect(server.port);
	const c = await chat(mac);
	await mac.call("presence.set", { chats: [c.id] });
	await c.turn("Read on the Mac.");
	assert.deepEqual(await pushed(mac, c.id), [], "the chat is on screen; the other chat's reply was pushed");

	await mac.call("presence.set", { chats: [] });
	await c.turn("Nobody there.");
	assert.deepEqual(await pushed(mac, c.id), ["Nobody there."]);
	await mac.close();
});

test("a failed turn in the chat on screen is not pushed either", async () => {
	const mac = await ApiSocketClient.connect(server.port);
	const c = await chat(mac);
	await mac.call("presence.set", { chats: [c.id] });
	await c.turn("", { stopReason: "error", errorMessage: "invalid request" });
	assert.equal(mac.eventsOf("turn.finished", c.id).at(-1)?.data.status, "error");
	assert.deepEqual(await pushed(mac, c.id), []);
	await mac.close();
});

test("each connection speaks for itself, and one that drops no longer holds anything back", async (t) => {
	const mac = await ApiSocketClient.connect(server.port);
	const phone = await ApiSocketClient.connect(server.port);
	const c = await chat(phone);
	await mac.call("presence.set", { chats: [c.id] });
	await phone.call("presence.set", { chats: [] });
	await c.turn("Still on the Mac.");
	assert.deepEqual(await pushed(phone, c.id), [], "the phone looking away says nothing about the Mac");

	// The app is gone without a word (a crash, a network that went away).
	const forget = core.presence.forget.bind(core.presence);
	const gone = new Promise<void>((r) => t.mock.method(core.presence, "forget", (connection: object) => (forget(connection), r())));
	mac.ws.terminate();
	await gone;
	await c.turn("The Mac is gone.");
	assert.deepEqual(await pushed(phone, c.id), ["The Mac is gone."]);
	await phone.close();
});

test("an approval is pushed even with its chat on screen", async (t) => {
	core.config.defaults.approvals = "smart";
	t.after(() => void (core.config.defaults.approvals = "yolo"));
	const mac = await ApiSocketClient.connect(server.port);
	const { session } = await mac.call<{ session: { id: string } }>("sessions.create", {});
	await mac.call("sessions.subscribe", { id: session.id });
	await mac.call("presence.set", { chats: [session.id] });
	faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "rm -rf ./tmpdir" })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Done.")])]);
	await mac.call("sessions.submit", { id: session.id, text: "clean tmpdir" });
	const ask = (await mac.waitEvent("approval.requested")).data.approval as { id: string };
	const push = await apple.next((s) => s.body.nh.approvalId === ask.id);
	assert.equal(push.body.nh.kind, "approval");
	await mac.call("approvals.answer", { id: ask.id, choice: "deny" });
	await mac.waitEvent("turn.finished");
	await mac.close();
});

test("presence needs the socket and a list", async () => {
	const mac = await ApiSocketClient.connect(server.port);
	await assert.rejects(mac.call("presence.set", {}), (e: { code: string }) => e.code === "invalid_params");
	await assert.rejects(http(server.port)("POST /presence", { chats: [] }), (e: { code: string }) => e.code === "not_found");
	await mac.close();
});
