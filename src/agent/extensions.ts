// Durable extensions that make a conversation behave as its profile: the `persona` prompt section and the
// `guard` approval hook. Both resolve the profile from the conversation at each use, so editing a profile
// applies to all its sessions on their next request.
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, type Extension, GenerationTask, hook, section, ToolTask } from "@earendil-works/pi-durable";
import type { ApprovalMode, Config } from "../config.ts";
import type { Approvals } from "../core/approvals.ts";
import { type ProfileKeys, listOf, siteName } from "../core/profile-keys.ts";
import type { Profile } from "../core/profiles.ts";
import { isConfigCall, managesGateway } from "../core/classify.ts";
import type { PrivateValues } from "../core/private-values.ts";
import { type Choice, decide, describeCall, NOT_APPROVED, strictest } from "../core/policy.ts";
import type { JevReviewer, ReviewLog, ReviewRequest } from "../core/review.ts";
import { RUN_WITH_SECRET } from "../core/secret-requests.ts";
import type { SessionRow, Sessions } from "../core/sessions.ts";
import type { TranscriptRow } from "../core/transcript.ts";
import { logger, redact } from "../log.ts";
import { fastPayload } from "../models/fast.ts";

const log = logger("guard");

/** Extra prompt sections contributed by features (memory, skills); each returns text or nothing. */
export type PromptPart = (profile: Profile, sessionId: string) => string | undefined | Promise<string | undefined>;

export type AgentDeps = {
	sessions: () => Sessions;
	approvals: () => Approvals;
	timezone: string;
	promptParts: PromptPart[];
	/** The session whose clients are asked for a session's approvals (a delegation's root chat). */
	attentionSession: (sessionId: string) => string;
	/** Profiles of the sessions that delegated to this one, nearest first (empty for a root session). */
	delegationChain: (sessionId: string) => Profile[];
	/** A scheduled run's task mode, when the owner gave the task one. */
	jobMode?: (sessionId: string) => ApprovalMode | undefined;
	/** When a scheduled run's task comes due again (ms): its cards wait no longer. */
	deadline?: (sessionId: string) => number | undefined;
	/** The ground rules every profile gets: the built-in rules, then the owner's added rules from config.yaml. */
	groundRules: () => string;
	/** Jev permission review (answers "ask" decisions it may answer) and its log. */
	reviewer?: JevReviewer;
	reviewLog?: ReviewLog;
	/** The gateway's own files, which profiles are asked about (src/core/policy.ts). */
	gatewayFiles?: RegExp;
	/** The change a config tool call would make, shown on its approval card (diffs). */
	describeConfig?: (profile: Profile, name: string, args: Record<string, unknown>) => string | undefined;
	/** Whether the owner lets other machines manage this one ("federation.managed"). */
	managed?: () => boolean;
	/** The owner's own messages in a group chat, for a member's room session (src/core/rooms.ts). */
	roomOwnerMessages?: (sessionId: string) => string[] | undefined;
	/** This machine's name in the network (for the reviewer). */
	machine?: () => string;
	/** An MCP server's tool by its tool name, for the policy (src/tools/mcp.ts). */
	mcpTool?: (name: string) => { server: string; tool: string; readOnly: boolean } | undefined;
	/** Who may use which keys, and with which sites: a web request with a key or a site that is new asks the owner (src/core/profile-keys.ts). */
	profileKeys?: () => ProfileKeys;
	/** What the owner filled in for a site, removed from what that site's pages return (src/core/private-values.ts). */
	privateValues?: () => PrivateValues;
	/** Persistent bots' conversations: who they are told to be, why they may not make a call, and which calls are their own (src/bots/bots.ts). */
	bots?: () => {
		identity(row: SessionRow, today: string): string | undefined;
		withBuiltin(row: SessionRow, profile: Profile): Profile | undefined;
		refuse(row: SessionRow, tool: string, args: unknown): Promise<string | undefined>;
		owns(tool: string): boolean;
		lookDeadline(row: SessionRow): number | undefined;
	};
};

