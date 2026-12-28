// Telling members that something this machine publishes to them changed, so they fetch it again now instead of in their
// next round. A nudge carries nothing and one that is lost costs only that wait.
import type { Members } from "./members.ts";

/** Default gap between nudges to one member; changes in between are folded into one. */
const NUDGE_GAP_MS = 1000;
const NUDGE_TIMEOUT_MS = 3000;

export class Nudges {
	private readonly members: Members;
	/** The member's route that takes the nudge. */
	private readonly path: string;
	/** Nudges to one member are at least this far apart (a test makes it short). */
	gapMs = NUDGE_GAP_MS;
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly last = new Map<string, number>();
	private closed = false;

	constructor(members: Members, path: string) {
		this.members = members;
		this.path = path;
	}

	send(nodeId: string): void {
		if (this.closed || this.timers.has(nodeId)) return;
		const wait = Math.max(0, (this.last.get(nodeId) ?? 0) + this.gapMs - Date.now());
		const timer = setTimeout(() => {
			this.timers.delete(nodeId);
			this.last.set(nodeId, Date.now());
			const m = this.members.get(nodeId);
			if (!m) return;
			this.members.call(m, this.path, undefined, "POST", NUDGE_TIMEOUT_MS).catch(() => {});
		}, wait);
		timer.unref();
		this.timers.set(nodeId, timer);
	}

	all(): void {
		for (const m of this.members.list()) this.send(m.node_id);
	}

	close(): void {
		this.closed = true;
		for (const t of this.timers.values()) clearTimeout(t);
		this.timers.clear();
	}
}
