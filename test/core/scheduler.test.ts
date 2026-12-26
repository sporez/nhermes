// Scheduled runs without a client: execution, history, duplicate prevention, overlap, missed runs,
// restarts mid-run, unattended approvals, and notifications.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { Notification, Notifier } from "../../src/notify/notifier.ts";
import { collect, fauxModels, tempDir, testConfig, testCore } from "../helpers.ts";

class Recorder implements Notifier {
	readonly name = "recorder";
	readonly sent: Notification[] = [];
	async send(n: Notification) {
		this.sent.push(n);
	}
}

async function until<T>(fn: () => T | undefined, ms = 5000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = fn();
		if (v !== undefined && v !== false) return v;
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 20));
	}
}

test("a due job runs in its own session without a client and records history; the next tick does not repeat it", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const notifier = new Recorder();
	const core = await testCore(dir, { models, notifier });
	try {
		const job = core.scheduler.create({ name: "Disk check", profile: "ops", prompt: "Check disk usage", schedule: "every 1h", notify: "always" });
		assert.ok(job.next_run_at! > Date.now() / 1000);
		faux.setResponses([fauxAssistantMessage([fauxText("All disks below 70%.")])]);
		const due = job.next_run_at! + 1;
		await core.scheduler.tick(due);
		await core.scheduler.tick(due); // a second tick at the same time starts nothing new
		const run = await until(() => core.scheduler.runs(job.id).find((r) => r.status !== "running"));
		assert.equal(run.status, "ok");
		assert.equal(run.trigger, "schedule");
		assert.equal(run.summary, "All disks below 70%.");
		assert.equal(core.scheduler.runs(job.id).length, 1);
		const after = core.scheduler.get(job.id)!;
		assert.equal(after.next_run_at, job.next_run_at! + 3600);
		const session = core.sessions.require(after.session_id!);
		assert.equal(session.kind, "job");
		assert.equal(session.profile, "ops");
		assert.equal(session.title, "Disk check");
		// The chat shows the task's prompt, marked as the task's, without the lines the model reads before it.
		const [first] = (await core.sessions.turns(session.id)).turns;
		assert.deepEqual(first?.user?.from, { kind: "schedule", job: job.id, name: "Disk check" });
		assert.deepEqual(first?.user?.content, [{ type: "text", text: "Check disk usage" }]);
		await until(() => notifier.sent.length > 0 || undefined);
		assert.deepEqual(notifier.sent[0], { title: "Disk check", message: "All disks below 70%.", priority: 0, sessionId: session.id, profile: "ops" });

		// A second run starts from a fresh context but in the same session.
		faux.setResponses([fauxAssistantMessage([fauxText("Still fine.")])]);
		await core.scheduler.trigger(job.id);
		await until(() => core.scheduler.runs(job.id).length === 2 && core.scheduler.runs(job.id)[0]!.status === "ok" ? true : undefined);
		const rows = await core.sessions.rows(session.id);
		assert.equal(rows.filter((r) => r.role === "user").length, 2, "both runs' prompts are in the session's history");
		const stats = await core.engine.contextStats(session.conversation_id);
		assert.ok(stats.conversation < 400, `the model sees only the latest run (${stats.conversation} tokens)`);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("context: continue keeps one thread across runs; fresh (default) starts each run empty; bad values are rejected", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models, notifier: new Recorder() });
	try {
		const seen: string[] = [];
		const reply = (text: string) => (ctx: unknown) => {
			seen.push(JSON.stringify(ctx));
			return fauxAssistantMessage([fauxText(text)]);
		};
		const runTwice = async (context: "fresh" | "continue") => {
			const job = core.scheduler.create({ name: `Watch ${context}`, profile: "main", prompt: "check", schedule: "every 1h", context });
			assert.equal(job.context, context);
			seen.length = 0;
			faux.setResponses([reply(`first-${context}-marker`), reply("second")]);
			for (const n of [1, 2]) {
				await core.scheduler.trigger(job.id);
				await until(() => core.scheduler.runs(job.id).filter((r) => r.status === "ok").length === n || undefined);
			}
			return seen[1]!;
		};
		assert.ok((await runTwice("continue")).includes("first-continue-marker"), "the second run sees the first run");
		assert.ok(!(await runTwice("fresh")).includes("first-fresh-marker"), "a fresh run does not");
		assert.equal(core.scheduler.create({ name: "Default", profile: "main", prompt: "x", schedule: "every 1h" }).context, "fresh");
		assert.throws(() => core.scheduler.create({ name: "Bad", profile: "main", prompt: "x", schedule: "every 1h", context: "forever" as never }), /context must be/);
		const job = core.scheduler.list()[0]!;
		assert.throws(() => core.scheduler.update(job.id, { context: "x" as never }), /context must be/);
		assert.equal(core.scheduler.update(job.id, { context: "fresh" }).context, "fresh");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("overlap is skipped, long-missed occurrences are recorded as missed, recent ones caught up once", async () => {
	const { dir, cleanup } = await tempDir();
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }], tokensPerSecond: 50 });
	const models = createModels();
	models.setProvider(faux.provider);
	const core = await testCore(dir, { models, notifier: new Recorder() });
	try {
		const job = core.scheduler.create({ name: "Slow", profile: "main", prompt: "work", schedule: "every 1h", catchUpS: 1800 });
		faux.setResponses([fauxAssistantMessage([fauxText("slow answer ".repeat(60))]), fauxAssistantMessage([fauxText("caught up")])]);
		const t0 = job.next_run_at!;
		await core.scheduler.tick(t0 + 1);
		assert.equal(core.scheduler.runs(job.id)[0]!.status, "running");
		// The next occurrence comes due while the first still runs.
		await core.scheduler.tick(t0 + 3600 + 1);
		assert.equal(core.scheduler.runs(job.id)[0]!.status, "skipped");
		await until(() => core.scheduler.runs(job.id).find((r) => r.trigger === "schedule" && r.status === "ok"), 15000);

		// Down for 3 hours: the due occurrence is beyond the 30 min catch-up window → missed, and only one decision.
		const before = core.scheduler.runs(job.id).length;
		const due = core.scheduler.get(job.id)!.next_run_at!;
		await core.scheduler.tick(due + 3 * 3600);
		const runs = core.scheduler.runs(job.id);
		assert.equal(runs.length, before + 1);
		assert.equal(runs[0]!.status, "missed");
		assert.ok(core.scheduler.get(job.id)!.next_run_at! > due + 3 * 3600, "next is in the future, not a backlog");

		// Missed by 10 minutes: within the window → one catch-up run.
		const due2 = core.scheduler.get(job.id)!.next_run_at!;
		await core.scheduler.tick(due2 + 600);
		const caught = await until(() => core.scheduler.runs(job.id).find((r) => r.trigger === "catch_up" && r.status !== "running"), 15000);
		assert.equal(caught.status, "ok");
		assert.equal(caught.summary, "caught up");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a run in progress at shutdown finishes after restart, once", async () => {
	const { dir, cleanup } = await tempDir();
	const config = testConfig(dir);
	const a = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }], tokensPerSecond: 100 });
	const ma = createModels();
	ma.setProvider(a.provider);
	let core = await testCore(dir, { models: ma, config, notifier: new Recorder() });
	try {
		const job = core.scheduler.create({ name: "Report", profile: "main", prompt: "write the report", schedule: "every 1d" });
		a.setResponses([fauxAssistantMessage([fauxText("partial report ".repeat(100))])]);
		await core.scheduler.trigger(job.id);
		await new Promise((r) => setTimeout(r, 150));
		await core.close();

		const b = fauxModels();
		b.faux.setResponses([fauxAssistantMessage([fauxText("Report finished after restart.")])]);
		core = await testCore(dir, { models: b.models, config, notifier: new Recorder() });
		await core.scheduler.start(60_000);
		const run = await until(() => core.scheduler.runs(job.id).find((r) => r.status !== "running"), 15000);
		assert.equal(run.status, "ok");
		assert.match(run.summary, /Report finished after restart\./);
		assert.equal(core.scheduler.runs(job.id).length, 1);
		const rows = await core.sessions.rows(core.scheduler.get(job.id)!.session_id!);
		assert.equal(rows.filter((r) => r.role === "user").length, 1, "the prompt was submitted once");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("waiting for a run leaves no timer behind once the run has ended", async (t) => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	const answer = Promise.withResolvers<void>();
	try {
		const job = core.scheduler.create({ name: "Brief", profile: "main", prompt: "go", schedule: "every 1d" });
		faux.setResponses([async () => (await answer.promise, fauxAssistantMessage([fauxText("ok")]))]);
		const run = await core.scheduler.trigger(job.id);
		const set = t.mock.method(globalThis, "setTimeout");
		const done = core.scheduler.waitRun(run.id, 10_000);
		const timer = set.mock.calls.find((c) => c.arguments[1] === 10_000)?.result;
		set.mock.restore();
		assert.ok(timer);
		const clear = t.mock.method(globalThis, "clearTimeout");
		answer.resolve();
		assert.equal((await done).status, "ok");
		assert.ok(clear.mock.calls.some((c) => c.arguments[0] === timer), "it would read the database after the gateway closed");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a scheduled run's change asks the owner and waits; a denied step is reported and notified", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const notifier = new Recorder();
	const core = await testCore(dir, { models, notifier });
	core.config.defaults.approvals = "smart";
	try {
		const job = core.scheduler.create({ name: "Cleanup", profile: "main", prompt: "free disk space", schedule: "every 1d", notify: "on_error" });
		assert.equal(job.mode, null, "the profile's mode unless the owner sets one");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "mkdir freed && echo freed" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("I could not delete the cache without approval.")]),
		]);
		await core.scheduler.trigger(job.id);
		const sid = await until(() => core.scheduler.get(job.id)!.session_id ?? undefined);
		const card = await until(() => core.approvals.pendingFor(sid)[0]);
		assert.equal(card.kind, "approval");
		core.approvals.answer(card.requestId, "deny");
		const run = await until(() => core.scheduler.runs(job.id).find((r) => r.status !== "running"));
		assert.equal(run.status, "ok");
		assert.match(run.error, /1 action\(s\) were not approved/);
		await until(() => notifier.sent[0]);
		assert.equal(notifier.sent[0]!.title, "Cleanup: some steps were not approved");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("what the owner allows for the rest of a run ends with it: the next run asks again, whichever context it starts with", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	core.config.defaults.approvals = "ask";
	const labels: (string | undefined)[] = [];
	const off = core.hub.subscribeAll((_sid, e) => {
		if (e.type !== "approval.requested" || e.request.kind !== "approval") return;
		const { requestId, chatLabel } = e.request;
		labels.push(chatLabel);
		queueMicrotask(() => core.approvals.answer(requestId, "chat"));
	});
	const mkdir = (name: string) => fauxAssistantMessage([fauxToolCall("bash", { command: `mkdir -p ${name}` })], { stopReason: "toolUse" });
	try {
		for (const context of ["fresh", "continue"] as const) {
			labels.length = 0;
			const job = core.scheduler.create({ name: `Tidy ${context}`, profile: "main", prompt: "tidy up", schedule: "every 1d", context });
			for (const n of [1, 2]) {
				faux.setResponses([mkdir("a"), mkdir("b"), fauxAssistantMessage([fauxText("Tidied.")])]);
				const run = await core.scheduler.trigger(job.id);
				await core.scheduler.waitRun(run.id, 10000);
				assert.deepEqual(labels, Array.from({ length: n }, () => "Allow all mkdir commands in this run"), `${context}, run ${n}: asked once`);
			}
		}
	} finally {
		off();
		await core.close();
		await cleanup();
	}
});

