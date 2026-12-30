// Updating every machine of the network from one of them: the others one at a time, this one last. Each makes a backup
// and updates itself (src/core/safe-update.ts), from its own checkout's remote: a member can ask for that, never say what
// to install. Members are asked over the encrypted link, under their "Let my other machines manage this one" switch.
//
// - One that is off or busy is passed over and tried again until it can be updated; it holds nobody up.
// - One that cannot be updated from here (switch off, too old, local changes) is skipped, with the reason.
// - One whose update fails, that does not come back, or that comes back cut off from another member stops the rest.
//
// The run is kept in app.sqlite: this machine's own update restarts it, and the new process carries on (`resume`).
import { randomUUID } from "node:crypto";
import type { Core } from "../app.ts";
import { type SoftwareHere, softwareHere, type UpdateAnswer, updateHere } from "../core/safe-update.ts";
import { UpdateError } from "../core/updates.ts";
import { logger, redact } from "../log.ts";
import type { Notification } from "../notify/notifier.ts";
import { FederationError } from "./members.ts";

const log = logger("update-all");
const KEY = "network.updateAll";

export type MachineState = "waiting" | "offline" | "busy" | "updating" | "done" | "current" | "skipped" | "failed";
export type Machine = { id: string; name: string; self: boolean; state: MachineState; detail: string | null; from: string | null; to: string | null; /** Unix seconds; when its update began. */ since?: number; /** Whom it could reach before. */ reached?: string[] };
/** Times are Unix seconds. */
export type UpdateRun = { id: string; startedAt: number; finishedAt: number | null; state: "running" | "done" | "stopped" | "cancelled"; machines: Machine[] };

export type UpdateAllOptions = {
	/** How often machines that were off or busy are tried again, and one that is updating is asked. */
	retryMs?: number;
	pollMs?: number;
	/** How long an update may take, restart included. */
	limitMs?: number;
	/** How long a machine that is back has to reach the others again. */
	reachMs?: number;
};

/** A machine that stays off is given up on after this. */
const PATIENCE_S = 7 * 86_400;
const open = (m: Machine): boolean => m.state === "waiting" || m.state === "offline" || m.state === "busy" || m.state === "updating";
const errorText = (e: unknown) => redact(e instanceof Error ? e.message : String(e)).split("\n")[0]!;

