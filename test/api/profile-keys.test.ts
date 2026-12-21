// Keys and the profiles that may use them (src/core/profile-keys.ts): given from Keys (keys.setProfiles) or a profile's settings
// (profiles.update secrets), listed on each key and offered in a profile's editor, never for nHermes's own keys; and a profile
// that names a key from Keys it lacks asks the owner, in every mode, whose answer gives it the key for good.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { type Core, createCore } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { collect, fauxModels, TOKEN, tempDir } from "../helpers.ts";
import { ApiCallError, ApiSocketClient, http } from "./client.ts";

type Obj = Record<string, any>;

const VALUE = "unifi-key-value-0123456789abcdef";

async function gateway(dir: string) {
	process.env.NHERMES_TOKEN = TOKEN;
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "config.yaml");
	writeFileSync(
		path,
		`server:\n  host: 127.0.0.1\n  port: 0\nnode:\n  name: alpha\npi:\n  modelsPath: ${join(dir, "models.json")}\n  authPath: ${join(dir, "auth.json")}\ndefaults:\n  model: faux/faux-1\n  approvals: yolo\nprofiles:\n` +
			"  - name: main\n    default: true\n    displayName: Main\n" +
			"  - name: ops\n    displayName: Ops\n    tools: [web]\n" +
			// A list from before: an own key already named keeps working; only adding one is refused.
			"  - name: old\n    tools: [web]\n    secrets: [NEURALWATT_API_KEY]\n",
	);
	// A model provider's key named in models.json, which the gateway reads for itself.
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { local: { baseUrl: "http://10.0.0.5/v1", apiKey: "$LOCAL_MODELS_KEY_T", models: [] } } }));
	const { models, faux } = fauxModels();
	const core = await createCore(loadConfig(path), { models });
	const server = await startServer(core, { host: "127.0.0.1", port: 0 });
	return { core, server, faux, api: http(server.port), path };
}

const fails = async (p: Promise<unknown>, code: string, message?: RegExp) => {
	await assert.rejects(p, (e: unknown) => e instanceof ApiCallError && e.code === code && (message === undefined || message.test(e.message)));
};

const keyOf = async (g: { api: ReturnType<typeof http> }, name: string) => (await g.api<{ items: Obj[] }>("GET /keys")).items.find((k) => k.name === name);

