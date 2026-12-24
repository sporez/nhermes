// The MCP servers other members share with this machine (docs/MCP-SHARED.md), as each home last published them.
// Fetched in the roster's rounds and when a home nudges; the last answer is kept in `remote_mcp`, so a server whose
// home is offline stays listed with its tools. A server appears here as `<server>-<home>`. Everything in an answer is
// text from another machine: names are checked, text is cleaned and capped, a tool with a huge or non-object schema
// is dropped. The shared tools themselves are made from `list()` (src/tools/mcp.ts).
import { cleanEventTypes } from "../mcp/events.ts";
import { MAX_RESULT_KB, MIN_RESULT_KB } from "../mcp/result-limit.ts";
import type { SharedServer, SharedTool } from "../mcp/shared.ts";
import { logger } from "../log.ts";
import type { AppDb } from "../store/db.ts";
import type { Members } from "./members.ts";
import { clean } from "./roster.ts";

const log = logger("mcp-roster");

const NAME = /^[A-Za-z0-9_-]{1,40}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const MAX_SERVERS = 50;
const MAX_TOOLS = 200;
const MAX_SCHEMA_BYTES = 64 * 1024;
const MAX_TOOL_DESCRIPTION = 2000;
/** Provider tool names are 64 characters of [A-Za-z0-9_-]; a local server name stays within that too. */
const LOCAL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export type RemoteMcp = { home: string; nodeId: string; server: string; localName: string; reachable: boolean; view: SharedServer };
export type McpCollision = { home: string; server: string; localName: string; reason: "taken" | "invalid" };

const num = (v: unknown, min: number, max: number, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback);

/** One server as another machine published it, made safe; undefined when it is not usable at all. */
function sanitize(raw: unknown): SharedServer | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	if (typeof r.name !== "string" || !NAME.test(r.name)) return undefined;
	const tools: SharedTool[] = [];
	const seen = new Set<string>();
	for (const t of (Array.isArray(r.tools) ? r.tools : []).slice(0, MAX_TOOLS)) {
		if (!t || typeof t !== "object") continue;
		const x = t as Record<string, unknown>;
		const schema = x.inputSchema;
		if (typeof x.name !== "string" || !TOOL_NAME.test(x.name) || seen.has(x.name)) continue;
		if (!schema || typeof schema !== "object" || Array.isArray(schema) || JSON.stringify(schema).length > MAX_SCHEMA_BYTES) continue;
		seen.add(x.name);
		const title = clean(x.title, 200);
		tools.push({ name: x.name, ...(title ? { title } : {}), description: clean(x.description, MAX_TOOL_DESCRIPTION), inputSchema: schema as Record<string, unknown>, readOnly: x.readOnly === true });
	}
	const timeoutS = num(r.timeoutS, 1, 3600, 60);
	const events = cleanEventTypes(r.events).map((e) => ({ ...e, description: clean(e.description, 300) }));
	return {
		name: r.name,
		description: clean(r.description, 500),
		state: clean(r.state, 30) || "unknown",
		deferred: r.deferred === true,
		maxResultKB: num(r.maxResultKB, MIN_RESULT_KB, MAX_RESULT_KB, 64),
		timeoutS,
		maxTimeoutS: num(r.maxTimeoutS, timeoutS, 86_400, Math.max(300, timeoutS)),
		toolsKnown: r.toolsKnown === true,
		tools,
		...(events.length > 0 ? { events } : {}),
	};
}

export class McpRoster {
	private readonly db: AppDb;
	private readonly members: Members;
	private readonly localNames: () => string[];
	private readonly listeners = new Set<(names: string[]) => void>();
	private readonly chains = new Map<string, Promise<void>>();
	private readonly reported = new Set<string>();

	constructor(db: AppDb, members: Members, localNames: () => string[]) {
		this.db = db;
		this.members = members;
		this.localNames = localNames;
	}

