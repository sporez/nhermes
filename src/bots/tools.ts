// The tools every persistent bot has (ARCHITECTURE.md "Persistent bots"): reading the owner's chats and the
// profile's memories within the bot's sources, keeping its own list and notes, and speaking to the owner. No tool here
// runs, fetches, sends or changes anything outside the bot's own rows and its chat. They are never offered to profiles,
// and each checks that a bot's conversation is calling. What else a bot can use is the owner's choice (src/bots/access.ts).
import { createHash } from "node:crypto";
import { Type } from "typebox";
import { defineExtension, defineTool, section, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Feature, LateServices } from "../app.ts";
import type { BotCard } from "../core/cards.ts";
import type { ChatAccess, IndexedMessage } from "../core/chat-index.ts";
import type { SessionRow } from "../core/sessions.ts";
import { parseLocal } from "../core/schedule.ts";
import { redact } from "../log.ts";
import { formatItem } from "../memory/memory.ts";
import { editNotes, mayRewrite, NOTE_HEADINGS, NOTES } from "./notes.ts";
import { when } from "./prompts.ts";
import { LIMITS } from "./settings.ts";
import { chatRef, parseChatRef } from "./sources.ts";
import { type BotRow, type Evidence, type LookAhead, OpportunityError, type OpportunityPatch, type OpportunityRow, PRIORITIES, type Priority } from "./store.ts";

export const TOOL_LIMITS = { title: 120, description: 500, relevance: 600, nextAction: 400, reason: 300, quote: 300, note: 1500, mention: 600, handoff: 4000, page: 24_000, message: 6000, createsPerLook: 8, mentions: 10 };

const READ = ["list_chats", "find_messages", "read_chat", "find_memories", "list_opportunities"];
const KEEP = ["add_opportunity", "update_opportunity", "close_opportunity", "edit_notes", "look_again", "cancel_look"];
/** Every tool that is a bot's own. */
export const BOT_TOOLS: ReadonlySet<string> = new Set([...READ, ...KEEP, "save_notes", "tell_owner", "mention_later", "mention_settled", "bring_up", "show_opportunity", "suggest_handoff"]);
/** What updates a bot's notes: allowed also when a look must stop, so it keeps what it learned. */
export const NOTE_TOOLS = ["edit_notes", "save_notes"];

/** The tools of a bot's chat, and of its background looks. The chat never writes all the notes: the owner is waiting. */
export function botToolNames(kind: "chat" | "work", bot: Pick<BotRow, "reach_out" | "notes">): string[] {
	return kind === "chat" ? [...READ, ...KEEP, "bring_up", "show_opportunity", "suggest_handoff"] : [...READ, ...KEEP, "mention_later", "mention_settled", ...(mayRewrite(bot.notes) ? ["save_notes"] : []), ...(bot.reach_out === 1 ? ["tell_owner"] : [])];
}

const out = (text: string) => ({ output: [{ type: "text" as const, text }] });
const squash = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** What the model wrote for the owner's eyes: redacted, without control characters, at most `n` characters. */
function clean(v: string | undefined, n: number): string | undefined {
	if (v === undefined) return undefined;
	return cut(redact(v).replace(/[\p{Cc}\p{Bidi_Control}]/gu, (c) => (c === "\n" ? "\n" : " ")).trim(), n);
}

