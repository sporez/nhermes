// Mode B: an independent agent on another machine is another nHermes gateway (its own Durable store, tools
// and memory). This gateway reaches it over that gateway's client API (/api/v1, src/remote/api-client.ts), as
// any client does: a configured `peer:` with the owner's token, a member's profile as a member. Running a task
// there is idempotent (the submission's requestId becomes the other machine's Durable request id) and
// survives a dropped connection: the client reconnects and follows the remote chat again. Approval requests
// from the other machine are handed to a callback (this gateway asks its owner) and answered there.
import { setTimeout as sleep } from "node:timers/promises";
import { type ForwardedAnswer, type ForwardedRequest, forwardedRequest } from "../core/approvals.ts";
import { cardText } from "../core/card-text.ts";
import type { ApprovalMode } from "../config.ts";
import { logger } from "../log.ts";
import type { ApiEvent } from "../api/socket.ts";
import { ApiClient, type GatewayTarget, RemoteError } from "./api-client.ts";

const log = logger("peer");

/**
 * Where work goes on another machine: its address, the profile there, and the mode the work runs in here, which
 * travels with it (that machine runs it no looser than its own profile's mode either; docs/SECURITY.md). Work from a
 * quick chat also takes its options: not kept (`ephemeral`), and without the owner's memory (`context` false).
 */
export type PeerTarget = GatewayTarget & { profile?: string; mode?: ApprovalMode; ephemeral?: boolean; context?: boolean };

/** What `sessions.create` on the other machine is given for a target. */
function createParams(t: PeerTarget): Record<string, unknown> {
	return { ...(t.profile ? { profileId: t.profile } : {}), source: "peer", ...(t.mode ? { mode: t.mode } : {}), ...(t.ephemeral ? { ephemeral: true } : {}), ...(t.context === false ? { context: false } : {}) };
}

/** A request from the other machine (an approval or its profile's question), asked of this gateway's owner; the answer goes back. */
export type PeerApproval = (request: ForwardedRequest) => Promise<ForwardedAnswer>;

type RemoteTurn = { id: string; status: string; error?: string; items: { type: string; text?: string; kind?: string; caption?: string; data?: unknown }[] };

const machineOf = (t: PeerTarget) => {
	try {
		return new URL(t.url).host;
	} catch {
		return "the other machine";
	}
};

/** The reply text of a turn: its reply parts, as the run's answer, and what the cards it showed say. */
function answerOf(turn: RemoteTurn | undefined): string | undefined {
	const parts = turn?.items.flatMap((i) => (i.type === "text" && i.text ? [i.text] : i.type === "card" && i.caption ? [cardText({ kind: i.kind ?? "", caption: i.caption, data: i.data })] : [])) ?? [];
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/** Starts an empty chat with the other gateway's profile and returns its id (the first step of a background task). */
export async function createPeerSession(t: PeerTarget, extra: { kind?: "room"; title?: string } = {}): Promise<string> {
	const c = await ApiClient.open(t, machineOf(t));
	try {
		const r = await c.call<{ session: { id: string } }>("sessions.create", { ...createParams(t), ...extra });
		return r.session.id;
	} finally {
		c.close();
	}
}

/** How often a stop is tried when the other machine cannot be reached, and the wait before the second try (then doubled). */
const STOP_TRIES = 6;
const STOP_RETRY_MS = 1000;

/**
 * Stops the work in a chat on the other gateway, for a task its caller's owner stopped here. Returns at once, so an
 * offline machine does not hold up the owner's Stop; it is tried again for about half a minute.
 */
export function stopOnPeer(t: PeerTarget, sessionId: string): void {
	void (async () => {
		for (let attempt = 1; ; attempt++) {
			let c: ApiClient | undefined;
			try {
				c = await ApiClient.open(t, machineOf(t));
				await c.call("sessions.interrupt", { id: sessionId }, 10_000);
				return;
			} catch (error) {
				const gone = error instanceof RemoteError && (error.code === "session_not_found" || error.code === "unauthorized");
				if (gone || attempt >= STOP_TRIES) return log.warn("could not stop the task on the other machine", { url: t.url, session: sessionId, error: String(error) });
			} finally {
				c?.close();
			}
			await sleep(STOP_RETRY_MS * 2 ** (attempt - 1), undefined, { ref: false });
		}
	})();
}

/**
 * Answers the other machine's requests (approvals, its profile's questions) for one chat while a task runs there. `relay`
 * takes one that was waiting there already: only new ones come as events.
 */
function relayApprovals(c: ApiClient, sessionId: string, ask: PeerApproval): { relay: (approval: Record<string, unknown>) => void; stop: () => void } {
	const asking = new Map<string, AbortController>();
	const relay = (approval: Record<string, unknown>) => {
		const a = approval as { id: string; sessionId: string };
		if (a.sessionId !== sessionId || asking.has(a.id)) return;
		const controller = new AbortController();
		asking.set(a.id, controller);
		// The callback asks this gateway's owner; a withdrawal there (approval.resolved) cancels the question here.
		void withAbort(ask(forwardedRequest(approval)), controller.signal)
			.then((answer) => (answer === undefined ? undefined : c.call("approvals.answer", { id: a.id, ...answer })))
			.catch((error: unknown) => log.warn("approval for the other machine not answered", { error: String(error) }))
			.finally(() => asking.delete(a.id));
	};
	const off = c.onEvent((e: ApiEvent) => {
		if (e.event === "approval.requested") {
			relay(e.data.approval as Record<string, unknown>);
		} else if (e.event === "approval.resolved") {
			asking.get(String(e.data.id))?.abort();
		}
	});
	return {
		relay,
		stop: () => {
			off();
			for (const a of asking.values()) a.abort();
		},
	};
}

/** The callback's answer, or undefined once the request was withdrawn on the other machine. */
function withAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
	return new Promise((resolve, reject) => {
		signal.addEventListener("abort", () => resolve(undefined), { once: true });
		p.then(resolve, reject);
	});
}

