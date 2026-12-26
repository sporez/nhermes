import assert from "node:assert/strict";
import { test } from "node:test";
import { chatLabel, decide, gatewayFilesPattern, strictest } from "../../src/core/policy.ts";
import { fauxModels, tempDir, testCore } from "../helpers.ts";

const pc = (mode: "ask" | "smart" | "yolo", chatRules: string[] = [], extra = {}) => ({ mode, chatRules, ...extra });
const bash = (command: string) => ({ name: "bash", arguments: { command } });

test("reading never asks, in any mode", () => {
	for (const mode of ["ask", "smart", "yolo"] as const) {
		assert.equal(decide(bash("ls -la /var/log && df -h"), pc(mode)).action, "allow", mode);
		assert.equal(decide({ name: "read", arguments: { path: "notes.txt" } }, pc(mode)).action, "allow", mode);
	}
});

test("a change asks in Ask and Smart (Jev may answer only in Smart) and runs in YOLO", () => {
	const ask = decide(bash("sudo apt-get install -y htop"), pc("ask"));
	assert.equal(ask.action, "ask");
	assert.equal(ask.action === "ask" && ask.reviewable, false);
	const smart = decide(bash("git pull && npm install"), pc("smart"));
	assert.equal(smart.action, "ask");
	assert.ok(smart.action === "ask");
	assert.equal(smart.reviewable, true);
	assert.deepEqual(smart.keys, ["git", "npm"]);
	assert.deepEqual(smart.choices, ["once", "chat", "deny"]);
	assert.equal(smart.chatLabel, "Allow all git and npm commands in this chat");
	assert.equal(decide(bash("rm -rf ./build"), pc("yolo")).action, "allow");
	assert.equal(decide({ name: "write", arguments: { path: "notes.txt", content: "x" } }, pc("smart")).action, "ask");
});

test("a chat answer covers its commands only, and every command in a line must be covered", () => {
	assert.equal(decide(bash("git push"), pc("ask", ["git"])).action, "allow");
	assert.equal(decide(bash("git pull && npm install"), pc("ask", ["git"])).action, "ask");
	assert.equal(decide(bash("git pull && npm install"), pc("ask", ["git", "npm"])).action, "allow");
	assert.equal(decide({ name: "write", arguments: { path: "a.txt", content: "" } }, pc("ask", ["tool:write"])).action, "allow");
	assert.equal(chatLabel(["tool:write"]), "Allow all write calls in this chat");
	assert.equal(chatLabel(["git"], { handedTo: "Ops", run: true }), "Allow all git commands from Ops in this run");
});

test("the deadly commands ask the owner in every mode, call by call; Jev never answers them", () => {
	for (const mode of ["ask", "smart", "yolo"] as const) {
		const d = decide(bash("sudo reboot"), pc(mode, ["sudo reboot", "reboot"]));
		assert.equal(d.action, "ask", mode);
		assert.ok(d.action === "ask");
		assert.equal(d.reviewable, false);
		assert.deepEqual(d.choices, ["once", "deny"]);
	}
	assert.equal(decide(bash("grep reboot /var/log/syslog"), pc("ask")).action, "allow", "a word in an argument is not the command");
});

test("changes to nHermes ask in every mode, one by one; nothing said before covers the next", () => {
	for (const mode of ["ask", "smart", "yolo"] as const) {
		// An answer from before, when one could be given for the rest of a chat, counts for nothing.
		const d = decide({ name: "gateway_profile_update", arguments: { name: "main", patch: { approvals: { mode: "yolo" } } } }, pc(mode, ["config:gateway_profile_update", "tool:gateway_profile_update"]));
		assert.ok(d.action === "ask", mode);
		assert.equal(d.reviewable, false);
		assert.deepEqual([d.keys, d.choices], [[], ["once", "deny"]]);
	}
});

