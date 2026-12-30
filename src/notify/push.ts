// Push notifications to the owner's devices: what to send and when, whatever carries it. An approval or a profile's
// question asked in a chat is sent at once, and replaced quietly on the devices it reached once it is answered,
// times out or is withdrawn; a chat's turn that finished or failed is sent too, unless the owner is looking at that chat
// on one of their devices (src/notify/presence.ts). Jobs notify through the scheduler, and delegated work answers in its
// parent chat; scheduled-task results, the `notify` tool and other
// notifications arrive through `send`. A chat another gateway in the network started here is that gateway's
// to notify, so a phone registered on both gets each notification once. A transport (src/notify/apns.ts) only
// delivers.
import type { Profiles } from "../core/profiles.ts";
import type { Hub, SessionEvent } from "../core/events.ts";
import type { SessionRow, Sessions } from "../core/sessions.ts";
import { logger, redact } from "../log.ts";
import type { Notification, OptionalNotifier } from "./notifier.ts";
import { plainText } from "./plain.ts";
import type { Presence } from "./presence.ts";

const log = logger("push");

export type PushKind = "approval" | "question" | "settled" | "turn" | "error" | "cron" | "notice" | "signin" | "test";

/** One notification, before a transport shapes it for its devices. Text is redacted by the transport. */
export type PushMessage = {
	kind: PushKind;
	title: string;
	body: string;
	/** The chat it is about (tapping it opens that chat), its profile, and the approval it asks for. */
	sessionId?: string;
	profileId?: string;
	/** The persistent bot whose chat it is. */
	botId?: string;
	approvalId?: string;
	/** The approval has no buttons on its notification: allowing it does more than run one call, which the chat's card says. */
	answerInChat?: true;
	/** A provider that needs signing in again, and the machine it needs it on (tapping it opens that sign-in). */
	provider?: string;
	/** An MCP server that needs signing in again (instead of `provider`). */
	mcpServer?: string;
	node?: string;
	/** The longer text, for a client that shows more than the banner. */
	text?: string;
	/** Notifications with the same key replace each other on a device. */
	collapse?: string;
};

export interface PushTransport {
	readonly name: string;
	/** Whether it has anywhere to send right now. */
	ready(): boolean;
	/** Sends to its devices (only those in `only`, when given) and answers the ids of the ones it reached. */
	push(m: PushMessage, only?: ReadonlySet<string>): Promise<Set<string>>;
}

export type PushOptions = {
	hub: Hub;
	profiles: Profiles;
	sessions: () => Sessions | undefined;
	transports: PushTransport[];
	/** Which chats the owner is looking at: their finished turns are not sent. */
	presence: Presence;
	/** A persistent bot's name: its chat's notifications come from the bot, not its profile. */
	botName?: (id: string) => string | undefined;
	/** How long after an approval is settled its banners are replaced (the answering device acts first). */
	settleDelayMs?: number;
};

type Open = { sessionId: string; profileId: string; reached: Map<PushTransport, Set<string>>; name: string };
const NAMES = { approval: "Approval", question: "Question", secret: "Private request" } as const;

// Keep the chat on the same line as the profile. An automatic title can still be the opening prompt.
const characters = new Intl.Segmenter();
function heading(profile: string, title: string, action?: string): string {
	const topic = redact(title).replace(/\s+/g, " ").trim();
	const parts = [profile, action];
	if (topic && topic !== "New chat") {
		const chars: string[] = [];
		for (const { segment } of characters.segment(topic)) {
			chars.push(segment);
			if (chars.length > 32) break;
		}
		parts.push(chars.length > 32 ? chars.slice(0, 31).join("").trimEnd() + "…" : topic);
	}
	return parts.filter(Boolean).join(" · ");
}

export class Push implements OptionalNotifier {
	readonly name = "push";
	private readonly o: PushOptions & { settleDelayMs: number };
	private readonly open = new Map<string, Open>();
	private readonly timers = new Set<NodeJS.Timeout>();
	private off?: () => void;

