// The owner's chats with a network member's profile, on the client API (docs/API.md "Chats with a member's profile").
// The chat is catalogued here (title, preview, pins) under the id its conversation has on the member;
// everything else is the member's: this gateway passes the app's calls on over the member's /api/v1 socket
// (TLS-PSK) and its events back, with the member's profile ids turned into the `<profile>-<node>` ids used here. The
// member's approval requests and its profiles' questions for these chats are asked here through this gateway's own
// approvals, so they reach the owner the same way a local profile's do, and the answer goes back.
import { type Approvals, forwardedRequest, fromMachine } from "../core/approvals.ts";
import type { Profile, Profiles } from "../core/profiles.ts";
import type { ProjectAnswer, ProjectRequest } from "../core/project-context.ts";
import { AnswerText } from "../core/answer.ts";
import type { Hub } from "../core/events.ts";
import { type ProjectAssignment, quickAllowed, type SessionRow, type Sessions } from "../core/sessions.ts";
import { logger } from "../log.ts";
import { thinkingLevel } from "./roster.ts";
import type { WakeUpJson } from "../api/shapes/chat.ts";
import type { ApiEvent } from "../api/socket.ts";
import { ApiClient, RemoteError } from "../remote/api-client.ts";
import type { Members } from "./members.ts";

const log = logger("member-chats");

export type MemberChatsDeps = {
	sessions: () => Sessions;
	profiles: Profiles;
	members: Members;
	approvals: Approvals;
	hub: Hub;
	/** A member's turn finished in a chat run here (its reply and status): notifications. */
	finished?: (sessionId: string, turn: { text: string; status: string; error?: string }) => void;
};

type Listener = (e: ApiEvent) => void;

/** One member's socket, reopened while anything here follows or waits on its chats. */
class Link {
	private client: ApiClient | undefined;
	private opening: Promise<ApiClient> | undefined;
	private retry: NodeJS.Timeout | undefined;
	private failures = 0;
	private closed = false;
	/** Chats subscribed on the member through this socket. */
	readonly subscribed = new Set<string>();
	private readonly o: { nodeId: string; chats: MemberChats; deps: MemberChatsDeps };

	constructor(o: { nodeId: string; chats: MemberChats; deps: MemberChatsDeps }) {
		this.o = o;
	}

	private get name(): string {
		return this.o.deps.members.get(this.o.nodeId)?.name ?? "the member";
	}

	async call<T = Record<string, unknown>>(op: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
		const c = await this.connect();
		if (params.projectRelay && (!Array.isArray(c.hello.features) || !c.hello.features.includes("projects"))) {
			throw new RemoteError("not_available", `Update ${this.name} before using its profiles in a project.`);
		}
		// A member that does not know a quick chat's options would keep the chat, or give it the owner's memory.
		if ((params.ephemeral === true || params.context === false) && (!Array.isArray(c.hello.features) || !c.hello.features.includes("sessions.quick"))) {
			throw new RemoteError("not_available", `Update ${this.name} before starting a quick chat with its profiles.`);
		}
		return c.call<T>(op, params, timeoutMs);
	}

	connect(): Promise<ApiClient> {
		if (this.closed) return Promise.reject(new RemoteError("offline", "link closed"));
		if (this.client && !this.client.closed) return Promise.resolve(this.client);
		this.opening ??= this.open().finally(() => (this.opening = undefined));
		return this.opening;
	}

	private async open(): Promise<ApiClient> {
		const target = this.o.deps.members.target(this.o.nodeId);
		if (!target) throw new RemoteError("not_found", `${this.name} is no longer a member of the network`);
		const c = await ApiClient.open(target, this.name);
		this.client = c;
		this.failures = 0;
		this.subscribed.clear();
		c.onEvent((e) => this.o.chats.onEvent(this.o.nodeId, e));
		c.onClose(() => this.onClose(c));
		return c;
	}

	private onClose(c: ApiClient): void {
		if (this.client !== c) return;
		this.client = undefined;
		const lost = [...this.subscribed];
		this.subscribed.clear();
		// Whoever followed these chats may have missed events: they subscribe again.
		for (const id of lost) this.o.chats.stale(id);
		this.reconnect();
	}

	/** Tries again, backing off, for as long as something here needs the member. */
	private reconnect(): void {
		if (this.closed || !this.o.chats.needsLink(this.o.nodeId)) return;
		const delay = Math.min(30_000, 500 * 2 ** Math.min(this.failures++, 6));
		this.retry = setTimeout(() => {
			this.connect().then(
				() => this.o.chats.relink(this.o.nodeId),
				() => this.reconnect(),
			);
		}, delay);
		this.retry.unref();
	}

