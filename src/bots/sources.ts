// What a persistent bot can look into (ARCHITECTURE.md "Persistent bots"). A source tells a background look what is new
// since the bot's cursors, as a short list and never the content; the bot reads what it wants with the source's tools
// (src/bots/tools.ts). It also resolves the refs evidence cites, so a bot can only quote what it may read. Access is
// checked at every use. Cursors move only when the look that was shown the news finishes.
// Today the one source is chats: the owner's chats with chosen profiles of this gateway, by the Recent chats rules.
import type { ChatAccess, ChatIndex } from "../core/chat-index.ts";
import type { Profiles } from "../core/profiles.ts";
import type { Sessions } from "../core/sessions.ts";
import type { BotRow, CursorUpdate, Evidence, SourceConfig } from "./store.ts";

/** One line of what is new. */
export type NewsItem = { ref: string; title: string; from: string; at: number; detail: string };
export type News = {
	items: NewsItem[];
	/** Where the bot stands once it has looked at `items`. */
	advance: CursorUpdate[];
	/** More is new than one look lists. */
	more: boolean;
};

export interface BotSource {
	kind: SourceConfig["kind"];
	news(bot: BotRow, cfg: SourceConfig, cursors: ReadonlyMap<string, string>): Promise<News>;
	/** What a ref names, when the bot may read it: its whole text, and the evidence it makes. */
	resolve(cfg: SourceConfig, ref: string): { text: string; evidence: Omit<Evidence, "quote"> } | undefined;
}

export const NEWS_LIMITS = { chats: 40, words: 160, backfillS: 7 * 86400 };

type ChatCursor = { row: number; at: number };

function parseCursor(v: string | undefined): ChatCursor | undefined {
	try {
		const c = v ? (JSON.parse(v) as ChatCursor) : undefined;
		return c && typeof c.row === "number" && typeof c.at === "number" ? c : undefined;
	} catch {
		return undefined;
	}
}

export const chatRef = (sessionId: string, row: number): string => `chat:${sessionId}#${row}`;

/** A chat ref's chat and message: `chat:<id>#<n>`. */
export function parseChatRef(ref: string): { sessionId: string; row: number } | undefined {
	const m = /^chat:([^#\s]+)#(\d+)$/.exec(ref.trim());
	return m ? { sessionId: m[1]!, row: Number(m[2]) } : undefined;
}

/**
 * The owner's chats with the listed profiles (local ones only): no scheduled tasks, delegated work, group chats, archived
 * or quick chats, chats with a member's profile, work a member started, or chats with memory off, and a project's shared
 * chats only when the owner lets bots read that project. A chat with a run going is news once that finishes. A new bot is
 * told about the week before it was made; its tools reach further.
 */
export class ChatSource implements BotSource {
	readonly kind = "chats" as const;
	private readonly index: () => ChatIndex;
	private readonly sessions: () => Sessions;
	private readonly profiles: Profiles;

	constructor(index: () => ChatIndex, sessions: () => Sessions, profiles: Profiles) {
		this.index = index;
		this.sessions = sessions;
		this.profiles = profiles;
	}

	access(cfg: SourceConfig): ChatAccess {
		const profiles = cfg.profiles.filter((name) => {
			const p = this.profiles.get(name);
			return p !== undefined && !p.remote && !p.isPeer;
		});
		return { profiles, bots: true };
	}

	async news(bot: BotRow, cfg: SourceConfig, cursors: ReadonlyMap<string, string>): Promise<News> {
		const index = this.index();
		const access = this.access(cfg);
		await index.refresh(access.profiles);
		const out: News = { items: [], advance: [], more: false };
		for (const row of index.chats(access, { limit: 1000, activeAfter: bot.created_at - NEWS_LIMITS.backfillS })) {
			const cursor = parseCursor(cursors.get(row.id));
			if ((cursor && row.last_active <= cursor.at) || this.sessions().isRunning(row.id)) continue;
			if (out.items.length >= NEWS_LIMITS.chats) {
				out.more = true;
				break;
			}
			const fresh = index.messages(row.id, { after: cursor?.row ?? 0, limit: 2000 });
			const last = fresh.at(-1);
			out.advance.push({ source: this.kind, key: row.id, cursor: JSON.stringify({ row: last?.row ?? cursor?.row ?? 0, at: row.last_active } satisfies ChatCursor) });
			if (!last) continue;
			const words = fresh.findLast((m) => m.role === "owner")?.text.replace(/\s+/g, " ");
			out.items.push({
				ref: chatRef(row.id, fresh[0]!.row),
				title: row.title || "Untitled chat",
				from: this.profiles.get(row.profile)?.displayName ?? row.profile,
				at: last.at,
				detail: `${fresh.length} new message${fresh.length === 1 ? "" : "s"}${words ? `; the owner's latest: ${JSON.stringify(words.length > NEWS_LIMITS.words ? `${words.slice(0, NEWS_LIMITS.words)}…` : words)}` : ""}`,
			});
		}
		return out;
	}

	resolve(cfg: SourceConfig, ref: string): { text: string; evidence: Omit<Evidence, "quote"> } | undefined {
		const at = parseChatRef(ref);
		const m = at && this.index().message(this.access(cfg), at.sessionId, at.row);
		return m ? { text: m.text, evidence: { ref: chatRef(m.session_id, m.row), sessionId: m.session_id, title: m.title || "Untitled chat", at: m.at } } : undefined;
	}
}
