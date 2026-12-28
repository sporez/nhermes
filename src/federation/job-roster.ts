// The network's scheduled tasks (docs/API.md "Scheduled tasks"). Each machine keeps and runs its own; every member
// publishes them (src/federation/manage-jobs.ts), and the others fetch that list in the roster's rounds and when it
// nudges. The last answer is kept in `remote_jobs`, so an offline machine's tasks stay listed. A member's task appears
// here as `<id>-<node>`, for the profile `<profile>-<node>`. Reading and changing one goes to its machine.
import type { JobJson, RunJson } from "../core/job-shapes.ts";
import type { Profiles } from "../core/profiles.ts";
import type { SessionRow, Sessions } from "../core/sessions.ts";
import { logger } from "../log.ts";
import type { AppDb } from "../store/db.ts";
import type { MemberView, Members } from "./members.ts";
import { clean, PROFILE_NAME } from "./roster.ts";

const log = logger("job-roster");

const JOB_ID = /^[A-Za-z0-9_.-]{1,100}$/;
const MAX_JOBS = 500;

/** What a member answers: its tasks the caller may see, and whether the caller may change them. */
export type PublishedJobs = { managed: boolean; jobs: JobJson[] };

/** A member's task: `job` as the client API lists it here, `remoteId` its id on its own machine. */
export type MemberJob = { nodeId: string; node: string; remoteId: string; job: JobJson };

export type JobRosterDeps = {
	db: AppDb;
	members: Members;
	profiles: Profiles;
	sessions: () => Sessions;
	/** A member's tasks, or whether it can be reached, changed. */
	changed: (node: string) => void;
};

/** A task as another machine published it, with every field of the type it should be; undefined when it is not usable. */
function sanitize(raw: unknown): JobJson | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	if (typeof r.id !== "string" || !JOB_ID.test(r.id) || typeof r.profileId !== "string" || !PROFILE_NAME.test(r.profileId)) return undefined;
	const text = (v: unknown): string => (typeof v === "string" ? v : "");
	const orNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
	const time = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
	const detail = (r.scheduleDetail ?? {}) as Record<string, unknown>;
	return {
		id: r.id,
		name: clean(r.name, 200) || r.id,
		profileId: r.profileId,
		prompt: text(r.prompt),
		schedule: text(r.schedule),
		scheduleDetail: { kind: text(detail.kind) as JobJson["scheduleDetail"]["kind"], timezone: text(detail.timezone) },
		timezone: text(r.timezone),
		deliver: text(r.deliver) as JobJson["deliver"],
		notify: text(r.notify) as JobJson["notify"],
		context: text(r.context) as JobJson["context"],
		mode: orNull(r.mode) as JobJson["mode"],
		model: orNull(r.model),
		skills: Array.isArray(r.skills) ? r.skills.filter((s) => typeof s === "string") : [],
		enabled: r.enabled === true,
		state: text(r.state),
		nextRunAt: time(r.nextRunAt),
		lastRunAt: time(r.lastRunAt),
		lastStatus: orNull(r.lastStatus) as JobJson["lastStatus"],
		lastError: orNull(r.lastError),
		sessionId: orNull(r.sessionId),
		createdAt: time(r.createdAt),
		updatedAt: time(r.updatedAt),
		// Said by `shape` for this gateway, whatever the member answered.
		node: null,
		canChange: false,
	};
}

export class JobRoster {
	private readonly d: JobRosterDeps;
	private readonly chains = new Map<string, Promise<void>>();
	/** Whether each member answered when last asked. */
	private readonly answered = new Map<string, boolean>();

	constructor(deps: JobRosterDeps) {
		this.d = deps;
	}

	/** The members' tasks, as last known. */
	list(): MemberJob[] {
		const members = new Map(this.d.members.list().map((m) => [m.node_id, m]));
		return this.d.db.all<{ node_id: string; view: string }>("SELECT node_id, view FROM remote_jobs ORDER BY node_id").flatMap((r) => {
			const m = members.get(r.node_id);
			if (!m) return [];
			const { managed, jobs } = JSON.parse(r.view) as PublishedJobs;
			return jobs.map((job) => this.shape(m, managed, job));
		});
	}

	/** The member's task an id used here names. */
	find(id: string): MemberJob | undefined {
		return this.list().find((x) => x.job.id === id);
	}

