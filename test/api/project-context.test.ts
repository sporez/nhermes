// Project chat assignments, actual model context and tool results, including member-hosted conversations.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { personaText } from "../../src/agent/extensions.ts";
import { ApiClient } from "../../src/remote/api-client.ts";
import { collect } from "../helpers.ts";
import { ApiSocketClient } from "./client.ts";
import { type Gateway, code, gateways } from "./network.ts";

type Chat = { id: string; profileId: string; projectId: string | null; projectPrivate: boolean };
type Response = { session: Chat };
type Chats = { items: Chat[]; total: number };

async function start(g: Gateway, profileId: string, projectId?: string, title?: string, projectPrivate?: boolean) {
	return (await g.api<Response>("POST /sessions", { profileId, projectId, title, projectPrivate })).session;
}

async function run(g: Gateway, id: string, input: string, answer: string, tools: [string, Record<string, string | number | boolean>][] = []) {
	const output = collect(g.core.hub, id);
	let prompt = "";
	const last: FauxResponseFactory = (ctx) => {
		prompt = JSON.stringify(ctx.messages.filter((m) => m.role === "system").at(-1));
		return fauxAssistantMessage(answer);
	};
	g.faux.setResponses([...tools.map(([name, args]) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" })), last]);
	await g.core.sessions.submit(id, input);
	await output.until((e) => e.type === "run.finished");
	const results = output.events.flatMap((e) => e.type === "tool.finished" ? [e.resultText] : []);
	assert.equal(results.length, tools.length);
	return { results, prompt };
}

test("one chat under its profile and project, live cross-profile recall, private and general history boundaries", async () => {
	const network = await gateways(["alpha"], { profiles: [{ name: "home", default: true }, { name: "media", tools: [] }] });
	const g = network.list[0]!;
	try {
		const project = g.core.projects.create({ name: "Theater", mode: "project", instructions: "Use only existing equipment." });
		const other = g.core.projects.create({ name: "Kitchen" });
		const hidden = await start(g, "home", project.id, "Private measurements", true);
		const unrelated = await start(g, "home", other.id, "Kitchen draft");
		const ordinary = await start(g, "home", undefined, "Dinner");
		const lights = await start(g, "home", undefined, "Lighting plan");
		await run(g, lights.id, "Dim the sconces to 15 percent.", "Use a slow fade.");
		await run(g, ordinary.id, "What about dinner?", "Pizza.");
		assert.match(g.core.sessions.require(ordinary.id).recap!, /Lighting plan/);
		const { session } = await g.api<Response>(`PATCH /sessions/${lights.id}`, { projectId: project.id });
		assert.equal(session.id, lights.id);
		assert.equal(g.core.sessions.require(ordinary.id).recap, null, "moving a chat drops the stale reference");
		assert.equal(g.core.sessions.ownerChat("home", lights.id), undefined);
		const projectChats = await g.api<Chats>("GET /sessions", { projectId: project.id });
		assert.deepEqual(projectChats.items.map((r) => r.id).sort(), [lights.id, hidden.id].sort());
		assert.ok((await g.api<Chats>("GET /sessions", { profileId: "home" })).items.some((r) => r.id === lights.id && r.projectId === project.id));
		const media = await start(g, "media", project.id);
		const doc = g.core.projects.save(project.id, { title: "Manual.txt", body: "Start here." + "x".repeat(13000) + "Dimming protocol.", kind: "file" }).items[0]!;
		const { results, prompt } = await run(g, media.id, "What did we decide?", "The plan uses a fade.", [
			["project_search", { query: "sconces" }],
			["project_read", { id: lights.id }],
			["project_read", { id: hidden.id }],
			["project_read", { id: unrelated.id }],
			["project_read", { id: ordinary.id }],
			["project_search", { query: "protocol" }],
			["project_read", { id: doc.id, page: 2 }],
		]);
		assert.match(prompt, /Use only existing equipment/);
		assert.match(prompt, /Lighting plan.*home.*Use a slow fade/);
		assert.match(prompt, /Manual.txt/);
		assert.doesNotMatch(prompt, /Private measurements|Kitchen draft|Pizza|Dimming protocol/);
		assert.match(results[0]!, /Lighting plan.*home.*sconces/);
		assert.match(results[1]!, /Owner: Dim the sconces.*\n\nAssistant: Use a slow fade/);
		for (const result of results.slice(2, 5)) assert.match(result, /No shared chat/);
		assert.match(results[5]!, /Manual.txt.*page 2/);
		assert.match(results[6]!, /Dimming protocol/);
		await g.api(`PATCH /sessions/${lights.id}`, { projectPrivate: true });
		g.core.projects.update(project.id, { instructions: "Keep all wall switches." });
		const next = await run(g, media.id, "And now?", "OK", [["project_read", { id: lights.id }]]);
		assert.match(next.prompt, /Keep all wall switches/);
		assert.doesNotMatch(next.prompt, /Lighting plan/);
		assert.match(next.results[0]!, /No shared chat/);
		const freed = (await g.api<Response>(`PATCH /sessions/${lights.id}`, { projectId: null })).session;
		assert.equal(freed.projectId, null);
		assert.equal(freed.projectPrivate, false);
		assert.equal(await code(g.api(`PATCH /sessions/${lights.id}`, { projectPrivate: true })), "invalid_params");
		assert.equal(await code(g.api("POST /sessions", { projectId: "absent" })), "not_found");
	} finally {
		await network.close();
	}
});

test("project-only suppresses personal memory, remember writes only the brief, private chats cannot publish", async () => {
	const n = await gateways(["alpha"]);
	const g = n.list[0]!;
	try {
		const profile = g.core.profiles.defaultProfile();
		const global = g.core.memory.add(profile, { body: "Personal postcard", pinned: true });
		const project = g.core.projects.create({ name: "Gallery", mode: "project" });
		const a = await start(g, profile.name, project.id);
		const first = await run(g, a.id, "Remember the tiles.", "Done.", [
			["remember", { text: "Use blue tiles.", pinned: true }],
			["recall", { query: "postcard" }],
			["memory_list", {}],
			["forget", { id: global.id }],
			["memory_update", { id: global.id, text: "wrong" }],
		]);
		assert.doesNotMatch(first.prompt + first.results.join(" "), /Personal postcard/);
		assert.match(first.results[2]!, /blue tiles/);
		assert.equal(g.core.memory.get(global.id)?.body, global.body);
		assert.equal(g.core.memory.count(profile), 1);
		assert.equal(g.core.projects.require(project.id).items.length, 1);
		const b = await start(g, profile.name, project.id, "Private", true);
		const second = await run(g, b.id, "Don't share this", "OK.", [
			["remember", { text: "This stays private." }],
			["chat_search", { query: "tiles" }],
			["chat_read", { id: a.id }],
		]);
		assert.match(second.results[0]!, /Private chats/);
		assert.match(second.results[1]!, /Remember the tiles/);
		assert.match(second.results[2]!, /Remember the tiles/);
		assert.match(second.prompt, /Use blue tiles/);
		assert.equal(g.core.projects.require(project.id).items.length, 1);
		g.core.projects.update(project.id, { mode: "standard" });
		assert.match(await personaText(g.core.deps, profile, a.id), /Personal postcard/);
		const ordinary = await start(g, profile.name);
		const plain = await run(g, ordinary.id, "Review", "OK.", [["chat_read", { id: a.id }]]);
		assert.doesNotMatch(plain.prompt, /tiles|Gallery|Private/);
		assert.match(plain.results[0]!, /No chat/);
	} finally {
		await n.close();
	}
});

test("a relayed owner chat can read the project across machines, another member cannot, unlink revokes access", async () => {
	const n = await gateways(["alpha", "beta", "gamma"]);
	const [a, b, c] = n.list as [Gateway, Gateway, Gateway];
	const app = await ApiSocketClient.connect(a.port);
	const stranger = await ApiClient.open(c.core.members.target(a.core.members.self().id)!, "alpha");
	try {
		const project = a.core.projects.create({ name: "Lighting", instructions: "Use timers.", mode: "project" });
		const local = await start(a, "alphamain", project.id, "Scene rules");
		await run(a, local.id, "When?", "At sunset.");
		const remote = await start(a, "betamain-beta", project.id, "Controls");
		const memberRow = b.core.sessions.require(remote.id);
		assert.equal(memberRow.project_relay, 1);
		assert.equal(memberRow.project_id, null);
		assert.equal(await code(stranger.call("sessions.projectContext", { id: remote.id, action: "prompt" })), "not_allowed");
		assert.equal(await code(stranger.call("sessions.create", { projectId: project.id })), "not_allowed");
		assert.equal(await code(stranger.call("sessions.projectContext", { id: local.id, action: "prompt" })), "not_allowed");
		let prompt = "";
		b.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("project_read", { id: local.id })], { stopReason: "toolUse" }),
			(ctx) => { prompt = JSON.stringify(ctx.messages.filter((m) => m.role === "system").at(-1)); return fauxAssistantMessage("Set the timer to sunset."); },
		]);
		await app.call("sessions.subscribe", { id: remote.id });
		await app.call("sessions.submit", { id: remote.id, text: "Set a timer." });
		await app.waitEvent((e) => e.sessionId === remote.id && e.event === "turn.finished");
		assert.match(prompt, /Use timers/);
		assert.match(prompt, /Scene rules.*At sunset/);
		assert.ok((await b.core.sessions.rows(remote.id)).some((r) => r.role === "tool" && r.text.includes("At sunset.")));
		const read = await a.core.projectContext.ask(a.core.sessions.require(local.id), { action: "read", ref: remote.id });
		assert.match(read.text, /Controls.*betamain-beta/);
		assert.match(read.text, /Set the timer to sunset/);
		assert.equal(b.core.sessions.ownerChat("betamain", remote.id), undefined);
		await a.api(`PATCH /sessions/${remote.id}`, { projectId: null });
		assert.doesNotMatch(await personaText(b.core.deps, b.core.profiles.defaultProfile(), remote.id), /Scene rules|Use timers/);
		assert.equal(b.core.sessions.require(remote.id).project_relay, 0);
	} finally {
		stranger.close();
		await app.close();
		await n.close();
	}
});

