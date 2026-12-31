// Composition root: builds the core services around one Engine. `nhermes serve` and the tests use it.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import { defineExtension, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { type AgentDeps, fastExtension, fullGroundRules, guardExtension, personaExtension, type PromptPart, workMode } from "./agent/extensions.ts";
import { type Config, scrubbedShellEnv } from "./config.ts";
import { Approvals } from "./core/approvals.ts";
import { Attachments, type PdfRenderer } from "./core/attachments.ts";
import { PrivateValues } from "./core/private-values.ts";
import { ProfileKeys } from "./core/profile-keys.ts";
import { type Profile, Profiles } from "./core/profiles.ts";
import { Hub } from "./core/events.ts";
import { Logins } from "./core/logins.ts";
import { ProjectContext } from "./core/project-context.ts";
import { Projects } from "./core/projects.ts";
import { Rooms } from "./core/rooms.ts";
import { Scheduler } from "./core/scheduler.ts";
import { type ChatScope, Sessions } from "./core/sessions.ts";
import { ChatTitles } from "./core/chat-titles.ts";
import { ReplySuggestions } from "./core/reply-suggestions.ts";
import { ChatIndex } from "./core/chat-index.ts";
import { gatewayFilesPattern } from "./core/policy.ts";
import { JevReviewer, ReviewLog } from "./core/review.ts";
import { Secrets } from "./core/secrets.ts";
import { PiUpdates, type PiUpdatesOptions } from "./core/pi-updates.ts";
import { Updates, type UpdatesOptions } from "./core/updates.ts";
import { UpdateAll, type UpdateAllOptions } from "./federation/update-all.ts";
import { WakeUps } from "./core/wakeups.ts";
import { Settings } from "./core/settings.ts";
import { Members, type MembersOptions } from "./federation/members.ts";
import { MemberChats } from "./federation/chats.ts";
import { JobRoster } from "./federation/job-roster.ts";
import { McpRoster } from "./federation/mcp-roster.ts";
import { Nudges } from "./federation/nudge.ts";
import { Roster } from "./federation/roster.ts";
import { type AgentChange, Engine } from "./engine/engine.ts";
import { logger } from "./log.ts";
import { type ProviderCatalog, ProviderCatalogs } from "./models/catalogs.ts";
import { HostEnvs, hostsExtension } from "./remote/hosts.ts";
import { Spaces, type SpacesOptions } from "./spaces/spaces.ts";
import { SpaceViewer } from "./spaces/viewer.ts";
import { AppDb } from "./store/db.ts";
import { MemoryStore } from "./memory/memory.ts";
import type { Tuning } from "./mcp/connection.ts";
import { McpAuthStore } from "./mcp/auth-store.ts";
import { type McpEventSource, mcpEventSource } from "./mcp/event-source.ts";
import { McpServers } from "./mcp/servers.ts";
import { SharedMcp } from "./mcp/shared.ts";
import { callShared } from "./mcp/remote.ts";
import { McpSignIns } from "./mcp/sign-in.ts";
import { pickableModels } from "./models/pickable.ts";
import { VERSION } from "./version.ts";
import { type McpToolInfo, McpTools } from "./tools/mcp.ts";
import { isOwnGateway } from "./tools/own-gateway.ts";
import { NetworkNotifier } from "./federation/notify.ts";
import { FanoutNotifier, type Notification, type Notifier, type OptionalNotifier, PushoverNotifier } from "./notify/notifier.ts";
import { ApnsTransport } from "./notify/apns.ts";
import { Devices } from "./notify/devices.ts";
import { Presence } from "./notify/presence.ts";
import { Push } from "./notify/push.ts";
import { Skills } from "./skills/skills.ts";
import { type Delegation, delegateExtension } from "./tools/delegate.ts";
import { memoryFeature, memoryToolsLeftOut } from "./tools/memory.ts";
import { projectTools } from "./tools/projects.ts";
import { type AskDeps, askFeature } from "./tools/ask.ts";
import { cardsFeature } from "./tools/cards.ts";
import { scheduleFeature } from "./tools/schedule.ts";
import { secretsFeature } from "./tools/secrets.ts";
import { webFeature } from "./tools/web.ts";
import { restoreWakeUps, wakeFeature } from "./tools/wake.ts";
import { Bots } from "./bots/bots.ts";
import { BotAccess } from "./bots/access.ts";
import { BotServers } from "./bots/servers.ts";
import { botsFeature } from "./bots/tools.ts";
import { Browsers } from "./computer/browser.ts";
import { browserFeature } from "./tools/browser.ts";
import { desktopTools } from "./tools/desktop.ts";
import { spacesFeature } from "./tools/spaces.ts";
import { describeConfigCall, type SelfServices, selfFeature } from "./tools/self.ts";
import { skillsFeature } from "./tools/skills.ts";
import { coreToolGroups, type ToolGroups, toolsFor } from "./tools/index.ts";

