// Updates of Pi, the engine's six packages, on this machine. A daily check asks npm for the newest release all six
// have; the owner starts an update (never the gateway by itself). The update is tried in a test copy of the
// gateway first: the release installed there, the code type-checked against it, and the test suite run. A test that
// fails is run again with the current release, and only a test that fails with the new release alone stops the
// update. Then the release goes into this gateway (core/pi-boot.ts says how it stays) and the gateway restarts.
// Nothing changes here before the tests pass. Child processes get the profiles' scrubbed environment: no keys.
import { spawn, execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { scrubbedShellEnv } from "../config.ts";
import { logger } from "../log.ts";
import type { AppDb } from "../store/db.ts";
import {
	compareVersions,
	installArgs,
	installedPi,
	markStarted,
	npmCommand,
	PI_PACKAGES,
	type PiUpgrade,
	pinnedPi,
	readUpgrade,
	reinstallPinnedArgs,
	upgradePath,
	writeOverride,
	writeUpgrade,
	clearOverride,
} from "./pi-boot.ts";
import { UpdateError } from "./updates.ts";

const log = logger("pi-updates");

const REGISTRY = "https://registry.npmjs.org";
export const NOTES = (version: string) => `https://github.com/earendil-works/pi/releases/tag/v${version}`;
const DAY_MS = 24 * 3600_000;

export type PiStatus = {
	/** The release in node_modules, which the gateway runs. */
	installed: string | null;
	/** The release package.json pins; older than `installed` after an update made on this machine. */
	pinned: string | null;
	latest: string | null;
	notesUrl: string | null;
	/** Unix seconds of the last successful check. */
	lastCheck: number | null;
	/** `latest` is newer than `installed`. */
	available: boolean;
	/** The release the owner chose not to be reminded of. */
	dismissed: string | null;
	/** Show that an update is waiting: one is available and it is not the dismissed release. */
	notify: boolean;
	canUpdate: boolean;
	/** Why it cannot update, when it cannot. */
	reason: string | null;
	/** The action of the update under way. */
	running: string | null;
	/** The action of the latest update started, running or ended (core/actions.ts keeps its lines). */
	lastAction: string | null;
};

type Latest = { version: string; checkedAt: number; needsNode?: string };

/** One command's end: its exit code (null when it was stopped) and its output, the end of it when long. */
export type RunResult = { code: number | null; output: string };
export type Run = (cmd: string, args: string[], opts: { cwd: string; timeoutMs: number }) => Promise<RunResult>;
export type FetchJson = (url: string) => Promise<unknown>;

export type PiUpdatesOptions = {
	dataDir: string;
	codeDir?: string;
	fetchJson?: FetchJson;
	run?: Run;
	/** Restarts the gateway; absent when nothing would start it again. */
	restart?: () => void;
	canRestart?: () => boolean;
	changed?: () => void;
};

const OUTPUT_KEEP = 1_000_000;

const defaultRun: Run = (cmd, args, { cwd, timeoutMs }) =>
	new Promise((done) => {
		const npm = npmCommand();
		// The gateway's own settings stay out too: the test copy's tests make their own.
		const own = Object.fromEntries(Object.keys(process.env).filter((k) => k.startsWith("NHERMES_")).map((k) => [k, undefined]));
		const child = spawn(cmd === "npm" ? npm.cmd : cmd === "node" ? process.execPath : cmd, args, {
			cwd,
			env: { ...process.env, ...scrubbedShellEnv(), ...own, ...npm.env, CI: "1" },
			stdio: ["ignore", "pipe", "pipe"],
			// Its own process group, so a step that runs too long is stopped with everything it started.
			detached: true,
		});
		let output = "";
		const keep = (b: Buffer) => {
			output += b.toString("utf8");
			if (output.length > OUTPUT_KEEP * 2) output = output.slice(-OUTPUT_KEEP);
		};
		child.stdout.on("data", keep);
		child.stderr.on("data", keep);
		const timer = setTimeout(() => {
			try {
				if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		}, timeoutMs);
		child.on("error", (error) => {
			clearTimeout(timer);
			done({ code: null, output: `${output}\n${error.message}` });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			done({ code, output });
		});
	});

const defaultFetchJson: FetchJson = async (url) => {
	const res = await fetch(url, { headers: { accept: "application/vnd.npm.install-v1+json" }, signal: AbortSignal.timeout(30_000) });
	if (!res.ok) throw new Error(`${url} answered ${res.status}`);
	return res.json();
};

type Packument = { "dist-tags"?: Record<string, string>; versions?: Record<string, { engines?: { node?: string } }> };

/** A failing test of a `node --test` run (spec reporter): its file and name. */
export type FailedTest = { file: string; name: string };

/** The failing tests a `node --test` spec report lists at its end, and how many tests ran. */
export function parseTestReport(output: string): { failed: FailedTest[]; tests: number | undefined } {
	const tests = /^ℹ tests (\d+)/m.exec(output)?.[1];
	const failed: FailedTest[] = [];
	const at = output.lastIndexOf("✖ failing tests:");
	if (at >= 0) {
		let file = "";
		for (const line of output.slice(at).split("\n").slice(1)) {
			const where = /^test at (.+?):\d+:\d+$/.exec(line.trim());
			if (where) file = where[1]!;
			const name = /^✖ (.+?) \([\d.]+m?s\)$/.exec(line.trim());
			if (name && file) failed.push({ file, name: name[1]! });
		}
	}
	return { failed, tests: tests === undefined ? undefined : Number(tests) };
}

const nodeNeeds = (range: string | undefined) => /(\d+(?:\.\d+){0,2})/.exec(range ?? "")?.[1];

/** The newest release npm has for all six packages, and the Node it needs when the one running is older. */
export async function newestPi(fetchJson: FetchJson = defaultFetchJson): Promise<{ version: string; needsNode?: string }> {
	let docs: Packument[];
	try {
		docs = (await Promise.all(PI_PACKAGES.map((p) => fetchJson(`${REGISTRY}/${p}`)))) as Packument[];
	} catch (error) {
		throw new UpdateError(503, `Could not reach npm to check for a new Pi (${error instanceof Error ? error.message : String(error)}).`);
	}
	const tags = docs.map((d) => d["dist-tags"]?.latest).filter((v): v is string => typeof v === "string");
	if (tags.length !== PI_PACKAGES.length) throw new UpdateError(503, "npm did not say which Pi release is the latest.");
	// The six are released together; while one lags, the newest release all of them have is the one to take.
	const version = tags.reduce((a, b) => (compareVersions(a, b) <= 0 ? a : b));
	if (!docs.every((d) => d.versions?.[version])) throw new UpdateError(503, `npm does not list Pi ${version} for all six packages yet.`);
	const needs = docs.map((d) => nodeNeeds(d.versions?.[version]?.engines?.node)).filter((v): v is string => v !== undefined);
	const needsNode = needs.find((v) => compareVersions(process.versions.node, v) < 0);
	return needsNode ? { version, needsNode } : { version };
}

export class PiUpdates {
	private readonly db: AppDb;
	private readonly dataDir: string;
	private readonly codeDir: string;
	private readonly fetchJson: FetchJson;
	private readonly run: Run;
	private readonly o: PiUpdatesOptions;
	private running: string | null = null;
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(db: AppDb, options: PiUpdatesOptions) {
		this.db = db;
		this.o = options;
		this.dataDir = options.dataDir;
		this.codeDir = options.codeDir ?? resolve(import.meta.dirname, "..", "..");
		this.fetchJson = options.fetchJson ?? defaultFetchJson;
		this.run = options.run ?? defaultRun;
	}

	private setting(key: string): string | undefined {
		return this.db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)?.value;
	}

	private setSetting(key: string, value: string): void {
		this.db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
	}

	private latest(): Latest | undefined {
		const raw = this.setting("pi.latest");
		return raw ? (JSON.parse(raw) as Latest) : undefined;
	}

	status(): PiStatus {
		const installed = installedPi(this.codeDir) ?? null;
		const latest = this.latest();
		const dismissed = this.setting("pi.dismissed") ?? null;
		const available = installed !== null && latest !== undefined && compareVersions(latest.version, installed) > 0;
		const reason = this.blocker(available, latest);
		return {
			installed,
			pinned: pinnedPi(this.codeDir) ?? null,
			latest: latest?.version ?? null,
			notesUrl: latest ? NOTES(latest.version) : null,
			lastCheck: latest ? latest.checkedAt / 1000 : null,
			available,
			dismissed,
			notify: available && dismissed !== latest?.version,
			canUpdate: available && reason === undefined,
			reason: available ? (reason ?? null) : null,
			running: this.running,
			lastAction: this.setting("pi.lastAction") ?? null,
		};
	}

	/** Why an update cannot start now. */
	refusal(s: PiStatus = this.status()): string {
		if (s.reason) return s.reason;
		if (s.latest === null) return "No newer Pi is known yet: check for one first.";
		return `Pi is up to date (${s.installed ?? "unknown"}).`;
	}

	private blocker(available: boolean, latest: Latest | undefined): string | undefined {
		if (!available || !latest) return "Pi is up to date.";
		if (this.running) return "A Pi update is already under way.";
		if (latest.needsNode) return `Pi ${latest.version} needs Node ${latest.needsNode} or newer (this gateway runs ${process.versions.node}); run the install script to get a newer Node first.`;
		if (!existsSync(join(this.codeDir, ".git"))) return "Pi can be updated only on a gateway installed from its git repository (the install script does that).";
		if (!existsSync(join(this.codeDir, "test"))) return "The gateway's tests are missing from its folder, so a new Pi cannot be tried first.";
		return undefined;
	}

	/** Asks npm for the newest release that all six packages have. */
	async check(): Promise<PiStatus> {
		const { version, needsNode } = await newestPi(this.fetchJson);
		const before = this.latest()?.version;
		this.setSetting("pi.latest", JSON.stringify({ version, checkedAt: Date.now(), ...(needsNode ? { needsNode } : {}) } satisfies Latest));
		const s = this.status();
		log.info("checked for a new Pi", { installed: s.installed, latest: version });
		if (before !== version) this.o.changed?.();
		return s;
	}

	/** Stops reminding the owner of `version` (a newer release reminds again). */
	dismiss(version: string): PiStatus {
		this.setSetting("pi.dismissed", version);
		this.o.changed?.();
		return this.status();
	}

	/**
	 * Tries the latest release in a test copy, then installs it here and restarts. `line` gets the progress, in
	 * plain words. Resolves with whether it was installed; a refusal before it starts throws.
	 */
	async update(action: string, line: (text: string) => void): Promise<{ installed: boolean; restarting: boolean }> {
		const s = this.status();
		if (!s.canUpdate || s.latest === null || s.installed === null) throw new UpdateError(409, this.refusal(s));
		this.running = action;
		this.setSetting("pi.lastAction", action);
		this.o.changed?.();
		try {
			return await this.tryAndInstall(s.installed, s.latest, action, line);
		} catch (error) {
			line(`Pi stays at ${s.installed}: ${error instanceof Error ? error.message : String(error)}`);
			return { installed: false, restarting: false };
		} finally {
			this.running = null;
			this.o.changed?.();
		}
	}

	private async tryAndInstall(from: string, to: string, action: string, line: (text: string) => void): Promise<{ installed: boolean; restarting: boolean }> {
		const work = join(this.dataDir, "pi-update");
		const copy = join(work, "test-copy");
		const logPath = join(work, "last-try.log");
		mkdirSync(work, { recursive: true });
		writeFileSync(logPath, "");
		const step = async (what: string, cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<RunResult> => {
			const r = await this.run(cmd, args, { cwd, timeoutMs });
			writeFileSync(logPath, `${readFileSync(logPath, "utf8")}\n$ ${cmd} ${args.join(" ")}\n${r.output}`);
			if (r.code === null) log.warn("pi update step stopped", { what });
			return r;
		};
		const stop = (why: string, unchanged = true) => {
			line(`Pi stays at ${from}: ${why}${unchanged ? " Nothing on this gateway was changed." : ""}`);
			log.warn("pi update stopped", { from, to, why });
			return { installed: false, restarting: false };
		};

		line(`Making a test copy of the gateway with Pi ${to}…`);
		rmSync(copy, { recursive: true, force: true });
		this.copyCheckout(copy);
		const pkgPath = join(copy, "package.json");
		const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { dependencies: Record<string, string> };
		for (const p of PI_PACKAGES) pkg.dependencies[p] = to;
		writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

		line(`Installing Pi ${to} in the test copy…`);
		let r = await step("install", "npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], copy, 15 * 60_000);
		if (r.code !== 0 || installedPi(copy) !== to) return stop(`installing it failed (${tail(r.output)}).`);

		line("Checking the code against it…");
		r = await step("typecheck", "npm", ["run", "typecheck"], copy, 10 * 60_000);
		if (r.code !== 0) {
			const errors = r.output.split("\n").filter((l) => l.includes("error TS")).slice(0, 5);
			return stop(`the code does not fit it${errors.length ? `:\n${errors.join("\n")}` : ` (${tail(r.output)})`}`);
		}

		line("Running the tests, which takes a few minutes…");
		r = await step("tests", "npm", ["test"], copy, 45 * 60_000);
		const report = parseTestReport(r.output);
		if (r.code !== 0) {
			if (report.failed.length === 0) return stop(`the tests did not finish (${tail(r.output)}).`);
			line(`${report.failed.length} ${report.failed.length === 1 ? "test fails" : "tests fail"} with Pi ${to}; running ${report.failed.length === 1 ? "it" : "them"} with Pi ${from}…`);
			const blocking = await this.newFailures(copy, from, report.failed, step);
			if (typeof blocking === "string") return stop(blocking);
			if (blocking.length > 0) return stop(`${blocking.length === 1 ? "this test fails" : "these tests fail"} with Pi ${to} and not with Pi ${from}:\n${blocking.map((t) => `${t.name} (${t.file})`).join("\n")}`);
			line(`${report.failed.length === 1 ? "It fails" : "They fail"} with Pi ${from} too, on this machine, so ${report.failed.length === 1 ? "it does" : "they do"} not stop the update:\n${report.failed.map((t) => t.name).join("\n")}`);
		} else line(report.tests === undefined ? "The tests passed." : `All ${report.tests} tests passed.`);
		rmSync(copy, { recursive: true, force: true });

		line(`Installing Pi ${to} on this gateway…`);
		r = await step("install here", "npm", installArgs(to), this.codeDir, 15 * 60_000);
		if (r.code !== 0 || installedPi(this.codeDir) !== to) {
			const restored = await this.putBack(from, step);
			return stop(`installing it here failed (${tail(r.output)}).${restored ? ` Pi ${from} is back in place.` : ` Putting Pi ${from} back failed too: run npm ci in ${this.codeDir} before restarting.`}`, false);
		}
		const pinned = pinnedPi(this.codeDir);
		if (pinned !== undefined && compareVersions(to, pinned) <= 0) clearOverride(this.dataDir);
		else writeOverride(this.dataDir, { version: to, pinned: pinned ?? "", at: Date.now() });
		writeUpgrade(this.dataDir, { from, to, phase: "restarting", attempts: 0, action, at: Date.now() });
		log.info("pi updated", { from, to });
		if (this.o.restart && (this.o.canRestart?.() ?? true)) {
			line("Restarting the gateway…");
			setTimeout(() => this.o.restart!(), 500).unref();
			return { installed: true, restarting: true };
		}
		line(`Restart the gateway on its machine to run Pi ${to}.`);
		return { installed: true, restarting: false };
	}

	/** The tracked files of the gateway's checkout, as they are on disk. */
	private copyCheckout(target: string): void {
		const files = execFileSync("git", ["ls-files", "-z"], { cwd: this.codeDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
		for (const f of files) {
			const from = join(this.codeDir, f);
			if (!existsSync(from)) continue;
			mkdirSync(dirname(join(target, f)), { recursive: true });
			cpSync(from, join(target, f), { dereference: false });
		}
	}

	/** The failing tests that pass with the current release; a string when that could not be told. */
	private async newFailures(copy: string, from: string, failed: FailedTest[], step: (what: string, cmd: string, args: string[], cwd: string, timeoutMs: number) => Promise<RunResult>): Promise<FailedTest[] | string> {
		for (const f of ["package.json", "package-lock.json"]) copyFileSync(join(this.codeDir, f), join(copy, f));
		let r = await step("install current", "npm", ["ci", "--no-audit", "--no-fund", "--loglevel=error"], copy, 15 * 60_000);
		if (r.code === 0 && installedPi(copy) !== from) r = await step("install current", "npm", installArgs(from).filter((a) => a !== "--omit=dev"), copy, 15 * 60_000);
		if (r.code !== 0 || installedPi(copy) !== from) return `the failing tests could not be tried with Pi ${from} (${tail(r.output)}).`;
		const files = [...new Set(failed.map((t) => t.file))];
		r = await step("tests with current", "node", ["--test", "--test-concurrency=1", ...files], copy, 30 * 60_000);
		const before = new Set(parseTestReport(r.output).failed.map((t) => `${t.file}\0${t.name}`));
		return failed.filter((t) => !before.has(`${t.file}\0${t.name}`));
	}

	/** Puts the release before back after a failed install here. */
	private async putBack(from: string, step: (what: string, cmd: string, args: string[], cwd: string, timeoutMs: number) => Promise<RunResult>): Promise<boolean> {
		let r = await step("put back", "npm", reinstallPinnedArgs, this.codeDir, 15 * 60_000);
		if (r.code === 0 && installedPi(this.codeDir) !== from) r = await step("put back", "npm", installArgs(from), this.codeDir, 15 * 60_000);
		return r.code === 0 && installedPi(this.codeDir) === from;
	}

	/**
	 * After a start: an update that this start ran is done (or went back, core/pi-boot.ts). Returns it once, for its
	 * action's record, and forgets it.
	 */
	afterStart(): PiUpgrade | undefined {
		const u = markStarted(this.dataDir);
		if (!u || (u.phase !== "done" && u.phase !== "failed")) return undefined;
		rmSync(upgradePath(this.dataDir), { force: true });
		if (u.phase === "failed") log.error("pi update undone", { from: u.from, to: u.to });
		else log.info("pi update running", { to: u.to });
		return u;
	}

	/** An update installed while nothing could restart the gateway, waiting for its restart. */
	pending(): PiUpgrade | undefined {
		const u = readUpgrade(this.dataDir);
		return u?.phase === "restarting" ? u : undefined;
	}

	/** Checks once a day, so clients can show that a new Pi is out. */
	start(): void {
		const tick = () => void this.check().catch((error: unknown) => log.debug("pi check failed", { error: error instanceof Error ? error.message : String(error) }));
		this.timer = setInterval(tick, DAY_MS);
		this.timer.unref();
		setTimeout(tick, 120_000).unref();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
	}
}

/** The last lines of a command's output, for a one-line reason. */
function tail(output: string): string {
	const lines = output.trim().split("\n").filter((l) => l.trim());
	return lines.slice(-3).join(" ").slice(0, 400) || "no output";
}
