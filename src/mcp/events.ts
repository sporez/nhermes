// What an MCP server reports as it happens: the MCP Events extension (`io.modelcontextprotocol/events`, SEP-3415, beta),
// from the client's side and by polling only. A server names its kinds of event (`events/list`) and hands over the
// new ones of a kind after a cursor (`events/poll`); a first poll without a cursor starts from now. The extension
// exists only on the stateless revision (2026-07-28). Names, descriptions and data are the server's text: checked and
// capped here, and data for the model, never instructions.
import { type McpClient, type McpRequestOptions, McpError } from "@earendil-works/pi-mcp";
import { redact } from "../log.ts";
import type { Classified } from "./outcome.ts";

const EXTENSION = "io.modelcontextprotocol/events";
/** Plain ASCII, so a name is its own `Mcp-Name` header value. */
export const EVENT_NAME = /^[A-Za-z0-9_.:/-]{1,128}$/;
export const EVENT_LIMITS = { types: 50, pages: 5, description: 300, schemaBytes: 16 * 1024, perPoll: 20, dataChars: 2000, cursorChars: 4096 };

/** JSON-RPC errors after which asking again cannot help: no such method, arguments refused, no such event, not by polling. */
const NEVER_RPC = new Set([-32601, -32602, -32023, -32026]);

/** A kind of event a server reports. `inputSchema` describes the arguments that narrow it. */
export type McpEventType = { name: string; description: string; inputSchema: Record<string, unknown> };

/** One event. `data` is the server's payload as JSON text, redacted and capped. */
export type McpEvent = { name: string; at: string; data: string };

/** `truncated`: the server no longer has everything after the cursor, so events may have been missed. */
export type EventPoll = { events: McpEvent[]; cursor: string; truncated: boolean; nextPollMs?: number };

/** `gone`: asking again cannot help (no such event, arguments refused, not shared any more). */
export type EventsResult = { ok: true; poll: EventPoll } | { ok: false; gone: boolean; message: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A server's list of event kinds, or a member's copy of one, made safe. Kinds without a usable name or schema are dropped. */
export function cleanEventTypes(raw: unknown): McpEventType[] {
	const out = new Map<string, McpEventType>();
	for (const t of Array.isArray(raw) ? raw : []) {
		if (out.size >= EVENT_LIMITS.types) break;
		if (!isObject(t) || typeof t.name !== "string" || !EVENT_NAME.test(t.name) || out.has(t.name)) continue;
		const inputSchema = isObject(t.inputSchema) ? t.inputSchema : {};
		if (JSON.stringify(inputSchema).length > EVENT_LIMITS.schemaBytes) continue;
		const text = typeof t.description === "string" ? t.description.replace(/\s+/g, " ").trim() : "";
		out.set(t.name, { name: t.name, description: text.slice(0, EVENT_LIMITS.description), inputSchema });
	}
	return [...out.values()];
}

/** One poll's answer, from a server or a member, made safe; undefined when it cannot be used. */
export function cleanPoll(raw: unknown, name: string): EventPoll | undefined {
	if (!isObject(raw) || !Array.isArray(raw.events) || typeof raw.cursor !== "string" || raw.cursor.length > EVENT_LIMITS.cursorChars) return undefined;
	const events = raw.events.filter(isObject).slice(0, EVENT_LIMITS.perPoll).map((e) => {
		const at = typeof e.timestamp === "string" ? e.timestamp : typeof e.at === "string" ? e.at : "";
		const data = redact(typeof e.data === "string" ? e.data : JSON.stringify(e.data ?? null));
		return { name, at: at.slice(0, 40), data: data.length > EVENT_LIMITS.dataChars ? `${data.slice(0, EVENT_LIMITS.dataChars)}…` : data };
	});
	const next = raw.nextPollMs;
	return { events, cursor: raw.cursor, truncated: raw.truncated === true, ...(typeof next === "number" && Number.isFinite(next) && next > 0 ? { nextPollMs: next } : {}) };
}

/** Whether asking again could never help, told by how a poll failed. */
export const neverAnswers = (c: Classified): boolean => c.rpcCode !== undefined && NEVER_RPC.has(c.rpcCode);

/**
 * Adds the `Mcp-Name` header the extension requires on calls that name an event; pi-mcp sets it for tools, prompts and
 * resources only. Servers refuse a call without it.
 */
export function withEventName(fetchImpl: typeof fetch): typeof fetch {
	return (input, init) => {
		const headers = new Headers(init?.headers);
		if (!headers.get("mcp-method")?.startsWith("events/") || headers.has("mcp-name") || typeof init?.body !== "string") return fetchImpl(input, init);
		const name = (JSON.parse(init.body) as { params?: { name?: unknown } }).params?.name;
		if (typeof name === "string" && EVENT_NAME.test(name)) headers.set("mcp-name", name);
		return fetchImpl(input, { ...init, headers });
	};
}

/** The kinds of event a connected server reports and hands over by polling; none when it has no events. */
export async function listEvents(client: McpClient, options: McpRequestOptions): Promise<McpEventType[]> {
	if (!client.serverCapabilities?.extensions?.[EXTENSION]) return [];
	const found: unknown[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < EVENT_LIMITS.pages; page++) {
		const r = await client.request<{ events?: unknown; nextCursor?: unknown }>("events/list", cursor === undefined ? {} : { cursor }, options);
		for (const e of Array.isArray(r.events) ? r.events : []) {
			if (isObject(e) && Array.isArray(e.delivery) && e.delivery.includes("poll")) found.push(e);
		}
		if (typeof r.nextCursor !== "string" || !r.nextCursor) break;
		cursor = r.nextCursor;
	}
	return cleanEventTypes(found);
}

/** The events of one kind after `cursor` (null: from now, so none yet). Throws as a request does. */
export async function pollEvents(client: McpClient, name: string, args: Record<string, unknown>, cursor: string | null, options: McpRequestOptions): Promise<EventPoll> {
	const answer = await client.request("events/poll", { name, arguments: args, cursor, maxEvents: EVENT_LIMITS.perPoll }, options);
	const poll = cleanPoll(answer, name);
	// Without a position to go on from, events between two polls would be lost unseen.
	if (!poll) throw new McpError(-32026, `the server's answer about ${name} could not be used`);
	return poll;
}
