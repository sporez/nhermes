// Pi's packages on this machine, and what the gateway does about them when it starts, before anything loads Pi.
// The six packages move together. A Pi update made on this machine (core/pi-updates.ts) installs a newer release
// than package.json pins with `npm install --no-save`, so the git checkout stays clean for software updates; the
// release is recorded in `<dataDir>/pi-update/override.json`, and a start that finds the pinned release installed
// again (after `npm ci`) puts the newer one back, because Pi Durable migrates its store and an older Pi cannot open
// it. `upgrade.json` follows an update from its install to the first start that runs it: that start copies
// durable.sqlite aside first, and a gateway that keeps failing to start goes back to the release before.
// Nothing here imports Pi.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const PI_PACKAGES = ["chord", "pi-ai", "pi-coding-agent", "pi-durable", "pi-env", "pi-mcp"].map((n) => `@earendil-works/${n}`);
/** Starts that may fail with a new Pi before the gateway goes back to the release before. */
export const MAX_START_ATTEMPTS = 2;

export type PiOverride = { version: string; pinned: string; at: number };
export type PiUpgrade = {
	from: string;
	to: string;
	/** `restarting`: installed, the next start runs it; `starting`: a start is under way; then `done` or `failed`. */
	phase: "restarting" | "starting" | "done" | "failed";
	attempts: number;
	/** The client API action that started it (core/actions.ts), told how it ended. */
	action?: string;
	message?: string;
	at: number;
};

/** Runs npm (or another command) and returns its output; throws when it fails. */
export type SyncRun = (cmd: string, args: string[], cwd: string) => string;

const dirOf = (dataDir: string) => join(dataDir, "pi-update");
export const overridePath = (dataDir: string) => join(dirOf(dataDir), "override.json");
export const upgradePath = (dataDir: string) => join(dirOf(dataDir), "upgrade.json");
const durableBackupDir = (dataDir: string) => join(dirOf(dataDir), "durable-before");
const DURABLE_FILES = ["durable.sqlite", "durable.sqlite-wal", "durable.sqlite-shm"];

/** Compares release versions (`1.10.0` > `1.9.1`); a pre-release sorts before its release. */
export function compareVersions(a: string, b: string): number {
	const parse = (v: string) => {
		const [core = "", pre] = v.split("-", 2);
		return { nums: core.split(".").map((n) => Number(n) || 0), pre };
	};
	const x = parse(a);
	const y = parse(b);
	for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
		const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
		if (d !== 0) return Math.sign(d);
	}
	if (x.pre === y.pre) return 0;
	if (x.pre === undefined) return 1;
	if (y.pre === undefined) return -1;
	return x.pre < y.pre ? -1 : 1;
}

/** The one version all six packages have, or undefined when they differ or one is missing. */
function oneVersion(versions: (string | undefined)[]): string | undefined {
	const first = versions[0];
	return first !== undefined && versions.every((v) => v === first) ? first : undefined;
}