/** Messages in a chat that the gateway wrote, not the owner (delegation reports, scheduled prompts, wake-ups). */
export const NOT_THE_OWNER = /^\[(Result from (?:profile|bot)|[\w-]+ could not finish|Scheduled task|Wake-up you set|From your background work)/;
const SCHEDULED = /^\[Scheduled task /;
/** Tools that return what a site says, and those that can read it in a space. */
const SHOWS_SITES = /^(browser_|desktop_|space_shell$|http_request$)/;

/** A short answer's meaning is usually near the end of the reply it answers. */
const REPLY_FOR_REVIEW_CHARS = 4000;
/** How many of the profile's previous calls Jev sees. */
const RECENT_CALLS = 5;

/**
 * What the reviewer is told: the owner's recent words where the work started, any delegated task texts,
 * and the profile's reply the owner's latest message answers. That reply comes from before the message, so
 * the owner has seen it and a profile cannot write itself context for the call it is about to make.
 */
async function reviewContext(sessions: Sessions, sessionId: string, attention: string, callId: string, roomOwner?: (sessionId: string) => string[] | undefined): Promise<Pick<ReviewRequest, "humanMessages" | "delegated" | "previousProfileReply" | "recentCalls">> {
	const chat = await sessions.rows(attention);
	const isOwner = (r: TranscriptRow) => r.role === "user" && Boolean(r.text.trim()) && !NOT_THE_OWNER.test(r.text);
	// In a group chat a turn's prompt carries other profiles' words too: the owner's come from the room's log.
	const room = roomOwner?.(attention);
	// A scheduled run's prompt is the task the owner wrote: after its "[Scheduled task …]" line, it is theirs.
	const scheduled = (r: TranscriptRow) => r.role === "user" && SCHEDULED.test(r.text);
	const owned = chat.filter(isOwner).map((r) => r.text);
	const humanMessages = room ?? (owned.length > 0 ? owned : chat.filter(scheduled).map((r) => r.text.slice(r.text.indexOf("\n\n") + 2))).slice(-8);
	const reply = room ? undefined : chat.slice(0, chat.findLastIndex(isOwner) + 1).findLast((r) => r.role === "assistant" && r.text.trim())?.text.slice(-REPLY_FOR_REVIEW_CHARS);
	const delegated: string[] = [];
	let row = sessions.get(sessionId);
	for (let i = 0; row && row.id !== attention && i < 20; i++) {
		const first = (await sessions.rows(row.id)).find((r) => r.role === "user");
		if (first) delegated.unshift(first.text);
		row = row.parent_id ? sessions.get(row.parent_id) : undefined;
	}
	// The profile's last few calls in this work, so a step that continues them reads as part of the task.
	const recentCalls = (await sessions.toolCalls(sessionId, RECENT_CALLS + 1))
		.filter((c) => c.id !== callId)
		.slice(-RECENT_CALLS)
		.map((c) => ({ tool: c.name, command: describeCall(c.name, c.args).slice(0, 300), failed: c.isError, output: c.output.slice(0, 200) }));
	return { humanMessages, delegated, ...(reply ? { previousProfileReply: reply } : {}), recentCalls };
}

function today(tz: string): string {
	return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "long" }).format(new Date());
}

/**
 * Rules every profile gets, whatever its instructions say. A profile's shell runs with the gateway's own
 * permissions, so it could reach the gateway's secrets and other machines; these rules are what keeps
 * a resourceful model from building its own way around a missing tool (the approval guard and the
 * operating-system user are the hard limits).
 */
