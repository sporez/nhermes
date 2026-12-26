// Tools for scheduled tasks and notifications: the same Scheduler the client API's jobs use.
import { Type } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Feature, LateServices } from "../app.ts";
import { cardableResult } from "../core/cards.ts";
import { jobJson, runJson } from "../core/job-shapes.ts";
import type { ApprovalMode } from "../config.ts";
import type { HandedBy, JobRow, Scheduler } from "../core/scheduler.ts";
import { describeSpec, ScheduleError } from "../core/schedule.ts";
import { specOf } from "../core/scheduler.ts";
import type { Notifier } from "../notify/notifier.ts";

function text(t: string) {
	return { output: [{ type: "text" as const, text: t }] };
}

/** The text for the model, plus the same result as structured data (the client API's Job and Run shapes) for cards. */
function withData(t: string, tool: string, callId: string, structured: unknown) {
	const kept = cardableResult(callId, tool, structured);
	return { output: [{ type: "text" as const, text: kept.line ? `${t}\n\n${kept.line}` : t }], details: { structured: kept.structured } as never };
}

/** A time as the job's local wall clock with its zone, and UTC, so nobody has to convert. */
export function localTime(epochS: number, timezone: string): string {
	const d = new Date(epochS * 1000);
	const local = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }).format(d);
	return `${local.replace(",", "")} (${d.toISOString().slice(0, 16)}Z)`;
}

export function describeJob(s: Scheduler, j: JobRow): string {
	const last = s.lastRun(j.id);
	const next = j.next_run_at ? localTime(j.next_run_at, j.timezone) : "none";
	return `${j.id} "${j.name}" profile=${j.profile} schedule="${describeSpec(specOf(j))}" tz=${j.timezone} ${j.enabled ? "enabled" : "paused"} next=${next} notify=${j.notify} context=${j.context}${j.mode ? ` approvals=${j.mode}` : ""}${last ? ` last=${last.status}` : ""}`;
}

const ContextMode = Type.Union([Type.Literal("fresh"), Type.Literal("continue")], {
	description: "fresh (default): every run starts from an empty context. continue: runs share one thread, so a run sees what earlier runs found and reported (use for watching for changes or following up).",
});
const NotifyPolicy = Type.Union([Type.Literal("never"), Type.Literal("always"), Type.Literal("on_error"), Type.Literal("on_change"), Type.Literal("agent")]);

