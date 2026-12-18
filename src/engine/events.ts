// The engine's event stream of one conversation, derived from Pi Durable's conversation view. Durable 1.5 dropped its
// own event stream (`watchEvents()`) for state: a synchronous observer (`Harness.observeConversation()`) is advanced
// once per commit with the view before and after it. This turns each commit into the few events core/live.ts reads,
// in the order the old stream had (adapted from Pi Durable 1.2.0's `harness/events.ts`, MIT), and hands the batches
// to an async listener one at a time, in commit order. Only model-issued tool calls are reported; nested ones are not.
import type { Op } from "@earendil-works/chord/delta";
import type { CompactionReason, ConversationView, EntryRecord, InboxState, LiveState, ToolSlot } from "@earendil-works/pi-durable";

type Message = Record<string, unknown> & { role?: string };

export type SnapshotEvent = {
	type: "snapshot";
	entries: readonly EntryRecord[];
	run?: { inputs: readonly number[] };
	generation?: { message?: Message };
};

export type AgentEvent =
	| SnapshotEvent
	| { type: "run_start"; inputs: readonly number[] }
	/** The run's inputs settled: it answered (its after-run tasks may still be going) or ended without an answer. */
	| { type: "run_end"; inputs: readonly number[] }
	/** A streamed answer began: the first partial of an assistant message. */
	| { type: "message_start"; message: Message }
	/** The streamed answer as it stands now. */
	| { type: "message_update"; message: Message }
	/** An entry with a model message was appended to the transcript. */
	| { type: "message_end"; entry: EntryRecord }
	| { type: "tool_execution_start"; toolCallId: string; toolName: string }
	| { type: "tool_execution_update"; toolCallId: string; toolName: string; append: string }
	/** `entry` is the result; absent when the call faulted or its run ended first. */
	| { type: "tool_execution_end"; toolCallId: string; toolName: string; entry?: EntryRecord }
	| { type: "usage_changed" }
	/** A model call failed and Durable will try it again at `at` (epoch ms); `attempt` is the one that failed. */
	| { type: "generation_retry"; attempt: number; at: number; error: string }
	| { type: "compaction_start"; taskId: number; trigger: CompactionReason }
	/** `placed`: the compaction made a summary (appended, or queued to be placed at the next boundary). */
	| { type: "compaction_end"; taskId: number; trigger: CompactionReason; error?: string; placed: boolean };

const live = (view: ConversationView) => (view.docs["pi.live"] ?? {}) as LiveState;
const inbox = (view: ConversationView) => view.docs["pi.inbox"] as InboxState | undefined;
const messageOf = (entry: EntryRecord) => entry.model?.[0] as Message | undefined;
/** A run is named by its first input; one whose inputs settled (`[]`, running only after-run tasks) has answered. */
const runKey = (view: ConversationView) => live(view).run?.inputs[0];

export function snapshotOf(view: ConversationView, entries: readonly EntryRecord[] = view.entries): SnapshotEvent {
	const now = live(view);
	return {
		type: "snapshot",
		entries,
		...(now.run === undefined || now.run.inputs.length === 0 ? {} : { run: { inputs: now.run.inputs as number[] } }),
		...(now.generation === undefined ? {} : { generation: { message: now.generation.message as Message | undefined } }),
	};
}