test("the gateway's own files are refused in every mode; workspaces and skills are not its files", () => {
	const home = process.env.HOME;
	process.env.HOME = "/home/owner";
	const gatewayFiles = gatewayFilesPattern("/home/owner/.config/nhermes", "/home/owner/.local/share/nhermes", ["/home/owner/.pi/agent/auth.json"]);
	process.env.HOME = home;
	for (const mode of ["ask", "smart", "yolo"] as const) {
		assert.equal(decide(bash("cat ~/.config/nhermes/secrets.env"), pc(mode, [], { gatewayFiles })).action, "deny", mode);
		assert.equal(decide({ name: "read", arguments: { path: "/home/owner/.local/share/nhermes/app.sqlite" } }, pc(mode, [], { gatewayFiles })).action, "deny", mode);
		assert.equal(decide({ name: "read", arguments: { path: "/home/owner/.pi/agent/auth.json" } }, pc(mode, [], { gatewayFiles })).action, "deny", mode);
	}
	assert.equal(decide(bash("cd ~/.config/nhermes/skills/homeapi && ./homeapi status"), pc("yolo", [], { gatewayFiles })).action, "allow");
	assert.equal(decide(bash("ls /home/owner/.local/share/nhermes/workspaces"), pc("ask", [], { gatewayFiles })).action, "allow");
	assert.equal(decide(bash("ls ~/.config/nhermes"), pc("yolo", [], { gatewayFiles })).action, "deny");
	const nested = gatewayFilesPattern("/srv/nh", "/srv/nh/data");
	assert.equal(decide(bash("touch /srv/nh/data/workspaces/main/notes.txt"), pc("yolo", [], { gatewayFiles: nested })).action, "allow", "a data folder inside the config folder");
	assert.equal(decide(bash("cat /srv/nh/data/app.sqlite"), pc("yolo", [], { gatewayFiles: nested })).action, "deny");
});

test("delegated work runs in the strictest mode along its chain", () => {
	assert.equal(strictest(["yolo", "ask"]), "ask");
	assert.equal(strictest(["smart", "yolo"]), "smart");
	assert.equal(strictest(["yolo"]), "yolo");
});

test("an answer a card did not offer is refused, and the request goes on waiting; another machine's card offers what it offered", async () => {
	const { forwardedRequest } = await import("../../src/core/approvals.ts");
	const { dir, cleanup } = await tempDir();
	const core = await testCore(dir, { models: fauxModels().models });
	try {
		const s = await core.sessions.create("main");
		const asked = core.approvals.ask({ sessionId: s.id, profile: "main", toolName: "bash", command: "reboot", description: "reboot", keys: [], choices: ["once", "deny"] }, new AbortController().signal);
		const id = core.approvals.pendingFor(s.id)[0]!.requestId;
		for (const choice of ["chat", "always", ""]) assert.throws(() => core.approvals.answer(id, choice), /answered with one of: once, deny/);
		assert.equal(core.approvals.pendingFor(s.id).length, 1);
		assert.equal(core.approvals.answer(id, "deny"), true);
		assert.equal(await asked, "deny");
		assert.equal(core.approvals.answer(id, "once"), false, "answered once");
	} finally {
		await core.close();
		await cleanup();
	}
	assert.deepEqual(forwardedRequest({ choices: ["once", "chat", "deny"] }).choices, ["once", "chat", "deny"]);
	assert.deepEqual([forwardedRequest({}).choices, forwardedRequest({ choices: ["always"] }).choices, forwardedRequest({ choices: ["once"] }).choices], [["deny"], ["deny"], ["once", "deny"]], "what it did not offer is not made up here");
});

test("an approval from another machine names it once", async () => {
	const { fromMachine } = await import("../../src/core/approvals.ts");
	assert.equal(fromMachine("beta", "run a command as root"), "from beta: run a command as root");
	assert.equal(fromMachine("beta", "from beta: run a command as root"), "from beta: run a command as root");
});
