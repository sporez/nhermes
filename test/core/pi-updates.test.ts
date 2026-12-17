// Updates of Pi on this machine: the check against npm, reminders and dismissing one, the update tried in a test
// copy first (a test failing with both releases does not stop it, one failing with the new release alone does),
// and what a start does about it (core/pi-boot.ts): putting a Pi updated here back after `npm ci`, copying the
// store aside before the first start on a new Pi, and going back when starts keep failing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { installedPi, MAX_START_ATTEMPTS, PI_PACKAGES, prepareStart, readOverride, readUpgrade, writeOverride, writeUpgrade } from "../../src/core/pi-boot.ts";
import { type FetchJson, parseTestReport, PiUpdates, type Run } from "../../src/core/pi-updates.ts";
import { UpdateError } from "../../src/core/updates.ts";
import { AppDb } from "../../src/store/db.ts";
import { tempDir } from "../helpers.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();

/** Writes the six packages' installed versions under `dir`. */
function install(dir: string, version: string): void {
	for (const p of PI_PACKAGES) {
		mkdirSync(join(dir, "node_modules", p), { recursive: true });
		writeFileSync(join(dir, "node_modules", p, "package.json"), JSON.stringify({ name: p, version }));
	}
}

/** A gateway checkout pinning `pinned`, with it installed. */
function checkout(dir: string, pinned: string): string {
	const code = join(dir, "code");
	mkdirSync(join(code, "test"), { recursive: true });
	writeFileSync(join(code, "package.json"), JSON.stringify({ name: "nhermes", dependencies: Object.fromEntries(PI_PACKAGES.map((p) => [p, pinned])) }, null, 2));
	writeFileSync(join(code, "package-lock.json"), "{}");
	writeFileSync(join(code, "test", "a.test.ts"), "");
	writeFileSync(join(code, ".gitignore"), "node_modules\n");
	git(code, "init", "-q", "-b", "main");
	git(code, "add", ".");
	git(code, "commit", "-q", "-m", "first");
	install(code, pinned);
	return code;
}

function registry(latest: Record<string, string>, extra: { engines?: string; fail?: boolean } = {}): FetchJson {
	return async (url) => {
		if (extra.fail) throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org");
		const name = decodeURIComponent(url.slice(url.indexOf("@")));
		const v = latest[name] ?? latest["*"]!;
		const versions: Record<string, unknown> = Object.fromEntries(["1.10.0", "1.11.0", "1.12.0", "1.13.0"].filter((x) => x <= v).map((x) => [x, {}]));
		versions[v] = extra.engines ? { engines: { node: extra.engines } } : {};
		return { "dist-tags": { latest: v }, versions };
	};
}

const report = (failed: { file: string; name: string }[], tests = 5) =>
	[`ℹ tests ${tests}`, `ℹ pass ${tests - failed.length}`, `ℹ fail ${failed.length}`, ...(failed.length ? ["", "✖ failing tests:", ""] : []), ...failed.flatMap((t) => [`test at ${t.file}:3:1`, `✖ ${t.name} (5.2ms)`, "  Error: no"])].join("\n");

type Scenario = { typecheck?: number; failNew?: { file: string; name: string }[]; failOld?: { file: string; name: string }[]; installHere?: number };

