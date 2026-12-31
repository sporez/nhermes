// Sessions: conversations that belong to a profile. A session id is a string (`<date>_<time>_<hex>`) mapped to a
// Durable conversation id; the catalogue row (title, preview, counts, flags) is ours. Deleting a
// session never touches its profile.
import { randomBytes } from "node:crypto";
import type { AgentChange, ConvId, Engine, EntryRecord, SubmitOptions, UserInput, WaitingChange } from "../engine/engine.ts";
import type { ApprovalMode } from "../config.ts";
import { logger, redact } from "../log.ts";
import { AnswerText } from "./answer.ts";
import { catalogFilter } from "./session-list.ts";
import { HistoryIndex } from "./history-index.ts";
import { TurnPages } from "./turn-pages.ts";
import { cardHandle } from "./cards.ts";
import { cardText } from "./card-text.ts";
import type { ChatTitles } from "./chat-titles.ts";
import type { AppDb } from "../store/db.ts";
import type { Approvals } from "./approvals.ts";
import type { Profile, Profiles } from "./profiles.ts";
import type { Hub, UsageSummary } from "./events.ts";
import { type LiveHooks, LiveSession, type OwnerPrompt } from "./live.ts";
import { projectTranscript, recentToolCalls, textOf, type ToolCallRecord, type TranscriptRow, userPlain } from "./transcript.ts";
import { opensTurn, projectTurns, type Turn, type TurnItem } from "./turns.ts";

const log = logger("sessions");

/** `room`: a profile's own session for one group chat thread (src/core/rooms.ts); not listed in clients. */
/** `bot`: a persistent bot's one ongoing chat with the owner; `bot-work`: its background looks (src/bots/bots.ts). */
export type SessionKind = "chat" | "job" | "delegate" | "room" | "bot" | "bot-work";

export type SessionRow = {
	id: string;
	conversation_id: number;
	profile: string;
	kind: SessionKind;
	title: string;
	title_source: string;
	preview: string;
	source: string;
	created_at: number;
	last_active: number;
	message_count: number;
	model_calls: number;
	archived: number;
	pinned: number;
	deleted: number;
	parent_id: string | null;
	job_id: string | null;
	/** The persistent bot this conversation belongs to: it runs with the bot's prompt and tools, not the profile's. */
	bot_id: string | null;
	skills: string;
	model_override: number;
	thinking_override: number;
	/** The chat's own fast mode choice; null follows its profile (`Sessions.fast`). */
	fast: number | null;
	/** Node id of the member that holds this chat's conversation (a chat with a member's profile). */
	remote_node: string | null;
	/** The chat's own approval mode, set only by the owner; null runs in its profile's mode (docs/SECURITY.md). */
	mode: ApprovalMode | null;
	/** That member's model (`provider/modelId`), reasoning level and fast mode for the chat, as it last reported them. */
	remote_model: string | null;
	remote_thinking: string | null;
	remote_fast: number | null;
	/** The "recent chats" prompt section as this chat first saw it; null until then. */
	recap: string | null;
	project_id: string | null;
	project_private: number;
	/** The member that relayed this owner chat holds its project and controls access. */
	project_relay: number;
	/** A chat that is not kept: never listed or recalled, deleted when idle (`EPHEMERAL_IDLE_S`). 1 until kept. */
	ephemeral: number;
	/** 0: the owner's memory and past chats never reach this chat (set when it is created). */
	context: number;
};

/** What a chat's profile is given beyond its own settings: project tools, and the memory a quick chat leaves out. */
export type ChatScope = { project: boolean; ephemeral: boolean; context: boolean };

export const chatScope = (row: Pick<SessionRow, "project_id" | "project_relay" | "ephemeral" | "context">): ChatScope => ({
	project: Boolean(row.project_id || row.project_relay),
	ephemeral: row.ephemeral === 1,
	context: row.context !== 0,
});

/** An ephemeral chat idle this long is deleted (the app that had it open quit or crashed). */
export const EPHEMERAL_IDLE_S = 24 * 3600;

/** How chats with a member's profile are run (src/federation/proxy.ts). */
export type RemoteSessionHooks = { running: (id: string) => boolean; deleted: (row: SessionRow) => Promise<void> };

const KEPT_CHAT =
	"profile = ? AND deleted = 0 AND archived = 0 AND ephemeral = 0 AND kind = 'chat' AND remote_node IS NULL AND project_relay = 0 AND message_count > 0 AND (source NOT LIKE 'member:%' OR source LIKE 'member:%:owner')";

/** A profile's chats with the owner (`Sessions.ownerChats`); its one parameter is the profile. */
export const OWNER_CHAT = `${KEPT_CHAT} AND project_id IS NULL`;

/** What a bot may read of them: none with memory off, and a project's shared chats only when the owner lets bots read that project. */
export const BOT_CHAT = `${KEPT_CHAT} AND context != 0 AND (project_id IS NULL OR (project_private = 0 AND project_id IN (SELECT id FROM projects WHERE bots_can_read = 1)))`;