/** `workMode`: the mode the work in a session runs in (src/agent/extensions.ts), which a task it hands over never loosens. */
export function scheduleFeature(late: LateServices, scheduler: () => Scheduler, notifier: () => Notifier, workMode: (sessionId: string) => ApprovalMode): Feature {
	const profileOf = (conversationId: number) => {
		const profile = late.sessions().profileOf(conversationId);
		if (!profile) throw new Error("this conversation has no profile");
		return profile;
	};
	const handedBy = (conversationId: number): HandedBy => ({ profile: profileOf(conversationId).name, mode: workMode(late.sessions().byConversation(conversationId)!.id) });
	/** Said when a task got a stricter mode than it would have had. */
	const limited = (job: JobRow, before: ApprovalMode | null) => (job.mode && job.mode !== before ? `\nIt runs with the approvals of this chat (${job.mode}), which are stricter than it would have had. Only the owner can loosen them, in the task's settings.` : "");
	const wrap = <T>(fn: () => T): T => {
		try {
			return fn();
		} catch (error) {
			if (error instanceof ScheduleError || (error as { status?: number }).status) throw new Error((error as Error).message);
			throw error;
		}
	};

	const create = defineTool({
		name: "schedule_create",
		description:
			"Create a scheduled task that runs a prompt without anyone connected. schedule is a cron expression (\"0 7 * * 1-5\"), " +
			"\"every 30m\" / \"every 6h\" / \"every 1d\", or \"at 2026-10-15T09:00\" for once. Times use the time zone given or the owner's. " +
			"notify: never | always | on_error (default) | on_change | agent (the run decides by calling notify).",
		parameters: Type.Object({
			name: Type.String(),
			prompt: Type.String({ description: "What the run should do, self-contained" }),
			schedule: Type.String(),
			timezone: Type.Optional(Type.String()),
			profile: Type.Optional(Type.String({ description: "Which profile runs it (default: you)" })),
			notify: Type.Optional(NotifyPolicy),
			skills: Type.Optional(Type.Array(Type.String())),
			model: Type.Optional(Type.String({ description: "provider/model override" })),
			deliver: Type.Optional(Type.Union([Type.Literal("session"), Type.Literal("chat")])),
			context: Type.Optional(ContextMode),
		}),
		execute: async (args, api) => {
			const profile = profileOf(api.conversationId as number);
			const job = wrap(() =>
				scheduler().create({ name: args.name, prompt: args.prompt, schedule: args.schedule, timezone: args.timezone, profile: args.profile ?? profile.name, notify: args.notify, skills: args.skills, model: args.model, deliver: args.deliver, context: args.context }, handedBy(api.conversationId as number)),
			);
			return withData(`Created ${describeJob(scheduler(), job)}${limited(job, null)}`, "schedule_create", api.callId, { job: jobJson(scheduler(), job) });
		},
	});
	const list = defineTool({
		name: "schedule_list",
		description: "List scheduled tasks (all profiles, or one) with their next and last run.",
		parameters: Type.Object({ profile: Type.Optional(Type.String()) }),
		replay: "safe",
		execute: async (args, api) => {
			const jobs = scheduler().list(args.profile);
			return withData(jobs.length ? jobs.map((j) => describeJob(scheduler(), j)).join("\n") : "No scheduled tasks.", "schedule_list", api.callId, { jobs: jobs.map((j) => jobJson(scheduler(), j)) });
		},
	});
	const update = defineTool({
		name: "schedule_update",
		description: "Change a scheduled task: name, prompt, schedule, timezone, notify, context, enabled (pause/resume).",
		parameters: Type.Object({
			id: Type.String(),
			name: Type.Optional(Type.String()),
			prompt: Type.Optional(Type.String()),
			schedule: Type.Optional(Type.String()),
			timezone: Type.Optional(Type.String()),
			notify: Type.Optional(NotifyPolicy),
			context: Type.Optional(ContextMode),
			enabled: Type.Optional(Type.Boolean()),
		}),
		execute: async (args, api) => {
			// Only the fields above: a task's mode is the owner's, and the schema does not refuse extra arguments.
			const { id, name, prompt, schedule, timezone, notify, context, enabled } = args;
			const before = wrap(() => scheduler().require(id)).mode;
			const job = wrap(() => scheduler().update(id, { name, prompt, schedule, timezone, notify, context, enabled }, handedBy(api.conversationId as number)));
			return withData(`Updated ${describeJob(scheduler(), job)}${limited(job, before)}`, "schedule_update", api.callId, { job: jobJson(scheduler(), job) });
		},
	});
	const remove = defineTool({
		name: "schedule_delete",
		description: "Delete a scheduled task by id.",
		parameters: Type.Object({ id: Type.String() }),
		execute: async (args) => {
			wrap(() => scheduler().delete(args.id));
			return text(`Deleted ${args.id}.`);
		},
	});
	const runNow = defineTool({
		name: "schedule_run",
		description: "Start a scheduled task now (its result goes to the task's own session).",
		parameters: Type.Object({ id: Type.String() }),
		execute: async (args, api) => {
			const run = await scheduler().trigger(args.id);
			return withData(`Started run ${run.id} of ${args.id}.`, "schedule_run", api.callId, { job: jobJson(scheduler(), scheduler().require(args.id)) });
		},
	});
	const history = defineTool({
		name: "schedule_history",
		description: "Recent runs of a scheduled task with their status and summary.",
		parameters: Type.Object({ id: Type.String(), limit: Type.Optional(Type.Number()) }),
		replay: "safe",
		execute: async (args, api) => {
			const job = scheduler().require(args.id);
			const runs = scheduler().runs(job.id, args.limit ?? 10);
			return withData(
				runs.length
					? runs.map((r) => `#${r.id} ${new Date(r.started_at * 1000).toISOString()} ${r.trigger} ${r.status}${r.error ? ` (${r.error})` : ""}${r.summary ? `: ${r.summary.slice(0, 200)}` : ""}`).join("\n")
					: "No runs yet.",
				"schedule_history",
				api.callId,
				{ job: jobJson(scheduler(), job), runs: runs.map((r) => runJson(r, job)) },
			);
		},
	});
	const notify = defineTool({
		name: "notify",
		description: "Send the owner a push notification. For things that matter now; keep it short.",
		parameters: Type.Object({ title: Type.String(), message: Type.String(), priority: Type.Optional(Type.Union([Type.Literal(-1), Type.Literal(0), Type.Literal(1)])) }),
		execute: async (args, api) => {
			// The chat it came from, so tapping it opens that chat.
			const row = late.sessions().byConversation(api.conversationId as number);
			await notifier().send({ title: args.title, message: args.message, priority: args.priority, sessionId: row?.id, profile: row?.profile });
			return text(notifier().name === "none" ? "No notification transport is configured; the message was not delivered." : "Notification sent.");
		},
	});
	return {
		groups: new Map([
			["schedule", [create, list, update, remove, runNow, history] as ToolRegistration[]],
			["notify", [notify] as ToolRegistration[]],
		]),
	};
}
