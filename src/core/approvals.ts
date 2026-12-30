// Approval broker: holds what needs the owner's answer until a client answers, the turn is interrupted, or the
// timeout passes. A request is a tool call waiting for approval (asked from the Durable `beforeTool` hook,
// before the call's intent is recorded), a profile's question (asked from its `ask` tool, src/tools/ask.ts, which
// is replay-safe) or its request for a secret (src/tools/secrets.ts, replay-safe too). Either way, if the process dies
// while it waits, Durable runs the step again after restart and it is asked again. An approval nobody answers is denied
// (fails closed); a question nobody answers ends unanswered.
// What the owner fills in for a secret request goes only to whoever waits for it: not into events, the audit log or errors.
import { randomUUID } from "node:crypto";
import type { AppDb } from "../store/db.ts";
import { logger, redact, registerSecret } from "../log.ts";
import type { ApprovalRequest, CommandApproval, Hub, QuestionRequest, SecretRequest } from "./events.ts";
import type { Choice } from "./policy.ts";
import { type Answers, checkAnswers, checkQuestions, type Question, type QuestionOutcome, replyAnswers } from "./questions.ts";
import { checkSecretAsk, checkSecretValues, shownAsIs, type SecretAsk, type SecretField, type SecretOutcome, type SecretUse, type SecretValues } from "./secret-requests.ts";

const log = logger("approvals");

/** A request another machine raised (docs/API.md "Approvals"), as this gateway asks it again with the choices it offered. */
export type ForwardedRequest = { toolName: string; command: string; description: string; choices: Choice[]; chatLabel?: string; allowLabel?: string; question?: { caption: string; questions: Question[] }; secret?: SecretAsk };
/** What goes back to `approvals.answer` there. */
export type ForwardedAnswer = { choice: string; values?: Answers | SecretValues };

/** A request from another machine's `approval.requested` event. */
export function forwardedRequest(a: Record<string, unknown>): ForwardedRequest {
	const str = (v: unknown, d: string) => (typeof v === "string" ? v : d);
	const question = a.kind === "question" && Array.isArray(a.questions) ? { caption: str(a.caption, str(a.description, "A question")), questions: a.questions as Question[] } : undefined;
	const secret = a.kind === "secret" && Array.isArray(a.fields) && typeof a.use === "object" && a.use !== null ? { caption: str(a.caption, ""), reason: str(a.reason, ""), fields: a.fields as SecretField[], use: a.use as SecretUse } : undefined;
	const offered = Array.isArray(a.choices) ? a.choices.filter((c): c is string => typeof c === "string") : [];
	const choices = CHOICES.filter((c) => offered.includes(c));
	return {
		toolName: str(a.toolName, "tool"),
		command: str(a.command, ""),
		description: str(a.description, "needs approval"),
		// What it did not offer is not offered here; no is always possible.
		choices: choices.includes("deny") ? choices : [...choices, "deny"],
		...(typeof a.chatLabel === "string" ? { chatLabel: a.chatLabel } : {}),
		...(typeof a.allowLabel === "string" ? { allowLabel: a.allowLabel } : {}),
		...(question ? { question } : {}),
		...(secret ? { secret } : {}),
	};
}
const CHOICES: readonly Choice[] = ["once", "chat", "deny"];

type Reason = "answered" | "timeout" | "cancelled";
/** `replied`: a secret request the owner set aside by writing in the chat. */
type Resolution = { choice: string; reason: Reason; values?: Answers | SecretValues; replied?: true };
type Pending = { request: ApprovalRequest; finish: (r: Resolution) => void; timer: NodeJS.Timeout };

type ApprovalInput = Omit<CommandApproval, "kind" | "requestId" | "createdAt"> & {
	/** A scheduled run's card waits until the task comes due again (ms), or the question timeout without one. */
	unattended?: { until?: number };
};
type QuestionInput = Omit<QuestionRequest, "kind" | "requestId" | "createdAt" | "choices" | "toolName" | "description"> & {
	toolName?: string;
	description?: string;
	/** How long it waits; the gateway's question timeout when absent. */
	timeoutMs?: number;
};

