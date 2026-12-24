// Agent-to-agent delegation. `delegate` asks another profile to do a task in a child conversation that is
// configured as that profile (its model, tools, instructions) and listed as one of its sessions.
//  - wait: true  → the child is owned by this tool call (Pi Durable foreground subagent pattern); the
//                  answer is the tool result. Replay-safe: a rerun after a crash finds the same child and
//                  the same submission (request id), so the task is not sent twice.
//  - wait: false → the child is owned by a background anchor task; a durable reporter task waits for the
//                  answer and posts it back into the caller's conversation as a follow-up message.
//                  For a profile on another machine the reporter talks to that machine (remoteReporter).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Type } from "typebox";
import {
	type AgentChange,
	type ConversationId,
	configure,
	defineExtension,
	defineTask,
	defineTool,
	type Extension,
	type ToolExecutionApi,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ApprovalMode } from "../config.ts";
import type { Engine } from "../engine/engine.ts";
import { type Approvals, fromMachine } from "../core/approvals.ts";
import type { Profile, Profiles } from "../core/profiles.ts";
import { type ChatScope, chatScope, type Sessions, type SessionRow } from "../core/sessions.ts";
import { type MessageFrom, userEntry } from "../core/turns.ts";
import type { Members } from "../federation/members.ts";
import { createPeerSession, type PeerTarget, runOnPeer, stopOnPeer } from "../remote/peer.ts";

export type DelegateDeps = {
	engine: () => Engine;
	sessions: () => Sessions;
	profiles: () => Profiles;
	agentFor: (profile: Profile, scope?: ChatScope) => AgentChange;
	maxDepth: number;
	approvals: () => Approvals;
	/** The root chat a session's approvals are asked in. */
	attentionSession: (sessionId: string) => string;
	members: () => Members;
	/** The mode work in a session runs in here (src/agent/extensions.ts workMode); it travels to other machines. */
	workMode: (sessionId: string) => ApprovalMode;
	/** Tells the caller's chat that a task handed over in the background was stopped (a notice naming the call). */
	stopped: (conversationId: number, text: string, call: string) => Promise<void>;
};

/** A quick chat's options, which work it delegates keeps (on this machine and on others). */
type Quick = { ephemeral?: boolean; context?: boolean };

function quickOf(row: SessionRow): Quick {
	return { ...(row.ephemeral ? { ephemeral: true } : {}), ...(row.context ? {} : { context: false }) };
}

/** Where a network member's profile is reached: its machine, over the pair secret's encrypted link. */
function peerTarget(deps: DelegateDeps, target: Profile, mode?: ApprovalMode, quick: Quick = {}): PeerTarget {
	if (!target.remote) throw new Error(`${target.name} is not on another machine`);
	const t = deps.members().target(target.remote.nodeId);
	if (!t) throw new Error(`${target.remote.node} is no longer a member of the network`);
	return { ...t, profile: target.remote.profile, ...(mode ? { mode } : {}), ...quick };
}

/**
 * Whether this call was stopped, rather than cut short by the gateway closing: both abort its signal, but a call that
 * is only cut short runs again after the restart and goes on waiting for the same work.
 */
async function wasStopped(api: ToolExecutionApi): Promise<boolean> {
	return (await api.getTask(api.taskId, BACKGROUND_CONTEXT).catch(() => undefined))?.abortRequested === true;
}

/** What a delegated task came to: the profile's answer, or why it could not finish. */
type Report = { text: string; failed?: true };

/**
 * The message that posts a report into the caller's chat. The model reads a bracketed line naming the profile and
 * the task before the text (tools/memory.ts and agent/extensions.ts recognise it as not the owner's); the chat shows
 * the text alone, marked as the profile's (`user.from`).
 */
function reportInput(profile: string, task: string, call: string | undefined, report: Report | string, requestId: string) {
	// A report decided before reports carried their outcome is the whole message already.
	const r: Report = typeof report === "string" ? { text: report } : report;
	const header = typeof report === "string" ? "" : r.failed ? `[${profile} could not finish the delegated task: "${task.slice(0, 200)}"]\n\n` : `[Result from profile "${profile}" for the task you delegated: "${task.slice(0, 200)}"]\n\n`;
	const from: MessageFrom = { kind: "delegate", profile, task: task.slice(0, 1000), ...(call ? { call } : {}), ...(r.failed ? { failed: true as const } : {}) };
	return { type: "input", content: header + r.text, whenBusy: "followUp", requestId, entry: userEntry({ from, header }) } as const;
}

const failure = (error: unknown): Report => ({ text: error instanceof Error ? error.message : String(error), failed: true });