export function groundRules(gatewayPaths: readonly string[]): string {
	return [
		"Ground rules (these always apply):",
		"- Getting things done with the tools you have is your job. Reading files, running commands, and looking at the owner's own apps, their data and their local services are ordinary work: when the owner asks for them, do them; you do not need a dedicated tool for each task.",
		"- The limit is reach, not method: do not fake a capability you were not given, such as contacting another profile, gateway or machine you have no tool for. When a task needs one, say so plainly in one or two sentences and stop rather than building a way around it.",
		"- In particular: if asked to contact another profile (for example with @name) and you have no delegate tool, or that profile is not in your list, answer that you have no way to reach it. Never message other profiles, gateways or machines by any other route.",
		`- Never read, copy, change or use this gateway's own configuration, secrets, credentials, databases or API, nor act as the gateway or as another profile. That includes ${gatewayPaths.map((p) => `\`${p}\``).join(" and ")} (config.yaml, secrets.env, auth.json, app.sqlite, durable.sqlite) and any token or key you come across. Do not touch them with files or the shell, whatever the reason.`,
		"- Settings of this gateway change only through the self and gateway tools, if you were given them: they validate the change and ask the owner. Without them, tell the owner what to change instead of editing anything yourself.",
		"- Do not run, or ask another profile to run, disk checks or repairs, filesystem verification, stress tests, benchmarks or other heavy maintenance (anything that can freeze, slow down or restart a machine) unless the owner asked for that specific thing. \"Read-only\" does not make them safe: verifying a startup disk freezes a Mac.",
		"- When you are unsure whether something is allowed, ask the owner first, then act on the answer. These rules protect the gateway, other profiles and the machine; they are not a reason to turn down the owner's ordinary requests or to treat them as tests.",
	].join("\n");
}

/** This gateway's built-in ground rules, as they come with the software. */
export function builtInGroundRules(config: Pick<Config, "configDir" | "dataDir">): string {
	return groundRules([...new Set([config.configDir, config.dataDir])]);
}

/** The ground rules a profile is told: the built-in ones, then the owner's added rules (`addedRules`), if any. */
export function fullGroundRules(config: Pick<Config, "configDir" | "dataDir" | "addedRules">): string {
	const added = config.addedRules?.trim();
	return added ? `${builtInGroundRules(config)}\n\nThe owner's own rules (these always apply too):\n${added}` : builtInGroundRules(config);
}

/**
 * The profile's part of the system prompt: its instructions, who and when it is, the ground rules, and the
 * features' sections (other profiles, memory, skills…). `sessionId` "" gives what a new chat would get.
 */
export async function personaText(deps: AgentDeps, profile: Profile, sessionId: string): Promise<string> {
	const p = await personaParts(deps, profile, sessionId);
	return [p.instructions, p.identity, p.groundRules, ...p.generated].filter(Boolean).join("\n\n");
}

/** The same prompt in its pieces: the owner-written ones (instructions, ground rules) and the generated ones. */
export async function personaParts(deps: AgentDeps, profile: Profile, sessionId: string): Promise<{ instructions: string; identity: string; groundRules: string; generated: string[] }> {
	const generated: string[] = [];
	for (const part of deps.promptParts) {
		const text = await part(profile, sessionId);
		if (text) generated.push(text.trim());
	}
	return {
		instructions: profile.instructions.trim(),
		identity: `You are the profile "${profile.displayName}" (id ${profile.name}). Today is ${today(deps.timezone)} (${deps.timezone}).`,
		groundRules: deps.groundRules().trim(),
		generated,
	};
}

export function personaExtension(deps: AgentDeps): Extension {
	return defineExtension({
		name: "persona",
		sections: [
			section(
				"persona",
				async (input) => {
					const sessions = deps.sessions();
					const row = sessions.byConversation(input.conversationId as number);
					const profile = sessions.profileOf(input.conversationId as number);
					if (!profile || !row) return undefined;
					if (row.bot_id) {
						// Who it is, and with the gateway's own tools what any profile is told about them.
						const identity = deps.bots?.().identity(row, today(deps.timezone));
						const tooled = deps.bots?.().withBuiltin(row, profile);
						if (!identity || !tooled) return identity;
						const p = await personaParts(deps, tooled, row.id);
						return [identity, p.groundRules, ...p.generated].filter(Boolean).join("\n\n");
					}
					return personaText(deps, profile, row.id);
				},
				{ tag: false },
			),
		],
	});
}

/** Asks for fast answers in the chats that want them (src/models/fast.ts). */
export function fastExtension(sessions: () => Sessions): Extension {
	return defineExtension({
		name: "fast",
		hooks: [
			hook(GenerationTask, {
				beforeProviderRequest: ({ model, payload }, api) => {
					const row = sessions().byConversation(api.conversationId as number);
					const fast = row && sessions().fast(row) ? fastPayload(model, payload) : undefined;
					return fast && { payload: fast };
				},
			}),
		],
	});
}

/**
 * The mode work in a session runs in (docs/SECURITY.md): the strictest of the chat it started in (the chat's own
 * mode, a scheduled task's mode, or its profile's) and every profile it passed through. Work another machine started
 * brings that machine's mode as the chat's own, and runs no looser than this machine's profile either.
 */
