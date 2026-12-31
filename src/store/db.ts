// The application database (ours; Pi Durable owns durable.sqlite). Forward-only migrations.
import { CATALOG } from "./catalog.ts";
import { ROOM_HISTORY } from "./room-history.ts";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const MIGRATIONS: readonly string[] = [
	// 1: sessions catalogue, approval rules, per-bot overrides
	`
	CREATE TABLE sessions (
		id TEXT PRIMARY KEY,
		conversation_id INTEGER NOT NULL UNIQUE,
		bot TEXT NOT NULL,
		kind TEXT NOT NULL DEFAULT 'chat',
		title TEXT NOT NULL DEFAULT '',
		title_source TEXT NOT NULL DEFAULT 'auto',
		preview TEXT NOT NULL DEFAULT '',
		source TEXT NOT NULL DEFAULT 'ios',
		created_at REAL NOT NULL,
		last_active REAL NOT NULL,
		message_count INTEGER NOT NULL DEFAULT 0,
		model_calls INTEGER NOT NULL DEFAULT 0,
		archived INTEGER NOT NULL DEFAULT 0,
		pinned INTEGER NOT NULL DEFAULT 0,
		deleted INTEGER NOT NULL DEFAULT 0,
		parent_id TEXT,
		job_id TEXT
	);
	CREATE INDEX sessions_bot_recent ON sessions(bot, deleted, last_active DESC);
	CREATE TABLE approval_rules (
		scope TEXT NOT NULL,
		rule TEXT NOT NULL,
		created_at REAL NOT NULL,
		PRIMARY KEY (scope, rule)
	);
	CREATE TABLE bot_overrides (
		bot TEXT PRIMARY KEY,
		json TEXT NOT NULL
	);
	CREATE TABLE audit (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		at REAL NOT NULL,
		bot TEXT,
		session_id TEXT,
		kind TEXT NOT NULL,
		detail TEXT NOT NULL
	);
	`,
	// 2: memory (with FTS5), skill usage, skills attached to a session (jobs)
	`
	CREATE TABLE memories (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		owner TEXT NOT NULL,
		kind TEXT NOT NULL DEFAULT 'fact',
		title TEXT NOT NULL DEFAULT '',
		body TEXT NOT NULL,
		tags TEXT NOT NULL DEFAULT '',
		source TEXT NOT NULL DEFAULT '',
		pinned INTEGER NOT NULL DEFAULT 0,
		created_at REAL NOT NULL,
		updated_at REAL NOT NULL
	);
	CREATE INDEX memories_owner ON memories(owner, pinned, updated_at DESC);
	CREATE VIRTUAL TABLE memories_fts USING fts5(title, body, tags, content='memories', content_rowid='id', tokenize='porter unicode61');
	CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
		INSERT INTO memories_fts(rowid, title, body, tags) VALUES (new.id, new.title, new.body, new.tags);
	END;
	CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
		INSERT INTO memories_fts(memories_fts, rowid, title, body, tags) VALUES ('delete', old.id, old.title, old.body, old.tags);
	END;
	CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
		INSERT INTO memories_fts(memories_fts, rowid, title, body, tags) VALUES ('delete', old.id, old.title, old.body, old.tags);
		INSERT INTO memories_fts(rowid, title, body, tags) VALUES (new.id, new.title, new.body, new.tags);
	END;
	CREATE TABLE skill_usage (
		bot TEXT NOT NULL,
		skill TEXT NOT NULL,
		count INTEGER NOT NULL DEFAULT 0,
		last_used REAL,
		PRIMARY KEY (bot, skill)
	);
	ALTER TABLE sessions ADD COLUMN skills TEXT NOT NULL DEFAULT '[]';
	`,
	// 3: scheduled jobs and their run history
	`
	CREATE TABLE jobs (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		bot TEXT NOT NULL,
		prompt TEXT NOT NULL,
		schedule_kind TEXT NOT NULL,
		schedule TEXT NOT NULL,
		timezone TEXT NOT NULL,
		model TEXT,
		skills TEXT NOT NULL DEFAULT '[]',
		notify TEXT NOT NULL DEFAULT 'on_error',
		deliver TEXT NOT NULL DEFAULT 'session',
		approvals TEXT NOT NULL DEFAULT 'deny',
		catch_up_s INTEGER NOT NULL DEFAULT 21600,
		enabled INTEGER NOT NULL DEFAULT 1,
		session_id TEXT,
		next_run_at REAL,
		created_at REAL NOT NULL,
		updated_at REAL NOT NULL
	);
	CREATE TABLE job_runs (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		job_id TEXT NOT NULL,
		occurrence TEXT NOT NULL,
		trigger TEXT NOT NULL,
		status TEXT NOT NULL,
		started_at REAL NOT NULL,
		finished_at REAL,
		submission_id INTEGER,
		summary TEXT NOT NULL DEFAULT '',
		error TEXT NOT NULL DEFAULT '',
		notified INTEGER NOT NULL DEFAULT 0,
		UNIQUE (job_id, occurrence)
	);
	CREATE INDEX job_runs_job ON job_runs(job_id, id DESC);
	`,
	// 4: a session follows its bot's model and reasoning level unless the chat chose its own
	`
	ALTER TABLE sessions ADD COLUMN model_override INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE sessions ADD COLUMN thinking_override INTEGER NOT NULL DEFAULT 0;
	`,
	// 5: federation: this gateway's identity, the other members, open invites, and messages to members
	// that could not be delivered yet
	`
	CREATE TABLE node (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		created_at REAL NOT NULL
	);
	CREATE TABLE members (
		node_id TEXT PRIMARY KEY,
		name TEXT NOT NULL UNIQUE,
		url TEXT NOT NULL,
		secret TEXT NOT NULL,
		joined_at REAL NOT NULL,
		last_seen REAL,
		last_error TEXT
	);
	CREATE TABLE invites (
		secret_hash TEXT PRIMARY KEY,
		expires_at REAL NOT NULL,
		used_by TEXT
	);
	CREATE TABLE member_outbox (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		node_id TEXT NOT NULL,
		path TEXT NOT NULL,
		body TEXT NOT NULL,
		created_at REAL NOT NULL,
		attempts INTEGER NOT NULL DEFAULT 0
	);
	`,
	// 6: the last known bots of each member (kept while a member is offline)
	`
	CREATE TABLE remote_bots (
		node_id TEXT NOT NULL,
		bot TEXT NOT NULL,
		display_name TEXT NOT NULL,
		description TEXT NOT NULL,
		model TEXT NOT NULL,
		updated_at REAL NOT NULL,
		PRIMARY KEY (node_id, bot)
	);
	`,
	// 7: chats with a member's bot: catalogued here, the conversation lives on the member (same id there).
	// Their conversation_id is a negative placeholder; they have no Durable conversation on this gateway.
	`
	ALTER TABLE sessions ADD COLUMN remote_node TEXT;
	`,
	// 8: small gateway settings kept out of config.yaml (the panel password hash and cookie key)
	`
	CREATE TABLE settings (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	);
	`,
	// 9: Jev permission reviews (what it was asked, what it answered, what the owner then chose)
	`
	CREATE TABLE reviews (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		at REAL NOT NULL,
		session_id TEXT NOT NULL,
		attention_id TEXT NOT NULL,
		bot TEXT NOT NULL,
		tool TEXT NOT NULL,
		command TEXT NOT NULL,
		reasons TEXT NOT NULL,
		outcome TEXT NOT NULL,
		p_allow REAL,
		p_deny REAL,
		confidence REAL,
		detail TEXT NOT NULL DEFAULT '',
		elapsed_ms INTEGER NOT NULL DEFAULT 0,
		owner_choice TEXT
	);
	CREATE INDEX reviews_recent ON reviews(id DESC);
	`,
	// 10: a job can keep one thread across runs ("continue") instead of starting each from a fresh context
	`
	ALTER TABLE jobs ADD COLUMN context TEXT NOT NULL DEFAULT 'fresh';
	`,
	// 11: members talk TLS-PSK on their encrypted port (src/federation/psk.ts): the port, the previous
	// secret and until when it is still accepted (while a new one settles), whether the member has reached
	// us encrypted, and whether the pair secret was replaced since it travelled in clear
	`
	ALTER TABLE members ADD COLUMN psk_port INTEGER;
	ALTER TABLE members ADD COLUMN prev_secret TEXT;
	ALTER TABLE members ADD COLUMN prev_until REAL;
	ALTER TABLE members ADD COLUMN psk_inbound INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE members ADD COLUMN rotated INTEGER NOT NULL DEFAULT 0;
	`,
	// 12: the bot's latest chats as a new chat first saw them (src/tools/memory.ts), kept so its prompt
	// stays the same for the life of the chat; NULL until its first prompt. Chats that already exist keep
	// the prompt they had.
	`
	ALTER TABLE sessions ADD COLUMN recap TEXT;
	UPDATE sessions SET recap = '';
	`,
	// 13: group chats (src/core/rooms.ts): a room, its members (JSON), and its log of typed events, each
	// numbered in order within its room; a client's message id is unique within its room. room_sessions
	// holds each member's own session for a room thread; room_turns the submission of a turn in progress,
	// so a restart waits for that turn instead of losing it.
	`
	CREATE TABLE rooms (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		members TEXT NOT NULL,
		created_at REAL NOT NULL,
		updated_at REAL NOT NULL,
		disbanded_at REAL
	);
	CREATE TABLE room_events (
		room_id TEXT NOT NULL REFERENCES rooms(id),
		seq INTEGER NOT NULL,
		event_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		actor TEXT NOT NULL,
		payload TEXT NOT NULL,
		created_at REAL NOT NULL,
		PRIMARY KEY (room_id, seq),
		UNIQUE (room_id, event_id)
	);
	CREATE TABLE room_sessions (
		room_id TEXT NOT NULL REFERENCES rooms(id),
		thread_id TEXT NOT NULL,
		member_id TEXT NOT NULL,
		session_id TEXT NOT NULL,
		PRIMARY KEY (room_id, thread_id, member_id)
	);
	CREATE TABLE room_turns (
		room_id TEXT NOT NULL REFERENCES rooms(id),
		turn_id TEXT NOT NULL,
		session_id TEXT NOT NULL,
		submission_id INTEGER NOT NULL,
		PRIMARY KEY (room_id, turn_id)
	);
	`,
	// 14: a turn run on another machine is sent again after a restart (the other machine drops the repeat by
	// its key), so its prompt is kept with it
	`
	ALTER TABLE room_turns ADD COLUMN prompt TEXT;
	`,
	// 15: MCP servers (src/mcp/servers.ts): the last tool list each server gave, so its tools are known while
	// it is offline and after a restart, and a short log of what changed between lists
	`
	CREATE TABLE mcp_snapshots (
		server TEXT PRIMARY KEY,
		url TEXT NOT NULL,
		discovered_at REAL NOT NULL,
		connected_at REAL,
		server_info TEXT NOT NULL DEFAULT '{}',
		protocol_version TEXT NOT NULL DEFAULT '',
		instructions TEXT NOT NULL DEFAULT '',
		tools TEXT NOT NULL DEFAULT '[]'
	);
	CREATE TABLE mcp_changes (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		server TEXT NOT NULL,
		at REAL NOT NULL,
		added TEXT NOT NULL DEFAULT '[]',
		removed TEXT NOT NULL DEFAULT '[]',
		changed TEXT NOT NULL DEFAULT '[]'
	);
	CREATE INDEX mcp_changes_server ON mcp_changes(server, id DESC);
	`,
	// 16: uploads by id (src/core/attachments.ts), so a client names what goes with a message, can take one
	// back before sending, and can open any of them later from the chat's history
	`
	CREATE TABLE attachments (
		id TEXT PRIMARY KEY,
		session_id TEXT NOT NULL,
		bot TEXT NOT NULL,
		path TEXT NOT NULL,
		name TEXT NOT NULL,
		mime TEXT NOT NULL,
		size INTEGER NOT NULL,
		kind TEXT NOT NULL,
		pages INTEGER,
		created_at REAL NOT NULL,
		sent_at REAL,
		withdrawn INTEGER NOT NULL DEFAULT 0
	);
	CREATE INDEX attachments_session_path ON attachments(session_id, path);
	`,
	// 17: the owner's devices that get push notifications straight from Apple (src/notify/apns.ts)
	`
	CREATE TABLE devices (
		id TEXT PRIMARY KEY,
		token TEXT NOT NULL UNIQUE,
		platform TEXT NOT NULL,
		environment TEXT NOT NULL,
		bundle_id TEXT NOT NULL,
		name TEXT NOT NULL DEFAULT '',
		created_at REAL NOT NULL,
		last_seen REAL NOT NULL,
		last_error TEXT
	);
	`,
	// 18: a member's bots' reasoning level, and the model and reasoning a member last reported for each chat
	// with one of its bots (a chat can choose its own; the member is the authority, this is its last word)
	`
	ALTER TABLE remote_bots ADD COLUMN thinking TEXT NOT NULL DEFAULT '';
	ALTER TABLE sessions ADD COLUMN remote_model TEXT;
	ALTER TABLE sessions ADD COLUMN remote_thinking TEXT;
	`,
	// 19: the simpler permission model (docs/SECURITY.md) keeps no per-bot "always" answers, and a chat's answers
	// are keyed on commands now, so the old pattern keys mean nothing
	`
	DELETE FROM approval_rules;
	`,
	// 20: a chat's own approval mode (kept across restarts, unlike the old YOLO switch) and a scheduled task's
	// own mode; a task set to "allow" keeps running in YOLO, one set to "deny" or "ask" now asks the owner
	`
	ALTER TABLE sessions ADD COLUMN mode TEXT;
	ALTER TABLE jobs ADD COLUMN mode TEXT;
	UPDATE jobs SET mode = 'yolo' WHERE approvals = 'allow';
	ALTER TABLE jobs DROP COLUMN approvals;
	`,
	// 21: one switch, "let my other machines manage this one", in place of three: on only if all three were on
	`
	INSERT INTO settings (key, value)
		SELECT 'federation.managed', CASE WHEN (SELECT COUNT(*) FROM settings WHERE key IN ('federation.acceptSecrets', 'federation.acceptBotEdits', 'federation.acceptLogins') AND value = '1') = 3 THEN '1' ELSE '0' END
		ON CONFLICT(key) DO NOTHING;
	DELETE FROM settings WHERE key IN ('federation.acceptSecrets', 'federation.acceptBotEdits', 'federation.acceptLogins');
	`,
	// 22: projects group existing owner chats. The chat, its transcript and its bot outlive the project.
	`
	CREATE TABLE projects (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		instructions TEXT NOT NULL,
		default_bot_id TEXT,
		mode TEXT NOT NULL CHECK (mode IN ('standard','project')),
		icon TEXT NOT NULL,
		color TEXT NOT NULL,
		pinned INTEGER NOT NULL,
		archived INTEGER NOT NULL
	);
	CREATE TABLE project_items (
		id TEXT PRIMARY KEY,
		project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
		title TEXT NOT NULL,
		body TEXT NOT NULL,
		kind TEXT NOT NULL CHECK (kind IN ('file','note')),
		pinned INTEGER NOT NULL
	);
	CREATE INDEX project_items_project ON project_items(project_id);
	ALTER TABLE sessions ADD COLUMN project_id TEXT REFERENCES projects(id);
	ALTER TABLE sessions ADD COLUMN project_private INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE sessions ADD COLUMN project_relay INTEGER NOT NULL DEFAULT 0;
	CREATE INDEX sessions_project_recent ON sessions(project_id, deleted, last_active DESC);
	`,
	// 23: quick chats: one that is not kept (ephemeral) and one without the owner's memory and past chats (context)
	`
	ALTER TABLE sessions ADD COLUMN ephemeral INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE sessions ADD COLUMN context INTEGER NOT NULL DEFAULT 1;
	`,
	// 24: the MCP servers each member shares with this machine, as it last published them (kept while it is offline)
	`
	CREATE TABLE remote_mcp (
		node_id TEXT NOT NULL,
		server TEXT NOT NULL,
		view TEXT NOT NULL,
		updated_at REAL NOT NULL,
		PRIMARY KEY (node_id, server)
	);
	`,
	// 25: what was called a bot is a profile (docs/PERSISTENT-BOTS.md). Rows are kept; only names change.
	`
	ALTER TABLE sessions RENAME COLUMN bot TO profile;
	DROP INDEX sessions_bot_recent;
	CREATE INDEX sessions_profile_recent ON sessions(profile, deleted, last_active DESC);
	ALTER TABLE bot_overrides RENAME TO profile_overrides;
	ALTER TABLE profile_overrides RENAME COLUMN bot TO profile;
	ALTER TABLE audit RENAME COLUMN bot TO profile;
	ALTER TABLE skill_usage RENAME COLUMN bot TO profile;
	ALTER TABLE jobs RENAME COLUMN bot TO profile;
	ALTER TABLE remote_bots RENAME TO remote_profiles;
	ALTER TABLE remote_profiles RENAME COLUMN bot TO profile;
	ALTER TABLE reviews RENAME COLUMN bot TO profile;
	ALTER TABLE attachments RENAME COLUMN bot TO profile;
	ALTER TABLE projects RENAME COLUMN default_bot_id TO default_profile_id;
	`,
	// 26: persistent bots (docs/PERSISTENT-BOTS.md): background assistants made from a profile, what they have read
	// (cursors), each reflection cycle, the opportunities they keep and their activity. All deleted with their bot.
	`
	CREATE TABLE bots (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		role TEXT NOT NULL,
		focus TEXT NOT NULL,
		profile TEXT NOT NULL,
		model TEXT,
		interval_s INTEGER NOT NULL,
		enabled INTEGER NOT NULL,
		sources TEXT NOT NULL,
		daily_tokens INTEGER NOT NULL,
		appearance TEXT NOT NULL,
		notes TEXT NOT NULL DEFAULT '',
		next_run_at REAL,
		waiting_since REAL,
		last_cycle_at REAL,
		last_checked_at REAL,
		failures INTEGER NOT NULL DEFAULT 0,
		last_error TEXT NOT NULL DEFAULT '',
		created_at REAL NOT NULL,
		updated_at REAL NOT NULL
	);
	CREATE TABLE bot_cursors (
		bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
		source TEXT NOT NULL,
		key TEXT NOT NULL,
		cursor TEXT NOT NULL,
		updated_at REAL NOT NULL,
		PRIMARY KEY (bot_id, source, key)
	);
	CREATE TABLE bot_cycles (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
		occurrence TEXT NOT NULL UNIQUE,
		trigger TEXT NOT NULL,
		status TEXT NOT NULL,
		started_at REAL NOT NULL,
		finished_at REAL,
		observations INTEGER NOT NULL DEFAULT 0,
		chats INTEGER NOT NULL DEFAULT 0,
		created INTEGER NOT NULL DEFAULT 0,
		updated INTEGER NOT NULL DEFAULT 0,
		closed INTEGER NOT NULL DEFAULT 0,
		ignored INTEGER NOT NULL DEFAULT 0,
		summary TEXT NOT NULL DEFAULT '',
		model TEXT NOT NULL DEFAULT '',
		input_tokens INTEGER NOT NULL DEFAULT 0,
		output_tokens INTEGER NOT NULL DEFAULT 0,
		cost_usd REAL NOT NULL DEFAULT 0,
		error TEXT NOT NULL DEFAULT ''
	);
	CREATE INDEX bot_cycles_bot ON bot_cycles(bot_id, started_at DESC);
	CREATE TABLE opportunities (
		id TEXT PRIMARY KEY,
		bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
		title TEXT NOT NULL,
		description TEXT NOT NULL,
		relevance TEXT NOT NULL,
		next_action TEXT NOT NULL,
		priority TEXT NOT NULL,
		status TEXT NOT NULL,
		evidence TEXT NOT NULL,
		review_at REAL,
		expires_at REAL,
		feedback TEXT,
		feedback_note TEXT NOT NULL DEFAULT '',
		feedback_at REAL,
		merged_into TEXT,
		closed_reason TEXT NOT NULL DEFAULT '',
		created_at REAL NOT NULL,
		updated_at REAL NOT NULL,
		closed_at REAL
	);
	CREATE INDEX opportunities_bot ON opportunities(bot_id, status, updated_at DESC);
	CREATE TABLE bot_activity (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
		at REAL NOT NULL,
		kind TEXT NOT NULL,
		text TEXT NOT NULL,
		opportunity_id TEXT,
		cycle_id INTEGER
	);
	CREATE INDEX bot_activity_bot ON bot_activity(bot_id, id DESC);
	`,
	// 27: the search index over the owner's chats (src/core/chat-index.ts), derived from the transcripts. A deleted chat
	// leaves it at once, whatever deletes it.
	`
	CREATE TABLE chat_messages (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
		row INTEGER NOT NULL,
		role TEXT NOT NULL,
		at REAL NOT NULL,
		text TEXT NOT NULL,
		UNIQUE (session_id, row)
	);
	CREATE TABLE chat_index (
		session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
		row INTEGER NOT NULL,
		at REAL NOT NULL
	);
	CREATE VIRTUAL TABLE chat_messages_fts USING fts5(text, content='chat_messages', content_rowid='id', tokenize='porter unicode61');
	CREATE TRIGGER chat_messages_ai AFTER INSERT ON chat_messages BEGIN
		INSERT INTO chat_messages_fts(rowid, text) VALUES (new.id, new.text);
	END;
	CREATE TRIGGER chat_messages_ad AFTER DELETE ON chat_messages BEGIN
		INSERT INTO chat_messages_fts(chat_messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
	END;
	CREATE TRIGGER sessions_unindex AFTER UPDATE OF deleted ON sessions WHEN new.deleted = 1 BEGIN
		DELETE FROM chat_messages WHERE session_id = new.id;
		DELETE FROM chat_index WHERE session_id = new.id;
	END;
	`,
	// 28: a bot has two conversations: its one ongoing chat with the owner, and the background work the chat never shows.
	// It may write to the owner first (reach_out), and what it wrote is kept, so nothing is told twice.
	`
	ALTER TABLE sessions ADD COLUMN bot_id TEXT;
	ALTER TABLE bots ADD COLUMN chat_session TEXT;
	ALTER TABLE bots ADD COLUMN work_session TEXT;
	ALTER TABLE bots ADD COLUMN reach_out INTEGER NOT NULL DEFAULT 1;
	ALTER TABLE bots ADD COLUMN chat_seen_at REAL;
	ALTER TABLE bot_cycles ADD COLUMN submission_id INTEGER;
	ALTER TABLE bot_cycles ADD COLUMN cursors TEXT NOT NULL DEFAULT '[]';
	ALTER TABLE bot_cycles ADD COLUMN usage_before TEXT NOT NULL DEFAULT '';
	ALTER TABLE bot_cycles ADD COLUMN steps INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE opportunities ADD COLUMN told_at REAL;
	CREATE TABLE bot_messages (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
		cycle_id INTEGER NOT NULL UNIQUE,
		at REAL NOT NULL,
		note TEXT NOT NULL,
		opportunities TEXT NOT NULL
	);
	`,
	// 29: the owner lets bots read a project's shared chats, project by project.
	`
	ALTER TABLE projects ADD COLUMN bots_can_read INTEGER NOT NULL DEFAULT 0;
	`,
	// 30: the MCP servers a bot may look things up in, and which of them a look used; the times it set itself to look again.
	`
	ALTER TABLE bots ADD COLUMN mcp TEXT NOT NULL DEFAULT '[]';
	ALTER TABLE bots ADD COLUMN ahead TEXT NOT NULL DEFAULT '[]';
	ALTER TABLE bot_cycles ADD COLUMN servers TEXT NOT NULL DEFAULT '[]';
	`,
	// 31: the kinds of event each MCP server reports, known like its tools.
	`
	ALTER TABLE mcp_snapshots ADD COLUMN events TEXT NOT NULL DEFAULT '[]';
	`,
	// 32: what the requests beside the chats (titles, suggested replies) used, which no chat's history shows. It names no
	// chat, so it stays when one is deleted.
	`
	CREATE TABLE side_requests (
		id INTEGER PRIMARY KEY,
		at REAL NOT NULL,
		job TEXT NOT NULL,
		profile TEXT NOT NULL,
		model TEXT NOT NULL,
		input INTEGER NOT NULL,
		output INTEGER NOT NULL,
		cache_read INTEGER NOT NULL,
		reasoning INTEGER NOT NULL,
		cost REAL NOT NULL,
		failed INTEGER NOT NULL
	);
	CREATE INDEX side_requests_at ON side_requests(at);
	`,
	// 33: a bot may be let to make changes: at all, in its background looks too, and with which of the gateway's own tools
	// (the MCP servers' switches are in `mcp`). `wake_limit`: how often in a row it may be woken before the owner writes.
	`
	ALTER TABLE bots ADD COLUMN can_write INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE bots ADD COLUMN background_write INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE bots ADD COLUMN builtin TEXT NOT NULL DEFAULT '[]';
	ALTER TABLE bots ADD COLUMN wake_limit INTEGER NOT NULL DEFAULT 5;
	`,
	// 34: the keys a bot was given for its web requests (names, a JSON list); before, it used its profile's
	`
	ALTER TABLE bots ADD COLUMN keys TEXT NOT NULL DEFAULT '[]';
	`,
	// 35: each member's scheduled tasks, as it last published them (kept while it is offline)
	`
	CREATE TABLE remote_jobs (
		node_id TEXT PRIMARY KEY,
		view TEXT NOT NULL,
		updated_at REAL NOT NULL
	);
	`,
	// 36: fast mode: a chat's own choice (null: its profile's), and what a member last reported for its chats and profiles
	`
	ALTER TABLE sessions ADD COLUMN fast INTEGER;
	ALTER TABLE sessions ADD COLUMN remote_fast INTEGER;
	ALTER TABLE remote_profiles ADD COLUMN fast INTEGER NOT NULL DEFAULT 0;
	`,
	// 37: which bot saved a memory. Before, a bot's went into its profile's memory unmarked; the chat they came from says whose.
	`
	ALTER TABLE memories ADD COLUMN bot_id TEXT;
	UPDATE memories SET bot_id = (SELECT s.bot_id FROM sessions s WHERE s.id = substr(memories.source, 9))
		WHERE source LIKE 'session:%' AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = substr(memories.source, 9) AND s.bot_id IS NOT NULL);
	`,
	// 38: what a bot's look keeps for the next time the owner writes, and what each look looked up
	`
	CREATE TABLE bot_mentions (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
		at REAL NOT NULL,
		note TEXT NOT NULL,
		opportunities TEXT NOT NULL,
		settled_at REAL
	);
	CREATE INDEX bot_mentions_waiting ON bot_mentions(bot_id, settled_at);
	ALTER TABLE bot_cycles ADD COLUMN lookups TEXT NOT NULL DEFAULT '[]';
	`,
	// 39: derived positions in the immutable, visible Durable history. No tool arguments or results.
	`
	ALTER TABLE chat_index ADD COLUMN entry_id INTEGER;
	ALTER TABLE chat_messages ADD COLUMN original_entry INTEGER;
	CREATE TABLE history_position (
		conversation INTEGER PRIMARY KEY REFERENCES sessions(conversation_id) ON DELETE CASCADE,
		entry INTEGER NOT NULL, boundary INTEGER NOT NULL, summary INTEGER, ready INTEGER NOT NULL
	);
	CREATE TABLE late_runs (
		conversation INTEGER NOT NULL REFERENCES history_position(conversation) ON DELETE CASCADE,
		user INTEGER NOT NULL, entry INTEGER NOT NULL, PRIMARY KEY (conversation, user)
	) WITHOUT ROWID;
	CREATE TABLE tool_entries (
		conversation INTEGER NOT NULL REFERENCES history_position(conversation) ON DELETE CASCADE,
		handle TEXT NOT NULL, entry INTEGER NOT NULL, result INTEGER NOT NULL,
		PRIMARY KEY (conversation, handle, entry)
	) WITHOUT ROWID;
	CREATE INDEX tool_order ON tool_entries(conversation, entry, result);
	CREATE INDEX recent_calls ON tool_entries(conversation, entry) WHERE result = 0;
	CREATE TRIGGER sessions_drop_history AFTER UPDATE OF deleted ON sessions WHEN new.deleted = 1 BEGIN
		DELETE FROM history_position WHERE conversation = new.conversation_id;
	END;
	`,
	// 40: room planning, live state and thread history
	ROOM_HISTORY,
	// 41: session catalogue lookup
	CATALOG,
];

