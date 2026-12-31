// The engine boundary: the only module that talks to Pi Durable. Everything above it uses these
// methods and the AgentEvent stream (engine/events.ts), so a Pi Durable API change is contained here and in
// test/upstream/. Conversation ids are Durable's numeric ids; the session layer maps them to the
// string ids clients see.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai";
import {
	type AgentChange,
	type ConversationId,
	type ConversationOwnership,
	type ConversationView,
	createRegistry,
	type EntryRecord,
	type EnvTarget,
	type Extension,
	Harness,
	type HarnessSettings,
	InboxDoc,
	type InboxItem,
	LiveDoc,
	MemoryStorage,
	type Registry,
	type SubmissionId,
	type SubmissionRecord,
	type TaskId,
	UsageDoc,
	type UsageState,
	type UserInput,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type MessageFrom, opensTurn, REQUESTED_USER, userContent, userEntry } from "../core/turns.ts";
import { logger } from "../log.ts";
import { withFastFallback } from "../models/fast.ts";
import { withReplyLimit } from "../models/reply-limit.ts";
import { type AgentEvent, EventQueue, snapshotOf, translate } from "./events.ts";
import { imageTokens } from "./image-tokens.ts";

const log = logger("engine");

/**
 * How long a model provider may take to start answering. The OpenAI and Anthropic SDKs wait 10 minutes by default,
 * and retry that wait twice, before a call fails and Durable's own retry can start. The limit covers only the wait for
 * the response to begin (on the Codex WebSocket, also a silence between its events), not a long answer.
 */
export const MODEL_START_TIMEOUT_MS = 120_000;

const ctx = BACKGROUND_CONTEXT;

export type ConvId = number;
export type ModelRef = { provider: string; modelId: string };
export type { AgentChange, AgentEvent, EntryRecord, UsageState, UserInput };

export type EngineOptions = {
	/** Path of the Durable SQLite file; ":memory:" uses MemoryStorage (tests). */
	dbPath: string;
	models: Models;
	env?: (conversationId: ConvId, cwd: string | undefined) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>;
	settings?: HarnessSettings;
};

export type SubmitOptions = {
	/** Names the message in its turn (`user.requestId`). Also Durable's deduplication key unless `durableRequestId` is set. */
	requestId?: string;
	/** Durable's deduplication key when it must differ from the one the turn names (a queued message turned into a steer). */
	durableRequestId?: string;
	whenBusy?: "steer" | "followUp" | "reject";
	/** Posted for someone other than the owner: its turn names them in `user.from`, without the model's `header`. */
	from?: { from: MessageFrom; header: string };
};

export type SubmitResult = { submissionId: number; status: SubmissionRecord["status"] };

export type WaitingChange = "queue" | "steer" | "delete" | { content: UserInput };
type WaitingMessage = { requestId: string; mode: "queued" | "steer"; editedText?: string };

/** Only the owner's inputs, identified by the id on the turn, independent of Durable's deduplication key. */
function waitingOwner(item: InboxItem) {
	if (item.mode === "write" || item.entry?.kind !== REQUESTED_USER) return;
	const data = item.entry.data as { requestId?: string; from?: unknown; edited?: boolean } | undefined;
	if (!data?.from && typeof data?.requestId === "string") return data;
}

export type EngineWatch = { stop(): Promise<void> };

const cid = (id: ConvId) => id as ConversationId;

export class Engine {
	readonly registry: Registry;
	readonly models: Models;
	private readonly harness: Harness;

	private constructor(harness: Harness, registry: Registry, models: Models) {
		this.harness = harness;
		this.registry = registry;
		this.models = models;
	}

