// Memory tools and the prompt part that keeps pinned memories in front of the profile (so they survive
// compaction). Everything else is reached through `recall`. Also the profile's recent chats: a new chat is
// told about the latest few (fixed when it starts, so its prompt stays cacheable), and chat_search and
// chat_read reach the rest. A quick chat may leave some of it out (`memoryToolsLeftOut`): one that is not kept
// writes no memory, and one without context gets none of the owner's memory or past chats.
import { Type } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { NOT_THE_OWNER } from "../agent/extensions.ts";
import type { Feature, LateServices } from "../app.ts";
import type { ChatAccess } from "../core/chat-index.ts";
import type { ProjectContext } from "../core/project-context.ts";
import type { Profile } from "../core/profiles.ts";
import { autoTitle, type ChatScope, type SessionRow } from "../core/sessions.ts";
import type { TranscriptRow } from "../core/transcript.ts";
import { formatItem, type MemoryItem, type MemoryScope, type MemoryStore, PROFILE_SPACE } from "../memory/memory.ts";

/** Characters of pinned memories in a prompt. What does not fit is named, so that it can be looked up. */
export const PINNED_BUDGET = 6000;
/** Characters kept of a recent chat's last question and last answer in the prompt. */
const RECAP_SNIPPET = 200;
/** Characters of transcript chat_read returns per page. */
const READ_PAGE = 16_000;
/** Characters kept of one message in chat_read. */
const READ_MESSAGE = 2_000;

function clip(s: string, n: number): string {
	const one = s.replace(/\s+/g, " ").trim();
	return one.length <= n ? one : `${one.slice(0, n)}…`;
}

const ownerWords = (rows: TranscriptRow[]) => rows.filter((r) => r.role === "user" && r.text.trim() && !NOT_THE_OWNER.test(r.text));

function text(t: string) {
	return { output: [{ type: "text" as const, text: t }] };
}

/** The pinned memories as a prompt has them; the ones there is no room for are named. */
export function pinnedPart(pinned: readonly MemoryItem[], who: MemoryScope): string {
	const lines: string[] = [];
	const left: string[] = [];
	let used = 0;
	for (const m of pinned) {
		const line = `- ${formatItem(m, who)}`;
		if (used + line.length > PINNED_BUDGET) {
			left.push(`#${m.id} ${JSON.stringify(clip(m.title || m.body, 60))}`);
			continue;
		}
		lines.push(line);
		used += line.length;
	}
	return [
		...(lines.length ? ["Pinned:", ...lines] : []),
		...(left.length ? [`Pinned too, but there is no room for them here; recall has them in full: ${left.join(", ")}.`] : []),
	].join("\n");
}

/** What a bot is told about its memory, apart from its notes (src/bots/prompts.ts). */
function botMemory(profile: string, spaces: string, saves: boolean): string {
	const reads = `Memory: recall and memory_list look through lasting memories: your own, and those of ${profile}, the profile you were made from.${spaces}`;
	if (!saves) return `${reads} You cannot save or change any from here.`;
	return `${reads} remember saves to your own, which only you and the owner see: what belongs to your work and is too long or too lasting for your notes, such as how something is done or what was released when. With space ${JSON.stringify(PROFILE_SPACE)} it goes to ${profile}'s memory instead, which every chat with ${profile} has: only for a fact about the owner or their setup that those chats need too. When in doubt, keep it to yourself. You can change and delete only what you saved.`;
}

const WRITES = ["remember", "memory_update", "forget"];
const ALL = [...WRITES, "recall", "memory_list", "chat_search", "chat_read"];

/**
 * The memory tools a chat's profile is not given (src/app.ts agentFor): writing in a chat that is not kept, all of them
 * without context. Durable refuses a tool the chat was not given.
 */
export function memoryToolsLeftOut(scope: ChatScope): readonly string[] {
	return !scope.context ? ALL : scope.ephemeral ? WRITES : [];
}