	constructor(o: PushOptions) {
		this.o = { ...o, settleDelayMs: o.settleDelayMs ?? 2500 };
	}

	start(): void {
		this.off ??= this.o.hub.subscribeAll((sid, e) => this.onEvent(sid, e));
	}

	stop(): void {
		this.off?.();
		this.off = undefined;
		for (const t of this.timers) clearTimeout(t);
		this.timers.clear();
	}

	ready(): boolean {
		return this.o.transports.some((t) => t.ready());
	}

	/** Scheduled-task results, the notify tool, forwarded notifications. */
	async send(n: Notification): Promise<void> {
		const row = n.sessionId ? this.o.sessions()?.get(n.sessionId) : undefined;
		const profileId = n.profile ?? row?.profile;
		const profile = profileId ? (this.o.profiles.get(profileId)?.displayName ?? profileId) : undefined;
		const kind: PushKind = n.signIn ? "signin" : n.priority === 1 ? "error" : row?.kind === "job" ? "cron" : "notice";
		const text = plainText(redact(n.message));
		const reached = await this.pushAll({
			kind,
			title: profile ? `${profile} · ${n.title}` : n.title,
			body: text.slice(0, 300),
			text: text.slice(0, 1200),
			...(n.sessionId ? { sessionId: n.sessionId } : {}),
			...(profileId ? { profileId } : {}),
			...(n.signIn && "provider" in n.signIn ? { provider: n.signIn.provider, node: n.signIn.node, collapse: `signin-${n.signIn.node}-${n.signIn.provider}` } : {}),
			...(n.signIn && "mcpServer" in n.signIn ? { mcpServer: n.signIn.mcpServer, node: n.signIn.node, collapse: `signin-${n.signIn.node}-mcp-${n.signIn.mcpServer}` } : {}),
		});
		if (count(reached) === 0) throw new Error("no device accepted the notification");
	}

	/** A turn of a member's profile finished, in a chat this gateway runs for its client (src/federation/chats.ts). */
	remoteFinished(sessionId: string, t: { text: string; status: string; error?: string }): void {
		this.turnFinished(sessionId, t).catch((error) => log.warn("push failed", { error: String(error).slice(0, 300) }));
	}

	private onEvent(sid: string, e: SessionEvent): void {
		if (e.type !== "approval.requested" && e.type !== "approval.resolved" && e.type !== "run.finished") return;
		if (!this.ready()) return;
		const run = async () => {
			if (e.type === "approval.requested") await this.approvalRequested(e.request);
			else if (e.type === "approval.resolved") this.later(this.o.settleDelayMs, () => this.settle(e.requestId, e.reason));
			else await this.turnFinished(sid, { text: e.answer, status: e.status, error: e.error });
		};
		run().catch((error) => log.warn("push failed", { error: String(error).slice(0, 300) }));
	}

	private about(sessionId: string, fallbackProfile = "") {
		const row = this.o.sessions()?.get(sessionId);
		const profileId = row?.profile ?? fallbackProfile;
		const bot = row?.bot_id ? this.o.botName?.(row.bot_id) : undefined;
		if (bot) return { row, profileId, profile: bot, title: "" };
		return { row, profileId, profile: this.o.profiles.get(profileId)?.displayName ?? (profileId || "nHermes"), title: row?.title ?? "" };
	}

