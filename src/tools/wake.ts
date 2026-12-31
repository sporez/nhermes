// wake_me / wake_cancel: a profile asks to be woken later in the same chat instead of waiting in a shell. The call
// returns at once; a durable background task owned by the chat's conversation sleeps until the time and then
// posts a follow-up message into the chat, so the profile picks up where it left off with its whole context. The
// task survives a restart, and Stop on the chat aborts it with the chat's other background work.
// With `on`, it also waits for an MCP server's event (tools/wake-watch.ts): whichever comes first posts the note.
// Limits keep an unattended profile from polling forever: a wake-up is between MIN_S and MAX_S away, a chat holds
// at most MAX_PENDING, and a profile woken MAX_CHAIN times in a row without a word from the owner cannot set another
// (a bot: as often as its own setting says).
import { Type } from "typebox";
import { defineExtension, defineTask, defineTool, type EntryRecord, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Feature, LateServices } from "../app.ts";
import { parseDuration, parseLocal } from "../core/schedule.ts";
import { type MessageFrom, REQUESTED_USER, type UserEntryData, userEntry } from "../core/turns.ts";
import type { WakeUps } from "../core/wakeups.ts";
import type { Engine } from "../engine/engine.ts";
import type { McpEventSource } from "../mcp/event-source.ts";
import { localTime } from "./schedule.ts";
import { type Watch, WATCH_LIMITS, watchEvents, type Woke, wokeLine } from "./wake-watch.ts";

/** EVENT_S: the latest a wake-up that waits for an event fires, when the profile names no time. */
export const WAKE_LIMITS = { MIN_S: 10, MAX_S: 24 * 3600, MAX_PENDING: 5, MAX_CHAIN: 20, EVENT_S: 2 * 3600, MAX_EVENTS: 5 };

/** `on`: only for a wake-up that waits for an event. */
type WakeInput = { sessionId: string; at: number; note: string; setAt: number; timezone: string; on?: Watch };
type WakeState = { phase: "sleep" } | { phase: "watch" } | { phase: "fire"; woke?: Woke };

export type WakeDeps = {
	wakeUps: () => WakeUps;
	events: McpEventSource;
	/** The clock wake-up times are set from (tests move it). Epoch milliseconds. */
	now?: () => number;
	/** How often a server is asked for an event. Milliseconds. */
	pollMs?: number;
};

const pendingOf = (id: string, { sessionId, at, note, setAt, on }: WakeInput) => ({ id, sessionId, at, note, setAt, ...(on ? { on: { server: on.server, events: on.events } } : {}) });

/** The message a wake-up posts: the bracketed line the model reads, then the profile's own note. */
function wakeInput(id: string, input: WakeInput, woke: Woke | undefined) {
	const why = input.on && woke ? ` ${wokeLine(input.on, woke)}` : "";
	const header = `[Wake-up you set at ${localTime(input.setAt / 1000, input.timezone)}.${why} Nobody may be watching: if the owner needs to know something now, use notify.]\n\n`;
	const from: MessageFrom = { kind: "wake", id, note: input.note, setAt: input.setAt, ...(input.on && woke?.by === "event" ? { server: input.on.server } : {}) };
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
		wakeUps.add(pendingOf(String(task.id), task.input as WakeInput));
	}
}