	static async open(options: EngineOptions, extensions: readonly Extension[]): Promise<Engine> {
		const registry = createRegistry();
		for (const ext of extensions) registry.install(ext);
		const storage = options.dbPath === ":memory:" ? new MemoryStorage() : await openNodeSqliteStorage(options.dbPath);
		const envFn = options.env;
		const models = withReplyLimit(options.models);
		const harness = await Harness.open(
			storage,
			{
				models: withFastFallback(models),
				registry,
				settings: { ...options.settings, stream: { timeoutMs: MODEL_START_TIMEOUT_MS, ...options.settings?.stream } },
				env: envFn ? (target: EnvTarget) => envFn(target.conversationId as number, target.cwd) : undefined,
				onReport: (report) => log.warn("durable report", { kind: report.kind, error: report.error instanceof Error ? report.error.message : String(report.error) }),
			},
			ctx,
		);
		harness.closed.then((end) => {
			if (end.kind === "failed") log.error("durable session failed", { error: String(end.error) });
		});
		return new Engine(harness, registry, models);
	}

	/** Continue runs the previous process left unfinished. */
	resume(): void {
		this.harness.resume();
	}

	async close(): Promise<void> {
		await this.harness.close(ctx);
	}

	async create(agent: AgentChange, ownership: ConversationOwnership = { kind: "ownerless" }): Promise<ConvId> {
		const conv = await this.harness.createConversation({ ownership, agent }, ctx);
		return conv.id as number;
	}

	async exists(id: ConvId): Promise<boolean> {
		return (await this.harness.conversation(cid(id), ctx)) !== undefined;
	}

	private async conv(id: ConvId) {
		const c = await this.harness.conversation(cid(id), ctx);
		if (!c) throw new UnknownConversation(id);
		return c;
	}

	async configure(id: ConvId, change: AgentChange): Promise<void> {
		await (await this.conv(id)).configure(change, ctx);
	}

	/**
	 * The conversation's resolved model, thinking level and the tools the model may call (offered now, or deferred
	 * until tool_search loads them), with the model's context window.
	 */
	async agentModel(id: ConvId): Promise<{ model?: ModelRef; thinking: string; contextWindow: number; tools: string[] }> {
		const agent = await (await this.conv(id)).agent(ctx);
		const ref = agent.model;
		const model = ref ? this.models.getModel(ref.provider, ref.modelId) : undefined;
		return {
			model: ref ? { provider: ref.provider, modelId: ref.modelId } : undefined,
			thinking: agent.thinkingLevel,
			contextWindow: model?.contextWindow ?? 0,
			tools: [...agent.tools, ...agent.deferred].map((t) => t.name),
		};
	}

	/** Text, or text and image blocks (a prompt with attached pictures). A request id is kept on the message's entry,
	 * so its turn names it (core/turns.ts). */
	async submit(id: ConvId, content: UserInput, options: SubmitOptions = {}): Promise<SubmitResult> {
		const conv = await this.conv(id);
		const { requestId } = options;
		const entry = userEntry({ requestId, ...options.from });
		const sub = await conv.submit({ type: "input", content, requestId: options.durableRequestId ?? requestId, entry, whenBusy: options.whenBusy ?? "followUp" }, ctx);
		const record = await sub.status(ctx);
		return { submissionId: sub.id as number, status: record.status };
	}

	/**
	 * Withdraws the message submitted with `requestId` if it is still queued behind a run. "withdrawn": it is gone, so the
	 * caller may submit again under another id; "taken": Durable already placed it (`status`); "none": no unsettled
	 * message has that id (unknown, or already answered or withdrawn: submitting under it is idempotent).
	 */
	async withdrawQueued(id: ConvId, requestId: string): Promise<{ result: "none" | "withdrawn" } | { result: "taken"; status: SubmissionRecord["status"] }> {
		const open = (await this.harness.inspect(ctx)).submissions.find((s) => s.conversationId === cid(id) && s.requestId === requestId);
		if (!open) return { result: "none" };
		if (open.status === "queued" && (await this.harness.abortSubmission(open.id, ctx, cid(id))) === "aborted") return { result: "withdrawn" };
		const now = await this.harness.submission(open.id, ctx);
		return { result: "taken", status: now ? (await now.status(ctx)).status : open.status };
	}

