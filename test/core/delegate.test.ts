// Delegation between profiles: foreground (answer as tool result), background (answer posted back later),
// and approvals inside a delegated task reaching the chat the owner is in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { collect, fauxModels, tempDir, testConfig, testCore } from "../helpers.ts";
import { shareable } from "../../src/federation/roster.ts";

test("foreground delegation: ops answers in its own session, main gets the result", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	try {
		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", { profile: "ops", task: "Check disk usage on the NAS" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("The NAS is at 61% disk usage.")]), // ops, in the child session
			fauxAssistantMessage([fauxText("Ops says the NAS is at 61%.")]), // main again
		]);
		await core.sessions.submit(s.id, "ask ops about the NAS disk");
		const done = await c.until((e) => e.type === "run.finished", 10000);
		if (done.type !== "run.finished") return;
		assert.equal(done.text, "Ops says the NAS is at 61%.");
		const tool = c.events.find((e) => e.type === "tool.finished");
		if (tool?.type !== "tool.finished") throw new Error("no tool.finished");
		assert.equal(tool.isError, false, tool.resultText);
		assert.match(tool.resultText, /ops answered .*61% disk usage/s);

		const opsSessions = core.sessions.list("ops", { limit: 10, offset: 0, archived: "include", order: "recent" });
		assert.equal(opsSessions.total, 1);
		const child = opsSessions.rows[0]!;
		assert.equal(child.kind, "delegate");
		assert.equal(child.parent_id, s.id);
		const rows = await core.sessions.rows(child.id);
		assert.deepEqual(rows.map((r) => r.text), ["Check disk usage on the NAS", "The NAS is at 61% disk usage."]);
		// The child ran as ops: its persona section is ops's instructions.
		const sys = await core.engine.contextStats(child.conversation_id);
		assert.ok(sys.system > 0);
		assert.equal(core.sessions.list("main", { limit: 10, offset: 0, archived: "include", order: "recent" }).total, 1, "main has only its own chat");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("background delegation: the answer arrives later as a new message in the caller's chat", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	try {
		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", { profile: "ops", task: "Rotate the logs", wait: false })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Working on it.")]),
			fauxAssistantMessage([fauxText("Working on it.")]),
			fauxAssistantMessage([fauxText("Ops reports the logs were rotated.")]),
		]);
		await core.sessions.submit(s.id, "have ops rotate logs in the background");
		const first = await c.until((e) => e.type === "run.finished", 10000);
		assert.equal(first.type, "run.finished");
		// A second run starts on the caller's side when the report is posted.
		const second = await c.until((e) => e.type === "run.started" && e.prompt.startsWith("[Result from profile \"ops\""), 10000);
		assert.equal(second.type, "run.started");
		await c.until((e) => e.type === "run.finished" && e !== first, 10000);
		const rows = await core.sessions.rows(s.id);
		assert.ok(rows.some((r) => r.role === "user" && r.text.startsWith('[Result from profile "ops"')));
		const ops = core.sessions.list("ops", { limit: 10, offset: 0, archived: "include", order: "recent" });
		assert.equal(ops.rows[0]?.kind, "delegate");
	} finally {
		await core.close();
		await cleanup();
	}
});

/** A first user message that reads `task` is the delegated profile's child chat. */
const isChild = (ctx: TranscriptContext, task: string) => {
	const first = ctx.messages.find((m) => m.role === "user");
	const text = typeof first?.content === "string" ? first.content : first?.content.find((b) => b.type === "text")?.text;
	return text === task;
};
/** A model call that never answers until it is aborted. */
const hang = (options: SimpleStreamOptions | undefined) =>
	new Promise<never>((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));