/** A bot's one chat with the owner; its parameter is the bot. */
export const OWN_CHAT = "kind = 'bot' AND bot_id = ? AND deleted = 0";

const SHARED_CHAT = "project_id = ? AND id != ? AND deleted = 0 AND archived = 0 AND ephemeral = 0 AND kind = 'chat' AND project_private = 0";

export type ProjectAssignment = { projectId?: string | null; projectPrivate?: boolean; projectRelay?: boolean };
/** `ephemeral` and `context` (default true): a quick chat's options (docs/API.md "Quick chats"). */
type CreateOptions = ProjectAssignment & { kind?: SessionKind; source?: string; title?: string; parentId?: string; jobId?: string; botId?: string; skills?: string[]; ephemeral?: boolean; context?: boolean };

/** Ephemeral chats are never listed: to every list (clients, the panel, usage, a task's chat) they are like deleted ones. */
export type ListOptions = { projectId?: string; source?: string; limit: number; offset: number; archived: "exclude" | "only" | "include"; order: "recent" | "created"; kinds?: SessionKind[]; exceptKinds?: SessionKind[]; exceptUnless?: string[]; search?: string };


type Block = { type: string };
type Msg = { role: string; content: string | Block[]; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning?: number; totalTokens: number; cost?: { total: number } } };

/** One model call's usage (input counts cache writes; cost in USD). */
export type UsageEvent = { at: number; model: string; input: number; output: number; cacheRead: number; reasoning: number; cost: number };
/** A chat's totals to date: input excludes cache reads and writes; models are `provider/modelId`. */
export type SessionSpend = { models: string[]; input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; total: number; calls: number; costUsd: number };

function sameNames(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");
}

