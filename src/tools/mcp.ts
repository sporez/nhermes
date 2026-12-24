// MCP servers' tools as Durable tools (docs/MCP.md). Each configured server is tool group `mcp:<server>`;
// its tools are the server's last known list (src/mcp/servers.ts), narrowed by the server's include and
// exclude patterns, named `mcp__<server>__<tool>` (Pi's convention). They are rebuilt, and the `mcp`
// extension re-installed in Durable's registry, whenever a list or the config changes; never when a server
// merely goes offline. A down server keeps its known tools declared, and a call to it fails within a few
// seconds with an outcome that says whether anything was sent (src/mcp/outcome.ts). Tool descriptions and
// results are the server's text: data, never instructions about policy. A result that kept structured data ends
// with a line naming it for the `show` tool (core/cards.ts). Result text over the server's `maxResultKB` is cut by
// its structure (src/mcp/result-limit.ts), after known secrets are redacted so no cut leaves part of one behind.
import { createHash } from "node:crypto";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { TSchema } from "typebox";
import { defineExtension, type Extension, type Registry, type ToolRegistration } from "@earendil-works/pi-durable";
import type { McpRoster } from "../federation/mcp-roster.ts";
import { createToolSearchTool } from "@earendil-works/pi-durable/tool-search";
import { type CallToolResult, type Tool as McpTool, toLlmContent } from "@earendil-works/pi-mcp";
import type { PromptPart } from "../agent/extensions.ts";
import type { McpServerConfig } from "../config.ts";
import { cardableResult, pictureLine } from "../core/cards.ts";
import { matchesGlob } from "../core/policy.ts";
import type { RemoteMcp } from "../federation/mcp-roster.ts";
import { clean } from "../federation/roster.ts";
import type { CallOptions, CallResult } from "../mcp/connection.ts";
import type { McpEventType } from "../mcp/events.ts";
import type { Profile } from "../core/profiles.ts";
import type { McpServers } from "../mcp/servers.ts";
import { modelText } from "../mcp/outcome.ts";
import { fitResult, MAX_RESULT_KB } from "../mcp/result-limit.ts";
import { logger, redact } from "../log.ts";
import type { ToolGroups } from "./index.ts";

const log = logger("mcp");

/** Provider tool names: at most 64 characters of [A-Za-z0-9_-]. */
const MAX_NAME = 64;
const MAX_DESCRIPTION = 2000;
/**
 * Durable's own bound on these tools' output (its default is 50 KB and 2,000 lines, kept from the start): above any
 * server's limit plus the card line, and no line count, so the structure-aware cut is the one that applies.
 */
const OUTPUT_BYTES = MAX_RESULT_KB * 1024 + 4096;
/** More direct tools than this from one server is worth a warning in the panel. */
export const MANY_TOOLS = 100;

/** `server` is the name profiles know it by (`<server>-<home>` for a shared one); `tool` is the server's own name for the tool. */
export type McpToolInfo = { server: string; tool: string; readOnly: boolean; deferred: boolean; home?: string };

/** Where a group of tools gets its calls made: a configured server of this gateway, or one a member shares. */
type ToolSource = {
	/** The group's server name, as profiles know it. */
	name: string;
	deferred: boolean;
	/** Where it runs, for a shared server. */
	home?: string;
	/** The limits now in force (a local owner may change them after the tools were made). */
	limits: () => { maxResultKB: number; timeoutS: number };
	call: (tool: string, args: Record<string, unknown>, opts: CallOptions) => Promise<CallResult>;
};
/** What a registration needs of a tool: the server's own list entry, or the shared copy of it. */
type ToolSpec = { name: string; title?: string; description?: string; inputSchema?: Record<string, unknown> };

/** Whether a tool name matches any of the patterns (`*` matches any characters). */
export function matchesPattern(name: string, patterns: readonly string[]): boolean {
	return patterns.some((p) => matchesGlob(p, name));
}

