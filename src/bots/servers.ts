// The MCP servers the owner lets a bot look things up in (docs/BOT-MCP.md). The tools are the gateway's own
// (src/tools/mcp.ts); this file decides which of them a bot has: only a server turned on for it, only tools that are
// read-only at that moment, only the chosen ones, and only while the server is where it was when the owner agreed.
// Nothing here knows any particular server: what one is for is its description and its tools' own.
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { McpServerConfig } from "../config.ts";
import type { RemoteMcp } from "../federation/mcp-roster.ts";
import { redact } from "../log.ts";
import type { McpServers } from "../mcp/servers.ts";
import type { ToolGroups } from "../tools/index.ts";
import type { McpTools } from "../tools/mcp.ts";
import { BotError } from "./settings.ts";
import { type BotRow, parseServers, type ServerGrant } from "./store.ts";

export const SERVER_LIMITS = { perBot: 20, tools: 200, lookupMs: 2000 };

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
	readable: { name: string; description: string }[];
};
export type ServerInput = { name: string; tools?: string[] | null; allowOutside?: boolean };
/** A server a bot has, and why it cannot be used now (null when it can). */
export type ServerView = { name: string; tools: string[] | null; description: string; home: string | null; state: string; problem: string | null };

type Found = { name: string; description: string; home: string | null; state: string; enabled: boolean; at: string; url?: string };

const OWN = new BlockList();
for (const [net, bits] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["127.0.0.0", 8], ["169.254.0.0", 16], ["100.64.0.0", 10]] as const) OWN.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::1", 128], ["fc00::", 7], ["fe80::", 10]] as const) OWN.addSubnet(net, bits, "ipv6");

const own = (address: string) => OWN.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

