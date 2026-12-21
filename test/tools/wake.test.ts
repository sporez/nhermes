// wake_me: a profile woken later in the same chat by a durable background task, the limits that keep it from
// polling forever, Stop and the client API cancelling it, and wake-up messages never counted as the owner's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { NOT_THE_OWNER } from "../../src/agent/extensions.ts";
import type { Core } from "../../src/app.ts";
import { parseDuration } from "../../src/core/schedule.ts";
import { REQUESTED_USER } from "../../src/core/turns.ts";
import { startServer } from "../../src/server.ts";
import { WAKE_LIMITS, wokenInARow } from "../../src/tools/wake.ts";
import { collect, fauxModels, tempDir, testConfig, testCore } from "../helpers.ts";
import { ApiCallError, http } from "../api/client.ts";

/** Resolves once the chat's list of pending wake-ups has `n` entries. */
function pendingWakeUps(core: Core, sessionId: string, n: number): Promise<void> {
	if (core.wakeUps.list(sessionId).length === n) return Promise.resolve();
	return new Promise((resolve) => {
		const off = core.hub.onGlobal((e) => {
			if (e.type === "sessions.changed" && e.sessionId === sessionId && core.wakeUps.list(sessionId).length === n) {
				off();
				resolve();
			}
		});
	});
}

test("a wake-up posts the profile's note into the same chat at its time, marked as a wake-up", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	// The clock wake_me reads runs 9.9 seconds behind, so "10s" falls a tenth of a second from now.
	const core = await testCore(dir, { models, wakeClock: () => Date.now() - 9_900 });
	try {
		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("wake_me", { in: "10s", note: "Check whether the deploy finished." })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("I'll check back shortly.")]),
			fauxAssistantMessage([fauxText("The deploy finished.")]),
		]);
		await core.sessions.submit(s.id, "deploy, then tell me when it is done");
		const woken = await c.until((e) => e.type === "run.started" && e.prompt.startsWith("[Wake-up you set at"), 10000);
		assert.equal(woken.type, "run.started");
		await core.engine.waitForIdle(core.sessions.require(s.id).conversation_id);
		const { turns } = await core.sessions.turns(s.id);
		assert.equal(turns.length, 2);
		const wake = turns[1]!.user;
		assert.equal(wake?.from?.kind, "wake");
		assert.ok(wake?.from?.kind === "wake" && wake.from.note === "Check whether the deploy finished." && typeof wake.from.id === "string");
		assert.deepEqual(wake?.content, [{ type: "text", text: "Check whether the deploy finished." }], "the chat shows the note without the model's line");
		assert.deepEqual(core.wakeUps.list(s.id), [], "a wake-up that fired is no longer pending");
		// The approval reviewer and chat_read tell the owner's words by this: a profile cannot pass its note off as theirs.
		const row = (await core.sessions.rows(s.id)).find((r) => r.role === "user" && r.text.includes("Check whether the deploy"));
		assert.ok(row && NOT_THE_OWNER.test(row.text));
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a wake-up set before a restart is pending again after it, and fires", async () => {
	const { dir, cleanup } = await tempDir();
	const config = testConfig(dir);
	try {
		const a = fauxModels();
		// "10s" falls two seconds from now: time to close and reopen before it fires.
		let core = await testCore(dir, { models: a.models, config, wakeClock: () => Date.now() - 8_000 });
		const s = await core.sessions.create("main");
		a.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("wake_me", { in: "10s", note: "Pick up the report." })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Back soon.")]),
		]);
		await core.sessions.submit(s.id, "get the report when it is ready");
		await pendingWakeUps(core, s.id, 1);
		await core.engine.waitForIdle(core.sessions.require(s.id).conversation_id);
		await core.close();

		const b = fauxModels();
		b.faux.setResponses([fauxAssistantMessage([fauxText("Here is the report.")])]);
		core = await testCore(dir, { models: b.models, config });
		const c = collect(core.hub, s.id);
		await pendingWakeUps(core, s.id, 1);
		assert.equal(core.wakeUps.list(s.id)[0]?.note, "Pick up the report.");
		await c.until((e) => e.type === "run.finished", 10000);
		const { turns } = await core.sessions.turns(s.id);
		assert.equal(turns.at(-1)?.user?.from?.kind, "wake");
		await core.close();
	} finally {
		await cleanup();
	}
});

