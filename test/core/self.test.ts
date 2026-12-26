// Self-aware profiles: the `about` prompt section, read-only self tools, own-setup edits, gateway-wide edits
// for trusted profiles, and the approval rules around them.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createCore } from "../../src/app.ts";
import { decide } from "../../src/core/policy.ts";
import { loadConfig } from "../../src/config.ts";
import { INSTALL_DIR } from "../../src/tools/self.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { collect, fauxModels, TOKEN, tempDir, testConfig, testCore } from "../helpers.ts";
import { DEFAULT_TOOL_GROUPS } from "../../src/core/profiles.ts";

async function setup(profiles = testConfig("/x").profiles) {
	const t = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(t.dir, { models, config: testConfig(t.dir, profiles) });
	return { ...t, core, faux };
}

test("about: the prompt section shows live settings and the docs map, only for profiles with the self group", async () => {
	const { core, cleanup } = await setup([
		{ name: "main", default: true, instructions: "m", model: "faux/faux-2", skills: [] },
		{ name: "plain", tools: ["files"] },
	]);
	try {
		const main = core.profiles.require("main");
		const prompt = await core.deps.promptParts.reduce(async (acc, p) => `${await acc}\n${(await p(main, "")) ?? ""}`, Promise.resolve(""));
		assert.match(prompt, /About you and nHermes/);
		assert.match(prompt, /model faux\/faux-2, thinking medium/);
		assert.match(prompt, new RegExp(`${INSTALL_DIR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/docs/OPERATIONS\\.md`));
		assert.match(prompt, /scheduled jobs: 0/);
		const plain = core.profiles.require("plain");
		for (const p of core.deps.promptParts) assert.doesNotMatch((await p(plain, "")) ?? "", /About you and nHermes/);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("self tools: self_info shows the profile's own entry without secrets; trusted-only views are refused otherwise; nhermes_docs is confined", async () => {
	const { core, faux, cleanup } = await setup([
		{ name: "main", default: true, instructions: "m", secrets: ["MY_KEY"] },
		{ name: "ops", instructions: "o", tools: [...DEFAULT_TOOL_GROUPS, "gateway"] },
	]);
	try {
		const run = async (profile: string, calls: [string, Parameters<typeof fauxToolCall>[1]][]) => {
			const s = await core.sessions.create(profile);
			const c = collect(core.hub, s.id);
			faux.setResponses([...calls.map(([n, a]) => fauxAssistantMessage([fauxToolCall(n, a)], { stopReason: "toolUse" })), fauxAssistantMessage([fauxText("done")])]);
			await core.sessions.submit(s.id, "go");
			await c.until((e) => e.type === "run.finished");
			return c.events.filter((e) => e.type === "tool.finished") as { resultText: string; isError: boolean }[];
		};
		const r = await run("main", [["self_info", {}], ["self_info", { gateway: true }], ["nhermes_docs", {}], ["nhermes_docs", { file: "docs/OPERATIONS.md" }], ["nhermes_docs", { file: "../../etc/passwd" }], ["nhermes_docs", { file: "package.json" }]]);
		assert.match(r[0]!.resultText, /"name": "main"/);
		assert.doesNotMatch(r[0]!.resultText, new RegExp(TOKEN));
		assert.equal(r[1]!.isError, true);
		assert.match(r[2]!.resultText, /docs\/OPERATIONS\.md/);
		assert.equal(r[3]!.isError, false);
		assert.equal(r[4]!.isError, true);
		assert.equal(r[5]!.isError, true);
		const [list] = await run("main", [["self_models", {}]]);
		assert.equal(list!.isError, false);
		assert.match(list!.resultText, /- faux\/faux-1 \(current\)[^\n]*reasoning/);
		assert.match(list!.resultText, /- faux\/faux-2\b/);
		assert.equal(decide({ name: "self_models", arguments: {} }, { mode: "ask", chatRules: [] }).action, "allow");
		const t = await run("ops", [["self_info", { gateway: true }]]);
		assert.equal(t[0]!.isError, false);
		assert.doesNotMatch(t[0]!.resultText, new RegExp(TOKEN));
		assert.match(t[0]!.resultText, /"name": "main"/);
	} finally {
		await core.close();
		await cleanup();
	}
});

const YAML = `server:
  host: 127.0.0.1
  port: 0
defaults:
  model: faux/faux-1
profiles:
  - name: main
    default: true
    instructions: You are main.
  - name: ops
    description: Infrastructure
    trusted: true
`;

/** A gateway built from a real config.yaml (so edits can be written), with every approval card answered "once". */
async function setupFile(yaml = YAML) {
	const t = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const path = join(t.dir, "config.yaml");
	writeFileSync(path, yaml);
	const { models, faux } = fauxModels();
	const core = await createCore(loadConfig(path), { models, updates: { codeDir: t.dir } });
	const cards: { toolName: string; description: string; command: string; choices: string[] }[] = [];
	const answer = (choice: "once" | "deny" = "once") => core.hub.subscribeAll((_sid, e) => {
		if (e.type === "approval.requested" && e.request.kind === "approval") {
			cards.push(e.request);
			core.approvals.answer(e.request.requestId, choice);
		}
	});
	const off = answer();
	const run = async (profile: string, calls: [string, Parameters<typeof fauxToolCall>[1]][], opts: Parameters<typeof core.sessions.create>[1] = {}) => {
		const s = await core.sessions.create(profile, opts);
		const c = collect(core.hub, s.id);
		faux.setResponses([...calls.map(([n, a]) => fauxAssistantMessage([fauxToolCall(n, a)], { stopReason: "toolUse" })), fauxAssistantMessage([fauxText("done")])]);
		await core.sessions.submit(s.id, "go");
		await c.until((e) => e.type === "run.finished");
		return c.events.filter((e) => e.type === "tool.finished") as { resultText: string; isError: boolean }[];
	};
	return { ...t, path, core, faux, cards, run, off, answer };
}

test("self_update: allowed fields change config.yaml (kept as .prev); privileged fields and unknown models are refused", async () => {
	const { core, path, run, cleanup } = await setupFile();
	try {
		const r = await run("main", [["self_update", { description: "Answers questions", thinking: "low" }], ["self_update", { tools: ["files", "shell"] }], ["self_update", { trusted: true }], ["self_update", { model: "nope/none" }], ["self_update", {}]]);
		assert.equal(r[0]!.isError, false, r[0]!.resultText);
		assert.equal(core.profiles.require("main").description, "Answers questions");
		assert.equal(core.profiles.require("main").thinking, "low");
		assert.match(readFileSync(path, "utf8"), /description: Answers questions/);
		assert.match(readFileSync(`${path}.prev`, "utf8"), /name: main\n {4}default: true\n {4}instructions: You are main\.\n/);
		assert.doesNotMatch(readFileSync(`${path}.prev`, "utf8"), /Answers questions/);
		for (const i of [1, 2, 3, 4]) assert.equal(r[i]!.isError, true);
		assert.match(r[1]!.resultText, /cannot change tools/);
		assert.equal(core.profiles.require("main").toolGroups.includes("gateway"), false);
		const audit = core.db.all<{ kind: string; profile: string }>("SELECT kind, profile FROM audit WHERE kind LIKE 'config.%'");
		assert.deepEqual(audit.map((a) => [a.kind, a.profile]), [["config.self_update", "main"]]);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("self skills: written into the profile's own folder after validation; traversal and bad skills are refused; delete works", async () => {
	const { core, dir, run, cleanup } = await setupFile();
	try {
		const md = "---\nname: tidy\ndescription: Tidy the workspace\n---\n\nDelete temp files.\n";
		const r = await run("main", [
			["self_skill_write", { name: "tidy", skillMd: md, files: { "scripts/run.sh": "echo hi" } }],
			["self_skill_write", { name: "../evil", skillMd: md }],
			["self_skill_write", { name: "tidy", skillMd: md, files: { "../../config.yaml": "x" } }],
			["self_skill_write", { name: "tidy", skillMd: md, files: { "/etc/x": "x" } }],
			["self_skill_write", { name: "bad", skillMd: "no frontmatter" }],
			["self_skill_write", { name: "big", skillMd: md.replace("tidy", "big") + "x".repeat(70_000) }],
			["self_skill_delete", { name: "tidy" }],
			["self_skill_delete", { name: "../tidy" }],
		]);
		assert.equal(r[0]!.isError, false, r[0]!.resultText);
		assert.equal(r.slice(1, 6).every((x) => x.isError), true, r.map((x) => x.resultText).join("\n"));
		assert.equal(existsSync(join(dir, "config.yaml.evil")), false);
		assert.equal(r[6]!.isError, false, r[6]!.resultText);
		assert.equal(r[7]!.isError, true);
		assert.equal(existsSync(join(dir, "__KEEP_DIR_PROFILES__", "main", "skills", "tidy")), false);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("gateway tools: offered with the Manage nHermes group only; edits any profile and the gateway; leaves out sharedMemory, secrets, server", async () => {
	const { core, path, dir, run, cleanup } = await setupFile();
	try {
		const names = (profile: string) => (core.agentFor(core.profiles.require(profile)).tools as unknown as { name: string }[]).map((t) => t.name);
		assert.ok(names("ops").includes("gateway_profile_update") && names("ops").includes("gateway_software"));
		assert.ok(names("main").includes("self_update") && !names("main").some((n) => n.startsWith("gateway_")));
		const md = "---\nname: backup-check\ndescription: Check backups\n---\n\nLook.\n";
		const r = await run("ops", [
			["gateway_profile_update", { name: "main", patch: { description: "Front desk", tools: ["files", "self"] } }],
			["gateway_profile_update", { name: "main", patch: { sharedMemory: ["all"] } }],
			["gateway_profile_update", { name: "main", patch: { secrets: ["X"] } }],
			["gateway_profile_add", { config: { name: "research", description: "Reads papers", tools: ["files"] } }],
			["gateway_profile_remove", { name: "ops" }],
			["gateway_profile_remove", { name: "research" }],
			["gateway_update", { patch: { timezone: "Europe/London", defaults: { thinking: "high" } } }],
			["gateway_update", { patch: { server: { port: 1 } } }],
			["gateway_skill_write", { name: "backup-check", skillMd: md }],
			["gateway_skill_write", { name: "backup-check", skillMd: md, profile: "main" }],
			["gateway_skill_delete", { name: "backup-check" }],
			["gateway_software", { action: "status" }],
			["gateway_software", { action: "update" }],
			["gateway_reload", {}],
		]);
		const out = r.map((x, i) => `${i}: ${x.isError ? "ERR " : ""}${x.resultText}`).join("\n");
		const ok = (i: number) => assert.equal(r[i]!.isError, false, out);
		const bad = (i: number) => assert.equal(r[i]!.isError, true, out);
		ok(0);
		assert.equal(core.profiles.require("main").description, "Front desk");
		assert.deepEqual(core.profiles.require("main").toolGroups, ["files", "self"]);
		bad(1);
		bad(2);
		ok(3);
		bad(4);
		ok(5);
		assert.equal(core.profiles.get("research"), undefined);
		ok(6);
		assert.match(readFileSync(path, "utf8"), /timezone: Europe\/London/);
		bad(7);
		ok(8);
		ok(9);
		assert.equal(existsSync(join(dir, "__KEEP_DIR_PROFILES__", "main", "skills", "backup-check", "SKILL.md")), true, "the profile-folder skill was not deleted");
		ok(10);
		assert.equal(existsSync(join(dir, "skills", "backup-check")), false);
		ok(11);
		assert.match(r[11]!.resultText, /"updatable": false/);
		bad(12);
		assert.match(r[12]!.resultText, /not a git checkout/);
		ok(13);
		assert.deepEqual(core.db.all<{ kind: string }>("SELECT kind FROM audit WHERE kind LIKE 'config.%'").map((a) => a.kind), ["config.gateway_profile_update", "config.gateway_profile_add", "config.gateway_profile_remove", "config.gateway_update", "config.gateway_skill_write", "config.gateway_skill_write", "config.gateway_skill_delete", "config.gateway_reload"]);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("config tools: always a card for the owner (even in YOLO), with a diff; deny changes nothing", async () => {
	const { core, path, cards, run, off, answer, cleanup } = await setupFile(`${YAML}    approvals: { mode: off }\n`);
	try {
		const r = await run("ops", [["gateway_profile_update", { name: "main", patch: { description: "Front desk" } }]]);
		assert.equal(r[0]!.isError, false);
		assert.equal(cards.length, 1, "asked although the profile's approvals are off");
		assert.deepEqual(cards[0]!.choices, ["once", "deny"]);
		assert.match(cards[0]!.command, /Change profile "main"/);
		assert.match(cards[0]!.command, /description: \(unset\) → Front desk/);
		// Looking runs in any mode.
		assert.equal(decide({ name: "self_info", arguments: {} }, { mode: "ask", chatRules: [] }).action, "allow");
		// The decision is never reviewable and YOLO does not skip it; each change is answered by itself.
		const d = decide({ name: "self_update", arguments: { description: "x" } }, { mode: "yolo", chatRules: [] });
		assert.ok(d.action === "ask");
		assert.equal(d.reviewable, false);
		assert.deepEqual(d.choices, ["once", "deny"]);
		off();
		const stop = answer("deny");
		const denied = await run("main", [["self_update", { description: "Hacked" }]]);
		stop();
		assert.equal(denied[0]!.isError, true);
		assert.notEqual(core.profiles.require("main").description, "Hacked");
		assert.equal(cards.length, 2);
		// "chat" keeps the answer for this chat only; the older "always" is refused.
		const s = await core.sessions.create("main");
		const ask = core.approvals.ask({ sessionId: s.id, profile: "main", toolName: "bash", command: "x", description: "x", keys: ["git"], choices: ["once", "chat", "deny"] }, new AbortController().signal);
		const pending = core.approvals.pendingFor(s.id)[0]!.requestId;
		assert.throws(() => core.approvals.answer(pending, "always"), /answered with one of/);
		core.approvals.answer(pending, "chat");
		assert.equal(await ask, "chat");
		assert.deepEqual(core.approvals.rules("profile:main"), []);
		assert.deepEqual([core.approvals.chatRules(s.id, "main"), core.approvals.chatRules(s.id, "ops")], [["git"], []], "and for the profile that asked");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("config tools: delegated work and scheduled runs ask the owner; another machine's work is refused", async () => {
	const { core, cards, run, cleanup } = await setupFile();
	try {
		// A change to nHermes handed down by another profile asks the owner, like any other: the card is the gate.
		const parent = await core.sessions.create("main");
		const delegated = await run("ops", [["gateway_profile_update", { name: "main", patch: { description: "Delegated" } }], ["self_info", { gateway: true }]], { parentId: parent.id });
		assert.deepEqual(delegated.map((x) => x.isError), [false, false], "asked and allowed once; looking needs no card");
		assert.deepEqual(cards.map((c) => c.toolName), ["gateway_profile_update"]);
		assert.equal(core.profiles.require("main").description, "Delegated");
		// Work another machine started cannot use the gateway-wide tools or change settings.
		const fromMember = await run("ops", [["gateway_update", { patch: { timezone: "UTC" } }], ["self_update", { description: "x" }], ["self_info", { gateway: true }]], { source: "member:abc" });
		assert.deepEqual(fromMember.map((x) => x.isError), [true, true, true]);
		assert.equal(cards.length, 1, "refused, not asked");
		// A scheduled run asks like any chat.
		const job = await run("ops", [["gateway_reload", {}], ["self_update", { description: "x" }], ["self_info", {}]], { kind: "job" });
		assert.deepEqual(job.map((x) => x.isError), [false, false, false], "asked, and allowed once");
		assert.deepEqual(cards.map((c) => c.toolName), ["gateway_profile_update", "gateway_reload", "self_update"]);
		// A profile without the Manage nHermes tools has no gateway tool to call.
		const direct = await run("main", [["gateway_reload", {}]]);
		assert.equal(direct[0]!.isError, true);
		assert.equal(cards.length, 3);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("config tools: another machine's work may ask to change settings only once this machine lets other machines manage it", async () => {
	const { core, cards, run, cleanup } = await setupFile();
	try {
		const relayed = { source: "member:abc:owner" };
		const off = await run("main", [["self_update", { description: "Relayed" }]], relayed);
		assert.equal(off[0]!.isError, true, "refused while the switch is off");
		assert.equal(cards.length, 0);
		core.members.setManaged(true);
		const on = await run("main", [["self_update", { description: "Relayed" }], ["gateway_update", { patch: { timezone: "UTC" } }]], relayed);
		assert.deepEqual(on.map((x) => x.isError), [false, true], "asked; main has no gateway-wide tools to call");
		assert.deepEqual(cards.map((c) => c.toolName), ["self_update"]);
		assert.equal(core.profiles.require("main").description, "Relayed");
		// Work another machine's profile handed over asks too, now that the switch is on.
		const delegated = await run("main", [["self_update", { description: "Delegated" }]], { source: "member:abc" });
		assert.equal(delegated[0]!.isError, false);
		assert.deepEqual(cards.map((c) => c.toolName), ["self_update", "self_update"]);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("ground rules: configuration is changed only through the self and gateway tools", async () => {
	const { groundRules } = await import("../../src/agent/extensions.ts");
	const text = groundRules(["/etc/nh", "/var/nh"]);
	assert.match(text, /Do not touch them with files or the shell/);
	assert.match(text, /only through the self and gateway tools[^"]*ask the owner/);
	assert.match(text, /`\/etc\/nh` and `\/var\/nh`/);
});
