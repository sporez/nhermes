// Usage analytics from the chats' model calls, and from the requests beside them (titles, suggested replies: side-request.ts):
// tokens and cost per day, per model and per such job, over a number of days.
// A chat's calls are read from its history once and again only when the chat changed (the cache). A member's
// profile keeps its chats on its own machine, so only local profiles count. Used by the client API's
// gateway.usage.
import type { Core } from "../app.ts";
import type { SideJobName } from "../config.ts";
import type { UsageEvent } from "./sessions.ts";

export type UsageSum = { input: number; output: number; cacheRead: number; reasoning: number; cost: number; calls: number; sessions: number };
export type UsageReport = {
	days: number;
	daily: (UsageSum & { day: string })[];
	byModel: (UsageSum & { model: string })[];
	/** The part of the totals that went to jobs beside the chats. `failed`: its requests that gave no answer. */
	byJob: (Omit<UsageSum, "sessions"> & { job: SideJobName; failed: number })[];
	totals: UsageSum;
};

type Acc = Omit<UsageSum, "sessions"> & { sessions: Set<string> };

const cache = new Map<string, { key: string; events: UsageEvent[] }>();

export async function usageReport(core: Core, profileNames: readonly string[], days: number): Promise<UsageReport> {
	const since = Date.now() / 1000 - days * 86_400;
	const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone: core.config.timezone, year: "numeric", month: "2-digit", day: "2-digit" });
	const blank = (): Acc => ({ input: 0, output: 0, cacheRead: 0, reasoning: 0, cost: 0, calls: 0, sessions: new Set() });
	const daily = new Map<string, Acc>();
	const byModel = new Map<string, Acc>();
	const total = blank();
	const into = <K>(m: Map<K, Acc>, k: K) => m.get(k) ?? m.set(k, blank()).get(k)!;
	const add = (e: UsageEvent, sums: Acc[]) => {
		for (const s of sums) {
			s.input += e.input;
			s.output += e.output;
			s.cacheRead += e.cacheRead;
			s.reasoning += e.reasoning;
			s.cost += e.cost;
			s.calls += 1;
		}
	};
	for (const profileName of profileNames) {
		for (let offset = 0; ; offset += 500) {
			const { rows } = core.sessions.list(profileName, { limit: 500, offset, archived: "include", order: "recent" });
			for (const row of rows) {
				if (row.remote_node || row.last_active < since) continue;
				const key = `${row.message_count}:${row.last_active}`;
				let hit = cache.get(row.id);
				if (hit?.key !== key) {
					hit = { key, events: await core.sessions.usageEvents(row.id) };
					cache.set(row.id, hit);
				}
				for (const e of hit.events) {
					if (e.at < since) continue;
					const sums = [into(daily, dayOf.format(e.at * 1000)), into(byModel, e.model), total];
					add(e, sums);
					for (const s of sums) s.sessions.add(row.id);
				}
			}
			if (rows.length < 500) break;
		}
	}
	const jobs = new Map<SideJobName, Acc & { failed: number }>();
	const marks = profileNames.map(() => "?").join(",");
	for (const e of core.db.all<UsageEvent & { job: SideJobName; failed: number }>(`SELECT at, job, model, input, output, cache_read AS cacheRead, reasoning, cost, failed FROM side_requests WHERE at >= ? AND profile IN (${marks}) ORDER BY id`, since, ...profileNames)) {
		const job = jobs.get(e.job) ?? jobs.set(e.job, { ...blank(), failed: 0 }).get(e.job)!;
		add(e, [into(daily, dayOf.format(e.at * 1000)), into(byModel, e.model), total, job]);
		job.failed += e.failed;
	}
	const cost = (n: number) => Math.round(n * 1e6) / 1e6;
	const sum = (s: Acc): UsageSum => ({ input: s.input, output: s.output, cacheRead: s.cacheRead, reasoning: s.reasoning, cost: cost(s.cost), calls: s.calls, sessions: s.sessions.size });
	return {
		days,
		daily: [...daily.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, s]) => ({ day, ...sum(s) })),
		byModel: [...byModel.entries()].sort(([, a], [, b]) => b.input + b.output - (a.input + a.output)).map(([model, s]) => ({ model, ...sum(s) })),
		byJob: [...jobs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([job, s]) => {
			const { sessions: _, ...used } = sum(s);
			return { job, ...used, failed: s.failed };
		}),
		totals: sum(total),
	};
}