function sessionIdNow(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}_${randomBytes(3).toString("hex")}`;
}

export function autoTitle(prompt: string): string {
	const one = prompt.replace(/\s+/g, " ").trim();
	if (one.length <= 60) return one;
	const cut = one.slice(0, 60);
	const space = cut.lastIndexOf(" ");
	return (space > 30 ? cut.slice(0, space) : cut) + "…";
}

export class Sessions {
	readonly history: HistoryIndex;
	private readonly pages: TurnPages;
	private readonly lives = new Map<string, LiveSession>();
	private readonly byConvCache = new Map<number, string>();
	private readonly engine: Engine;
	private readonly db: AppDb;
	private readonly profiles: Profiles;
	private readonly hub: Hub;
	private readonly approvals: Approvals;
	private readonly agentFor: (profile: Profile, scope?: ChatScope) => AgentChange;
	private remote: RemoteSessionHooks | undefined;
	private botAgent: ((row: SessionRow) => AgentChange | undefined) | undefined;
	private botProfile: ((row: SessionRow, profile: Profile) => Profile) | undefined;
	private readonly modelOutcome: LiveHooks["onModelOutcome"];
	private readonly titles: ChatTitles;
	private sweep: NodeJS.Timeout | undefined;

	constructor(engine: Engine, db: AppDb, profiles: Profiles, hub: Hub, approvals: Approvals, agentFor: (profile: Profile, scope?: ChatScope) => AgentChange, titles: ChatTitles, modelOutcome?: LiveHooks["onModelOutcome"]) {
		this.agentFor = agentFor;
		this.history = new HistoryIndex(db, engine);
		this.pages = new TurnPages(engine, this.history);
		this.modelOutcome = modelOutcome;
		this.titles = titles;
		this.engine = engine;
		this.db = db;
		this.profiles = profiles;
		this.hub = hub;
		this.approvals = approvals;
	}

	get(id: string): SessionRow | undefined {
		return this.db.get<SessionRow>("SELECT * FROM sessions WHERE id = ? AND deleted = 0", id);
	}

	require(id: string): SessionRow {
		const row = this.get(id);
		if (!row) throw new UnknownSession(id);
		return row;
	}

	byConversation(convId: ConvId): SessionRow | undefined {
		const cached = this.byConvCache.get(convId);
		const row = cached ? this.get(cached) : this.db.get<SessionRow>("SELECT * FROM sessions WHERE conversation_id = ?", convId);
		if (row) this.byConvCache.set(convId, row.id);
		return row;
	}

	profileOf(convId: ConvId): Profile | undefined {
		const row = this.byConversation(convId);
		const profile = row && this.profiles.get(row.profile);
		return row?.bot_id && profile ? (this.botProfile?.(row, profile) ?? profile) : profile;
	}

	async create(profileName: string, opts: CreateOptions = {}): Promise<SessionRow> {
		const profile = this.profiles.require(profileName);
		if (profile.isPeer) throw new Error(`${profile.name} is an agent on another machine; delegate to it instead`);
		quickAllowed(opts);
		const convId = await this.engine.create(this.agentFor(profile, { project: Boolean(opts.projectId || opts.projectRelay), ephemeral: opts.ephemeral === true, context: opts.context !== false }));
		return this.register(convId, profile.name, opts);
	}

	/** How a persistent bot's conversation runs, and the bot as a profile (src/bots/bots.ts), set once the bots exist. */
	setBots(b: { agent: (row: SessionRow) => AgentChange | undefined; profile: (row: SessionRow, profile: Profile) => Profile }): void {
		this.botAgent = b.agent;
		this.botProfile = b.profile;
	}

	/** A persistent bot's conversation: made without tools, then given the bot's own by `followProfile`. */
	async createForBot(profileName: string, opts: { kind: "bot" | "bot-work"; botId: string; title: string }): Promise<SessionRow> {
		const profile = this.profiles.require(profileName);
		const convId = await this.engine.create({ model: profile.model, tools: [] });
		const row = this.register(convId, profile.name, { ...opts, source: "bot" });
		await this.followProfile(row.id);
		return row;
	}

	setRemoteHooks(hooks: RemoteSessionHooks): void {
		this.remote = hooks;
	}

	/** Catalogues a chat whose conversation lives on a member, under the id it has there. */
	registerRemote(id: string, profileName: string, nodeId: string, opts: CreateOptions & { lastActive?: number } = {}): SessionRow {
		const existing = this.get(id);
		if (existing) return existing;
		quickAllowed(opts);
		const now = Date.now() / 1000;
		const placeholder = Math.min(0, this.db.get<{ m: number | null }>("SELECT MIN(conversation_id) AS m FROM sessions")?.m ?? 0) - 1;
		this.db.run(
			`INSERT INTO sessions (id, conversation_id, profile, kind, title, title_source, source, created_at, last_active, remote_node, project_id, project_private, ephemeral, context)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id,
			placeholder,
			profileName,
			opts.kind ?? "chat",
			opts.title ?? "",
			opts.title ? "given" : "auto",
			opts.source ?? "ios",
			now,
			opts.lastActive ?? now,
			nodeId,
			opts.projectId ?? null,
			opts.projectPrivate ? 1 : 0,
			opts.ephemeral ? 1 : 0,
			opts.context === false ? 0 : 1,
		);
		this.hub.publishGlobal({ type: "sessions.changed", profile: profileName, sessionId: id });
		return this.require(id);
	}

	/** Keeps a member chat's catalogue row current from what passes through (prompts, answers, titles). */
	recordRemote(id: string, e: { prompt?: string; answer?: string; title?: string; model?: string; thinking?: string; fast?: boolean }): void {
		if (e.prompt !== undefined) this.onUserPlaced(id, e.prompt);
		if (e.answer !== undefined) this.onRunFinished(id, e.answer);
		const title = e.title?.trim();
		if (title && this.db.run("UPDATE sessions SET title = ? WHERE id = ? AND title != ? AND deleted = 0", title, id, title).changes) {
			this.hub.publish(id, { type: "title", title });
		}
		const row = this.get(id);
		if (!row) return;
		const [model, thinking, fast] = [e.model ?? row.remote_model, e.thinking ?? row.remote_thinking, e.fast === undefined ? row.remote_fast : Number(e.fast)];
		if (model === row.remote_model && thinking === row.remote_thinking && fast === row.remote_fast) return;
		this.db.run("UPDATE sessions SET remote_model = ?, remote_thinking = ?, remote_fast = ? WHERE id = ?", model, thinking, fast, id);
		this.hub.publishGlobal({ type: "sessions.changed", profile: row.profile, sessionId: id });
	}

	/** Records a conversation created elsewhere (a delegation's child) as a session of `profileName`. */
	register(convId: ConvId, profileName: string, opts: CreateOptions = {}): SessionRow {
		const existing = this.db.get<SessionRow>("SELECT * FROM sessions WHERE conversation_id = ?", convId);
		if (existing) return existing;
		const id = sessionIdNow();
		const now = Date.now() / 1000;
		this.db.run(
			`INSERT INTO sessions (id, conversation_id, profile, kind, title, title_source, source, created_at, last_active, parent_id, job_id, bot_id, skills, project_id, project_private, project_relay, ephemeral, context)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id,
			convId,
			profileName,
			opts.kind ?? "chat",
			opts.title ?? "",
			opts.title ? "given" : "auto",
			opts.source ?? "ios",
			now,
			now,
			opts.parentId ?? null,
			opts.jobId ?? null,
			opts.botId ?? null,
			JSON.stringify(opts.skills ?? []),
			opts.projectId ?? null,
			opts.projectPrivate ? 1 : 0,
			opts.projectRelay ? 1 : 0,
			opts.ephemeral ? 1 : 0,
			opts.context === false ? 0 : 1,
		);
		this.byConvCache.set(convId, id);
		this.hub.publishGlobal({ type: "sessions.changed", profile: profileName, sessionId: id });
		return this.require(id);
	}

	/** One profile's sessions, or (no profile) every profile's. */
	list(profileName: string | undefined, o: ListOptions): { rows: SessionRow[]; total: number } {
		const { clause, params, scan } = catalogFilter(this.db, profileName, o);
		const order = o.order === "recent" ? "pinned DESC, last_active DESC, rowid ASC" : "created_at DESC, rowid ASC";
		const rows = this.db.all<SessionRow>(`SELECT * FROM sessions WHERE ${clause} ORDER BY ${order} LIMIT ? OFFSET ?`, ...params, o.limit, o.offset);
		const total = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM sessions ${scan ? "NOT INDEXED" : ""} WHERE ${clause}`, ...params)?.n ?? 0;
		return { rows, total };
	}

	/**
	 * A profile's chats with the owner, latest first: its own chats here, or the owner's relayed from a member.
	 * Not jobs, delegated tasks, archived chats, chats with a member's profile, or work a member started.
	 */
	ownerChats(profileName: string, opts: { limit: number; except?: string }): SessionRow[] {
		return this.db.all<SessionRow>(`SELECT * FROM sessions WHERE ${OWNER_CHAT} AND id != ? ORDER BY last_active DESC LIMIT ?`, profileName, opts.except ?? "", opts.limit);
	}

	/** One of `ownerChats`, by id. */
	ownerChat(profileName: string, id: string): SessionRow | undefined {
		return this.db.get<SessionRow>(`SELECT * FROM sessions WHERE ${OWNER_CHAT} AND id = ?`, profileName, id);
	}

	/** Project recall is independent of the owner's pin order and of the profile the chat belongs to. */
	projectChats(projectId: string, except: string, limit: number, offset: number) {
		const rows = this.db.all<SessionRow>(`SELECT * FROM sessions WHERE ${SHARED_CHAT} ORDER BY last_active DESC, id DESC LIMIT ? OFFSET ?`, projectId, except, limit, offset);
		const total = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM sessions WHERE ${SHARED_CHAT}`, projectId, except)?.n ?? 0;
		return { rows, total };
	}

	projectChat(projectId: string, except: string, id: string): SessionRow | undefined {
		return this.db.get<SessionRow>(`SELECT * FROM sessions WHERE ${SHARED_CHAT} AND id = ?`, projectId, except, id);
	}

	/** An existing chat may already be in another chat's cached recap. Remove that reference when it moves. */
	assign(id: string, assignment: ProjectAssignment): SessionRow {
		const row = this.require(id);
		if (assignment.projectId || assignment.projectRelay) {
			if (row.ephemeral) throw new SessionError(403, "Keep this chat before putting it in a project.");
			if (!row.context) throw new SessionError(403, "A chat with memory off cannot be in a project.");
		}
		const project = assignment.projectId === undefined ? row.project_id : assignment.projectId;
		const hidden = project && (assignment.projectPrivate ?? row.project_private) ? 1 : 0;
		const relay = assignment.projectRelay ?? Boolean(row.project_relay);
		this.db.run("UPDATE sessions SET project_id = ?, project_private = ?, project_relay = ?, recap = NULL WHERE id = ?", project, hidden, relay ? 1 : 0, id);
		this.db.run("UPDATE sessions SET recap = NULL WHERE profile = ? AND instr(recap, ?) > 0", row.profile, id);
		this.hub.publishGlobal({ type: "sessions.changed", profile: row.profile, sessionId: id });
		return this.require(id);
	}

	setRecap(id: string, recap: string): void {
		this.db.run("UPDATE sessions SET recap = ? WHERE id = ?", recap, id);
	}

	/** Sets or clears (null) the chat's own approval mode. */
	setMode(id: string, mode: ApprovalMode | null): SessionRow {
		const row = this.require(id);
		this.db.run("UPDATE sessions SET mode = ? WHERE id = ?", mode, id);
		this.hub.publishGlobal({ type: "sessions.changed", profile: row.profile, sessionId: id });
		return this.require(id);
	}

	/**
	 * Whether a chat asks for fast answers: its own choice, else its profile's. Nobody waits for a scheduled task or a bot,
	 * so theirs, and the work they hand on, are fast only when the owner turned it on in the task's or the bot's own chat.
	 */
	fast(row: SessionRow): boolean {
		if (row.remote_node && row.remote_fast !== null) return row.remote_fast === 1;
		if (row.fast !== null) return row.fast === 1;
		let root = row;
		for (let i = 0; root.parent_id && i < 20; i++) root = this.get(root.parent_id) ?? { ...root, parent_id: null };
		if (root.kind === "bot-work") root = this.db.get<SessionRow>(`SELECT * FROM sessions WHERE ${OWN_CHAT}`, root.bot_id) ?? root;
		if (root.kind === "job" || root.bot_id) return root.fast === 1;
		return this.profiles.get(row.profile)?.fast === true;
	}

	/** The chat's own choice, from its next model call. */
	setFast(id: string, fast: boolean): void {
		this.db.run("UPDATE sessions SET fast = ? WHERE id = ?", fast ? 1 : 0, id);
	}

	update(id: string, patch: { title?: string; archived?: boolean; pinned?: boolean }): SessionRow {
		const row = this.require(id);
		if (patch.title !== undefined || patch.archived) this.titles.cancel(id);
		if (patch.title !== undefined) this.db.run("UPDATE sessions SET title = ?, title_source = 'given' WHERE id = ?", patch.title.trim(), id);
		if (patch.archived !== undefined) this.db.run("UPDATE sessions SET archived = ? WHERE id = ?", patch.archived ? 1 : 0, id);
		if (patch.pinned !== undefined) this.db.run("UPDATE sessions SET pinned = ? WHERE id = ?", patch.pinned ? 1 : 0, id);
		if (patch.title !== undefined) this.hub.publish(id, { type: "title", title: patch.title.trim() });
		this.hub.publishGlobal({ type: "sessions.changed", profile: row.profile, sessionId: id });
		return this.require(id);
	}

	/**
	 * Keeps an ephemeral chat: from now on an ordinary one (listed, in later chats' recaps, named if untitled), with
	 * the work it delegated. Its profile gets the memory tools from its next turn; nothing is remembered retroactively.
	 * A chat with a member's profile is kept on the member first (the API forwards it).
	 */
	async keep(id: string): Promise<SessionRow> {
		const row = this.require(id);
		if (!row.ephemeral) return row;
		const ids = [id];
		for (let i = 0; i < ids.length; i++) ids.push(...this.db.all<{ id: string }>("SELECT id FROM sessions WHERE parent_id = ? AND ephemeral = 1", ids[i]!).map((r) => r.id));
		this.db.run(`UPDATE sessions SET ephemeral = 0 WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids);
		if (!row.remote_node) {
			if (!row.title && row.title_source === "auto") await this.nameKept(row);
			if (!this.isRunning(id)) await this.followProfile(id);
		}
		this.hub.publishGlobal({ type: "sessions.changed", profile: row.profile, sessionId: id });
		return this.require(id);
	}

	/** A kept chat is named from its first owner message, as it would have been then. */
	private async nameKept(row: SessionRow): Promise<void> {
		let first: Turn | undefined;
		for await (const batch of this.engine.scan(row.conversation_id, 32)) {
			first = projectTurns(batch).find((t) => t.user && !t.user.from);
			if (first) break;
		}
		const words = first?.user ? userPlain(textOf(first.user.content)) : "";
		if (!first || !words.trim()) return;
		const title = autoTitle(redact(words));
		if (!this.db.run("UPDATE sessions SET title = ? WHERE id = ? AND title = '' AND title_source = 'auto'", title, row.id).changes) return;
		this.hub.publish(row.id, { type: "title", title });
		this.titles.prompt({ ...row, ephemeral: 0 }, { entryId: Number(first.id.slice(1)), words });
	}

	/**
	 * Deletes ephemeral chats idle since before `now - EPHEMERAL_IDLE_S` (seconds), the ordinary way. Not one
	 * that is running. Returns the ids deleted.
	 */
	async expireEphemeral(now = Date.now() / 1000): Promise<string[]> {
		const idle = this.db.all<{ id: string }>("SELECT id FROM sessions WHERE ephemeral = 1 AND deleted = 0 AND last_active < ?", now - EPHEMERAL_IDLE_S);
		const gone: string[] = [];
		for (const { id } of idle) {
			if (this.isRunning(id)) continue;
			if (await this.delete(id).catch((e: unknown) => (log.warn("could not delete an idle ephemeral chat", { session: id, error: String(e) }), false))) gone.push(id);
		}
		if (gone.length) log.info("deleted idle ephemeral chats", { count: gone.length });
		return gone;
	}

	/** Runs `expireEphemeral` now and every hour until `stopSweep`. */
	startSweep(everyMs = 3600_000): void {
		this.stopSweep();
		const run = () => void this.expireEphemeral().catch((e: unknown) => log.warn("ephemeral chat sweep failed", { error: String(e) }));
		this.sweep = setInterval(run, everyMs);
		this.sweep.unref();
		run();
	}

	stopSweep(): void {
		if (this.sweep) clearInterval(this.sweep);
		this.sweep = undefined;
	}

	/**
	 * Removes a session from the catalogue and stops any run in it. The Durable transcript remains in
	 * durable.sqlite (Pi Durable has no conversation delete); `nhermes purge` is the place to add one.
	 */
	async delete(id: string): Promise<boolean> {
		const row = this.get(id);
		if (!row) return false;
		this.titles.cancel(id);
		if (row.remote_node) {
			this.approvals.cancelSession(id);
			this.db.run("UPDATE sessions SET deleted = 1 WHERE id = ?", id);
			this.hub.publishGlobal({ type: "sessions.changed", profile: row.profile, sessionId: id });
			await this.remote?.deleted(row);
			return true;
		}
		if (await this.engine.isBusy(row.conversation_id)) {
			this.approvals.cancelSession(id);
			await this.engine.abort(row.conversation_id);
		}
		this.db.run("UPDATE sessions SET deleted = 1 WHERE id = ?", id);
		await this.lives.get(id)?.detach();
		this.lives.delete(id);
		this.hub.publishGlobal({ type: "sessions.changed", profile: row.profile, sessionId: id });
		return true;
	}

	/** Whether a run is going (from the live projection; every running session has one attached). */
	isRunning(id: string): boolean {
		if (this.remote && this.get(id)?.remote_node) return this.remote.running(id);
		return this.lives.get(id)?.running ?? false;
	}

	/** Runs going on, leaving out persistent bots' background looks (which wait for these). */
	runningCount(): number {
		let n = 0;
		for (const l of this.lives.values()) if (l.running && this.get(l.sessionId)?.kind !== "bot-work") n++;
		return n;
	}

	/** The live projection of a session, attached to its Durable event stream. */
	async live(id: string): Promise<LiveSession> {
		const row = this.require(id);
		let live = this.lives.get(id);
		if (!live) {
			live = new LiveSession(id, row.conversation_id, this.engine, this.hub, {
				onUserPlaced: (sid, text, owner) => this.onUserPlaced(sid, text, owner),
				onAssistant: (sid) => void this.db.run("UPDATE sessions SET model_calls = model_calls + 1 WHERE id = ?", sid),
				onModelOutcome: this.modelOutcome,
				onRunFinished: (sid, text, status, ownerEntryId) => this.onRunFinished(sid, text, status === "complete" ? ownerEntryId : undefined),
				usage: (sid) => this.usage(sid),
			});
			this.lives.set(id, live);
		}
		await live.attach();
		return live;
	}

	/** Re-attach live projections for conversations that were mid-run when the process stopped. */
	async attachBusy(): Promise<number> {
		let n = 0;
		for (const convId of await this.engine.busyConversations()) {
			const row = this.byConversation(convId);
			if (row && !row.deleted) {
				await this.live(row.id);
				n++;
			}
		}
		return n;
	}

	/**
	 * Brings a session's model, reasoning level and tools in line with its profile, unless the chat chose its
	 * own model or level (the per-chat switch). Called before each prompt, so changing a profile in config,
	 * the panel or the client API reaches its existing sessions.
	 */
	async followProfile(id: string): Promise<void> {
		const row = this.require(id);
		const profile = this.profiles.get(row.profile);
		if (!profile) return;
		const current = await this.engine.agentModel(row.conversation_id);
		const agent = row.bot_id ? this.botAgent?.(row) : this.agentFor(profile, chatScope(row));
		if (!agent) return;
		const wanted = agent.tools;
		const model = (row.bot_id ? (agent.model as typeof profile.model) : undefined) ?? profile.model;
		const change: { model?: { provider: string; modelId: string }; thinkingLevel?: AgentChange["thinkingLevel"]; tools?: AgentChange["tools"] } = {};
		if (!row.model_override && (current.model?.provider !== model.provider || current.model?.modelId !== model.modelId)) change.model = model;
		if (!row.thinking_override && current.thinking !== profile.thinking) change.thinkingLevel = profile.thinking as AgentChange["thinkingLevel"];
		if (Array.isArray(wanted) && !sameNames(current.tools, wanted.map((t) => t.name))) change.tools = wanted;
		if (change.model || change.thinkingLevel || change.tools) await this.engine.configure(row.conversation_id, change);
	}

	markOverride(id: string, what: "model" | "thinking"): void {
		this.db.run(`UPDATE sessions SET ${what === "model" ? "model_override" : "thinking_override"} = 1 WHERE id = ?`, id);
	}

	async submit(id: string, text: UserInput, opts: SubmitOptions = {}): Promise<{ status: "streaming" | "queued" | "steered"; submission: string }> {
		const row = this.require(id);
		const busyNow = this.lives.get(id)?.running ?? false;
		if (!busyNow) await this.followProfile(id);
		const live = await this.live(id);
		const busy = live.running || (await this.engine.isBusy(row.conversation_id));
		if (opts.whenBusy === "steer" && opts.requestId !== undefined) {
			// A message sent earlier with this id and still queued becomes this steer; its turn keeps the original id.
			// Every steer is Durable's `<id>:steer`, so its retries replay the steer, never the withdrawn original.
			const queued = await this.engine.withdrawQueued(row.conversation_id, opts.requestId);
			if (queued.result === "taken") return { status: "streaming", submission: queued.status };
			opts = { ...opts, durableRequestId: `${opts.requestId}:steer` };
		}
		const r = await this.engine.submit(row.conversation_id, text, opts);
		this.db.run("UPDATE sessions SET last_active = ? WHERE id = ?", Date.now() / 1000, id);
		if (r.status === "done" || r.status === "unanswered") return { status: "streaming", submission: r.status };
		if (!busy) return { status: "streaming", submission: r.status };
		return { status: opts.whenBusy === "steer" ? "steered" : r.status === "queued" ? "queued" : "streaming", submission: r.status };
	}

	/** Whether a message is one this chat has and is still working on or holds queued, sent again. */
	async sentAgain(id: string, requestId: string | undefined): Promise<boolean> {
		return requestId !== undefined && this.engine.isOpen(this.require(id).conversation_id, requestId);
	}

	/** The owner messages Durable still holds queued in this chat, in queue order (by the id their turn will carry). */
	waiting(id: string) {
		return this.engine.waiting(this.require(id).conversation_id);
	}

	updateWaiting(id: string, requestId: string, change: WaitingChange) {
		return this.engine.updateWaiting(this.require(id).conversation_id, requestId, change);
	}

	async interrupt(id: string): Promise<boolean> {
		const row = this.require(id);
		this.approvals.cancelSession(id);
		const busy = await this.engine.isBusy(row.conversation_id);
		// Stop means everything this chat started: tasks handed to other profiles in the background too, so their
		// answers do not arrive later and start another run.
		await this.engine.abort(row.conversation_id, { background: true });
		return busy;
	}


	/** The chat as turns (core/turns.ts), the running one with what is streaming now. */
	async turns(id: string): Promise<{ turns: Turn[]; running: boolean }> {
		const session = this.require(id);
		const live = await this.live(id);
		const entries = await this.engine.entries(session.conversation_id);
		return { turns: projectTurns(entries, { running: live.running, partial: live.partial() }), running: live.running };
	}

	/** Re-project only turns containing a matching call, including pending calls and card substitutions. */
	async toolResult(id: string, itemId: string) {
		const live = await this.live(id);
		for await (const call of this.history.calls(live.convId, cardHandle(itemId))) {
			const entries = await this.engine.turnEntries(live.convId, call);
			for await (const batch of this.engine.scan(live.convId, 32, { min: call + 1 })) {
				const next = batch.findIndex(opensTurn);
				entries.push(...(next < 0 ? batch : batch.slice(0, next + 1)));
				if (next >= 0) break;
			}
			for (const t of projectTurns(entries, { running: live.running })) {
				for (const item of t.items) if (item.type === "tool" && item.id === itemId) return item;
			}
		}
	}

	/** The newest turns, or those before a visible turn of this chat. */
	async turnsPage(id: string, cursor: string | undefined, limit: number) {
		const live = await this.live(id);
		return this.pages.read(live, limit, cursor);
	}

	/**
	 * What a run answered (`answer`: an entry id), for another profile to read: all it wrote around its last cards, and
	 * what every card it showed says.
	 */
	async answerFor(convId: ConvId, answer: number): Promise<string> {
		const items = await this.answeredItems(convId, answer);
		const said = new AnswerText(() => "");
		for (const i of items) said.add(i);
		const cards = items.flatMap((i) => (i.type === "card" && i.kind !== "question" ? [cardText(i)] : []));
		return [said.answer, ...cards].filter(Boolean).join("\n\n");
	}

	/** What a run answered, where the owner is only told about it: a card reads as its caption. */
	async answerText(convId: ConvId, answer: number): Promise<string> {
		const said = new AnswerText();
		for (const i of await this.answeredItems(convId, answer)) said.add(i);
		return said.answer;
	}

	/** The items of the turn an answer ended. */
	private async answeredItems(convId: ConvId, answer: number): Promise<TurnItem[]> {
		const entries = await this.engine.turnEntries(convId, answer);
		return projectTurns(entries.filter((e) => e.kind !== "nh.notice")).findLast((t) => t.user)?.items ?? [];
	}

	/** Stop the scan when the caller has enough context. */
	async *newestEntries(convId: ConvId) {
		for await (const batch of this.engine.entriesBackwards(convId, 64)) yield* batch;
	}

	/** For the reviewer and recent-chat prompts. User and assistant text are entry-local, including redaction. */
	async *words(id: string, oldestFirst = false) {
		const convId = this.require(id).conversation_id;
		for await (const batch of this.engine.scan(convId, 64, { order: oldestFirst ? "ascending" : "descending" })) {
			for (const r of projectTranscript(batch)) if (r.role === "user" || r.role === "assistant") yield r;
		}
	}

	async rows(id: string): Promise<TranscriptRow[]> {
		return projectTranscript(await this.engine.entries(this.require(id).conversation_id));
	}

	/** A chat's last `limit` tool calls, oldest first (src/core/transcript.ts recentToolCalls). */
	async toolCalls(id: string, limit: number): Promise<ToolCallRecord[]> {
		return recentToolCalls(await this.history.recentTools(this.require(id).conversation_id, limit), limit);
	}

	/** Each model call's usage in a chat, with when it happened and on which model (for usage analytics). */
	async usageEvents(id: string): Promise<UsageEvent[]> {
		const out: UsageEvent[] = [];
		for (const e of await this.engine.entries(this.require(id).conversation_id)) {
			const m = e.model?.[0] as (Msg & { timestamp?: number; provider?: string; model?: string }) | undefined;
			if (m?.role !== "assistant" || !m.usage || m.usage.totalTokens <= 0) continue;
			out.push({
				at: (m.timestamp ?? 0) / 1000,
				model: m.provider && m.model ? `${m.provider}/${m.model}` : (m.model ?? ""),
				input: m.usage.input + m.usage.cacheWrite,
				output: m.usage.output,
				cacheRead: m.usage.cacheRead,
				reasoning: m.usage.reasoning ?? 0,
				cost: m.usage.cost?.total ?? 0,
			});
		}
		return out;
	}

	/** A chat's spend to date from its usage ledger alone (cheap enough for a list of chats). */
	async spend(id: string): Promise<SessionSpend> {
		const row = this.require(id);
		const state = await this.engine.usage(row.conversation_id);
		const sum: SessionSpend = { models: Object.keys(state.models), input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: row.model_calls, costUsd: 0 };
		for (const u of Object.values(state.models) as { input: number; output: number; reasoning?: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost?: { total: number } }[]) {
			sum.input += u.input;
			sum.output += u.output;
			sum.reasoning += u.reasoning ?? 0;
			sum.cacheRead += u.cacheRead;
			sum.cacheWrite += u.cacheWrite;
			sum.total += u.totalTokens;
			sum.costUsd += u.cost?.total ?? 0;
		}
		return sum;
	}

	async usage(id: string): Promise<UsageSummary> {
		const row = this.require(id);
		const [state, agent, recent] = await Promise.all([
			this.engine.usage(row.conversation_id),
			this.engine.agentModel(row.conversation_id),
			this.engine.latestEntries(row.conversation_id, 40),
		]);
		const sum = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
		for (const u of Object.values(state.models) as { input: number; output: number; reasoning?: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost?: { total: number } }[]) {
			sum.input += u.input;
			sum.output += u.output;
			sum.reasoning += u.reasoning ?? 0;
			sum.cacheRead += u.cacheRead;
			sum.cacheWrite += u.cacheWrite;
			sum.total += u.totalTokens;
			sum.cost += u.cost?.total ?? 0;
		}
		let contextUsed = 0;
		for (const e of recent) {
			const m = e.model?.[0] as Msg | undefined;
			if (m?.role === "assistant" && m.usage && m.usage.totalTokens > 0) {
				contextUsed = m.usage.input + m.usage.cacheRead + m.usage.cacheWrite + m.usage.output;
				break;
			}
		}
		return {
			model: agent.model ? `${agent.model.provider}/${agent.model.modelId}` : "",
			input: sum.input,
			output: sum.output,
			reasoning: sum.reasoning,
			cacheRead: sum.cacheRead,
			cacheWrite: sum.cacheWrite,
			total: sum.total,
			calls: this.get(id)?.model_calls ?? row.model_calls,
			contextUsed,
			contextMax: agent.contextWindow,
			costUsd: sum.cost,
		};
	}

	private onUserPlaced(id: string, shown: string, owner?: OwnerPrompt): void {
		const row = this.get(id);
		if (!row) return;
		const text = userPlain(shown);
		const now = Date.now() / 1000;
		this.db.run("UPDATE sessions SET last_active = ? WHERE id = ?", now, id);
		// An ephemeral chat is named only if it is kept (`keep`).
		if (!row.ephemeral && !row.title && row.title_source === "auto" && text.trim()) {
			const title = autoTitle(redact(text));
			this.db.run("UPDATE sessions SET title = ? WHERE id = ?", title, id);
			if (!row.remote_node) this.hub.publish(id, { type: "title", title });
		}
		if (owner && !row.ephemeral) this.titles.prompt(row, owner);
		if (!row.preview) this.db.run("UPDATE sessions SET preview = ? WHERE id = ?", text.replace(/\s+/g, " ").slice(0, 200), id);
	}

	private onRunFinished(id: string, text: string, completedOwnerEntry?: number): void {
		const row = this.get(id);
		if (!row) return;
		void this.history.catchUp(row.conversation_id);
		const preview = text.trim() ? text.replace(/\s+/g, " ").slice(0, 200) : row.preview;
		// message_count: user prompts and answers in the transcript (two per finished run).
		this.db.run("UPDATE sessions SET last_active = ?, preview = ?, message_count = message_count + 2 WHERE id = ?", Date.now() / 1000, preview, id);
		if (completedOwnerEntry !== undefined) this.titles.answered(row, completedOwnerEntry);
		this.hub.publishGlobal({ type: "sessions.changed", profile: row.profile, sessionId: id });
		log.debug("run finished", { session: id });
	}
}

/** A chat's quick options that cannot go together with how it is created. */
export function quickAllowed(opts: CreateOptions): void {
	if ((opts.ephemeral || opts.context === false) && (opts.projectId || opts.projectRelay)) throw new SessionError(403, opts.ephemeral ? "A chat that is not kept cannot be in a project." : "A chat with memory off cannot be in a project.");
	if (opts.ephemeral && opts.kind && opts.kind !== "chat" && opts.kind !== "delegate") throw new SessionError(400, "Only a chat can be left unkept.");
}

/** A chat change that is refused; `status` is the HTTP status it answers with (src/api/errors.ts). */
export class SessionError extends Error {
	override name = "SessionError";
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export class UnknownSession extends Error {
	override name = "UnknownSession";
	readonly sessionId: string;
	constructor(id: string) {
		super(`session not found: ${id}`);
		this.sessionId = id;
	}
}