	/** Whether the message with this request id is in the chat already and not answered yet: sending it again changes nothing. */
	async isOpen(id: ConvId, requestId: string): Promise<boolean> {
		return (await this.harness.inspect(ctx)).submissions.some((s) => s.conversationId === cid(id) && (s.requestId === requestId || s.requestId === `${requestId}:steer`));
	}

	/** Messages with a request id still queued in the inbox, in queue order; `requestId` is the one their turn names. */
	async waiting(id: ConvId): Promise<WaitingMessage[]> {
		const inbox = await this.harness.snapshot(InboxDoc, cid(id), ctx);
		const out: WaitingMessage[] = [];
		for (const item of inbox?.items ?? []) {
			const owner = waitingOwner(item);
			if (!owner?.requestId || item.mode === "write") continue;
			const message: WaitingMessage = { requestId: owner.requestId, mode: item.mode === "steer" ? "steer" : "queued" };
			// A lost edit acknowledgement is recovered on subscribe. Only expose the redacted words, never file contents.
			if (owner.edited) message.editedText = userContent(item.content).find((b) => b.type === "text")?.text ?? "";
			out.push(message);
		}
		return out;
	}

	/** Lookup and change share a commit with respect to placement and Stop. Never resubmit a missing input. */
	async updateWaiting(id: ConvId, requestId: string, change: WaitingChange): Promise<"queued" | "steered" | "deleted" | undefined> {
		return this.harness.commit(async (tx) => {
			const { items } = await tx.doc(InboxDoc, cid(id));
			const index = items.findIndex((item) => waitingOwner(item)?.requestId === requestId);
			const item = items[index];
			if (!item || item.mode === "write") return;
			if (change === "delete") {
				// Settle the receipt as Durable's abortSubmission does, so a retry cannot bring the input back.
				tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
				items.splice(index, 1);
				return "deleted";
			}
			if (typeof change === "string") {
				item.mode = change === "queue" ? "followUp" : "steer";
			} else {
				item.content = copyJson(change.content, { omitUndefinedProperties: true }) as typeof item.content;
				item.entry = { kind: REQUESTED_USER, data: { requestId, edited: true } };
			}
			return item.mode === "steer" ? "steered" : "queued";
		}, ctx);
	}

	/** Resolves when the submission is answered or can no longer be. */
	async waitSubmission(submissionId: number, context: Context = ctx): Promise<SubmissionRecord> {
		const sub = await this.harness.submission(submissionId as SubmissionId, context);
		if (!sub) throw new Error(`unknown submission ${submissionId}`);
		return sub.wait(context);
	}

	async submissionStatus(submissionId: number): Promise<SubmissionRecord | undefined> {
		const sub = await this.harness.submission(submissionId as SubmissionId, ctx);
		return sub ? sub.status(ctx) : undefined;
	}

	/** Starts a fresh model context (older entries stay in the transcript). Queued like a write while busy. */
	async reset(id: ConvId, handoff?: string): Promise<void> {
		await (await this.conv(id)).reset(handoff, ctx);
	}

	/** Appends an entry the model does not see (a notice shown to clients). */
	async writeNotice(id: ConvId, text: string, data: Record<string, string> = {}): Promise<void> {
		await (await this.conv(id)).submit({ type: "write", entry: { kind: "nh.notice", data: { text, ...data } } }, ctx);
	}

	/** Records how a turn ended (core/turns.ts reads it back for history); the model does not see it. */
	async writeRunRecord(id: ConvId, record: { turn: string; status: string; endedAt: number; error?: string }): Promise<void> {
		await (await this.conv(id)).submit({ type: "write", entry: { kind: "nh.run", data: record } }, ctx);
	}

