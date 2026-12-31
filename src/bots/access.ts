// What a bot may use, and where it may change something. The one place this is decided: a bot has the same tools as a
// profile, those of the gateway's tool groups and MCP servers the owner turned on for it, and every call that changes
// something needs three yeses: the bot may make changes, that server or tool group may be changed with, and, in a look of
// its own, changes in the background are on. Its chat, also when a wake-up it set there goes off, is not the background.
// What is let through here then meets the approval rules every profile has (src/agent/extensions.ts).
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { canRead, changes, type ClassifyOptions } from "../core/classify.ts";
import { redact } from "../log.ts";
import { GROUP_LABELS, type ToolGroups } from "../tools/index.ts";
import type { McpTools } from "../tools/mcp.ts";
import type { BotServers } from "./servers.ts";
import { BotError } from "./settings.ts";
import { type BotRow, type BuiltinGrant, parseBuiltin } from "./store.ts";

/** Where a bot works: in its chat with the owner, or in a look nobody asked for. */
export type Where = "chat" | "look";

/** Tool groups that can send what the bot knows to an address outside the owner's machines: turning one on asks first. */
const REACH_OUT = new Set(["web", "browser", "shell", "spaces"]);

const SPACES = "spaces";

/** What a tool group is for a bot, where that differs from a profile's; `changes`: what "can make changes" adds to it. */
const FOR_BOTS: Record<string, { description: string; changes: string }> = {
	memory: {
		description: "Go through its own memories, its profile's and shared spaces', and the chats it may read. With this off it can still search all of those.",
		changes: "Save memories: to its own, or to its profile's or a shared space when that fits better. It can change and delete only what it saved.",
	},
	// Its chat always has wake_me and wake_cancel (Bots' chatTools): named here, a bot without this group believes it lacks them.
	schedule: {
		description: "See the scheduled tasks and how their runs went: schedule_list, schedule_history. With this off it can still be woken later in its own chat.",
		changes: "Make, change, run and delete scheduled tasks.",
	},
};

export type BuiltinChoice = { name: string; label: string; description: string; changes: string | null; outside: boolean; readable: string[]; writable: string[] };
export type BuiltinInput = { name: string; write?: boolean; allowOutside?: boolean };

export type BotAccessDeps = { toolGroups: ToolGroups; mcpTools: () => McpTools; servers: BotServers };

type Group = { name: string; server: string | null; write: boolean; tools: { reads: boolean; reg: ToolRegistration }[] };

export class BotAccess {
	private readonly d: BotAccessDeps;

	constructor(deps: BotAccessDeps) {
		this.d = deps;
	}

	private get opts(): ClassifyOptions {
		return { mcpReadOnly: (name) => this.d.mcpTools().lookup(name)?.readOnly === true };
	}

	private builtin(name: string): Group["tools"] {
		return (this.d.toolGroups.get(name) ?? []).map((reg) => ({ reads: canRead(reg.name, this.opts), reg }));
	}

	/** What the owner turned on for a bot that can be used now. */
	private groups(bot: BotRow): Group[] {
		return [
			...parseBuiltin(bot).map((g) => ({ name: g.name, server: null, write: g.write === true, tools: this.builtin(g.name) })),
			...this.d.servers.usable(bot).map((u) => ({ name: `mcp:${u.server.name}`, server: u.server.name, write: u.write, tools: u.tools })),
		];
	}

	/** The names of its tool groups, as a profile has them; `builtin`: only the gateway's own. */
	groupNames(bot: BotRow, builtin = false): string[] {
		return this.groups(bot).filter((g) => !builtin || g.server === null).map((g) => g.name);
	}

	/** The gateway's own tool groups the owner has not turned on for it, so it can say what it is missing. */
	missing(bot: BotRow): { label: string; description: string }[] {
		const had = new Set(parseBuiltin(bot).map((g) => g.name));
		return this.choices().filter((c) => !had.has(c.name)).map(({ label, description }) => ({ label, description }));
	}

	private writes(bot: BotRow, group: Pick<Group, "write">, where: Where): boolean {
		return bot.can_write === 1 && group.write && (where === "chat" || bot.background_write === 1);
	}