/** The release package.json pins. */
export function pinnedPi(codeDir: string): string | undefined {
	try {
		const pkg = JSON.parse(readFileSync(join(codeDir, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
		return oneVersion(PI_PACKAGES.map((p) => pkg.dependencies?.[p]));
	} catch {
		return undefined;
	}
}

/** The release installed in node_modules. */
export function installedPi(codeDir: string): string | undefined {
	return oneVersion(
		PI_PACKAGES.map((p) => {
			try {
				return (JSON.parse(readFileSync(join(codeDir, "node_modules", p, "package.json"), "utf8")) as { version?: string }).version;
			} catch {
				return undefined;
			}
		}),
	);
}

function readJson<T>(path: string): T | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return undefined;
	}
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export const readOverride = (dataDir: string) => readJson<PiOverride>(overridePath(dataDir));
export const readUpgrade = (dataDir: string) => readJson<PiUpgrade>(upgradePath(dataDir));
export const writeOverride = (dataDir: string, o: PiOverride) => writeJson(overridePath(dataDir), o);
export const writeUpgrade = (dataDir: string, u: PiUpgrade) => writeJson(upgradePath(dataDir), u);
export const clearOverride = (dataDir: string) => rmSync(overridePath(dataDir), { force: true });

/** npm next to the running node (the official builds the install script uses), with that node first on PATH. */
export function npmCommand(): { cmd: string; env: NodeJS.ProcessEnv } {
	const bin = dirname(process.execPath);
	return { cmd: existsSync(join(bin, "npm")) ? join(bin, "npm") : "npm", env: { PATH: `${bin}:${process.env.PATH ?? ""}` } };
}

/** The arguments that install `version` of the six packages without writing package.json or the lockfile. */
export const installArgs = (version: string) => ["install", "--no-save", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error", ...PI_PACKAGES.map((p) => `${p}@${version}`)];
export const reinstallPinnedArgs = ["ci", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"];

const defaultRun: SyncRun = (cmd, args, cwd) => {
	const npm = npmCommand();
	return execFileSync(cmd === "npm" ? npm.cmd : cmd, args, { cwd, encoding: "utf8", timeout: 600_000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...npm.env } });
};

/**
 * What a start must do before it loads Pi: put a Pi updated on this machine back in place, copy durable.sqlite aside
 * before the first start on a new Pi, and go back to the release before when starts keep failing. Returns what it did,
 * for the log. Throws when the Pi this data needs cannot be installed: the store must not be opened by an older one.
 */
export function prepareStart(dataDir: string, codeDir: string, run: SyncRun = defaultRun): string[] {
	const did: string[] = [];
	let upgrade = readUpgrade(dataDir);
	if (upgrade?.phase === "starting" && upgrade.attempts >= MAX_START_ATTEMPTS) {
		goBack(dataDir, codeDir, upgrade, run);
		did.push(`the gateway did not start with Pi ${upgrade.to}; went back to Pi ${upgrade.from}`);
		upgrade = readUpgrade(dataDir);
	}
	const override = readOverride(dataDir);
	if (override) {
		const pinned = pinnedPi(codeDir);
		if (pinned !== undefined && compareVersions(pinned, override.version) >= 0) {
			clearOverride(dataDir);
			did.push(`package.json now pins Pi ${pinned}; this machine no longer keeps its own Pi ${override.version}`);
		} else if (installedPi(codeDir) !== override.version) {
			run("npm", installArgs(override.version), codeDir);
			if (installedPi(codeDir) !== override.version) throw new Error(`could not put Pi ${override.version} back in place; run: npm ${installArgs(override.version).join(" ")}`);
			did.push(`put Pi ${override.version} back in place (the packages had been reinstalled at the pinned ${pinned ?? "release"})`);
		}
	}
	if (upgrade?.phase === "restarting") {
		// The process before closed the store cleanly on its way out: the files are whole.
		const backup = durableBackupDir(dataDir);
		rmSync(backup, { recursive: true, force: true });
		mkdirSync(backup, { recursive: true });
		for (const f of DURABLE_FILES) if (existsSync(join(dataDir, f))) copyFileSync(join(dataDir, f), join(backup, f));
		writeUpgrade(dataDir, { ...upgrade, phase: "starting", attempts: 1 });
		did.push(`starting on Pi ${upgrade.to}; durable.sqlite copied aside first`);
	} else if (upgrade?.phase === "starting") {
		writeUpgrade(dataDir, { ...upgrade, attempts: upgrade.attempts + 1 });
		did.push(`starting on Pi ${upgrade.to} again (attempt ${upgrade.attempts + 1})`);
	}
	return did;
}

/** Back to the pinned release and the store as it was before the first start on the new one. */
function goBack(dataDir: string, codeDir: string, upgrade: PiUpgrade, run: SyncRun): void {
	clearOverride(dataDir);
	let message = `The gateway did not start with Pi ${upgrade.to}, so it went back to Pi ${upgrade.from}.`;
	try {
		run("npm", reinstallPinnedArgs, codeDir);
		if (installedPi(codeDir) !== upgrade.from) run("npm", installArgs(upgrade.from), codeDir);
	} catch (error) {
		message += ` Reinstalling the packages failed (${error instanceof Error ? error.message.split("\n")[0] : String(error)}); run npm ci in ${codeDir}.`;
	}
	const backup = durableBackupDir(dataDir);
	for (const f of DURABLE_FILES) {
		rmSync(join(dataDir, f), { force: true });
		if (existsSync(join(backup, f))) copyFileSync(join(backup, f), join(dataDir, f));
	}
	if (upgrade.from !== pinnedPi(codeDir)) writeOverride(dataDir, { version: upgrade.from, pinned: pinnedPi(codeDir) ?? "", at: Date.now() });
	writeUpgrade(dataDir, { ...upgrade, phase: "failed", message, at: Date.now() });
}

/** The start got the gateway up: an update under way is done. Returns it, finished, for its action's record. */
export function markStarted(dataDir: string): PiUpgrade | undefined {
	const upgrade = readUpgrade(dataDir);
	if (!upgrade) return undefined;
	if (upgrade.phase === "starting") {
		const done: PiUpgrade = { ...upgrade, phase: "done", message: `Pi ${upgrade.to} is running.`, at: Date.now() };
		writeUpgrade(dataDir, done);
		return done;
	}
	return upgrade;
}