export function memoryFeature(late: LateServices, store: MemoryStore, projects: ProjectContext): Feature {
	const profileOf = (conversationId: number): Profile => {
		const profile = late.sessions().profileOf(conversationId);
		if (!profile) throw new Error("this conversation has no profile");
		return profile;
	};
	const projectChat = (conversationId: number) => {
		const row = late.sessions().byConversation(conversationId);
		if (!row || row.deleted) throw new Error("This chat no longer exists.");
		return row.project_id || row.project_relay ? row : undefined;
	};
	/** Whose memory a chat reaches: its profile's, or its bot's. */
	const scopeOf = (conversationId: number): MemoryScope => {
		const { name, sharedMemory } = profileOf(conversationId);
		return { name, sharedMemory, bot: late.sessions().byConversation(conversationId)?.bot_id ?? undefined };
	};
	const sessionOf = (conversationId: number) => late.sessions().byConversation(conversationId)?.id ?? "unknown";
	/** The chats chat_search and chat_read reach: a profile's own with the owner; for a bot, its own and those the owner lets it read. */
	const reach = (conversationId: number, profile: Profile): ChatAccess & { bot: boolean } => {
		const bot = late.sessions().byConversation(conversationId)?.bot_id;
		return bot ? { ...late.bots().chatAccess(late.bots().require(bot)), bot: true } : { profiles: [profile.name], bot: false };
	};

	const remember = defineTool({
		name: "remember",
		description:
			"Save a durable memory: a fact about the owner, their preferences, systems or decisions, or a Markdown note. " +
			"Use pinned for a few things that should always be in mind. Use space to write to a shared space you have access to.",
		parameters: Type.Object({
			text: Type.String({ description: "What to remember, self-contained" }),
			title: Type.Optional(Type.String()),
			kind: Type.Optional(Type.Union([Type.Literal("fact"), Type.Literal("note")])),
			tags: Type.Optional(Type.Array(Type.String())),
			pinned: Type.Optional(Type.Boolean()),
			space: Type.Optional(Type.String({ description: "Shared space name, if writing to shared knowledge" })),
		}),
		execute: async (args, api) => {
			const who = scopeOf(api.conversationId as number);
			const chat = projectChat(api.conversationId as number);
			if (chat) return text((await projects.ask(chat, { action: "remember", body: args.text, title: args.title, pinned: args.pinned })).text);
			const item = store.add(who, { body: args.text, title: args.title, kind: args.kind, tags: args.tags, pinned: args.pinned, space: args.space, source: `session:${sessionOf(api.conversationId as number)}` });
			// Its own needs no saying: the profile's in its chats, the bot's in a bot's.
			const elsewhere = args.space ? ` in ${item.owner}` : "";
			return text(`Saved memory #${item.id}${elsewhere}.${args.pinned && !item.pinned ? " Not pinned: you can pin only in your own memory." : ""}`);
		},
	});

	const recall = defineTool({
		name: "recall",
		description: "Search your memories (and shared spaces you can read) by keywords. Returns the best matches with their ids.",
		parameters: Type.Object({
			query: Type.String(),
			limit: Type.Optional(Type.Number()),
			space: Type.Optional(Type.String()),
		}),
		replay: "safe",
		execute: async (args, api) => {
			const who = scopeOf(api.conversationId as number);
			const chat = projectChat(api.conversationId as number);
			const project = chat && await projects.ask(chat, { action: "search", query: args.query });
			if (project && project.mode !== "standard") return text(project.text);
			const hits = store.search(who, args.query, { limit: args.limit, space: args.space });
			return text([project?.text, ...hits.map((m) => formatItem(m, who))].filter(Boolean).join("\n") || "No matching memories.");
		},
	});

	const forget = defineTool({
		name: "forget",
		description: "Delete a memory by id (from recall or memory_list).",
		parameters: Type.Object({ id: Type.Number() }),
		execute: async (args, api) => {
			const who = scopeOf(api.conversationId as number);
			if (projectChat(api.conversationId as number)) return text("Edit project notes in the project brief. General memories cannot be changed here.");
			return text(store.forget(who, args.id) ? `Forgot #${args.id}.` : `No memory #${args.id}.`);
		},
	});

	const update = defineTool({
		name: "memory_update",
		description: "Change a memory's text, title or pinned flag.",
		parameters: Type.Object({ id: Type.Number(), text: Type.Optional(Type.String()), title: Type.Optional(Type.String()), pinned: Type.Optional(Type.Boolean()) }),
		execute: async (args, api) => {
			const who = scopeOf(api.conversationId as number);
			if (projectChat(api.conversationId as number)) return text("Edit project notes in the project brief. General memories cannot be changed here.");
			const m = store.update(who, args.id, { body: args.text, title: args.title, pinned: args.pinned });
			return text(`Updated ${formatItem(m, who)}`);
		},
	});

	const list = defineTool({
		name: "memory_list",
		description: "List recent memories (pinned first).",
		parameters: Type.Object({ limit: Type.Optional(Type.Number()), space: Type.Optional(Type.String()) }),
		replay: "safe",
		execute: async (args, api) => {
			const who = scopeOf(api.conversationId as number);
			const chat = projectChat(api.conversationId as number);
			const project = chat && await projects.ask(chat, { action: "search" });
			if (project && project.mode !== "standard") return text(project.text);
			const items = store.list(who, { limit: args.limit ?? 20, space: args.space });
			return text([project?.text, ...items.map((m) => formatItem(m, who))].filter(Boolean).join("\n") || "No memories yet.");
		},
	});

	const day = (t: number) => new Intl.DateTimeFormat("en-CA", { timeZone: late.config.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t * 1000));
	const heading = (c: SessionRow) => `${day(c.last_active)} ${JSON.stringify(c.title || "(untitled)")} (id ${c.id})`;

	/** The profile's latest chats as one prompt section, or "" when it has none. */
	const recap = async (profile: Profile, except: string): Promise<string> => {
		const sessions = late.sessions();
		const chats = sessions.ownerChats(profile.name, { limit: profile.recentChats, except });
		if (chats.length === 0) return "";
		const lines: string[] = [];
		for (const c of chats) {
			const asked = ownerWords(await sessions.rows(c.id)).at(-1)?.text ?? "";
			// A chat of one question already has it as its title.
			const question = asked && autoTitle(asked) !== c.title ? `last asked ${JSON.stringify(clip(asked, RECAP_SNIPPET))}; ` : "";
			lines.push(`- ${heading(c)}: ${question}last answer ${JSON.stringify(clip(c.preview, RECAP_SNIPPET))}`);
		}
		// A chat might have moved to a project while its transcript was being read.
		const allowed = lines.filter((_, i) => sessions.ownerChat(profile.name, chats[i]!.id));
		if (!allowed.length) return "";
		return (
			"Recent chats: your latest conversations with the owner, newest first, as they stood when this chat began. " +
			"A new chat often picks up one of them; when this one seems to, read it with chat_read before answering, and use chat_search for older ones.\n" +
			allowed.join("\n")
		);
	};

	const search = defineTool({
		name: "chat_search",
		description: "Search every message of your earlier chats with the owner by words. Matches words, not meaning: try other words for the same thing. Returns chat ids for chat_read.",
		parameters: Type.Object({ query: Type.String(), limit: Type.Optional(Type.Number()) }),
		replay: "safe",
		execute: async (args, api) => {
			const profile = profileOf(api.conversationId as number);
			const index = late.chatIndex();
			const project = projectChat(api.conversationId as number);
			if (project) return text((await projects.ask(project, { action: "search", query: args.query })).text);
			const access = () => reach(api.conversationId as number, profile);
			const here = sessionOf(api.conversationId as number);
			const words = args.query.toLowerCase().split(/\s+/).filter(Boolean);
			if (words.length === 0) return text("Give some words to search for.");
			const limit = Math.min(Math.max(1, args.limit ?? 8), 20);
			const hits = new Map<string, string>();
			for (const m of await index.search(access(), args.query, { limit, perChat: 1, except: here })) {
				const c = index.chat(access(), m.session_id);
				if (c) hits.set(c.id, `- ${heading(c)}: ${JSON.stringify(clip(m.snippet, 400))}`);
			}
			// A chat whose title or last answer has the words, though no one message does.
			for (const c of index.chats(access(), { limit, except: here, search: words.join(" ") })) {
				if (hits.size >= limit) break;
				if (!hits.has(c.id)) hits.set(c.id, `- ${heading(c)}: ${JSON.stringify(clip(c.preview, 240))}`);
			}
			const allowed = [...hits].filter(([id]) => index.chat(access(), id)).map(([, hit]) => hit);
			return text(allowed.join("\n") || "No earlier chats match.");
		},
	});

	const read = defineTool({
		name: "chat_read",
		description: "Read one of your earlier chats with the owner by id (from Recent chats or chat_search). Page 1 is the latest part; ask for page 2 and on for earlier parts.",
		parameters: Type.Object({ id: Type.String(), page: Type.Optional(Type.Number()) }),
		replay: "safe",
		execute: async (args, api) => {
			const profile = profileOf(api.conversationId as number);
			const sessions = late.sessions();
			const project = projectChat(api.conversationId as number);
			if (project) return text((await projects.ask(project, { action: "read", ref: args.id, page: Math.max(1, Math.floor(args.page ?? 1)) })).text);
			const access = () => reach(api.conversationId as number, profile);
			const chat = late.chatIndex().chat(access(), args.id);
			if (!chat) return text(`No chat ${args.id} of yours to read.`);
			const rows = (await sessions.rows(chat.id)).filter((r) => (r.role === "user" || r.role === "assistant") && r.text.trim());
			if (!late.chatIndex().chat(access(), chat.id)) return text("That chat is no longer available.");
			// A bot reads what a profile said, unless the chat is its own.
			const self = access().bot && chat.kind !== "bot" ? (late.profiles().get(chat.profile)?.displayName ?? chat.profile) : "You";
			const parts = rows.map((r) => `${r.role === "user" ? "Owner" : self}: ${r.text.length > READ_MESSAGE ? `${r.text.slice(0, READ_MESSAGE)}…` : r.text}`);
			// Pages from the end, whole messages each.
			const pages: string[][] = [];
			let page: string[] = [];
			let size = 0;
			for (const p of [...parts].reverse()) {
				if (size + p.length > READ_PAGE && page.length > 0) {
					pages.push(page);
					page = [];
					size = 0;
				}
				page.unshift(p);
				size += p.length;
			}
			if (page.length > 0) pages.push(page);
			const n = Math.max(1, Math.floor(args.page ?? 1));
			const head = `Chat ${heading(chat)}, page ${Math.min(n, pages.length || 1)} of ${pages.length || 1}${n < pages.length ? " (earlier parts on the next pages)" : ""}:`;
			if (pages.length === 0) return text(`${head}\n(no messages)`);
			if (n > pages.length) return text(`Chat ${chat.id} has ${pages.length} page(s).`);
			return text(`${head}\n\n${pages[n - 1]!.join("\n\n")}`);
		},
	});

	const tools = [remember, recall, forget, update, list, search, read] as ToolRegistration[];
	return {
		groups: new Map([["memory", tools]]),
		promptParts: [
			async (profile, id) => {
				const row = id ? late.sessions().get(id) : undefined;
				if (row && !row.context) return profile.toolGroups.includes("memory") ? "Memory is off in this chat: you have none of your memories or earlier chats here, and nothing from it is saved." : undefined;
				const project = row && (row.project_id || row.project_relay) ? await projects.ask(row, { action: "prompt" }) : undefined;
				if (project?.mode === "project" || !profile.toolGroups.includes("memory")) return project?.text || undefined;
				const who: MemoryScope = { name: profile.name, sharedMemory: profile.sharedMemory, bot: row?.bot_id ?? undefined };
				const pinned = pinnedPart(store.list(who, { pinnedOnly: true, limit: 40 }), who);
				const spaces = profile.sharedMemory.length ? ` Shared spaces you can use: ${profile.sharedMemory.join(", ")}.` : "";
				const head = row?.bot_id
					? botMemory(late.profiles().get(profile.name)?.displayName ?? profile.name, spaces, late.bots().saves(row))
					: project?.mode
					? `${project.text}\nGeneral memory is available through recall. Keep new memories in this project.`
					: row?.ephemeral
						? `Memory: this chat is not kept, so nothing from it is saved. Use recall to look things up before saying you don't know.${spaces}`
						: `Memory: you keep durable memories across conversations. Use recall to look things up before saying you don't know, and remember to save durable facts the owner tells you.${spaces}`;
				return pinned ? `${head}\n${pinned}` : head;
			},
			async (profile, sessionId) => {
				if (!profile.toolGroups.includes("memory") || profile.recentChats === 0) return undefined;
				// "" is the prompt a new chat would get (the panel's prompt view): worked out, not kept.
				if (sessionId === "") return (await recap(profile, "")) || undefined;
				const sessions = late.sessions();
				const row = sessions.get(sessionId);
				if (!row || row.kind !== "chat" || row.project_id || row.project_relay || !row.context) return undefined;
				if (row.source.startsWith("member:") && !row.source.endsWith(":owner")) return undefined;
				if (row.recap !== null) return row.recap || undefined;
				const section = await recap(profile, row.id);
				sessions.setRecap(row.id, section);
				return section || undefined;
			},
		],
	};
}