const log = logger("app");

export type Core = {
	config: Config;
	db: AppDb;
	projects: Projects;
	projectContext: ProjectContext;
	engine: Engine;
	profiles: Profiles;
	sessions: Sessions;
	suggestions: ReplySuggestions;
	/** Pictures and files uploaded for a session's next prompt. */
	attachments: Attachments;
	hub: Hub;
	approvals: Approvals;
	models: Models;
	/** Provider sign-in sessions (nhermes auth, the panel). */
	logins: Logins;
	toolGroups: ToolGroups;
	deps: AgentDeps;
	hosts: HostEnvs;
	/** Disposable desktops profiles open on this host (src/spaces/). */
	spaces: Spaces;
	/** The owner's live views of spaces, here and on members (src/spaces/viewer.ts). */
	viewer: SpaceViewer;
	memory: MemoryStore;
	/** Search over every message of the owner's chats. */
	chatIndex: ChatIndex;
	skills: Skills;
	scheduler: Scheduler;
	/** Persistent bots: background assistants made from profiles, and their heartbeat (docs/PERSISTENT-BOTS.md). */
	bots: Bots;
	/** Wake-ups profiles set in their chats (wake_me). */
	wakeUps: WakeUps;
	/** Stops one task a chat handed to another profile (src/tools/delegate.ts). */
	stopTask: Delegation["stopTask"];
	/** Group chats between this gateway's profiles. */
	rooms: Rooms;
	notifier: Notifier;
	/** Only this gateway's own transports (no forwarding to a member). */
	localNotifier: Notifier;
	/** Push notifications to the owner's devices (src/notify/push.ts), straight from Apple. */
	push: Push;
	/** Which chats the owner has in front of them on a connected device (src/notify/presence.ts). */
	presence: Presence;
	/** The devices that get them from Apple, and the sender (src/notify/devices.ts, apns.ts). */
	devices: Devices;
	apns: ApnsTransport;
	browsers: Browsers;
	settings: Settings;
	members: Members;
	roster: Roster;
	/** The MCP servers members share with this machine, last known (docs/MCP-SHARED.md). */
	mcpRoster: McpRoster;
	jobRoster: JobRoster;
	/** Tells the members that this machine's scheduled tasks changed. */
	jobNudges: Nudges;
	/** The owner's chats with members' profiles on the client API. */
	memberChats: MemberChats;
	secrets: Secrets;
	/** Which profiles and bots may use which keys, and with which sites. */
	profileKeys: ProfileKeys;
	/** Providers whose model list is fetched once their key is set. */
	catalogs: ProviderCatalogs;
	reviewer: JevReviewer;
	reviewLog: ReviewLog;
	updates: Updates;
	/** Updating every machine of the network from this one (src/federation/update-all.ts). */
	updateAll: UpdateAll;
	/** Updates of Pi's packages on this machine, tried in a test copy first. */
	piUpdates: PiUpdates;
	/** MCP servers: connections, availability, tool snapshots. */
	mcp: McpServers;
	/** Signing in to the MCP servers that use OAuth, and out again. */
	mcpSignIns: McpSignIns;
	/** Their tools as Durable tools, by tool group `mcp:<server>`. */
	mcpTools: McpTools;
	/** What this machine shares of its MCP servers with its members, and the nudge when that changes. */
	sharedMcp: SharedMcp;
	agentFor(profile: Profile, scope?: ChatScope): AgentChange;
	close(): Promise<void>;
};

/** A feature module: tool groups, Durable extensions and prompt parts it contributes. */
export type Feature = {
	groups?: ToolGroups;
	/** Tools only persistent bots have (src/bots/tools.ts): in no group, so no profile is ever given one. */
	bots?: ToolRegistration[];
	/** Tools every profile has, whatever its tool groups (cards' `show`). */
	always?: ToolRegistration[];
	extensions?: Extension[];
	promptParts?: PromptPart[];
};

