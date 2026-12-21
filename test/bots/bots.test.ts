// Persistent bots end to end with the faux model: a cycle reads what is new in the chats it may read and keeps
// opportunities; nothing new costs no model call; failures back off without losing what was read; pausing stops a
// cycle; a restart marks one interrupted; budgets and a removed profile stop it; the owner's changes follow the rules.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type FauxProviderHandle, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import type { Core } from "../../src/app.ts";
import { distinctHue } from "../../src/bots/bots.ts";
import { collect, fauxModels, tempDir, testConfig, testCore } from "../helpers.ts";

const reply = (text: string) => fauxAssistantMessage([fauxText(text)]);
type Seen = { system: string; user: string; reasoning?: string; maxTokens?: number };

async function setup(dir: string, extra: Parameters<typeof testCore>[1] = {}) {
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models, botTickMs: 0, ...extra });
	return { core, faux };
}

async function chat(core: Core, faux: FauxProviderHandle, profile: string, text: string, answer: string, opts: { ephemeral?: boolean; context?: boolean } = {}) {
	const s = await core.sessions.create(profile, opts);
	const ev = collect(core.hub, s.id);
	faux.setResponses([reply(answer)]);
	await core.sessions.submit(s.id, text);
	await ev.until((e) => e.type === "run.finished");
	ev.off();
	return core.sessions.require(s.id);
}

/** Queues the bot's answer and records the prompt it was given. */
function answer(faux: FauxProviderHandle, seen: Seen[], body: (user: string) => object) {
	faux.setResponses([(context, options) => {
		const user = JSON.stringify(context.messages);
		seen.push({ system: JSON.stringify(context), user, ...(options?.reasoning ? { reasoning: options.reasoning } : {}), ...(options?.maxTokens ? { maxTokens: options.maxTokens } : {}) });
		return reply(JSON.stringify(body(user)));
	}]);
}

let occurrence = 0;
/** Makes a bot due now, as a fresh occurrence. */
function due(core: Core, id: string) {
	core.db.run("UPDATE bots SET next_run_at = ? WHERE id = ?", ++occurrence, id);
}

async function cycle(core: Core) {
	await core.bots.tick();
	await core.bots.idle();
}

