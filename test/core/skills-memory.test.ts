// SKILL.md skills per profile and per job, and memory: persistence, search, and sharing boundaries.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { http } from "../api/client.ts";
import { startServer } from "../../src/server.ts";
import { MemoryAccessError } from "../../src/memory/memory.ts";
import { SKILL_READ_MAX } from "../../src/skills/skills.ts";
import { collect, fauxModels, TOKEN, tempDir, testConfig, testCore } from "../helpers.ts";

function writeSkill(dir: string, name: string, description: string, body: string, extra?: Record<string, string>) {
	mkdirSync(join(dir, name), { recursive: true });
	writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);
	for (const [f, c] of Object.entries(extra ?? {})) writeFileSync(join(dir, name, f), c);
}

test("skills: per-profile and opted-in global skills are active; the skill tool loads the body; toggles persist", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	writeSkill(join(dir, "skills"), "backup-check", "Check last night's backups and report failures", "1. Run `zfs list -t snapshot`.\n2. Report anything older than 24h.", { "notes.md": "extra notes" });
	writeSkill(join(dir, "skills"), "release-notes", "Draft release notes", "Write release notes.");
	writeSkill(join(dir, "__KEEP_DIR_PROFILES__", "ops", "skills"), "proxmox-health", "Check Proxmox node health", "Run pvesh get /nodes.");
	const config = testConfig(dir, [
		{ name: "main", default: true, instructions: "main", skills: ["backup-check"] },
		{ name: "ops", instructions: "ops" },
	]);
	const core = await testCore(dir, { models, config });
	try {
		const main = core.profiles.require("main");
		const ops = core.profiles.require("ops");
		const mainActive = core.skills.active(main).map((s) => s.name).sort();
		assert.deepEqual(mainActive, ["backup-check"]);
		assert.deepEqual(core.skills.active(ops).map((s) => s.name), ["proxmox-health"], "ops does not get global skills it did not opt into");

		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("skill", { name: "backup-check" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("skill", { name: "backup-check", file: "../../../config.yaml" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("skill", { name: "release-notes" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Following the backup-check skill.")]),
		]);
		await core.sessions.submit(s.id, "check the backups");
		await c.until((e) => e.type === "run.finished");
		const results = c.events.filter((e) => e.type === "tool.finished") as { resultText: string; isError: boolean }[];
		assert.match(results[0]!.resultText, /zfs list -t snapshot/);
		assert.match(results[0]!.resultText, /notes\.md/);
		assert.equal(results[1]!.isError, true, "no path escape");
		assert.equal(results[2]!.isError, true, "inactive skill is not loadable");
		assert.equal(core.skills.usage("main").get("backup-check"), 1);
		// The prompt lists the active skill by name and description only.
		const prompt = (await Promise.all(core.deps.promptParts.map((p) => p(main, s.id)))).join("\n");
		assert.match(prompt, /- backup-check: Check last night's backups/);
		assert.doesNotMatch(prompt, /zfs list/);
		assert.doesNotMatch(prompt, /release-notes/);

		// A job session can attach a skill its profile does not have.
		const job = await core.sessions.create("ops", { kind: "job", skills: ["release-notes"] });
		assert.deepEqual(core.skills.active(ops, ["release-notes"]).map((x) => x.name).sort(), ["proxmox-health", "release-notes"]);
		const jobPrompt = (await Promise.all(core.deps.promptParts.map((p) => p(ops, job.id)))).join("\n");
		assert.match(jobPrompt, /release-notes/);

		// The client API's skills list per profile and toggle; the change persists as a profile override.
		const server = await startServer(core, { host: "127.0.0.1", port: 0, federationPort: null });
		try {
			const api = http(server.port);
			const list = (await api<{ items: { name: string; active: boolean }[] }>("GET /profiles/ops/skills")).items;
			assert.deepEqual(list.map((x) => [x.name, x.active]).sort(), [["backup-check", false], ["proxmox-health", true], ["release-notes", false]]);
			await api("PUT /profiles/ops/skills/backup-check", { enabled: true });
			await api("PUT /profiles/ops/skills/proxmox-health", { enabled: false });
			assert.deepEqual(core.skills.active(core.profiles.require("ops")).map((x) => x.name), ["backup-check"]);
			assert.deepEqual(core.profiles.overrides("ops"), { disabledSkills: ["proxmox-health"], enabledSkills: ["backup-check"] });
		} finally {
			await server.close();
		}
	} finally {
		await core.close();
		await cleanup();
	}
});

test("skills: a skill's config file, keys, binaries and files outside it are neither listed nor read", async () => {
	const { dir, cleanup } = await tempDir();
	const skillsDir = join(dir, "skills");
	writeSkill(skillsDir, "home-cli", "Query home services with the home CLI", "Run `home status`.", {
		"config.toml": 'token = "tok-example-1234"\n',
		"config.example.toml": 'token = "<your token>"\n',
		"helper.env": "API_KEY=tok-example-1234\n",
		"reference.md": "flags and examples",
		".hidden": "dotfile",
	});
	writeFileSync(join(skillsDir, "home-cli", "home"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1, 2]));
	writeFileSync(join(skillsDir, "home-cli", "big.md"), "x".repeat(SKILL_READ_MAX + 1));
	writeFileSync(join(dir, "outside.txt"), "not part of the skill");
	symlinkSync(join(dir, "outside.txt"), join(skillsDir, "home-cli", "notes.md"));
	symlinkSync(join(skillsDir, "home-cli", "config.toml"), join(skillsDir, "home-cli", "settings.md"));
	const config = testConfig(dir, [{ name: "main", default: true, instructions: "main", skills: ["home-cli"] }]);
	const core = await testCore(dir, { config });
	try {
		const skill = core.skills.find(core.profiles.require("main"), "home-cli")!;
		assert.deepEqual(core.skills.files(skill).sort(), ["config.example.toml", "reference.md"]);
		assert.equal(core.skills.readFile(skill, "reference.md"), "flags and examples");
		assert.match(core.skills.readFile(skill, "config.example.toml"), /<your token>/);
		for (const [file, error] of [
			["config.toml", /keys or settings/],
			["helper.env", /keys or settings/],
			["settings.md", /keys or settings/],
			["home", /binary/],
			["big.md", /too large/],
			[".hidden", /hidden/],
			["notes.md", /outside the skill/],
			["../outside.txt", /outside the skill/],
			["missing.md", /no file/],
		] as const) {
			assert.throws(() => core.skills.readFile(skill, file), error, file);
		}
	} finally {
		await core.close();
		await cleanup();
	}
});

test("memory: remember and recall through tools, survive a restart, and stay per profile unless shared", async () => {
	const { dir, cleanup } = await tempDir();
	const config = testConfig(dir, [
		{ name: "main", default: true, instructions: "main", sharedMemory: ["household"] },
		{ name: "ha", instructions: "home assistant profile", sharedMemory: ["household"] },
		{ name: "ops", instructions: "ops" },
	]);
	const a = fauxModels();
	let core = await testCore(dir, { models: a.models, config });
	try {
		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		a.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("remember", { text: "Neil's NAS is a TrueNAS box at 10.0.0.20 with a pool called tank.", tags: ["nas"], pinned: true })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("remember", { text: "The thermostat schedule is 68F at night.", space: "household" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Noted both.")]),
		]);
		await core.sessions.submit(s.id, "remember my NAS details and the thermostat schedule");
		await c.until((e) => e.type === "run.finished");
		await core.close();

		const b = fauxModels();
		core = await testCore(dir, { models: b.models, config });
		const main = core.profiles.require("main");
		const ha = core.profiles.require("ha");
		const ops = core.profiles.require("ops");
		// A new session of main finds it (new conversation, same profile memory).
		const s2 = await core.sessions.create("main");
		const c2 = collect(core.hub, s2.id);
		b.faux.setResponses([fauxAssistantMessage([fauxToolCall("recall", { query: "nas pool" })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("It is tank.")])]);
		await core.sessions.submit(s2.id, "what is my NAS pool called?");
		await c2.until((e) => e.type === "run.finished");
		const recalled = c2.events.find((e) => e.type === "tool.finished") as { resultText: string };
		assert.match(recalled.resultText, /pool called tank/);
		assert.match(recalled.resultText, /\(pinned\)/);
		// Provenance points at the session it came from.
		const item = core.memory.search(main, "TrueNAS")[0]!;
		assert.equal(item.source, `session:${s.id}`);
		// Pinned memory is in the prompt for every session of main.
		const prompt = (await Promise.all(core.deps.promptParts.map((p) => p(main, s2.id)))).join("\n");
		assert.match(prompt, /TrueNAS box/);

		// Boundaries: ops sees nothing of main's; ha sees the shared household space but not main's private item.
		assert.equal(core.memory.search(ops, "NAS thermostat").length, 0);
		const haHits = core.memory.search(ha, "thermostat NAS");
		assert.deepEqual(haHits.map((m) => m.owner), ["shared:household"]);
		assert.throws(() => core.memory.search(ops, "x", { space: "household" }), MemoryAccessError);
		assert.throws(() => core.memory.forget(ops, item.id), MemoryAccessError);

		// Editing and forgetting.
		core.memory.update(main, item.id, { pinned: false });
		assert.doesNotMatch((await Promise.all(core.deps.promptParts.map((p) => p(main, s2.id)))).join("\n"), /TrueNAS box/);
		assert.ok(core.memory.forget(main, item.id));
		assert.equal(core.memory.search(main, "TrueNAS").length, 0);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("recent chats: a new chat is told about the profile's latest chats with the owner, fixed when it starts; chat_search and chat_read reach them", async () => {
	const { dir, cleanup } = await tempDir();
	const config = testConfig(dir, [
		{ name: "main", default: true, instructions: "main", recentChats: 2 },
		{ name: "ops", instructions: "ops", recentChats: 0 },
	]);
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models, config });
	const promptOf = async (profile: string, id: string) => (await Promise.all(core.deps.promptParts.map((p) => p(core.profiles.require(profile), id)))).join("\n");
	const chat = async (profile: string, prompt: string, answer: string, opts: { kind?: "job" } = {}) => {
		const s = await core.sessions.create(profile, opts);
		const c = collect(core.hub, s.id);
		faux.setResponses([fauxAssistantMessage([fauxText(answer)])]);
		await core.sessions.submit(s.id, prompt);
		await c.until((e) => e.type === "run.finished");
		return s;
	};
	try {
		const garage = await chat("main", "help me plan the garage shelves", "Use 2x4 uprights every 16 inches.");
		const more = collect(core.hub, garage.id);
		faux.setResponses([fauxAssistantMessage([fauxText("Make them 16 inches deep.")])]);
		await core.sessions.submit(garage.id, "and how deep?");
		await more.until((e) => e.type === "run.finished");
		await chat("main", "what was the dentist's number", "It is 555-0100.");
		const archived = await chat("main", "secret archived topic", "ok");
		core.sessions.update(archived.id, { archived: true });
		await chat("main", "scheduled thing", "job answer", { kind: "job" });
		const opsChat = await chat("ops", "check the proxmox node", "All good.");

		// A new chat of main sees its 2 latest chats with the owner: not archived ones or jobs.
		const next = await chat("main", "back to the shelves", "Sure.");
		const prompt = await promptOf("main", next.id);
		assert.match(prompt, /Recent chats:/);
		assert.match(prompt, new RegExp(`help me plan the garage shelves.*\\(id ${garage.id}\\): last asked "and how deep\\?"; last answer "Make them 16 inches deep\\."`));
		// A chat of one question: its title is the question, so it is not repeated.
		assert.match(prompt, /"what was the dentist's number" \(id [^)]+\): last answer "It is 555-0100\."/);
		assert.doesNotMatch(prompt, /secret archived|scheduled thing|proxmox/);

		// Fixed for the life of the chat: a later chat does not change it.
		await chat("main", "a brand new topic about bikes", "Bikes!");
		assert.equal(await promptOf("main", next.id), prompt);
		assert.doesNotMatch(prompt, /bikes/);
		// The panel's "new chat" view is worked out fresh (the 2 latest now: bikes, shelves).
		const fresh = await promptOf("main", "");
		assert.match(fresh, /bikes/);
		assert.doesNotMatch(fresh, /dentist/);
		// recentChats: 0 turns it off.
		assert.doesNotMatch(await promptOf("ops", opsChat.id), /Recent chats/);

		// The tools: search finds a word inside a transcript, read shows the chat, other profiles' chats stay out.
		const c = collect(core.hub, next.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("chat_search", { query: "uprights 16" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("chat_read", { id: garage.id })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("chat_read", { id: opsChat.id })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("chat_read", { id: archived.id })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Done.")]),
		]);
		await core.sessions.submit(next.id, "what did we decide?");
		await c.until((e) => e.type === "run.finished");
		const results = (c.events.filter((e) => e.type === "tool.finished") as { resultText: string }[]).map((r) => r.resultText);
		assert.match(results[0]!, new RegExp(`id ${garage.id}`));
		assert.doesNotMatch(results[0]!, /dentist/);
		assert.match(results[1]!, /Owner: help me plan the garage shelves\n\nYou: Use 2x4 uprights every 16 inches\./);
		assert.match(results[2]!, /No chat/);
		assert.match(results[3]!, /No chat/);
		assert.equal(await promptOf("main", next.id), prompt, "still fixed after more turns");
	} finally {
		await core.close();
		await cleanup();
	}
});
