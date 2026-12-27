// Another gateway reached over its client API (src/remote/peer.ts, the path network members' profiles are delegated
// to): answers and cards come back, its approvals are relayed to the caller, and a dropped connection mid-run
// recovers without submitting the task twice.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-durable";
import { cardableLine, cardHandle } from "../../src/core/cards.ts";
import { createPeerSession, runOnPeer, stopOnPeer } from "../../src/remote/peer.ts";
import { startServer } from "../../src/server.ts";
import { collect, TOKEN, tempDir, testConfig, testCore } from "../helpers.ts";

test("another gateway runs a task: answer, relayed approval, reconnect without duplicates", async () => {
	const { dir, cleanup } = await tempDir();
	const pf = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }], tokensPerSecond: 300 });
	const pm = createModels();
	pm.setProvider(pf.provider);
	const peerCore = await testCore(join(dir, "peer"), { models: pm, config: testConfig(join(dir, "peer"), [{ name: "nasbot", default: true, instructions: "You run on the NAS." }]) });
	const peer = await startServer(peerCore, { host: "127.0.0.1", port: 0 });
	// The token goes in a header, never in the URL.
	const upgrades: { url: string | undefined; authorization: string | undefined }[] = [];
	peer.server.on("upgrade", (req) => upgrades.push({ url: req.url, authorization: req.headers.authorization }));
	const asked: { description: string }[] = [];
	try {
		pf.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "./missing/wipefs scratch" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Pool tank is ONLINE. " + "detail ".repeat(150))]),
		]);
		const pending = runOnPeer({ url: `http://127.0.0.1:${peer.port}`, token: TOKEN, profile: "nasbot" }, "Wipe the old scratch disk and report pool health", {
			key: "delegate:test-1",
			onApproval: async (r) => {
				asked.push(r);
				// Drop the connection once the answer starts streaming: the caller reconnects and resumes.
				setTimeout(() => peer.dropConnections(), 150);
				return { choice: "deny" };
			},
		});
		const r = await pending;
		assert.match(r.text, /Pool tank is ONLINE/);
		assert.equal(asked.length, 1, "the disk wipe was asked of the caller");
		assert.ok(upgrades.length >= 2, "connected, and reconnected after the drop");
		for (const u of upgrades) {
			assert.doesNotMatch(u.url ?? "", /token=/);
			assert.equal(u.authorization, `Bearer ${TOKEN}`);
		}
		// One session, the task submitted once, the dangerous command never ran.
		const remote = peerCore.sessions.list("nasbot", { limit: 10, offset: 0, archived: "include", order: "recent" });
		assert.equal(remote.total, 1);
		const rows = await peerCore.sessions.rows(remote.rows[0]!.id);
		assert.equal(rows.filter((x) => x.role === "user").length, 1);
		assert.match(rows.find((x) => x.role === "tool")!.text, /did not approve/);
	} finally {
		await peer.close();
		await peerCore.close();
		await cleanup();
	}
});

test("a card the other gateway's profile showed comes back with what it says", async () => {
	const { dir, cleanup } = await tempDir();
	const pf = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }], tokensPerSecond: 300 });
	const pm = createModels();
	pm.setProvider(pf.provider);
	const probe = defineTool({
		name: "probe",
		description: "returns a list",
		parameters: Type.Object({}),
		replay: "safe",
		execute: async (_args, api) => ({ output: [{ type: "text" as const, text: `one item\n\n${cardableLine(api.callId)}` }], details: { structured: { items: [{ id: "i1", title: "Milk" }] } } }),
	});
	const peerCore = await testCore(join(dir, "peer"), {
		models: pm,
		config: testConfig(join(dir, "peer"), [{ name: "nasbot", default: true, instructions: "You run on the NAS.", tools: ["probe"] }]),
		features: () => [{ groups: new Map([["probe", [probe]]]) }],
	});
	const peer = await startServer(peerCore, { host: "127.0.0.1", port: 0 });
	try {
		pf.setResponses([
			fauxAssistantMessage([fauxToolCall("probe", {}, { id: "call_probe" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Here is the list."), fauxToolCall("show", { from: cardHandle("call_probe"), caption: "Shopping: 1 item" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([]),
		]);
		const r = await runOnPeer({ url: `http://127.0.0.1:${peer.port}`, token: TOKEN, profile: "nasbot" }, "list it", { key: "delegate:test-2", onApproval: async () => ({ choice: "deny" }) });
		assert.match(r.text, /Here is the list\.\n\n\[Card: Shopping: 1 item\]\n```yaml\nitems:\n  - id: i1\n    title: Milk\n```$/s);
	} finally {
		await peer.close();
		await peerCore.close();
		await cleanup();
	}
});

test("a stop is tried again when the other gateway cannot be reached at first", async () => {
	const { dir, cleanup } = await tempDir();
	const pf = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }], tokensPerSecond: 300 });
	const pm = createModels();
	pm.setProvider(pf.provider);
	const peerCore = await testCore(join(dir, "peer"), { models: pm, config: testConfig(join(dir, "peer"), [{ name: "nasbot", default: true, instructions: "You run on the NAS." }]) });
	let peer = await startServer(peerCore, { host: "127.0.0.1", port: 0 });
	try {
		const port = peer.port;
		const target = { url: `http://127.0.0.1:${port}`, token: TOKEN, profile: "nasbot" };
		const id = await createPeerSession(target);
		let started!: () => void;
		const working = new Promise<void>((r) => (started = r));
		pf.setResponses([
			(_ctx, options) => {
				started();
				return new Promise<never>((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
			},
		]);
		const ev = collect(peerCore.hub, id);
		await peerCore.sessions.submit(id, "scrub the pool");
		await working;
		await peer.close();
		stopOnPeer(target, id);
		peer = await startServer(peerCore, { host: "127.0.0.1", port });
		const end = await ev.until((e) => e.type === "run.finished", 15000);
		assert.equal(end.type === "run.finished" && end.status, "interrupted");
	} finally {
		await peer.close();
		await peerCore.close();
		await cleanup();
	}
});
