// Events of every MCP server a profile can have, under the names profiles know them by: this gateway's own servers, and
// the ones other machines share (docs/MCP-SHARED.md), whose home asks for them over the member link. The owner's
// include and exclude patterns cover events as they cover tools, so a server narrowed to a few tools reports nothing
// else on the side.
import type { McpServerConfig } from "../config.ts";
import type { McpRoster, RemoteMcp } from "../federation/mcp-roster.ts";
import type { FederationError, Members } from "../federation/members.ts";
import { clean } from "../federation/roster.ts";
import { exposed } from "../tools/mcp.ts";
import { cleanPoll, type EventsResult, type McpEventType } from "./events.ts";
import type { McpServers } from "./servers.ts";

/** Longer than the home gives the server itself, for the trip. */
const LINK_TIMEOUT_MS = 20_000;

export type McpEventSource = {
	/** The kinds of event a server reports; undefined when no server has that name (or it is turned off). */
	types: (server: string) => McpEventType[] | undefined;
	/** Asks for the events of one kind after `cursor` (null: from now). */
	poll: (server: string, event: string, args: Record<string, unknown>, cursor: string | null, signal?: AbortSignal) => Promise<EventsResult>;
};

/** The events of a configured server that its owner lets out. */
export function exposedEvents(servers: McpServers, c: McpServerConfig): McpEventType[] {
	return (servers.snapshot(c.name)?.events ?? []).filter((e) => exposed(c, e.name));
}

async function pollHome(members: Members, entry: RemoteMcp, event: string, args: Record<string, unknown>, cursor: string | null, signal?: AbortSignal): Promise<EventsResult> {
	const home = members.get(entry.nodeId);
	if (!home) return { ok: false, gone: true, message: `${entry.home} is no longer a member` };
	try {
		const answer = await members.call<Record<string, unknown>>(home, "/federation/mcp/events", { server: entry.server, event, args, cursor }, "POST", LINK_TIMEOUT_MS, signal);
		if (answer.ok === true) {
			const poll = cleanPoll(answer.poll, event);
			return poll ? { ok: true, poll } : { ok: false, gone: false, message: `${entry.home} sent an answer that could not be read` };
		}
		return { ok: false, gone: answer.gone === true, message: clean(answer.message, 300) || "no details" };
	} catch (error) {
		// The home answered with a refusal: not shared with us any more, or no such event.
		const status = (error as FederationError).status;
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, gone: status === 403 || status === 404, message: clean(message, 300) };
	}
}

export function mcpEventSource(d: { servers: McpServers; configs: () => McpServerConfig[]; roster: McpRoster; members: Members }): McpEventSource {
	const local = (name: string) => d.configs().find((c) => c.name === name);
	const shared = (name: string) => d.roster.list().find((e) => e.localName === name);
	const types: McpEventSource["types"] = (server) => {
		const c = local(server);
		if (c) return c.enabled ? exposedEvents(d.servers, c) : undefined;
		const e = shared(server);
		return e ? (e.view.events ?? []) : undefined;
	};
	return {
		types,
		poll: async (server, event, args, cursor, signal) => {
			const known = types(server);
			if (!known) return { ok: false, gone: true, message: `the MCP server "${server}" is gone or turned off` };
			if (!known.some((t) => t.name === event)) return { ok: false, gone: true, message: `the MCP server "${server}" does not report ${event}` };
			const entry = local(server) ? undefined : shared(server);
			return entry ? pollHome(d.members, entry, event, args, cursor, signal) : d.servers.pollEvents(server, event, args, cursor, signal);
		},
	};
}