test("a pending search drops chats made private and documents removed during a transcript read", async () => {
	const n = await gateways(["alpha"]);
	const g = n.list[0]!;
	try {
		const { sessions, projects, projectContext } = g.core;
		const { id } = projects.create({ name: "Garden" });
		const note = projects.save(id, { body: "Rose garden.", title: "Reference", kind: "file" }).items[0]!;
		const first = await start(g, "alphamain", id, "Flowers");
		await run(g, first.id, "Which plants?", "Plant roses.");
		const second = await start(g, "alphamain", id);
		const read = g.core.chatIndex.words.bind(g.core.chatIndex);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		g.core.chatIndex.words = async (sid) => {
			entered.resolve();
			await release.promise;
			return read(sid);
		};
		const pending = projectContext.ask(sessions.require(second.id), { action: "search", query: "rose" });
		await entered.promise;
		sessions.assign(first.id, { projectPrivate: true });
		projects.remove(id, note.id);
		release.resolve();
		assert.equal((await pending).text, "No matches on this page.");
	} finally {
		await n.close();
	}
});

test("moving an existing chat adds scoped tools, older matches stay readable, removal restores the profile's tools", async () => {
	const n = await gateways(["alpha"], { profiles: [{ name: "main", default: true, tools: [], approvals: { mode: "ask" } }] });
	const g = n.list[0]!;
	try {
		const { sessions, projects, engine } = g.core;
		const { id } = projects.create({ name: "Workshop" });
		const older = await start(g, "main", id, "Original plan");
		await run(g, older.id, "Hardwood dowels" + ".".repeat(12_010), "Agreed.");
		// Chats created in the same clock tick can otherwise sort by random id.
		g.core.db.run("UPDATE sessions SET last_active = last_active - 60 WHERE id = ?", older.id);
		for (let i = 0; i < 20; i++) await sessions.create("main", { projectId: id, title: `Planning ${i}` });
		const draft = await start(g, "main");
		const conv = sessions.require(draft.id).conversation_id;
		assert.ok(!(await engine.agentModel(conv)).tools.includes("project_search"));
		await g.api(`PATCH /sessions/${draft.id}`, { projectId: id });
		const turn = await run(g, draft.id, "Which material?", "Hardwood", [
			["project_search", { query: "dowels" }],
			["project_search", { query: "dowels", page: 2 }],
			["project_read", { id: older.id, page: 2 }],
		]);
		assert.match(turn.prompt, /nhermes:\/\/chat\/ID/);
		assert.match(turn.results[0]!, /Continue with project_search page 2/);
		assert.match(turn.results[1]!, /Original plan.*page 2/);
		assert.match(turn.results[2]!, /Hardwood dowels/);
		assert.deepEqual(g.core.approvals.allPending(), []);
		await g.api(`PATCH /sessions/${draft.id}`, { projectId: null });
		const next = await run(g, draft.id, "Anything else?", "OK");
		const update = JSON.parse(next.prompt);
		assert.doesNotMatch(JSON.stringify(update.sections), /Workshop|project_search/);
		assert.deepEqual(update.toolsRemoved.map((tool: { name: string }) => tool.name).sort(), ["project_read", "project_search"]);
		const restored = (await engine.agentModel(conv)).tools;
		assert.ok(!restored.includes("project_read") && !restored.includes("project_search"));
	} finally {
		await n.close();
	}
});
