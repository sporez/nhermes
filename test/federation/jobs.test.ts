// The network's scheduled tasks on the client API: a member's tasks are listed with this gateway's own, follow its
// changes at once, stay listed while it is offline, and are run, changed, made and opened from here, on the machine that
// has them. Changing needs that machine's switch; without it only the shared profiles' tasks show, to read.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { Core } from "../../src/app.ts";
import { mayUse } from "../../src/api/lookup.ts";
import type { ProfileConfig } from "../../src/config.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { ApiSocketClient, http } from "../api/client.ts";
import { TOKEN, tempDir, testConfig, testCore } from "../helpers.ts";

type Gw = { core: Core; server: GatewayServer; faux: ReturnType<typeof fauxProvider>; call: ReturnType<typeof http> };
type Job = { id: string; name: string; profileId: string; prompt: string; enabled: boolean; state: string; nextRunAt: number | null; sessionId: string | null; lastStatus: string | null; canChange: boolean; node: { id: string; name: string; online: boolean } | null };

async function gateway(dir: string, name: string, profiles: ProfileConfig[]): Promise<Gw> {
	const d = join(dir, name);
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const core = await testCore(d, { models, config: testConfig(d, profiles, { node: { name } }) });
	core.jobNudges.gapMs = 10;
	const server = await startServer(core, { host: "127.0.0.1", port: 0 });
	return { core, server, faux, call: http(server.port) };
}

const list = async (g: Gw, profileId?: string) => (await g.call<{ items: Job[] }>("GET /jobs", profileId ? { profileId } : {})).items;
const fails = (code: string, message: RegExp) => (e: { code: string; message: string }) => e.code === code && message.test(e.message);

/** alpha with the profile main; beta with nasbot, shared, and vault, which is the owner's alone. */
async function pair() {
	process.env.NHERMES_TOKEN = TOKEN;
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true }]);
	const b = await gateway(dir, "beta", [{ name: "nasbot", default: true }, { name: "vault", audience: "me" }]);
	await b.core.members.join(a.core.members.invite().code);
	await Promise.all([a.core.roster.sync(), b.core.roster.sync()]);
	const app = await ApiSocketClient.connect(a.server.port);
	/** Waits until alpha's list satisfies `check`, looking again at each `jobs.changed`. */
	const until = async (check: (jobs: Job[]) => boolean): Promise<Job[]> => {
		for (;;) {
			const seen = app.events.length;
			const jobs = await list(a);
			if (check(jobs)) return jobs;
			await app.waitEvent((e) => e.event === "jobs.changed" && app.events.indexOf(e) >= seen, 10_000);
		}
	};
	const close = async () => {
		await app.close();
		for (const g of [a, b]) {
			await g.server.close();
			await g.core.close();
		}
		await cleanup();
	};
	return { a, b, app, until, close };
}

