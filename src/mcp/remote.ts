// A call to an MCP server another machine shares with this one (docs/MCP-SHARED.md, decision 4): sent to its home over
// the member link, answered in the shape `McpServers.call` answers, so a shared tool runs the same code as a local one.
// What the call may have done is told by when it failed: before the request was written to the link, nothing was sent;
// after, the home may have run it. The home's answer is text from another machine: its kind is checked and its message
// cleaned and capped.
import type { RemoteMcp } from "../federation/mcp-roster.ts";
import type { FederationError, Members } from "../federation/members.ts";
import { clean } from "../federation/roster.ts";
import type { CallResult } from "./connection.ts";
import type { Classified, OutcomeKind, Sent } from "./outcome.ts";

/** Beyond the server's own longest call, for the trip and the home's own handling. */
export const MARGIN_S = 15;

const KINDS: ReadonlySet<string> = new Set<OutcomeKind>(["offline", "not_sent", "auth", "needs_sign_in", "rejected", "tool_error", "server_error", "lost", "timeout", "cancelled", "misconfigured", "untrusted_certificate", "session_expired"]);
const SENT: ReadonlySet<string> = new Set<Sent>(["no", "yes", "unknown"]);

function outcomeFrom(raw: unknown): Classified {
	const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	const kind = typeof o.kind === "string" && KINDS.has(o.kind) ? (o.kind as OutcomeKind) : "server_error";
	const sent = typeof o.sent === "string" && SENT.has(o.sent) ? (o.sent as Sent) : "unknown";
	const status = typeof o.httpStatus === "number" ? { httpStatus: o.httpStatus } : {};
	const code = typeof o.rpcCode === "number" ? { rpcCode: o.rpcCode } : {};
	return { kind, sent, message: clean(o.message, 500) || "no details", ...status, ...code };
}

/** Calls `tool` of a shared server on its home. `signal` closes the request, which cancels the call there. */
export async function callShared(members: Members, entry: RemoteMcp, tool: string, args: Record<string, unknown>, opts: { signal?: AbortSignal }): Promise<CallResult> {
	const started = Date.now();
	const fail = (outcome: Classified): CallResult => ({ ok: false, outcome, ms: Date.now() - started });
	const home = members.get(entry.nodeId);
	if (!home) return fail({ kind: "not_sent", sent: "no", message: `${entry.home} is no longer a member; nothing was sent` });
	let answer: Record<string, unknown>;
	try {
		answer = await members.call<Record<string, unknown>>(home, "/federation/mcp/call", { server: entry.server, tool, args }, "POST", (entry.view.maxTimeoutS + MARGIN_S) * 1000, opts.signal);
	} catch (error) {
		const e = error as FederationError;
		const message = e instanceof Error ? e.message : String(e);
		if (opts.signal?.aborted) return fail({ kind: "cancelled", sent: e.requestSent === false ? "no" : "unknown", message: "cancelled" });
		// The home answered with a refusal (not shared with us any more, no such tool): nothing ran.
		if (typeof e.status === "number" && e.status !== 502 && e.status !== 401) return fail({ kind: "rejected", sent: "no", message: clean(message, 300) });
		if (e.requestSent === false || e.requestSent === undefined) return fail({ kind: "not_sent", sent: "no", message: `${entry.home} is offline; nothing was sent` });
		if (/no answer within/.test(message)) return fail({ kind: "timeout", sent: "unknown", message: `${entry.home} did not answer in time` });
		return fail({ kind: "lost", sent: "unknown", message: `the link to ${entry.home} broke after the call was sent` });
	}
	const ms = typeof answer.ms === "number" ? answer.ms : Date.now() - started;
	if (answer.ok === true && answer.result && typeof answer.result === "object" && !Array.isArray(answer.result)) return { ok: true, result: answer.result as Extract<CallResult, { ok: true }>["result"], ms };
	if (answer.ok === false) return { ok: false, outcome: outcomeFrom(answer.outcome), ms, ...(typeof answer.since === "number" ? { since: answer.since } : {}) };
	return fail({ kind: "server_error", sent: "unknown", message: `${entry.home} sent an answer that could not be read` });
}