/** `mcp__<server>__<tool>` sanitized; an 8-hex hash suffix when too long or already taken (Pi's rule). */
export function mcpToolName(server: string, tool: string, taken: (name: string) => boolean = () => false): string {
	const name = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");
	if (name.length <= MAX_NAME && !taken(name)) return name;
	const hash = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 8);
	return `${name.slice(0, MAX_NAME - hash.length - 1)}_${hash}`;
}

/** Whether a server's tool is exposed at all (its include and exclude patterns). */
export function exposed(config: McpServerConfig, tool: string): boolean {
	return matchesPattern(tool, config.tools.include) && !matchesPattern(tool, config.tools.exclude);
}

/** Read-only by the owner's word, or by the server's own hint when the owner trusts this server's hints. */
export function isReadOnly(config: McpServerConfig, tool: McpTool): boolean {
	return matchesPattern(tool.name, config.tools.readOnly) || (config.trustReadOnlyHint && tool.annotations?.readOnlyHint === true);
}

/**
 * The result for the model: text (one block, within `maxBytes`; `extra` is added after) and images. `args` are the
 * call's arguments, whose words mark the relevant parts of a result that has to be cut.
 */
export function resultContent(result: CallToolResult, maxBytes: number, args: unknown, extra?: string): (TextContent | ImageContent)[] {
	const content = toLlmContent(result) as (TextContent | ImageContent)[];
	const texts = content.filter((b): b is TextContent => b.type === "text").map((b) => redact(b.text));
	const images = content.filter((b): b is ImageContent => b.type === "image");
	const out: (TextContent | ImageContent)[] = [];
	const text = texts.join("\n");
	if (text || images.length === 0 || extra) {
		const body = text ? fitResult(texts, maxBytes, args) : "(the tool returned nothing)";
		out.push({ type: "text", text: extra ? `${body}\n\n${extra}` : body });
	}
	return [...out, ...images];
}

/** The events a server reports, for whoever can wait for them (wake_me). Descriptions are the server's text: quoted, as data. */
export function eventLines(events: McpEventType[] | undefined): string[] {
	if (!events?.length) return [];
	return [
		"  It reports events; to be woken by one instead of checking again and again, use wake_me with `on`:",
		...events.map((e) => {
			const args = Object.keys((e.inputSchema.properties as Record<string, unknown> | undefined) ?? {}).slice(0, 12);
			return `  - ${e.name}${e.description ? `: ${JSON.stringify(e.description)}` : ""}${args.length > 0 ? ` (args: ${args.map((a) => clean(a, 60)).join(", ")})` : ""}`;
		}),
	];
}

export type McpToolsDeps = {
	servers: McpServers;
	/** The gateway's tool groups: `mcp:<server>` entries are kept here. */
	toolGroups: ToolGroups;
	configs: () => McpServerConfig[];
	/** Conversations whose owner is shown nothing from a result (a bot's): the line that offers it as a card is left out. */
	noCards?: (conversationId: number) => boolean;
	/** Servers other machines share with this one, and how to call them (src/mcp/remote.ts). */
	shared?: { roster: McpRoster; call: (entry: RemoteMcp, tool: string, args: Record<string, unknown>, opts: { signal?: AbortSignal }) => Promise<CallResult> };
};

export class McpTools {
	private readonly d: McpToolsDeps;
	private readonly info = new Map<string, McpToolInfo>();
	private tools: ToolRegistration[] = [];
	private registry: Registry | undefined;
	private readonly toolSearch = createToolSearchTool() as unknown as ToolRegistration;

	constructor(deps: McpToolsDeps) {
		this.d = deps;
		this.rebuild();
	}

	/** The Durable extension with the current MCP tools (and tool_search, for deferred servers). */
	extension(): Extension {
		return defineExtension({ name: "mcp", tools: [...this.tools, this.toolSearch] });
	}

	/** From now on, changes re-install the extension in this registry. */
	attach(registry: Registry): void {
		this.registry = registry;
	}