export function wakeFeature(late: LateServices, deps: WakeDeps): Feature {
	const now = deps.now ?? Date.now;
	/** Whether the chat's profile, or its bot, has the server now. */
	const mayUse = (sessionId: string, server: string) => {
		const row = late.sessions().get(sessionId);
		return row !== undefined && late.sessions().profileOf(row.conversation_id)?.toolGroups.includes(`mcp:${server}`) === true;
	};
	// A wake-up sleeps in `sleep` until its time, or asks for its event in `watch`; then `fire` posts the note. A task
	// stored mid-sleep by an older version, which slept inside the phase, reruns `sleep` and goes to sleep again.
	const Wake = defineTask<WakeInput, WakeState, null>({
		name: WAKE_TASK,
		version: 1,
		initial: (input) => ({ phase: input.on ? "watch" : "sleep" }),
		phases: {
			sleep: async (task, runtime, ctx) => {
				deps.wakeUps().add(pendingOf(String(task.id), task.input));
				await runtime.sleepUntil(task.input.at, { phase: "fire" }, ctx);
			},
			watch: async (task, runtime, ctx) => {
				const { on, at, sessionId } = task.input;
				deps.wakeUps().add(pendingOf(String(task.id), task.input));
				const watch = { source: deps.events, allowed: () => mayUse(sessionId, on!.server), now: () => runtime.now(), pollMs: deps.pollMs ?? WATCH_LIMITS.POLL_MS };
				const woke = await watchEvents(on!, at, watch, ctx.abortSignal);
				await runtime.commit(() => ({ status: "running", checkpoint: { phase: "fire", woke } }), ctx);
			},
			fire: async (task, runtime, ctx) => {
				const id = String(task.id);
				deps.wakeUps().remove(id);
				const row = late.sessions().get(task.input.sessionId);
				// A chat deleted meanwhile is not woken: nobody could see the run.
				if (row && !row.deleted) {
					await late.sessions().live(row.id);
					const chat = (await runtime.conversation(runtime.conversationId, ctx))!;
					await chat.submit(wakeInput(id, task.input, task.state.checkpoint.woke), ctx);
				}
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
			},
		},
		abort: async (task, runtime, ctx) => {
			deps.wakeUps().remove(String(task.id));
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
		},
	});

	/** Checks what a profile wants to wait for, and takes the position the wait starts from. Throws what the model can act on. */
	const startWatch = async (sessionId: string, on: { server: string; events: string[]; args?: Record<string, unknown> }, signal: AbortSignal | undefined): Promise<Watch> => {
		const known = mayUse(sessionId, on.server) ? deps.events.types(on.server) : undefined;
		if (!known) throw new Error(`you have no MCP server named "${on.server}"`);
		if (known.length === 0) throw new Error(`the MCP server "${on.server}" reports no events; give in or at instead, and check when you are woken`);
		const events = [...new Set(on.events)];
		const args = on.args ?? {};
		const cursors: Record<string, string> = {};
		for (const event of events) {
			const type = known.find((t) => t.name === event);
			if (!type) throw new Error(`the MCP server "${on.server}" does not report "${event}"; it reports ${known.map((t) => t.name).join(", ")}`);
			const takes = type.inputSchema.properties as Record<string, unknown> | undefined;
			// A server may ignore an argument it does not know, and the wait would then be for everyone's events.
			const unknown = takes && type.inputSchema.additionalProperties !== true ? Object.keys(args).filter((k) => !Object.hasOwn(takes, k)) : [];
			const spec = `Its arguments: ${JSON.stringify(takes ?? {}).slice(0, 2000)}. Nothing was set`;
			if (unknown.length > 0) throw new Error(`${event} takes no argument named ${unknown.join(", ")}. ${spec}`);
			const r = await deps.events.poll(on.server, event, args, null, signal);
			if (!r.ok) throw new Error(`the MCP server "${on.server}" could not be asked for ${event}: ${r.message}. ${r.gone ? spec : "Nothing was set"}`);
			cursors[event] = r.poll.cursor;
		}
		return { server: on.server, events, args, cursors };
	};

	const wakeMe = defineTool({
		name: "wake_me",
		description:
			"Be woken later in this chat, instead of waiting with sleep in a shell. Give `in` (\"90s\", \"10m\", \"2h\", \"1h 30m\") or `at` " +
			"(an ISO date-time like 2026-10-15T09:00, in the owner's time zone unless it has an offset). This call returns at once: " +
			"end your reply, and your `note` arrives as a new message at that time, with this chat's history. Write the note for " +
			`yourself: what to check and what to do next. Between ${WAKE_LIMITS.MIN_S} seconds and 24 hours away; for anything ` +
			"later or repeating, use schedule_create. The owner can see and cancel it; Stop cancels it too.\n" +
			"To wait for work on an MCP server that reports events (your instructions list them), give `on`: you are woken as soon " +
			"as one of them happens, with what the server sent, and at the time you gave at the latest (2 hours when you give none). " +
			"Use it instead of the server's own wait tools or of checking repeatedly. Only events from now on count, so set it " +
			"before you start the work when you can; otherwise check once right after setting it.",
		parameters: Type.Object({
			in: Type.Optional(Type.String({ description: "How long from now" })),
			at: Type.Optional(Type.String({ description: "When, as an ISO date-time" })),
			on: Type.Optional(
				Type.Object(
					{
						server: Type.String({ description: "The MCP server's name" }),
						events: Type.Array(Type.String(), { minItems: 1, maxItems: WAKE_LIMITS.MAX_EVENTS, description: "Any of these wakes you. Name the one for finished work and the one for needing input or approval, when there are both" }),
						args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Which of them, by the events' arguments, such as the ids of the threads you wait for. Without it, any of them wakes you, also ones that have nothing to do with you" })),
					},
					{ description: "Wake me when an MCP server reports one of these events" },
				),
			),
			note: Type.String({ description: "What you will do when woken" }),
		}),
		execute: async (args, api, ctx) => {
			const sessions = late.sessions();
			const row = sessions.byConversation(api.conversationId as number);
			if (!row || (row.kind !== "chat" && row.kind !== "bot")) throw new Error("wake_me works only in a chat with the owner; in a scheduled task, use schedule_create");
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
			} else if (args.on !== undefined) at = setAt + WAKE_LIMITS.EVENT_S * 1000;
			else throw new Error("give in (how long from now) or at (when), or on (an MCP server's events)");
			const note = args.note.trim();
			if (!note) throw new Error("note is empty: say what you will do when woken");
			if (at - setAt < WAKE_LIMITS.MIN_S * 1000) throw new Error(`that is less than ${WAKE_LIMITS.MIN_S} seconds away; just carry on now`);
			if (at - setAt > WAKE_LIMITS.MAX_S * 1000) throw new Error("that is more than 24 hours away; use schedule_create for a later time");
			const pending = deps.wakeUps().list(row.id);
			if (pending.length >= WAKE_LIMITS.MAX_PENDING) throw new Error(`this chat already has ${pending.length} wake-ups set (${pending.map((w) => w.id).join(", ")}); cancel one with wake_cancel first`);
			const chain: EntryRecord[] = [];
			for await (const entry of sessions.newestEntries(row.conversation_id)) {
				if (entry.kind === "pi.compaction" || entry.model?.[0]?.role !== "user") continue;
				if (entry.kind !== REQUESTED_USER || !(entry.data as UserEntryData | undefined)?.from) break;
				chain.push(entry);
			}
			const woken = wokenInARow(chain.reverse());
			if (woken >= (late.bots().wakeLimit(row) ?? WAKE_LIMITS.MAX_CHAIN)) throw new Error(`you were woken ${woken} times in a row without the owner writing; stop and tell the owner where things stand instead`);
			const on = args.on ? await startWatch(row.id, args.on, ctx.abortSignal) : undefined;
			const input: WakeInput = { sessionId: row.id, at, note: note.slice(0, 2000), setAt, timezone, ...(on ? { on } : {}) };
			const id = await api.commit((tx) => tx.createTask(Wake, input, { ownership: { kind: "conversation" }, background: true }), ctx);
			const when = localTime(at / 1000, timezone);
			const text = on
				? `Wake-up ${String(id)} set for ${on.events.join(" or ")} from ${on.server}, at ${when} at the latest. It counts events from now on: if the work was already under way, check once now whether it has finished, and if so cancel this with wake_cancel and carry on. Otherwise finish what you have to do and end your reply; the note arrives as a new message.`
				: `Wake-up ${String(id)} set for ${when}. End your reply now; the note arrives then as a new message.`;
			return { output: [{ type: "text", text }] };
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