/** Reasons come from many places, as clauses and as sentences: shown as sentences. */
const sentence = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}${/[.!?…]$/.test(s) ? "" : "."}`;

export class UpdateAll {
	private readonly core: () => Core;
	private readonly notify: (n: Notification) => Promise<void>;
	private readonly o: Required<UpdateAllOptions>;
	private run: UpdateRun | null | undefined;
	private driving = false;
	private closed = false;
	private wake: (() => void) | undefined;

	constructor(core: () => Core, notify: (n: Notification) => Promise<void>, options: UpdateAllOptions = {}) {
		this.core = core;
		this.notify = notify;
		this.o = { retryMs: options.retryMs ?? 30_000, pollMs: options.pollMs ?? 2000, limitMs: options.limitMs ?? 15 * 60_000, reachMs: options.reachMs ?? 60_000 };
	}

	/** The last run, going or ended. */
	status(): UpdateRun | null {
		if (this.run === undefined) {
			const row = this.core().db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", KEY);
			this.run = row ? (JSON.parse(row.value) as UpdateRun) : null;
		}
		return this.run;
	}

	/** Starts a run. One that only waits for machines that are off or busy is replaced, since the new one covers them. */
	start(): UpdateRun {
		const now = this.status();
		if (now?.state === "running" && now.machines.some((m) => m.state === "waiting" || m.state === "updating")) throw new UpdateError(409, "The machines are being updated already.");
		const { members } = this.core();
		const self = members.self();
		const machine = (id: string, name: string, own: boolean): Machine => ({ id, name, self: own, state: "waiting", detail: null, from: null, to: null });
		this.run = { id: randomUUID(), startedAt: Date.now() / 1000, finishedAt: null, state: "running", machines: [...members.list().map((m) => machine(m.node_id, m.name, false)), machine(self.id, self.name, true)] };
		log.info("updating every machine", { machines: this.run.machines.map((m) => m.name) });
		this.save();
		// A run that was waiting for its next try gives way at once.
		this.wake?.();
		void this.drive();
		return this.run;
	}

	/** Stops waiting for machines that are off or busy. One that is updating is left to finish. */
	cancel(): UpdateRun | null {
		const run = this.status();
		if (run?.state !== "running") return run;
		const going = run.machines.find((m) => m.state === "updating");
		if (going) throw new UpdateError(409, `${going.name} is updating right now; try again when it is done.`);
		this.end(run, "cancelled", "Cancelled before its update began.");
		return run;
	}

	/** Goes on with a run this process did not start: called once the gateway serves its members. */
	resume(): void {
		if (this.status()?.state === "running") void this.drive();
	}

	close(): void {
		this.closed = true;
		this.wake?.();
	}

	private save(): void {
		if (this.closed) return;
		this.core().db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", KEY, JSON.stringify(this.run));
	}

	private set(m: Machine, state: MachineState, text: string | null = null): void {
		const detail = text && sentence(text);
		if (m.state === state && m.detail === detail) return;
		if (m.state !== state) log.info("network update", { machine: m.name, state, detail });
		m.state = state;
		m.detail = detail;
		this.save();
	}

	private end(run: UpdateRun, state: UpdateRun["state"], rest: string): void {
		for (const m of run.machines) if (open(m)) Object.assign(m, { state: "skipped", detail: rest });
		run.state = state;
		run.finishedAt = Date.now() / 1000;
		this.save();
		this.wake?.();
	}

	private pause(ms: number): Promise<void> {
		return new Promise((resolve) => {
			const timer = setTimeout(resolve, ms);
			timer.unref();
			this.wake = () => {
				clearTimeout(timer);
				resolve();
			};
		});
	}

	private async drive(): Promise<void> {
		if (this.driving) return;
		this.driving = true;
		try {
			while (!this.closed && this.run?.state === "running") {
				const run = this.run;
				const going = run.machines.find((m) => m.state === "updating");
				if (going) await this.follow(run, going);
				else if (!(await this.next(run)) && run.state === "running" && run.machines.some(open)) await this.pause(this.o.retryMs);
				if (this.run === run && run.state === "running" && !run.machines.some(open)) this.end(run, "done", "");
			}
		} catch (error) {
			if (!this.closed) log.error("updating the machines stopped", { error: errorText(error) });
		} finally {
			this.driving = false;
		}
	}

	/** Starts the next update that can start; this machine only when no other can. Answers whether one started. */
	private async next(run: UpdateRun): Promise<boolean> {
		for (const m of run.machines.filter((x) => open(x) && !x.self)) {
			await this.begin(run, m);
			// Cancelled, or replaced by a new run, while it was asked.
			if (this.closed || run.state !== "running" || this.run !== run) return true;
			if (m.state === "updating") return true;
			if (open(m) && Date.now() / 1000 - run.startedAt > PATIENCE_S) this.set(m, "skipped", "It could not be updated within a week.");
		}
		const self = run.machines.find((m) => m.self && open(m));
		if (self) await this.begin(run, self);
		return self?.state === "updating";
	}

	private async begin(run: UpdateRun, m: Machine): Promise<void> {
		let asked = false;
		try {
			const here = await this.ask(run, m);
			if (here.busy) return this.set(m, "busy", `Waiting: ${here.busy}.`);
			m.reached = await this.reach(m);
			m.from = here.version;
			m.since = Date.now() / 1000;
			asked = true;
			const answer = m.self ? updateHere(this.core(), run.id) : await this.call<UpdateAnswer>(m, "POST", "", { run: run.id }, 90_000);
			if (answer.state === "started") this.set(m, "updating");
			else if (answer.state === "current") this.set(m, "current");
			else if (answer.state === "busy") this.set(m, "busy", `Waiting: ${answer.reason}.`);
			else this.set(m, "skipped", `Not updated: ${answer.reason}.`);
		} catch (error) {
			const status = error instanceof FederationError ? error.status : undefined;
			// Asked, but the answer was lost: whether it began shows when it is asked again.
			if (error instanceof FederationError && error.requestSent && asked) return this.set(m, "updating");
			if (status === 404) return this.set(m, "skipped", "Its nHermes is too old to be updated from here. Update it once on that machine.");
			if (status === 401) return this.set(m, "skipped", "It no longer accepts this machine; join it to the network again.");
			if (status !== undefined && status < 500) return this.set(m, "skipped", errorText(error));
			this.set(m, "offline", "It can't be reached. It is updated once it is back.");
		}
	}

	/** Waits for a machine that is updating to come back, then checks it. */
	private async follow(run: UpdateRun, m: Machine): Promise<void> {
		const limit = (m.since ?? run.startedAt) * 1000 + this.o.limitMs;
		while (!this.closed && Date.now() < limit) {
			// No answer is expected while it makes its backup, installs packages and restarts.
			const here = await this.ask(run, m).catch(() => undefined);
			if (this.closed) return;
			if (here && !here.update) return this.set(m, "waiting");
			if (here?.update?.state === "failed") return this.fail(run, m, here.update.line);
			if (here?.update?.state === "done") {
				m.to = here.version;
				if (m.to === m.from) return this.fail(run, m, `It restarted but still runs ${m.from}.`);
				const lost = await this.lost(m);
				if (this.closed) return;
				return lost.length > 0 ? this.fail(run, m, `It runs ${m.to} but can no longer reach ${lost.join(" or ")}.`) : this.set(m, "done");
			}
			if (here?.update) this.set(m, "updating", here.update.line);
			await this.pause(this.o.pollMs);
		}
		if (!this.closed) this.fail(run, m, "It did not come back after the update. See its log on that machine.");
	}

	/**
	 * Members a machine reached before its update and cannot now. One that this machine cannot reach either is just off. For
	 * this machine itself nobody can say that, so only having lost everyone counts.
	 */
	private async lost(m: Machine): Promise<string[]> {
		const until = Date.now() + this.o.reachMs;
		for (;;) {
			const now = await this.reach(m).catch(() => [] as string[]);
			const missing = (m.reached ?? []).filter((name) => !now.includes(name));
			if (missing.length === 0 || this.closed) return [];
			if (Date.now() >= until) {
				if (m.self) return now.length === 0 && missing.length > 1 ? missing : [];
				const mine = [this.core().members.self().name, ...(await reachable(this.core()))];
				return missing.filter((name) => mine.includes(name));
			}
			await this.pause(this.o.pollMs);
		}
	}

	private fail(run: UpdateRun, m: Machine, why: string): void {
		this.set(m, "failed", why);
		this.end(run, "stopped", `Not updated, because ${m.name} failed.`);
		void this.notify({ title: `Updating ${m.name} failed`, message: `${why} The machines after it were left as they were.` }).catch(() => {});
	}

	private ask(run: UpdateRun, m: Machine): Promise<SoftwareHere> {
		return m.self ? Promise.resolve(softwareHere(this.core(), run.id)) : this.call<SoftwareHere>(m, "GET", `?run=${run.id}`, undefined, 10_000);
	}

	private async reach(m: Machine): Promise<string[]> {
		return m.self ? reachable(this.core()) : (await this.call<{ reaches: string[] }>(m, "GET", "/reach", undefined, 15_000)).reaches;
	}

	private call<T>(m: Machine, method: string, tail: string, body: unknown, timeoutMs: number): Promise<T> {
		const { members } = this.core();
		const row = members.get(m.id);
		if (!row) throw new FederationError(410, "It is no longer in this network.");
		return members.call<T>(row, `/federation/manage/software${tail}`, body, method, timeoutMs);
	}
}

/** The members a machine reaches right now. */
export async function reachable(core: Core): Promise<string[]> {
	const { members } = core;
	const asked = await Promise.all(members.list().map((m) => members.call(members.get(m.node_id)!, "/federation/ping", undefined, "GET", 5000).then(() => m.name, () => undefined)));
	return asked.filter((n): n is string => n !== undefined).sort();
}
