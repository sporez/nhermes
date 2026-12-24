// The wake-ups profiles set in their chats (tools/wake.ts): which are pending, for clients, and cancelling one.
// Each wake-up is a durable background task owned by its chat's conversation, and the task is the only record
// of it: it registers here when it starts waiting and leaves when it fires or is aborted. One that waits for a time
// alone runs nothing until then, so after a restart the gateway lists them again from Durable (tools/wake.ts restoreWakeUps). Stop
// on the chat aborts them with its other background work.

/** What a wake-up waits for besides its time: events of these kinds from an MCP server, by the name profiles know it by. */
export type WakeOn = { server: string; events: string[] };

/** `id` is the task's id; `at` (with `on`, the latest it fires) and `setAt` are epoch milliseconds. */
export type WakeUp = { id: string; sessionId: string; at: number; note: string; setAt: number; on?: WakeOn };

export type WakeUpsDeps = {
	/** Aborts a wake-up's task (its abort handler then removes it here). */
	abort: (taskId: number) => Promise<void>;
	/** A chat's list of wake-ups changed. */
	changed: (sessionId: string) => void;
};

export class WakeUps {
	private readonly pending = new Map<string, WakeUp>();
	private readonly d: WakeUpsDeps;

	constructor(deps: WakeUpsDeps) {
		this.d = deps;
	}

	add(w: WakeUp): void {
		this.pending.set(w.id, w);
		this.d.changed(w.sessionId);
	}

	remove(id: string): void {
		const w = this.pending.get(id);
		if (!w) return;
		this.pending.delete(id);
		this.d.changed(w.sessionId);
	}

	/** A chat's pending wake-ups, soonest first. */
	list(sessionId: string): WakeUp[] {
		return [...this.pending.values()].filter((w) => w.sessionId === sessionId).sort((a, b) => a.at - b.at);
	}

	/** Cancels one of a chat's wake-ups; false when the chat has none with that id. */
	async cancel(sessionId: string, id: string): Promise<boolean> {
		const w = this.pending.get(id);
		if (!w || w.sessionId !== sessionId) return false;
		await this.d.abort(Number(id));
		return true;
	}
}
