// Which chats the owner is looking at right now, as the apps report it (docs/API.md "Presence"): a finished turn in one
// of them is not pushed to the other devices (src/notify/push.ts). Kept per connection and only in memory, so
// an app that quits, crashes or loses its connection counts as looking at nothing, and the push goes out.

export class Presence {
	private readonly byConnection = new Map<object, ReadonlySet<string>>();

	/** The chats in front of the owner on this connection, in place of what it said before; none: not looking. */
	set(connection: object, chats: Iterable<string>): void {
		const ids = new Set(chats);
		if (ids.size > 0) this.byConnection.set(connection, ids);
		else this.byConnection.delete(connection);
	}

	/** The connection closed. */
	forget(connection: object): void {
		this.byConnection.delete(connection);
	}

	/** Whether the owner has this chat in front of them on any connection. */
	watching(sessionId: string): boolean {
		for (const ids of this.byConnection.values()) if (ids.has(sessionId)) return true;
		return false;
	}
}
