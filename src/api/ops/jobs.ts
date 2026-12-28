// Scheduled tasks (docs/API.md "Scheduled tasks"), the owner only: this gateway's, and those of the network's other
// machines, which keep and run their own. A member's task is listed as its machine last published it
// (src/federation/job-roster.ts); its runs and every change to it are asked of that machine, which allows changes only
// with "Let my other machines manage this one" on.
import { jobJson, type JobJson, type RunJson, runJson } from "../../core/job-shapes.ts";
import type { JobInput, JobRow, NotifyPolicy } from "../../core/scheduler.ts";
import type { MemberJob } from "../../federation/job-roster.ts";
import { manageCall } from "../../federation/manage-client.ts";
import { ApiError } from "../errors.ts";
import { profileOf } from "../lookup.ts";
import { type Op, type OpContext, owner } from "../ops.ts";
import { modeParam, type Params } from "../params.ts";

/** A task's fields as the client API sends them (a member's task: checked on its own machine). */
export function jobPatch(p: Params): Partial<JobInput> {
	const j: Partial<JobInput> = {};
	const name = p.optStr("name");
	if (name !== undefined) j.name = name;
	const prompt = p.optStr("prompt");
	if (prompt !== undefined) j.prompt = prompt;
	const schedule = p.optStr("schedule");
	if (schedule !== undefined) j.schedule = schedule;
	const tz = p.optStr("timezone");
	if (tz !== undefined) j.timezone = tz;
	const profileId = p.optStr("profileId");
	if (profileId !== undefined) j.profile = profileId;
	const notify = p.optStr("notify");
	if (notify !== undefined) j.notify = notify as NotifyPolicy;
	const deliver = p.optStr("deliver");
	if (deliver !== undefined) j.deliver = deliver as JobInput["deliver"];
	const context = p.optStr("context");
	if (context !== undefined) j.context = context as JobInput["context"];
	const mode = modeParam(p);
	if (mode !== undefined) j.mode = mode;
	if (p.raw.model === null) j.model = null;
	else if (p.has("model")) j.model = p.optStr("model") || null;
	const skills = p.optList("skills");
	if (skills) j.skills = skills;
	const enabled = p.optBool("enabled");
	if (enabled !== undefined) j.enabled = enabled;
	return j;
}

const localJob = (cx: OpContext, job: JobRow): JobJson => jobJson(cx.core.scheduler, job);

/** Handles a task by where it is: on this gateway, or on the member that runs it. */
const onJob = (here: (cx: OpContext, job: JobRow, p: Params) => unknown, there: (cx: OpContext, job: MemberJob, p: Params) => unknown) =>
	owner((p, cx) => {
		const id = p.str("id");
		const local = cx.core.scheduler.get(id);
		const remote = local ? undefined : cx.core.jobRoster.find(id);
		return remote ? there(cx, remote, p) : here(cx, local ?? cx.core.scheduler.require(id), p);
	});

/** A change made on a member, listed here before it is answered. */
async function change<T>(cx: OpContext, node: { id: string; name: string }, method: string, path: string, body?: unknown): Promise<T> {
	const r = await manageCall<T>(cx.core, node.name, method, `/federation/manage/jobs${path}`, body);
	await cx.core.jobRoster.refresh(node.id);
	return r;
}

const at = (j: MemberJob) => ({ id: j.nodeId, name: j.node });
const enc = encodeURIComponent;

function answered(cx: OpContext, nodeId: string, job: JobJson): { job: JobJson } {
	const listed = cx.core.jobRoster.answer(nodeId, job);
	if (!listed) throw new ApiError("member_offline", "That machine left the network.");
	return { job: listed };
}

/** The `profileId` a member's task runs as, by its name there. A task never moves to another machine. */
function profileThere(cx: OpContext, p: Params, node: string): { profileId?: string } {
	const id = p.optStr("profileId");
	if (id === undefined) return {};
	const profile = cx.core.profiles.get(id);
	if (profile?.remote?.node !== node) throw new ApiError("invalid_params", `A scheduled task stays on its machine (${node}). To run it with another machine's profile, make a new one.`);
	return { profileId: profile.remote.profile };
}

const setEnabled = (enabled: boolean) =>
	onJob(
		(cx, j) => ({ job: localJob(cx, cx.core.scheduler.setEnabled(j.id, enabled)) }),
		async (cx, j) => answered(cx, j.nodeId, (await change<{ job: JobJson }>(cx, at(j), "PATCH", `/${enc(j.remoteId)}`, { enabled })).job),
	);