/** A task ended without an answer (Stop, or its profile's chat was stopped): the caller's chat says so. */
async function noteStopped(deps: DelegateDeps, conversationId: number, input: { profile: string; call?: string }): Promise<void> {
	if (!input.call) return;
	const name = deps.profiles().get(input.profile)?.displayName ?? input.profile;
	await deps.stopped(conversationId, `Stopped the task handed to ${name}.`, input.call).catch(() => undefined);
}

function depth(sessions: Sessions, sessionId: string): number {
	let d = 0;
	let row = sessions.get(sessionId);
	while (row?.parent_id && d < 20) {
		d++;
		row = sessions.get(row.parent_id);
	}
	return d;
}

const Anchor = defineTask<null, { phase: "done" }, null>({
	name: "nh.delegate-anchor",
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: (_t, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx),
	},
	abort: (_t, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

const REPORTER = "nh.delegate-reporter";
const REMOTE_REPORTER = "nh.delegate-remote";

/** `call`: the `delegate` call that handed the task over (absent for tasks handed over before reports named it). */
type ReporterInput = { profile: string; childId: number; task: string; call?: string };
type ReporterState = { phase: "deliver" } | { phase: "report"; report?: Report | string };

const reporter = (deps: DelegateDeps) => defineTask<ReporterInput, ReporterState, null>({
	name: REPORTER,
	version: 1,
	initial: () => ({ phase: "deliver" }),
	phases: {
		deliver: async (task, runtime, ctx) => {
			const child = (await runtime.conversation(task.input.childId as ConversationId, ctx))!;
			const sub = await child.submit({ type: "input", content: task.input.task, requestId: `delegate:${task.id}` }, ctx);
			const settled = await sub.wait(ctx);
			let report: Report | undefined;
			if (settled.status === "unanswered") report = settled.reason === "aborted" ? undefined : failure(settled.reason);
			else if (settled.type === "input") report = { text: await deps.sessions().answerFor(task.input.childId, settled.answer as number) };
			await runtime.commit(() => ({ status: "running", checkpoint: { phase: "report", report } }), ctx);
		},
		report: async (task, runtime, ctx) => {
			const report = task.state.checkpoint.report;
			if (report !== undefined) {
				const caller = (await runtime.conversation(runtime.conversationId, ctx))!;
				await caller.submit(reportInput(task.input.profile, task.input.task, task.input.call, report, `delegate-report:${task.id}`), ctx);
			} else {
				await noteStopped(deps, runtime.conversationId as number, task.input);
			}
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
		},
	},
	abort: async (task, runtime, ctx) => {
		await noteStopped(deps, runtime.conversationId as number, task.input);
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
	},
});

/** `mode`: the mode the work ran in here when it was handed over, which travels with it. */
type RemoteInput = { profile: string; task: string; key: string; attention: string; call?: string; mode?: ApprovalMode } & Quick;
type RemoteState = { phase: "start" } | { phase: "wait"; sessionId: string } | { phase: "report"; report: Report | string };

/**
 * wait: false for a profile on another machine. A background task (owned by the caller's conversation)
 * starts a chat there, records its id, then submits the task under a fixed key and waits for the answer,
 * reconnecting as needed; after a restart it resumes that same chat and the key keeps the task from being
 * sent twice. The answer, or why there is none, is posted back into the caller's chat.
 */
function remoteReporter(deps: DelegateDeps) {
	return defineTask<RemoteInput, RemoteState, null>({
		name: REMOTE_REPORTER,
		version: 1,
		initial: () => ({ phase: "start" }),
		phases: {
			start: async (task, runtime, ctx) => {
				let next: RemoteState;
				try {
					const target = deps.profiles().get(task.input.profile);
					if (!target?.isPeer) throw new Error(`${task.input.profile} is no longer in the network`);
					next = { phase: "wait", sessionId: await createPeerSession(peerTarget(deps, target, task.input.mode, { ephemeral: task.input.ephemeral, context: task.input.context })) };
				} catch (error) {
					next = { phase: "report", report: failure(error) };
				}
				await runtime.commit(() => ({ status: "running", checkpoint: next }), ctx);
			},
			wait: async (task, runtime, ctx) => {
				const { profile, attention } = task.input;
				const checkpoint = task.state.checkpoint as Extract<RemoteState, { phase: "wait" }>;
				let report: Report;
				try {
					const target = deps.profiles().get(profile);
					if (!target?.isPeer) throw new Error(`${profile} is no longer in the network`);
					const machine = target.remote?.node ?? "another machine";
					const r = await runOnPeer(peerTarget(deps, target, task.input.mode, { ephemeral: task.input.ephemeral, context: task.input.context }), task.input.task, {
						key: task.input.key,
						sessionId: checkpoint.sessionId,
						onApproval: (p) =>
							deps.approvals().relay(
								p,
								{
									sessionId: attention,
									profile,
									description: `${fromMachine(machine, p.description)} (asked by ${target.displayName} on another machine, for a task running in the background)`,
								},
								ctx.abortSignal ?? new AbortController().signal,
							),
						signal: ctx.abortSignal,
						timeoutMs: 24 * 3600_000,
						maxAttempts: 1000,
					});
					report = { text: r.text };
				} catch (error) {
					if (ctx.abortSignal?.aborted) throw error;
					report = failure(error);
				}
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "report", report } }), ctx);
			},
			report: async (task, runtime, ctx) => {
				const checkpoint = task.state.checkpoint as Extract<RemoteState, { phase: "report" }>;
				const caller = (await runtime.conversation(runtime.conversationId, ctx))!;
				await caller.submit(reportInput(task.input.profile, task.input.task, task.input.call, checkpoint.report, `delegate-report:${task.id}`), ctx);
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
			},
		},
		abort: async (task, runtime, ctx) => {
			// Stopped while the other machine works on it: stop it there too.
			const checkpoint = task.state.checkpoint;
			const target = deps.profiles().get(task.input.profile);
			if (checkpoint.phase === "wait" && target?.isPeer) {
				stopOnPeer(peerTarget(deps, target), checkpoint.sessionId);
			}
			await noteStopped(deps, runtime.conversationId as number, task.input);
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
		},
	});
}