test("a member's tasks are listed with this gateway's own and follow its changes", async () => {
	const { a, b, until, close } = await pair();
	try {
		const mine = a.core.scheduler.create({ name: "Morning", profile: "main", prompt: "Brief me", schedule: "every 1d" });
		const theirs = b.core.scheduler.create({ name: "Disks", profile: "nasbot", prompt: "Check the disks", schedule: "every 1h" });
		b.core.scheduler.create({ name: "Secret", profile: "vault", prompt: "Rotate", schedule: "every 1d" });
		let jobs = await until((l) => l.length === 2);
		assert.deepEqual(jobs.map((j) => [j.id, j.profileId, j.node?.name ?? null, j.canChange]), [[mine.id, "main", null, true], [`${theirs.id}-beta`, "nasbot-beta", "beta", false]], "the task of a profile beta does not share is not told");
		assert.deepEqual(jobs[1]!.node, { id: b.core.members.self().id, name: "beta", online: true });
		assert.equal(jobs[1]!.prompt, "Check the disks");
		assert.deepEqual((await list(a, "nasbot-beta")).map((j) => j.name), ["Disks"]);
		assert.deepEqual((await list(a, "main")).map((j) => j.name), ["Morning"]);
		// Both ways, and only its own: alpha does not pass beta's back.
		assert.deepEqual((await list(b)).map((j) => j.name).sort(), ["Disks", "Morning", "Secret"]);

		b.core.scheduler.update(theirs.id, { name: "Disks and pools" });
		jobs = await until((l) => l.some((j) => j.name === "Disks and pools"));

		// The switch: every task, and changes; turning it on is told at once.
		await assert.rejects(a.call(`POST /jobs/${theirs.id}-beta/pause`), fails("not_allowed", /beta doesn't let other machines manage it/));
		assert.equal(b.core.scheduler.get(theirs.id)!.enabled, 1);
		b.core.members.setManaged(true);
		jobs = await until((l) => l.length === 3);
		assert.deepEqual(jobs.filter((j) => j.node).map((j) => [j.name, j.profileId, j.canChange]), [["Disks and pools", "nasbot-beta", true], ["Secret", "vault-beta", true]]);

		b.core.scheduler.delete(theirs.id);
		await until((l) => l.length === 2);
	} finally {
		await close();
	}
});

test("an offline member's tasks stay listed as last known, and are gone when it leaves", async () => {
	const { a, b, app, until, close } = await pair();
	try {
		const job = b.core.scheduler.create({ name: "Disks", profile: "nasbot", prompt: "Check the disks", schedule: "every 1h" });
		await until((l) => l.length === 1);
		// It was due (and going, for all alpha knew) when beta went away.
		b.core.db.run("UPDATE jobs SET next_run_at = ? WHERE id = ?", Date.now() / 1000 - 60, job.id);
		await a.core.jobRoster.refresh(b.core.members.self().id);
		await b.server.close();
		const seen = app.eventsOf("jobs.changed").length;
		await a.core.roster.sync();
		const [off] = await until((l) => l[0]?.node?.online === false);
		assert.ok(app.eventsOf("jobs.changed").length > seen, "clients are told it went away");
		assert.deepEqual([off!.name, off!.state, off!.nextRunAt], ["Disks", "active", null], "a time that passed is no next run");
		assert.equal((await a.call<{ job: Job }>(`GET /jobs/${off!.id}`)).job.name, "Disks");
		await assert.rejects(a.call(`POST /jobs/${off!.id}/run`), fails("member_offline", /^beta is offline or can't be reached\.$/));
		await assert.rejects(a.call(`GET /jobs/${off!.id}/runs`), fails("member_offline", /^beta is offline/));

		await a.core.members.remove("beta");
		await a.core.roster.sync();
		assert.deepEqual(await list(a), []);
	} finally {
		await close();
	}
});

test("a member's task is made, edited, run, opened and deleted from here", async () => {
	const { a, b, app, until, close } = await pair();
	b.core.members.setManaged(true);
	try {
		const { job } = await a.call<{ job: Job }>("POST /jobs", { name: "Disks", prompt: "Check the disks", schedule: "every 1h", profileId: "nasbot-beta" });
		assert.match(job.id, /^disks-[0-9a-f]{4}-beta$/);
		assert.deepEqual([job.profileId, job.node?.name, job.canChange], ["nasbot-beta", "beta", true]);
		assert.deepEqual((await list(a)).map((j) => j.id), [job.id], "listed before it is answered");
		assert.equal(a.core.scheduler.list().length, 0);
		const [there] = b.core.scheduler.list();
		assert.deepEqual([there!.profile, there!.name], ["nasbot", "Disks"]);
		await assert.rejects(a.call("POST /jobs", { name: "x", prompt: "y", schedule: "whenever", profileId: "nasbot-beta" }), fails("invalid_params", /schedule/i));

		const edited = (await a.call<{ job: Job }>(`PATCH /jobs/${job.id}`, { prompt: "Check the pools", profileId: "nasbot-beta" })).job;
		assert.equal(edited.prompt, "Check the pools");
		assert.equal(b.core.scheduler.list()[0]!.prompt, "Check the pools");
		await assert.rejects(a.call(`PATCH /jobs/${job.id}`, { profileId: "main" }), fails("invalid_params", /stays on its machine/));
		assert.equal((await a.call<{ job: Job }>(`POST /jobs/${job.id}/pause`)).job.state, "paused");
		assert.equal((await a.call<{ job: Job }>(`POST /jobs/${job.id}/resume`)).job.state, "active");

		// The run asks for something; its chat, opened here, shows the card, and the answer goes to beta.
		b.core.config.defaults.approvals = "ask";
		b.faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "mkdir pools" })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Not allowed, so I left it.")]), fauxAssistantMessage([fauxText("Two pools.")])]);
		const waiting = new Promise<void>((resolve) => b.core.hub.subscribeAll((_sid, e) => e.type === "approval.requested" && resolve()));
		const { run } = await a.call<{ run: { jobId: string; sessionId: string } }>(`POST /jobs/${job.id}/run`);
		assert.equal(run.jobId, job.id);
		const session = b.core.scheduler.list()[0]!.session_id!;
		assert.equal(run.sessionId, session);
		await assert.rejects(a.call(`POST /jobs/${job.id}/run`), fails("conflict", /already running/));
		await waiting;
		assert.equal(a.core.sessions.get(session), undefined, "nothing is catalogued here until it is opened");
		const snap = await app.call<{ session: { id: string; kind: string; title: string; profileId: string; running: boolean }; approvals: { id: string; command: string }[]; turns: { items: { user: { text: string } }[] } }>("sessions.subscribe", { id: session });
		assert.deepEqual([snap.session.id, snap.session.kind, snap.session.title, snap.session.profileId, snap.session.running], [session, "job", "Disks", "nasbot-beta", true]);
		assert.equal(snap.approvals.length, 1, "the request already waiting on beta");
		assert.equal(snap.approvals[0]!.command, "mkdir pools");
		// Whom beta lets in is beta's to say: another machine that may manage alpha does not reach the chat through alpha.
		a.core.members.setManaged(true);
		const member = a.core.members.get(b.core.members.self().id)!;
		assert.equal(mayUse(a.core, a.core.sessions.get(session), { kind: "member", member }), false);
		await app.call("approvals.answer", { id: snap.approvals[0]!.id, choice: "deny" });
		await app.waitEvent((e) => e.event === "turn.finished" && e.sessionId === session, 15_000);

		await until((l) => l[0]?.lastStatus === "ok");
		const { items } = await a.call<{ items: { jobId: string; status: string; summary: string; sessionId: string }[] }>(`GET /jobs/${job.id}/runs`, { limit: 5 });
		assert.deepEqual(items.map((r) => [r.jobId, r.status, r.summary, r.sessionId]), [[job.id, "ok", "Not allowed, so I left it.", session]]);
		await app.call("sessions.submit", { id: session, text: "How many pools?" });
		await app.waitEvent((e) => e.event === "item.finished" && e.sessionId === session && (e.data.item as { text?: string }).text === "Two pools.", 15_000);

		assert.deepEqual(await a.call(`DELETE /jobs/${job.id}`), { deleted: true, id: job.id });
		assert.deepEqual(b.core.scheduler.list(), []);
		assert.deepEqual(await list(a), []);
		await assert.rejects(a.call(`GET /jobs/${job.id}`), fails("not_found", /not found/));
	} finally {
		await close();
	}
});

test("without the switch a member's task chat stays closed", async () => {
	const { a, b, app, until, close } = await pair();
	try {
		const job = b.core.scheduler.create({ name: "Disks", profile: "nasbot", prompt: "Check the disks", schedule: "every 1h" });
		b.faux.setResponses([fauxAssistantMessage([fauxText("All well.")])]);
		await b.core.scheduler.waitRun((await b.core.scheduler.trigger(job.id)).id);
		const [listed] = await until((l) => l[0]?.lastStatus === "ok");
		const session = b.core.scheduler.get(job.id)!.session_id!;
		assert.equal(listed!.sessionId, null);
		assert.equal((await a.call<{ items: { summary: string }[] }>(`GET /jobs/${listed!.id}/runs`)).items[0]!.summary, "All well.", "what its runs said may be read");
		await assert.rejects(app.call("sessions.subscribe", { id: session }), fails("session_not_found", /No chat/));
		// Not only hidden: beta refuses alpha's connection.
		a.core.sessions.registerRemote(session, "nasbot-beta", b.core.members.self().id, { kind: "job" });
		await assert.rejects(app.call("sessions.subscribe", { id: session }), fails("session_not_found", /No chat/));
	} finally {
		await close();
	}
});