/** Whether a server's address is outside the owner's own networks. One that cannot be resolved counts as outside. */
async function isOutside(url: string): Promise<boolean> {
	const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
	if (isIP(host)) return !own(host);
	let timer: NodeJS.Timeout | undefined;
	try {
		const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), SERVER_LIMITS.lookupMs)));
		const found = await Promise.race([lookup(host, { all: true }), late]);
		return found.length === 0 || found.some((a) => !own(a.address));
	} catch {
		return true;
	} finally {
		clearTimeout(timer);
	}
}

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

	/** A server's tools a bot may ever have: those marked read-only now. */
	private readable(server: string): { tool: string; reg: ToolRegistration }[] {
		return (this.d.toolGroups.get(`mcp:${server}`) ?? []).flatMap((reg) => {
			const info = this.d.mcpTools().lookup(reg.name);
			return info?.readOnly && info.server === server ? [{ tool: info.tool, reg }] : [];
		});
	}

	private problem(g: ServerGrant, s: Found | undefined): string | null {
		if (!s) return "This server is no longer on the gateway.";
		if (!s.enabled) return "It is turned off in MCP settings.";
		if (s.at !== g.at) return "Its address changed since you turned it on. Turn it off and on again to agree to the new one.";
		if (this.readable(g.name).length === 0) return "None of its tools is marked read-only. Mark them in MCP settings.";
		return null;
	}

	/** A bot's servers that can be used now, with the tools it has there. */
	private usable(bot: BotRow): { server: Found; tools: ToolRegistration[] }[] {
		const all = this.all();
		return parseServers(bot).flatMap((g) => {
			const server = all.find((s) => s.name === g.name);
			if (!server || this.problem(g, server)) return [];
			const tools = this.readable(g.name).filter((t) => !g.tools || g.tools.includes(t.tool)).map((t) => t.reg);
			return tools.length ? [{ server, tools }] : [];
		});
	}

	has(bot: BotRow): boolean {
		return this.usable(bot).length > 0;
	}

	/** The tools a bot is offered: its servers' read-only ones, and tool_search when some are found with it. */
	tools(bot: BotRow): ToolRegistration[] {
		const tools = this.usable(bot).flatMap((u) => u.tools);
		return tools.some((t) => t.deferred) ? [...tools, this.d.mcpTools().searchTool] : tools;
	}

	/** Checked at every call, whatever the bot was offered: the server it may call this tool on, or why it may not. */
	allow(bot: BotRow, tool: string, args: unknown): { server: string | null } | { refused: string } | undefined {
		const mine = this.tools(bot);
		if (tool === this.d.mcpTools().searchTool.name) return mine.some((t) => t.name === tool) ? { server: null } : undefined;
		if (!tool.startsWith("mcp__")) return undefined;
		if (!mine.some((t) => t.name === tool)) return { refused: "you cannot use that tool: it is not one the owner lets you read with, or no longer" };
		const sent = JSON.stringify(args ?? {});
		if (redact(sent) !== sent) return { refused: "that would send a password, key or other secret out; leave it out and look it up another way" };
		return { server: this.d.mcpTools().lookup(tool)!.server };
	}

	view(bot: BotRow): ServerView[] {
		const all = this.all();
		return parseServers(bot).map((g) => {
			const s = all.find((x) => x.name === g.name);
			return { name: g.name, tools: g.tools, description: s?.description ?? "", home: s?.home ?? null, state: s?.state ?? "removed", problem: this.problem(g, s) };
		});
	}

	/** The servers it can use that no finished look was told of yet: turned on since. */
	fresh(bot: BotRow): string[] {
		const added = parseServers(bot).filter((g) => g.since !== undefined);
		return added.length ? this.usable(bot).flatMap((u) => (added.some((g) => g.name === u.server.name) ? [u.server.name] : [])) : [];
	}

	/** For the bot's prompt: what is on now, in the owner's words. */
	prompt(bot: BotRow): string | undefined {
		const lines = this.usable(bot).map(({ server: s }) => `- ${s.name}${s.home ? ` (on ${s.home})` : ""}${s.description ? `: ${JSON.stringify(s.description)}` : ""}`);
		return lines.length ? lines.join("\n") : undefined;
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
				readable: this.readable(s.name).map((t) => ({ name: t.tool, description: t.reg.description ?? "" })),
			})),
		);
	}

	/** The owner's choice, checked. A server that stays on keeps the place the owner agreed to. */
	async check(wanted: readonly ServerInput[], had: readonly ServerGrant[] = []): Promise<ServerGrant[]> {
		if (!Array.isArray(wanted) || wanted.length > SERVER_LIMITS.perBot) throw new BotError("invalid", `mcpServers must be a list of at most ${SERVER_LIMITS.perBot} servers.`);
		const all = this.all();
		const out: ServerGrant[] = [];
		for (const w of wanted) {
			if (!w || typeof w.name !== "string") throw new BotError("invalid", 'An MCP server is {"name": "...", "tools": [...] or null}.');
			if (out.some((g) => g.name === w.name)) continue;
			const tools: string[] | null = w.tools ?? null;
			if (tools !== null && (!Array.isArray(tools) || tools.length === 0 || tools.length > SERVER_LIMITS.tools || tools.some((t: unknown) => typeof t !== "string"))) throw new BotError("invalid", `Choose at least one tool of ${w.name}, or null for everything it can read.`);
			const before = had.find((g) => g.name === w.name);
			const s = all.find((x) => x.name === w.name);
			if (!before) {
				if (!s) throw new BotError("invalid", `There is no MCP server named "${w.name}".`);
				if (this.readable(s.name).length === 0) throw new BotError("invalid", `None of ${s.name}'s tools is marked read-only, so a bot cannot use it. Mark them in MCP settings.`);
				if (s.url && w.allowOutside !== true && (await isOutside(s.url))) throw new BotError("invalid", `${s.name} is outside your own network: what the bot looks up there leaves your machines, and it reads your chats. Send allowOutside: true once the owner agrees.`);
			}
			if (tools && s) {
				const known = new Set([...this.readable(s.name).map((t) => t.tool), ...(before?.tools ?? [])]);
				const unknown = tools.find((t) => !known.has(t));
				if (unknown) throw new BotError("invalid", `${unknown} is not a read-only tool of ${s.name}.`);
			}
			out.push({ name: w.name, tools: tools ? [...new Set(tools)] : null, at: before?.at ?? s!.at, since: before ? before.since : Date.now() / 1000 });
		}
		return out;
	}
}
