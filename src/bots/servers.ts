// The MCP servers the owner turned on for a bot (docs/BOT-MCP.md). The tools are the gateway's own (src/tools/mcp.ts); this
// file knows which servers a bot has and whether each can be used now: only one turned on for it, and only while it is
// where it was when the owner agreed. What a bot may do with their tools is decided in src/bots/access.ts.
// Nothing here knows any particular server: what one is for is its description and its tools' own.
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { McpServerConfig } from "../config.ts";
import type { RemoteMcp } from "../federation/mcp-roster.ts";
import { isOutside } from "../mcp/own-network.ts";
import type { McpServers } from "../mcp/servers.ts";
import type { ToolGroups } from "../tools/index.ts";
import { eventLines, type McpTools } from "../tools/mcp.ts";
import { BotError } from "./settings.ts";
import { type BotRow, parseServers, type ServerGrant } from "./store.ts";

export const SERVER_LIMITS = { perBot: 20 };

export type BotServersDeps = {
	configs: () => McpServerConfig[];
	/** Servers other machines of the network share with this one. */
	shared: () => RemoteMcp[];
	servers: McpServers;
	mcpTools: () => McpTools;
	toolGroups: ToolGroups;
};

/** A server a bot can be given, as the owner chooses it. */
export type ServerChoice = {
	name: string;
	description: string;
	/** The machine that shares it, or null for this gateway's own. */
	home: string | null;
	state: string;
	/** What is looked up there leaves the owner's machines. */
	outside: boolean;
	toolCount: number;
	/** Its tools marked read-only, and all others: they count as making changes. */
	readable: { name: string; description: string }[];
	writable: { name: string; description: string }[];
};
export type ServerInput = { name: string; write?: boolean; allowOutside?: boolean };
/** A server a bot has, and why it cannot be used now (null when it can). */
export type ServerView = { name: string; write: boolean; description: string; home: string | null; state: string; problem: string | null };

type Found = { name: string; description: string; home: string | null; state: string; enabled: boolean; at: string; url?: string };

export class BotServers {
	private readonly d: BotServersDeps;

	constructor(deps: BotServersDeps) {
		this.d = deps;
	}

	private all(): Found[] {
		const states = new Map(this.d.servers.status().map((s) => [s.name, s.state as string]));
		return [
			...this.d.configs().map((c) => ({ name: c.name, description: c.description ?? "", home: null, state: c.enabled ? (states.get(c.name) ?? "connecting") : "disabled", enabled: c.enabled, at: new URL(c.url).host, url: c.url })),
			...this.d.shared().map((e) => ({ name: e.localName, description: e.view.description, home: e.home, state: e.reachable ? e.view.state : "offline", enabled: true, at: `member:${e.nodeId}` })),
		];
	}

	/** A server's tools, each with whether it only reads as things are marked now. */
	private toolsOf(server: string): { tool: string; reads: boolean; reg: ToolRegistration }[] {
		return (this.d.toolGroups.get(`mcp:${server}`) ?? []).flatMap((reg) => {
			const info = this.d.mcpTools().lookup(reg.name);
			return info?.server === server ? [{ tool: info.tool, reads: info.readOnly, reg }] : [];
		});
	}

	private problem(bot: Pick<BotRow, "can_write">, g: ServerGrant, s: Found | undefined): string | null {
		if (!s) return "This server is no longer on the gateway.";
		if (!s.enabled) return "It is turned off in MCP settings.";
		if (s.at !== g.at) return "Its address changed since you turned it on. Turn it off and on again to agree to the new one.";
		const tools = this.toolsOf(g.name);
		if (tools.length > 0 && !tools.some((t) => t.reads) && !(g.write && bot.can_write === 1)) return "None of its tools is marked read-only, so the bot can use it only when it may make changes there. Or mark them in MCP settings.";
		return null;
	}

	/** A bot's servers that can be used now, with their tools. */
	usable(bot: BotRow): { server: { name: string; description: string; home: string | null }; write: boolean; tools: { reads: boolean; reg: ToolRegistration }[] }[] {
		const all = this.all();
		return parseServers(bot).flatMap((g) => {
			const server = all.find((s) => s.name === g.name);
			if (!server || this.problem(bot, g, server)) return [];
			const tools = this.toolsOf(g.name);
			return tools.length ? [{ server, write: g.write === true, tools }] : [];
		});
	}