/**
 * Runs one task on another gateway and returns its answer. `sessionId` (when given) is a remote chat from an
 * earlier attempt of the same task; `key` deduplicates the submission there.
 */
export async function runOnPeer(
	t: PeerTarget,
	task: string,
	opts: {
		key: string;
		sessionId?: string;
		onSession?: (id: string) => Promise<void>;
		onApproval: PeerApproval;
		signal?: AbortSignal;
		timeoutMs?: number;
		/** When the very first connection fails, give up at once with this message instead of retrying. */
		failFast?: string;
		/** Connection attempts before giving up (default 20, about ten minutes of the peer being away). */
		maxAttempts?: number;
	},
): Promise<{ sessionId: string; text: string }> {
	const deadline = Date.now() + (opts.timeoutMs ?? 30 * 60_000);
	let sessionId = opts.sessionId;
	let submitted = false;
	for (let attempt = 0; ; attempt++) {
		if (opts.signal?.aborted) throw new Error("cancelled");
		if (Date.now() > deadline) throw new Error("the peer did not answer in time");
		let c: ApiClient | undefined;
		let requests: ReturnType<typeof relayApprovals> | undefined;
		try {
			c = await ApiClient.open(t, machineOf(t));
			if (!sessionId) {
				const created = await c.call<{ session: { id: string } }>("sessions.create", createParams(t));
				sessionId = created.session.id;
				await opts.onSession?.(sessionId);
			}
			const id = sessionId;
			requests = relayApprovals(c, id, opts.onApproval);
			// Follow the chat before anything is sent, so its end cannot pass unseen.
			const ended = c.waitEvent((e) => e.event === "turn.finished" && e.sessionId === id, opts.signal);
			ended.catch(() => undefined);
			const snap = await c.call<{ session: { running: boolean }; approvals?: Record<string, unknown>[] }>("sessions.subscribe", { id, limit: 1 });
			// Asked while this gateway was away: its owner has not seen it, or lost the card with the connection.
			for (const a of snap.approvals ?? []) requests.relay(a);
			/** The task's turn as it stands now. */
			const turnNow = async () => (await c!.call<{ items: RemoteTurn[] }>("sessions.turns", { id, limit: 1 })).items.at(-1);
			const failed = (error: unknown) => new Error(`the peer's run failed: ${String(error ?? "")}`);
			let settled = false;
			if (!submitted || attempt === 0) {
				// Idempotent there: the same key is the same submission.
				const r = await c.call<{ status: string; submission: string }>("sessions.submit", { id, text: task, requestId: opts.key });
				submitted = true;
				log.debug("submitted to peer", { url: t.url, session: id, status: r.status });
				settled = r.submission === "done" || r.submission === "unanswered";
			}
			if (settled || (attempt > 0 && !snap.session.running)) {
				// Read again: the run may have ended after the snapshot, which then holds only the part written by then. A turn
				// that still counts as running is about to be announced as finished.
				const turn = await turnNow();
				if (turn?.status === "error") throw failed(turn.error);
				if (turn && turn.status !== "running" && (settled || turn.status === "interrupted" || answerOf(turn))) return { sessionId: id, text: answerOf(turn) ?? "" };
			}
			const done = await ended;
			if (done.data.status === "error") throw failed(done.data.error);
			return { sessionId: id, text: answerOf(await turnNow()) ?? "" };
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			const code = error instanceof RemoteError ? error.code : "";
			// The other machine no longer has this chat (it restarted before saving it): the task is gone there,
			// and sending it again into a new chat could repeat whatever it was doing, so stop.
			if (sessionId && code === "session_not_found") throw new Error("the other machine no longer has this task (it may have restarted before saving it); nothing was sent again");
			if (attempt === 0 && c === undefined && opts.failFast && code !== "unauthorized") throw new Error(/older nHermes/.test(msg) ? msg : opts.failFast);
			if (code === "unauthorized" || code === "cancelled" || /run failed/.test(msg) || attempt >= (opts.maxAttempts ?? 20)) throw error;
			log.warn("peer connection problem; retrying", { url: t.url, attempt, error: msg });
			// A Stop meanwhile ends the wait at once; the loop's first line then gives up.
			await sleep(Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)), undefined, { signal: opts.signal }).catch(() => undefined);
		} finally {
			requests?.stop();
			c?.close();
		}
	}
}
