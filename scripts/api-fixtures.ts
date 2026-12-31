// Records real answers and event streams of the client API (docs/API.md) for a client's contract tests, from
// two throwaway gateways in one network with a scripted model: no keys, no network beyond 127.0.0.1, nothing
// kept. Usage: node scripts/api-fixtures.ts <output folder>. One JSON file per answer, and `events.jsonl` with
// the socket frames of a turn that streams, reasons, calls a tool, asks for an approval and finishes;
// `events-card.jsonl` is a turn that reads a list and shows it as a card; `turns-card.json` holds that turn and
// eight more in the same chat: a card the profile built (`list`), a scheduler result shown (`schedule_list`), a `chart`,
// an `html` card, an `image` card (a screenshot, kept as an attachment), a `space` card (a space to watch,
// whose view `space-view.json` is; the space is a stand-in, its viewer never opened; `spaces.json` lists the
// profile's open spaces and `event-spaces-changed.json` is the event the chat got when it opened), a `weather`
// card and an `email` card the profile built;
// `events-question.jsonl` and `turns-question.json` a turn that asks the owner a question and carries on with
// the answer (`approvals-question.json`, `subscribe-question.json` while it waits), and `submit-answered.json` a
// typed reply taken as a question's answer. Secret requests: `approvals-secret-site.json` (a login for a site) and
// `approvals-secret-command.json` (a command, with a warning) while they wait, `subscribe-secret.json` the chat's snapshot with one,
// `approvals-secret-space.json` (a login for a site in a space's browser, with its notice),
// `secret-incomplete.json` an answer with a field missing, `events-secret.jsonl` and `turns-secret.json` the turn: the first filled
// in, the second declined. Wake-ups: `turns-wake.json` (a turn a wake-up started, `user.from`
// `wake`), `session-wakeup.json` and `event-session-wakeup.json` (a chat with one pending) and `wakeup-cancel.json`; one that
// waits for an MCP server's event, pending in `session-wakeup-event.json` and fired by it in `turns-wake-event.json`. Compaction:
// `events-compact.jsonl` (`/compact` on an idle chat: begun, its turn, over) and `turns-compact.json` (the last turn).
// Provider sign-ins, from a third gateway with fake providers:
// `logins.json` (signed in with an expiry, a key, not signed in, a last failure, one open sign-in, a
// key-only provider that names its key, and Neuralwatt, which a profile is on and which is not on the gateway while
// its key is unset),
// `login-device.json`, `login-prompt.json` (a choice), `login-paste.json` (a link and a pasted address),
// `login-done.json`, `event-logins-changed.json`, `profile-signin.json` (a profile whose provider needs signing in),
// `profile-needs-key.json` (one whose provider only takes a key) and `profile-provider-gone.json` (one on a provider the
// gateway does not have).
// MCP servers that sign in with OAuth, from a fourth gateway with fake OAuth servers: `mcp-servers.json` (one
// signed in with its tools, one that needs a sign-in), `mcp-server-signing-in.json` (`auth.open` while a sign-in
// is open), `mcp-sign-in-start.json`, `mcp-sign-in-link.json` (the link and the prompt for a pasted address),
// `mcp-sign-in-done.json`, `mcp-sign-in-conflict.json` (a second start: the error with the open id),
// `mcp-server.json` (one server in full, signed in), `event-mcp-changed.json` and `mcp-sign-out.json`.
// MCP servers shared between machines, from zeta (which runs `cal` and shares it with eta) and eta: `mcp-shared-home.json`
// (the home's server with `share`), `mcp-shared-update.json` (`share` changed in memory, with a name that is no machine, so
// `unknownShare`; the shape `mcp.update` answers with), `mcp-shared-list.json` (eta's list with the shared entry and its `home`, `collisions`),
// `mcp-shared-list-profile.json` (the same with `profileId` of eta's profile: `enabledForProfile`), `mcp-shared-server.json` (`mcp.get`
// of it, with its tools), `mcp-shared-set-for-profile.json`, `mcp-shared-refused.json` (a change made on eta: `conflict`
// with `details.home`), `mcp-shared-from-home.json` (zeta reading eta's list through eta's profile) and
// `mcp-shared-offline.json` (the entry while its home does not answer).
// Persistent bots: `bot-create.json`, `bot-reflect.json` (a cycle starting), `event-bot-updated.json` (it found one),
// `bot-opportunities.json` (with evidence naming the chat), `bot-opportunity-update.json` (marked useful),
// `bot-opportunity-not-useful.json` (marked not useful, which closes it), `bot-cycles.json`,
// `bot-activity.json`, `bot-resumed.json` and `bots.json`; `bot-servers.json` (the MCP servers a bot can be given: an own
// one and one another machine shares) and `bot-with-server.json` (one that has one, and set itself a look); its chat: `bot-chat.json` (the session), `bot-unread.json` (it wrote
// first and that is not seen yet), `turns-bot.json` (that, then an answer with an `opportunity` and a `handoff` card), `bot-seen.json`.
// Room thread snapshot and older display page: `room-history.json`, `room-older.json`.
// Projects: `projects.json` (instructions and a shared note), `session-project.json` (assigned chat).
// Quick chats: `session-quick.json` (not kept, memory off), `session-kept.json` (that chat kept) and
// `sessions-quick.json` (the list filtered by `source: "quick"`).
// One handed-over task stopped: `task-stop.json`, and `turns-task-stopped.json` (the call failed, its notice, the run going on).
// Suggested replies: `session-suggestion.json` (one for the finished turn of `turns.json`).
// Memory: `memory-spaces.json`, `memory.json` (a profile's items, pinned first), `memory-search.json`,
// `memory-item.json` (one added), `memory-shared.json` (a shared space's) and `memory-delete.json`; `memory-bot.json` (a bot's
// own), `memory-from-bot.json` (its profile's, with one the bot saved there) and `memory-moved.json` (that one moved to the bot).
// Network, from alpha with beta: `network.json`, `network-update.json` (a switch turned on),
// `network-software-update.json` (every machine being updated), `-none`, `-waiting` (for one that is off) and `-stopped` (one failed),
// `network-invite.json` (its code replaced by a stand-in), `network-preview.json` (gamma looking at alpha's
// code) and `network-offline.json` (beta switched off). Keys: `keys.json`, `key-set.json` (set here and on
// beta), `key-send-refused.json` (beta not accepting keys), `key-send.json` (one machine unknown),
// `key-set-member.json` (set on beta only), `error-key-member-refused.json` (that refused), `key-hint.json`,
// `key-set-profiles.json` (the profiles and bots that may use a key, and its sites) and `approvals-key.json` (a profile's card for a key it lacks,
// with `allowLabel`). Every profile's spaces: `spaces-all.json`, `spaces-all-view.json` and `spaces-close.json`;
// permission reviews: `reviews.json`. Upkeep, from a gateway running from files on disk with a throwaway
// checkout: `gateway-connect.json`, `gateway-token.json`, `gateway-new-token.json` (the token replaced by a
// stand-in), `gateway-token-pending.json` (one waiting for the restart), `gateway-reload.json`,
// `software-previous.json`, `action-rollback.json` (running) and `action-rollback-done.json`; Pi updates: `pi.json`
// (a newer Pi is out: the red dot and the banner) and `pi-dismissed.json` (that release dismissed).
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-durable";
import { createCore } from "../src/app.ts";
import { DEFAULT_TOOL_GROUPS } from "../src/core/profiles.ts";
import { cardableLine, cardHandle, pictureLine } from "../src/core/cards.ts";
import { loadConfig } from "../src/config.ts";
import { checkSecretAsk, SPACE_NOTICE } from "../src/core/secret-requests.ts";
import { updateAllJson } from "../src/api/shapes/network.ts";
import { encodeInvite } from "../src/federation/members.ts";
import type { MachineState } from "../src/federation/update-all.ts";
import { setLogLevel } from "../src/log.ts";
import { startServer } from "../src/server.ts";
import type { CuaRun } from "../src/spaces/cua.ts";
import { ApiSocketClient, http } from "../test/api/client.ts";
import { fakeLogins } from "../test/api/fake-logins.ts";
import { mcpServerConfig, pngBytes, TOKEN, tempDir, testConfig } from "../test/helpers.ts";
import { FakeMcpServer } from "../test/mcp/server.ts";
import { FakeOAuthServer } from "../test/mcp/oauth-server.ts";