	close(): void {
		this.closed = true;
		if (this.retry) clearTimeout(this.retry);
		this.client?.close();
	}
}

export class MemberChats {
	private readonly d: MemberChatsDeps;
	private readonly links = new Map<string, Link>();
	private readonly listeners = new Map<string, Set<Listener>>();
	private readonly running = new Set<string>();
	/** The wake-ups each chat's profile has set on the member, as it last reported them. */
	private readonly wakes = new Map<string, WakeUpJson[]>();
	/** Keep all parts for the catalogue and the start of just the final reply for its notification. */
	private readonly replies = new Map<string, AnswerText>();
	/** The member's approval request ids → the ask waiting here. */
	private readonly asks = new Map<string, AbortController>();

	constructor(deps: MemberChatsDeps) {
		this.d = deps;
	}

	isRunning(id: string): boolean {
		return this.running.has(id);
	}

	/** A chat's pending wake-ups on the member (docs/API.md "Sessions"). */
	wakeUps(id: string): WakeUpJson[] {
		return this.wakes.get(id) ?? [];
	}

	/** Closes the links to machines that are no longer members. */
	dropGone(): void {
		for (const [nodeId, link] of this.links) {
			if (this.d.members.get(nodeId)) continue;
			link.close();
			this.links.delete(nodeId);
		}
	}

	close(): void {
		for (const l of this.links.values()) l.close();
		this.links.clear();
	}

	/** The reverse direction: ask the member that owns this project's catalogue for just this chat's context. */
	projectContext(node: string, id: string, request: ProjectRequest): Promise<ProjectAnswer> {
		return this.link(node).call("sessions.projectContext", { id, ...request });
	}

	/** Starts a chat with a member's profile; it is the owner's own chat there (`relay`), not delegated work. */
	async create(profile: Profile, opts: ProjectAssignment & { title?: string; source?: string; ephemeral?: boolean; context?: boolean }): Promise<SessionRow> {
		const remote = this.remoteOf(profile);
		quickAllowed(opts);
		const r = await this.link(remote.nodeId).call<{ session: { id: string } }>("sessions.create", {
			profileId: remote.profile,
			relay: true,
			...(opts.projectId ? { projectRelay: true } : {}),
			...(opts.title ? { title: opts.title } : {}),
			...(opts.ephemeral ? { ephemeral: true } : {}),
			...(opts.context === false ? { context: false } : {}),
		});
		const id = r.session.id;
		if (!id) throw new RemoteError("internal", `${remote.node} did not start a chat`);
		return this.d.sessions().registerRemote(id, profile.name, remote.nodeId, { ...opts, source: opts.source ?? "app" });
	}

	/** Passes one call about a chat with a member's profile to the member; its answer comes back with local ids. */
	async forward(row: SessionRow, op: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const profile = this.profileOf(row);
		const r = await this.link(row.remote_node!).call<Record<string, unknown>>(op, { ...params, id: row.id });
		if (op === "sessions.submit" || op === "sessions.steer") {
			const text = typeof params.text === "string" ? params.text : "";
			if (text) this.d.sessions().recordRemote(row.id, { prompt: text });
		}
		if (op === "sessions.subscribe") {
			this.link(row.remote_node!).subscribed.add(row.id);
			// Asked there before anything here followed the chat (a scheduled task's run, or this gateway restarted since).
			if (Array.isArray(r.approvals)) for (const a of r.approvals as RemoteApproval[]) void this.ask(row.remote_node!, a);
		}
		// The member's own model and reasoning for the chat (it may have chosen its own), for this gateway's answers.
		const s = r.session as { title?: unknown; model?: { provider?: unknown; id?: unknown }; thinking?: unknown; fast?: unknown; running?: unknown } | undefined;
		if (s && typeof s === "object") {
			if (typeof s.running === "boolean") this.setRunning(row.id, s.running);
			const { provider, id } = s.model ?? {};
			const model = typeof provider === "string" && provider && typeof id === "string" && id ? `${provider}/${id}`.slice(0, 200) : undefined;
			this.d.sessions().recordRemote(row.id, { model, thinking: thinkingLevel(s.thinking), fast: typeof s.fast === "boolean" ? s.fast : undefined, title: typeof s.title === "string" ? s.title : undefined });
		}
		return localize(r, profile);
	}