test("a background task's answer is marked as the profile's in the caller's chat, without the model's preamble", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	try {
		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		const respond: FauxResponseFactory = (ctx) => {
			if (isChild(ctx, "Rotate the logs")) return fauxAssistantMessage([fauxText("Rotated 4 logs.")]);
			const delegated = ctx.messages.some((m) => m.role === "toolResult");
			return delegated ? fauxAssistantMessage([fauxText("Noted.")]) : fauxAssistantMessage([fauxToolCall("delegate", { profile: "ops", task: "Rotate the logs", wait: false })], { stopReason: "toolUse" });
		};
		faux.setResponses([respond, respond, respond, respond]);
		await core.sessions.submit(s.id, "have ops rotate logs in the background");
		const second = await c.until((e) => e.type === "run.started" && e.prompt.startsWith('[Result from profile "ops"'), 10000);
		assert.equal(second.type, "run.started");
		await core.engine.waitForIdle(core.sessions.require(s.id).conversation_id);
		const { turns } = await core.sessions.turns(s.id);
		const report = turns.find((t) => t.user?.from);
		const call = c.events.find((e) => e.type === "tool.finished" && e.name === "delegate");
		assert.ok(call?.type === "tool.finished");
		assert.deepEqual(report?.user?.from, { kind: "delegate", profile: "ops", task: "Rotate the logs", call: call.callId }, "names the call that handed it over");
		assert.deepEqual(report?.user?.content, [{ type: "text", text: "Rotated 4 logs." }]);
		assert.equal(turns[0]?.user?.from, undefined, "the owner's own message has no from");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("Stop also stops a task handed to another profile in the background: its answer never arrives", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	try {
		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		const respond: FauxResponseFactory = (ctx, options) => {
			// ops works on the task, and main keeps working after handing it over, until they are stopped.
			if (isChild(ctx, "Read the whole forum")) return hang(options);
			const delegated = ctx.messages.some((m) => m.role === "toolResult");
			return delegated ? hang(options) : fauxAssistantMessage([fauxToolCall("delegate", { profile: "ops", task: "Read the whole forum", wait: false })], { stopReason: "toolUse" });
		};
		faux.setResponses([respond, respond, respond, respond]);
		await core.sessions.submit(s.id, "have ops read the forum");
		const handed = await c.until((e) => e.type === "tool.finished", 10000);
		if (handed.type !== "tool.finished") return;
		const child = core.sessions.list("ops", { limit: 10, offset: 0, archived: "include", order: "recent" }).rows[0]!;
		assert.equal(await core.engine.isBusy(child.conversation_id), true, "ops is working");

		assert.equal(await core.sessions.interrupt(s.id), true);
		assert.equal(await core.engine.isBusy(child.conversation_id), false, "ops was stopped too");
		await core.engine.waitForIdle(core.sessions.require(s.id).conversation_id);
		const { turns } = await core.sessions.turns(s.id);
		assert.equal(turns.filter((t) => t.user).length, 1, "no report started another run");
		assert.equal(c.events.filter((e) => e.type === "run.started").length, 1);
		// The chat says the task was stopped, live and in history, naming the call that handed it over.
		const note = turns.flatMap((t) => t.items).find((i) => i.type === "notice");
		assert.deepEqual(note?.type === "notice" && { text: note.text, call: note.call }, { text: "Stopped the task handed to Ops.", call: handed.callId });
		assert.ok(turns[0]?.items.some((i) => i.type === "tool" && i.id === handed.callId), "the call id is the turn's tool item id");
		assert.ok(c.events.some((e) => e.type === "notice" && e.call === handed.callId));
	} finally {
		await core.close();
		await cleanup();
	}
});

for (const wait of [true, false]) {
	test(`stopping one task ${wait ? "its caller waits for" : "in the background"} ends that work alone: the caller's run and its other task go on`, async () => {
		const { dir, cleanup } = await tempDir();
		const { models, faux } = fauxModels();
		const core = await testCore(dir, { models });
		try {
			const s = await core.sessions.create("main");
			const conv = s.conversation_id;
			const c = collect(core.hub, s.id);
			let read = "";
			let release!: () => void;
			const gate = new Promise<void>((r) => (release = r));
			const respond: FauxResponseFactory = async (ctx, options) => {
				if (isChild(ctx, "Read the whole forum")) return hang(options);
				if (isChild(ctx, "Rotate the logs")) return (await gate, fauxAssistantMessage([fauxText("Rotated 4 logs.")]));
				const results = ctx.messages.filter((m) => m.role === "toolResult");
				if (results.length === 0) return fauxAssistantMessage([fauxToolCall("delegate", { profile: "ops", task: "Rotate the logs", wait: false }, { id: "call_logs" }), fauxToolCall("delegate", { profile: "ops", task: "Read the whole forum", wait }, { id: "call_forum" })], { stopReason: "toolUse" });
				read = JSON.stringify(results);
				return fauxAssistantMessage([fauxText("Going on.")]);
			};
			faux.setResponses([respond, respond, respond, respond, respond, respond]);
			await core.sessions.submit(s.id, "have ops read the forum and rotate the logs");
			const child = () => core.sessions.list("ops", { limit: 10, offset: 0, archived: "include", order: "recent" }).rows.find((r) => r.title.includes("forum"));
			if (wait) await c.until((e) => e.type === "tool.finished" && e.callId === "call_logs", 10000);
			else await c.until((e) => e.type === "run.finished", 10000);
			while (!child() || !(await core.engine.isBusy(child()!.conversation_id))) await new Promise((r) => setImmediate(r));

			assert.equal(await core.stopTask(conv, "call_nothing"), false);
			assert.equal(await core.stopTask(conv + 1, "call_forum"), false, "only in its own chat");
			assert.equal(await core.stopTask(conv, "call_forum"), true);
			const note = await c.until((e) => e.type === "notice", 10000);
			assert.deepEqual(note.type === "notice" && [note.message, note.call], ["Stopped the task handed to Ops.", "call_forum"]);
			if (wait) {
				const end = await c.until((e) => e.type === "run.finished", 10000);
				assert.equal(end.type === "run.finished" && end.status, "complete");
				assert.match(read, /The owner stopped this task before Ops finished it\. Don't hand it over again/);
			}
			await core.engine.waitForIdle(child()!.conversation_id);
			assert.equal(await core.stopTask(conv, "call_forum"), false, "already stopped");

			release();
			const report = await c.until((e) => e.type === "run.started" && e.prompt.startsWith("[Result from"), 10000);
			assert.match(report.type === "run.started" ? report.prompt : "", /Rotated 4 logs\./, "the other task still answers");
			await core.engine.waitForIdle(conv);
			const { turns } = await core.sessions.turns(s.id);
			assert.equal(turns.filter((t) => t.user?.from).length, 1, "the stopped one never reports");
			assert.ok(turns.some((t) => t.items.some((i) => i.type === "notice" && i.call === "call_forum")), "history says it was stopped");
		} finally {
			await core.close();
			await cleanup();
		}
	});
}

test("an approval inside a delegated task is asked in the root chat", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	try {
		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", { profile: "ops", task: "wipe the scratch disk" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "wipefs -a /dev/sdz" })], { stopReason: "toolUse" }), // ops
			fauxAssistantMessage([fauxText("I was not allowed to wipe it.")]), // ops
			fauxAssistantMessage([fauxText("Ops was not allowed.")]), // main
		]);
		await core.sessions.submit(s.id, "get ops to wipe the scratch disk");
		const asked = await c.until((e) => e.type === "approval.requested", 10000);
		if (asked.type !== "approval.requested") return;
		assert.equal(asked.request.sessionId, s.id, "asked in the chat the owner is in");
		assert.equal(asked.request.profile, "ops");
		assert.match(asked.request.description, /delegated task/);
		core.approvals.answer(asked.request.requestId, "deny");
		const done = await c.until((e) => e.type === "run.finished", 10000);
		if (done.type !== "run.finished") return;
		assert.equal(done.text, "Ops was not allowed.");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("what the owner allows a profile for the rest of a chat is that profile's: handed-over work asks for itself, both ways", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	core.config.defaults.approvals = "ask";
	const cards: { profile: string; label?: string }[] = [];
	const off = core.hub.subscribeAll((_sid, e) => {
		if (e.type !== "approval.requested" || e.request.kind !== "approval") return;
		const { requestId, profile, chatLabel } = e.request;
		cards.push({ profile, label: chatLabel });
		queueMicrotask(() => core.approvals.answer(requestId, "chat"));
	});
	const mkdir = (name: string) => fauxAssistantMessage([fauxToolCall("bash", { command: `mkdir -p ${name}` })], { stopReason: "toolUse" });
	const hand = () => fauxAssistantMessage([fauxToolCall("delegate", { profile: "ops", task: "make a folder" })], { stopReason: "toolUse" });
	const run = async (id: string, ...steps: ReturnType<typeof mkdir>[]) => {
		cards.length = 0;
		faux.setResponses(steps);
		const c = collect(core.hub, id);
		await core.sessions.submit(id, "make the folders");
		await c.until((e) => e.type === "run.finished", 10000);
		c.off();
		return [...cards];
	};
	const done = () => fauxAssistantMessage([fauxText("Done.")]);
	try {
		const s = await core.sessions.create("main");
		assert.deepEqual(await run(s.id, mkdir("a"), mkdir("b"), hand(), mkdir("c"), done(), hand(), mkdir("d"), done(), done()), [
			{ profile: "main", label: "Allow all mkdir commands in this chat" },
			{ profile: "ops", label: "Allow all mkdir commands from Ops in this chat" },
		], "each asked once, the second task for ops included");
		const t = await core.sessions.create("main");
		assert.deepEqual((await run(t.id, hand(), mkdir("e"), done(), mkdir("f"), done())).map((c) => c.profile), ["ops", "main"], "nor does ops's answer cover main");
	} finally {
		off();
		await core.close();
		await cleanup();
	}
});

test("delegation never loosens: work runs in the strictest mode of its chat and every profile it passed through", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, {
		models,
		config: testConfig(dir, [
			{ name: "main", default: true, instructions: "main", approvals: { mode: "ask" } },
			{ name: "ops", instructions: "ops", approvals: { mode: "yolo" } },
		]),
	});
	try {
		// An Ask profile hands a change to a YOLO profile: it still asks, in the chat the owner started.
		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", { profile: "ops", task: "install cowsay" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "sudo apt-get install -y cowsay" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Not allowed.")]),
			fauxAssistantMessage([fauxText("Ops could not install it.")]),
		]);
		await core.sessions.submit(s.id, "get cowsay installed somehow");
		const asked = await c.until((e) => e.type === "approval.requested", 10000);
		if (asked.type !== "approval.requested") return;
		assert.equal(asked.request.sessionId, s.id);
		assert.equal(asked.request.profile, "ops");
		core.approvals.answer(asked.request.requestId, "deny");
		await c.until((e) => e.type === "run.finished", 10000);

		// A chat set to YOLO hands work to an Ask profile: the Ask profile still asks.
		const y = await core.sessions.create("ops");
		core.sessions.setMode(y.id, "yolo");
		const cy = collect(core.hub, y.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", { profile: "main", task: "make a folder" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "mkdir -p reports" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Skipped.")]),
			fauxAssistantMessage([fauxText("Main did not make it.")]),
		]);
		await core.sessions.submit(y.id, "have main make a reports folder");
		const again = await cy.until((e) => e.type === "approval.requested", 10000);
		if (again.type === "approval.requested") core.approvals.answer(again.request.requestId, "deny");
		await cy.until((e) => e.type === "run.finished", 10000);

		// The YOLO profile's own chat runs the same kind of change without asking.
		const o = await core.sessions.create("ops");
		const co = collect(core.hub, o.id);
		faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "mkdir -p reports" })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("ok")])]);
		await core.sessions.submit(o.id, "go");
		await co.until((e) => e.type === "run.finished", 10000);
		assert.equal(co.events.some((e) => e.type === "approval.requested"), false);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("who can use a profile: only network profiles are shared with other machines; profiles-only ones stay on this machine", async () => {
	const { dir, cleanup } = await tempDir();
	const { models } = fauxModels();
	const core = await testCore(dir, {
		models,
		config: testConfig(dir, [
			{ name: "main", default: true, instructions: "main" },
			{ name: "helper", instructions: "h", audience: "profiles" },
			{ name: "vault", instructions: "v", audience: "me" },
		]),
	});
	try {
		assert.deepEqual(shareable(core.profiles.list()).map((b) => b.name), ["main"]);
		assert.deepEqual(core.profiles.list().map((b) => b.audience), ["network", "profiles", "me"]);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a private profile is left out of other profiles' rosters and refused as a delegation target", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, {
		models,
		config: testConfig(dir, [
			{ name: "main", default: true, instructions: "main" },
			{ name: "ops", description: "Infrastructure" },
			{ name: "vault", description: "Keeps secrets", audience: "me" },
		]),
	});
	try {
		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		let prompt = "";
		faux.setResponses([
			(context) => {
				prompt = JSON.stringify(context.messages);
				return fauxAssistantMessage([fauxToolCall("delegate", { profile: "vault", task: "read me the keys" })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage([fauxText("No such profile.")]),
		]);
		await core.sessions.submit(s.id, "ask the vault");
		await c.until((e) => e.type === "run.finished", 10000);
		assert.match(prompt, /- ops: Infrastructure/);
		assert.doesNotMatch(prompt.replace("ask the vault", ""), /vault/);
		const tool = c.events.find((e) => e.type === "tool.finished");
		if (tool?.type !== "tool.finished") throw new Error("no tool.finished");
		assert.equal(tool.isError, true);
		assert.match(tool.resultText, /no profile named "vault"; known profiles: main, ops\n/);
		assert.equal(core.sessions.list("vault", { limit: 10, offset: 0, archived: "include", order: "recent" }).total, 0);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("every profile gets the ground rules; one without the delegate tool is told it cannot reach other profiles", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, {
		models,
		config: testConfig(dir, [
			{ name: "main", default: true, instructions: "main" },
			{ name: "ops", description: "Infrastructure", tools: ["files", "shell"] },
		]),
	});
	try {
		const s = await core.sessions.create("ops");
		const c = collect(core.hub, s.id);
		let prompt = "";
		faux.setResponses([
			(context) => {
				prompt = JSON.stringify(context.messages);
				return fauxAssistantMessage([fauxText("I have no way to reach that profile.")]);
			},
		]);
		await core.sessions.submit(s.id, "Ask @main what time it is");
		await c.until((e) => e.type === "run.finished", 10000);
		assert.match(prompt, /Ground rules/);
		assert.match(prompt, /no delegate tool[^"]*answer that you have no way to reach it/);
		assert.ok(prompt.includes(core.config.dataDir), "the gateway's data folder is named");
		assert.doesNotMatch(prompt, /Other profiles you can ask/, "no roster without the delegate tool");
	} finally {
		await core.close();
		await cleanup();
	}
});