const out = resolve(process.argv[2] ?? "");
if (!process.argv[2]) {
	console.error("usage: node scripts/api-fixtures.ts <output folder>");
	process.exit(2);
}
mkdirSync(out, { recursive: true });
setLogLevel("error");
// A key in the shell that runs this must not show up in a fixture, even by its last characters.
for (const name of Object.keys(process.env)) if (/(KEY|TOKEN|SECRET)/i.test(name)) delete process.env[name];
const save = (name: string, value: unknown) => writeFileSync(join(out, name), `${JSON.stringify(value, null, 2)}\n`);

// A tool that keeps structured data beside its text, as an MCP server's structuredContent arrives, and offers it as a card.
const reminders = defineTool({
	name: "mcp__bridge__reminders_list",
	description: "Lists reminders",
	parameters: Type.Object({ list: Type.String() }),
	replay: "safe",
	execute: async (_args, api) => ({
		output: [{ type: "text", text: `2 reminders\n\n${cardableLine(api.callId, "Reminders")}` }],
		details: { structured: { reminders: [{ id: "r1", title: "Milk", completed: false }, { id: "r2", title: "Eggs", completed: false }] } },
	}),
});

// A tool that returns a picture, and offers it to be shown.
const screenshot = defineTool({
	name: "desktop_screenshot",
	description: "Takes a screenshot",
	parameters: Type.Object({}),
	replay: "safe",
	execute: async (_args, api) => ({ output: [{ type: "text", text: `Desktop 64x48.\n\n${pictureLine(api.callId)}` }, { type: "image", data: pngBytes(64, 48).toString("base64"), mimeType: "image/png" }] }),
});

// A cua that keeps sandboxes in memory, for one space to watch; its viewer is a documentation address.
const boxes = new Set<string>();
const cua: CuaRun = async (args) => {
	if (args[1] === "create") boxes.add(args[args.indexOf("--name") + 1]!);
	if (args[1] === "rm") boxes.delete(args.at(-1)!);
	if (args[1] === "ls") return { code: 0, stdout: JSON.stringify([...boxes].map((name) => ({ name }))), stderr: "" };
	if (args[1] === "view") return { code: 0, stdout: JSON.stringify({ url: "http://127.0.0.1:32773/viewer/#ticket=fixture-ticket&clipboard=0", expires_at_unix: 1793125639 }), stderr: "" };
	return { code: 0, stdout: "{}", stderr: "" };
};

const { dir, cleanup } = await tempDir();

/**
 * A gateway as installed (config.yaml and secrets.env on disk) whose software is a throwaway checkout with a
 * newer commit upstream, so rolling back moves only that. Nothing restarts it.
 */
async function upkeep(): Promise<void> {
	const d = join(dir, "delta");
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=nHermes", "-c", "user.email=nhermes@example.com", ...args], { cwd, stdio: "pipe" });
	const origin = join(d, "origin.git");
	const dev = join(d, "dev");
	const code = join(d, "code");
	mkdirSync(dev, { recursive: true });
	const commit = (text: string, message: string) => {
		writeFileSync(join(dev, "README.md"), text);
		git(dev, "add", "README.md");
		git(dev, "commit", "-q", "-m", message);
		git(dev, "push", "-q", "origin", "main");
	};
	git(d, "init", "-q", "--bare", "-b", "main", origin);
	git(dev, "init", "-q", "-b", "main");
	git(dev, "remote", "add", "origin", origin);
	commit("one", "feat: the first version");
	git(d, "clone", "-q", origin, code);
	commit("two", "feat: a newer version");

	const configPath = join(d, "config.yaml");
	const yaml = (profiles: string, extra = "") => `server:\n  host: 127.0.0.1\n  port: 9119\nnode:\n  name: delta\n  url: http://delta.example.com:9119\ndataDir: data\npi:\n  authPath: auth.json\n  modelsPath: models.json\nspaces:\n  cua: ./no-such-cua\ndefaults:\n  model: faux/faux-1\n${extra}profiles:\n${profiles}`;
	writeFileSync(configPath, yaml("  - name: main\n    default: true\n"));
	writeFileSync(join(d, "secrets.env"), `NHERMES_TOKEN=${TOKEN}\n`);
	mkdirSync(join(d, "data"));
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	// npm, as a stand-in: Pi 99.1.0 is out, so the gateway's own Pi is behind it.
	const piFetch = async () => ({ "dist-tags": { latest: "99.1.0" }, versions: { "99.1.0": {} } });
	const core = await createCore(loadConfig(configPath), { models, updates: { codeDir: code, installPackages: () => {}, restart: () => {}, managed: true }, piUpdates: { fetchJson: piFetch, codeDir: resolve(import.meta.dirname, "..") } });
	const server = await startServer(core, { host: "127.0.0.1", port: 0, federationPort: null });
	const api = http(server.port);
	try {
		save("gateway-connect.json", await api("GET /gateway/connect"));
		save("gateway-token.json", await api("POST /gateway/token"));
		const made = await api<{ token: string }>("POST /gateway/token/new");
		save("gateway-new-token.json", { ...made, token: "fixture-new-token-0123456789abcd" });
		save("gateway-token-pending.json", await api("POST /gateway/token"));
		writeFileSync(configPath, yaml("  - name: main\n    default: true\n    description: The everyday profile\n  - name: helper\n", "timezone: Europe/Lisbon\n"));
		save("gateway-reload.json", await api("POST /gateway/reload"));
		await api("POST /actions", { kind: "check" });
		await api("POST /actions", { kind: "update" });
		save("software-previous.json", await api("GET /software"));
		const back = await api<{ action: { id: string } }>("POST /actions", { kind: "rollback" });
		save("action-rollback.json", back);
		// As the restarted gateway finds it: begun by an earlier process.
		core.db.run("UPDATE settings SET value = json_set(value, '$.boot', 'earlier') WHERE key = ?", `actions.run.${back.action.id}`);
		save("action-rollback-done.json", await api(`GET /actions/${back.action.id}`));
		save("pi.json", await api("POST /pi/check"));
		save("pi-dismissed.json", await api("POST /pi/dismiss", { version: "99.1.0" }));
	} finally {
		await server.close();
		await core.close();
	}
}
const gateway = async (name: string, profiles: Parameters<typeof testConfig>[1], extra: Parameters<typeof testConfig>[2] = {}) => {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", reasoning: true }, { id: "faux-2" }], tokensPerSecond: 400 });
	const models = createModels();
	models.setProvider(faux.provider);
	// Fake sign-in providers, which also say the faux provider is set up (so its profiles carry no `signIn`).
	const fake = fakeLogins(models);
	const d = join(dir, name);
	const config = testConfig(d, profiles, { node: { name }, ...extra });
	// wake_me reads a clock 9.8 s behind, so a "10s" wake-up fires at once.
	const core = await createCore(config, { models: fake.models, renderPdf: async () => [pngBytes(10, 14)], spaces: { run: cua }, features: () => [{ groups: new Map([["reminders", [reminders, screenshot]]]) }], wakeClock: () => Date.now() - 9_800, wakePollMs: 50 });
	const server = await startServer(core, { host: "127.0.0.1", port: 0 });
	return { core, server, config, faux, fake, api: http(server.port) };
};

