// The gateway's own settings and upkeep (docs/API.md "Gateway"): settings, keys, scheduled tasks, logs,
// usage, permission reviews, the profiles' files, and software updates, restart and doctor. The owner only, except that a chat's
// profile's files (sessions.file) open for the member that started the chat. Keys never come back: a value goes
// in, and only whether it is set and its last characters come out.
import { randomUUID } from "node:crypto";
import type { Core } from "../../app.ts";
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { APPROVAL_MODES, type ApprovalMode, THINKING_LEVELS, type ThinkingLevel } from "../../config.ts";
import { loadAction, pruneActions, runCheck, runRestart, runRollback, runUpdate, startDoctor, startPiUpdate } from "../../core/actions.ts";
import { clientAddresses, gatewayToken } from "../../core/connect.ts";
import { SECRET_NAME } from "../../core/secrets.ts";
import type { GatewayPatch } from "../../core/settings.ts";
import { jobJson, ms, runJson } from "../../core/job-shapes.ts";
import { type JobInput, type NotifyPolicy } from "../../core/scheduler.ts";
import { usageReport } from "../../core/usage.ts";
import { FILE_MAX, insideWorkspace, mimeOf, workspaceRoots } from "../../core/workspaces.ts";
import { manageCall } from "../../federation/manage-client.ts";
import { sendKey, sendSavedKey, setKeyOn } from "../../federation/secrets.ts";
import { RawBody } from "../../http.ts";
import { recentLogs } from "../../log.ts";
import { ApiError } from "../errors.ts";
import { profileOf, localSession, networkNode } from "../lookup.ts";
import type { Op, OpContext } from "../ops.ts";
import { modeParam, type Params } from "../params.ts";
import { actionJson, gatewaySettingsJson, keyJson, keyUse, piJson, reviewJson, softwareJson } from "../shapes/manage.ts";

const REVIEW_OUTCOMES = ["auto_allowed", "asked", "unavailable"] as const;

function ownerOnly(cx: OpContext): void {
	if (cx.caller.kind === "member") throw new ApiError("not_allowed", "Only the gateway's owner can do that.");
}

/** Wraps a handler so a network member is refused before it runs. */
const owner = (fn: (p: Params, cx: OpContext) => unknown | Promise<unknown>) => (p: Params, cx: OpContext) => {
	ownerOnly(cx);
	return fn(p, cx);
};

// ---- Settings ----

/** A settings change as the client API sends it, checked against this gateway (a member's runs it on its own). */
export function settingsPatch(p: Params, core: Core): GatewayPatch {
	const patch: GatewayPatch = {};
	const tz = p.optStr("timeZone");
	if (tz !== undefined) patch.timezone = tz;
	const d = p.optObject("defaults");
	if (d) {
		const defaults: NonNullable<GatewayPatch["defaults"]> = {};
		if (d.model !== undefined) {
			const ref = String(d.model);
			const i = ref.indexOf("/");
			if (i <= 0 || !core.models.getModel(ref.slice(0, i), ref.slice(i + 1))) throw new ApiError("invalid_params", `There is no model ${ref} on this gateway (use provider/model).`);
			defaults.model = ref;
		}
		if (d.thinking !== undefined) {
			if (!THINKING_LEVELS.includes(d.thinking as ThinkingLevel)) throw new ApiError("invalid_params", `defaults.thinking must be one of: ${THINKING_LEVELS.join(", ")}.`);
			defaults.thinking = d.thinking as ThinkingLevel;
		}
		if (d.approvals !== undefined) {
			if (!APPROVAL_MODES.includes(d.approvals as ApprovalMode)) throw new ApiError("invalid_params", "defaults.approvals must be one of: ask, smart, yolo.");
			defaults.approvals = d.approvals as ApprovalMode;
		}
		if (d.approvalTimeoutS !== undefined) {
			if (typeof d.approvalTimeoutS !== "number" || !(d.approvalTimeoutS > 0)) throw new ApiError("invalid_params", "defaults.approvalTimeoutS must be a number of seconds.");
			defaults.approvalTimeoutS = d.approvalTimeoutS;
		}
		if (d.questionTimeoutS !== undefined) {
			if (typeof d.questionTimeoutS !== "number" || !(d.questionTimeoutS > 0)) throw new ApiError("invalid_params", "defaults.questionTimeoutS must be a number of seconds.");
			defaults.questionTimeoutS = d.questionTimeoutS;
		}
		patch.defaults = defaults;
	}
	const hide = p.optList("hiddenModelProviders");
	if (hide) patch.modelLists = { hide };
	if (p.raw.chatTitles !== undefined) patch.chatTitles = p.raw.chatTitles as GatewayPatch["chatTitles"];
	if (p.raw.replySuggestions !== undefined) patch.replySuggestions = p.raw.replySuggestions as GatewayPatch["replySuggestions"];
	if (p.raw.addedRules === null) patch.addedRules = null;
	else if (p.has("addedRules")) patch.addedRules = p.optStr("addedRules")!;
	const r = p.optObject("review");
	if (r) {
		const review: NonNullable<GatewayPatch["review"]> = {};
		if (r.enabled !== undefined) {
			if (typeof r.enabled !== "boolean") throw new ApiError("invalid_params", "review.enabled must be true or false.");
			review.enabled = r.enabled;
		}
		for (const k of ["allowThreshold", "timeoutMs"] as const) {
			if (r[k] === undefined) continue;
			if (typeof r[k] !== "number") throw new ApiError("invalid_params", `review.${k} must be a number.`);
			review[k] = r[k];
		}
		if (r.keyEnv !== undefined) {
			if (typeof r.keyEnv !== "string" || !r.keyEnv) throw new ApiError("invalid_params", "review.keyEnv must be a key name.");
			review.keyEnv = r.keyEnv;
		}
		patch.review = review;
	}
	return patch;
}