	private async approvalRequested(r: Extract<SessionEvent, { type: "approval.requested" }>["request"]): Promise<void> {
		const { row, profileId, profile, title } = this.about(r.sessionId, r.profile);
		if (drivenElsewhere(row)) return;
		// Lead with the actual question. Keep raw commands in the chat, even when the rule has no description.
		// A secret request is opened and filled in like a question: no buttons on the banner.
		const asks = r.kind !== "approval";
		const what = plainText(redact(r.kind === "secret" ? r.description : r.kind === "question"
			? r.questions.map((q) => q.prompt.trim()).filter(Boolean).join("\n") || r.caption || r.description
			: r.description.trim() || "A command is waiting for your decision."));
		const reached = await this.pushAll({
			kind: asks ? "question" : "approval",
			title: heading(profile, title, NAMES[r.kind]),
			body: what.slice(0, 180),
			...(asks ? { text: what.slice(0, 1200) } : {}),
			sessionId: r.sessionId,
			profileId,
			approvalId: r.requestId,
			...(r.kind === "approval" && r.allowLabel ? { answerInChat: true as const } : {}),
			collapse: `approval-${r.requestId}`,
		});
		this.open.set(r.requestId, { sessionId: r.sessionId, profileId, reached, name: NAMES[r.kind] });
	}

	/** The approval is no longer waiting: its banner is replaced, quietly, on every device it reached. */
	private async settle(requestId: string, reason: "answered" | "timeout" | "cancelled"): Promise<void> {
		const o = this.open.get(requestId);
		if (!o) return;
		this.open.delete(requestId);
		const { profile, profileId, title } = this.about(o.sessionId, o.profileId);
		const m: PushMessage = {
			kind: "settled",
			title: heading(profile, title),
			body: reason === "answered" ? `${o.name} answered.` : `${o.name} no longer pending.`,
			sessionId: o.sessionId,
			profileId,
			approvalId: requestId,
			collapse: `approval-${requestId}`,
		};
		await Promise.all([...o.reached].filter(([, ids]) => ids.size > 0).map(([t, ids]) => t.push(m, ids)));
	}

	private async turnFinished(sid: string, e: { text: string; status: string; error?: string }): Promise<void> {
		const { row, profileId, profile, title } = this.about(sid);
		if (!row || (row.kind !== "chat" && row.kind !== "bot") || drivenElsewhere(row)) return;
		if (e.status === "interrupted") return;
		if (this.o.presence.watching(sid)) return void log.info("push not needed, the chat is on screen", { session: sid });
		const failed = e.status === "error";
		const text = failed ? redact(e.error?.trim() || "The turn failed.") : plainText(redact(e.text)) || "Done";
		await this.pushAll({
			kind: failed ? "error" : "turn",
			title: heading(profile, title, failed ? "Failed" : undefined),
			body: text.slice(0, 300),
			text: text.slice(0, 1200),
			sessionId: sid,
			profileId,
			...(row.bot_id ? { botId: row.bot_id } : {}),
			collapse: `turn-${sid}`,
		});
	}

	private async pushAll(m: PushMessage): Promise<Map<PushTransport, Set<string>>> {
		const reached = new Map<PushTransport, Set<string>>();
		await Promise.all(
			this.o.transports
				.filter((t) => t.ready())
				.map(async (t) => {
					try {
						reached.set(t, await t.push(m));
					} catch (error) {
						log.warn("push transport failed", { transport: t.name, error: String(error).slice(0, 300) });
					}
				}),
		);
		if (count(reached) > 0) log.info("push sent", { kind: m.kind, devices: count(reached) });
		return reached;
	}

	private later(ms: number, fn: () => Promise<void>): void {
		const t = setTimeout(() => {
			this.timers.delete(t);
			fn().catch((error) => log.warn("push failed", { error: String(error).slice(0, 300) }));
		}, ms);
		t.unref?.();
		this.timers.add(t);
	}
}

const count = (reached: Map<PushTransport, Set<string>>) => [...reached.values()].reduce((n, s) => n + s.size, 0);

/**
 * A chat another gateway in the network started here (its client chats with our profile through it, or one of its
 * profiles delegated to ours). That gateway notifies for it.
 */
function drivenElsewhere(row: SessionRow | undefined): boolean {
	return row?.source.startsWith("member:") ?? false;
}