	/** A task as a member answered it after a change, the way it is listed here. */
	answer(nodeId: string, raw: unknown): JobJson | undefined {
		const m = this.d.members.list().find((x) => x.node_id === nodeId);
		const job = sanitize(raw);
		return m && job ? this.shape(m, true, job).job : undefined;
	}

	/** One of a member's runs, the way its task is listed here. */
	run(owner: MemberJob, run: RunJson): RunJson {
		return { ...run, jobId: owner.job.id, sessionId: owner.job.sessionId && run.sessionId };
	}

	private shape(m: MemberView, managed: boolean, job: JobJson): MemberJob {
		const profile = this.d.profiles.get(`${job.profileId}-${m.name}`);
		const listed: JobJson = {
			...job,
			id: `${job.id}-${m.name}`,
			profileId: `${job.profileId}-${m.name}`,
			// Its chat opens through the member, like any chat with its profiles: only for a profile it shares.
			sessionId: managed && profile?.remote?.nodeId === m.node_id ? job.sessionId : null,
			node: { id: m.node_id, name: m.name, online: m.reachable },
			canChange: managed,
		};
		if (!m.reachable) {
			// What an unreachable machine is doing now is not known, and a time that has passed is no next run.
			if (listed.state === "running") listed.state = "active";
			if (listed.nextRunAt !== null && listed.nextRunAt < Date.now()) listed.nextRunAt = null;
		}
		return { nodeId: m.node_id, node: m.name, remoteId: job.id, job: listed };
	}

	/**
	 * The chat of a member's task, catalogued here when it is first opened (its conversation stays on the member, as with
	 * every chat with a member's profile). Undefined when no task listed here has that chat, or it was deleted.
	 */
	chat(sessionId: string): SessionRow | undefined {
		const owner = this.list().find((x) => x.job.sessionId === sessionId);
		if (!owner || this.d.db.get("SELECT 1 FROM sessions WHERE id = ?", sessionId)) return undefined;
		return this.d.sessions().registerRemote(sessionId, owner.job.profileId, owner.nodeId, { kind: "job", title: owner.job.name, source: "cron", lastActive: owner.job.lastRunAt ? owner.job.lastRunAt / 1000 : undefined });
	}

	/** Fetches every member's list; a member that does not answer keeps its last one. */
	async sync(): Promise<void> {
		this.d.db.run("DELETE FROM remote_jobs WHERE node_id NOT IN (SELECT node_id FROM members)");
		await Promise.allSettled(this.d.members.list().map((m) => this.refresh(m.node_id)));
	}

	/** Fetches one member's list now (after its nudge, or a change made there), after any fetch of it already running. */
	refresh(nodeId: string): Promise<void> {
		const next = (this.chains.get(nodeId) ?? Promise.resolve()).then(() => this.fetchOne(nodeId));
		this.chains.set(nodeId, next);
		return next;
	}

	private async fetchOne(nodeId: string): Promise<void> {
		const m = this.d.members.get(nodeId);
		if (!m) return;
		let answer: { managed?: unknown; jobs?: unknown };
		try {
			answer = await this.d.members.call(m, "/federation/read/jobs", undefined, "GET");
		} catch (error) {
			log.debug("scheduled tasks not fetched", { member: m.name, error: error instanceof Error ? error.message : String(error) });
			if (this.flipped(nodeId, false)) this.d.changed(m.name);
			return;
		}
		const flipped = this.flipped(nodeId, true);
		const jobs = (Array.isArray(answer.jobs) ? answer.jobs : []).slice(0, MAX_JOBS).flatMap((j) => sanitize(j) ?? []);
		const view = JSON.stringify({ managed: answer.managed === true, jobs } satisfies PublishedJobs);
		// The member may have left while it was asked.
		const news = this.d.members.get(nodeId) !== undefined && view !== this.d.db.get<{ view: string }>("SELECT view FROM remote_jobs WHERE node_id = ?", nodeId)?.view;
		if (news) this.d.db.run("INSERT INTO remote_jobs (node_id, view, updated_at) VALUES (?, ?, ?) ON CONFLICT(node_id) DO UPDATE SET view = excluded.view, updated_at = excluded.updated_at", nodeId, view, Date.now() / 1000);
		if (news || flipped) this.d.changed(m.name);
	}

	/** Records whether the member answered; true when that is news. */
	private flipped(nodeId: string, now: boolean): boolean {
		const before = this.answered.get(nodeId);
		this.answered.set(nodeId, now);
		return before !== undefined && before !== now;
	}
}
