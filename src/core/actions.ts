// Gateway upkeep actions (check, update, rollback, restart, doctor, piUpdate) and the record of their progress, for the client
// API. A record lives in app.sqlite under a key; one that restarts the
// gateway stays "running" while the process that started it lives and is done once a new process answers.
import { randomUUID } from "node:crypto";
import type { Core } from "../app.ts";
import { redact } from "../log.ts";
import type { PiUpgrade } from "./pi-boot.ts";
import { UpdateError } from "./updates.ts";
import { VERSION } from "../version.ts";
import { runDoctor } from "./doctor.ts";

/** This process; an action started by an earlier one finished when that process exited for it. */
const BOOT = randomUUID();

export type ActionRecord = {
	boot: string;
	/** "check" | "update" | "rollback" | "restart" | "doctor" | "piUpdate" */
	kind?: string;
	/** Unix seconds. */
	startedAt: number;
	finishedAt?: number;
	exitCode?: number;
	lines: string[];
	restarting?: boolean;
};

/** The record of an action that starts now. */
export const newAction = (kind: string, lines: string[]): ActionRecord => ({ boot: BOOT, kind, startedAt: Date.now() / 1000, lines });

const key = (name: string) => `actions.${name}`;

export function saveAction(core: Core, name: string, a: ActionRecord): void {
	core.db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key(name), JSON.stringify(a));
}

/** The record under a name; a restart that a new process has outlived is finished here. */
export function loadAction(core: Core, name: string): ActionRecord | undefined {
	const row = core.db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key(name));
	if (!row) return undefined;
	const a = JSON.parse(row.value) as ActionRecord;
	if (a.finishedAt === undefined && a.boot !== BOOT) {
		a.finishedAt = Date.now() / 1000;
		if (a.restarting) {
			const current = core.updates.status().current;
			a.exitCode = 0;
			a.lines = [...a.lines, `Back up at ${new Date().toISOString().slice(11, 19)} on ${VERSION}${current ? ` (${current.hash})` : ""}.`];
		} else {
			a.exitCode = 1;
			a.lines = [...a.lines, "The gateway restarted before this finished."];
		}
		saveAction(core, name, a);
	}
	return a;
}

/** Whether a record is still going (only ever true for this process's own). */
export const isRunning = (a: ActionRecord): boolean => a.finishedAt === undefined;

/** A change of the running code's version; the gateway restarts after it when a service manager can start it again. */
function runChange(core: Core, name: string, kind: string | undefined, did: string, change: () => ReturnType<Core["updates"]["update"]>): ActionRecord {
	const started = Date.now() / 1000;
	const u = change();
	const lines = [`${did} ${u.from.hash} → ${u.to.hash} (${u.to.subject}).`, u.packagesReinstalled ? "Packages reinstalled." : "", u.restarting ? "Restarting…" : "Restart the gateway on its machine to run this version."].filter(Boolean);
	const a: ActionRecord = { boot: BOOT, ...(kind ? { kind } : {}), startedAt: started, lines, restarting: u.restarting, ...(u.restarting ? {} : { finishedAt: Date.now() / 1000, exitCode: 0 }) };
	saveAction(core, name, a);
	return a;
}

/** Updates the software to the latest version. */
export const runUpdate = (core: Core, name: string, kind?: string): ActionRecord => runChange(core, name, kind, "Updated", () => core.updates.update());

/** Goes back to the version before the last update (or rollback). */
export const runRollback = (core: Core, name: string, kind?: string): ActionRecord => runChange(core, name, kind, "Rolled back", () => core.updates.rollback());

export function runRestart(core: Core, name: string, kind?: string): ActionRecord {
	core.updates.restart();
	const a: ActionRecord = { boot: BOOT, ...(kind ? { kind } : {}), startedAt: Date.now() / 1000, lines: ["Restarting the gateway…"], restarting: true };
	saveAction(core, name, a);
	return a;
}