// ---- Keys ----

function keyName(cx: OpContext, p: Params): string {
	const name = p.str("name");
	if (name === cx.core.config.tokenEnv) throw new ApiError("not_allowed", "The gateway's own token isn't set like a key (clients would lose their connection). Make a new one with New Gateway Token under Gateway, or in the panel's Keys tab.");
	return name;
}

function secretName(p: Params): string {
	const name = p.str("name");
	if (!SECRET_NAME.test(name)) throw new ApiError("invalid_params", "A key's name uses letters, digits and _, starting with a letter or _.");
	return name;
}

async function keyOf(cx: OpContext, name: string) {
	const k = (await cx.core.secrets.list()).find((s) => s.name === name);
	return k ? keyJson(cx.core, k) : { name, set: false, source: "unset", description: "", usedBy: [], hint: null, ...keyUse(cx.core, name), forProfiles: await cx.core.secrets.forProfiles(name) };
}

// ---- Scheduled tasks ----

function jobPatch(p: Params): Partial<JobInput> {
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

const job = (cx: OpContext, id: string) => jobJson(cx.core.scheduler, cx.core.scheduler.require(id));

// ---- Files ----

type Entry = { name: string; path: string; isDirectory: boolean; size: number | null; modifiedAt: number | null; mime: string | null; profileId?: string };

function absolute(path: string): string {
	if (!isAbsolute(path)) throw new ApiError("invalid_params", "path must be an absolute path (start from the list of workspaces).");
	return path;
}

function listFiles(p: Params, cx: OpContext) {
	const path = p.optStr("path");
	if (!path || path === "/") {
		const items: Entry[] = workspaceRoots(cx.core).map(({ profile, real }) => ({ name: `${profile.displayName} (${profile.name})`, path: profile.workspace, isDirectory: true, size: null, modifiedAt: ms(statSync(real).mtimeMs / 1000), mime: null, profileId: profile.name }));
		return { path: "/", parent: null, items, nextCursor: null };
	}
	const { real, root } = insideWorkspace(cx.core, absolute(path));
	if (!statSync(real).isDirectory()) throw new ApiError("invalid_params", `${path} is not a folder.`);
	const items: Entry[] = readdirSync(real, { withFileTypes: true })
		.slice(0, 5000)
		.map((d) => {
			const entry = join(path, d.name);
			try {
				const st = d.isSymbolicLink() ? statSync(join(real, d.name)) : lstatSync(join(real, d.name));
				return { name: d.name, path: entry, isDirectory: st.isDirectory(), size: st.isDirectory() ? null : st.size, modifiedAt: ms(st.mtimeMs / 1000), mime: st.isDirectory() ? null : (mimeOf(d.name) ?? null) };
			} catch {
				return { name: d.name, path: entry, isDirectory: false, size: null, modifiedAt: null, mime: null };
			}
		})
		.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
	return { path, parent: real === root.real ? "/" : dirname(path), items, nextCursor: null };
}

/** A file inside a workspace (of `profileName` only, when given) as the answer: raw bytes over HTTP, base64 over the socket. */
function fileAnswer(cx: OpContext, path: string, profileName?: string) {
	const { real } = insideWorkspace(cx.core, path, profileName);
	const st = statSync(real);
	if (!st.isFile()) throw new ApiError("invalid_params", `${path} is not a file.`);
	if (st.size > FILE_MAX) throw new ApiError("too_large", `${basename(path)} is larger than ${FILE_MAX / 1024 / 1024} MB.`);
	const data = readFileSync(real);
	const mime = mimeOf(real) ?? "application/octet-stream";
	return cx.request ? new RawBody(data, mime, basename(real)) : { name: basename(real), mime, data: data.toString("base64") };
}

// ---- Actions ----

const ACTION_KINDS = ["check", "update", "rollback", "restart", "doctor", "piUpdate"] as const;
const RUN = { check: runCheck, update: runUpdate, rollback: runRollback, restart: runRestart } as const;

function startAction(p: Params, cx: OpContext) {
	const kind = p.optEnum("kind", ACTION_KINDS);
	if (!kind) throw new ApiError("invalid_params", `kind is required: ${ACTION_KINDS.join(", ")}.`);
	const id = randomUUID();
	const name = `run.${id}`;
	pruneActions(cx.core);
	if (kind === "doctor" || kind === "piUpdate") {
		const { record } = (kind === "doctor" ? startDoctor : startPiUpdate)(cx.core, name, kind);
		return { action: actionJson(id, record) };
	}
	return { action: actionJson(id, RUN[kind](cx.core, name, kind)) };
}

export const manageOps: Op[] = [
	{
		name: "gateway.settings",
		http: "GET /gateway/settings",
		handle: owner(async (p, cx) => {
			const node = networkNode(p, cx);
			if (node) return manageCall(cx.core, node, "GET", "/federation/manage/settings", undefined, 10_000);
			return gatewaySettingsJson(cx.core);
		}),
	},
	{
		name: "gateway.updateSettings",
		http: "PATCH /gateway/settings",
		handle: owner(async (p, cx) => {
			const node = networkNode(p, cx);
			if (node) {
				const { node: _n, ...body } = p.raw;
				return manageCall(cx.core, node, "PATCH", "/federation/manage/settings", body);
			}
			const { restartNeeded } = await cx.core.settings.editGateway(settingsPatch(p, cx.core), cx.core.models);
			return { settings: gatewaySettingsJson(cx.core), restartNeeded };
		}),
	},
	// Re-reads config.yaml; the settings that need a restart are named, and keep their old values until one.
	{ name: "gateway.reload", http: "POST /gateway/reload", handle: owner((_p, cx) => cx.core.settings.reload()) },
	{ name: "gateway.connect", http: "GET /gateway/connect", handle: owner((_p, cx) => ({ addresses: clientAddresses(cx.core), tokenEnv: cx.core.config.tokenEnv })) },
	{ name: "gateway.token", http: "POST /gateway/token", handle: owner((_p, cx) => gatewayToken(cx.core)) },
	{
		// The gateway keeps accepting the old token until it restarts, so the app saves this one for then.
		name: "gateway.newToken",
		http: "POST /gateway/token/new",
		handle: owner((_p, cx) => {
			const t = cx.core.secrets.newToken();
			return { token: t.value, tokenEnv: t.name, restartNeeded: true };
		}),
	},
	{
		name: "gateway.logs",
		http: "GET /gateway/logs",
		handle: owner((p) => ({ lines: recentLogs(p.optInt("lines", { min: 1, max: 500 }) ?? 200) })),
	},
	{
		name: "gateway.usage",
		http: "GET /gateway/usage",
		handle: owner(async (p, cx) => {
			const days = p.optInt("days", { min: 1, max: 366 }) ?? 30;
			const profileId = p.optStr("profileId");
			const profiles = profileId ? [profileOf(cx, profileId)] : cx.core.profiles.list().filter((b) => !b.isPeer);
			// A member's profile keeps its chats on its own machine: nothing to count here.
			return usageReport(cx.core, profiles.filter((b) => !b.remote).map((b) => b.name), days);
		}),
	},
	{ name: "keys.list", http: "GET /keys", handle: owner(async (_p, cx) => ({ items: (await cx.core.secrets.list()).map((k) => keyJson(cx.core, k)), nextCursor: null })) },
	{
		name: "keys.set",
		http: "PUT /keys/:name",
		handle: owner(async (p, cx) => {
			const name = keyName(cx, p);
			const alsoOn = p.optList("alsoOn") ?? [];
			const value = p.optStr("value") ?? "";
			const node = networkNode(p, cx);
			if (node) {
				if (alsoOn.length > 0) throw new ApiError("invalid_params", "Give node (that machine only) or alsoOn (here and on those), not both.");
				return { node, ...(await setKeyOn(cx.core, node, name, value)) };
			}
			const { restartNeeded } = cx.core.secrets.set(name, value);
			// Asked next, sign-ins and profiles already count the key.
			await cx.core.logins.settled();
			const key = await keyOf(cx, name);
			return { key, restartNeeded, members: await sendKey(cx.core, name, value, alsoOn) };
		}),
	},
	{
		// Which of this machine's profiles and bots may use the key in web requests.
		name: "keys.setProfiles",
		http: "PUT /keys/:name/profiles",
		handle: owner(async (p, cx) => {
			const name = secretName(p);
			const ids = p.optList("profileIds");
			const bots = p.optList("botIds");
			if (ids === undefined && bots === undefined) throw new ApiError("invalid_params", "Give profileIds, botIds or both (an empty list takes the key from all of them).");
			const profiles = ids?.map((id) => profileOf(cx, id));
			const remote = (profiles ?? []).filter((b) => b.remote);
			if (remote.length > 0) throw new ApiError("invalid_params", `${remote.map((b) => b.displayName).join(", ")} ${remote.length === 1 ? "is" : "are"} on another machine; give keys there, in that machine's own settings.`);
			await cx.core.profileKeys.setUsers(name, { profiles: profiles?.map((b) => b.name), bots });
			return { key: await keyOf(cx, name) };
		}),
	},
	{
		// The sites the key may be sent to; a request for another one asks the owner.
		name: "keys.setSites",
		http: "PUT /keys/:name/sites",
		handle: owner(async (p, cx) => {
			const name = secretName(p);
			const sites = p.optList("sites");
			if (sites === undefined) throw new ApiError("invalid_params", "sites is required (an empty list means every site is asked about).");
			cx.core.profileKeys.setSites(name, sites);
			return { key: await keyOf(cx, name) };
		}),
	},
	{
		name: "keys.send",
		http: "POST /keys/:name/send",
		handle: owner(async (p, cx) => ({ members: await sendSavedKey(cx.core, p.str("name"), p.optList("to") ?? []) })),
	},
	{
		name: "keys.hint",
		http: "POST /keys/:name/hint",
		handle: owner((p, cx) => ({ hint: cx.core.secrets.hint(p.str("name")) })),
	},
	{
		name: "keys.delete",
		http: "DELETE /keys/:name",
		handle: owner(async (p, cx) => {
			const name = keyName(cx, p);
			const { restartNeeded } = await cx.core.profileKeys.remove(name);
			await cx.core.logins.settled();
			return { key: await keyOf(cx, name), restartNeeded };
		}),
	},
	{
		name: "reviews.list",
		http: "GET /reviews",
		handle: owner((p, cx) => {
			const rows = cx.core.reviewLog.list({ outcome: p.optEnum("outcome", REVIEW_OUTCOMES), limit: p.optInt("limit", { min: 1, max: 500 }) ?? 100 });
			const day = cx.core.reviewLog.counts(Date.now() / 1000 - 86_400);
			return {
				items: rows.map(reviewJson),
				lastDay: { autoAllowed: day.auto_allowed ?? 0, asked: day.asked ?? 0, unavailable: day.unavailable ?? 0 },
				active: cx.core.reviewer.active(),
			};
		}),
	},
	{
		name: "jobs.list",
		http: "GET /jobs",
		handle: owner((p, cx) => {
			const profileId = p.optStr("profileId");
			const jobs = cx.core.scheduler.list(profileId ? profileOf(cx, profileId).name : undefined);
			return { items: jobs.map((j) => jobJson(cx.core.scheduler, j)), nextCursor: null };
		}),
	},
	{ name: "jobs.get", http: "GET /jobs/:id", handle: owner((p, cx) => ({ job: job(cx, p.str("id")) })) },
	{
		name: "jobs.create",
		http: "POST /jobs",
		handle: owner((p, cx) => {
			const patch = jobPatch(p);
			const profile = patch.profile ?? profileOf(cx, undefined).name;
			const created = cx.core.scheduler.create({ ...patch, profile, name: p.str("name"), prompt: p.str("prompt"), schedule: p.str("schedule") });
			return { job: job(cx, created.id) };
		}),
	},
	{
		name: "jobs.update",
		http: "PATCH /jobs/:id",
		handle: owner((p, cx) => {
			const updated = cx.core.scheduler.update(p.str("id"), jobPatch(p));
			return { job: job(cx, updated.id) };
		}),
	},
	{
		name: "jobs.delete",
		http: "DELETE /jobs/:id",
		handle: owner((p, cx) => {
			const id = cx.core.scheduler.require(p.str("id")).id;
			cx.core.scheduler.delete(id);
			return { deleted: true, id };
		}),
	},
	{
		name: "jobs.runs",
		http: "GET /jobs/:id/runs",
		handle: owner((p, cx) => {
			const j = cx.core.scheduler.require(p.str("id"));
			return { items: cx.core.scheduler.runs(j.id, p.optInt("limit", { min: 1, max: 200 }) ?? 20).map((r) => runJson(r, j)), nextCursor: null };
		}),
	},
	{
		// Answers once the run has started; the app follows `jobs.changed` events for the rest.
		name: "jobs.run",
		http: "POST /jobs/:id/run",
		handle: owner(async (p, cx) => {
			const j = cx.core.scheduler.require(p.str("id"));
			const run = await cx.core.scheduler.trigger(j.id);
			return { run: runJson(run, cx.core.scheduler.require(j.id)) };
		}),
	},
	{
		name: "jobs.pause",
		http: "POST /jobs/:id/pause",
		handle: owner((p, cx) => ({ job: job(cx, cx.core.scheduler.setEnabled(p.str("id"), false).id) })),
	},
	{
		name: "jobs.resume",
		http: "POST /jobs/:id/resume",
		handle: owner((p, cx) => ({ job: job(cx, cx.core.scheduler.setEnabled(p.str("id"), true).id) })),
	},
	{ name: "files.list", http: "GET /files", handle: owner(listFiles) },
	{ name: "files.content", http: "GET /files/content", handle: owner((p, cx) => fileAnswer(cx, absolute(p.str("path")))) },
	{
		// A file of the chat's profile's workspace (a picture a reply names). The member that started the chat may open it too.
		name: "sessions.file",
		http: "GET /sessions/:id/files/content",
		members: true,
		forward: true,
		remote: async (p, cx, row) => {
			const r = (await cx.core.memberChats.forward(row, "sessions.file", { path: p.str("path") })) as { name: string; mime: string; data: string };
			return cx.request ? new RawBody(Buffer.from(r.data, "base64"), r.mime, r.name) : r;
		},
		handle: (p, cx) => {
			const row = localSession(cx, p.str("id"));
			const profile = cx.core.profiles.get(row.profile);
			if (!profile?.workspace || profile.isPeer) throw new ApiError("not_found", "This chat's profile has no workspace here.");
			const path = p.str("path");
			return fileAnswer(cx, isAbsolute(path) ? path : join(profile.workspace, path), row.profile);
		},
	},
	{ name: "software.status", http: "GET /software", handle: owner((_p, cx) => softwareJson(cx.core, cx.core.updates.status())) },
	{ name: "pi.status", http: "GET /pi", handle: owner((_p, cx) => piJson(cx.core.piUpdates.status())) },
	{ name: "pi.check", http: "POST /pi/check", handle: owner(async (_p, cx) => piJson(await cx.core.piUpdates.check())) },
	{ name: "pi.dismiss", http: "POST /pi/dismiss", handle: owner((p, cx) => piJson(cx.core.piUpdates.dismiss(p.str("version")))) },
	{ name: "actions.start", http: "POST /actions", handle: owner(startAction) },
	{
		name: "actions.get",
		http: "GET /actions/:id",
		handle: owner((p, cx) => {
			const id = p.str("id");
			const a = loadAction(cx.core, `run.${id}`);
			if (!a) throw new ApiError("not_found", `No action with id ${id}.`);
			return { action: actionJson(id, a) };
		}),
	},
];
