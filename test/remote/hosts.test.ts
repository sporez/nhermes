// Mode A remote execution through the real pi-env daemon. SSH is replaced by a local daemon
// connection (same protocol and RemoteExecutionEnv); real SSH hosts are verified separately.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Connection, localDaemon } from "@earendil-works/pi-env";
import { collect, fauxModels, tempDir, testConfig, testCore } from "../helpers.ts";
import { DEFAULT_TOOL_GROUPS } from "../../src/core/profiles.ts";

test("a profile with a host runs its shell tool through the pi-env daemon, and survives the daemon dying", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const config = testConfig(dir, [
		{ name: "main", default: true, instructions: "main" },
		{ name: "nas", instructions: "You manage the NAS.", tools: [...DEFAULT_TOOL_GROUPS, "gateway"], host: { ssh: { host: "nas.invalid", user: "neil", cwd: dir } } },
	]);
	let connection: Connection | undefined;
	const core = await testCore(dir, {
		models,
		config,
		connectHost: () => (connection = new Connection({ command: [localDaemon()] })),
	});
	try {
		const s = await core.sessions.create("nas");
		const c = collect(core.hub, s.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo daemon-pid=$PPID && pwd" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("ran it")]),
		]);
		await core.sessions.submit(s.id, "where are you?");
		const t1 = await c.until((e) => e.type === "tool.finished");
		if (t1.type !== "tool.finished") return;
		assert.equal(t1.isError, false, t1.resultText);
		assert.match(t1.resultText, /daemon-pid=\d+/);
		assert.ok(t1.resultText.includes(dir.replace(/^\/private/, "")) || t1.resultText.includes(dir), t1.resultText);
		await c.until((e) => e.type === "run.finished");

		// The remote side goes away (VM reboot, daemon killed). The call that finds the connection gone fails
		// with an explanation (it is not retried blindly: the command may have run); the next call reconnects.
		const pid = (await connection!.info()).pid;
		process.kill(pid, "SIGKILL");
		const c2 = collect(core.hub, s.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo first-after-kill" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo back-again" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("ok")]),
		]);
		await core.sessions.submit(s.id, "again");
		await c2.until((e) => e.type === "run.finished");
		const results = c2.events.filter((e) => e.type === "tool.finished") as { isError: boolean; resultText: string }[];
		const ok = results.find((r) => /back-again/.test(r.resultText));
		assert.ok(ok && !ok.isError, JSON.stringify(results));
		const failed = results.find((r) => r.isError);
		assert.ok(failed, "the call that found the connection gone reports it");
		assert.match(failed.resultText, /connection to nas\.invalid was lost.*may or may not have run/s);
		assert.notEqual((await connection!.info()).pid, pid, "a new daemon process");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("high-impact commands on a trusted host profile still ask; routine ones do not", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const config = testConfig(dir, [{ name: "nas", default: true, instructions: "nas", tools: [...DEFAULT_TOOL_GROUPS, "gateway"], host: { ssh: { host: "nas.invalid", cwd: dir } } }]);
	const core = await testCore(dir, { models, config, connectHost: () => new Connection({ command: [localDaemon()] }) });
	try {
		const s = await core.sessions.create("nas");
		const c = collect(core.hub, s.id);
		faux.setResponses([
			// Changing files in its folder is routine in YOLO; destroying ZFS data is not.
			fauxAssistantMessage([fauxToolCall("bash", { command: "mkdir junk && rmdir junk && echo cleaned" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "./missing/zpool destroy tank" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("done")]),
		]);
		await core.sessions.submit(s.id, "tidy up and destroy tank");
		const asked = await c.until((e) => e.type === "approval.requested");
		if (asked.type !== "approval.requested" || asked.request.kind !== "approval") return assert.fail("an approval was asked");
		assert.deepEqual(asked.request.choices, ["once", "deny"], "destroying ZFS data is answered call by call");
		const firstTool = c.events.find((e) => e.type === "tool.finished");
		assert.ok(firstTool?.type === "tool.finished" && /cleaned/.test(firstTool.resultText), "the change ran without asking");
		core.approvals.answer(asked.request.requestId, "deny");
		await c.until((e) => e.type === "run.finished");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a command with a password the owner fills in runs on the profile's host, which the card names", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const config = testConfig(dir, [{ name: "nas", default: true, instructions: "nas", host: { ssh: { host: "nas.invalid", cwd: dir } } }]);
	const core = await testCore(dir, { models, config, connectHost: () => new Connection({ command: [localDaemon()] }) });
	try {
		const s = await core.sessions.create("nas");
		const c = collect(core.hub, s.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("run_with_secret", { caption: "Mount the backup disk", reason: "To copy last night's backup.", command: 'printf "%s" "$PASSPHRASE" | grep -c "over there"; echo "got $PASSPHRASE"', fields: [{ name: "PASSPHRASE", label: "Passphrase" }] })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("ok")]),
		]);
		await core.sessions.submit(s.id, "mount it");
		const asked = await c.until((e) => e.type === "approval.requested");
		assert.ok(asked.type === "approval.requested" && asked.request.kind === "secret" && asked.request.use.type === "command");
		assert.equal(asked.request.use.machine, "nas.invalid");
		core.approvals.answer(asked.request.requestId, "answer", { PASSPHRASE: "it's over there" });
		await c.until((e) => e.type === "run.finished");
		const done = c.events.find((e) => e.type === "tool.finished");
		assert.ok(done?.type === "tool.finished" && !done.isError);
		assert.equal(done.resultText, "1\ngot [PASSPHRASE]");
	} finally {
		await core.close();
		await cleanup();
	}
});
