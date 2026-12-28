// Moves this checkout to the newest Pi and tries it, so that gateways get it as an ordinary software update:
//   npm run update-pi             pins the release, installs it, runs the checks, and leaves the change to look at
//   npm run update-pi -- --push   the same, then commits and pushes (main is the release channel)
// It writes package.json, the lockfile, UPSTREAM.md, fetch-upstream.sh and the list of models with fast mode, and moves reference/pi to the release.
// A failing check stops it before anything is committed: the code may need a change for the new Pi first.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compareVersions, installedPi, npmCommand, PI_PACKAGES, pinnedPi } from "../src/core/pi-boot.ts";
import { FAST_MODELS_FILE, writeFastModels } from "./fast-models.ts";
import { newestPi, NOTES } from "../src/core/pi-updates.ts";

const ROOT = join(import.meta.dirname, "..");

export type PiRelease = { version: string; commit: string; commitDate: string; typebox: string; recorded: string };
/** The files that name the pinned release, by path from the root. */
export const PIN_FILES = ["package.json", "UPSTREAM.md", "scripts/fetch-upstream.sh"] as const;
export type Pins = Record<(typeof PIN_FILES)[number], string>;

/** The pin files' text moved to `to`. Throws when one does not name the release where it is expected to. */
export function movePins(pins: Pins, from: string, to: PiRelease): Pins {
	const swap = (file: keyof Pins, text: string, pattern: RegExp, replacement: string): string => {
		if (!pattern.test(text)) throw new Error(`${file} does not name the pinned Pi as expected (${pattern.source}).`);
		return text.replace(pattern, () => replacement);
	};
	const version = from.replaceAll(".", "\\.");
	let pkg = pins["package.json"];
	let upstream = pins["UPSTREAM.md"];
	for (const p of PI_PACKAGES) {
		pkg = swap("package.json", pkg, new RegExp(`"${p}": "${version}"`), `"${p}": "${to.version}"`);
		upstream = swap("UPSTREAM.md", upstream, new RegExp(`\\| \`${p}\` \\| ${version} \\|`), `| \`${p}\` | ${to.version} |`);
	}
	pkg = swap("package.json", pkg, /"typebox": "[^"]+"/, `"typebox": "${to.typebox}"`);
	upstream = swap("UPSTREAM.md", upstream, new RegExp(`\`[0-9a-f]{40}\` \\(tag \`v${version}\`\\) \\| [\\d-]+ \\| [\\d-]+ \\|`), `\`${to.commit}\` (tag \`v${to.version}\`) | ${to.commitDate} | ${to.recorded} |`);
	return { "package.json": pkg, "UPSTREAM.md": upstream, "scripts/fetch-upstream.sh": swap("scripts/fetch-upstream.sh", pins["scripts/fetch-upstream.sh"], /^pin pi \S+ [0-9a-f]{40}$/m, `pin pi https://github.com/earendil-works/pi ${to.commit}`) };
}

export const readPins = (): Pins => Object.fromEntries(PIN_FILES.map((f) => [f, readFileSync(join(ROOT, f), "utf8")])) as Pins;

const read = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8" }).trim();
const npm = npmCommand();
function show(cmd: string, ...args: string[]): void {
	execFileSync(cmd === "npm" ? npm.cmd : cmd, args, { cwd: ROOT, stdio: "inherit", env: { ...process.env, ...npm.env } });
}
function say(text: string): void {
	process.stdout.write(`\n${text}\n`);
}

async function main(push: boolean): Promise<void> {
	if (read("git", "status", "--porcelain")) throw new Error("This checkout has changes: commit or put them aside first.");
	if (push && read("git", "branch", "--show-current") !== "main") throw new Error("Gateways update from main: switch to it to use --push.");
	read("git", "fetch", "--quiet");
	if (read("git", "log", "--oneline", "HEAD..@{u}")) throw new Error("This checkout is behind its remote: pull first.");
	const from = pinnedPi(ROOT);
	if (from === undefined) throw new Error("package.json does not pin one release for the six Pi packages.");
	const { version, needsNode } = await newestPi();
	if (compareVersions(version, from) <= 0) return say(`Pi is up to date (${from}).`);
	if (needsNode) throw new Error(`Pi ${version} needs Node ${needsNode} or newer (this is ${process.versions.node}).`);

	say(`Pi ${from} → ${version}: ${NOTES(version)}`);
	show("sh", "scripts/fetch-upstream.sh");
	const pi = (...args: string[]) => read("git", "-C", "reference/pi", ...args);
	const commit = pi("rev-parse", `v${version}^{commit}`);
	const agent = JSON.parse(pi("show", `${commit}:packages/coding-agent/package.json`)) as { dependencies?: Record<string, string> };
	const typebox = agent.dependencies?.typebox;
	if (typebox === undefined) throw new Error(`Pi ${version} no longer names its TypeBox: see UPSTREAM.md.`);
	const pins = movePins(readPins(), from, { version, commit, commitDate: pi("log", "-1", "--format=%cs", commit), typebox, recorded: new Date().toLocaleDateString("sv") });
	for (const f of PIN_FILES) writeFileSync(join(ROOT, f), pins[f]);
	show("sh", "scripts/fetch-upstream.sh");
	show("npm", "install", "--no-audit", "--no-fund", "--loglevel=error");
	if (installedPi(ROOT) !== version) throw new Error(`npm did not install Pi ${version} for all six packages.`);

	// Not a reason to stop: the list it has still holds.
	await writeFastModels().catch((error: unknown) => say(`The list of models with fast mode was not refreshed: ${error instanceof Error ? error.message : String(error)}\nTry again with npm run fast-models.`));

	const changes = `git -C reference/pi diff v${from} v${version} -- 'packages/*/CHANGELOG.md'`;
	for (const script of ["typecheck", "test:upstream", "test"]) {
		say(`npm run ${script}`);
		try {
			show("npm", "run", script);
		} catch {
			throw new Error(`"npm run ${script}" fails with Pi ${version}. Nothing was committed. What changed in Pi: ${changes}\nTo go back: git checkout . && npm ci && sh scripts/fetch-upstream.sh`);
		}
	}
	if (!push) return say(`Pi ${version} is in place and every check passed. Look at the changes (${changes}), then commit and push; gateways take it with their next software update.`);
	show("git", "commit", "--quiet", "-m", `build(engine): Pi ${version}`, "--", ...PIN_FILES, "package-lock.json", FAST_MODELS_FILE);
	say(`Pushing:\n${read("git", "log", "--oneline", "@{u}..HEAD")}`);
	show("git", "push", "--quiet");
	say(`Pushed. Gateways take Pi ${version} with their next software update.`);
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	try {
		if (args.some((a) => a !== "--push")) throw new Error("usage: npm run update-pi [-- --push]");
		await main(args.includes("--push"));
	} catch (error) {
		console.error(`\n${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
