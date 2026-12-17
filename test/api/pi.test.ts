// Pi updates over the client API: the status with its reminder, a check, dismissing a release, `pi.changed` for the
// red dot, and the update as an action whose lines show its progress (npm and the tests are played by fakes).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PI_PACKAGES } from "../../src/core/pi-boot.ts";
import type { FetchJson, Run } from "../../src/core/pi-updates.ts";
import { startServer } from "../../src/server.ts";
import { TOKEN, tempDir, testConfig, testCore } from "../helpers.ts";
import { ApiSocketClient, http } from "./client.ts";

type Obj = Record<string, any>;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();

function install(dir: string, version: string): void {
	for (const p of PI_PACKAGES) {
		mkdirSync(join(dir, "node_modules", p), { recursive: true });
		writeFileSync(join(dir, "node_modules", p, "package.json"), JSON.stringify({ name: p, version }));
	}
}

test("pi: status, check, dismiss with pi.changed, and an update whose lines show how it went", async () => {
	const t = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const code = join(t.dir, "code");
	mkdirSync(join(code, "test"), { recursive: true });
	writeFileSync(join(code, "package.json"), JSON.stringify({ dependencies: Object.fromEntries(PI_PACKAGES.map((p) => [p, "1.10.0"])) }));
	writeFileSync(join(code, "test", "a.test.ts"), "");
	writeFileSync(join(code, ".gitignore"), "node_modules\n");
	git(code, "init", "-q", "-b", "main");
	git(code, "add", ".");
	git(code, "commit", "-q", "-m", "first");
	install(code, "1.10.0");
	const fetchJson: FetchJson = async () => ({ "dist-tags": { latest: "1.11.0" }, versions: { "1.11.0": {} } });
	let release!: () => void;
	const testsRun = new Promise<void>((r) => (release = r));
	const run: Run = async (cmd, args, { cwd }) => {
		const pkg = args.find((a) => a.startsWith("@earendil-works/"));
		if (pkg) install(cwd, pkg.slice(pkg.lastIndexOf("@") + 1));
		else if (args[0] === "install") install(cwd, (JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as Obj).dependencies[PI_PACKAGES[0]!]);
		if (args[0] === "test") {
			await testsRun;
			return { code: 0, output: "ℹ tests 12\nℹ pass 12" };
		}
		return { code: 0, output: "" };
	};
	let restarts = 0;
	const core = await testCore(t.dir, { config: testConfig(t.dir), updates: { codeDir: code, installPackages: () => {}, restart: () => void restarts++, managed: true }, piUpdates: { fetchJson, run, codeDir: code } });
	const server = await startServer(core, { host: "127.0.0.1", port: 0, federationPort: null });
	const call = http(server.port);
	const app = await ApiSocketClient.connect(server.port);
	try {
		assert.ok(((await call<Obj>("GET /")).features as string[]).includes("pi.updates"));
		let pi = await call<Obj>("GET /pi");
		assert.deepEqual([pi.installed, pi.latest, pi.available, pi.notify, pi.canUpdate, pi.runningActionId], ["1.10.0", null, false, false, false, null]);
		await assert.rejects(call("POST /actions", { kind: "piUpdate" }), (e: { code: string; message: string }) => e.code === "conflict" && /No newer Pi is known yet/.test(e.message));

		pi = await app.call<Obj>("pi.check");
		await app.waitEvent("pi.changed");
		assert.deepEqual([pi.latest, pi.available, pi.notify, pi.canUpdate, pi.notesUrl], ["1.11.0", true, true, true, "https://github.com/earendil-works/pi/releases/tag/v1.11.0"]);
		assert.equal(typeof pi.lastCheck, "number");
		assert.ok(pi.lastCheck > 1_700_000_000_000, "milliseconds, as every time in the API");

		const changes = app.eventsOf("pi.changed").length;
		pi = await call<Obj>("POST /pi/dismiss", { version: "1.11.0" });
		assert.deepEqual([pi.notify, pi.dismissed, pi.canUpdate], [false, "1.11.0", true]);
		await app.waitEvent(() => app.eventsOf("pi.changed").length > changes);
		await assert.rejects(call("POST /pi/dismiss", {}), (e: { code: string }) => e.code === "invalid_params");

		const started = (await call<{ action: Obj }>("POST /actions", { kind: "piUpdate" })).action;
		assert.deepEqual([started.kind, started.status], ["piUpdate", "running"]);
		pi = await call<Obj>("GET /pi");
		assert.deepEqual([pi.runningActionId, pi.lastActionId, pi.canUpdate], [started.id, started.id, false]);
		await assert.rejects(call("POST /actions", { kind: "piUpdate" }), (e: { code: string; message: string }) => e.code === "conflict" && /already under way/.test(e.message));
		const midway = (await call<{ action: Obj }>("GET /actions/" + started.id)).action;
		assert.match(midway.lines.join("\n"), /test copy[\s\S]*Running the tests/);
		release();
		await app.waitEvent(() => app.eventsOf("pi.changed").length > changes + 2);
		const after = (await call<{ action: Obj }>("GET /actions/" + started.id)).action;
		assert.equal(after.status, "running", "running until the gateway comes back on the new Pi");
		assert.match(after.lines.join("\n"), /All 12 tests passed[\s\S]*Installing Pi 1\.11\.0 on this gateway[\s\S]*Restarting the gateway/);
		await new Promise((r) => setTimeout(r, 700));
		assert.equal(restarts, 1);
		pi = await call<Obj>("GET /pi");
		assert.deepEqual([pi.installed, pi.pinned, pi.available, pi.notify, pi.runningActionId], ["1.11.0", "1.10.0", false, false, null]);
	} finally {
		await app.close();
		await server.close();
		await core.close();
		await t.cleanup();
	}
});