	/** A call about one of a member's profiles that is not about a chat (its models). */
	async forProfile(profile: Profile, op: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const remote = this.remoteOf(profile);
		return localize(await this.link(remote.nodeId).call<Record<string, unknown>>(op, { ...params, profileId: remote.profile }), profile);
	}

	/** The chat was deleted here: delete it on the member too (best effort). */
	async deleted(row: SessionRow): Promise<void> {
		this.running.delete(row.id);
		this.wakes.delete(row.id);
		await this.link(row.remote_node!)
			.call("sessions.delete", { id: row.id })
			.catch((e: unknown) => log.warn("could not delete the chat on the member", { session: row.id, error: String(e) }));
	}

	/**
	 * Follows a chat's events (a client has it open). The member side is subscribed by the snapshot call, and stays
	 * subscribed until the running turn ends even after the last client leaves: its end is what clears `running`,
	 * keeps the reply as the preview and sends the notification.
	 */
	follow(id: string, fn: Listener): () => void {
		let set = this.listeners.get(id);
		if (!set) this.listeners.set(id, (set = new Set()));
		set.add(fn);
		return () => {
			set.delete(fn);
			if (set.size > 0) return;
			this.listeners.delete(id);
			this.release(id);
		};
	}

	/** Unsubscribes from a chat on the member once nobody here follows it and no turn is running in it. */
	private release(id: string): void {
		if (this.listeners.has(id) || this.running.has(id)) return;
		for (const link of this.links.values()) if (link.subscribed.delete(id)) void link.call("sessions.unsubscribe", { id }).catch(() => undefined);
	}

	/** Whether this gateway still needs the member's socket: a chat there is followed here, or running. */
	needsLink(nodeId: string): boolean {
		const sessions = this.d.sessions();
		return [...this.listeners.keys(), ...this.running].some((id) => sessions.get(id)?.remote_node === nodeId);
	}

	/** The socket came back: chats that were running are followed again, so their end and approvals arrive. */
	relink(nodeId: string): void {
		const link = this.links.get(nodeId);
		if (!link) return;
		for (const id of this.running) {
			if (this.d.sessions().get(id)?.remote_node !== nodeId) continue;
			void link
				.call<{ session: { running?: boolean } }>("sessions.subscribe", { id, limit: 1 })
				.then((snap) => {
					link.subscribed.add(id);
					if (snap.session.running === false) this.setRunning(id, false);
				})
				.catch((e: unknown) => log.debug("resubscribe after reconnect failed", { session: id, error: String(e) }));
		}
	}

	/** Tells those following a chat that they may have missed events and should subscribe again. */
	stale(id: string): void {
		this.emit(id, { event: "session.stale", sessionId: id, at: Date.now(), data: {} });
	}

	onEvent(nodeId: string, e: ApiEvent): void {
		if (e.event === "approval.requested") return void this.ask(nodeId, e.data.approval as RemoteApproval);
		if (e.event === "approval.resolved") return void this.asks.get(String(e.data.id))?.abort();
		const id = e.sessionId ?? (e.event === "session.updated" ? String((e.data.session as { id?: unknown } | undefined)?.id ?? "") : "");
		const row = id ? this.d.sessions().get(id) : undefined;
		if (!row || row.remote_node !== nodeId) return;
		const sessions = this.d.sessions();
		switch (e.event) {
			case "turn.started":
				this.replies.set(id, new AnswerText());
				this.setRunning(id, true);
				break;
			case "item.finished":
				this.replies.get(id)?.add(e.data.item as { type?: string; text?: string; caption?: string; kind?: string });
				break;
			case "turn.finished": {
				const reply = this.replies.get(id);
				this.replies.delete(id);
				this.setRunning(id, false);
				sessions.recordRemote(id, { answer: reply?.all ?? "" });
				this.d.finished?.(id, {
					text: reply?.answer ?? "",
					status: String(e.data.status ?? "complete"),
					error: typeof e.data.error === "string" ? e.data.error : undefined,
				});
				break;
			}
			case "session.updated": {
				// The member sends these whether or not the chat is subscribed, so they also correct `running` when a
				// turn's end was missed.
				const { title, running, wakeUps } = e.data.session as { title?: unknown; running?: unknown; wakeUps?: unknown };
				if (typeof title === "string" && title && title !== row.title) sessions.recordRemote(id, { title });
				if (Array.isArray(wakeUps)) this.setWakes(id, wakeUps);
				if (typeof running === "boolean") this.setRunning(id, running);
				return;
			}
			case "session.deleted":
				return;
		}
		if (e.sessionId) this.emit(id, localize(e as unknown as Record<string, unknown>, this.profileOf(row)) as unknown as ApiEvent);
	}