/** What the calling profile reads when the owner stopped the one task it was waiting for: its own run goes on. */
const ownerStopped = (name: string) => new Error(`The owner stopped this task before ${name} finished it. Don't hand it over again unless they ask; go on without it.`);

export type Delegation = {
	extension: Extension;
	tools: ToolRegistration[];
	/** Stops one task a chat handed over, by its `delegate` call, and nothing else in the chat; false when it is not being worked on. */
	stopTask: (conversationId: number, call: string) => Promise<boolean>;
};

export function delegateExtension(deps: DelegateDeps): Delegation {
	/** How to stop each task a call is waiting for now. A call that runs again after a restart is entered again. */
	const waiting = new Map<string, () => void>();
	const keyOf = (conversationId: number, call: string) => `${conversationId} ${call}`;
	const stopTask = async (conversationId: number, call: string): Promise<boolean> => {
		const stop = waiting.get(keyOf(conversationId, call));
		if (stop) {
			stop();
			return true;
		}
		const find = async (kind: string) => (await deps.engine().liveTasks(kind)).find((t) => t.conversationId === conversationId && (t.input as { call?: string }).call === call);
		const remote = await find(REMOTE_REPORTER);
		if (remote) {
			await deps.engine().abortTask(remote.id);
			return true;
		}
		// Here the work is the other profile's chat: once that is stopped, the reporter says so in the caller's.
		const child = deps.sessions().byConversation(((await find(REPORTER))?.input as ReporterInput | undefined)?.childId ?? -1);
		return child ? deps.sessions().interrupt(child.id) : false;
	};
	const RemoteReporter = remoteReporter(deps);
	const Reporter = reporter(deps);
	const tool = defineTool({
		name: "delegate",
		description:
			"Ask another profile to do a task and get its result. The other profile works with its own tools, model and memory. " +
			"wait: true (default) returns its answer as this tool's result; wait: false returns at once and its answer " +
			"arrives later as a new message in this chat.",
		parameters: Type.Object({
			profile: Type.String({ description: "Name of the profile to ask (see the profiles list in your instructions)" }),
			task: Type.String({ description: "A self-contained description of the task, with everything the other profile needs" }),
			wait: Type.Optional(Type.Boolean()),
		}),
		replay: "safe",
		execute: async (args, api, ctx) => {
			const sessions = deps.sessions();
			const caller = sessions.byConversation(api.conversationId as number);
			// A private profile answers as if it did not exist, so its name is not revealed.
			const target = deps.profiles().get(args.profile);
			if (!caller) throw new Error("this conversation is not a known session");
			if (!target || (target.audience === "me" && target.name !== caller.profile)) {
				const known = deps.profiles().list().filter((b) => b.audience !== "me").map((b) => b.name);
				throw new Error(`there is no profile named "${args.profile}"; known profiles: ${known.join(", ")}`);
			}
			if (target.name === caller.profile) throw new Error("delegate to a different profile; you can do your own work directly");
			if (depth(sessions, caller.id) >= deps.maxDepth) throw new Error(`delegation depth limit (${deps.maxDepth}) reached`);
			if (target.isPeer && args.wait === false) {
				const attention = deps.attentionSession(caller.id);
				await api.commit(async (tx) => {
					await tx.createTask(RemoteReporter, { profile: target.name, task: args.task, key: `delegate:${api.taskId}`, attention, call: api.callId, mode: deps.workMode(caller.id), ...quickOf(caller) }, { ownership: { kind: "conversation" }, background: true });
				}, ctx);
				await api.details({ peer: target.name, background: true }, ctx);
				return { output: [{ type: "text", text: `Delegated to ${target.name} on another machine. Its answer will arrive as a new message.` }] };
			}
			if (target.isPeer) {
				const where = peerTarget(deps, target, deps.workMode(caller.id), quickOf(caller));
				const machine = target.remote?.node ?? "another machine";
				// The remote session survives a rerun of this call (memo), and the submission key deduplicates it there.
				let session = await api.memo<string>("peer-session", ctx);
				const attention = deps.attentionSession(caller.id);
				const stopping = new AbortController();
				const waits = keyOf(api.conversationId as number, api.callId);
				waiting.set(waits, () => stopping.abort());
				const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, stopping.signal]) : stopping.signal;
				const r = await runOnPeer(where, args.task, {
					key: `delegate:${api.taskId}`,
					sessionId: session,
					failFast: target.remote ? `${target.remote.node} is offline (its profiles cannot be reached right now)` : undefined,
					onSession: async (id) => void (session = await api.memo("peer-session", id, ctx)),
					onApproval: (p) =>
						deps.approvals().relay(
							p,
							{
								sessionId: attention,
								profile: target.name,
								description: `${fromMachine(machine, p.description)} (asked by ${target.displayName} on another machine)`,
							},
							signal,
						),
					signal,
				})
					.catch(async (error: unknown) => {
						// Stopped while the other machine works on it: stop it there too.
						const cut = ctx.abortSignal?.aborted === true;
						if (session && (cut ? await wasStopped(api) : stopping.signal.aborted)) stopOnPeer(where, session);
						if (cut || !stopping.signal.aborted) throw error;
						await noteStopped(deps, api.conversationId as number, { profile: target.name, call: api.callId });
						throw ownerStopped(target.displayName);
					})
					.finally(() => waiting.delete(waits));
				await api.details({ peer: target.name, remoteSession: r.sessionId }, ctx);
				return { output: [{ type: "text", text: `${target.name} answered (on ${machine}, session ${r.sessionId}):\n\n${r.text}` }] };
			}
			// Work a quick chat hands over is not kept either, and gets no more of the owner's memory than the chat.
			const scope = chatScope(caller);
			const change = deps.agentFor(target, { ...scope, project: false });
			const childRow = { kind: "delegate", parentId: caller.id, source: "delegate", ephemeral: scope.ephemeral, context: scope.context } as const;
			const title = `From ${caller.profile}: ${args.task.replace(/\s+/g, " ").slice(0, 60)}`;

			if (args.wait === false) {
				const childId = await api.commit(async (tx) => {
					const background = { ownership: { kind: "conversation" }, background: true } as const;
					const anchor = await tx.createTask(Anchor, null, background);
					const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
					await configure(tx, child.id, change);
					await tx.createTask(Reporter, { profile: target.name, childId: child.id as number, task: args.task, call: api.callId }, background);
					return child.id as number;
				}, ctx);
				const row = sessions.register(childId, target.name, { ...childRow, title });
				await sessions.live(row.id);
				await api.details({ sessionId: row.id, profile: target.name }, ctx);
				return { output: [{ type: "text", text: `Delegated to ${target.name} (session ${row.id}). Its answer will arrive as a new message.` }] };
			}

			const childId = await api.commit(async (tx) => {
				const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
				if (existing !== undefined) return existing.id as number;
				const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
				await configure(tx, created.id, change);
				return created.id as number;
			}, ctx);
			const row = sessions.register(childId, target.name, { ...childRow, title });
			await sessions.live(row.id);
			await api.details({ sessionId: row.id, profile: target.name }, ctx);
			const child = (await api.conversation(childId as ConversationId, ctx))!;
			const sub = await child.submit({ type: "input", content: args.task, requestId: `delegate:${api.taskId}` }, ctx);
			const waits = keyOf(api.conversationId as number, api.callId);
			waiting.set(waits, () => void sessions.interrupt(row.id).catch(() => undefined));
			const settled = await sub.wait(ctx).finally(() => waiting.delete(waits));
			if (settled.status === "unanswered" && settled.reason === "aborted") {
				await noteStopped(deps, api.conversationId as number, { profile: target.name, call: api.callId });
				throw ownerStopped(target.displayName);
			}
			if (settled.status === "unanswered") throw new Error(`${target.name} did not finish: ${settled.reason}`);
			if (settled.type !== "input") throw new Error("unexpected settlement");
			return { output: [{ type: "text", text: `${target.name} answered (session ${row.id}):\n\n${await sessions.answerFor(childId, settled.answer as number)}` }] };
		},
	});
	return {
		extension: defineExtension({ name: "delegation", tasks: [Anchor, Reporter, RemoteReporter] }),
		tools: [tool as ToolRegistration],
		stopTask,
	};
}
