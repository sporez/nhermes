// wake_me / wake_cancel: a profile asks to be woken later in the same chat instead of waiting in a shell. The call
// returns at once; a durable background task owned by the chat's conversation sleeps until the time and then
// posts a follow-up message into the chat, so the profile picks up where it left off with its whole context. The
// task survives a restart, and Stop on the chat aborts it with the chat's other background work.
// Limits keep an unattended profile from polling forever: a wake-up is between MIN_S and MAX_S away, a chat holds
// at most MAX_PENDING, and a profile woken MAX_CHAIN times in a row without a word from the owner cannot set another.
import { Type } from "typebox";
import { defineExtension, defineTask, defineTool, type EntryRecord, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Feature, LateServices } from "../app.ts";
import { parseDuration, parseLocal } from "../core/schedule.ts";
import { type MessageFrom, REQUESTED_USER, type UserEntryData, userEntry } from "../core/turns.ts";
import type { WakeUps } from "../core/wakeups.ts";
import type { Engine } from "../engine/engine.ts";
import { localTime } from "./schedule.ts";

export const WAKE_LIMITS = { MIN_S: 10, MAX_S: 24 * 3600, MAX_PENDING: 5, MAX_CHAIN: 20 };

type WakeInput = { sessionId: string; at: number; note: string; setAt: number; timezone: string };

export type WakeDeps = {
	wakeUps: () => WakeUps;
	/** The clock wake-up times are set from (tests move it). Epoch milliseconds. */
	now?: () => number;
};

/** The message a wake-up posts: the bracketed line the model reads, then the profile's own note. */
function wakeInput(id: string, input: WakeInput) {
	const header = `[Wake-up you set at ${localTime(input.setAt / 1000, input.timezone)}. Nobody may be watching: if the owner needs to know something now, use notify.]\n\n`;
	const from: MessageFrom = { kind: "wake", id, note: input.note, setAt: input.setAt };
	return { type: "input", content: header + input.note, whenBusy: "followUp", requestId: `wake:${id}`, entry: userEntry({ from, header }) } as const;
}

/** How many times in a row the chat's profile was woken since the owner last wrote. */
export function wokenInARow(entries: readonly EntryRecord[]): number {
	let n = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i]!;
		// A compaction's summary is kept as a user message too.
		if (e.kind === "pi.compaction" || (e.model?.[0] as { role?: string } | undefined)?.role !== "user") continue;
		const from = e.kind === REQUESTED_USER ? (e.data as UserEntryData | undefined)?.from : undefined;
		if (!from) break;
		if (from.kind === "wake") n++;
	}
	return n;
}

const WAKE_TASK = "nh.wake";

/** Lists the wake-ups still sleeping from before a restart: a sleeping task runs nothing until its time comes. */
export async function restoreWakeUps(engine: Engine, wakeUps: WakeUps): Promise<void> {
	for (const task of await engine.liveTasks(WAKE_TASK)) {
		const { sessionId, at, note, setAt } = task.input as WakeInput;
		wakeUps.add({ id: String(task.id), sessionId, at, note, setAt });
	}
}