	private emit(id: string, e: ApiEvent): void {
		for (const fn of this.listeners.get(id) ?? []) fn(e);
	}

	/** Keeps only well-formed entries; a change tells clients the chat's row changed. */
	private setWakes(id: string, list: unknown[]): void {
		const next = list.filter((w): w is WakeUpJson => {
			const x = w as Partial<WakeUpJson> | null;
			return typeof x?.id === "string" && typeof x.at === "number" && typeof x.note === "string" && typeof x.setAt === "number";
		}).map(({ id, at, note, setAt, on }) => {
			const events = Array.isArray(on?.events) ? on.events.filter((e) => typeof e === "string") : [];
			return { id, at, note, setAt, ...(typeof on?.server === "string" && events.length > 0 ? { on: { server: on.server, events } } : {}) };
		});
		if (JSON.stringify(next) === JSON.stringify(this.wakeUps(id))) return;
		if (next.length) this.wakes.set(id, next);
		else this.wakes.delete(id);
		const row = this.d.sessions().get(id);
		if (row) this.d.hub.publishGlobal({ type: "sessions.changed", profile: row.profile, sessionId: id });
	}

	private setRunning(id: string, running: boolean): void {
		if (running === this.running.has(id)) return;
		if (running) this.running.add(id);
		else {
			this.running.delete(id);
			this.release(id);
		}
		const row = this.d.sessions().get(id);
		if (row) this.d.hub.publishGlobal({ type: "sessions.changed", profile: row.profile, sessionId: id });
	}

	/** A member's approval request for a chat catalogued here is asked here, and the answer goes back. */
	private async ask(nodeId: string, a: RemoteApproval): Promise<void> {
		const row = this.d.sessions().get(a.sessionId);
		// A group chat turn's own connection asks for it (src/core/rooms.ts); asking here too would show two cards.
		if (!row || row.remote_node !== nodeId || row.kind === "room" || this.asks.has(a.id)) return;
		const node = this.d.members.get(nodeId)?.name ?? "another machine";
		const controller = new AbortController();
		this.asks.set(a.id, controller);
		try {
			const request = forwardedRequest(a);
			const answer = await this.d.approvals.relay(request, { sessionId: row.id, profile: row.profile, description: fromMachine(node, request.description), ...callOf(a) }, controller.signal);
			if (!controller.signal.aborted) await this.link(nodeId).call("approvals.answer", { id: a.id, ...answer });
		} catch (error) {
			log.warn("approval for a member's chat not answered there", { session: row.id, error: String(error) });
		} finally {
			this.asks.delete(a.id);
		}
	}

	private link(nodeId: string): Link {
		if (!this.d.members.get(nodeId)) {
			this.links.get(nodeId)?.close();
			this.links.delete(nodeId);
			throw new RemoteError("not_found", "that machine is no longer a member of the network");
		}
		let link = this.links.get(nodeId);
		if (!link) this.links.set(nodeId, (link = new Link({ nodeId, chats: this, deps: this.d })));
		return link;
	}

	private remoteOf(profile: Profile): NonNullable<Profile["remote"]> {
		if (!profile.remote) throw new RemoteError("profile_not_found", `No profile with id ${profile.name}.`);
		return profile.remote;
	}

	private profileOf(row: SessionRow): Profile {
		const profile = this.d.profiles.get(row.profile);
		if (!profile?.remote) throw new RemoteError("profile_not_found", `${row.profile} is no longer in the network`);
		return profile;
	}
}

type RemoteApproval = { id: string; sessionId: string } & Record<string, unknown>;

/** The step that waits, by its ids there: the chat's turns come from the member as they are, so they name it here too. */
function callOf(a: RemoteApproval): { toolCallId?: string; callSessionId?: string } {
	return { ...(typeof a.toolCallId === "string" ? { toolCallId: a.toolCallId } : {}), ...(typeof a.callSessionId === "string" ? { callSessionId: a.callSessionId } : {}) };
}

/** The member names its profile by its own name; here it is `<profile>-<node>`. */
function localize<T>(value: T, profile: Profile): T {
	const fix = (v: unknown): void => {
		if (!v || typeof v !== "object") return;
		if (Array.isArray(v)) return v.forEach(fix);
		const o = v as Record<string, unknown>;
		if (o.profileId === profile.remote?.profile) o.profileId = profile.name;
		for (const x of Object.values(o)) if (x && typeof x === "object") fix(x);
	};
	fix(value);
	return value;
}