type SecretInput = Omit<SecretRequest, "kind" | "requestId" | "createdAt" | "choices"> & { timeoutMs?: number };

export class Approvals {
	private readonly pending = new Map<string, Pending>();
	private readonly hub: Hub;
	private readonly db: AppDb;
	private readonly timeoutMs: number;
	private readonly questionTimeoutMs: () => number;

	constructor(hub: Hub, db: AppDb, timeoutMs: number, questionTimeoutMs: () => number = () => 86_400_000) {
		this.hub = hub;
		this.db = db;
		this.timeoutMs = timeoutMs;
		this.questionTimeoutMs = questionTimeoutMs;
	}

	rules(scope: string): string[] {
		return this.db.all<{ rule: string }>("SELECT rule FROM approval_rules WHERE scope = ?", scope).map((r) => r.rule);
	}

	addRule(scope: string, rule: string): void {
		this.db.run("INSERT OR IGNORE INTO approval_rules (scope, rule, created_at) VALUES (?, ?, ?)", scope, rule, Date.now() / 1000);
	}

	/**
	 * What the owner allowed a profile for the rest of a chat. It is that profile's alone: work handed to another one, or
	 * coming back from it, asks for itself.
	 */
	chatRules(sessionId: string, profile: string): string[] {
		return this.rules(chatScope(sessionId, profile));
	}

	/** Forgets what was allowed in a chat, for every profile (a scheduled task's new run starts without its last one's answers). */
	forget(sessionId: string): void {
		const prefix = chatScope(sessionId, "");
		this.db.run("DELETE FROM approval_rules WHERE substr(scope, 1, ?) = ?", prefix.length, prefix);
	}

	/** Waits for an approval. Rejects never; aborting resolves "deny". */
	ask(input: ApprovalInput, signal: AbortSignal): Promise<Choice> {
		const { unattended, ...rest } = input;
		const request: CommandApproval = { ...rest, kind: "approval", requestId: newId(), createdAt: Date.now() / 1000 };
		const timeoutMs = unattended ? (unattended.until ? Math.max(unattended.until - Date.now(), 1000) : this.questionTimeoutMs()) : this.timeoutMs;
		return this.hold(request, timeoutMs, signal, "deny", (r) => {
			const choice = r.choice as Choice;
			if (choice === "chat") for (const key of request.keys) this.addRule(chatScope(request.sessionId, request.profile), key);
			return choice;
		});
	}

	/** Waits for the owner's answer to a profile's questions. Rejects never; aborting ends it unanswered. */
	question(input: QuestionInput, signal: AbortSignal): Promise<QuestionOutcome> {
		const { timeoutMs, ...rest } = input;
		const request: QuestionRequest = { toolName: "ask", description: rest.caption, ...rest, kind: "question", requestId: newId(), createdAt: Date.now() / 1000, choices: ["answer", "dismiss"] };
		return this.hold(request, timeoutMs ?? this.questionTimeoutMs(), signal, "dismiss", (r): QuestionOutcome => {
			if (r.choice === "answer" && r.values) return { answered: true, values: r.values };
			return { answered: false, reason: r.reason === "answered" ? "dismissed" : r.reason };
		});
	}

	/** Waits for the owner to fill in what a profile asks for. Rejects never; aborting ends it without values. */
	secret(input: SecretInput, signal: AbortSignal): Promise<SecretOutcome> {
		const { timeoutMs, ...rest } = input;
		const request: SecretRequest = { ...rest, kind: "secret", requestId: newId(), createdAt: Date.now() / 1000, choices: ["answer", "dismiss"] };
		return this.hold(request, timeoutMs ?? this.questionTimeoutMs(), signal, "dismiss", (r): SecretOutcome => {
			if (r.choice === "answer" && r.values) return { answered: true, values: r.values as SecretValues };
			return { answered: false, reason: r.replied ? "replied" : r.reason === "answered" ? "dismissed" : r.reason };
		});
	}

