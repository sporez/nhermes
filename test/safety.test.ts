// The tests cannot harm the machine they run on (test/safety.ts): what may reach a shell, that nothing gets around
// it, and that dangerous commands are written only where they are judged as text and never run.
import assert from "node:assert/strict";
import { globSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Connection, localDaemon } from "@earendil-works/pi-env";
import { collect, fauxModels, tempDir, testConfig, testCore } from "./helpers.ts";
import { refusal, refused } from "./safety.ts";

test("only commands that print, or make something in their own folder, may run", () => {
	for (const line of ["echo hi", "mkdir -p a/b && touch a/b/c.txt; echo made", "env | grep -i -E 'key|token' ; echo HOME=$HOME", "echo err >&2; exit 3", "./missing/reboot now"]) assert.equal(refusal(line), undefined, line);
	for (const line of [
		"sudo true",
		"/usr/bin/sudo true",
		"\\sudo true",
		"'sudo' true",
		"echo ok && sudo true",
		"echo ok; rm -rf x",
		"rm x",
		"echo $(rm x)",
		"echo `rm x`",
		'echo "$(rm x)"',
		"env rm x",
		"(rm x)",
		"$CMD x",
		"echo x > file",
		"mkdir /srv/reports",
		"mkdir ../reports",
		"mkdir a/../../reports",
		"mkdir ~/reports",
		"mkdir $HOME/reports",
		"mkdir missing",
		"curl https://example.com",
		"python3 -c 'print(1)'",
		"xdotool click 1",
	])
		assert.ok(refusal(line), line);
	assert.ok(refusal(["echo", "hi"]), "a program started without a shell");
});

// `uname` is harmless, should a new Pi run commands some other way and this fail.
test("a command off the list does not run, on this machine or over pi-env", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const config = testConfig(dir, [
		{ name: "main", default: true },
		{ name: "nas", host: { ssh: { host: "nas.invalid", cwd: dir } } },
	]);
	const core = await testCore(dir, { models, config, connectHost: () => new Connection({ command: [localDaemon()] }) });
	try {
		for (const profile of ["main", "nas"]) {
			const s = await core.sessions.create(profile);
			const c = collect(core.hub, s.id);
			faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "uname" })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("ok")])]);
			await core.sessions.submit(s.id, "go");
			const done = await c.until((e) => e.type === "tool.finished");
			assert.ok(done.type === "tool.finished" && done.isError && /Refused by test\/safety\.ts/.test(done.resultText), `${profile}: ${JSON.stringify(done)}`);
			await c.until((e) => e.type === "run.finished");
		}
		assert.deepEqual(refused, ["uname", "uname"]);
	} finally {
		refused.length = 0; // Refused on purpose: this file has not failed.
		await core.close();
		await cleanup();
	}
});

test("the home folder is a temporary one", () => {
	assert.ok(realpathSync(homedir()).startsWith(realpathSync(tmpdir())), homedir());
});

test("dangerous commands are written only in the tests that judge them as text", () => {
	const root = join(import.meta.dirname, "..");
	// These hand the text to the rules in core/ and start no shell.
	const judged = ["test/core/classify.test.ts", "test/core/policy.test.ts", "test/safety.test.ts", "test/safety.ts"];
	const dangerous = /(?<!\.\/missing\/)\b(sudo|doas|rm\s+-\w*[rRf]\w*|mkfs[.\w]*|wipefs|dd\s+if=|(zpool|zfs)\s+destroy|curl\b[^"`]*\|\s*(ba)?sh)\b|\/dev\/(sd|disk|nvme)/;
	const files = globSync(["test/**/*.{ts,mjs}", "scripts/panel-dev.ts"], { cwd: root });
	assert.ok(files.length > 100);
	const found = files
		.filter((f) => !judged.includes(f))
		.flatMap((f) => readFileSync(join(root, f), "utf8").split("\n").flatMap((l, i) => (dangerous.test(l) ? [`${f}:${i + 1} ${l.trim()}`] : [])));
	assert.deepEqual(found, []);
	for (const f of judged.slice(0, 2)) assert.doesNotMatch(readFileSync(join(root, f), "utf8"), /fauxToolCall\("bash"/, `${f} starts no shell`);
});