export function botsFeature(late: LateServices): Feature {
	const tz = late.config.timezone;

	/** The bot calling, the conversation it calls from, and the look going on there. */
	const caller = (conversationId: number): { bot: BotRow; row: SessionRow; cycle: number | null; work: boolean } => {
		const row = late.sessions().byConversation(conversationId);
		const bot = row?.bot_id ? late.bots().store.get(row.bot_id) : undefined;
		if (!row || !bot) throw new Error("only a bot has this tool");
		const work = row.kind === "bot-work";
		return { bot, row, work, cycle: work ? (late.bots().store.runningCycle(bot.id)?.id ?? null) : null };
	};

	const day = (v: string | undefined, end = false): number | undefined => {
		if (!v?.trim()) return undefined;
		const text = v.trim();
		const t = parseLocal(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T${end ? "23:59" : "00:00"}` : text, tz);
		if (Number.isNaN(t)) throw new Error(`cannot read the date "${v}"; use YYYY-MM-DD`);
		return t / 1000;
	};

	/** "own", or its own name when no profile it may read is called that, is the bot's own chat. */
	const access = (bot: BotRow, profile?: string): ChatAccess => {
		const a = late.bots().chatAccess(bot);
		if (!profile) return a;
		const asked = profile.trim().toLowerCase();
		const name = asked === "own" ? undefined : a.profiles.find((p) => p === profile || late.profiles().get(p)?.displayName.toLowerCase() === asked);
		if (name) return { profiles: [name], bots: true };
		if (asked === "own" || asked === bot.name.toLowerCase() || asked === bot.id) return { profiles: [], own: bot.id };
		throw new Error(`you cannot read chats with "${profile}"; you can read your own ("own")${a.profiles.length ? ` and those with: ${a.profiles.join(", ")}` : ""}`);
	};
	const profileName = (id: string) => late.profiles().get(id)?.displayName ?? id;
	const isOwn = (bot: BotRow, sessionId: string) => sessionId === bot.chat_session;
	const speaker = (m: IndexedMessage, profile: string, own: boolean) => (m.role === "owner" ? "owner" : m.role === "note" ? "gateway note" : own ? "you" : profileName(profile));
	const PROFILE = Type.Optional(Type.String({ description: 'Only chats with this profile; "own" for your own chat with the owner' }));

	const listChats = defineTool({
		name: "list_chats",
		description: "List the owner's chats you may read, latest first: title, profile, date and id.",
		parameters: Type.Object({ profile: PROFILE, before: Type.Optional(Type.String({ description: "Only chats last active before this date (YYYY-MM-DD)" })), limit: Type.Optional(Type.Number({ description: "Default 20, at most 50" })) }),
		replay: "safe",
		execute: async (args, api) => {
			const { bot } = caller(api.conversationId as number);
			const chats = late.chatIndex().chats(access(bot, args.profile), { limit: Math.min(Math.max(1, args.limit ?? 20), 50), before: day(args.before) });
			return out(chats.map((c) => `- ${c.id} ${isOwn(bot, c.id) ? "your own chat with the owner" : `${JSON.stringify(c.title || "Untitled chat")} with ${profileName(c.profile)}`}, last active ${when(c.last_active, tz)}, ${c.message_count} messages`).join("\n") || "No chats.");
		},
	});

	const findMessages = defineTool({
		name: "find_messages",
		description:
			"Search every message in the chats you may read, your own chat with the owner among them, however old, by words. It matches words, not meaning: try several wordings (a product's name, not only its kind). " +
			"Returns the best matches with a ref each; read_chat with the ref shows what was around it.",
		parameters: Type.Object({
			query: Type.String(),
			profile: PROFILE,
			after: Type.Optional(Type.String({ description: "Only messages from this date on (YYYY-MM-DD)" })),
			before: Type.Optional(Type.String({ description: "Only messages up to this date (YYYY-MM-DD)" })),
			limit: Type.Optional(Type.Number({ description: "Default 12, at most 40" })),
		}),
		replay: "safe",
		execute: async (args, api) => {
			const { bot, row, work } = caller(api.conversationId as number);
			const scope = access(bot, args.profile);
			const limit = Math.min(args.limit ?? 12, 40);
			// Its own is one long chat: asked for alone, every match in it counts.
			const hits = await late.chatIndex().search(scope, args.query, { limit, ...(scope.profiles.length === 0 ? { perChat: limit } : {}), ...(work ? {} : { asking: row.id }), after: day(args.after), before: day(args.before, true) });
			return out(hits.map((h) => `- ${chatRef(h.session_id, h.row)} ${isOwn(bot, h.session_id) ? "your own chat" : JSON.stringify(h.title || "Untitled chat")} (${speaker(h, h.profile, isOwn(bot, h.session_id))}, ${when(h.at, tz)}): ${JSON.stringify(h.snippet)}`).join("\n") || "Nothing matches. Try other words for the same thing.");
		},
	});

	/** As many messages as fit a page, kept from the start or from the end. */
	const page = (messages: IndexedMessage[], fromEnd: boolean): IndexedMessage[] => {
		const kept: IndexedMessage[] = [];
		let size = 0;
		for (const m of fromEnd ? [...messages].reverse() : messages) {
			size += Math.min(m.text.length, TOOL_LIMITS.message);
			if (size > TOOL_LIMITS.page && kept.length > 0) break;
			kept.push(m);
		}
		return fromEnd ? kept.reverse() : kept;
	};

	const readChat = defineTool({
		name: "read_chat",
		description:
			"Read one of the owner's chats. `chat` is a chat's id, for its latest messages, or a message's ref (chat:<id>#<n>), for the messages from just before it on. " +
			`"own" is your own chat with the owner. For more, give \`before\` or \`after\` a message number. A very long message is cut; \`whole\` with its number gives all of it. Cite messages as chat:<id>#<n>.`,
		parameters: Type.Object({ chat: Type.String(), before: Type.Optional(Type.Number()), after: Type.Optional(Type.Number()), whole: Type.Optional(Type.Number({ description: "One message in full, by its number" })) }),
		replay: "safe",
		execute: async (args, api) => {
			const { bot } = caller(api.conversationId as number);
			const index = late.chatIndex();
			const ref = parseChatRef(args.chat);
			const named = ref?.sessionId ?? args.chat.replace(/^chat:/, "").replace(/#.*$/, "").trim();
			const id = named === "own" ? (bot.chat_session ?? "") : named;
			const own = named === "own" || isOwn(bot, id);
			const chat = index.chat(access(bot), id);
			if (!chat) return out(own ? "You two have not talked yet." : `There is no chat ${id} you can read.`);
			await index.update(id);
			if (args.whole !== undefined) {
				const m = index.message(access(bot), id, args.whole);
				return out(m ? `[#${m.row} ${speaker(m, chat.profile, own)}, ${when(m.at, tz)}]\n${m.text}` : `There is no message #${args.whole} in this chat.`);
			}
			const around = ref && args.before === undefined && args.after === undefined;
			const lead = around ? index.messages(id, { before: ref.row, limit: 3, newest: true }) : [];
			const forward = around || args.after !== undefined;
			const found = around ? [...lead, ...index.messages(id, { after: ref.row - 1, limit: 400 })] : index.messages(id, { after: args.after, before: args.before, limit: 400, newest: !forward });
			const shown = page(found, !forward);
			const first = shown[0];
			const last = shown.at(-1);
			if (!first || !last || !index.chat(access(bot), id)) return out(own && args.before === undefined && args.after === undefined ? "You two have not talked yet." : "No messages there.");
			const more = [index.messages(id, { before: first.row, limit: 1 }).length ? `earlier: before ${first.row}` : "", index.messages(id, { after: last.row, limit: 1 }).length ? `later: after ${last.row}` : ""].filter(Boolean);
			const lines = shown.map((m) => `[#${m.row} ${speaker(m, chat.profile, own)}, ${when(m.at, tz)}] ${m.text.length > TOOL_LIMITS.message ? `${m.text.slice(0, TOOL_LIMITS.message)}… (cut; whole: ${m.row} for all of it)` : m.text}`);
			return out(`${own ? "Your own chat with the owner" : `Chat ${JSON.stringify(chat.title || "Untitled chat")} with ${profileName(chat.profile)}`}, chat:${id}${more.length ? ` (more: ${more.join(", ")})` : ""}\n\n${lines.join("\n\n")}`);
		},
	});

	const findMemories = defineTool({
		name: "find_memories",
		description: "Search memories (facts and notes) by words: your own, and those of the profile you were made from.",
		parameters: Type.Object({ query: Type.String(), limit: Type.Optional(Type.Number()) }),
		replay: "safe",
		execute: async (args, api) => {
			const { bot } = caller(api.conversationId as number);
			const profile = late.profiles().get(bot.profile);
			const who = profile && { name: profile.name, sharedMemory: profile.sharedMemory, bot: bot.id };
			const items = who ? late.memory().search(who, args.query, { limit: Math.min(args.limit ?? 8, 20) }) : [];
			return out(items.map((m) => `- ${formatItem(m, who)}`).join("\n") || "No memories match.");
		},
	});

	const evidenceSchema = Type.Array(Type.Object({ ref: Type.String({ description: "chat:<id>#<n>, a message you read; or mcp:<server>, for what a server told you just now" }), quote: Type.Optional(Type.String({ description: "A short exact excerpt of it (needed for a server)" })) }));

	/** What a server said in this conversation. Nothing keeps it but the quote, so the quote has to be really there. */
	const fromServer = async (conversationId: number, server: string, quote: string): Promise<Evidence> => {
		const wanted = squash(quote);
		if (!wanted) throw new Error(`quote what ${server} told you, word for word`);
		for (const e of (await late.sessions().entriesOf(conversationId as never)).toReversed()) {
			const m = e.model?.[0] as { role?: string; toolName?: string; isError?: boolean; timestamp?: number; content?: string | { type: string; text?: string }[] } | undefined;
			if (m?.role !== "toolResult" || m.isError || !m.toolName || late.mcpTool(m.toolName)?.server !== server) continue;
			const text = typeof m.content === "string" ? m.content : (m.content ?? []).map((b) => b.text ?? "").join("\n");
			if (squash(text).includes(wanted)) return { ref: `mcp:${server}#${createHash("sha256").update(wanted).digest("hex").slice(0, 8)}`, title: server, quote, at: (m.timestamp ?? Date.now()) / 1000 };
		}
		throw new Error(`${server} did not say that in this conversation; quote a short piece of its result word for word`);
	};

	/**
	 * Evidence as the owner will see it. Every ref must be a message the bot may read, and a quote is kept only when it is
	 * really in that message: otherwise the message's own opening stands in, so it always shows what was said.
	 */
	const evidence = async (bot: BotRow, conversationId: number, raw: { ref: string; quote?: string }[] | undefined): Promise<Evidence[]> => {
		const list: Evidence[] = [];
		for (const e of (raw ?? []).slice(0, 6)) {
			if (e.ref.startsWith("mcp:")) {
				const found = await fromServer(conversationId, e.ref.slice(4).replace(/#.*$/, ""), clean(e.quote, TOOL_LIMITS.quote) ?? "");
				if (!list.some((x) => x.ref === found.ref)) list.push(found);
				continue;
			}
			const found = late.bots().resolve(bot, e.ref);
			if (!found) throw new Error(`${e.ref} is not a message you can read; cite messages as read_chat and find_messages name them (chat:<id>#<n>)`);
			if (list.some((x) => x.ref === found.evidence.ref)) continue;
			const quote = clean(e.quote, TOOL_LIMITS.quote);
			const genuine = quote && squash(found.text).includes(squash(quote).replace(/…$/, ""));
			list.push({ ...found.evidence, quote: genuine ? quote : cut(found.text.replace(/\s+/g, " ").trim(), 240) });
		}
		return list;
	};

	/** Refused rather than cut, so the bot says it shorter instead of losing the end. */
	const described = (v: string | undefined): string | undefined => {
		if (v && v.trim().length > TOOL_LIMITS.description) throw new Error(`that description is ${v.trim().length} characters; say it in one or two sentences, under ${TOOL_LIMITS.description}`);
		return clean(v, TOOL_LIMITS.description);
	};

	const days = (v: number | undefined, max: number): number | undefined => (v !== undefined && Number.isFinite(v) && v > 0 ? Date.now() / 1000 + Math.min(v, max) * 86400 : undefined);
	const priority = Type.Optional(Type.Union(PRIORITIES.map((p) => Type.Literal(p))));
	const told = (o: OpportunityRow) => `${o.id} [${o.status}, ${o.priority}] ${o.title}`;

	const fields = {
		description: Type.Optional(Type.String({ description: `The open question or the thing to do, in one or two sentences (at most ${TOOL_LIMITS.description} characters). Not a report: the evidence leads back to the chat` })),
		relevance: Type.Optional(Type.String({ description: "Why it may matter to them" })),
		nextAction: Type.Optional(Type.String({ description: "What you would suggest doing, in a sentence" })),
		priority,
		reviewInDays: Type.Optional(Type.Number({ description: "When to look at it again (default 7)" })),
		expiresInDays: Type.Optional(Type.Number({ description: "When it stops mattering by itself" })),
	};

	const add = defineTool({
		name: "add_opportunity",
		description: "Add something you could help with to your list. The owner sees the list, so write it to them (\"you\"), with evidence from what you read.",
		parameters: Type.Object({ title: Type.String({ description: "Short and specific" }), ...fields, evidence: evidenceSchema }),
		execute: async (args, api) => {
			const { bot, cycle } = caller(api.conversationId as number);
			const { store } = late.bots();
			const title = clean(args.title, TOOL_LIMITS.title);
			if (!title) throw new Error("give it a title");
			const known = [...store.opportunities(bot.id, "open"), ...store.recentlyClosed(bot.id)].find((o) => squash(o.title) === squash(title));
			if (known) throw new Error(`that is already on your list: ${told(known)}`);
			if (cycle !== null && (store.cycle(cycle)?.created ?? 0) >= TOOL_LIMITS.createsPerLook) throw new Error(`you added ${TOOL_LIMITS.createsPerLook} in this look already; keep the best ones, and stop`);
			const proof = await evidence(bot, api.conversationId as number, args.evidence);
			if (proof.length === 0) throw new Error("evidence is needed: at least one message you read, or what a server told you");
			const o = store.create(bot.id, cycle, {
				title,
				description: described(args.description) ?? "",
				relevance: clean(args.relevance, TOOL_LIMITS.relevance) ?? "",
				nextAction: clean(args.nextAction, TOOL_LIMITS.nextAction) ?? "",
				priority: args.priority ?? "medium",
				evidence: proof,
				reviewAt: days(args.reviewInDays, 90),
				expiresAt: days(args.expiresInDays, 365),
			});
			late.bots().changed(bot.id);
			return out(`Added ${told(o)}`);
		},
	});

	const update = defineTool({
		name: "update_opportunity",
		description: "Change one on your list: its text, priority or review time, more evidence, or confirmed: true once new evidence bears it out.",
		parameters: Type.Object({ id: Type.String(), title: Type.Optional(Type.String()), ...fields, confirmed: Type.Optional(Type.Boolean()), evidence: Type.Optional(evidenceSchema) }),
		execute: async (args, api) => {
			const { bot, cycle } = caller(api.conversationId as number);
			const { store } = late.bots();
			const patch: OpportunityPatch = {
				title: clean(args.title, TOOL_LIMITS.title) || undefined,
				description: described(args.description),
				relevance: clean(args.relevance, TOOL_LIMITS.relevance),
				nextAction: clean(args.nextAction, TOOL_LIMITS.nextAction),
				priority: args.priority as Priority | undefined,
				status: args.confirmed ? "active" : undefined,
				evidence: await evidence(bot, api.conversationId as number, args.evidence),
				reviewAt: days(args.reviewInDays, 90),
				expiresAt: days(args.expiresInDays, 365),
			};
			const o = store.revise(bot.id, cycle, args.id, patch);
			late.bots().changed(bot.id);
			return out(`Updated ${told(o)}`);
		},
	});

	const close = defineTool({
		name: "close_opportunity",
		description: "Take one off your list: resolved (it was dealt with), expired (it no longer matters), dismissed (the owner does not want it) or merged (into another, by id).",
		parameters: Type.Object({ id: Type.String(), outcome: Type.Union([Type.Literal("resolved"), Type.Literal("expired"), Type.Literal("dismissed"), Type.Literal("merged")]), reason: Type.String({ description: "In a sentence" }), into: Type.Optional(Type.String({ description: "For merged: the one that stays" })) }),
		execute: async (args, api) => {
			const { bot, cycle, work } = caller(api.conversationId as number);
			// Only the owner dismisses: in the chat they can say so; a background look cannot decide it for them.
			if (args.outcome === "dismissed" && work) throw new OpportunityError("only the owner dismisses something; use resolved or expired");
			const o = late.bots().store.close(bot.id, cycle, args.id, args.outcome, clean(args.reason, TOOL_LIMITS.reason) ?? "", args.into);
			late.bots().changed(bot.id);
			return out(`Closed ${told(o)}`);
		},
	});

	const list = defineTool({
		name: "list_opportunities",
		description: "Your list, with everything about each one. The open ones are in your prompt already in short; this also reaches the closed ones.",
		parameters: Type.Object({ which: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("closed"), Type.Literal("all")])) }),
		replay: "safe",
		execute: async (args, api) => {
			const { bot } = caller(api.conversationId as number);
			const rows = late.bots().store.opportunities(bot.id, args.which ?? "open", 60);
			return out(rows.map((o) => `- ${told(o)}: ${o.description}${o.relevance ? `\n  Why: ${o.relevance}` : ""}${o.next_action ? `\n  Next: ${o.next_action}` : ""}${o.closed_reason ? `\n  Closed: ${o.closed_reason}` : ""}\n  Evidence: ${o.evidence}`).join("\n") || "Nothing.");
		},
	});

	const keepNotes = (bot: BotRow, notes: string) => {
		late.bots().store.update(bot.id, { notes: clean(notes, NOTES.max) ?? "" });
		late.bots().changed(bot.id);
		return out(`Saved. Your notes are ${notes.length} characters.`);
	};

	const changeNotes = defineTool({
		name: "edit_notes",
		description: "Change single lines of your notes; the rest stays as it is. Write only what is different.",
		parameters: Type.Object({
			replace: Type.Optional(Type.Array(Type.Object({ old: Type.String({ description: "A few words as they stand in your notes, enough to be found once" }), new: Type.String({ description: "What stands there instead" }) }))),
			remove: Type.Optional(Type.Array(Type.String({ description: "A few words of a line, enough to be found once: the whole line goes" }))),
			add: Type.Optional(Type.Array(Type.Object({ under: Type.Union(NOTE_HEADINGS.map((h) => Type.Literal(h))), line: Type.String() }))),
		}),
		execute: async (args, api) => {
			const { bot } = caller(api.conversationId as number);
			// On the notes as they are now: a look and the chat can both be changing them.
			const notes = editNotes(bot.notes, args);
			if (notes.length > NOTES.max) throw new Error(`your notes would be ${notes.length} characters, over ${NOTES.max}; nothing was changed. Remove lines that no longer matter in the same call`);
			return keepNotes(bot, notes);
		},
	});

	const saveNotes = defineTool({
		name: "save_notes",
		description: `Write all of your notes, in place of what is there: for your first ones, or to clean up long ones. Aim for at most ${NOTES.aim} characters.`,
		parameters: Type.Object({ notes: Type.String() }),
		execute: async (args, api) => {
			const { bot } = caller(api.conversationId as number);
			if (args.notes.length > NOTES.max) throw new Error(`that is ${args.notes.length} characters; keep your notes under ${NOTES.max}`);
			return keepNotes(bot, args.notes);
		},
	});

	const ownLooks = (all: LookAhead[]) => `Your own looks: ${all.map((a) => `${when(a.at, tz)}, ${a.reason}`).join("; ") || "none"}`;

	const lookAgain = defineTool({
		name: "look_again",
		description: "Set yourself a background look at a time that matters: a sale that ends tonight, something the owner asked you to come back to. Your usual looks go on as well. cancel_look takes one back.",
		parameters: Type.Object({
			when: Type.String({ description: `The owner's local time, YYYY-MM-DDTHH:MM; at least ${LIMITS.aheadMinS / 60} minutes from now` }),
			reason: Type.String({ description: "What to look at then, in a sentence: it is all you will be told. The owner can see it" }),
		}),
		execute: async (args, api) => {
			const { bot } = caller(api.conversationId as number);
			const at = day(args.when);
			const now = Date.now() / 1000;
			if (at === undefined) throw new Error("say when, as YYYY-MM-DDTHH:MM");
			if (at < now + LIMITS.aheadMinS - 60) throw new Error(`that is less than ${LIMITS.aheadMinS / 60} minutes away`);
			if (at > now + LIMITS.aheadMaxS) throw new Error("that is too far off; put it on your list with reviewInDays");
			const reason = clean(args.reason, TOOL_LIMITS.reason);
			if (!reason) throw new Error("give yourself the reason");
			return out(`Set. ${ownLooks(late.bots().lookAgain(bot.id, { at, reason }))}`);
		},
	});

	const cancelLook = defineTool({
		name: "cancel_look",
		description: "Take back a look you set yourself, when its reason is gone. Your usual looks go on.",
		parameters: Type.Object({ when: Type.String({ description: "Its time, as it was set: the owner's local time, YYYY-MM-DDTHH:MM" }) }),
		execute: async (args, api) => {
			const { bot } = caller(api.conversationId as number);
			const at = day(args.when);
			if (at === undefined) throw new Error("say which one by its time, as YYYY-MM-DDTHH:MM");
			return out(`Taken back. ${ownLooks(late.bots().cancelLook(bot.id, at))}`);
		},
	});

	const tell = defineTool({
		name: "tell_owner",
		description: "Tell the owner something now: you write to them in your chat, and their phone buzzes. Once per look, so put everything worth saying in it.",
		parameters: Type.Object({ note: Type.String({ description: "What to say, written to them: what you noticed, the facts that matter, why now, and what you suggest. The chat gets nothing else, so leave nothing out" }), opportunities: Type.Optional(Type.Array(Type.String(), { description: "The ids on your list it is about" })) }),
		execute: async (args, api) => {
			const { bot, cycle } = caller(api.conversationId as number);
			if (cycle === null) throw new Error("this look is over");
			const note = clean(args.note, TOOL_LIMITS.note);
			if (!note) throw new Error("say what to tell them");
			await late.bots().tell(bot, cycle, note, [...new Set(args.opportunities ?? [])]);
			return out("It goes to your chat now. Do not send it again; finish your look.");
		},
	});

	/** The ids as they stand on the bot's list, each once. */
	const onList = (bot: BotRow, ids: readonly string[] | undefined): string[] => {
		const all = [...new Set(ids ?? [])];
		for (const id of all) if (!late.bots().store.opportunity(bot.id, id)) throw new OpportunityError(`no opportunity ${id} on your list`);
		return all;
	};

	const mention = defineTool({
		name: "mention_later",
		description: "Keep something to bring up the next time the owner writes to you, without a buzz: worth their knowing, but it can wait. Your chat brings it up then, in its own words. mention_settled takes one back.",
		parameters: Type.Object({ note: Type.String({ description: `What to say, with the facts and dates that matter (at most ${TOOL_LIMITS.mention} characters). The chat gets nothing else` }), opportunities: Type.Optional(Type.Array(Type.String(), { description: "The ids on your list it is about" })) }),
		execute: async (args, api) => {
			const { bot, cycle } = caller(api.conversationId as number);
			if (cycle === null) throw new Error("this look is over");
			if (args.note.trim().length > TOOL_LIMITS.mention) throw new Error(`that is ${args.note.trim().length} characters; say it in under ${TOOL_LIMITS.mention}`);
			const note = clean(args.note, TOOL_LIMITS.mention);
			if (!note) throw new Error("say what to bring up");
			const ids = onList(bot, args.opportunities);
			const { store } = late.bots();
			const waiting = store.mentions(bot.id);
			const same = waiting.find((m) => squash(m.note) === squash(note));
			if (same) throw new Error(`that is already waiting, as ${same.id}`);
			if (waiting.length >= TOOL_LIMITS.mentions) throw new Error(`${TOOL_LIMITS.mentions} things are waiting already, which is the most; settle what no longer matters${bot.reach_out === 1 ? ", or write to them with what does" : ""}`);
			const m = store.mention(bot.id, note, ids);
			return out(`Kept as ${m.id}. It comes up when they next write to you.`);
		},
	});

	const settled = defineTool({
		name: "mention_settled",
		description: "Take off something that waits until the owner writes: said, when it was in what you just wrote to them; or not, when it is no longer true or worth it.",
		parameters: Type.Object({ id: Type.Number({ description: "Its number" }), said: Type.Boolean({ description: "Whether they have it from you now" }) }),
		execute: async (args, api) => {
			const { bot } = caller(api.conversationId as number);
			const m = late.bots().store.settleMention(bot.id, args.id, args.said);
			return out(`${args.said ? "Said" : "Dropped"}: ${m.note}`);
		},
	});

	// Handed over and taken off in one: a model that has the notes in view says them and forgets to take them off.
	const bringUp = defineTool({
		name: "bring_up",
		description: "What your looks kept for the next time the owner writes. You get it once, to bring up in the answer you are writing: a sentence or two each, after what they asked. Leave it for another time when this is not the moment.",
		parameters: Type.Object({}),
		execute: async (_args, api) => {
			const { bot } = caller(api.conversationId as number);
			const { store } = late.bots();
			const waiting = store.mentions(bot.id);
			for (const m of waiting) store.settleMention(bot.id, m.id, true);
			return out(waiting.length ? `Write one answer now: first what they asked, in full, then these, unless one is no longer true:\n${waiting.map((m) => `- Kept ${when(m.at, tz)}: ${m.note}`).join("\n")}` : "Nothing is waiting.");
		},
	});

	const card = (c: BotCard, text: string) => ({ output: [{ type: "text" as const, text }], details: { card: c } as never });

	const show = defineTool({
		name: "show_opportunity",
		description: "Show one from your list in the chat as a card, with its evidence and buttons (useful, not useful, resolve). Your words around it should not repeat it.",
		parameters: Type.Object({ id: Type.String() }),
		replay: "safe",
		execute: async (args, api) => {
			const { bot } = caller(api.conversationId as number);
			const o = late.bots().store.opportunity(bot.id, args.id);
			if (!o) throw new Error(`no opportunity ${args.id} on your list`);
			return card({ kind: "opportunity", caption: o.title, data: { botId: bot.id, opportunityId: o.id, title: o.title, description: o.description, nextAction: o.next_action, priority: o.priority } }, `Shown: ${o.title}`);
		},
	});

	const handoff = defineTool({
		name: "suggest_handoff",
		description: "Offer to hand something to one of the profiles, which can act: the owner gets a card that opens a new chat with that profile and your message ready to send. Write the message as the owner would, with everything the profile needs; it knows nothing of this chat. Only facts you know: where something is missing, say so rather than assume it.",
		parameters: Type.Object({ profile: Type.String({ description: "The profile's id" }), message: Type.String() }),
		replay: "safe",
		execute: async (args, api) => {
			const { bot } = caller(api.conversationId as number);
			const allowed = late.bots().handoffProfiles(bot);
			const target = allowed.find((p) => p.name === args.profile || p.displayName.toLowerCase() === args.profile.toLowerCase());
			if (!target) throw new Error(`you can hand things to: ${allowed.map((p) => p.name).join(", ")}`);
			const message = clean(args.message, TOOL_LIMITS.handoff);
			if (!message) throw new Error("write the message for the profile");
			return card({ kind: "handoff", caption: `Ask ${target.displayName}`, data: { botId: bot.id, profileId: target.name, profileName: target.displayName, message } }, `Offered to ask ${target.displayName}. Nothing is sent unless the owner sends it.`);
		},
	});

	const tools = [listChats, findMessages, readChat, findMemories, add, update, close, list, changeNotes, saveNotes, lookAgain, cancelLook, tell, mention, settled, bringUp, show, handoff] as ToolRegistration[];
	return {
		bots: tools,
		extensions: [
			defineExtension({
				name: "bots",
				tools,
				sections: [
					section(
						"bot-state",
						async (input) => {
							const row = late.sessions().byConversation(input.conversationId as number);
							return row?.bot_id ? late.bots().statePrompt(row) : undefined;
						},
						{ tag: false },
					),
				],
			}),
		],
	};
}