export type CoreOptions = {
	/** Model access; defaults to Pi's ModelRuntime over config.pi.authPath/modelsPath. */
	models?: Models;
	/** Durable DB path override (":memory:" for tests). */
	durablePath?: string;
	appDbPath?: string;
	/** Replaces SSH for remote hosts (tests connect to a local pi-env daemon). */
	connectHost?: ConstructorParameters<typeof HostEnvs>[1];
	/** Replaces the cua command and the daemon connection of spaces (tests). */
	spaces?: Partial<Omit<SpacesOptions, "config">>;
	/** Feature modules built once the late-bound services exist. */
	features?: (late: LateServices) => Feature[];
	/** Notification transport override (tests). */
	notifier?: Notifier;
	/** Apple's push servers (tests point them at a local server). */
	apnsHosts?: Record<"production" | "development", string>;
	/** How long after an approval is settled its push banners are replaced (tests shorten it). */
	pushSettleMs?: number;
	browserHeadless?: boolean;
	browserExecutable?: string;
	/** Software updates: the checkout, package install and restart (the CLI passes restart; tests replace the rest). */
	updates?: UpdatesOptions;
	/** How patiently every machine is updated (tests hurry it). */
	updateAll?: UpdateAllOptions;
	/** Pi updates: npm, the commands they run (tests replace both). Restart comes from `updates`. */
	piUpdates?: Pick<PiUpdatesOptions, "fetchJson" | "run" | "codeDir">;
	/** Replaces the HTTP call to Jev (tests). */
	reviewFetch?: typeof fetch;
	/** Membership clock/transport overrides (tests). */
	members?: MembersOptions;
	/** Provider catalogs and their HTTP call (tests). */
	catalogs?: ProviderCatalog[];
	catalogFetch?: typeof fetch;
	/** Replaces pdftoppm for PDF pages (tests). */
	renderPdf?: PdfRenderer;
	/** MCP connection timings and HTTP call (tests). */
	mcpTuning?: Partial<Tuning>;
	mcpFetch?: typeof fetch;
	/** How often persistent bots' heartbeat looks for due bots; 0 leaves it to the caller's tick() (tests). */
	botTickMs?: number;
	/** The clock wake_me sets times from (tests move it). */
	wakeClock?: () => number;
	/** How often a wake-up that waits for an MCP server's event asks for it (tests make it short). Milliseconds. */
	wakePollMs?: number;
};

/** Services features may reach at call time (they are created after the engine opens). */
export type LateServices = { sessions: () => Sessions; chatIndex: () => ChatIndex; profiles: () => Profiles; attachments: () => Attachments; agentFor: (profile: Profile, scope?: ChatScope) => AgentChange; bots: () => Bots; /** An MCP tool by its tool name. */ mcpTool: (name: string) => McpToolInfo | undefined; memory: () => MemoryStore; config: Config; db: AppDb; hub: Hub; spaces: () => Spaces; profileKeys: () => ProfileKeys; privateValues: () => PrivateValues; /** Ports this gateway's web server answers on (its panel is on them). */ ownPorts: () => number[] };

export async function loadModels(config: Config): Promise<Models> {
	const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
	return (await ModelRuntime.create({ authPath: config.pi.authPath, modelsPath: config.pi.modelsPath })) as unknown as Models;
}

/** The root session a run belongs to: where its owner is attending (delegations route approvals there). */
function rootSession(sessions: Sessions, id: string, bots?: Bots): string {
	let row = sessions.get(id);
	for (let i = 0; row?.parent_id && i < 20; i++) {
		const parent = sessions.get(row.parent_id);
		if (!parent) break;
		row = parent;
	}
	// A bot's background looks are never shown: what they need answered is asked in its chat.
	if (row?.kind === "bot-work") return bots?.chatOf(row) ?? row.id;
	return row?.id ?? id;
}