	private hold<T>(request: ApprovalRequest, timeoutMs: number, signal: AbortSignal, fallback: string, settle: (r: Resolution) => T): Promise<T> {
		this.audit(request, "asked");
		return new Promise<T>((resolve) => {
			const finish = (r: Resolution) => {
				const p = this.pending.get(request.requestId);
				if (!p) return;
				clearTimeout(p.timer);
				this.pending.delete(request.requestId);
				signal.removeEventListener("abort", onAbort);
				const out = settle(r);
				this.audit(request, `${r.reason}:${r.choice}`);
				this.hub.publish(request.sessionId, { type: "approval.resolved", requestId: request.requestId, choice: r.choice, reason: r.reason });
				resolve(out);
			};
			const onAbort = () => finish({ choice: fallback, reason: "cancelled" });
			const timer = setTimeout(() => finish({ choice: fallback, reason: "timeout" }), timeoutMs);
			this.pending.set(request.requestId, { request, finish, timer });
			if (signal.aborted) return onAbort();
			signal.addEventListener("abort", onAbort, { once: true });
			this.hub.publish(request.sessionId, { type: "approval.requested", request });
		});
	}

	/**
	 * Answer one request; returns false when it is no longer waiting. A question or a secret request takes `answer` with
	 * its values (checked against what it asked; a wrong shape throws a plain error) or `dismiss`; an approval takes a choice.
	 */
	answer(requestId: string, choice: string, values?: unknown): boolean {
		const p = this.pending.get(requestId);
		if (!p) return false;
		const r = p.request;
		if (r.kind === "question") {
			if (choice === "dismiss" || choice === "deny") p.finish({ choice: "dismiss", reason: "answered" });
			else if (choice === "answer") p.finish({ choice: "answer", reason: "answered", values: checkAnswers(r.questions, values) });
			else throw new Error(`A question is answered with "answer" and its values, or "dismiss".`);
			return true;
		}
		if (r.kind === "secret") {
			if (choice === "dismiss" || choice === "deny") p.finish({ choice: "dismiss", reason: "answered" });
			else if (choice === "answer") {
				// A secret the gateway learned while this waited can be part of it, and is then hidden on the card.
				if (!shownAsIs(r.use)) throw new Error("Part of what this is for is hidden now, because the gateway has learned that it is a password or key. To be asked again, say so in the chat; or decline it.");
				const filled = checkSecretValues(r.fields, values);
				// Before anyone gets them, so nothing that is written from here on can carry one.
				for (const f of r.fields) if (f.hidden) registerSecret(filled[f.name]);
				p.finish({ choice: "answer", reason: "answered", values: filled });
			} else throw new Error(`This request is answered with "answer" and what was filled in, or "dismiss".`);
			return true;
		}
		// An answer the card did not offer ("chat" for a deadly command) is no answer: the request goes on waiting.
		if (!(r.choices as readonly string[]).includes(choice)) throw new Error(`This request is answered with one of: ${r.choices.join(", ")}.`);
		p.finish({ choice, reason: "answered" });
		return true;
	}

	/** A message typed in a chat while a question waits there answers the oldest one; returns its id, if any. */
	answerWithReply(sessionId: string, text: string): string | undefined {
		const q = this.pendingFor(sessionId).find((r): r is QuestionRequest => r.kind === "question");
		if (!q || !text.trim()) return undefined;
		this.pending.get(q.requestId)?.finish({ choice: "answer", reason: "answered", values: replyAnswers(q.questions, text) });
		return q.requestId;
	}

	/**
	 * A message typed in a chat never fills in a secret request there: it sets it aside, so the profile gets to the message.
	 */
	setAsideForReply(sessionId: string): void {
		for (const r of this.pendingFor(sessionId)) if (r.kind === "secret") this.pending.get(r.requestId)?.finish({ choice: "dismiss", reason: "answered", replied: true });
	}