test("Stop cancels a pending wake-up, so it never starts a run", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	try {
		const s = await core.sessions.create("main");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("wake_me", { in: "10m", note: "Look again." })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Back in ten minutes.")]),
		]);
		await core.sessions.submit(s.id, "watch it");
		await pendingWakeUps(core, s.id, 1);
		const [w] = core.wakeUps.list(s.id);
		assert.equal(w?.note, "Look again.");
		assert.ok(w && Math.abs(w.at - w.setAt - 600_000) < 1000);
		await core.engine.waitForIdle(core.sessions.require(s.id).conversation_id);
		await core.sessions.interrupt(s.id);
		await pendingWakeUps(core, s.id, 0);
		const { turns } = await core.sessions.turns(s.id);
		assert.equal(turns.length, 1);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("the client API shows a chat's wake-ups and cancels one", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	const server = await startServer(core, { host: "127.0.0.1", port: 0, federationPort: null });
	try {
		const api = http(server.port);
		const { features } = await api<{ features: string[] }>("GET /");
		assert.ok(features.includes("wakeups"));
		const s = await core.sessions.create("main");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("wake_me", { in: "2h", note: "Read the logs again." })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Later.")]),
		]);
		await core.sessions.submit(s.id, "keep an eye on the logs");
		await pendingWakeUps(core, s.id, 1);
		const { session } = await api<{ session: { wakeUps: { id: string; at: number; note: string; setAt: number }[] } }>(`GET /sessions/${s.id}`);
		assert.equal(session.wakeUps.length, 1);
		const w = session.wakeUps[0]!;
		assert.equal(w.note, "Read the logs again.");
		assert.ok(w.at - w.setAt >= 2 * 3600_000 - 1000);
		assert.deepEqual(await api(`DELETE /sessions/${s.id}/wakeups/${w.id}`), { cancelled: true });
		await pendingWakeUps(core, s.id, 0);
		const again = await api(`DELETE /sessions/${s.id}/wakeups/${w.id}`).catch((e: unknown) => e);
		assert.ok(again instanceof ApiCallError && again.code === "not_found");
	} finally {
		await server.close();
		await core.close();
		await cleanup();
	}
});

test("wake_me refuses times out of range, and sets nothing", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	try {
		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("wake_me", { in: "5s", note: "soon" }), fauxToolCall("wake_me", { in: "25h", note: "tomorrow" }), fauxToolCall("wake_me", { in: "soon", note: "?" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("ok")]),
		]);
		await core.sessions.submit(s.id, "wake up");
		await c.until((e) => e.type === "run.finished", 10000);
		const results = c.events.flatMap((e) => (e.type === "tool.finished" && e.name === "wake_me" ? [e] : []));
		assert.equal(results.length, 3);
		assert.ok(results.every((r) => r.isError));
		assert.deepEqual(core.wakeUps.list(s.id), []);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a profile woken many times in a row without the owner writing cannot set another wake-up", () => {
	let id = 0;
	const user = (from?: object): EntryRecord => ({ id: ++id, kind: from ? REQUESTED_USER : "pi.message", data: from ? { from } : undefined, model: [{ role: "user", content: "x" }] }) as unknown as EntryRecord;
	const reply = (): EntryRecord => ({ id: ++id, kind: "pi.message", model: [{ role: "assistant", content: [] }] }) as unknown as EntryRecord;
	const wake = { kind: "wake", id: "1", note: "n", setAt: 0 };
	const woken = [user(), reply(), ...Array.from({ length: WAKE_LIMITS.MAX_CHAIN }, () => [user(wake), reply()]).flat()];
	assert.equal(wokenInARow(woken), WAKE_LIMITS.MAX_CHAIN);
	assert.equal(wokenInARow([...woken, user(), reply()]), 0, "the owner writing starts the count again");
	assert.equal(wokenInARow([user(wake), user({ kind: "delegate", profile: "ops", task: "t" }), user(wake)]), 2, "a delegated answer between wake-ups does not reset it");
});

test("durations read as wake_me takes them", () => {
	assert.equal(parseDuration("90s"), 90);
	assert.equal(parseDuration("10m"), 600);
	assert.equal(parseDuration("1h 30m"), 5400);
	assert.equal(parseDuration("2 hrs"), 7200);
	assert.equal(parseDuration("soon"), undefined);
	assert.equal(parseDuration(""), undefined);
});