const a = await gateway("alpha", [
	{ name: "main", displayName: "Main", default: true, description: "The everyday profile", instructions: "You are the main test profile.", tools: [...DEFAULT_TOOL_GROUPS, "reminders", "spaces"], sharedMemory: ["house"] },
	{ name: "ops", displayName: "Ops", description: "Runs the servers", instructions: "You are the ops test profile.", tools: [...DEFAULT_TOOL_GROUPS, "gateway"], sharedMemory: ["house"] },
]);
const b = await gateway("beta", [{ name: "nasbot", displayName: "Nasbot", default: true, description: "Runs on the NAS" }]);
// Its own gateway, so the profile that needs a sign-in appears only in the sign-in fixtures.
const c = await gateway("gamma", [
	{ name: "main", displayName: "Main", default: true },
	{ name: "coder", displayName: "Coder", description: "Writes code", model: "dev/dev-1" },
	{ name: "writer", displayName: "Writer", description: "Writes prose", model: "keyonly/k-1" },
	{ name: "drifter", displayName: "Drifter", description: "On a provider that is gone", model: "gone/g-1" },
	{ name: "watts", displayName: "Watts", description: "Waits for a key", model: "neuralwatt/some-model" },
]);
// Its own gateway, with two MCP servers that sign in with OAuth (fake authorization servers on 127.0.0.1).
const pay = await FakeOAuthServer.start([{ name: "search", description: "Search the web", annotations: { readOnlyHint: true } }, { name: "buy", description: "Pay for a result" }]);
const maps = await FakeOAuthServer.start([{ name: "route", description: "Plan a route" }]);
const d = await gateway("epsilon", [{ name: "main", displayName: "Main", default: true, tools: [...DEFAULT_TOOL_GROUPS, "mcp:pay"] }], { mcp: { servers: [mcpServerConfig("pay", pay.url, { auth: { type: "oauth" }, description: "Pay-per-call search" }), mcpServerConfig("maps", maps.url, { auth: { type: "oauth", scope: "routes" } })] } });
// Two more, for a server one of them runs and shares with the other.
const cal = await FakeMcpServer.start([{ name: "list_events", description: "List the calendar's events" }, { name: "add_event", description: "Add an event" }]);
cal.eventTypes = [{ name: "calendar.changed", description: "Someone changed the calendar." }];
const zeta = await gateway("zeta", [{ name: "main", displayName: "Main", default: true }], { mcp: { servers: [mcpServerConfig("cal", cal.url, { description: "The family calendar", share: ["eta"], tools: { include: ["*"], exclude: [], readOnly: ["list_*"] } })] } });
const eta = await gateway("eta", [{ name: "main", displayName: "Main", default: true }, { name: "kiosk", displayName: "Kiosk" }]);
try {
	const { code } = a.core.members.invite();
	await b.core.members.join(code);
	await a.core.roster.sync();
	const app = await ApiSocketClient.connect(a.server.port);

	save("hello.json", await a.api("GET /"));
	save("profiles.json", await a.api("GET /profiles"));
	save("models.json", await a.api("GET /models", { profileId: "main" }));

	// A turn that reasons, calls a tool that asks for approval, and answers. Smart mode with no review key asks
	// the owner about a change; the other fixtures run in the tests' YOLO default. Its model labels its messages as an
	// OpenAI model does (Pi keeps the label in the text's signature), so its reply parts carry `phase`; others' do not.
	const phased = (text: string, phase: string) => ({ ...fauxText(text), textSignature: JSON.stringify({ v: 1, id: `msg_${phase}`, phase }) });
	a.core.config.defaults.approvals = "smart";
	const { session } = await app.call<{ session: { id: string } }>("sessions.create", { profileId: "main" });
	save("session-create.json", { session });
	await app.call("sessions.subscribe", { id: session.id });
	a.faux.setResponses([
		fauxAssistantMessage([fauxThinking("The owner wants the temp folder cleaned."), phased("Cleaning it now.", "commentary"), fauxToolCall("bash", { command: "mkdir tidy; echo cleaned" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([phased("Done: the **temp folder** is clean.", "final_answer")]),
	]);
	const png = pngBytes(12, 12);
	const up = await fetch(`http://127.0.0.1:${a.server.port}/api/v1/sessions/${session.id}/attachments`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-filename": "screen.png" }, body: new Uint8Array(png) });
	const uploaded = (await up.json()) as { attachment: { id: string } };
	save("attachment-upload.json", uploaded);
	await app.call("sessions.submit", { id: session.id, content: [{ type: "text", text: "Clean the temp folder" }, { type: "attachment", id: uploaded.attachment.id }], requestId: "fixture-1" });
	const ask = await app.waitEvent("approval.requested", 10000);
	save("approvals.json", await a.api("GET /approvals"));
	// While the tool is paused, exercise both modes and an edit without starting another turn.
	const waiting = { id: session.id, requestId: "fixture-waiting" };
	await app.call("sessions.submit", { ...waiting, text: "Review it" });
	save("waiting-steer.json", await app.call("sessions.updateWaiting", { ...waiting, action: "steer" }));
	save("waiting-queue.json", await app.call("sessions.updateWaiting", { ...waiting, action: "queue" }));
	await app.call("sessions.updateWaiting", { ...waiting, action: "edit", text: "Review the notes" });
	save("waiting.json", (await app.call<{ waiting: unknown[] }>("sessions.subscribe", { id: session.id })).waiting);
	save("waiting-delete.json", await app.call("sessions.updateWaiting", { ...waiting, action: "delete" }));
	await app.call("approvals.answer", { id: (ask.data.approval as { id: string }).id, choice: "once" });
	await app.waitEvent((e) => e.event === "turn.finished" && e.sessionId === session.id, 15000);
	a.core.config.defaults.approvals = "yolo";
	writeFileSync(join(out, "events.jsonl"), `${app.events.map((e) => JSON.stringify(e)).join("\n")}\n`);
	save("turns.json", await a.api(`GET /sessions/${session.id}/turns`));
	save("subscribe.json", await app.call("sessions.subscribe", { id: session.id }));
	save("sessions.json", await a.api("GET /sessions", { profileId: "main" }));
	save("session.json", await a.api(`GET /sessions/${session.id}`));
	save("session-usage.json", await a.api(`GET /sessions/${session.id}/usage`));
	save("session-context.json", await a.api(`GET /sessions/${session.id}/context`));
	a.core.config.replySuggestions.enabled = true;
	a.faux.setResponses([fauxAssistantMessage([fauxText("Check whether anything else is filling the disk")])]);
	save("session-suggestion.json", await a.api(`POST /sessions/${session.id}/suggestion`));
	a.core.config.replySuggestions.enabled = false;
	save("commands.json", await a.api(`GET /sessions/${session.id}/commands`));
	save("command-usage.json", await a.api(`POST /sessions/${session.id}/commands`, { name: "usage" }));
	save("session-update.json", await a.api(`PATCH /sessions/${session.id}`, { title: "Temp cleanup", pinned: true, model: "faux/faux-2", thinking: "low", fast: true }));
	try {
		await a.api("GET /sessions/nope");
	} catch (error) {
		save("error-session-not-found.json", { error: { code: (error as { code: string }).code, message: (error as Error).message } });
	}

	// A turn that shows a card: the profile reads a list, then answers and shows it in the same message.
	const { session: cardChat } = await app.call<{ session: { id: string } }>("sessions.create", { profileId: "main" });
	await app.call("sessions.subscribe", { id: cardChat.id });
	const handle = cardHandle("call_reminders");
	const nothing = fauxAssistantMessage([]); // it has nothing to add after the card
	a.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("mcp__bridge__reminders_list", { list: "Groceries" }, { id: "call_reminders" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Two things to buy."), fauxToolCall("show", { from: handle, caption: "Groceries: 2 reminders" }, { id: "call_show" })], { stopReason: "toolUse" }),
		nothing,
	]);
	const before = app.events.length;
	await app.call("sessions.submit", { id: cardChat.id, content: [{ type: "text", text: "What's on my grocery list?" }], requestId: "fixture-2" });
	await app.waitEvent((e) => e.event === "turn.finished" && e.sessionId === cardChat.id, 15000);
	writeFileSync(join(out, "events-card.jsonl"), `${app.events.slice(before).filter((e) => e.sessionId === cardChat.id).map((e) => JSON.stringify(e)).join("\n")}\n`);

	// More turns in the same chat: a card the profile builds, a scheduler result shown, a chart, an html card, a picture,
	// a space, a weather card and an email.
	const finishedTurns = () => app.events.filter((e) => e.event === "turn.finished" && e.sessionId === cardChat.id).length;
	const turn = async (text: string, requestId: string, responses: ReturnType<typeof fauxAssistantMessage>[]) => {
		a.faux.setResponses([...responses, nothing]);
		const n = finishedTurns();
		await app.call("sessions.submit", { id: cardChat.id, content: [{ type: "text", text }], requestId });
		await app.waitEvent((e) => e.event === "turn.finished" && e.sessionId === cardChat.id && finishedTurns() > n, 15000);
	};
	const shows = (text: string, card: unknown, caption: string) => fauxAssistantMessage([fauxText(text), fauxToolCall("show", { card, caption } as never, { id: "call_show" })], { stopReason: "toolUse" });
	await turn("What should I pack?", "fixture-2a", [
		shows("Here is a packing list.", { kind: "list", title: "Packing", items: [{ title: "Passport", done: true }, { title: "Charger", detail: "USB-C" }, { title: "Guidebook", url: "https://example.com/guide" }] }, "Packing: 3 items"),
	]);
	const brief = a.core.scheduler.create({ name: "Morning brief", prompt: "Summarize the news", schedule: "0 7 * * 1-5", profile: "main" });
	await turn("What are my scheduled tasks?", "fixture-2b", [
		fauxAssistantMessage([fauxToolCall("schedule_list", {}, { id: "call_sched" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("One task."), fauxToolCall("show", { from: cardHandle("call_sched"), caption: "Scheduled: 1 task" }, { id: "call_show" })], { stopReason: "toolUse" }),
	]);
	a.core.scheduler.delete(brief.id); // so jobs.json below stays the one task it is about
	await turn("Chart my sales", "fixture-2c", [
		shows("Sales rose.", { kind: "chart", title: "Sales", type: "line", x: { kind: "date", label: "Day" }, y: { label: "Revenue", unit: "USD" }, series: [{ name: "2026", points: [{ x: "2026-10-01", y: 120 }, { x: "2026-10-02", y: 150.5 }, { x: "2026-10-03", y: 140 }] }] }, "Sales, 3 days"),
	]);
	await turn("Draw how a request flows", "fixture-2d", [
		shows("The flow, left to right.", { kind: "html", title: "Request flow", aspect: 2.5, html: '<style>.n{fill:var(--nh-surface);stroke:var(--nh-stroke)}text{fill:var(--nh-text);font-size:12px}</style><svg viewBox="0 0 200 80" width="100%"><rect class="n" x="5" y="25" width="70" height="30" rx="6"/><text x="22" y="44">Client</text><rect class="n" x="125" y="25" width="70" height="30" rx="6"/><text x="138" y="44">Gateway</text><path d="M75 40H125" stroke="var(--nh-accent)" fill="none"/></svg><script>stolen()</script>' }, "Request flow"),
	]);
	await turn("Show me the screen", "fixture-2e", [
		fauxAssistantMessage([fauxToolCall("desktop_screenshot", {}, { id: "call_shot" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Here it is."), fauxToolCall("show", { from: cardHandle("call_shot"), caption: "The desktop" }, { id: "call_show" })], { stopReason: "toolUse" }),
	]);
	const { id: space } = await a.core.spaces.open("main");
	await turn("Let me watch", "fixture-2f", [
		fauxAssistantMessage([fauxToolCall("space_view", { space, caption: "Signing in to the shop" }, { id: "call_view" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("You can watch it now.")]),
	]);
	await turn("What's the weather in Lisbon?", "fixture-2g", [
		shows(
			"Mild and dry through Friday.",
			{
				kind: "weather",
				place: "Lisbon",
				timeZone: "Europe/Lisbon",
				units: { temperature: "°C", windSpeed: "km/h" },
				current: { condition: "Partly Cloudy", temperature: 19.2, feelsLike: 18.5, humidityPercent: 64, uvIndex: 3, wind: { speed: 14, direction: "NW" }, isDaylight: true, time: "2026-10-28T14:00" },
				hourly: [
					{ time: "2026-10-28T15:00", condition: "Partly Cloudy", temperature: 19.5, precipitationChancePercent: 5 },
					{ time: "2026-10-28T16:00", condition: "Clear", temperature: 19 },
					{ time: "2026-10-28T19:00", condition: "Clear", temperature: 16.5, isDaylight: false },
				],
				daily: [
					{ date: "2026-10-28", condition: "Partly Cloudy", high: 20, low: 14, precipitationChancePercent: 10, sunrise: "2026-10-28T07:31", sunset: "2026-10-28T18:22" },
					{ date: "2026-10-29", condition: "Rain", high: 18, low: 13, precipitationChancePercent: 70 },
					{ date: "2026-10-30", condition: "Clear", high: 21, low: 12 },
				],
				alerts: [{ summary: "Yellow warning for coastal wind", severity: "moderate", detailsURL: "https://example.com/warnings" }],
				source: { name: "Open-Meteo", url: "https://example.com/weather" },
			},
			"Partly cloudy and 19° in Lisbon",
		),
	]);
	await turn("Find Dana's email and draft a reply", "fixture-2h", [
		shows(
			"Dana asks whether Thursday still works.",
			{
				kind: "email",
				to: ["Dana Whitcomb <dana@example.com>"],
				cc: ["marcus@example.net"],
				subject: "Re: Site visit on Thursday",
				body: "Hi Dana,\n\nThursday still works. Could we make it 2:30?\n\nSam",
				reply: true,
			},
			"Reply to Dana about Thursday",
		),
	]);
	save("turns-card.json", await a.api(`GET /sessions/${cardChat.id}/turns`));
	save("space-view.json", await a.api(`POST /sessions/${cardChat.id}/spaces/${space}/view`));
	save("spaces.json", await a.api(`GET /sessions/${cardChat.id}/spaces`));
	save("event-spaces-changed.json", app.eventsOf("spaces.changed", cardChat.id)[0]);
	// Every profile's spaces in one list, a view from it, and one closed.
	const { id: opsSpace } = await a.core.spaces.open("ops");
	save("spaces-all.json", await a.api("GET /spaces"));
	save("spaces-all-view.json", await a.api(`POST /spaces/${opsSpace}/view`, { control: true }));
	save("spaces-close.json", await a.api(`DELETE /spaces/${opsSpace}`));
	// Permission reviews, as the approval guard records them.
	const review = (command: string, outcome: Parameters<typeof a.core.reviewLog.record>[0]["outcome"]) =>
		a.core.reviewLog.record({ sessionId: cardChat.id, attentionId: cardChat.id, profile: "ops", tool: "bash", command, reasons: "recursive delete", outcome });
	review("rm -r ./build", { kind: "allow", reason: "Removes a build folder the owner asked to rebuild.", elapsedMs: 840, probabilities: { allow: 0.93, deny: 0.07 }, confidence: 0.86 });
	const asked = review("rm -rf /srv/photos", { kind: "ask", reason: "Deletes data the owner did not ask about.", elapsedMs: 910, probabilities: { allow: 0.08, deny: 0.92 }, confidence: 0.84 });
	a.core.reviewLog.ownerAnswered(asked, "deny");
	review("rm -r ./cache", { kind: "ask", reason: "Jev review unavailable (no answer within 3 s)", error: "no answer within 3 s", elapsedMs: 3000 });
	save("reviews.json", await a.api("GET /reviews", { limit: 10 }));

	// A turn that asks the owner a question, waits for the answer, and carries on with it.
	const questions = [
		{ id: "cuisine", prompt: "Which cuisine?", kind: "single", options: [{ id: "thai", label: "Thai" }, { id: "pizza", label: "Pizza", detail: "the place on Main St" }], other: true },
		{ id: "sides", prompt: "Any sides?", kind: "multiple", options: [{ id: "rice", label: "Rice" }, { id: "salad", label: "Salad" }, { id: "soup", label: "Soup" }] },
		{ id: "time", prompt: "What time?", kind: "text" },
	];
	const { session: askChat } = await app.call<{ session: { id: string } }>("sessions.create", { profileId: "main" });
	await app.call("sessions.subscribe", { id: askChat.id });
	a.faux.setResponses([
		fauxAssistantMessage([fauxText("A couple of things first."), fauxToolCall("ask", { caption: "Dinner plans", questions } as never, { id: "call_ask" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Thai with rice at 7:30: I'll book a table.")]),
	]);
	const beforeAsk = app.events.length;
	await app.call("sessions.submit", { id: askChat.id, content: [{ type: "text", text: "Plan dinner" }], requestId: "fixture-3" });
	const question = await app.waitEvent((e) => e.event === "approval.requested" && (e.data.approval as { sessionId: string }).sessionId === askChat.id, 10000);
	save("approvals-question.json", await a.api("GET /approvals"));
	save("subscribe-question.json", await app.call("sessions.subscribe", { id: askChat.id }));
	await app.call("approvals.answer", { id: (question.data.approval as { id: string }).id, values: { cuisine: "thai", sides: ["rice"], time: "7:30" } });
	await app.waitEvent((e) => e.event === "turn.finished" && e.sessionId === askChat.id, 15000);
	writeFileSync(join(out, "events-question.jsonl"), `${app.events.slice(beforeAsk).filter((e) => e.sessionId === askChat.id || (e.event.startsWith("approval.") && (e.data.sessionId ?? (e.data.approval as { sessionId?: string } | undefined)?.sessionId) === askChat.id)).map((e) => JSON.stringify(e)).join("\n")}\n`);
	save("turns-question.json", await a.api(`GET /sessions/${askChat.id}/turns`));
	// What only the owner can fill in: a login for a site, and a command that needs a password. The values are in no file.
	const { session: secretChat } = await app.call<{ session: { id: string } }>("sessions.create", { profileId: "main" });
	await app.call("sessions.subscribe", { id: secretChat.id });
	a.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("request_secret", { caption: "Sign in to Example", reason: "To download your December invoice.", site: "https://example.com/login", fields: [{ name: "username", label: "Email or username", hidden: false }, { name: "password", label: "Password" }, { name: "code", label: "One-time code", placeholder: "6 digits" }] } as never, { id: "call_secret" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("run_with_secret", { caption: "Restart the web server", reason: "To load the new certificate.", command: "printf '%s\\n' \"$SUDO_PASSWORD\" | sudo -S reboot", fields: [{ name: "SUDO_PASSWORD", label: "Your password on this machine" }] } as never, { id: "call_run_secret" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("I left the server as it is.")]),
	]);
	const beforeSecret = app.events.length;
	await app.call("sessions.submit", { id: secretChat.id, text: "Get my invoice", requestId: "fixture-secret" });
	const secretAsked = async (call: string) => (await app.waitEvent((e) => e.event === "approval.requested" && (e.data.approval as { toolCallId?: string }).toolCallId === call, 10000)).data.approval as { id: string };
	const login = await secretAsked("call_secret");
	save("approvals-secret-site.json", await a.api("GET /approvals"));
	save("subscribe-secret.json", await app.call("sessions.subscribe", { id: secretChat.id }));
	save("secret-incomplete.json", await app.call("approvals.answer", { id: login.id, values: { username: "sam@example.com" } }).catch((e: { code: string; message: string }) => ({ error: { code: e.code, message: e.message } })));
	await app.call("approvals.answer", { id: login.id, values: { username: "sam@example.com", password: "fixture-password", code: "123456" } });
	const command = await secretAsked("call_run_secret");
	save("approvals-secret-command.json", await a.api("GET /approvals"));
	// Never answered: the command must not run.
	await app.call("approvals.answer", { id: command.id, choice: "dismiss" });
	await app.waitEvent((e) => e.event === "turn.finished" && e.sessionId === secretChat.id, 15000);
	writeFileSync(join(out, "events-secret.jsonl"), `${app.events.slice(beforeSecret).filter((e) => e.sessionId === secretChat.id || (e.event.startsWith("approval.") && (e.data.sessionId ?? (e.data.approval as { sessionId?: string } | undefined)?.sessionId) === secretChat.id)).map((e) => JSON.stringify(e)).join("\n")}\n`);
	save("turns-secret.json", await a.api(`GET /sessions/${secretChat.id}/turns`));
	// No space can be open here, so the request is made as request_secret makes it for one.
	const inSpace = new AbortController();
	const spaceLogin = checkSecretAsk({ caption: "Sign in to Example", reason: "To set up the mailbox.", fields: [{ name: "password", label: "Password" }], use: { type: "space", space: "s-96a9", site: "https://example.com/login", minutes: 30, notice: SPACE_NOTICE } });
	const withdrawn = a.core.approvals.secret({ ...spaceLogin, sessionId: secretChat.id, callSessionId: secretChat.id, toolCallId: "call_secret_space", profile: "main", toolName: "request_secret", description: spaceLogin.caption }, inSpace.signal);
	save("approvals-secret-space.json", await a.api("GET /approvals"));
	inSpace.abort();
	await withdrawn;
	// A reply typed while a question waits is its answer.
	a.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("ask", { caption: "Dessert", questions: [{ id: "what", prompt: "Anything for dessert?", kind: "text" }] } as never, { id: "call_ask2" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Mango sticky rice it is.")]),
	]);
	await app.call("sessions.submit", { id: askChat.id, text: "Plan dessert too", requestId: "fixture-4" });
	await app.waitEvent((e) => e.event === "approval.requested" && (e.data.approval as { toolCallId?: string }).toolCallId === "call_ask2", 10000);
	save("submit-answered.json", await app.call("sessions.submit", { id: askChat.id, text: "mango sticky rice" }));
	await app.waitEvent((e) => e.event === "turn.finished" && e.sessionId === askChat.id && app.events.filter((x) => x.event === "turn.finished" && x.sessionId === askChat.id).length === 2, 15000);

	// A wake-up that fired (its turn's `user.from`), then one pending in the chat's row, and cancelling it.
	const { session: wakeChat } = await app.call<{ session: { id: string } }>("sessions.create", { profileId: "main" });
	await app.call("sessions.subscribe", { id: wakeChat.id });
	const wakeTurns = (n: number) => (e: { event: string; sessionId?: string }) => e.event === "turn.finished" && e.sessionId === wakeChat.id && app.events.filter((x) => x.event === "turn.finished" && x.sessionId === wakeChat.id).length === n;
	a.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("wake_me", { in: "10s", note: "Check whether the deploy finished." }, { id: "call_wake" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("I'll check back shortly.")]),
		fauxAssistantMessage([fauxText("The deploy finished.")]),
	]);
	await app.call("sessions.submit", { id: wakeChat.id, text: "Deploy, then tell me when it is done", requestId: "fixture-5" });
	await app.waitEvent(wakeTurns(2), 15000);
	save("turns-wake.json", await a.api(`GET /sessions/${wakeChat.id}/turns`));
	a.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("wake_me", { in: "2h", note: "Read the logs again." }, { id: "call_wake2" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("I'll look again in two hours.")]),
	]);
	const beforeWake = app.events.length;
	await app.call("sessions.submit", { id: wakeChat.id, text: "Keep an eye on the logs", requestId: "fixture-6" });
	await app.waitEvent(wakeTurns(3), 15000);
	const wakeRow = await app.waitEvent((e) => app.events.indexOf(e) >= beforeWake && e.event === "session.updated" && (e.data.session as { id: string; wakeUps: unknown[] }).id === wakeChat.id && (e.data.session as { wakeUps: unknown[] }).wakeUps.length === 1, 10000);
	save("event-session-wakeup.json", wakeRow);
	const pendingWake = await a.api<{ session: { wakeUps: { id: string }[] } }>(`GET /sessions/${wakeChat.id}`);
	save("session-wakeup.json", pendingWake);
	save("wakeup-cancel.json", await a.api(`DELETE /sessions/${wakeChat.id}/wakeups/${pendingWake.session.wakeUps[0]!.id}`));

	// A task `main` waits for, stopped on its own: the other profile works until then, and `main` carries on.
	const { session: stopChat } = await app.call<{ session: { id: string } }>("sessions.create", { profileId: "main" });
	await app.call("sessions.subscribe", { id: stopChat.id });
	const handed = Promise.withResolvers<void>();
	a.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("delegate", { profile: "ops", task: "Read the whole forum" }, { id: "call_task" })], { stopReason: "toolUse" }),
		(_ctx, options) => {
			handed.resolve();
			return new Promise<never>((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
		},
		fauxAssistantMessage([fauxText("I'll leave the forum, then.")]),
	]);
	await app.call("sessions.submit", { id: stopChat.id, text: "Have ops read the forum" });
	await handed.promise;
	save("task-stop.json", await a.api(`POST /sessions/${stopChat.id}/tasks/call_task/stop`));
	await app.waitEvent((e) => e.event === "turn.finished" && e.sessionId === stopChat.id, 15000);
	save("turns-task-stopped.json", await a.api(`GET /sessions/${stopChat.id}/turns`));

	// A chat compacted by hand: a message too long to keep beside the one before it, then a summary.
	const { session: longChat } = await app.call<{ session: { id: string } }>("sessions.create", { profileId: "main" });
	await app.call("sessions.subscribe", { id: longChat.id });
	const longTurns = (n: number) => (e: { event: string; sessionId?: string }) => e.event === "turn.finished" && e.sessionId === longChat.id && app.events.filter((x) => x.event === "turn.finished" && x.sessionId === longChat.id).length === n;
	a.faux.setResponses([
		fauxAssistantMessage([fauxText("Lisbon in May, then.")]),
		fauxAssistantMessage([fauxText("Read it all.")]),
		fauxAssistantMessage([fauxText("## Goal\nPlan a week in Lisbon in May.\n\n## Next Steps\n1. Book the flights.")]),
	]);
	await app.call("sessions.submit", { id: longChat.id, text: "Plan a week in Lisbon in May" });
	await app.waitEvent(longTurns(1), 15000);
	await app.call("sessions.submit", { id: longChat.id, text: "Guidebook. ".repeat(8000) });
	await app.waitEvent(longTurns(2), 15000);
	const beforeCompact = app.events.length;
	await app.call("sessions.compact", { id: longChat.id });
	await app.waitEvent((e) => e.event === "session.notice" && e.sessionId === longChat.id && e.data.kind === "compacted", 15000);
	writeFileSync(join(out, "events-compact.jsonl"), `${app.events.slice(beforeCompact).filter((e) => e.sessionId === longChat.id && e.event !== "usage.updated").map((e) => JSON.stringify(e)).join("\n")}\n`);
	save("turns-compact.json", await a.api(`GET /sessions/${longChat.id}/turns`, { limit: 1 }));

	// A chat with beta's profile through alpha.
	const remote = await app.call<{ session: { id: string } }>("sessions.create", { profileId: "nasbot-beta" });
	save("session-member.json", remote);

	// Scheduled tasks, group chats, settings and upkeep.
	const job = await a.api<{ job: { id: string } }>("POST /jobs", { name: "Morning check", prompt: "Check the disks", schedule: "every 1d", profileId: "ops" });
	save("job.json", job);
	save("jobs.json", await a.api("GET /jobs"));
	const group = await a.api<{ room: { id: string } }>("POST /rooms", { name: "Main, Ops", members: [{ profileId: "main" }, { profileId: "ops" }] });
	save("rooms-create.json", group);
	save("rooms.json", await a.api("GET /rooms"));
	a.faux.setResponses([fauxAssistantMessage("Looks good.")]);
	await a.api(`POST /rooms/${group.room.id}/messages`, { text: "@main How does this look?" });
	await a.core.rooms.idle(group.room.id);
	const log = `GET /rooms/${group.room.id}/events`;
	const history = await a.api<{ items: { seq: number }[] }>(log, { threadId: "main", limit: 1 });
	save("room-history.json", history);
	save("room-older.json", await a.api(log, { threadId: "main", beforeSeq: history.items[0]!.seq }));
	save("gateway-settings.json", await a.api("GET /gateway/settings"));
	// A key set here and on beta, which refuses keys until its owner lets other machines manage it.
	save("key-send-refused.json", await a.api("PUT /keys/WEATHER_API_KEY", { value: "sk-fixture-weather-000000001234", alsoOn: ["beta"] }));
	// A key set on beta only, refused the same way.
	await a.api("PUT /keys/NAS_API_KEY", { node: "beta", value: "sk-fixture-nas-000000005678" }).catch((error: { code: string; message: string }) => save("error-key-member-refused.json", { error: { code: error.code, message: error.message } }));
	b.core.members.setManaged(true);
	// The network's tasks together: alpha's, and one made from here on beta.
	await a.api("POST /jobs", { name: "Pool check", prompt: "Check the pools", schedule: "0 7 * * *", profileId: "nasbot-beta" });
	save("jobs-network.json", await a.api("GET /jobs"));
	save("key-set-member.json", await a.api("PUT /keys/NAS_API_KEY", { node: "beta", value: "sk-fixture-nas-000000005678" }));
	save("key-set.json", await a.api("PUT /keys/WEATHER_API_KEY", { value: "sk-fixture-weather-000000001234", alsoOn: ["beta"] }));
	save("key-send.json", await a.api("POST /keys/WEATHER_API_KEY/send", { to: ["beta", "delta"] }));
	save("key-hint.json", await a.api("POST /keys/WEATHER_API_KEY/hint"));
	// No config.yaml to edit here: main is given the key in memory, and the answer is what `keys.setProfiles` gives back.
	a.core.config.profiles.find((x) => x.name === "main")!.secrets = ["WEATHER_API_KEY"];
	const forecaster = a.core.bots.create({ profile: "main", name: "Forecaster", enabled: false }).row.id;
	await a.api("PUT /keys/WEATHER_API_KEY/profiles", { botIds: [forecaster] });
	await a.api("PUT /keys/WEATHER_API_KEY/sites", { sites: ["https://api.weather.example.com", "http://10.0.0.5:8123"] });
	save("key-set-profiles.json", { key: (await a.api<{ items: { name: string }[] }>("GET /keys")).items.find((k) => k.name === "WEATHER_API_KEY") });
	// A profile naming a key it has not been given: the owner's card, with the allow button's own words (denied here).
	const keyChat = await app.call<{ session: { id: string } }>("sessions.create", { profileId: "ops" });
	a.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("http_request", { method: "GET", url: "http://127.0.0.1:9/forecast", headers: { "X-API-KEY": "{{secret:WEATHER_API_KEY}}" } })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("I wasn't given the weather key.")]),
	]);
	await app.call("sessions.submit", { id: keyChat.session.id, text: "What's the forecast?" });
	const keyAsk = await app.waitEvent((e) => e.event === "approval.requested" && (e.data.approval as { sessionId: string }).sessionId === keyChat.session.id, 10000);
	save("approvals-key.json", await a.api("GET /approvals"));
	await app.call("approvals.answer", { id: (keyAsk.data.approval as { id: string }).id, choice: "deny" });
	await app.waitEvent((e) => e.event === "turn.finished" && e.sessionId === keyChat.session.id, 15000);
	save("keys.json", await a.api("GET /keys"));
	// The bot fixtures come after: this one is not among them.
	await a.core.bots.remove(forecaster);
	save("tool-groups.json", await a.api("GET /tool-groups"));
	save("profile-settings.json", await a.api("GET /profiles/main/settings"));
	save("software.json", await a.api("GET /software"));
	save("usage.json", await a.api("GET /gateway/usage", { days: 7 }));

	// Memory.
	save("memory-item.json", await a.api("POST /memory", { owner: "main", title: "Router", body: "The router is in the hall cupboard." }));
	await a.api("POST /memory", { owner: "main", body: "Answer in metric units.", pinned: true });
	a.core.memory.add({ name: "main", sharedMemory: [] }, { title: "Printer", body: "The office printer needs the 2.4 GHz network.", kind: "note", tags: ["office", "network"], source: `session:${session.id}` });
	const bins = await a.api<{ memory: { id: number } }>("POST /memory", { owner: "shared:house", body: "Bins go out on Tuesday." });
	save("memory-spaces.json", await a.api("GET /memory/spaces"));
	save("memory.json", await a.api("GET /memory", { owner: "main" }));
	save("memory-search.json", await a.api("GET /memory", { owner: "main", q: "printer network" }));
	save("memory-shared.json", await a.api("GET /memory", { owner: "shared:house" }));
	save("memory-delete.json", await a.api(`DELETE /memory/${bins.memory.id}`, { owner: "shared:house" }));

	const { project } = await app.call<{ project: { id: string } }>("projects.create", { name: "Workshop", instructions: "Use metric units.", defaultProfileId: "main", mode: "project", botsCanRead: true });
	await app.call("projects.save", { id: project.id, kind: "note", title: "Shelving", body: "The shelf is two metres wide.", pinned: true });
	save("projects.json", await app.call("projects.list", {}));
	save("session-project.json", await app.call("sessions.create", { profileId: "main", projectId: project.id, projectPrivate: true }));
	// Quick chats: one not kept with memory off, then kept, and the list of kept quick chats.
	const quick = await app.call<{ session: { id: string } }>("sessions.create", { profileId: "main", source: "quick", ephemeral: true, context: false });
	save("session-quick.json", quick);
	save("session-kept.json", await app.call("sessions.update", { id: quick.session.id, ephemeral: false }));
	save("sessions-quick.json", await a.api("GET /sessions", { source: "quick" }));

	// The network.
	save("network.json", await a.api("POST /network/refresh"));
	save("network-update.json", await a.api("PATCH /network", { managed: true }));
	// Updating every machine: shapes only, nothing here is a checkout to update.
	save("network-software-update-none.json", await a.api("GET /network/software-update"));
	const step = (name: string, state: MachineState, detail: string | null = null, to: string | null = null, self = false) => ({ id: `fixture-${name}`, name, self, state, detail, from: state === "done" || state === "updating" ? "02e23eb" : null, to });
	const update = { id: "7c1e0000-0000-4000-8000-000000000001", startedAt: 1798654854, finishedAt: null };
	const off = step("laptop", "offline", "It can't be reached. It is updated once it is back.");
	save("network-software-update.json", updateAllJson({ ...update, state: "running", machines: [step("nas", "done", null, "956b28f"), off, step("attic", "busy", "Waiting: 1 chat is running."), step("studio", "updating", "Making a backup…", null, true)] }));
	save("network-software-update-waiting.json", updateAllJson({ ...update, state: "running", machines: [off, step("shed", "current"), step("studio", "done", null, "956b28f", true)] }));
	save("network-software-update-stopped.json", updateAllJson({ ...update, finishedAt: 1798655754, state: "stopped", machines: [step("nas", "failed", "It did not come back after the update. See its log on that machine."), step("old", "skipped", "Its nHermes is too old to be updated from here. Update it once on that machine."), step("studio", "skipped", "Not updated, because nas failed.", null, true)] }));
	const joinCode = await a.api<{ code: string; expiresAt: number }>("POST /network/invite");
	save("network-preview.json", await c.api("POST /network/preview", { code: joinCode.code }));
	// A real code carries a (throwaway) secret; the fixture has the shape of one for a documentation address.
	save("network-invite.json", { ...joinCode, code: encodeInvite({ url: "http://192.0.2.10:9119", secret: "fixture-join-secret", pskPort: 10119 }) });
	await app.close();

	// Provider sign-ins: one provider signed in, one that needs signing in again, and flows in each kind of state.
	const owner = await ApiSocketClient.connect(c.server.port);
	writeFileSync(c.config.pi.authPath, JSON.stringify({ paste: { type: "oauth", expires: 1793125639000 }, ask: { type: "oauth", expires: 1793039239000 } }));
	c.fake.signedIn.add("paste").add("ask");
	c.core.logins.modelOutcome({ provider: "ask", stopReason: "error", errorMessage: "OAuth refresh failed for ask" });
	save("event-logins-changed.json", await owner.waitEvent("logins.changed"));
	save("profile-signin.json", await c.api("GET /profiles/coder"));
	save("profile-needs-key.json", await c.api("GET /profiles/writer"));
	save("profile-provider-gone.json", await c.api("GET /profiles/drifter"));
	const device = await c.api<{ login: { id: string } }>("POST /logins", { provider: "dev" });
	save("login-device.json", await c.api(`GET /logins/${device.login.id}`));
	save("logins.json", await c.api("GET /logins"));
	c.fake.approve();
	save("login-done.json", await c.api(`GET /logins/${device.login.id}`));
	const choice = await c.api<{ login: { id: string } }>("POST /logins", { provider: "ask" });
	save("login-prompt.json", await c.api(`GET /logins/${choice.login.id}`));
	const paste = await c.api<{ login: { id: string } }>("POST /logins", { provider: "paste" });
	save("login-paste.json", await c.api(`GET /logins/${paste.login.id}`));
	await owner.close();

	// MCP servers that sign in with OAuth: sign in to one by a pasted address, leave the other needing it.
	const oauth = await ApiSocketClient.connect(d.server.port);
	const mcpUntil = (ready: () => boolean) =>
		new Promise<void>((resolve) => {
			const off = d.core.hub.onGlobal((e) => e.type === "mcp.changed" && ready() && (off(), resolve()));
			if (ready()) (off(), resolve());
		});
	const state = (name: string) => d.core.mcp.statusOf(d.core.config.mcp.servers.find((x) => x.name === name)!).state;
	await mcpUntil(() => state("pay") === "needs_sign_in" && state("maps") === "needs_sign_in");
	const started = await d.api<{ login: { id: string } }>("POST /mcp/servers/pay/sign-in");
	save("mcp-sign-in-start.json", started);
	save("event-mcp-changed.json", await oauth.waitEvent("mcp.changed"));
	save("mcp-sign-in-conflict.json", await d.api("POST /mcp/servers/pay/sign-in").then(() => undefined, (e: { code: string; message: string; details?: unknown }) => ({ error: { code: e.code, message: e.message, details: e.details } })));
	const signing = started.login.id;
	await mcpUntil(() => d.core.mcpSignIns.get("pay", signing).state === "prompt");
	save("mcp-sign-in-link.json", await d.api(`GET /mcp/servers/pay/sign-in/${signing}`));
	save("mcp-server-signing-in.json", await d.api("GET /mcp/servers/pay"));
	const link = d.core.mcpSignIns.get("pay", signing).events.find((e) => e.type === "auth_url");
	await d.api(`POST /mcp/servers/pay/sign-in/${signing}/answer`, { value: await pay.authorize(link?.type === "auth_url" ? link.url : "") });
	await mcpUntil(() => state("pay") === "online");
	save("mcp-sign-in-done.json", await d.api(`GET /mcp/servers/pay/sign-in/${signing}`));
	save("mcp-servers.json", await d.api("GET /mcp/servers"));
	save("mcp-server.json", await d.api("GET /mcp/servers/pay"));
	save("mcp-sign-out.json", await d.api("DELETE /mcp/servers/pay/sign-in"));
	await oauth.close();

	// A server shared from zeta to eta.
	await eta.core.members.join(zeta.core.members.invite().code);
	for (let i = 0; i < 200 && !zeta.core.mcp.snapshot("cal"); i++) await new Promise((r) => setTimeout(r, 25));
	await Promise.all([zeta.core.roster.sync(), eta.core.roster.sync()]);
	save("mcp-shared-home.json", await zeta.api("GET /mcp/servers/cal"));
	// These gateways have no config.yaml to edit, so `share` is changed in memory; the answer is what `mcp.update` gives back.
	zeta.core.config.mcp.servers[0]!.share = ["eta", "ghost"];
	zeta.core.sharedMcp.changed();
	save("mcp-shared-update.json", await zeta.api("GET /mcp/servers/cal"));
	await eta.core.roster.sync();
	save("mcp-shared-list.json", await eta.api("GET /mcp/servers"));
	save("mcp-shared-server.json", await eta.api("GET /mcp/servers/cal-zeta"));
	// No config.yaml to edit here either: the profile gets the group in memory, and `mcp.setForProfile` answers with the entry as it is then.
	eta.core.profiles.get("main")!.toolGroups.push("mcp:cal-zeta");
	const asProfile = await eta.api<{ items: { name: string }[] }>("GET /mcp/servers", { profileId: "main" });
	save("mcp-shared-list-profile.json", asProfile);
	save("mcp-shared-set-for-profile.json", { server: asProfile.items.find((x) => x.name === "cal-zeta") });
	save("mcp-shared-refused.json", await eta.api("PATCH /mcp/servers/cal-zeta", { description: "Mine now" }).then(() => undefined, (x: { code: string; message: string; details?: unknown }) => ({ error: { code: x.code, message: x.message, details: x.details } })));
	save("mcp-shared-from-home.json", await zeta.api("GET /mcp/servers", { profileId: "main-eta" }));
	// What a bot can be given, and one that may make changes on a server and set itself a look.
	const given = await zeta.api<{ items: unknown[]; builtin: unknown[] }>("GET /bot-servers");
	save("bot-servers.json", { items: [...given.items, ...(await eta.api<{ items: unknown[] }>("GET /bot-servers")).items], builtin: given.builtin });
	const wren = await zeta.api<{ bot: { id: string } }>("POST /bots", { profileId: "main", name: "Wren", enabled: false });
	await zeta.api(`PATCH /bots/${wren.bot.id}`, { canWrite: true, mcpServers: [{ name: "cal", write: true }], builtinTools: [{ name: "files" }, { name: "web", allowOutside: true }] });
	zeta.core.bots.lookAgain(wren.bot.id, { at: Date.now() / 1000 + 6 * 3600, reason: "The sale ends tonight." });
	save("bot-with-server.json", await zeta.api(`GET /bots/${wren.bot.id}`));
	const remembers = { name: "main", sharedMemory: [], bot: wren.bot.id };
	zeta.core.memory.add(remembers, { title: "How a trip is planned", body: "Dates first, then trains, then a place to stay.", kind: "note", pinned: true });
	const left = zeta.core.memory.add(remembers, { body: "The train times come from the calendar server.", space: "profile" });
	save("memory-bot.json", await zeta.api("GET /memory", { owner: `bot:${wren.bot.id}` }));
	save("memory-from-bot.json", await zeta.api("GET /memory", { owner: "main" }));
	save("memory-moved.json", await zeta.api(`PATCH /memory/${left.id}`, { owner: "main", moveTo: `bot:${wren.bot.id}` }));
	// A chat that waits for the server to report something, and is woken by it.
	for (let i = 0; i < 200 && !zeta.core.mcp.snapshot("cal")?.events.length; i++) await new Promise((r) => setTimeout(r, 25));
	zeta.core.profiles.get("main")!.toolGroups.push("mcp:cal");
	const family = await ApiSocketClient.connect(zeta.server.port);
	const { session: watching } = await family.call<{ session: { id: string } }>("sessions.create", { profileId: "main" });
	await family.call("sessions.subscribe", { id: watching.id });
	const watchTurns = (n: number) => (e: { event: string }) => e.event === "turn.finished" && family.events.filter((x) => x.event === "turn.finished").length === n;
	zeta.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("wake_me", { on: { server: "cal", events: ["calendar.changed"] }, note: "See what changed in the calendar." })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("I'll look when it changes.")]),
		fauxAssistantMessage([fauxText("Dinner moved to Friday.")]),
	]);
	await family.call("sessions.submit", { id: watching.id, text: "Tell me when the calendar changes", requestId: "fixture-watch" });
	await family.waitEvent(watchTurns(1), 15000);
	save("session-wakeup-event.json", await zeta.api(`GET /sessions/${watching.id}`));
	cal.report("calendar.changed", { title: "Dinner" });
	await family.waitEvent(watchTurns(2), 15000);
	save("turns-wake-event.json", await zeta.api(`GET /sessions/${watching.id}/turns`));
	await family.close();
	await zeta.server.close();
	await eta.core.roster.sync();
	save("mcp-shared-offline.json", await eta.api("GET /mcp/servers/cal-zeta"));

	// Persistent bots: one made from main reads a chat and keeps an opportunity. Made paused so the heartbeat cannot take
	// the scripted answer first; "reflect now" runs while paused.
	const botSocket = await ApiSocketClient.connect(a.server.port);
	const trip = await a.api<{ session: { id: string } }>("POST /sessions", { profileId: "main" });
	a.faux.setResponses([fauxAssistantMessage([fauxText("Your passport expires in March.")])]);
	await a.api(`POST /sessions/${trip.session.id}/submit`, { content: [{ type: "text", text: "When does my passport expire? I need it for the June trip." }], requestId: "fixture-trip" });
	await botSocket.waitEvent((e) => e.event === "session.updated" && (e.data.session as { id: string; running?: boolean }).id === trip.session.id && (e.data.session as { running?: boolean }).running === false);
	// A bot reads a chat once its run is over.
	await a.core.engine.waitForIdle(a.core.sessions.require(trip.session.id).conversation_id);
	for (let i = 0; i < 200 && a.core.sessions.isRunning(trip.session.id); i++) await new Promise((r) => setTimeout(r, 10));
	const tripRow = (await a.core.sessions.rows(trip.session.id)).find((r) => r.role === "user")!;
	const made = await a.api<{ bot: { id: string } }>("POST /bots", { profileId: "main", name: "Pip", role: "Personal assistant", focus: "Travel, documents and deadlines", intervalMinutes: 60, enabled: false, appearance: { hue: 200, shape: 1, eyes: "round" } });
	save("bot-create.json", made);
	a.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("add_opportunity", { title: "Renew the passport before the June trip", description: "The passport expires in March, before the trip.", relevance: "Without it the trip cannot happen.", nextAction: "Book a renewal appointment this month.", priority: "high", evidence: [{ ref: `chat:${trip.session.id}#${tripRow.row_id}`, quote: "I need it for the June trip" }], reviewInDays: 7 })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("save_notes", { notes: "Watching the June trip and the passport." })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("The June trip comes after the passport runs out in March.")]),
	]);
	save("bot-reflect.json", await a.api(`POST /bots/${made.bot.id}/reflect`));
	await a.core.bots.idle();
	save("event-bot-updated.json", await botSocket.waitEvent((e) => e.event === "bot.updated" && (e.data.bot as { openOpportunities: number }).openOpportunities === 1));
	const opportunities = await a.api<{ items: { id: string }[] }>(`GET /bots/${made.bot.id}/opportunities`);
	save("bot-opportunities.json", opportunities);
	save("bot-opportunity-update.json", await a.api(`PATCH /bots/${made.bot.id}/opportunities/${opportunities.items[0]!.id}`, { feedback: "useful", note: "Good catch" }));
	// Its one chat: it writes first (as after a background look; `user.from` is `bot`), the owner answers, and it shows a
	// card of its own list and one that hands a message to a profile.
	const botRow = a.core.bots.store.get(made.bot.id)!;
	const botChat = botRow.chat_session!;
	const talked = async () => {
		await a.core.engine.waitForIdle(a.core.sessions.require(botChat).conversation_id);
		for (let i = 0; i < 200 && a.core.sessions.isRunning(botChat); i++) await new Promise((r) => setTimeout(r, 10));
	};
	a.faux.setResponses([fauxAssistantMessage([fauxText("Your passport runs out in March, before the June trip. Want to get that going this week?")])]);
	await a.core.bots.tell(botRow, Number((await a.api<{ items: { id: string }[] }>(`GET /bots/${made.bot.id}/cycles`)).items[0]!.id), "The passport expires in March, before June.", [opportunities.items[0]!.id]);
	await talked();
	save("bot-unread.json", await a.api(`GET /bots/${made.bot.id}`));
	a.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("show_opportunity", { id: opportunities.items[0]!.id }, { id: "call_opportunity" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("suggest_handoff", { profile: "main", message: "Find out how to renew my passport before June, and remind me on Friday." }, { id: "call_handoff" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Here it is. Main can look up how it works.")]),
	]);
	await a.api(`POST /sessions/${botChat}/submit`, { text: "Yes, what do I need?", requestId: "fixture-bot-chat" });
	await talked();
	save("bot-chat.json", await a.api(`POST /bots/${made.bot.id}/chat`));
	save("turns-bot.json", await a.api(`GET /sessions/${botChat}/turns`));
	save("bot-seen.json", await a.api(`POST /bots/${made.bot.id}/seen`));
	save("bot-cycles.json", await a.api(`GET /bots/${made.bot.id}/cycles`));
	save("bot-activity.json", await a.api(`GET /bots/${made.bot.id}/activity`));
	save("bot-resumed.json", await a.api(`PATCH /bots/${made.bot.id}`, { enabled: true }));
	save("bots.json", await a.api("GET /bots"));
	save("bot-opportunity-not-useful.json", await a.api(`PATCH /bots/${made.bot.id}/opportunities/${opportunities.items[0]!.id}`, { feedback: "not_useful" }));
	await a.api(`PATCH /bots/${made.bot.id}`, { enabled: false });
	await botSocket.close();

	await upkeep();

	// Last, because it takes beta off the network's reach.
	await b.server.close();
	save("network-offline.json", await a.api("POST /network/refresh"));
	console.log(`fixtures written to ${out}`);
} finally {
	for (const g of [a, b, c, d, zeta, eta]) {
		// Beta's server is closed already when everything above ran.
		await g.server.close().catch(() => {});
		await g.core.close();
	}
	await cal.stop();
	await pay.stop();
	await maps.stop();
	await cleanup();
}