	has(bot: BotRow): boolean {
		return this.usable(bot).length > 0;
	}

	view(bot: BotRow): ServerView[] {
		const all = this.all();
		return parseServers(bot).map((g) => {
			const s = all.find((x) => x.name === g.name);
			return { name: g.name, write: g.write === true, description: s?.description ?? "", home: s?.home ?? null, state: s?.state ?? "removed", problem: this.problem(bot, g, s) };
		});
	}

	/** The servers it can use that no finished look was told of yet: turned on since. */
	fresh(bot: BotRow): string[] {
		const added = parseServers(bot).filter((g) => g.since !== undefined);
		return added.length ? this.usable(bot).flatMap((u) => (added.some((g) => g.name === u.server.name) ? [u.server.name] : [])) : [];
	}

	/** For the bot's prompt: what is on now, in the owner's words. `writes`: where it may make changes from where it is asked. */
	prompt(bot: BotRow, writes: (server: string) => boolean, events: boolean): string | undefined {
		const lines = this.usable(bot).flatMap(({ server: s }) => [
			`- ${s.name}${s.home ? ` (on ${s.home})` : ""}${writes(s.name) ? " (you may make changes there)" : ""}${s.description ? `: ${JSON.stringify(s.description)}` : ""}`,
			...(events ? eventLines(this.d.mcpTools().events(s.name)) : []),
		]);
		return lines.length ? lines.join("\n") : undefined;
	}

	/** The servers it does not have, a line each, with why: not turned on for it, or not to be used now. */
	missing(bot: BotRow): string[] {
		const has = this.view(bot);
		const off = this.all().filter((s) => s.enabled && !has.some((h) => h.name === s.name));
		return [
			...has.flatMap((s) => (s.problem ? [`${s.name} (server), turned on for you but not usable: ${s.problem}`] : s.state === "offline" ? [`${s.name} (server), turned on for you but offline now`] : [])),
			...off.map((s) => `${s.name} (server)${s.description ? `: ${JSON.stringify(s.description)}` : ""}`),
		];
	}

	async choices(): Promise<ServerChoice[]> {
		return Promise.all(
			this.all().map(async (s) => ({
				name: s.name,
				description: s.description,
				home: s.home,
				state: s.state,
				outside: s.url ? await isOutside(s.url) : false,
				toolCount: this.d.toolGroups.get(`mcp:${s.name}`)?.length ?? 0,
				...(() => {
					const of = (reads: boolean) => this.toolsOf(s.name).filter((t) => t.reads === reads).map((t) => ({ name: t.tool, description: t.reg.description ?? "" }));
					return { readable: of(true), writable: of(false) };
				})(),
			})),
		);
	}

	/** The owner's choice, checked. A server that stays on keeps the place the owner agreed to. */
	async check(wanted: readonly ServerInput[], had: readonly ServerGrant[] = []): Promise<ServerGrant[]> {
		if (!Array.isArray(wanted) || wanted.length > SERVER_LIMITS.perBot) throw new BotError("invalid", `mcpServers must be a list of at most ${SERVER_LIMITS.perBot} servers.`);
		const all = this.all();
		const out: ServerGrant[] = [];
		for (const w of wanted) {
			if (!w || typeof w.name !== "string") throw new BotError("invalid", 'An MCP server is {"name": "...", "write": true or false}.');
			if (out.some((g) => g.name === w.name)) continue;
			const before = had.find((g) => g.name === w.name);
			const s = all.find((x) => x.name === w.name);
			if (!before) {
				if (!s) throw new BotError("invalid", `There is no MCP server named "${w.name}".`);
				if (this.toolsOf(s.name).length === 0) throw new BotError("invalid", `${s.name} has no tools a bot could use.`);
				if (s.url && w.allowOutside !== true && (await isOutside(s.url))) throw new BotError("invalid", `${s.name} is outside your own network: what the bot sends there leaves your machines, and it reads your chats. Send allowOutside: true once the owner agrees.`);
			}
			out.push({ name: w.name, write: w.write === undefined ? before?.write === true : w.write === true, at: before?.at ?? s!.at, since: before ? before.since : Date.now() / 1000 });
		}
		return out;
	}
}
