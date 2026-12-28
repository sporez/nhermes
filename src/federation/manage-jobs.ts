// This machine's scheduled tasks for the other members (src/federation/job-roster.ts asks). Reading follows what a
// member may see of the profiles: the shared ones' tasks, and all of them once the owner lets the other machines manage
// this one. Changing a task, running it and making one need that switch (`allowed`) and go through the same scheduler as
// this gateway's own app.
import type { Core } from "../app.ts";
import { ApiError } from "../api/errors.ts";
import { jobPatch } from "../api/ops/jobs.ts";
import { Params } from "../api/params.ts";
import { jobJson, runJson } from "../core/job-shapes.ts";
import { JobError, type JobRow } from "../core/scheduler.ts";
import { HttpError, obj, type Req, type Router } from "../http.ts";
import { logger } from "../log.ts";
import type { PublishedJobs } from "./job-roster.ts";
import type { MemberRow } from "./members.ts";
import { shareable } from "./roster.ts";

const log = logger("manage");

async function jobCall<T>(fn: () => T | Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof JobError || error instanceof ApiError) throw new HttpError(error.status, error.message);
		throw error;
	}
}

export function jobRoutes(core: Core, r: Router, allowed: (q: Req) => MemberRow): void {
	const s = core.scheduler;
	const shown = (): JobRow[] => {
		const shared = new Set(shareable(core.profiles.list()).map((b) => b.name));
		return s.list().filter((j) => core.members.managed() || shared.has(j.profile));
	};
	const changed = (q: Req, what: string, id: string, fields: string[] = []) => log.info(`scheduled task ${what} by a member`, { job: id, fields, by: q.member!.name });

	r.on("GET", "/federation/read/jobs", (q): PublishedJobs => {
		if (!q.member) throw new HttpError(401, "Unauthorized");
		return { managed: core.members.managed(), jobs: shown().map((j) => jobJson(s, j)) };
	});
	r.on("GET", "/federation/read/jobs/:id/runs", (q) => {
		if (!q.member) throw new HttpError(401, "Unauthorized");
		const job = shown().find((j) => j.id === q.params.id);
		if (!job) throw new HttpError(404, "That scheduled task is gone.");
		return { runs: s.runs(job.id, Number(q.query.get("limit")) || undefined).map((x) => runJson(x, job)) };
	});
	r.on("POST", "/federation/manage/jobs", (q) => {
		allowed(q);
		return jobCall(() => {
			const p = new Params(obj(q.body));
			const job = s.create({ ...jobPatch(p), profile: p.str("profileId"), name: p.str("name"), prompt: p.str("prompt"), schedule: p.str("schedule") });
			changed(q, "created", job.id);
			return { job: jobJson(s, job) };
		});
	});
	r.on("PATCH", "/federation/manage/jobs/:id", (q) => {
		allowed(q);
		return jobCall(() => {
			const patch = jobPatch(new Params(obj(q.body)));
			const job = s.update(q.params.id!, patch);
			changed(q, "edited", job.id, Object.keys(patch));
			return { job: jobJson(s, job) };
		});
	});
	r.on("DELETE", "/federation/manage/jobs/:id", (q) => {
		allowed(q);
		return jobCall(() => {
			s.delete(q.params.id!);
			changed(q, "deleted", q.params.id!);
			return { deleted: true };
		});
	});
	r.on("POST", "/federation/manage/jobs/:id/run", (q) => {
		allowed(q);
		return jobCall(async () => {
			const run = await s.trigger(q.params.id!);
			changed(q, "started", run.job_id);
			return { run: runJson(run, s.require(run.job_id)) };
		});
	});
}
