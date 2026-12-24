// The home machine's side of sharing an MCP server (docs/MCP-SHARED.md): which servers each member may use
// (`share` on a server), what a member is told about them, and the nudge that tells a member to fetch again
// when that changes. The published view never carries a URL, header, key, token or sign-in setting.
import type { McpServerConfig } from "../config.ts";
import type { Members } from "../federation/members.ts";
import { HttpError } from "../http.ts";
import { logger } from "../log.ts";
import { exposed, isReadOnly } from "../tools/mcp.ts";
import type { CallResult } from "./connection.ts";
import { exposedEvents } from "./event-source.ts";
import type { EventsResult, McpEventType } from "./events.ts";
import type { McpServers } from "./servers.ts";

const log = logger("mcp");

/** The longest a tool's description is published, as a server's own tools get it (src/tools/mcp.ts). */
const MAX_DESCRIPTION = 2000;
/** Default gap between nudges to one member; changes in between are folded into one. */
const NUDGE_GAP_MS = 1000;
const NUDGE_TIMEOUT_MS = 3000;
/** The most a call's answer may weigh between machines. */
export const MAX_ANSWER_BYTES = 1024 * 1024;

export type SharedTool = { name: string; title?: string; description: string; inputSchema: Record<string, unknown>; readOnly: boolean };

/** What a member is told about one server shared with it. */
export type SharedServer = {
	name: string;
	/** The owner's own words about it. */
	description: string;
	state: string;
	/** Its tools are found with tool_search instead of being declared up front. */
	deferred: boolean;
	maxResultKB: number;
	timeoutS: number;
	maxTimeoutS: number;
	/** The server has given a tool list at least once; without one, `tools` is empty because none are known. */
	toolsKnown: boolean;
	tools: SharedTool[];
	/** The kinds of event it reports, when it reports any. */
	events?: McpEventType[];
};

export type SharedMcpDeps = {
	servers: McpServers;
	configs: () => McpServerConfig[];
	members: Members;
};

/** Whether `share` covers the member. */
function covers(share: McpServerConfig["share"], member: string): boolean {
	return share === "all" || (Array.isArray(share) && share.includes(member));
}

export class SharedMcp {
	private readonly d: SharedMcpDeps;
	/** Nudges to one member are at least this far apart (a test makes it short). */
	gapMs = NUDGE_GAP_MS;
	/** What each member was last told, to see whether a change matters to it. */
	private readonly told = new Map<string, string>();
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly lastNudge = new Map<string, number>();
	private readonly warned = new Set<string>();
	private closed = false;

	constructor(deps: SharedMcpDeps) {
		this.d = deps;
		for (const m of deps.members.list()) this.told.set(m.node_id, this.fingerprint(m.name));
		deps.servers.onToolsChanged(() => this.changed());
		deps.servers.onStateChanged(() => this.changed());
	}

	/** The enabled servers shared with a member, by its name; `all` covers every member, later ones too. */
	sharedWith(member: string): McpServerConfig[] {
		return this.d.configs().filter((c) => c.enabled && covers(c.share, member));
	}

	/** The published list for a member. */
	view(member: string): { servers: SharedServer[] } {
		return { servers: this.sharedWith(member).map((c) => this.publish(c)) };
	}

	/**
	 * A member's call to one of its shared servers (POST /federation/mcp/call). Refused, with nothing sent to the
	 * server, unless the server is shared with that member and the tool is one it exposes. Approvals were decided on
	 * the member (docs/MCP-SHARED.md, decision 5). `signal` is the request's: it ends when the member goes away.
	 * Answers what `McpServers.call` answers, with a result too large for the link turned into an outcome.
	 */
	async call(member: string, server: string, tool: string, args: Record<string, unknown>, signal: AbortSignal | undefined): Promise<CallResult> {
		const c = this.sharedWith(member).find((x) => x.name === server);
		if (!c) throw new HttpError(403, `the MCP server "${server}" is not shared with ${member}`);
		const known = this.d.servers.snapshot(server)?.tools.find((t) => t.name === tool);
		if (!known || !exposed(c, tool)) throw new HttpError(404, `the MCP server "${server}" has no tool "${tool}" for ${member}`);
		const r = await this.d.servers.call(server, tool, args, { signal, readOnly: isReadOnly(c, known) });
		log.info(`mcp call for ${member}`, { server, tool, outcome: r.ok ? (r.result.isError ? "tool_error" : "ok") : r.outcome.kind, ms: r.ms });
		if (r.ok) {
			const size = Buffer.byteLength(JSON.stringify(r.result));
			if (size > MAX_ANSWER_BYTES) return { ok: false, ms: r.ms, outcome: { kind: "tool_error", sent: "yes", message: `the result was too large to send between machines (${Math.ceil(size / 1024)} KB; the limit is ${MAX_ANSWER_BYTES / 1024} KB)` } };
		}
		return r;
	}

