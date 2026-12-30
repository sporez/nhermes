// This machine's part in an update of the whole network (src/federation/update-all.ts): what it runs, whether it can be
// updated now, and the update itself, which makes a backup first and restarts. The one that asks names its run, so asking
// again after a lost answer never updates twice. Progress is an action record (core/actions.ts): a new process after the
// restart finishes it, which is how the other machine sees that this one came back.
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Core } from "../app.ts";
import { logger, redact } from "../log.ts";
import { type ActionRecord, isRunning, loadAction, newAction, pruneActions, saveAction } from "./actions.ts";
import { makeBackup } from "./backup.ts";

const log = logger("updates");

/** How many of the backups made before updates are kept. */
const KEEP_BACKUPS = 3;
/** Long enough for the answer to leave before the backup holds everything up. */
const START_AFTER_MS = 200;
const RUN_ID = /^[0-9a-f-]{36}$/;

export type SoftwareHere = {
	/** The commit that runs. */
	version: string | null;
	/** Why it should not be restarted right now. */
	busy: string | null;
	/** The update this run asked for, if it did. */
	update: { state: "running" | "done" | "failed"; line: string } | null;
};

export type UpdateAnswer = { state: "started" } | { state: "current" } | { state: "busy"; reason: string } | { state: "blocked"; reason: string };

const actionOf = (run: string) => `run.${run}`;
export const validRun = (run: unknown): run is string => typeof run === "string" && RUN_ID.test(run);
const several = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;

/** Work a restart would disturb: running chats, spaces (a restart deletes them) and an update that is going. */
function busy(core: Core): string | null {
	const chats = core.sessions.runningCount();
	if (chats > 0) return `${several(chats, "chat is", "chats are")} running`;
	const spaces = core.spaces.list().length;
	if (spaces > 0) return `${several(spaces, "space is", "spaces are")} open`;
	if (core.updates.changing || core.piUpdates.status().running !== null) return "another update is going";
	return null;
}

export function softwareHere(core: Core, run: string): SoftwareHere {
	const a = loadAction(core, actionOf(run));
	const state = !a ? undefined : isRunning(a) ? "running" : a.exitCode === 0 ? "done" : "failed";
	return { version: core.updates.status().current?.hash ?? null, busy: busy(core), update: state ? { state, line: a!.lines.at(-1) ?? "" } : null };
}

/** Starts the update for a run, unless there is nothing to do or it cannot be done now. */
export function updateHere(core: Core, run: string): UpdateAnswer {
	if (loadAction(core, actionOf(run))) return { state: "started" };
	const why = busy(core);
	if (why) return { state: "busy", reason: why };
	const p = core.updates.prepare();
	if (!p.ready) return p.current ? { state: "current" } : { state: "blocked", reason: p.reason };
	pruneActions(core);
	const record = newAction("update", ["Making a backup…"]);
	saveAction(core, actionOf(run), record);
	core.updates.changing = true;
	setTimeout(() => {
		const done = (a: Partial<ActionRecord>, line: string) => saveAction(core, actionOf(run), { ...record, ...a, lines: [...record.lines, line] });
		try {
			const file = backupBefore(core, p.from.hash);
			const u = core.updates.update();
			log.info("updated for the network", { from: u.from.hash, to: u.to.hash, backup: file });
			// Still going: the process that comes back after the restart finishes it (loadAction).
			done({ restarting: true }, `Updated ${u.from.hash} → ${u.to.hash}. Restarting…`);
		} catch (error) {
			core.updates.changing = false;
			const text = redact(error instanceof Error ? error.message : String(error)).split("\n")[0]!;
			log.warn("an update for the network failed", { error: text });
			done({ finishedAt: Date.now() / 1000, exitCode: 1 }, text);
		}
	}, START_AFTER_MS);
	return { state: "started" };
}

/** A whole backup, secrets included, beside the data it copies (and as closed to profiles); the oldest ones go. */
function backupBefore(core: Core, version: string): string {
	const dir = join(core.config.dataDir, "update-backups");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-before-update-from-${version}.tar.gz`);
	try {
		makeBackup(core, file, true);
	} catch (error) {
		rmSync(file, { force: true });
		throw new Error(`the backup could not be made, so nothing was changed: ${error instanceof Error ? error.message : String(error)}`);
	}
	const all = readdirSync(dir).filter((f) => f.endsWith(".tar.gz")).sort();
	for (const old of all.slice(0, -KEEP_BACKUPS)) rmSync(join(dir, old), { force: true });
	return file;
}
