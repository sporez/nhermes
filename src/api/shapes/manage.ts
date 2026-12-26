// Wire shapes of the gateway upkeep resources (docs/API.md "Gateway"): settings, keys, scheduled tasks,
// workspace files, software and actions. Times leave as Unix milliseconds. No key value is in any of them,
// only whether it is set and the last characters that tell keys apart.
import { builtInGroundRules } from "../../agent/extensions.ts";
import type { Core } from "../../app.ts";
import type { ActionRecord } from "../../core/actions.ts";
import { ms } from "../../core/job-shapes.ts";
import type { ReviewRow } from "../../core/review.ts";
import type { SecretInfo } from "../../core/secrets.ts";
import type { PiStatus } from "../../core/pi-updates.ts";
import type { SoftwareStatus } from "../../core/updates.ts";
import { redact } from "../../log.ts";
import { VERSION } from "../../version.ts";

export function gatewaySettingsJson(core: Core) {
	const c = core.config;
	return {
		node: core.members.self().name,
		timeZone: c.timezone,
		defaults: { model: c.defaults.model, thinking: c.defaults.thinking, approvals: c.defaults.approvals, approvalTimeoutS: c.defaults.approvalTimeoutS, questionTimeoutS: c.defaults.questionTimeoutS },
		hiddenModelProviders: c.modelLists.hide,
		chatTitles: c.chatTitles,
		replySuggestions: c.replySuggestions,
		addedRules: c.addedRules ?? null,
		builtInGroundRules: builtInGroundRules(c),
		review: { enabled: c.review.enabled, allowThreshold: c.review.allowThreshold, timeoutMs: c.review.timeoutMs, keyEnv: c.review.keyEnv, keySet: Boolean(c.review.keyEnv && process.env[c.review.keyEnv]) },
	};
}

/** Who may use a key in web requests, and the sites it may go to. */
export const keyUse = (core: Core, name: string) => ({ profileIds: core.profileKeys.profilesWith(name), botIds: core.profileKeys.botsWith(name), sites: core.profileKeys.sites(name) });

export function keyJson(core: Core, k: SecretInfo) {
	let hint: string | null = null;
	if (k.set) {
		try {
			hint = core.secrets.hint(k.name);
		} catch {
			// Set in the file but not in this process's environment yet.
		}
	}
	return { name: k.name, set: k.set, source: k.source, description: k.description, usedBy: k.usedBy, hint, ...keyUse(core, k.name), forProfiles: k.forProfiles };
}

export function softwareJson(core: Core, s: SoftwareStatus) {
	const restartReason = core.updates.canRestart ? null : "This gateway is not run by systemd or launchd, so it cannot restart itself; do it on its machine.";
	return {
		version: VERSION,
		commit: s.current ? { hash: s.current.hash, subject: s.current.subject, date: ms(s.current.date) } : null,
		branch: s.branch ?? null,
		behind: s.available.length,
		commits: s.available.map((c) => ({ hash: c.hash, subject: c.subject, date: ms(c.date) })),
		lastCheck: ms(s.lastCheck),
		previous: s.previous ? { hash: s.previous.hash, subject: s.previous.subject, date: ms(s.previous.date) } : null,
		canUpdate: s.updatable,
		canRestart: core.updates.canRestart,
		reason: (!s.updatable ? s.reason : restartReason) ?? null,
		running: core.sessions.runningCount(),
	};
}

/** Pi, the engine's packages, on this machine: the release it runs and the newest one out (core/pi-updates.ts). */
export function piJson(s: PiStatus) {
	return {
		installed: s.installed,
		pinned: s.pinned,
		latest: s.latest,
		notesUrl: s.notesUrl,
		lastCheck: ms(s.lastCheck),
		available: s.available,
		dismissed: s.dismissed,
		notify: s.notify,
		canUpdate: s.canUpdate,
		reason: s.reason,
		runningActionId: s.running?.replace(/^run\./, "") ?? null,
		lastActionId: s.lastAction?.replace(/^run\./, "") ?? null,
	};
}

/** A permission review. `sessionId` is where the owner answers (as on an approval), `callSessionId` where the call ran. */
export function reviewJson(r: ReviewRow) {
	return {
		id: r.id,
		at: ms(r.at),
		sessionId: r.attention_id,
		callSessionId: r.session_id,
		profileId: r.profile,
		tool: r.tool,
		command: redact(r.command),
		reasons: r.reasons,
		outcome: r.outcome,
		pAllow: r.p_allow,
		pDeny: r.p_deny,
		confidence: r.confidence,
		detail: redact(r.detail),
		elapsedMs: r.elapsed_ms,
		ownerChoice: r.owner_choice,
	};
}

export function actionJson(id: string, a: ActionRecord) {
	const done = a.finishedAt !== undefined;
	return {
		id,
		kind: a.kind ?? null,
		status: !done ? "running" : (a.exitCode ?? 0) === 0 ? "done" : "failed",
		startedAt: ms(a.startedAt),
		finishedAt: ms(a.finishedAt),
		exitCode: a.exitCode ?? null,
		lines: a.lines,
	};
}