test("keys are given to profiles from Keys and from a profile's settings, never nHermes's own", async () => {
	const { dir, cleanup } = await tempDir();
	const g = await gateway(dir);
	try {
		assert.ok((await g.api<Obj>("GET /")).features.includes("keys.profiles"));
		await g.api("PUT /keys/UNIFI_API_KEY", { value: VALUE });
		let key = await keyOf(g, "UNIFI_API_KEY");
		assert.deepEqual([key!.profileIds, key!.forProfiles], [[], true]);
		assert.equal((await keyOf(g, "NHERMES_TOKEN"))!.forProfiles, false);

		// From Keys: exactly these profiles, then none.
		key = (await g.api<{ key: Obj }>("PUT /keys/UNIFI_API_KEY/profiles", { profileIds: ["ops", "main"] })).key;
		assert.deepEqual(key.profileIds, ["main", "ops"]);
		assert.deepEqual(g.core.config.profiles.find((b) => b.name === "ops")!.secrets, ["UNIFI_API_KEY"]);
		assert.match(readFileSync(g.path, "utf8"), /secrets:\n\s+- UNIFI_API_KEY/);
		key = (await g.api<{ key: Obj }>("PUT /keys/UNIFI_API_KEY/profiles", { profileIds: ["ops"] })).key;
		assert.deepEqual(key.profileIds, ["ops"]);
		assert.equal(g.core.config.profiles.find((b) => b.name === "main")!.secrets, undefined, "an emptied list leaves the config");

		// nHermes's own keys: the gateway token, a model provider's (a catalog's and one in models.json), set or not.
		for (const own of ["NHERMES_TOKEN", "NEURALWATT_API_KEY", "LOCAL_MODELS_KEY_T"]) {
			await fails(g.api(`PUT /keys/${own}/profiles`, { profileIds: ["ops"] }), "invalid_params", /nHermes's own keys/);
			await fails(g.api("PATCH /profiles/ops", { secrets: ["UNIFI_API_KEY", own] }), "invalid_params", /can't be given/);
		}
		await fails(g.api("POST /profiles", { name: "fresh", secrets: ["NHERMES_TOKEN"] }), "invalid_params", /can't be given/);
		await fails(g.api("PUT /keys/UNIFI_API_KEY/profiles", { profileIds: ["nobody"] }), "profile_not_found");
		await fails(g.api("PUT /keys/UNIFI_API_KEY/profiles", {}), "invalid_params", /profileIds is required/);
		await fails(g.api("PUT /keys/bad-name/profiles", { profileIds: [] }), "invalid_params");
		// A list that already names an own key keeps it through other edits; taking keys away is always allowed.
		await g.api("PATCH /profiles/old", { secrets: ["NEURALWATT_API_KEY", "UNIFI_API_KEY"] });
		await g.api("PUT /keys/NEURALWATT_API_KEY/profiles", { profileIds: [] });
		assert.deepEqual(g.core.config.profiles.find((b) => b.name === "old")!.secrets, ["UNIFI_API_KEY"]);

		// From a profile's settings: the keys it can be given, and its list.
		const settings = await g.api<Obj>("GET /profiles/ops/settings");
		const offered = settings.choices.keys.map((k: Obj) => k.name);
		assert.ok(offered.includes("UNIFI_API_KEY"));
		assert.ok(!offered.includes("NHERMES_TOKEN") && !offered.includes("NEURALWATT_API_KEY"));
		assert.ok(settings.editableKeys.includes("secrets"));
		await g.api("PATCH /profiles/main", { secrets: ["UNIFI_API_KEY"] });
		assert.deepEqual((await keyOf(g, "UNIFI_API_KEY"))!.profileIds, ["main", "ops", "old"]);
		assert.ok(!JSON.stringify(await g.api("GET /keys")).includes(VALUE), "never a value");
	} finally {
		await g.server.close();
		await g.core.close();
		await cleanup();
	}
});

test("a profile that names a key from Keys it lacks asks the owner, even in YOLO; Allow gives it the key for good", async () => {
	const { dir, cleanup } = await tempDir();
	const g = await gateway(dir);
	let seen: string | undefined;
	const site = createServer((req, res) => {
		seen = req.headers["x-api-key"] as string | undefined;
		res.writeHead(200, { "content-type": "application/json" });
		res.end('{"sites":1}');
	});
	await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
	const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/sites`;
	const request = (key: string) => fauxToolCall("http_request", { method: "GET", url, headers: { "X-API-KEY": `{{secret:${key}}}` } });
	const c = await ApiSocketClient.connect(g.server.port);
	try {
		await g.api("PUT /keys/UNIFI_API_KEY", { value: VALUE });
		const { session } = await c.call<{ session: { id: string } }>("sessions.create", { profileId: "ops" });
		await c.call("sessions.subscribe", { id: session.id });
		const finished = (n: number) => c.waitEvent((e) => e.event === "turn.finished" && c.events.filter((x) => x.event === "turn.finished").length === n, 15000);

		// Denied: nothing is given and nothing is sent.
		g.faux.setResponses([fauxAssistantMessage([request("UNIFI_API_KEY")], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("ok")])]);
		await c.call("sessions.submit", { id: session.id, text: "list sites" });
		let card = (await c.waitEvent("approval.requested")).data.approval as Obj;
		assert.deepEqual([card.kind, card.choices, card.keys, card.chatLabel], ["approval", ["once", "deny"], [], null]);
		assert.equal(card.allowLabel, "Let Ops use UNIFI_API_KEY");
		assert.match(card.description, /give Ops the key UNIFI_API_KEY for its web requests \(it keeps it; you can take it away in Keys or in its settings\)/);
		await c.call("approvals.answer", { id: card.id, choice: "deny" });
		await finished(1);
		assert.equal(seen, undefined);
		assert.equal(g.core.config.profiles.find((b) => b.name === "ops")!.secrets, undefined);

		// Allowed: the profile keeps the key, this request goes out with it, and the next one asks nothing.
		g.faux.setResponses([
			fauxAssistantMessage([request("UNIFI_API_KEY")], { stopReason: "toolUse" }),
			fauxAssistantMessage([request("UNIFI_API_KEY")], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("two sites")]),
		]);
		await c.call("sessions.submit", { id: session.id, text: "again" });
		card = (await c.waitEvent((e) => e.event === "approval.requested" && (e.data.approval as Obj).id !== card.id)).data.approval as Obj;
		await c.call("approvals.answer", { id: card.id, choice: "once" });
		await finished(2);
		assert.equal(seen, VALUE);
		assert.deepEqual(g.core.config.profiles.find((b) => b.name === "ops")!.secrets, ["UNIFI_API_KEY"]);
		assert.equal(c.events.filter((e) => e.event === "approval.requested").length, 2, "one card for the key, none after");

		// Never offered: nHermes's own keys and names not in Keys. The tool says why instead.
		process.env.NOT_IN_KEYS_T = "only-in-the-environment-123456";
		g.faux.setResponses([
			fauxAssistantMessage([request("NHERMES_TOKEN")], { stopReason: "toolUse" }),
			fauxAssistantMessage([request("NOT_IN_KEYS_T")], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("no")]),
		]);
		await c.call("sessions.submit", { id: session.id, text: "try others" });
		await finished(3);
		assert.equal(c.events.filter((e) => e.event === "approval.requested").length, 2);
		const { items } = await c.call<{ items: Obj[] }>("sessions.turns", { id: session.id });
		const tools = items.at(-1)!.items.filter((i: Obj) => i.type === "tool");
		assert.equal(tools.length, 2);
		for (const t of tools) assert.match(JSON.stringify(t), /not available to this profile: the owner can give it to this profile in Keys or in the profile's settings/);
		assert.ok(!JSON.stringify(items).includes(VALUE));
	} finally {
		delete process.env.NOT_IN_KEYS_T;
		c.close();
		site.close();
		await g.server.close();
		await g.core.close();
		await cleanup();
	}
});

test("work another machine started gives a profile no key unless this machine lets other machines manage it", async () => {
	const { dir, cleanup } = await tempDir();
	const g = await gateway(dir);
	const cards: Obj[] = [];
	const off = g.core.hub.subscribeAll((_sid, e) => {
		if (e.type === "approval.requested" && e.request.kind === "approval") {
			cards.push(e.request);
			g.core.approvals.answer(e.request.requestId, "once");
		}
	});
	const run = async () => {
		const s = await g.core.sessions.create("ops", { source: "member:abc:owner" });
		const c = collect(g.core.hub, s.id);
		g.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("http_request", { method: "GET", url: "http://127.0.0.1:9/x", timeout_s: 2, headers: { "X-API-KEY": "{{secret:UNIFI_API_KEY}}" } })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("done")]),
		]);
		await g.core.sessions.submit(s.id, "go");
		await c.until((e) => e.type === "run.finished");
		return (c.events.filter((e) => e.type === "tool.finished") as { resultText: string }[])[0]!.resultText;
	};
	try {
		await g.api("PUT /keys/UNIFI_API_KEY", { value: VALUE });
		assert.match(await run(), /work another machine started cannot give it keys/);
		assert.equal(cards.length, 0);
		assert.equal(g.core.config.profiles.find((b) => b.name === "ops")!.secrets, undefined);
		g.core.members.setManaged(true);
		await run();
		assert.deepEqual(cards.map((c) => c.allowLabel), ["Let Ops use UNIFI_API_KEY"]);
		assert.deepEqual(g.core.config.profiles.find((b) => b.name === "ops")!.secrets, ["UNIFI_API_KEY"]);
	} finally {
		off();
		await g.server.close();
		await g.core.close();
		await cleanup();
	}
});