	/** Read one recorded message without loading the rest of the conversation. */
	async entry(id: ConvId, entryId: number): Promise<EntryRecord | undefined> {
		const conv = await this.conv(id);
		const page = await conv.entries({ minEntryId: entryId as EntryRecord["id"], maxEntryId: entryId as EntryRecord["id"] }, 1, undefined, ctx);
		return page.items[0];
	}

	/** Visible entries newest first, in batches. Both bounds are inclusive. */
	entriesBackwards(id: ConvId, size: number, bounds: { min?: number; max?: number } = {}) {
		return this.scan(id, size, { ...bounds, order: "descending" });
	}

	/** Walk the visible history, including inherited entries and gaps between ids. */
	async *scan(id: ConvId, size: number, bounds: { min?: number; max?: number; order?: "ascending" | "descending" } = {}) {
		const conv = await this.conv(id);
		const query = { order: bounds.order ?? "ascending", minEntryId: bounds.min as EntryRecord["id"] | undefined, maxEntryId: bounds.max as EntryRecord["id"] | undefined };
		let cursor: Parameters<typeof conv.entries>[2];
		for (;;) {
			const page = await conv.entries(query, size, cursor, ctx);
			yield page.items;
			if (page.next === undefined) return;
			cursor = page.next;
		}
	}

	/** The entries of the turn an answer (the `answer` of a settled input) ended, oldest first, from its message to the
	 * answer: a long chat is not read whole for its last turn. */
	async turnEntries(id: ConvId, answer: number): Promise<EntryRecord[]> {
		const out: EntryRecord[] = [];
		for await (const batch of this.entriesBackwards(id, 100, { max: answer })) {
			for (const e of batch) {
				out.push(e);
				if (opensTurn(e)) return out.reverse();
			}
		}
		return out.reverse();
	}

	/** Stops the run. `background`: also the work it left running in the background (tasks it handed to other profiles,
	 * a compaction), which an ordinary abort does not reach. */
	async abort(id: ConvId, options: { background?: boolean } = {}): Promise<void> {
		await (await this.conv(id)).abort(ctx, options);
	}

	/** Aborts one durable task (a wake-up a client cancelled); its abort handler runs. */
	async abortTask(taskId: number): Promise<void> {
		await this.harness.abortTask(taskId as unknown as TaskId, ctx);
	}

	async compact(id: ConvId, instructions?: string): Promise<void> {
		await (await this.conv(id)).compact(instructions, ctx);
	}

	async waitForIdle(id: ConvId, context: Context = ctx): Promise<void> {
		await (await this.conv(id)).waitForIdle(context);
	}

	/** Every entry of the conversation, oldest first. */
	async entries(id: ConvId): Promise<EntryRecord[]> {
		const out: EntryRecord[] = [];
		for await (const batch of this.scan(id, 500)) out.push(...batch);
		return out;
	}

	/** The newest `limit` entries, newest first. */
	async latestEntries(id: ConvId, limit: number): Promise<EntryRecord[]> {
		const conv = await this.conv(id);
		const page = await conv.entries({ order: "descending" }, limit, undefined, ctx);
		return [...page.items];
	}

	async isBusy(id: ConvId): Promise<boolean> {
		const live = await this.harness.snapshot(LiveDoc, cid(id), ctx);
		return live?.run !== undefined;
	}