export async function createCore(config: Config, options: CoreOptions = {}): Promise<Core> {
	const db = new AppDb(options.appDbPath ?? join(config.dataDir, "app.sqlite"));
	const hub = new Hub();
	const profiles = new Profiles(config, db);
	const members = new Members(db, config, options.members);
	const roster = new Roster(db, members);
	const mcpRoster = new McpRoster(db, members, () => config.mcp.servers.map((s) => s.name));
	roster.also(() => mcpRoster.sync());
	const jobRoster = new JobRoster({ db, members, profiles, sessions: () => sessions!, changed: (node) => hub.publishGlobal({ type: "cron.changed", node }) });
	roster.also(() => jobRoster.sync());
	const jobNudges = new Nudges(members, "/federation/jobs/changed");
	// Only for this machine's own tasks: a member's reach the others from that member.
	hub.onGlobal((e) => {
		if (e.type === "cron.changed" && !e.node) jobNudges.all();
	});
	const reviewer = new JevReviewer(config, { fetch: options.reviewFetch });
	const reviewLog = new ReviewLog(db);
	const updates = new Updates(db, options.updates);
	const piUpdates = new PiUpdates(db, {
		dataDir: config.dataDir,
		codeDir: options.updates?.codeDir,
		...options.piUpdates,
		restart: options.updates?.restart,
		canRestart: () => updates.canRestart,
		changed: () => hub.publishGlobal({ type: "pi.changed" }),
	});
	profiles.setRemote(() => roster.list());
	let sharedMcp: SharedMcp | undefined;
	members.onChange(() => {
		void roster.sync().then(() => hub.publishGlobal({ type: "profiles.changed" }));
		sharedMcp?.changed();
		jobNudges.all();
	});
	const approvals = new Approvals(hub, db, config.defaults.approvalTimeoutS * 1000, () => config.defaults.questionTimeoutS * 1000);
	const models = options.models ?? (await loadModels(config));
	// Before any chat resumes, so one on a catalog model finds it.
	const catalogs = new ProviderCatalogs({ models, db, modelsPath: config.pi.modelsPath, catalogs: options.catalogs, fetch: options.catalogFetch });
	await catalogs.start();
	/** The providers this machine's own profiles are set to. */
	const usedProviders = () => new Set(profiles.list().filter((b) => !b.remote && !b.isPeer).map((b) => b.model.provider));
	// The notifier is built further down; the callback runs only when a model call fails, long after.
	let tellOwner: ((n: Notification) => Promise<void>) | undefined;
	const logins = new Logins({
		models,
		db,
		authPath: config.pi.authPath,
		keySources: { modelsPath: config.pi.modelsPath, catalogs: catalogs.keys() },
		usedProviders,
		listPending: (provider) => catalogs.pending(provider),
		onNeedsSignIn: (p) => {
			const node = members.self().name;
			void tellOwner?.({ title: `${p.name} needs signing in`, message: `${p.name} on ${node} needs signing in again. Sign in from the app, or the panel's Logins tab.`, signIn: { provider: p.id, node } }).catch(() => {});
		},
		onChange: (provider) => hub.publishGlobal({ type: "logins.changed", provider }),
		onNeedChange: (providers) => {
			const used = usedProviders();
			if (providers.some((p) => used.has(p))) hub.publishGlobal({ type: "profiles.changed" });
		},
	});
	catalogs.onNews((provider) => logins.providerListed(provider));
	// Keys lists what a provider reads once it is set, and before that when one of this machine's profiles waits for it.
	const secrets = new Secrets(config, db, catalogs.keys(), () => logins.providerKeys());
	await secrets.registerEnvironment();
	secrets.watch((name) => logins.keyChanging(name));
	secrets.onChange((name) => catalogs.keyChanged(name));
	const hosts = new HostEnvs(config.dataDir, options.connectHost);
	const spaces = new Spaces({ ...options.spaces, config: config.spaces, dataDir: config.dataDir });
	const viewer = new SpaceViewer({ spaces, memberTarget: (nodeId) => members.target(nodeId) });
	// A member's views close with its key, like its sockets (src/server.ts).
	members.onRevoke(() => viewer.dropMember((nodeId) => members.get(nodeId) !== undefined));

	let sessions: Sessions | undefined;
	const toolGroups = coreToolGroups();
	let mcpTools: McpTools | undefined;
	const agentFor = (profile: Profile, scope?: ChatScope): AgentChange => {
		const leftOut = scope ? memoryToolsLeftOut(scope) : [];
		const tools = [...toolsFor(toolGroups, profile.toolGroups), ...alwaysTools].filter((t) => !leftOut.includes(t.name));
		if (scope?.project) tools.push(...contextTools);
		// Deferred MCP tools are found with tool_search.
		if (mcpTools && tools.some((t) => t.deferred)) tools.push(mcpTools.searchTool);
		return { model: profile.model, thinkingLevel: profile.thinking as AgentChange["thinkingLevel"], cwd: HostEnvs.isRemote(profile) ? undefined : profile.workspace, tools };
	};
	const ownPorts = (): number[] => {
		const ports = new Set<number>([config.server.port]);
		try {
			const p = Number(new URL(members.self().url).port);
			if (p) ports.add(p);
		} catch {
			// an unparsable node url adds no port
		}
		return [...ports];
	};
	const mcp = new McpServers({
		db,
		servers: () => config.mcp.servers,
		version: VERSION,
		refuse: async (url) => ((await isOwnGateway(url, ownPorts())) ? "the URL points at this gateway itself" : undefined),
		fetch: options.mcpFetch,
		tuning: options.mcpTuning,
		auth: new McpAuthStore(join(config.dataDir, "mcp-auth.json")),
	});
	secrets.onChange((name) => mcp.keyChanged(name));
	const mcpSignIns = new McpSignIns({
		servers: mcp,
		configs: () => config.mcp.servers,
		db,
		fetch: options.mcpFetch,
		onNeedsSignIn: (server) => {
			const node = members.self().name;
			void tellOwner?.({ title: `${server} needs signing in again`, message: `${server} on ${node} needs signing in again. Sign in from the app, or the panel's MCP tab.`, signIn: { mcpServer: server, node } }).catch(() => {});
		},
		onChange: (name) => hub.publishGlobal({ type: "mcp.changed", name }),
	});
	mcp.onStateChanged((name) => hub.publishGlobal({ type: "mcp.changed", name }));
	// Clients follow the shared servers under their local names, as they follow a local server.
	mcpRoster.onChange((names) => {
		for (const name of names) hub.publishGlobal({ type: "mcp.changed", name });
	});
	sharedMcp = new SharedMcp({ servers: mcp, configs: () => config.mcp.servers, members });
	mcpTools = new McpTools({ servers: mcp, toolGroups, configs: () => config.mcp.servers, noCards: (id) => sessions?.byConversation(id)?.kind === "bot-work", shared: { roster: mcpRoster, call: (entry, tool, args, opts) => callShared(members, entry, tool, args, opts) } });
	const mcpEvents: McpEventSource = mcpEventSource({ servers: mcp, configs: () => config.mcp.servers, roster: mcpRoster, members });
	mcpRoster.onChange(() => mcpTools?.republish());
	mcp.onToolsChanged(() => mcpTools?.republish());
	const late: LateServices = { sessions: () => sessions!, chatIndex: () => chatIndex, profiles: () => profiles, attachments: () => attachments, agentFor, bots: () => bots!, mcpTool: (name) => mcpTools?.lookup(name), memory: () => memory, config, db, hub, spaces: () => spaces, profileKeys: () => profileKeys, privateValues: () => privateValues, ownPorts };

	const delegation = delegateExtension({
		engine: () => engine,
		sessions: late.sessions,
		profiles: late.profiles,
		agentFor,
		maxDepth: 2,
		// The guard's own rule (deps is the guard's, below; this runs only once a delegate call is made).
		workMode: (id) => workMode(deps, id),
		approvals: () => approvals,
		attentionSession: (id) => rootSession(sessions!, id, bots),
		members: () => members,
		stopped: async (conversationId, text, call) => {
			const row = sessions!.byConversation(conversationId);
			await engine.writeNotice(conversationId, text, { at: String(Date.now() / 1000), call });
			if (row) hub.publish(row.id, { type: "notice", message: text, call });
		},
	});
	toolGroups.set("delegate", delegation.tools);
	const memory = new MemoryStore(db);
	const chatIndex = new ChatIndex(db, () => sessions!, () => engine);
	const projects = new Projects(db, hub, late.sessions);
	const projectContext = new ProjectContext(projects, late.sessions, () => memberChats, chatIndex);
	const contextTools = projectTools(late, projectContext);
	const skills = new Skills(config.skillsDir, db);
	const browsers = new Browsers(config.dataDir, { headless: options.browserHeadless ?? true, executablePath: options.browserExecutable ?? config.browserExecutable });
	const devices = new Devices(db);
	const apns = new ApnsTransport({ config: config.apns, devices, gatewayId: () => members.self().id, hosts: options.apnsHosts });
	const presence = new Presence();
	const push = new Push({ hub, profiles, sessions: () => sessions, transports: [apns], presence, botName: (id) => bots?.store.get(id)?.name, settleDelayMs: options.pushSettleMs });
	removeVoryRegistrations(config.dataDir);
	// What this gateway can deliver itself; /federation/notify uses only this. The gateway's own notifier adds
	// forwarding to a member as the fallback for when nothing local can deliver.
	const localNotifier: Notifier = options.notifier ?? new FanoutNotifier([...(config.pushover ? [new PushoverNotifier(config.pushover)] : []), push]);
	const notifier: Notifier = options.notifier ?? new FanoutNotifier([{ get name() { return localNotifier.name; }, send: (n) => localNotifier.send(n), ready: () => localNotifier.name !== "none" } satisfies OptionalNotifier, new NetworkNotifier(() => members, () => localNotifier)]);
	tellOwner = (n) => notifier.send(n);
	let scheduler: Scheduler | undefined;
	let rooms: Rooms | undefined;
	let bots: Bots | undefined;
	const selfServices: SelfServices = {
		skills,
		view: { config, toolGroups, profiles },
		settings: () => settings,
		updates: () => updates,
		modelExists: (ref) => {
			const i = ref.indexOf("/");
			return i > 0 && models.getModel(ref.slice(0, i), ref.slice(i + 1)) !== undefined;
		},
		pickableModels: (current) => pickableModels(models, config.modelLists.hide, current),
	};
	// The engine opens after the features are built; nothing aborts a wake-up before then.
	let engineRef: Engine | undefined;
	const wakeUps = new WakeUps({
		abort: async (taskId) => engineRef?.abortTask(taskId),
		changed: (sessionId) => {
			const row = sessions?.get(sessionId);
			if (row) hub.publishGlobal({ type: "sessions.changed", profile: row.profile, sessionId });
		},
	});
	const privateValues = new PrivateValues();
	spaces.onRemoved((id) => privateValues.forgetSpace(id));
	const asking: AskDeps = {
		approvals: () => approvals,
		attentionSession: (id) => rootSession(sessions!, id, bots),
		deadline: (row, attention) => (row.kind === "bot-work" ? bots?.lookDeadline(row) : scheduler?.questionDeadline(attention)),
	};
	const botFeature = botsFeature(late);
	const features = [
		memoryFeature(late, memory, projectContext),
		skillsFeature(late, skills),
		selfFeature(late, selfServices),
		cardsFeature(late),
		askFeature(late, asking),
		scheduleFeature(late, () => scheduler!, () => notifier, (id) => workMode(deps, id)),
		wakeFeature(late, { wakeUps: () => wakeUps, events: mcpEvents, now: options.wakeClock, pollMs: options.wakePollMs }),
		webFeature(late),
		browserFeature(late, () => browsers),
		secretsFeature(late, { ...asking, machine: () => members.self().name }),
		botFeature,
		spacesFeature(late, desktopTools(late)),
		...(options.features?.(late) ?? []),
	];
	// Two features may add to one group (wake_me joins the schedule tools).
	for (const f of features) for (const [k, v] of f.groups ?? []) toolGroups.set(k, [...(toolGroups.get(k) ?? []), ...v]);
	const alwaysTools = features.flatMap((f) => f.always ?? []);

	const promptParts: PromptPart[] = [
		(profile) => {
			if (!profile.toolGroups.includes("delegate")) return undefined;
			const others = profiles.list().filter((b) => b.name !== profile.name && b.audience !== "me");
			if (others.length === 0) return undefined;
			const line = (b: Profile) => {
				// A member's description is text from another machine: shown quoted, as data.
				if (b.remote) return `- ${b.name}: ${JSON.stringify(b.description || b.displayName)} (on the machine "${b.remote.node}"${b.remote.reachable ? "" : ", offline right now"})`;
				return `- ${b.name}: ${b.description || b.displayName}${b.isPeer ? " (an independent agent on another machine)" : ""}`;
			};
			return (
				`Other profiles you can ask with the delegate tool:\n${others.map(line).join("\n")}\n` +
				"When the user addresses one of them with @name, they want that profile to do it: delegate the task to it. " +
				"Use wait: false for anything that may take more than a minute or two; its answer comes back as a new message."
			);
		},
		...features.flatMap((f) => f.promptParts ?? []),
		mcpTools.promptPart(),
	];
	const deps: AgentDeps = {
		sessions: late.sessions,
		approvals: () => approvals,
		timezone: config.timezone,
		promptParts,
		attentionSession: (id) => rootSession(sessions!, id, bots),
		delegationChain: (id) => {
			const out: Profile[] = [];
			let row = sessions!.get(id);
			for (let i = 0; row?.parent_id && i < 20; i++) {
				row = sessions!.get(row.parent_id);
				const b = row ? sessions!.profileOf(row.conversation_id) : undefined;
				if (b) out.push(b);
			}
			return out;
		},
		jobMode: (sessionId) => scheduler?.modeFor(sessionId),
		deadline: (sessionId) => scheduler?.questionDeadline(sessionId),
		groundRules: () => fullGroundRules(config),
		reviewer,
		reviewLog,
		describeConfig: (profile, name, args) => describeConfigCall(selfServices, profile, name, args),
		gatewayFiles: gatewayFilesPattern(config.configDir, config.dataDir, [config.pi.authPath, config.pi.modelsPath]),
		managed: () => members.managed(),
		machine: () => members.self().name,
		roomOwnerMessages: (id) => rooms?.ownerMessages(id),
		mcpTool: (name) => mcpTools?.lookup(name),
		profileKeys: () => profileKeys,
		privateValues: () => privateValues,
		bots: () => bots!,
	};
	// MCP tools live in their own extension, which is re-installed when a server's tool list changes.
	const allTools: ToolRegistration[] = [...new Map([...[...toolGroups.entries()].filter(([g]) => !g.startsWith("mcp:")).flatMap(([, tools]) => tools), ...alwaysTools, ...contextTools].map((t) => [t.name, t])).values()];
	const extensions: Extension[] = [
		personaExtension(deps),
		defineExtension({ name: "tools", tools: allTools }),
		delegation.extension,
		hostsExtension((convId) => sessions?.profileOf(convId)),
		...features.flatMap((f) => f.extensions ?? []),
		mcpTools.extension(),
		guardExtension(deps),
		fastExtension(() => sessions!),
	];
	const engine = await Engine.open(
		{
			dbPath: options.durablePath ?? join(config.dataDir, "durable.sqlite"),
			models,
			env: async (convId, cwd) => {
				const row = sessions?.byConversation(convId);
				const profile = sessions?.profileOf(convId);
				// Without the gateway's own tools a bot touches no files or shell: no reason to connect to its profile's host.
				if (row?.bot_id && !(profile && bots?.withBuiltin(row, profile))) return new NodeExecutionEnv({ cwd: config.dataDir, shellEnv: {} });
				if (profile && HostEnvs.isRemote(profile)) return hosts.env(profile);
				return new NodeExecutionEnv({ cwd: cwd ?? profile?.workspace ?? config.dataDir, shellEnv: scrubbedShellEnv() as NodeJS.ProcessEnv });
			},
		},
		extensions,
	);
	engineRef = engine;
	await restoreWakeUps(engine, wakeUps);
	mcpTools.attach(engine.registry);
	const titles = new ChatTitles(config, engine, db, hub);
	sessions = new Sessions(engine, db, profiles, hub, approvals, agentFor, titles, (m) => logins.modelOutcome(m));
	const suggestions = new ReplySuggestions({ config, engine, db, sessions, approvals, hub });
	// The chats of a profile that are followed hear about its spaces; one space belongs to all of the profile's chats.
	spaces.onChanged((profile) => {
		const list = spaces.list(profile);
		for (const id of hub.followed()) if (sessions?.get(id)?.profile === profile) hub.publish(id, { type: "spaces", spaces: list });
	});
	const attachments = new Attachments({ db, profiles, sessions: late.sessions, engine, renderPdf: options.renderPdf });
	const memberChats = new MemberChats({ sessions: late.sessions, profiles, members, approvals, hub, finished: (id, t) => push.remoteFinished(id, t) });
	members.onRevoke(() => memberChats.dropGone());
	sessions.setRemoteHooks({ running: (id) => memberChats.isRunning(id), deleted: (row) => memberChats.deleted(row) });
	scheduler = new Scheduler({
		db,
		engine,
		sessions,
		profiles,
		approvals,
		hub,
		notifier,
		defaultTimezone: config.timezone,
		modelExists: (ref) => {
			const i = ref.indexOf("/");
			return i > 0 && models.getModel(ref.slice(0, i), ref.slice(i + 1)) !== undefined;
		},
	});

	const settings = new Settings({
		config,
		profiles,
		toolGroups: () => [...toolGroups.keys()],
		profileChanged: (name) => hosts.reset(name),
		applied: () => hub.publishGlobal({ type: "profiles.changed" }),
		chatTitlesChanged: () => titles.settingsChanged(),
		replySuggestionsChanged: () => suggestions.settingsChanged(),
		mcpChanged: () => {
			mcp.apply();
			mcpTools?.republish();
			sharedMcp?.changed();
		},
	});
	const profileKeys = new ProfileKeys({ config, db, secrets, settings: () => settings, bots: () => bots! });
	// Before folding: an edit is refused while config.yaml still names a tool group this version lacks.
	const retired = settings.withBackup(() => settings.dropRetired());
	if (retired.length > 0) log.info("removed retired tool groups and settings from config.yaml", { profiles: retired });
	const folded = settings.withBackup(() => settings.foldOverrides());
	if (folded.length > 0) log.info("moved profile overrides into config.yaml", { profiles: folded });

	// Before any run resumes, so a bot's conversation finds its prompt and tools.
	const botServers = new BotServers({ configs: () => config.mcp.servers, shared: () => mcpRoster.list(), servers: mcp, mcpTools: () => mcpTools!, toolGroups });
	const waking = (toolGroups.get("schedule") ?? []).filter((t) => t.name === "wake_me" || t.name === "wake_cancel");
	bots = new Bots({ db, profiles, sessions: late.sessions, engine, chatIndex, tools: botFeature.bots ?? [], chatTools: [...waking, ...alwaysTools], servers: botServers, access: new BotAccess({ toolGroups, mcpTools: () => mcpTools!, servers: botServers }), memory, models, hub, timezone: config.timezone, modelExists: selfServices.modelExists, usesSignIn: (p) => logins.usesSignIn(p), tickMs: options.botTickMs });
	sessions.setBots({ agent: (row) => bots?.agent(row), profile: (row, profile) => bots?.asProfile(row, profile) ?? profile });
	push.start();
	engine.resume();
	const reattached = await sessions.attachBusy();
	if (reattached > 0) log.info("re-attached interrupted runs", { count: reattached });
	// Ephemeral chats left idle (their app quit or crashed with them open) are deleted.
	sessions.startSweep();
	void sessions.history.prepare();
	chatIndex.start(hub);
	rooms = new Rooms({ db, engine, sessions, profiles, hub, notifier, approvals, members, memberChats });
	rooms.start();
	bots.start();
	// In the background: a server that is down or slow never holds up the gateway.
	mcp.start();
	// Also in the background: sweeps leftovers from an earlier run.
	spaces.start();

	const updateAll = new UpdateAll(() => core, (n) => notifier.send(n), options.updateAll);
	const core: Core = {
		config,
		db,
		projects,
		projectContext,
		engine,
		profiles,
		sessions,
		suggestions,
		attachments,
		hub,
		approvals,
		models,
		logins,
		toolGroups,
		deps,
		hosts,
		spaces,
		viewer,
		memory,
		chatIndex,
		skills,
		scheduler,
		bots,
		wakeUps,
		stopTask: delegation.stopTask,
		rooms,
		notifier,
		localNotifier,
		push,
		presence,
		devices,
		apns,
		browsers,
		settings,
		members,
		roster,
		mcpRoster,
		jobRoster,
		jobNudges,
		memberChats,
		secrets,
		profileKeys,
		catalogs,
		reviewer,
		reviewLog,
		updates,
		updateAll,
		piUpdates,
		mcp,
		mcpSignIns,
		mcpTools,
		sharedMcp,
		agentFor,
		close: async () => {
			sessions!.stopSweep();
			members.stop();
			sharedMcp!.close();
			jobNudges.close();
			logins.close();
			mcpSignIns.close();
			updateAll.close();
			updates.stop();
			piUpdates.stop();
			catalogs.stop();
			titles.close();
			suggestions.close();
			await chatIndex.stop();
			sessions!.history.stop();
			push.stop();
			apns.close();
			memberChats.close();
			await scheduler!.stop();
			bots!.stop();
			await rooms!.stop();
			await browsers.close();
			await engine.close();
			// After the engine: a call still waiting must not be answered as "connection lost" while Durable shuts
			// down; it stays unfinished, so a restart applies Durable's replay rule to it.
			await mcp.close();
			hosts.close();
			viewer.close();
			await spaces.shutdown();
			db.close();
		},
	};
	return core;
}

/**
 * The Vory app's notification registrations, kept by versions that spoke its protocol, are of no use now that the
 * nHermes app gets notifications from Apple: removed once, with a line in the log (docs/CLIENT-API.md decision 5).
 */
function removeVoryRegistrations(dataDir: string): void {
	const dir = join(dataDir, "vory");
	if (!existsSync(dir)) return;
	rmSync(dir, { recursive: true, force: true });
	log.info("removed Vory's notification registrations (the nHermes app gets its notifications from Apple)", { dir });
}