	/** Called with the local names of servers whose published list, tools or state changed, or that went away. */
	onChange(fn: (names: string[]) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private resolve(): { list: RemoteMcp[]; collisions: McpCollision[] } {
		const members = new Map(this.members.list().map((m) => [m.node_id, m]));
		const taken = new Set(this.localNames());
		const list: RemoteMcp[] = [];
		const collisions: McpCollision[] = [];
		for (const r of this.db.all<{ node_id: string; server: string; view: string }>("SELECT node_id, server, view FROM remote_mcp ORDER BY node_id, server")) {
			const m = members.get(r.node_id);
			if (!m) continue;
			const localName = `${r.server}-${m.name}`;
			const reason = !LOCAL_NAME.test(localName) ? "invalid" : taken.has(localName) ? "taken" : undefined;
			if (reason) {
				collisions.push({ home: m.name, server: r.server, localName, reason });
				continue;
			}
			taken.add(localName);
			list.push({ home: m.name, nodeId: r.node_id, server: r.server, localName, reachable: m.reachable, view: JSON.parse(r.view) as SharedServer });
		}
		for (const c of collisions) {
			const key = `${c.localName}\0${c.reason}`;
			if (this.reported.has(key)) continue;
			this.reported.add(key);
			log.warn(c.reason === "taken" ? `${c.home}'s MCP server ${c.server} is not used here: this machine already has one named ${c.localName}` : `${c.home}'s MCP server ${c.server} is not used here: ${c.localName} is not a name a server can have`, { ...c });
		}
		return { list: list.sort((x, y) => x.localName.localeCompare(y.localName)), collisions };
	}

	/** The servers members share with this machine that can be used here, last known (reachable says whether the home answers now). */
	list(): RemoteMcp[] {
		return this.resolve().list;
	}

	/** Shared servers left out because their local name is taken or not a valid name, for the panel and API. */
	collisions(): McpCollision[] {
		return this.resolve().collisions;
	}

	/** Fetches every member's list; a member that does not answer keeps its last one. */
	async sync(): Promise<void> {
		const ids = new Set(this.members.list().map((m) => m.node_id));
		const gone = this.db.all<{ node_id: string; server: string }>("SELECT node_id, server FROM remote_mcp").filter((r) => !ids.has(r.node_id));
		if (gone.length > 0) {
			this.db.run("DELETE FROM remote_mcp WHERE node_id NOT IN (SELECT node_id FROM members)");
			// The home's name is gone with the member; its servers go by the bare server name here.
			this.emit(gone.map((r) => r.server));
		}
		await Promise.allSettled([...ids].map((id) => this.refresh(id)));
	}

	/** Fetches one member's list now (after its nudge), after any fetch of it already running. */
	refresh(nodeId: string): Promise<void> {
		const next = (this.chains.get(nodeId) ?? Promise.resolve()).then(() => this.fetchOne(nodeId));
		this.chains.set(nodeId, next);
		return next;
	}

	private async fetchOne(nodeId: string): Promise<void> {
		const m = this.members.get(nodeId);
		if (!m) return;
		let answer: { servers?: unknown };
		try {
			answer = await this.members.call<{ servers?: unknown }>(m, "/federation/mcp/shared", undefined, "GET");
		} catch (error) {
			log.debug("shared MCP servers not fetched", { member: m.name, error: error instanceof Error ? error.message : String(error) });
			return;
		}
		const views = new Map<string, SharedServer>();
		for (const raw of (Array.isArray(answer.servers) ? answer.servers : []).slice(0, MAX_SERVERS)) {
			const v = sanitize(raw);
			if (v && !views.has(v.name)) views.set(v.name, v);
		}
		const before = new Map(this.db.all<{ server: string; view: string }>("SELECT server, view FROM remote_mcp WHERE node_id = ?", nodeId).map((r) => [r.server, r.view]));
		const after = new Map([...views].map(([name, v]) => [name, JSON.stringify(v)]));
		const changed = [...new Set([...before.keys(), ...after.keys()])].filter((name) => before.get(name) !== after.get(name));
		if (changed.length === 0) return;
		this.db.tx(() => {
			this.db.run("DELETE FROM remote_mcp WHERE node_id = ?", nodeId);
			for (const [name, view] of after) this.db.run("INSERT INTO remote_mcp (node_id, server, view, updated_at) VALUES (?, ?, ?, ?)", nodeId, name, view, Date.now() / 1000);
		});
		this.emit(changed.map((name) => `${name}-${m.name}`));
	}

	private emit(names: string[]): void {
		for (const l of this.listeners) {
			try {
				l(names);
			} catch (error) {
				log.warn("shared MCP listener failed", { error: String(error) });
			}
		}
	}
}