export function wakeFeature(late: LateServices, deps: WakeDeps): Feature {
	const now = deps.now ?? Date.now;
	// A wake-up sleeps in `sleep` until its time, then `fire` posts the note. A task stored mid-sleep by an older
	// version, which slept inside the phase, reruns `sleep` and goes to sleep again.
	const Wake = defineTask<WakeInput, { phase: "sleep" } | { phase: "fire" }, null>({
		name: WAKE_TASK,
		version: 1,
		initial: () => ({ phase: "sleep" }),
		phases: {
			sleep: async (task, runtime, ctx) => {
				const { sessionId, at, note, setAt } = task.input;
				deps.wakeUps().add({ id: String(task.id), sessionId, at, note, setAt });
				await runtime.sleepUntil(at, { phase: "fire" }, ctx);
			},
			fire: async (task, runtime, ctx) => {
				const id = String(task.id);
				deps.wakeUps().remove(id);
				const row = late.sessions().get(task.input.sessionId);
				// A chat deleted meanwhile is not woken: nobody could see the run.
				if (row && !row.deleted) {
					await late.sessions().live(row.id);
					const chat = (await runtime.conversation(runtime.conversationId, ctx))!;
					await chat.submit(wakeInput(id, task.input), ctx);
				}
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
			},
		},
		abort: async (task, runtime, ctx) => {
			deps.wakeUps().remove(String(task.id));
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
		},
	});

	const wakeMe = defineTool({
		name: "wake_me",
		description:
			"Be woken later in this chat, instead of waiting with sleep in a shell. Give `in` (\"90s\", \"10m\", \"2h\", \"1h 30m\") or `at` " +
			"(an ISO date-time like 2026-10-15T09:00, in the owner's time zone unless it has an offset). This call returns at once: " +
			"end your reply, and your `note` arrives as a new message at that time, with this chat's history. Write the note for " +
			`yourself: what to check and what to do next. Between ${WAKE_LIMITS.MIN_S} seconds and 24 hours away; for anything ` +
			"later or repeating, use schedule_create. The owner can see and cancel it; Stop cancels it too.",
		parameters: Type.Object({
			in: Type.Optional(Type.String({ description: "How long from now" })),
			at: Type.Optional(Type.String({ description: "When, as an ISO date-time" })),
			note: Type.String({ description: "What you will do when woken" }),
		}),
		execute: async (args, api, ctx) => {
			const sessions = late.sessions();
			const row = sessions.byConversation(api.conversationId as number);
			if (!row || row.kind !== "chat") throw new Error("wake_me works only in a chat with the owner; in a scheduled task, use schedule_create");
			const timezone = late.config.timezone;
			const setAt = now();
			let at: number;
			if (args.in !== undefined && args.at !== undefined) throw new Error("give in or at, not both");
			if (args.in !== undefined) {
				const s = parseDuration(args.in);
				if (s === undefined) throw new Error(`cannot read "${args.in}" as a length of time; use something like "90s", "10m" or "1h 30m"`);
				at = setAt + s * 1000;
			} else if (args.at !== undefined) {
				at = parseLocal(args.at.trim(), timezone);
				if (Number.isNaN(at)) throw new Error(`cannot read the time "${args.at}"; use an ISO date-time like 2026-10-15T09:00`);
			} else throw new Error("give in (how long from now) or at (when)");
			const note = args.note.trim();
			if (!note) throw new Error("note is empty: say what you will do when woken");
			if (at - setAt < WAKE_LIMITS.MIN_S * 1000) throw new Error(`that is less than ${WAKE_LIMITS.MIN_S} seconds away; just carry on now`);
			if (at - setAt > WAKE_LIMITS.MAX_S * 1000) throw new Error("that is more than 24 hours away; use schedule_create for a later time");
			const pending = deps.wakeUps().list(row.id);
			if (pending.length >= WAKE_LIMITS.MAX_PENDING) throw new Error(`this chat already has ${pending.length} wake-ups set (${pending.map((w) => w.id).join(", ")}); cancel one with wake_cancel first`);
			const woken = wokenInARow(await sessions.entriesOf(row.conversation_id));
			if (woken >= WAKE_LIMITS.MAX_CHAIN) throw new Error(`you were woken ${woken} times in a row without the owner writing; stop and tell the owner where things stand instead`);
			const input: WakeInput = { sessionId: row.id, at, note: note.slice(0, 2000), setAt, timezone };
			const id = await api.commit((tx) => tx.createTask(Wake, input, { ownership: { kind: "conversation" }, background: true }), ctx);
			return { output: [{ type: "text", text: `Wake-up ${String(id)} set for ${localTime(at / 1000, timezone)}. End your reply now; the note arrives then as a new message.` }] };
		},
	});

	const wakeCancel = defineTool({
		name: "wake_cancel",
		description: "Cancel a wake-up you set in this chat with wake_me, by its id; without an id, cancel all of this chat's.",
		parameters: Type.Object({ id: Type.Optional(Type.String()) }),
		execute: async (args, api) => {
			const row = late.sessions().byConversation(api.conversationId as number);
			if (!row) throw new Error("this conversation is not a known chat");
			const pending = deps.wakeUps().list(row.id).filter((w) => args.id === undefined || w.id === args.id);
			if (pending.length === 0) return { output: [{ type: "text", text: args.id === undefined ? "No wake-ups are set in this chat." : `No wake-up ${args.id} is set in this chat.` }] };
			for (const w of pending) await deps.wakeUps().cancel(row.id, w.id);
			return { output: [{ type: "text", text: `Cancelled ${pending.map((w) => w.id).join(", ")}.` }] };
		},
	});

	return {
		groups: new Map([["schedule", [wakeMe, wakeCancel] as ToolRegistration[]]]),
		extensions: [defineExtension({ name: "wake", tasks: [Wake] })],
	};
}