	/** The names of the tool groups it may make changes with from here. */
	writable(bot: BotRow, where: Where): string[] {
		return this.groups(bot).filter((g) => this.writes(bot, g, where)).map((g) => g.name);
	}

	/** The tools a bot is offered, and tool_search when some are found with it. */
	tools(bot: BotRow, where: Where): ToolRegistration[] {
		const out = new Map<string, ToolRegistration>();
		for (const g of this.groups(bot)) for (const t of g.tools) if (t.reads || this.writes(bot, g, where)) out.set(t.reg.name, t.reg);
		const tools = [...out.values()];
		return tools.some((t) => t.deferred) ? [...tools, this.d.mcpTools().searchTool] : tools;
	}

	/** Checked at every call, whatever the bot was offered: the MCP server it goes to, or why it may not be made. */
	check(bot: BotRow, where: Where, tool: string, args: Record<string, unknown>): { server: string | null } | { refused: string } {
		if (tool === this.d.mcpTools().searchTool.name && this.tools(bot, where).some((t) => t.name === tool)) return { server: null };
		const all = this.groups(bot).filter((g) => g.tools.some((t) => t.reg.name === tool));
		// The browser tools and request_secret are in Spaces too: there it is the space a call names that says which of the owner's
		// choices it falls under, or changes allowed in spaces would allow them on this machine. With only the other one on,
		// the tool itself says what it needs.
		const fitting = all.filter((g) => (g.name === SPACES) === Boolean(args.space));
		const having = all.some((g) => g.name === SPACES) && fitting.length > 0 ? fitting : all;
		const group = having.find((g) => this.writes(bot, g, where)) ?? having[0];
		if (!group) return { refused: `you cannot use ${tool}: the owner has not turned it on for you, or no longer` };
		if (group.server !== null) {
			const sent = JSON.stringify(args);
			if (redact(sent) !== sent) return { refused: "that would send a password, key or other secret out; leave it out and do it another way" };
		}
		if (!changes(tool, args, this.opts) || this.writes(bot, group, where)) return { server: group.server };
		if (where === "look" && this.writes(bot, group, "chat")) return { refused: "that would change something, and in a look of your own you only read. Suggest it to the owner: once they agree in your chat, you can do it there" };
		return { refused: "that would change something, and the owner lets you only read with this. Tell them what you would do, or offer it to a profile" };
	}

	/** The gateway's own tool groups, as the owner chooses them for a bot. */
	choices(): BuiltinChoice[] {
		return [...this.d.toolGroups.keys()]
			.filter((name) => !name.startsWith("mcp:"))
			.map((name) => {
				const tools = this.builtin(name);
				const names = (keep: (t: (typeof tools)[number]) => boolean) => tools.filter(keep).map((t) => t.reg.name);
				const about = GROUP_LABELS[name];
				// A shell reads and changes: it is in both.
				return { name, label: about?.label ?? name, description: FOR_BOTS[name]?.description ?? about?.description ?? "", changes: FOR_BOTS[name]?.changes ?? null, outside: REACH_OUT.has(name), readable: names((t) => t.reads), writable: names((t) => !t.reads || t.reg.name === "bash") };
			});
	}

	/** The owner's choice, checked. */
	checkBuiltin(wanted: readonly BuiltinInput[], had: readonly BuiltinGrant[] = []): BuiltinGrant[] {
		const choices = this.choices();
		if (!Array.isArray(wanted)) throw new BotError("invalid", "builtinTools must be a list.");
		const out: BuiltinGrant[] = [];
		for (const w of wanted) {
			const choice = choices.find((c) => c.name === w?.name);
			if (!choice) throw new BotError("invalid", `There are no built-in tools named "${String(w?.name)}". They are: ${choices.map((c) => c.name).join(", ")}.`);
			if (out.some((g) => g.name === w.name)) continue;
			const before = had.find((g) => g.name === w.name);
			if (!before && choice.outside && w.allowOutside !== true) throw new BotError("invalid", `With ${choice.label} a bot can reach addresses outside your machines, and it reads your chats. Send allowOutside: true once the owner agrees.`);
			out.push({ name: w.name, write: w.write === undefined ? before?.write === true : w.write === true });
		}
		return out;
	}
}