test("a bot finds an opportunity in a chat it may read, then updates it instead of finding it again", async () => {
	const { dir, cleanup } = await tempDir();
	const config = testConfig(dir);
	config.profiles[1]!.thinking = "high";
	const { core, faux } = await setup(dir, { config });
	try {
		const first = await chat(core, faux, "ops", "The NAS backup failed again last night, disk full.", "I see the backup job failed with ENOSPC.");
		await chat(core, faux, "main", "What should I cook tonight?", "Pasta.");
		await chat(core, faux, "ops", "Secret ephemeral note about backups", "ok", { ephemeral: true });
		await chat(core, faux, "ops", "Memory-off note about backups", "ok", { context: false });
		const bot = core.bots.create({ profile: "ops", name: "Scout", role: "Infrastructure", focus: "Backups and storage" });
		assert.equal(bot.state, "sleeping");
		const seen: Seen[] = [];
		const rows = await core.sessions.rows(first.id);
		const ownerRow = rows.find((r) => r.role === "user")!;
		answer(faux, seen, () => ({
			summary: "Read the backup chat; the NAS is out of space.",
			notes: "Tracking NAS space.",
			operations: [{ op: "create", title: "NAS backups failing: disk full", description: "Nightly backup fails with ENOSPC.", relevance: "Backups are not being kept.", nextAction: "Prune old snapshots.", priority: "high", evidence: [{ ref: `chat:${first.id}#${ownerRow.row_id}`, quote: "backup failed again" }] }],
		}));
		await cycle(core);
		assert.equal(seen.length, 1);
		assert.match(seen[0]!.user, /NAS backup failed again/);
		assert.doesNotMatch(seen[0]!.user, /cook tonight|Secret ephemeral|Memory-off/, "only its sources, and never quick or memory-off chats");
		assert.match(seen[0]!.system, /you have no tools/);
		assert.equal(seen[0]!.reasoning, "high", "it thinks as hard as its profile is set to");
		assert.equal(seen[0]!.maxTokens, undefined, "no output limit but the model's own");
		let open = core.bots.store.opportunities(bot.row.id, "open");
		assert.equal(open.length, 1);
		assert.equal(open[0]!.status, "discovered");
		assert.equal(JSON.parse(open[0]!.evidence)[0].sessionId, first.id);
		const view = core.bots.view(bot.row.id);
		assert.equal(view.openOpportunities, 1);
		assert.equal(view.row.notes, "Tracking NAS space.");
		assert.equal(core.bots.store.cycles(bot.row.id, { limit: 5 })[0]?.status, "ok");

		// Nothing new: no model call, no cycle.
		due(core, bot.row.id);
		const calls = faux.state.callCount;
		await cycle(core);
		assert.equal(faux.state.callCount, calls, "no tokens without news");
		assert.equal(core.bots.store.cycles(bot.row.id, { limit: 5 }).length, 1);

		// A new message: only it is read, and the bot updates what it has.
		const s = core.sessions.require(first.id);
		const ev = collect(core.hub, s.id);
		faux.setResponses([reply("Pruned 40 GB.")]);
		await core.sessions.submit(s.id, "I pruned snapshots, the backup ran fine.");
		await ev.until((e) => e.type === "run.finished");
		due(core, bot.row.id);
		const id = open[0]!.id;
		answer(faux, seen, () => ({ summary: "The backup works again.", operations: [{ op: "resolve", id, reason: "The owner pruned snapshots and the backup ran." }] }));
		await cycle(core);
		assert.equal(seen.length, 2);
		assert.match(seen[1]!.user, /backup ran fine/);
		assert.equal(seen[1]!.user.split("<observation ").length - 1, 2, "messages already read are not read again: only the two new ones");
		assert.match(seen[1]!.user, new RegExp(`${id} \\[discovered, high\\] NAS backups failing`));
		open = core.bots.store.opportunities(bot.row.id, "open");
		assert.equal(open.length, 0);
		assert.equal(core.bots.store.opportunity(bot.row.id, id)?.status, "resolved");
		const kinds = core.bots.store.activities(bot.row.id, { limit: 20 }).map((a) => a.kind);
		assert.ok(kinds.includes("opportunity.created") && kinds.includes("opportunity.closed") && kinds.includes("created"));
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a failed cycle backs off and reads the same messages next time; three in a row show an error", async () => {
	const { dir, cleanup } = await tempDir();
	const { core, faux } = await setup(dir);
	try {
		await chat(core, faux, "ops", "The certificate on the proxy expires next week.", "Noted.");
		const bot = core.bots.create({ profile: "ops", name: "Watcher" });
		for (let i = 1; i <= 3; i++) {
			faux.setResponses([reply("Sure! I think the certificate matters.")]);
			due(core, bot.row.id);
			const before = Date.now() / 1000;
			await cycle(core);
			const row = core.bots.store.get(bot.row.id)!;
			assert.equal(row.failures, i);
			assert.ok(row.next_run_at! >= before + 300 * 2 ** (i - 1) - 1, "backs off 5 min, doubling");
		}
		const view = core.bots.view(bot.row.id);
		assert.equal(view.state, "error");
		assert.match(view.statusText, /not in the expected form/);
		assert.equal(core.bots.store.cycles(bot.row.id, { limit: 5 })[0]?.status, "failed");
		// The messages were not marked read: a working answer still sees them.
		const seen: Seen[] = [];
		answer(faux, seen, () => ({ summary: "Certificate noted.", operations: [] }));
		due(core, bot.row.id);
		await cycle(core);
		assert.match(seen[0]!.user, /certificate on the proxy expires/);
		assert.equal(core.bots.view(bot.row.id).state, "sleeping");
		assert.equal(core.bots.store.get(bot.row.id)!.failures, 0);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("pausing stops a cycle in progress; nothing it read is applied", async () => {
	const { dir, cleanup } = await tempDir();
	const { core, faux } = await setup(dir);
	try {
		await chat(core, faux, "main", "Remind me to renew the passport.", "Okay.");
		const bot = core.bots.create({ profile: "main", name: "Helper" });
		let started!: () => void;
		const asked = new Promise<void>((r) => (started = r));
		faux.setResponses([(_ctx, options) => new Promise((resolve, reject) => {
			started();
			options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
			setTimeout(() => resolve(reply('{"summary":"late","operations":[]}')), 10_000).unref();
		})]);
		void core.bots.tick();
		await asked;
		assert.equal(core.bots.view(bot.row.id).state, "reflecting");
		core.bots.update(bot.row.id, { enabled: false });
		await core.bots.idle();
		assert.equal(core.bots.store.cycles(bot.row.id, { limit: 1 })[0]?.status, "cancelled");
		assert.equal(core.bots.view(bot.row.id).state, "paused");
		assert.equal(core.bots.store.cursors(bot.row.id, "chats").size, 0, "nothing marked read");
		assert.equal(core.bots.store.get(bot.row.id)!.failures, 0, "a pause is not a failure");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a cycle left running by a stopped gateway is marked interrupted at the next start", async () => {
	const { dir, cleanup } = await tempDir();
	const config = testConfig(dir);
	let { core } = await setup(dir, { config });
	try {
		const bot = core.bots.create({ profile: "main", name: "Helper" });
		core.bots.store.startCycle(bot.row.id, "x:1", "schedule", "faux/faux-1");
		await core.close();
		({ core } = await setup(dir, { config }));
		const c = core.bots.store.cycles(bot.row.id, { limit: 1 })[0];
		assert.equal(c?.status, "interrupted");
		assert.equal(core.bots.list().length, 1, "bots survive a restart");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("the daily budget, a removed profile and reflect-now's checks", async () => {
	const { dir, cleanup } = await tempDir();
	const { core, faux } = await setup(dir);
	try {
		await chat(core, faux, "main", "Plan the garden.", "Sure.");
		const bot = core.bots.create({ profile: "main", name: "Gardener", dailyTokens: 10_000 });
		const c = core.bots.store.startCycle(bot.row.id, "old", "schedule", "faux/faux-1")!;
		core.bots.store.endCycle(c, "failed", "x", { input: 9000, output: 1500, cost: 0 });
		const calls = faux.state.callCount;
		await cycle(core);
		assert.equal(faux.state.callCount, calls, "no model call over budget");
		assert.match(core.bots.view(bot.row.id).statusText, /Daily token budget reached; resumes at/);
		assert.throws(() => core.bots.reflectNow(bot.row.id), /daily token budget/);

		assert.throws(() => core.bots.create({ profile: "nobody", name: "X" }), /no profile named/);
		assert.throws(() => core.bots.create({ profile: "main", name: "X", intervalMinutes: 1 }), /between 5 and 10080/);
		assert.throws(() => core.bots.create({ profile: "main", name: "X", sources: [{ kind: "chats", profiles: ["ghost"] }] }), /no profile named/);
		const other = core.bots.create({ profile: "ops", name: "Opsy" });
		// As if ops were taken out of config.yaml.
		core.db.run("UPDATE bots SET profile = 'gone' WHERE id = ?", other.row.id);
		const v = core.bots.view(other.row.id);
		assert.equal(v.state, "error");
		assert.match(v.statusText, /Its profile gone was removed/);
		assert.throws(() => core.bots.reflectNow(other.row.id), /was removed/);
		await core.bots.remove(other.row.id);
		assert.equal(core.bots.store.get(other.row.id), undefined);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("the owner's changes: useful confirms, dismiss closes, reopen; expiry closes without a model", async () => {
	const { dir, cleanup } = await tempDir();
	const { core, faux } = await setup(dir);
	try {
		const s = await chat(core, faux, "main", "I keep forgetting to water the tomatoes.", "Set a reminder?");
		const bot = core.bots.create({ profile: "main", name: "Helper" });
		const row = (await core.sessions.rows(s.id)).find((r) => r.role === "user")!;
		const ref = `chat:${s.id}#${row.row_id}`;
		answer(faux, [], () => ({ summary: "s", operations: [
			{ op: "create", title: "Watering reminder", evidence: [{ ref }] },
			{ op: "create", title: "Tomato blight check", evidence: [{ ref }], expiresInDays: 1 },
		] }));
		await cycle(core);
		const [a, b] = core.bots.store.opportunities(bot.row.id, "open").sort((x, y) => x.title.localeCompare(y.title));
		assert.ok(a && b);
		assert.equal(core.bots.changeOpportunity(bot.row.id, b.id, { feedback: "useful" }).status, "active");
		assert.equal(core.bots.changeOpportunity(bot.row.id, b.id, { status: "dismissed" }).status, "dismissed");
		assert.throws(() => core.bots.changeOpportunity(bot.row.id, b.id, { status: "resolved" }), /already closed/);
		assert.equal(core.bots.changeOpportunity(bot.row.id, b.id, { status: "active" }).status, "active");
		assert.throws(() => core.bots.changeOpportunity("nope", b.id, {}), /No bot/);
		// Expiry passes: closed at the next look, without a model call.
		core.db.run("UPDATE opportunities SET expires_at = 1 WHERE id = ?", a.id);
		const calls = faux.state.callCount;
		await cycle(core);
		assert.equal(core.bots.store.opportunity(bot.row.id, a.id)?.status, "expired");
		assert.equal(faux.state.callCount, calls);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("each new bot gets a colour far from the others'", async () => {
	assert.equal(distinctHue([0], 3) % 15, 3);
	assert.ok(Math.abs(distinctHue([0], 0) - 180) <= 7);
	const { dir, cleanup } = await tempDir();
	const { core } = await setup(dir);
	try {
		const hues = ["A", "B", "C", "D"].map((name) => core.bots.create({ profile: "main", name }).appearance.hue);
		const gap = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
		for (const [i, a] of hues.entries()) for (const b of hues.slice(i + 1)) assert.ok(gap(a, b) >= 60, `hues ${hues.join(", ")} are too close`);
		assert.equal(core.bots.create({ profile: "main", name: "E", appearance: { hue: 10 } }).appearance.hue, 10, "a chosen hue is kept");
	} finally {
		await core.close();
		await cleanup();
	}
});