export type Row = Record<string, SQLInputValue>;

export class AppDb {
	readonly db: DatabaseSync;
	readonly path: string;

	constructor(path: string) {
		this.path = path;
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
		this.db = new DatabaseSync(path);
		this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
		this.migrate();
	}

	private migrate(): void {
		this.db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
		const row = this.db.prepare("SELECT version FROM schema_version").get() as { version: number } | undefined;
		let version = row?.version ?? 0;
		if (!row) this.db.prepare("INSERT INTO schema_version (version) VALUES (0)").run();
		while (version < MIGRATIONS.length) {
			const sql = MIGRATIONS[version]!;
			this.tx(() => {
				this.db.exec(sql);
				this.db.prepare("UPDATE schema_version SET version = ?").run(version + 1);
			});
			version++;
		}
	}

	get schemaVersion(): number {
		return (this.db.prepare("SELECT version FROM schema_version").get() as { version: number }).version;
	}

	tx<T>(fn: () => T): T {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const out = fn();
			this.db.exec("COMMIT");
			return out;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	all<T>(sql: string, ...params: SQLInputValue[]): T[] {
		return this.db.prepare(sql).all(...params) as T[];
	}

	get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
		return this.db.prepare(sql).get(...params) as T | undefined;
	}

	run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
		const r = this.db.prepare(sql).run(...params);
		return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
	}

	/** Consistent online copy (used by backup). */
	vacuumInto(target: string): void {
		this.db.prepare("VACUUM INTO ?").run(target);
	}

	close(): void {
		this.db.close();
	}
}

export const MIGRATION_COUNT = MIGRATIONS.length;