	/** A member asking for the events of a server shared with it (POST /federation/mcp/events), under the same rules as a call. */
	async pollEvents(member: string, server: string, event: string, args: Record<string, unknown>, cursor: string | null, signal: AbortSignal | undefined): Promise<EventsResult> {
		const c = this.sharedWith(member).find((x) => x.name === server);
		if (!c) throw new HttpError(403, `the MCP server "${server}" is not shared with ${member}`);
		if (!exposedEvents(this.d.servers, c).some((e) => e.name === event)) throw new HttpError(404, `the MCP server "${server}" does not report "${event}" to ${member}`);
		return this.d.servers.pollEvents(server, event, args, cursor, signal);
	}

	private publish(c: McpServerConfig): SharedServer {
		const snap = this.d.servers.snapshot(c.name);
		const events = exposedEvents(this.d.servers, c);
		return {
			name: c.name,
			description: c.description ?? "",
			state: this.d.servers.statusOf(c).state,
			deferred: c.exposure === "deferred",
			maxResultKB: c.maxResultKB,
			timeoutS: c.timeoutS,
			maxTimeoutS: c.maxTimeoutS,
			toolsKnown: snap !== undefined,
			tools: (snap?.tools ?? [])
				.filter((t) => exposed(c, t.name))
				.map((t) => {
					const text = (t.description ?? "").trim();
					return {
						name: t.name,
						...(t.title ? { title: t.title } : {}),
						description: text.length > MAX_DESCRIPTION ? `${text.slice(0, MAX_DESCRIPTION)}…` : text,
						inputSchema: t.inputSchema as Record<string, unknown>,
						readOnly: isReadOnly(c, t),
					};
				}),
			...(events.length > 0 ? { events } : {}),
		};
	}

	private fingerprint(member: string): string {
		return JSON.stringify(this.view(member));
	}

	/** Names in a `share` list that are not members of this network (they may be offline now, or join later). */
	unknownMembers(): { server: string; member: string }[] {
		const names = new Set(this.d.members.list().map((m) => m.name));
		return this.d.configs().flatMap((c) => (Array.isArray(c.share) ? c.share.filter((n) => !names.has(n)).map((member) => ({ server: c.name, member })) : []));
	}

	/** Call after a signal that may change what a member sees: a server's tools or state, the configuration, or the members. */
	changed(): void {
		if (this.closed) return;
		const members = this.d.members.list();
		const ids = new Set(members.map((m) => m.node_id));
		for (const id of this.told.keys()) if (!ids.has(id)) this.told.delete(id);
		for (const u of this.unknownMembers()) {
			const key = `${u.server}\0${u.member}`;
			if (this.warned.has(key)) continue;
			this.warned.add(key);
			log.warn(`MCP server ${u.server} is shared with ${u.member}, which is not a member of this network (yet)`, u);
		}
		for (const m of members) {
			const now = this.fingerprint(m.name);
			const before = this.told.get(m.node_id);
			this.told.set(m.node_id, now);
			// A member seen for the first time fetches on joining; the rest are told when what they see differs.
			if (before !== undefined && before !== now) this.nudge(m.node_id);
		}
	}

	private nudge(nodeId: string): void {
		if (this.timers.has(nodeId)) return;
		const wait = Math.max(0, (this.lastNudge.get(nodeId) ?? 0) + this.gapMs - Date.now());
		const timer = setTimeout(() => {
			this.timers.delete(nodeId);
			this.lastNudge.set(nodeId, Date.now());
			const m = this.d.members.get(nodeId);
			if (!m) return;
			this.d.members.call(m, "/federation/mcp/changed", undefined, "POST", NUDGE_TIMEOUT_MS).catch(() => {});
		}, wait);
		timer.unref();
		this.timers.set(nodeId, timer);
	}

	close(): void {
		this.closed = true;
		for (const t of this.timers.values()) clearTimeout(t);
		this.timers.clear();
	}
}