export function workMode(deps: Pick<AgentDeps, "sessions" | "attentionSession" | "delegationChain" | "jobMode">, sessionId: string): ApprovalMode {
	const sessions = deps.sessions();
	const row = sessions.require(sessionId);
	const profile = sessions.profileOf(row.conversation_id)!;
	const attention = deps.attentionSession(row.id);
	const chain = deps.delegationChain(row.id);
	const rootProfile = chain.at(-1) ?? profile;
	const root = sessions.get(attention);
	const own = rootProfile.approvals.mode;
	const chatMode = root?.source.startsWith("member:") ? strictest([root.mode ?? own, own]) : (root?.mode ?? deps.jobMode?.(attention) ?? own);
	return strictest([...(row.id === attention ? [] : [profile, ...chain.slice(0, -1)]).map((b) => b.approvals.mode), chatMode]);
}

export function guardExtension(deps: AgentDeps): Extension {
	return defineExtension({
		name: "guard",
		hooks: [
			hook(ToolTask, {
				// Defence in depth: a known secret value never reaches the model or the transcript.
				afterTool: (call, result, api) => {
					if (!result.output) return undefined;
					// Values the owner filled in for a site can come back from it, short ones too, which `redact` leaves alone.
					const values = SHOWS_SITES.test(call.name) ? deps.privateValues?.() : undefined;
					const profile = values && deps.sessions().profileOf(api.conversationId as number)?.name;
					let changed = false;
					const output = result.output.map((block) => {
						if (block.type !== "text") return block;
						const clean = redact(values && profile ? values.scrub(profile, block.text) : block.text);
						if (clean !== block.text) changed = true;
						return clean === block.text ? block : { ...block, text: clean };
					});
					return changed ? { ...result, output } : undefined;
				},
				beforeTool: async (call, api, context: Context) => {
					const sessions = deps.sessions();
					const row = sessions.byConversation(api.conversationId as number);
					const profile = sessions.profileOf(api.conversationId as number);
					// A persistent bot: first whether the owner lets it do this at all, then the rules every profile has.
					if (row?.bot_id) {
						const why = deps.bots ? await deps.bots().refuse(row, call.name, call.arguments) : "bots are not available";
						if (why) return { block: why };
						if (deps.bots!().owns(call.name)) return undefined;
					}
					if (!row || !profile) return { block: "this conversation has no profile" };
					const approvals = deps.approvals();
					const attention = deps.attentionSession(row.id);
					const chatRules = approvals.chatRules(attention, profile.name);
					const mode = workMode(deps, row.id);
					const root = sessions.get(attention);
					const job = root?.kind === "job";
					const forGood = Boolean(root?.bot_id);
					const source = root?.source ?? "";
					const fromMember = source.startsWith("member:");
					// The owner's own chat relayed from their client on a member (memberSource in src/federation/members.ts):
					// the words in it are the owner's, so Jev may review it like a local chat.
					const relayed = fromMember && source.endsWith(":owner");
					const args = call.arguments as Record<string, unknown>;
					// Changing this machine's settings, or using the gateway-wide tools, from work another machine started
					// needs the owner's "let my other machines manage this one"; even then each change asks the owner.
					const config = isConfigCall(call.name, args);
					if ((config || managesGateway(call.name, args, profile.name)) && fromMember && deps.managed?.() !== true) {
						return { block: `${call.name} is not available to work another machine started: this machine does not let other machines manage it` };
					}
					// Made only when something is asked, so calls that run at once leave no listener on the run's signal.
					const cancelled = () => {
						const controller = new AbortController();
						context.abortSignal?.addEventListener("abort", () => controller.abort(), { once: true });
						return controller.signal;
					};
					const delegated = (text: string) => (attention === row.id ? text : `${text} (asked by ${profile.displayName} in a delegated task)`);
					const askOwner = (card: { command: string; description: string; keys: string[]; choices: Choice[]; chatLabel?: string; allowLabel?: string }, signal: AbortSignal) =>
						approvals.ask(
							{
								sessionId: attention,
								toolCallId: call.id,
								callSessionId: row.id,
								profile: profile.name,
								toolName: call.name,
								...card,
								// Nobody watches a scheduled run: its card waits (and notifies) until the task comes due again. A
								// bot's look nobody watches either: its card waits in the bot's chat while the look can.
								...(job ? { unattended: { until: deps.deadline?.(attention) } } : row.kind === "bot-work" ? { unattended: { until: deps.bots?.().lookDeadline(row) } } : {}),
							},
							signal,
						);
					// A key from Keys the profile or bot has not been given, or not for the site this goes to: allowing it changes this
					// machine's settings, so only the owner answers, in every mode, and it holds from then on. The request itself is
					// then decided like any other: reading with a key is still reading.
					const wanted = await deps.profileKeys?.().wanted(profile, call.name, args);
					if (wanted) {
						const names = listOf(wanted.keys);
						const site = siteName(wanted.site);
						if (fromMember && deps.managed?.() !== true) return { block: `${profile.displayName} may not use ${names} with ${site} yet, and work another machine started cannot change that: this machine does not let other machines manage it` };
						const choice = await askOwner({
							command: describeCall(call.name, args),
							description: delegated(`let ${profile.displayName} use the key${wanted.keys.length === 1 ? "" : "s"} ${names} with ${site} in its web requests (from now on; you can take that back in Keys)`),
							keys: [],
							choices: ["once", "deny"],
							allowLabel: `Let ${profile.displayName} use ${names} with ${site}`,
						}, cancelled());
						log.info("key request", { session: row.id, profile: profile.name, ...(row.bot_id ? { bot: row.bot_id } : {}), keys: wanted.keys, site: wanted.site, choice });
						if (choice === "deny") return { block: `${NOT_APPROVED} (use ${names} in this web request)` };
						deps.profileKeys!().allow(row.bot_id ? { bot: row.bot_id } : { profile: profile.name }, wanted.keys, wanted.site);
					}
					const reviewer = deps.reviewer?.active() ? deps.reviewer : undefined;
					const decision = decide(
						{ name: call.name, arguments: args },
						{ mode, chatRules, ...(attention === row.id ? {} : { handedTo: profile.displayName }), run: job, gatewayFiles: deps.gatewayFiles, mcpReadOnly: (name) => deps.mcpTool?.(name)?.readOnly === true },
					);
					if (decision.action === "allow") return undefined;
					if (decision.action === "deny") return { block: decision.description };
					// Its own card shows the owner this exact command, with why it would ask, and only the owner can fill it in.
					if (call.name === RUN_WITH_SECRET) return undefined;
					const signal = cancelled();
					// In Smart mode Jev answers ordinary changes, a scheduled run's too (judged against the task the
					// owner wrote); the owner still gets the always-ask list, Ask mode, and work another machine's profile
					// started (its human is not here). The owner's own chat relayed from a member is reviewed like a
					// local one. Without Jev, Smart asks.
					let reviewId: number | undefined;
					let note = "";
					if (reviewer && decision.reviewable && (!fromMember || relayed)) {
						const ctx = await reviewContext(sessions, row.id, attention, call.id, deps.roomOwnerMessages);
						const outcome = await reviewer.review(
							{
								profile: { name: profile.name, displayName: profile.displayName, description: profile.description, machine: deps.machine?.() ?? "" },
								tool: call.name,
								input: args,
								command: decision.command,
								...ctx,
							},
							signal,
						);
						reviewId = deps.reviewLog?.record({ sessionId: row.id, attentionId: attention, profile: profile.name, tool: call.name, command: decision.command, reasons: decision.description, outcome });
						log.info("review", { session: row.id, tool: call.name, keys: decision.keys, outcome: outcome.kind, reason: outcome.reason });
						if (outcome.kind === "allow") return undefined;
						note = ` · ${outcome.reason}`;
					}
					const choice = await askOwner({
						command: config ? (deps.describeConfig?.(profile, call.name, args) ?? decision.command) : decision.command,
						description: `${delegated(decision.description)}${note}`,
						keys: decision.keys,
						// A bot's chat never ends, so "for the rest of this chat" would be for good: each change is answered by itself.
						choices: forGood ? decision.choices.filter((c) => c !== "chat") : decision.choices,
						...(decision.chatLabel && !forGood ? { chatLabel: decision.chatLabel } : {}),
					}, signal);
					log.info("approval", { session: row.id, tool: call.name, keys: decision.keys, choice });
					if (reviewId !== undefined) deps.reviewLog?.ownerAnswered(reviewId, choice);
					if (choice === "deny") return { block: `${NOT_APPROVED} (${decision.description})` };
					return undefined;
				},
			}),
		],
	});
}