export const jobOps: Op[] = [
	{
		name: "jobs.list",
		http: "GET /jobs",
		handle: owner((p, cx) => {
			const id = p.optStr("profileId");
			const profile = id ? profileOf(cx, id).name : undefined;
			const items = [...cx.core.scheduler.list().map((j) => localJob(cx, j)), ...cx.core.jobRoster.list().map((x) => x.job)];
			return { items: profile ? items.filter((j) => j.profileId === profile) : items, nextCursor: null };
		}),
	},
	{
		name: "jobs.get",
		http: "GET /jobs/:id",
		handle: onJob(
			(cx, j) => ({ job: localJob(cx, j) }),
			// As its machine has it now; as last known while that machine does not answer.
			async (cx, j) => {
				await cx.core.jobRoster.refresh(j.nodeId);
				const now = cx.core.jobRoster.find(j.job.id);
				if (!now) throw new ApiError("not_found", "Job not found");
				return { job: now.job };
			},
		),
	},
	{
		name: "jobs.create",
		http: "POST /jobs",
		handle: owner(async (p, cx) => {
			const patch = jobPatch(p);
			const remote = patch.profile ? cx.core.profiles.get(patch.profile)?.remote : undefined;
			if (remote) {
				const r = await change<{ job: JobJson }>(cx, { id: remote.nodeId, name: remote.node }, "POST", "", { ...p.raw, profileId: remote.profile });
				return answered(cx, remote.nodeId, r.job);
			}
			const profile = patch.profile ?? profileOf(cx, undefined).name;
			return { job: localJob(cx, cx.core.scheduler.create({ ...patch, profile, name: p.str("name"), prompt: p.str("prompt"), schedule: p.str("schedule") })) };
		}),
	},
	{
		name: "jobs.update",
		http: "PATCH /jobs/:id",
		handle: onJob(
			(cx, j, p) => {
				const patch = jobPatch(p);
				if (patch.profile && cx.core.profiles.get(patch.profile)?.remote) throw new ApiError("invalid_params", "A scheduled task stays on its machine (this gateway). To run it with another machine's profile, make a new one.");
				return { job: localJob(cx, cx.core.scheduler.update(j.id, patch)) };
			},
			async (cx, j, p) => {
				const { id: _id, ...body } = p.raw;
				return answered(cx, j.nodeId, (await change<{ job: JobJson }>(cx, at(j), "PATCH", `/${enc(j.remoteId)}`, { ...body, ...profileThere(cx, p, j.node) })).job);
			},
		),
	},
	{
		name: "jobs.delete",
		http: "DELETE /jobs/:id",
		handle: onJob(
			(cx, j) => {
				cx.core.scheduler.delete(j.id);
				return { deleted: true, id: j.id };
			},
			async (cx, j) => {
				await change(cx, at(j), "DELETE", `/${enc(j.remoteId)}`);
				return { deleted: true, id: j.job.id };
			},
		),
	},
	{
		name: "jobs.runs",
		http: "GET /jobs/:id/runs",
		handle: owner((p, cx) => {
			const limit = p.optInt("limit", { min: 1, max: 200 }) ?? 20;
			return onJob(
				(cx, j) => ({ items: cx.core.scheduler.runs(j.id, limit).map((r) => runJson(r, j)), nextCursor: null }),
				async (cx, j) => {
					const { runs } = await manageCall<{ runs: RunJson[] }>(cx.core, j.node, "GET", `/federation/read/jobs/${enc(j.remoteId)}/runs?limit=${limit}`);
					return { items: runs.map((r) => cx.core.jobRoster.run(j, r)), nextCursor: null };
				},
			)(p, cx);
		}),
	},
	{
		// Answers once the run has started; the app follows `jobs.changed` events for the rest.
		name: "jobs.run",
		http: "POST /jobs/:id/run",
		handle: onJob(
			async (cx, j) => {
				const run = await cx.core.scheduler.trigger(j.id);
				return { run: runJson(run, cx.core.scheduler.require(j.id)) };
			},
			async (cx, j) => {
				const { run } = await change<{ run: RunJson }>(cx, at(j), "POST", `/${enc(j.remoteId)}/run`);
				// The first run makes the task's chat, so its task is read again.
				return { run: cx.core.jobRoster.run(cx.core.jobRoster.find(j.job.id) ?? j, run) };
			},
		),
	},
	{ name: "jobs.pause", http: "POST /jobs/:id/pause", handle: setEnabled(false) },
	{ name: "jobs.resume", http: "POST /jobs/:id/resume", handle: setEnabled(true) },
];