	/**
	 * Rough token estimate of what the next request would carry, by part: text at chars / 4, images by
	 * their pixel size on this model's provider (nothing if the model takes no images).
	 */
	async contextStats(id: ConvId): Promise<{ system: number; tools: number; conversation: number }> {
		const conv = await this.conv(id);
		const [view, agent] = await Promise.all([conv.context(ctx), conv.agent(ctx)]);
		const model = agent.model ? this.models.getModel(agent.model.provider, agent.model.modelId) : undefined;
		const seesImages = model?.input.includes("image") ?? true;
		const size = (content: unknown): number => {
			if (!Array.isArray(content)) return JSON.stringify(content ?? "").length / 4;
			let n = 0;
			for (const block of content as { type?: string; data?: string }[]) {
				if (block.type === "image") n += seesImages && typeof block.data === "string" ? imageTokens(block.data, model?.api ?? "") : 0;
				else n += JSON.stringify(block).length / 4;
			}
			return n;
		};
		let system = 0;
		let conversation = 0;
		// Later system messages replace prompt sections by name, so only each name's latest text counts.
		const sections = new Map<string, string>();
		for (const m of view.messages) {
			if (m.role === "system") {
				system += size(m.content);
				for (const [name, text] of Object.entries(m.sections ?? {})) {
					if (text === null) sections.delete(name);
					else sections.set(name, text);
				}
			} else conversation += size((m as { content?: unknown }).content);
		}
		for (const text of sections.values()) system += text.length / 4;
		const tools = agent.tools.reduce((n, t) => n + JSON.stringify({ n: t.name, d: t.description, p: t.parameters }).length, 0);
		return { system: Math.round(system), tools: Math.round(tools / 4), conversation: Math.round(conversation) };
	}

	async usage(id: ConvId): Promise<UsageState> {
		return ((await this.harness.snapshot(UsageDoc, cid(id), ctx)) ?? { models: {}, tools: {} }) as UsageState;
	}

	/** Live tasks of one kind (a registered task definition's name), with their conversations and inputs. */
	async liveTasks(kind: string): Promise<{ id: number; conversationId: ConvId; input: unknown }[]> {
		const inspection = await this.harness.inspect(ctx);
		return inspection.tasks.filter((t) => t.record.kind === kind).map((t) => ({ id: t.record.id as number, conversationId: t.record.conversationId as number, input: t.record.input }));
	}

	/** Conversations with unfinished submissions, to re-attach event watches after a restart. */
	async busyConversations(): Promise<ConvId[]> {
		const inspection = await this.harness.inspect(ctx);
		return [...new Set(inspection.submissions.map((s) => s.conversationId as number))];
	}

	/**
	 * Follows the conversation: the listener gets a snapshot first, then each commit's events, one batch at a time. The
	 * snapshot reaches back to the newest user message, so the turn open now is whole.
	 */
	async watch(id: ConvId, listener: (events: readonly AgentEvent[]) => void | Promise<void>): Promise<EngineWatch> {
		const queue = new EventQueue(listener, (error) => log.warn("event listener failed", { conversation: id, error: String(error) }));
		let current: ConversationView | undefined;
		let seen = 0;
		const observation = await this.harness.observeConversation(
			cid(id),
			{
				advance: (call) => {
					if (call.kind !== "value" || current === undefined) return;
					const out = translate(current, call.value, call.ops, seen);
					current = call.value;
					seen = out.seen;
					queue.push(out.events);
				},
				end: (end) => {
					if (end.kind === "failed" || end.kind === "listener_error") log.debug("conversation watch ended", { conversation: id, end: end.kind });
				},
			},
			ctx,
			{ min: 200 },
		);
		current = observation.value;
		seen = current.entries.reduce((n, e) => Math.max(n, e.id as number), 0);
		queue.push([snapshotOf(current, await this.backToUser(id, current))]);
		return {
			stop: async () => {
				observation.detach();
				await queue.stop();
			},
		};
	}

	/** The view's entries, with older ones in front when the window starts after the newest user message. */
	private async backToUser(id: ConvId, view: ConversationView): Promise<readonly EntryRecord[]> {
		if (view.before === undefined || view.entries.some(opensTurn)) return view.entries;
		const older: EntryRecord[] = [];
		for await (const batch of this.entriesBackwards(id, 200, { max: view.before })) {
			older.push(...batch);
			if (batch.some(opensTurn) || older.length >= 5000) break;
		}
		return [...older.reverse(), ...view.entries];
	}
}

export class UnknownConversation extends Error {
	override name = "UnknownConversation";
	readonly id: ConvId;
	constructor(id: ConvId) {
		super(`unknown conversation ${id}`);
		this.id = id;
	}
}
