// What a test may do to the machine it runs on: nothing outside its own folders. The suite also runs on live
// gateways (core/pi-updates.ts tries a new Pi there), some with sudo that asks for no password, so this does not
// lean on approvals working: they are what the tests check. helpers.ts loads it, before any gateway is made.
// - Every command a profile's shell would run, here or through pi-env, passes `refusal` first. It is a short list of
//   what may run, not of what may not. A refused command does not run, and its test file fails.
// - The home folder is an empty temporary one.
// For a command that is only judged (a card, a review), write its program as `./missing/reboot`: classify.ts goes by
// the name, and there is nothing at that path to run. test/safety.test.ts keeps dangerous commands out of the tests.
import { accessSync, constants, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, sep } from "node:path";
import { ExecutionError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";

/** Programs that only print, whatever their arguments. */
const PRINTS = new Set(["echo", "printf", "true", "false", "pwd", "grep", "ps", "export", "exit"]);
/** Programs that make something in the folder they run in: every argument must stay inside it. */
const MAKES = new Set(["mkdir", "rmdir", "touch"]);
/** Programs a test replaces with its own, first on PATH. */
const FAKED = new Set(["xdotool", "import", "base64"]);

/** Whether the program PATH finds is one a test wrote into its temporary folder. */
function isFake(name: string): boolean {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		try {
			accessSync(join(dir, name), constants.X_OK);
			return realpathSync(join(dir, name)).startsWith(realpathSync(tmpdir()) + sep);
		} catch {
			// Not in this folder.
		}
	}
	return false;
}

/** Why the tests may not run `command`, or undefined when they may. */
export function refusal(command: string | readonly string[]): string | undefined {
	if (typeof command !== "string") return "it is not a shell line";
	if (/[`\\]|\$\(|<\(/.test(command)) return "it runs a command inside another";
	// Quoted text is data: a quoted program name is refused with it.
	const bare = command.replace(/'[^']*'|"[^"]*"/g, "QUOTED").replaceAll(">&2", "");
	if (/[<>'"(){}]/.test(bare)) return "it writes to a file or is more than a plain line";
	for (const part of bare.split(/&&|\|\||[;|&\n]/)) {
		const [name = "", ...args] = part.trim().split(/\s+/);
		if (name === "" || PRINTS.has(name) || name.startsWith("./missing/")) continue;
		if (name === "env" && args.length === 0) continue;
		if (MAKES.has(name) && args.every((a) => /^(-p|\w[\w.-]*(\/\w[\w.-]*)*)$/.test(a) && !a.startsWith("missing"))) continue;
		if (FAKED.has(name) && isFake(name)) continue;
		return `"${name}" is not something the tests may run like this`;
	}
	return undefined;
}

/** Commands refused so far in this test file. */
export const refused: string[] = [];

for (const env of [NodeExecutionEnv, RemoteExecutionEnv]) {
	const exec = env.prototype.exec;
	env.prototype.exec = async function (this: InstanceType<typeof env>, command, ...rest) {
		const why = refusal(command);
		if (why === undefined) return exec.call(this as never, command, ...rest);
		refused.push(String(command));
		return { ok: false, error: new ExecutionError("spawn_error", `Refused by test/safety.ts: ${why}.`) };
	};
}

// Playwright's browsers are found through the home folder.
process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(homedir(), ...(process.platform === "darwin" ? ["Library", "Caches"] : [".cache"]), "ms-playwright");
const home = mkdtempSync(join(tmpdir(), "nh-test-home-"));
process.env.HOME = home;
process.on("exit", () => {
	rmSync(home, { recursive: true, force: true });
	if (refused.length === 0) return;
	console.error(`Commands the tests may not run (test/safety.ts):\n${refused.join("\n")}`);
	process.exitCode = 1;
});