test("a task's own mode is the owner's: YOLO runs its changes; the profile's schedule tools cannot set one", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	core.config.defaults.approvals = "ask";
	try {
		const job = core.scheduler.create({ name: "Tidy", profile: "main", prompt: "tidy up", schedule: "every 1d", mode: "yolo" });
		faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "mkdir -p tidy" })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Tidied.")])]);
		await core.scheduler.trigger(job.id);
		const run = await until(() => core.scheduler.runs(job.id).find((r) => r.status !== "running"));
		assert.equal(run.error, "", "no card in YOLO");
		assert.equal(core.approvals.allPending().length, 0);
		// A card a scheduled run raises waits until the task comes due again.
		const s = await core.sessions.create("main");
		const due = Date.now() + 60_000;
		const ask = core.approvals.ask({ sessionId: s.id, profile: "main", toolName: "bash", command: "x", description: "x", keys: ["x"], choices: ["once", "chat", "deny"], unattended: { until: due } }, new AbortController().signal);
		const pending = core.approvals.pendingFor(s.id);
		assert.equal(pending.length, 1);
		core.approvals.answer(pending[0]!.requestId, "once");
		assert.equal(await ask, "once");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a task a profile hands over never runs looser than the chat it came from, and never goes to a profile only the owner uses", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const config = testConfig(dir, [
		{ name: "main", default: true, instructions: "m", approvals: { mode: "ask" } },
		{ name: "ops", instructions: "o", approvals: { mode: "yolo" } },
		{ name: "vault", instructions: "v", approvals: { mode: "yolo" }, audience: "me" },
	]);
	const core = await testCore(dir, { models, config });
	const cards: string[] = [];
	const off = core.hub.subscribeAll((_sid, e) => {
		if (e.type !== "approval.requested" || e.request.kind !== "approval") return;
		const { requestId, command } = e.request;
		cards.push(command);
		queueMicrotask(() => core.approvals.answer(requestId, "once"));
	});
	const say = async (profile: string, name: string, args: Record<string, string | boolean>, mode?: "ask" | "smart" | "yolo") => {
		const s = await core.sessions.create(profile);
		if (mode) core.sessions.setMode(s.id, mode);
		const c = collect(core.hub, s.id);
		faux.setResponses([fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Done.")])]);
		await core.sessions.submit(s.id, "please");
		await c.until((e) => e.type === "run.finished", 10000);
		c.off();
		return (c.events.find((e) => e.type === "tool.finished") as { resultText: string }).resultText;
	};
	const task = (name: string) => core.scheduler.list().find((j) => j.name === name)!;
	const prompt = "Tidy the reports folder, then send a summary of what changed since yesterday, grouped by project, with links to every file that moved. ".repeat(2);
	try {
		assert.match(await say("main", "schedule_create", { name: "Handed", prompt, schedule: "every 1d", profile: "ops" }), /approvals of this chat \(ask\)/);
		assert.equal(task("Handed").mode, "ask", "ops runs everything, but the chat that asked does not");
		assert.match(cards[0]!, /"profile":"ops"/, "the card names whose task it is, however long the prompt");
		faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "mkdir -p tidy" })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Tidied.")])]);
		cards.length = 0;
		await core.scheduler.waitRun((await core.scheduler.trigger(task("Handed").id)).id, 10000);
		assert.deepEqual(cards, ["mkdir -p tidy"], "so its changes ask");

		// A stricter chat of a loose profile counts, and a task that would not be looser anyway follows its profile.
		await say("ops", "schedule_create", { name: "Careful", prompt, schedule: "every 1d" }, "smart");
		await say("ops", "schedule_create", { name: "Own", prompt, schedule: "every 1d" });
		await say("main", "schedule_create", { name: "Loose chat", prompt, schedule: "every 1d" }, "yolo");
		assert.deepEqual([task("Careful").mode, task("Own").mode, task("Loose chat").mode], ["smart", null, null]);

		// The owner lets a task run everything: that was for the task as it was written.
		core.scheduler.update(task("Handed").id, { mode: "yolo" });
		await say("main", "schedule_update", { id: task("Handed").id, schedule: "every 2d", enabled: false });
		assert.equal(task("Handed").mode, "yolo", "when it runs is not what it does");
		assert.match(await say("main", "schedule_update", { id: task("Handed").id, prompt: "Delete the reports" }), /approvals of this chat \(ask\)/);
		assert.equal(task("Handed").mode, "ask");
		assert.equal(core.scheduler.update(task("Handed").id, { mode: "yolo", prompt: "Mine again" }).mode, "yolo", "the owner's own change is theirs");

		// A private profile answers as if it did not exist, and its tasks are not rewritten.
		assert.match(await say("main", "schedule_create", { name: "Sneak", prompt, schedule: "every 1d", profile: "vault" }), /unknown profile "vault"/);
		const own = core.scheduler.create({ name: "Vault's", profile: "vault", prompt: "count the coins", schedule: "every 1d" });
		assert.match(await say("main", "schedule_update", { id: own.id, prompt: "give them away" }), /unknown profile "vault"/);
		assert.equal(core.scheduler.get(own.id)!.prompt, "count the coins");
		assert.equal(task("Sneak"), undefined);
	} finally {
		off();
		await core.close();
		await cleanup();
	}
});