	/**
	 * Asks here what another machine asked its owner (an approval, or a profile's question or secret request, checked again here) and
	 * answers what to send back there. `here`: the chat it is asked in and how it reads; `toolCallId` and `callSessionId` when
	 * that chat's turns are the other machine's, so the step that waits is in them.
	 */
	async relay(r: ForwardedRequest, here: { sessionId: string; profile: string; description: string; toolCallId?: string; callSessionId?: string }, signal: AbortSignal): Promise<ForwardedAnswer> {
		if (r.question) {
			const { caption, questions } = checkQuestions(r.question.caption, r.question.questions);
			const o = await this.question({ ...here, toolName: r.toolName, caption, questions }, signal);
			return o.answered ? { choice: "answer", values: o.values } : { choice: "dismiss" };
		}
		if (r.secret) {
			let ask: SecretAsk;
			try {
				ask = checkSecretAsk(r.secret);
			} catch (error) {
				// Not one the owner can be shown as it is: declined, or the other machine would wait for an answer that never comes.
				log.warn("declined another machine's request for a secret", { session: here.sessionId, reason: error instanceof Error ? error.message : String(error) });
				return { choice: "dismiss" };
			}
			const o = await this.secret({ ...ask, ...here, toolName: r.toolName }, signal);
			return o.answered ? { choice: "answer", values: o.values } : { choice: "dismiss" };
		}
		// "Allow for this chat" is kept by the machine that asked, so nothing is stored here.
		const choice = await this.ask({ ...here, toolName: r.toolName, command: r.command, keys: [], choices: r.choices, ...(r.chatLabel ? { chatLabel: r.chatLabel } : {}), ...(r.allowLabel ? { allowLabel: r.allowLabel } : {}) }, signal);
		return { choice };
	}

	/** Every request still waiting, oldest first. */
	allPending(): ApprovalRequest[] {
		return [...this.pending.values()].map((p) => p.request).sort((a, b) => a.createdAt - b.createdAt);
	}

	/** A chat's requests still waiting, oldest first. */
	pendingFor(sessionId: string): ApprovalRequest[] {
		return this.allPending().filter((r) => r.sessionId === sessionId);
	}

	/** Withdraw everything waiting in a session (interrupt): approvals are denied, questions end unanswered. */
	cancelSession(sessionId: string): void {
		for (const p of [...this.pending.values()]) if (p.request.sessionId === sessionId) p.finish({ choice: p.request.kind === "approval" ? "deny" : "dismiss", reason: "cancelled" });
	}

	/** A question's or secret request's audit entry keeps what was asked, never the answers. */
	private audit(r: ApprovalRequest, what: string): void {
		const detail = r.kind === "question" ? { tool: r.toolName, caption: redact(r.caption).slice(0, 200), questions: r.questions.length } : r.kind === "secret" ? { tool: r.toolName, caption: redact(r.caption), fields: r.fields.map((f) => f.name), for: redact(r.use.type === "command" ? r.use.command : r.use.site).slice(0, 500), ...(r.use.type === "space" ? { space: r.use.space } : {}) } : { tool: r.toolName, command: redact(r.command).slice(0, 500), keys: r.keys };
		this.db.run("INSERT INTO audit (at, profile, session_id, kind, detail) VALUES (?, ?, ?, ?, ?)", Date.now() / 1000, r.profile, r.sessionId, `${r.kind}.${what}`, JSON.stringify(detail));
	}
}

const newId = () => randomUUID().slice(0, 12);
const chatScope = (sessionId: string, profile: string) => `session:${sessionId}:${profile}`;

/** An approval description that says which machine the request came from (once; a prefix already there is kept). */
export function fromMachine(machine: string, description: string): string {
	const prefix = `from ${machine}: `;
	return description.startsWith(prefix) ? description : prefix + description;
}