	/** Rebuilds from the snapshots and config, and re-installs the extension. Sessions pick it up at their next prompt. */
	republish(): void {
		this.rebuild();
		this.registry?.install(this.extension());
	}

	lookup(name: string): McpToolInfo | undefined {
		return this.info.get(name);
	}

	/** The tool_search tool, offered to a profile when any of its MCP tools is deferred. */
	get searchTool(): ToolRegistration {
		return this.toolSearch;
	}

	private rebuild(): void {
		const configs = this.d.configs();
		const names = new Set<string>();
		this.info.clear();
		const all: ToolRegistration[] = [];
		for (const key of [...this.d.toolGroups.keys()]) if (key.startsWith("mcp:")) this.d.toolGroups.delete(key);
		const add = (src: ToolSource, tools: ToolSpec[], readOnlyOf: (t: ToolSpec) => boolean): void => {
			const group: ToolRegistration[] = [];
			for (const t of tools) {
				const name = mcpToolName(src.name, t.name, (n) => names.has(n));
				names.add(name);
				const readOnly = readOnlyOf(t);
				group.push(this.registration(src, t, name, readOnly));
				this.info.set(name, { server: src.name, tool: t.name, readOnly, deferred: src.deferred, ...(src.home ? { home: src.home } : {}) });
			}
			this.d.toolGroups.set(`mcp:${src.name}`, group);
			all.push(...group);
		};
		for (const c of configs) {
			const snap = c.enabled ? this.d.servers.snapshot(c.name) : undefined;
			const src: ToolSource = {
				name: c.name,
				deferred: c.exposure === "deferred",
				limits: () => this.d.configs().find((x) => x.name === c.name) ?? c,
				call: (tool, args, opts) => this.d.servers.call(c.name, tool, args, opts),
			};
			add(src, (snap?.tools ?? []).filter((t) => exposed(c, t.name)), (t) => isReadOnly(c, t as McpTool));
		}
		// Shared servers: their names were checked against the local ones when the list was made, and the home
		// already left out the tools it does not expose. Read-only is the home owner's published mark.
		const shared = this.d.shared;
		for (const e of shared?.roster.list() ?? []) {
			const src: ToolSource = {
				name: e.localName,
				deferred: e.view.deferred,
				home: e.home,
				limits: () => (shared!.roster.list().find((x) => x.localName === e.localName) ?? e).view,
				call: (tool, args, opts) => shared!.call(shared!.roster.list().find((x) => x.localName === e.localName) ?? e, tool, args, { signal: opts.signal }),
			};
			const marks = new Map(e.view.tools.map((t) => [t.name, t.readOnly]));
			add(src, e.view.tools, (t) => marks.get(t.name) === true);
		}
		this.tools = all;
	}