/** Plays npm and node for an update: installs write node_modules, tests answer as the scenario says. */
function fakeRun(sc: Scenario, calls: string[]): Run {
	return async (cmd, args, { cwd }) => {
		calls.push(`${cmd} ${args.filter((a) => !a.startsWith("--") && !a.startsWith("@")).join(" ")} @${cwd.split("/").at(-1)}`);
		const pins = () => (JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies[PI_PACKAGES[0]!]!;
		const pkgArg = args.find((a) => a.startsWith("@earendil-works/"));
		if (cmd === "npm" && args[0] === "install" && pkgArg) {
			if (cwd.endsWith("code") && sc.installHere) return { code: sc.installHere, output: "npm ERR! network" };
			install(cwd, pkgArg.slice(pkgArg.lastIndexOf("@") + 1));
			return { code: 0, output: "" };
		}
		if (cmd === "npm" && (args[0] === "install" || args[0] === "ci")) {
			install(cwd, pins());
			return { code: 0, output: "" };
		}
		if (cmd === "npm" && args[0] === "run") return { code: sc.typecheck ?? 0, output: sc.typecheck ? "src/x.ts(1,1): error TS2305: no such export" : "" };
		if (cmd === "npm" && args[0] === "test") return { code: sc.failNew?.length ? 1 : 0, output: report(sc.failNew ?? []) };
		if (cmd === "node") {
			const failing = (sc.failOld ?? []).filter((t) => args.includes(t.file));
			return { code: failing.length ? 1 : 0, output: report(failing, 1) };
		}
		return { code: 0, output: "" };
	};
}

async function setup(pinned = "1.10.0") {
	const t = await tempDir();
	const code = checkout(t.dir, pinned);
	const dataDir = join(t.dir, "data");
	mkdirSync(dataDir);
	return { ...t, code, dataDir, db: new AppDb(":memory:") };
}

test("the check takes the newest release all six have, reminds once per release, and says what stands in the way", async () => {
	const s = await setup();
	let changed = 0;
	try {
		let fetchJson = registry({ "*": "1.11.0" });
		const pi = new PiUpdates(s.db, { dataDir: s.dataDir, codeDir: s.code, fetchJson: (u) => fetchJson(u), changed: () => void changed++ });
		const before = pi.status();
		assert.deepEqual([before.installed, before.pinned, before.latest, before.available, before.notify, before.canUpdate, before.lastCheck], ["1.10.0", "1.10.0", null, false, false, false, null]);

		let st = await pi.check();
		assert.deepEqual([st.latest, st.available, st.notify, st.canUpdate, st.reason], ["1.11.0", true, true, true, null]);
		assert.equal(st.notesUrl, "https://github.com/earendil-works/pi/releases/tag/v1.11.0");
		assert.equal(typeof st.lastCheck, "number");
		assert.equal(changed, 1);
		await pi.check();
		assert.equal(changed, 1, "the same release again is no change");

		st = pi.dismiss("1.11.0");
		assert.deepEqual([st.available, st.notify, st.dismissed, st.canUpdate], [true, false, "1.11.0", true], "dismissed: no reminder, still updatable");

		// One package lags behind: the release all six have is the one offered.
		fetchJson = registry({ "*": "1.12.0", "@earendil-works/pi-env": "1.11.0" });
		st = await pi.check();
		assert.equal(st.latest, "1.11.0");
		fetchJson = registry({ "*": "1.12.0" });
		st = await pi.check();
		assert.deepEqual([st.latest, st.notify], ["1.12.0", true], "a newer release reminds again");

		fetchJson = registry({ "*": "1.13.0" }, { engines: ">=99.0.0" });
		st = await pi.check();
		assert.deepEqual([st.available, st.canUpdate], [true, false]);
		assert.match(st.reason ?? "", /needs Node 99\.0\.0 or newer/);

		fetchJson = registry({}, { fail: true });
		await assert.rejects(pi.check(), (e: unknown) => e instanceof UpdateError && e.status === 503 && /Could not reach npm/.test(e.message));
		assert.equal(pi.status().latest, "1.13.0", "a failed check keeps the last answer");
	} finally {
		s.db.close();
		await s.cleanup();
	}
});

test("an update is tried in a test copy, installed here only after the tests pass, and restarts the gateway", async () => {
	const s = await setup();
	const calls: string[] = [];
	let restarts = 0;
	try {
		const pi = new PiUpdates(s.db, { dataDir: s.dataDir, codeDir: s.code, fetchJson: registry({ "*": "1.11.0" }), run: fakeRun({}, calls), restart: () => void restarts++, canRestart: () => true });
		await pi.check();
		const lines: string[] = [];
		const updating = pi.update("run.a1", (l) => void lines.push(l));
		assert.equal(pi.status().running, "run.a1");
		await assert.rejects(pi.update("run.a2", () => {}), /already under way/);
		const r = await updating;
		assert.deepEqual(r, { installed: true, restarting: true });
		assert.deepEqual(calls, ["npm install @test-copy", "npm run typecheck @test-copy", "npm test @test-copy", "npm install @code"]);
		assert.match(lines.join("\n"), /test copy[\s\S]*All 5 tests passed[\s\S]*Installing Pi 1\.11\.0 on this gateway[\s\S]*Restarting/);
		assert.equal(installedPi(s.code), "1.11.0");
		assert.equal(git(s.code, "status", "--porcelain"), "", "the checkout stays clean for software updates");
		assert.deepEqual(readOverride(s.dataDir)?.version, "1.11.0");
		const u = readUpgrade(s.dataDir);
		assert.deepEqual([u?.from, u?.to, u?.phase, u?.action], ["1.10.0", "1.11.0", "restarting", "run.a1"]);
		assert.ok(!existsSync(join(s.dataDir, "pi-update", "test-copy")), "the test copy is removed");
		await new Promise((res) => setTimeout(res, 700));
		assert.equal(restarts, 1);
		assert.deepEqual([pi.status().running, pi.status().lastAction], [null, "run.a1"]);
	} finally {
		s.db.close();
		await s.cleanup();
	}
});

test("a test failing with both releases does not stop an update; one failing with the new release alone does", async () => {
	const browser = { file: "test/computer/browser.test.ts", name: "browser workflow" };
	const engine = { file: "test/upstream/durable-contract.test.ts", name: "tool output reaches the events" };
	for (const sc of [
		{ failNew: [browser], failOld: [browser], installs: true },
		{ failNew: [browser, engine], failOld: [browser], installs: false },
		{ typecheck: 1, installs: false },
	]) {
		const s = await setup();
		const calls: string[] = [];
		try {
			const pi = new PiUpdates(s.db, { dataDir: s.dataDir, codeDir: s.code, fetchJson: registry({ "*": "1.11.0" }), run: fakeRun(sc, calls) });
			await pi.check();
			const lines: string[] = [];
			const r = await pi.update("run.b", (l) => void lines.push(l));
			const text = lines.join("\n");
			assert.equal(r.installed, sc.installs, text);
			assert.equal(installedPi(s.code), sc.installs ? "1.11.0" : "1.10.0");
			assert.equal(readOverride(s.dataDir)?.version, sc.installs ? "1.11.0" : undefined);
			if (sc.typecheck) assert.match(text, /does not fit it:\nsrc\/x\.ts.*error TS2305[\s\S]*Nothing on this gateway was changed/);
			else if (sc.installs) {
				assert.match(text, /fails with Pi 1\.11\.0; running it with Pi 1\.10\.0[\s\S]*fails with Pi 1\.10\.0 too[\s\S]*browser workflow/);
				assert.ok(calls.includes("npm ci @test-copy") && calls.includes("node test/computer/browser.test.ts @test-copy"), calls.join("\n"));
				assert.match(text, /Restart the gateway on its machine/, "nothing restarts it here");
			} else assert.match(text, /this test fails with Pi 1\.11\.0 and not with Pi 1\.10\.0:\ntool output reaches the events \(test\/upstream\/durable-contract\.test\.ts\)[\s\S]*Nothing on this gateway was changed/);
		} finally {
			s.db.close();
			await s.cleanup();
		}
	}
});

test("a failed install here puts the release before back", async () => {
	const s = await setup();
	const calls: string[] = [];
	try {
		const pi = new PiUpdates(s.db, { dataDir: s.dataDir, codeDir: s.code, fetchJson: registry({ "*": "1.11.0" }), run: fakeRun({ installHere: 1 }, calls) });
		await pi.check();
		const lines: string[] = [];
		assert.equal((await pi.update("run.c", (l) => void lines.push(l))).installed, false);
		assert.match(lines.at(-1) ?? "", /installing it here failed \(npm ERR! network\)\. Pi 1\.10\.0 is back in place\./);
		assert.equal(calls.at(-1), "npm ci @code");
		assert.equal(installedPi(s.code), "1.10.0");
		assert.equal(readUpgrade(s.dataDir), undefined);
	} finally {
		s.db.close();
		await s.cleanup();
	}
});

test("a start puts a Pi updated here back after npm ci, copies the store aside first, and goes back when starts keep failing", async () => {
	const s = await setup();
	const ran: string[] = [];
	const run = (cmd: string, args: string[], cwd: string) => {
		ran.push(`${cmd} ${args[0]}`);
		const pkgArg = args.find((a) => a.startsWith("@earendil-works/"));
		install(cwd, pkgArg ? pkgArg.slice(pkgArg.lastIndexOf("@") + 1) : "1.10.0");
		return "";
	};
	try {
		writeFileSync(join(s.dataDir, "durable.sqlite"), "store at 1.10.0");
		// Installed and restarting; a software update's npm ci put the pinned release back meanwhile.
		writeOverride(s.dataDir, { version: "1.11.0", pinned: "1.10.0", at: 0 });
		writeUpgrade(s.dataDir, { from: "1.10.0", to: "1.11.0", phase: "restarting", attempts: 0, action: "run.x", at: 0 });
		let did = prepareStart(s.dataDir, s.code, run);
		assert.deepEqual(ran, ["npm install"]);
		assert.equal(installedPi(s.code), "1.11.0");
		assert.match(did.join("\n"), /put Pi 1\.11\.0 back in place[\s\S]*durable\.sqlite copied aside/);
		assert.equal(readFileSync(join(s.dataDir, "pi-update", "durable-before", "durable.sqlite"), "utf8"), "store at 1.10.0");
		assert.deepEqual([readUpgrade(s.dataDir)?.phase, readUpgrade(s.dataDir)?.attempts], ["starting", 1]);

		// The new Pi migrates the store, and the start fails; then fails again.
		writeFileSync(join(s.dataDir, "durable.sqlite"), "store at 1.11.0");
		for (let i = 1; i < MAX_START_ATTEMPTS; i++) prepareStart(s.dataDir, s.code, run);
		did = prepareStart(s.dataDir, s.code, run);
		assert.match(did[0] ?? "", /did not start with Pi 1\.11\.0; went back to Pi 1\.10\.0/);
		assert.equal(ran.at(-1), "npm ci");
		assert.equal(installedPi(s.code), "1.10.0");
		assert.equal(readFileSync(join(s.dataDir, "durable.sqlite"), "utf8"), "store at 1.10.0", "the store as it was before");
		assert.equal(readOverride(s.dataDir), undefined);
		assert.equal(readUpgrade(s.dataDir)?.phase, "failed");

		// The record goes to the action once, then is forgotten.
		const db = new AppDb(":memory:");
		const pi = new PiUpdates(db, { dataDir: s.dataDir, codeDir: s.code });
		const u = pi.afterStart();
		assert.deepEqual([u?.phase, u?.action], ["failed", "run.x"]);
		assert.match(u?.message ?? "", /did not start with Pi 1\.11\.0, so it went back to Pi 1\.10\.0/);
		assert.equal(pi.afterStart(), undefined);
		db.close();

		// Once package.json pins the release, this machine no longer keeps its own.
		writeOverride(s.dataDir, { version: "1.10.0", pinned: "1.9.0", at: 0 });
		did = prepareStart(s.dataDir, s.code, run);
		assert.match(did.join("\n"), /now pins Pi 1\.10\.0/);
		assert.equal(readOverride(s.dataDir), undefined);
	} finally {
		s.db.close();
		await s.cleanup();
	}
});

test("a start that gets up finishes the update: done once, then forgotten", async () => {
	const s = await setup("1.11.0");
	try {
		writeUpgrade(s.dataDir, { from: "1.10.0", to: "1.11.0", phase: "restarting", attempts: 0, action: "run.y", at: 0 });
		prepareStart(s.dataDir, s.code, () => "");
		const pi = new PiUpdates(s.db, { dataDir: s.dataDir, codeDir: s.code });
		const u = pi.afterStart();
		assert.deepEqual([u?.phase, u?.message], ["done", "Pi 1.11.0 is running."]);
		assert.equal(pi.afterStart(), undefined);
		assert.equal(readUpgrade(s.dataDir), undefined);
	} finally {
		s.db.close();
		await s.cleanup();
	}
});

test("the test report's failing tests are read with their files", () => {
	const out = ["✔ fine (1ms)", "ℹ tests 3", "ℹ fail 2", "", "✖ failing tests:", "", "test at test/a.test.ts:3:1", "✖ one (12.5ms)", "  Error: x", "    at y", "", "test at test/b.test.ts:9:1", "✖ two, with (parentheses) (1.2s)"].join("\n");
	assert.deepEqual(parseTestReport(out), { tests: 3, failed: [{ file: "test/a.test.ts", name: "one" }, { file: "test/b.test.ts", name: "two, with (parentheses)" }] });
	assert.deepEqual(parseTestReport("ℹ tests 4\nℹ pass 4"), { tests: 4, failed: [] });
});