/** Every event one commit causes. `seen` is the newest entry id already reported; returns the new one. */
export function translate(before: ConversationView, after: ConversationView, ops: readonly Op[], seen: number): { events: AgentEvent[]; seen: number } {
	const was = live(before);
	const now = live(after);
	const appended = after.entries.filter((e) => (e.id as number) > seen);
	const newest = appended.reduce((n, e) => Math.max(n, e.id as number), seen);
	const events: AgentEvent[] = [];

	const slotsBefore = new Map((was.tools ?? []).map((slot) => [slot.callId, slot]));
	const slots = now.tools ?? [];
	for (const slot of slots) {
		if (slot.status === "running" && slotsBefore.get(slot.callId)?.status !== "running") events.push({ type: "tool_execution_start", ...callOf(slot) });
	}
	for (const [index, slot] of slots.entries()) {
		const previous = slotsBefore.get(slot.callId);
		if (slot.status !== "running" || previous?.status !== "running") continue;
		const append = appendedOutput(previous.output ?? "", slot.output ?? "", ops, index);
		if (append) events.push({ type: "tool_execution_update", ...callOf(slot), append });
	}

	// Tools that end here: a slot that becomes done, one created done (a call not offered), or an unfinished one
	// that leaves because its run ended. A tool's end directly precedes its result's entry.
	const ends: { slot: ToolSlot; entry: EntryRecord | undefined }[] = [];
	const resultFor = (callId: string, entryId: number | undefined) =>
		after.entries.find((e) => (entryId !== undefined ? (e.id as number) === entryId : messageOf(e)?.role === "toolResult" && messageOf(e)?.toolCallId === callId));
	for (const previous of slotsBefore.values()) {
		if (previous.status === "done") continue;
		const slot = slots.find((s) => s.callId === previous.callId);
		if (slot?.status === "done") ends.push({ slot, entry: slot.entry === undefined ? undefined : resultFor(slot.callId, slot.entry as number) });
		else if (slot === undefined) ends.push({ slot: previous, entry: resultFor(previous.callId, undefined) });
	}
	for (const slot of slots) {
		if (slot.status === "done" && !slotsBefore.has(slot.callId)) ends.push({ slot, entry: slot.entry === undefined ? undefined : resultFor(slot.callId, slot.entry as number) });
	}
	const endEvent = (end: (typeof ends)[number]): AgentEvent => ({ type: "tool_execution_end", ...callOf(end.slot), ...(end.entry ? { entry: end.entry } : {}) });

	let assistantAppended = false;
	for (const entry of appended) {
		for (const end of ends) if (end.entry === entry) events.push(endEvent(end));
		const message = messageOf(entry);
		if (!message) continue;
		if (message.role === "assistant") assistantAppended = true;
		events.push({ type: "message_end", entry });
	}
	for (const end of ends) if (!end.entry || !appended.includes(end.entry)) events.push(endEvent(end));

	// The streamed answer, after the entries: a commit may end one message and start the next.
	const partialBefore = was.generation?.message;
	const partial = now.generation?.message as Message | undefined;
	if (partial !== undefined && (partialBefore === undefined || assistantAppended)) events.push({ type: "message_start", message: partial });
	else if (partial !== undefined && partial !== partialBefore) events.push({ type: "message_update", message: partial });

	const retry = now.generation?.retry;
	if (retry !== undefined && (retry.at !== was.generation?.retry?.at || now.generation!.attempt !== was.generation?.attempt)) {
		events.push({ type: "generation_retry", attempt: now.generation!.attempt, at: retry.at, error: retry.error });
	}

	const compactionsBefore = was.compactions ?? [];
	const compactions = now.compactions ?? [];
	for (const { taskId, trigger } of compactionsBefore) {
		if (compactions.some((c) => c.taskId === taskId)) continue;
		const error = now.compactionFailure?.taskId === taskId ? now.compactionFailure.error : undefined;
		// Durable places the summary in the commit that ends the compaction, or queues it for the next boundary.
		const placed =
			appended.some((e) => e.kind === "pi.compaction") || (inbox(after)?.items ?? []).some((i) => i.mode === "write" && i.entry.kind === "pi.compaction" && !inbox(before)?.items.some((b) => b.id === i.id));
		events.push({ type: "compaction_end", taskId: taskId as number, trigger, ...(error === undefined ? {} : { error }), placed });
	}
	const keyBefore = runKey(before);
	const key = runKey(after);
	if (keyBefore !== undefined && key !== keyBefore) events.push({ type: "run_end", inputs: was.run!.inputs as number[] });
	if (JSON.stringify(after.docs["pi.usage"]) !== JSON.stringify(before.docs["pi.usage"])) events.push({ type: "usage_changed" });
	for (const { taskId, trigger } of compactions) {
		if (!compactionsBefore.some((c) => c.taskId === taskId)) events.push({ type: "compaction_start", taskId: taskId as number, trigger });
	}
	if (key !== undefined && key !== keyBefore) events.push({ type: "run_start", inputs: now.run!.inputs as number[] });
	return { events, seen: newest };
}

function callOf(slot: ToolSlot) {
	return { toolCallId: slot.callId, toolName: slot.name };
}

/**
 * Text appended to the running output of the slot at `index`: what follows the old output, or, when the retained
 * window dropped text from its front, the commit's append operations on it.
 */
function appendedOutput(before: string, after: string, ops: readonly Op[], index: number): string {
	if (after.startsWith(before)) return after.slice(before.length);
	const at = ["docs", "pi.live", "tools", index, "output"];
	let append = "";
	for (const op of ops) {
		const path = op[1] as readonly (string | number)[];
		if (op[0] === "a" && at.length === path.length && at.every((segment, i) => path[i] === segment)) append += op[2] as string;
	}
	return append;
}

/** Delivers event batches to an async listener one at a time, in order; a listener's failure goes to `onError`. */
export class EventQueue {
	private chain: Promise<void> = Promise.resolve();
	private stopped = false;
	private readonly listener: (events: readonly AgentEvent[]) => void | Promise<void>;
	private readonly onError: (error: unknown) => void;

	constructor(listener: (events: readonly AgentEvent[]) => void | Promise<void>, onError: (error: unknown) => void) {
		this.listener = listener;
		this.onError = onError;
	}

	push(events: readonly AgentEvent[]): void {
		if (this.stopped || events.length === 0) return;
		this.chain = this.chain.then(async () => {
			if (this.stopped) return;
			try {
				await this.listener(events);
			} catch (error) {
				this.onError(error);
			}
		});
	}

	/** No batch is delivered after this resolves. */
	async stop(): Promise<void> {
		this.stopped = true;
		await this.chain;
	}
}