	private registration(src: ToolSource, t: ToolSpec, name: string, readOnly: boolean): ToolRegistration {
		const raw = (t.description ?? "").trim() || t.title || t.name;
		const description = raw.length > MAX_DESCRIPTION ? `${raw.slice(0, MAX_DESCRIPTION)}…` : raw;
		const schema = t.inputSchema ?? {};
		// Providers want an object schema, and some reject one without `properties` (as Pi's coding agent does).
		const parameters = { ...schema, type: "object", properties: (schema.properties as Record<string, unknown> | undefined) ?? {} } as unknown as TSchema;
		const where = src.home ? ` on ${src.home}` : "";
		return {
			name,
			description: `${description}${description.endsWith(".") ? "" : "."} (MCP server "${src.name}"${where}${readOnly ? ", read-only" : ""})`,
			parameters,
			replay: readOnly ? "safe" : "unsafe",
			outputLimits: { maxBytes: OUTPUT_BYTES, maxLines: OUTPUT_BYTES },
			...(src.deferred ? { deferred: true as const } : {}),
			execute: async (args, api, ctx) => {
				const current = src.limits();
				const r = await src.call(t.name, (args ?? {}) as Record<string, unknown>, { signal: ctx.abortSignal, readOnly, onProgress: (m) => api.output(`${m}\n`) });
				log.info("mcp call", { server: src.name, tool: t.name, outcome: r.ok ? (r.result.isError ? "tool_error" : "ok") : r.outcome.kind, ms: r.ms });
				if (r.ok) {
					const isError = r.result.isError === true;
					const plain = this.d.noCards?.(api.conversationId as number) === true;
					const card = cardableResult(api.callId, name, r.result.structuredContent, isError);
					const structured = card.structured;
					const line = plain ? undefined : card.line;
					const pictured = !plain && !isError && !line && (r.result.content ?? []).some((b) => b.type === "image");
					return { output: resultContent(r.result, current.maxResultKB * 1024, args, pictured ? pictureLine(api.callId) : line), isError, details: { server: src.name, tool: t.name, outcome: isError ? "tool_error" : "ok", sent: "yes", ms: r.ms, ...(structured !== undefined ? { structured } : {}) } };
				}
				const o = r.outcome;
				const text = modelText({ kind: o.kind, message: redact(o.message) }, { server: src.name, tool: t.name, readOnly, timeoutS: current.timeoutS, since: r.since, ...(src.home ? { home: src.home } : {}) });
				return {
					output: [{ type: "text", text }],
					isError: true,
					details: { server: src.name, tool: t.name, outcome: o.kind, sent: o.sent, ms: r.ms, ...(o.httpStatus ? { httpStatus: o.httpStatus } : {}), ...(o.rpcCode ? { rpcCode: o.rpcCode } : {}) },
				};
			},
		} as ToolRegistration;
	}

	/**
	 * The profile's MCP servers, for its prompt: names and the owner's descriptions only, never live status, so
	 * the prompt changes only when the configuration does (and once, when a server's tools first become known).
	 */
	/** The events a server reports, of those the owner exposes; none while it is turned off. */
	events(server: string): McpEventType[] | undefined {
		const c = this.d.configs().find((x) => x.name === server);
		if (c) return c.enabled ? this.d.servers.snapshot(c.name)?.events.filter((e) => exposed(c, e.name)) : undefined;
		return this.d.shared?.roster.list().find((e) => e.localName === server)?.view.events;
	}

	promptPart(): PromptPart {
		return (profile) => {
			const lines: string[] = [];
			const waits = profile.toolGroups.includes("schedule");
			for (const c of this.d.configs()) {
				if (!profile.toolGroups.includes(`mcp:${c.name}`)) continue;
				const about = c.description ? JSON.stringify(c.description) : "no description";
				let note = "";
				if (!c.enabled) note = " It is turned off by the owner, so its tools are not available.";
				else if (!this.d.servers.snapshot(c.name)) note = " No tools known yet: it has not connected since it was added. If a task needs it, say so.";
				else if (c.exposure === "deferred") note = " Its tools are not listed up front: find them with tool_search.";
				lines.push(`- ${c.name}: ${about}.${note}`, ...(waits ? eventLines(this.events(c.name)) : []));
			}
			for (const e of this.d.shared?.roster.list() ?? []) {
				if (!profile.toolGroups.includes(`mcp:${e.localName}`)) continue;
				const about = e.view.description ? JSON.stringify(e.view.description) : "no description";
				let note = ` Runs on ${e.home}; if ${e.home} is offline its tools fail without doing anything.`;
				if (!e.view.toolsKnown) note += ` No tools known yet: ${e.home} has not reported any. If a task needs it, say so.`;
				else if (e.view.deferred) note += " Its tools are not listed up front: find them with tool_search.";
				lines.push(`- ${e.localName}: ${about}.${note}`, ...(waits ? eventLines(this.events(e.localName)) : []));
			}
			if (lines.length === 0) return undefined;
			return [
				"MCP servers you can use (their tools are named mcp__<server>__<tool>):",
				...lines,
				"An MCP server can be offline for a while (for example a laptop that is asleep). When a call says the server is offline or that a call may or may not have run, tell the owner plainly; never claim it worked, and do not repeat a call that changes something without checking first.",
			].join("\n");
		};
	}
}