/** Fetches what is new on the remote. Never restarts anything. */
export function runCheck(core: Core, name: string, kind?: string): ActionRecord {
	const started = Date.now() / 1000;
	const s = core.updates.check();
	const lines = s.available.length === 0 ? ["Up to date."] : [`${s.available.length} new ${s.available.length === 1 ? "commit" : "commits"}:`, ...s.available.map((c) => `${c.hash} ${c.subject}`)];
	const a: ActionRecord = { boot: BOOT, ...(kind ? { kind } : {}), startedAt: started, finishedAt: Date.now() / 1000, exitCode: 0, lines };
	saveAction(core, name, a);
	return a;
}

/** Starts the health check. The record says running at once; the promise ends when the report is in. */
export function startDoctor(core: Core, name: string, kind?: string): { record: ActionRecord; done: Promise<ActionRecord> } {
	const record: ActionRecord = { boot: BOOT, ...(kind ? { kind } : {}), startedAt: Date.now() / 1000, lines: [] };
	saveAction(core, name, record);
	const done = runDoctor(core).then(
		(report) => {
			const a: ActionRecord = { boot: BOOT, ...(kind ? { kind } : {}), startedAt: report.at, finishedAt: Date.now() / 1000, exitCode: report.exitCode, lines: report.lines };
			saveAction(core, name, a);
			return a;
		},
		(error) => {
			const a: ActionRecord = { ...record, finishedAt: Date.now() / 1000, exitCode: 1, lines: [`The health check failed: ${error instanceof Error ? error.message : String(error)}`] };
			saveAction(core, name, a);
			return a;
		},
	);
	return { record, done };
}

/**
 * Starts an update of Pi (core/pi-updates.ts). The record is running at once and gains a line per step; refused at
 * once (throws) when no update can start. When it restarts the gateway, the next start finishes the record.
 */
export function startPiUpdate(core: Core, name: string, kind?: string): { record: ActionRecord; done: Promise<ActionRecord> } {
	const s = core.piUpdates.status();
	if (!s.canUpdate) throw new UpdateError(409, core.piUpdates.refusal(s));
	const record: ActionRecord = { boot: BOOT, ...(kind ? { kind } : {}), startedAt: Date.now() / 1000, lines: [] };
	const progress = (text: string) => {
		record.lines = [...record.lines, redact(text)];
		saveAction(core, name, record);
	};
	saveAction(core, name, record);
	const done = core.piUpdates.update(name, progress).then(
		(r) => {
			const a: ActionRecord = { ...record, exitCode: r.installed ? 0 : 1, ...(r.restarting ? { restarting: true } : { finishedAt: Date.now() / 1000 }) };
			saveAction(core, name, a);
			return a;
		},
		(error: unknown) => {
			const a: ActionRecord = { ...record, finishedAt: Date.now() / 1000, exitCode: 1, lines: [...record.lines, redact(error instanceof Error ? error.message : String(error))] };
			saveAction(core, name, a);
			return a;
		},
	);
	return { record, done };
}

/** A start that ran (or undid) a Pi update finishes the update's record with how it went. */
export function finishPiUpdate(core: Core, u: PiUpgrade): void {
	if (!u.action) return;
	const row = core.db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key(u.action));
	if (!row) return;
	const a = JSON.parse(row.value) as ActionRecord;
	saveAction(core, u.action, { ...a, restarting: false, finishedAt: Date.now() / 1000, exitCode: u.phase === "done" ? 0 : 1, lines: [...a.lines, u.message ?? (u.phase === "done" ? `Pi ${u.to} is running.` : `Pi stays at ${u.from}.`)] });
}

/** Keeps the records of the client API's last 20 actions; older ones are dropped. */
export function pruneActions(core: Core): void {
	core.db.run(
		"DELETE FROM settings WHERE key LIKE 'actions.run.%' AND key NOT IN (SELECT key FROM settings WHERE key LIKE 'actions.run.%' ORDER BY json_extract(value, '$.startedAt') DESC LIMIT 20)",
	);
}
