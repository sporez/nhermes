// This machine's software for the member that updates the whole network (src/federation/update-all.ts), under the switch the
// other management routes have (`allowed`). It can ask this machine to update itself after a backup, and see how that goes;
// what is installed is what this machine's own checkout follows.
import type { Core } from "../app.ts";
import { softwareHere, updateHere, validRun } from "../core/safe-update.ts";
import { HttpError, obj, type Req, type Router } from "../http.ts";
import { logger } from "../log.ts";
import type { MemberRow } from "./members.ts";
import { reachable } from "./update-all.ts";

const log = logger("manage");

export function softwareRoutes(core: Core, r: Router, allowed: (q: Req) => MemberRow): void {
	const runOf = (run: unknown): string => {
		if (!validRun(run)) throw new HttpError(400, "run must be the id of a network update");
		return run;
	};
	r.on("GET", "/federation/manage/software", (q) => (allowed(q), softwareHere(core, runOf(q.query.get("run")))));
	r.on("GET", "/federation/manage/software/reach", async (q) => (allowed(q), { reaches: await reachable(core) }));
	r.on("POST", "/federation/manage/software", (q) => {
		const by = allowed(q);
		const answer = updateHere(core, runOf(obj(q.body).run));
		log.info("software update asked by a member", { by: by.name, answer: answer.state });
		return answer;
	});
}
