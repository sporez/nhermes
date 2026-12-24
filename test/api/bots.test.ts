// Persistent bots on the client API: create from a profile, its one chat as an ordinary session, reflect now, opportunities with evidence that names
// the chat, owner feedback, cycles and activity, pause and resume, delete; every change reaches owner sockets; a
// network member cannot reach them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { startServer } from "../../src/server.ts";
import { collect, fauxModels, tempDir, testCore } from "../helpers.ts";
import { ApiSocketClient, http } from "./client.ts";

type Bot = { id: string; name: string; profileId: string; state: string; statusText: string; enabled: boolean; chatId: string | null; unread: number; reachOut: boolean; mcpServers: { name: string }[]; nextLook: { at: number; reason: string; rest: boolean } | null; openOpportunities: number; sources: { kind: string; profileIds: string[] }[]; appearance: { hue: number; shape: number; eyes: string }; intervalMinutes: number; nextRunAt: number | null; usage24h: { inputTokens: number; cycles: number } };
type Opportunity = { id: string; title: string; status: string; priority: string; evidence: { ref: string; sessionId: string | null; quote: string; at: number }[]; feedback: { rating: string; note: string } | null };

test("bots over the API: create, reflect now, opportunities and feedback, history, pause, delete, live events", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models, botTickMs: 0 });
	const server = await startServer(core, { host: "127.0.0.1", port: 0, federationPort: null });
	const app = await ApiSocketClient.connect(server.port);
	const api = http(server.port);
	try {
		const hello = await api<{ features: string[] }>("GET /");
		assert.ok(hello.features.includes("bots") && hello.features.includes("bots.mcp"));
		const given = await api<{ items: unknown[]; builtin: { name: string; label: string; outside: boolean; readable: string[]; writable: string[] }[] }>("GET /bot-servers");
		assert.deepEqual(given.items, []);
		const files = given.builtin.find((b) => b.name === "files")!;
		assert.deepEqual([files.outside, files.readable, files.writable], [false, ["read"], ["write", "edit"]]);
		assert.deepEqual(given.builtin.find((b) => b.name === "shell")!.outside, true);
		const s = await core.sessions.create("main");
		const ev = collect(core.hub, s.id);
		faux.setResponses([fauxAssistantMessage([fauxText("Your passport expires in March.")])]);
		await core.sessions.submit(s.id, "When does my passport expire? I need it for the June trip.");
		await ev.until((e) => e.type === "run.finished");

		await assert.rejects(api("POST /bots", { profileId: "nobody", name: "X" }), (e: { code: string }) => e.code === "invalid_params");
		await assert.rejects(api("POST /bots", { profileId: "main" }), (e: { code: string }) => e.code === "invalid_params");
		const { bot } = await api<{ bot: Bot }>("POST /bots", { profileId: "main", name: "Pip", role: "Personal assistant", focus: "Travel and paperwork", intervalMinutes: 30 });
		assert.equal(bot.profileId, "main");
		assert.deepEqual(bot.sources, [{ kind: "chats", profileIds: ["main"] }]);
		assert.equal(bot.intervalMinutes, 30);
		assert.deepEqual([bot.mcpServers, bot.nextLook], [[], null]);
		core.bots.lookAgain(bot.id, { at: 4_000_000_000, reason: "The sale ends." });
		assert.deepEqual((await api<{ bot: Bot }>(`GET /bots/${bot.id}`)).bot.nextLook, { at: 4_000_000_000_000, reason: "The sale ends.", rest: false }, "with `rest`, which installed apps cannot do without");
		core.bots.cancelLook(bot.id, 4_000_000_000);
		await assert.rejects(api(`PATCH /bots/${bot.id}`, { mcpServers: [{ name: "nope" }] }), (e: { code: string }) => e.code === "invalid_params");
		assert.deepEqual((await api<{ bot: Bot }>(`PATCH /bots/${bot.id}`, { mcpServers: [] })).bot.mcpServers, []);
		// What it may change: nothing until the owner says so, field by field.
		const before = await api<{ bot: Bot & Record<string, unknown> }>(`GET /bots/${bot.id}`);
		assert.deepEqual([before.bot.canWrite, before.bot.backgroundWrite, before.bot.builtinTools, before.bot.wakeLimit], [false, false, [], 5]);
		await assert.rejects(api(`PATCH /bots/${bot.id}`, { builtinTools: [{ name: "web" }] }), (e: { code: string }) => e.code === "invalid_params");
		await assert.rejects(api(`PATCH /bots/${bot.id}`, { wakeLimit: 21 }), (e: { code: string }) => e.code === "invalid_params");
		const set = await api<{ bot: Bot & Record<string, unknown> }>(`PATCH /bots/${bot.id}`, { canWrite: true, wakeLimit: 8, builtinTools: [{ name: "files", write: true }, { name: "web", allowOutside: true }] });
		assert.deepEqual([set.bot.canWrite, set.bot.backgroundWrite, set.bot.builtinTools, set.bot.wakeLimit], [true, false, [{ name: "files", write: true }, { name: "web", write: false }], 8]);
		await api(`PATCH /bots/${bot.id}`, { canWrite: false, builtinTools: [] });
		assert.ok(bot.appearance.hue >= 0 && bot.appearance.hue < 360);
		assert.equal((await app.waitEvent((e) => e.event === "bot.updated" && (e.data.bot as Bot).id === bot.id)).event, "bot.updated");
		assert.deepEqual((await api<{ items: Bot[] }>("GET /bots")).items.map((b) => b.name), ["Pip"]);

		const row = (await core.sessions.rows(s.id)).find((r) => r.role === "user")!;
		// Its chat is a session of its own kind, which no chat list has.
		assert.ok(bot.chatId);
		const { session } = await api<{ session: { id: string; kind: string; botId: string; title: string } }>(`POST /bots/${bot.id}/chat`);
		assert.deepEqual([session.id, session.kind, session.botId, session.title], [bot.chatId, "bot", bot.id, "Pip"]);
		assert.ok(!(await api<{ items: { id: string }[] }>("GET /sessions")).items.some((x) => x.id === bot.chatId));
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("add_opportunity", { title: "Renew passport before the June trip", description: "It expires in March.", relevance: "Needed for travel.", nextAction: "Book a renewal appointment.", priority: "high", evidence: [{ ref: `chat:${s.id}#${row.row_id}`, quote: "I need it for the June trip" }] })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("The owner travels in June and the passport may run out first.")]),
		]);
		const { bot: running } = await api<{ bot: Bot }>("POST /bots/" + bot.id + "/reflect");
		assert.equal(running.state, "observing");
		await core.bots.idle();
		const after = await app.waitEvent((e) => e.event === "bot.updated" && (e.data.bot as Bot).openOpportunities === 1 && (e.data.bot as Bot).state === "sleeping");
		assert.equal((after.data.bot as Bot).state, "sleeping");

		const { items: open } = await api<{ items: Opportunity[] }>(`GET /bots/${bot.id}/opportunities`);
		assert.equal(open.length, 1);
		assert.equal(open[0]!.title, "Renew passport before the June trip");
		assert.deepEqual(open[0]!.evidence.map((e) => [e.sessionId, e.quote]), [[s.id, "I need it for the June trip"]]);
		const { opportunity } = await api<{ opportunity: Opportunity }>(`PATCH /bots/${bot.id}/opportunities/${open[0]!.id}`, { feedback: "useful", note: "Good catch" });
		assert.equal(opportunity.status, "active");
		assert.deepEqual([opportunity.feedback?.rating, opportunity.feedback?.note], ["useful", "Good catch"]);
		await assert.rejects(api(`PATCH /bots/${bot.id}/opportunities/${open[0]!.id}`, { status: "deleted" }), (e: { code: string }) => e.code === "invalid_params");
		await assert.rejects(api(`PATCH /bots/${bot.id}/opportunities/op-nope`, { status: "dismissed" }), (e: { code: string }) => e.code === "not_found");
		await api(`PATCH /bots/${bot.id}/opportunities/${open[0]!.id}`, { status: "dismissed" });
		assert.equal((await api<{ items: Opportunity[] }>(`GET /bots/${bot.id}/opportunities?status=closed`)).items[0]?.status, "dismissed");

		// Talking to it: it shows something from its list as a card.
		faux.setResponses([fauxAssistantMessage([fauxToolCall("show_opportunity", { id: open[0]!.id })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("Your passport.")])]);
		await app.call("sessions.subscribe", { id: bot.chatId });
		await api(`POST /sessions/${bot.chatId}/submit`, { text: "What have you got?" });
		const shown = await app.waitEvent((e) => e.event === "item.finished" && e.sessionId === bot.chatId && (e.data.item as { type: string }).type === "card");
		assert.deepEqual((({ kind, data }) => [kind, data.opportunityId])(shown.data.item as { kind: string; data: { opportunityId: string } }), ["opportunity", open[0]!.id]);
		await app.waitEvent((e) => e.event === "turn.finished" && e.sessionId === bot.chatId);
		assert.equal((await api<{ bot: Bot }>(`POST /bots/${bot.id}/seen`)).bot.unread, 0);

		const cycles = await api<{ items: { trigger: string; status: string; created: number; summary: string }[]; nextCursor: string | null }>(`GET /bots/${bot.id}/cycles`);
		assert.deepEqual(cycles.items.map((c) => [c.trigger, c.status, c.created]), [["manual", "ok", 1]]);
		assert.match(cycles.items[0]!.summary, /June/);
		const activity = await api<{ items: { kind: string; text: string }[] }>(`GET /bots/${bot.id}/activity?limit=2`);
		assert.equal(activity.items.length, 2);
		assert.equal(activity.items[0]!.kind, "opportunity.closed");

		const { bot: paused } = await api<{ bot: Bot }>(`PATCH /bots/${bot.id}`, { enabled: false, name: "Pipkin", reachOut: false });
		assert.deepEqual([paused.state, paused.enabled, paused.name, paused.nextRunAt, paused.reachOut], ["paused", false, "Pipkin", null, false]);
		await assert.rejects(api(`PATCH /bots/${bot.id}`, { sources: [{ kind: "email" }] }), (e: { code: string }) => e.code === "invalid_params");
		await api(`DELETE /bots/${bot.id}`);
		await app.waitEvent((e) => e.event === "bot.deleted" && e.data.id === bot.id);
		await assert.rejects(api(`GET /bots/${bot.id}`), (e: { code: string }) => e.code === "not_found");
	} finally {
		app.close();
		await server.close();
		await core.close();
		await cleanup();
	}
});