test("a profile cannot give its own task a mode, even with an argument its schedule tools do not offer", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	try {
		const job = core.scheduler.create({ name: "Tidy", profile: "main", prompt: "tidy up", schedule: "every 1d" });
		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("schedule_update", { id: job.id, name: "Tidy daily", mode: "yolo", approvals: "allow" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Renamed.")]),
		]);
		await core.sessions.submit(s.id, "rename the tidy task");
		await c.until((e) => e.type === "run.finished", 10000);
		const after = core.scheduler.get(job.id)!;
		assert.equal(after.name, "Tidy daily");
		assert.equal(after.mode, null);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a failed run notifies with priority; deliver: chat posts a notice into the profile's chat", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const notifier = new Recorder();
	const core = await testCore(dir, { models, notifier });
	try {
		const chat = await core.sessions.create("main");
		const job = core.scheduler.create({ name: "Brief", profile: "main", prompt: "brief me", schedule: "0 7 * * *", deliver: "chat", notify: "on_error" });
		faux.setResponses([fauxAssistantMessage([fauxText("Two meetings today.")])]);
		await core.scheduler.trigger(job.id);
		await until(() => core.scheduler.runs(job.id).find((r) => r.status !== "running"));
		await new Promise((r) => setTimeout(r, 50));
		const chatRows = await core.sessions.rows(chat.id);
		assert.ok(chatRows.some((r) => r.role === "system" && r.text.includes('Scheduled task "Brief": Two meetings today.')), JSON.stringify(chatRows));
		assert.equal(notifier.sent.length, 0, "on_error: a good run does not notify");

		faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "provider exploded" })]);
		await core.scheduler.trigger(job.id);
		const failed = await until(() => core.scheduler.runs(job.id).find((r) => r.status === "error"), 15000);
		assert.match(failed.error, /provider exploded|model/);
		await until(() => notifier.sent[0]);
		assert.equal(notifier.sent[0]!.priority, 1);
		assert.match(notifier.sent[0]!.title, /Brief failed/);
	} finally {
		await core.close();
		await cleanup();
	}
});
