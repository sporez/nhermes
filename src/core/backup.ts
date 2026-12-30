// Backups of a running gateway and restoring one. The databases are copied consistently while they are in use; a backup
// holds the data folder's lasting parts, the configuration and, when asked, the secrets.
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Core } from "../app.ts";
import { logger } from "../log.ts";

const log = logger("backup");

/** Consistent copy of a live SQLite file (WAL-safe) through a separate read connection. */
function snapshotSqlite(src: string, dest: string): void {
	const db = new DatabaseSync(src, { readOnly: true });
	try {
		db.prepare("VACUUM INTO ?").run(dest);
	} finally {
		db.close();
	}
}

/** Writes a .tar.gz with data/ (databases as snapshots), config.yaml, skills/ and profiles/. */
export function makeBackup(core: Core, out: string, includeSecrets: boolean): { path: string; bytes: number } {
	const stage = mkdtempSync(join(tmpdir(), "nhermes-backup-"));
	try {
		const data = join(stage, "data");
		mkdirSync(data, { recursive: true });
		snapshotSqlite(join(core.config.dataDir, "durable.sqlite"), join(data, "durable.sqlite"));
		core.db.vacuumInto(join(data, "app.sqlite"));
		if (!includeSecrets) {
			// Member pair secrets are credentials (also queued introductions and the key that signs panel
			// cookies): without --secrets a restored machine joins again. The panel password hash stays.
			const copy = new DatabaseSync(join(data, "app.sqlite"));
			try {
				copy.exec("UPDATE members SET secret = '', prev_secret = NULL, prev_until = NULL; DELETE FROM invites; DELETE FROM member_outbox; DELETE FROM settings WHERE key = 'panel.cookieKey';");
			} finally {
				copy.close();
			}
		}
		// The MCP servers' OAuth tokens: a restored copy whose refresh token has been renewed since asks to sign in again.
		const mcpAuth = join(core.config.dataDir, "mcp-auth.json");
		if (existsSync(mcpAuth)) cpSync(mcpAuth, join(data, "mcp-auth.json"));
		for (const sub of ["workspaces", "ssh", "browser"]) {
			const from = join(core.config.dataDir, sub);
			if (existsSync(from)) cpSync(from, join(data, sub), { recursive: true, filter: (p) => !/\/(Cache|Code Cache|GPUCache|Service Worker\/CacheStorage)(\/|$)/.test(p) && !/Singleton(Lock|Socket|Cookie)$/.test(p) });
		}
		const conf = join(stage, "config");
		mkdirSync(conf);
		cpSync(core.config.configPath, join(conf, "config.yaml"));
		for (const sub of ["skills", "__KEEP_DIR_PROFILES__"]) {
			const from = join(core.config.configDir, sub);
			if (existsSync(from)) cpSync(from, join(conf, sub), { recursive: true });
		}
		const secrets = join(core.config.configDir, "secrets.env");
		if (includeSecrets && existsSync(secrets)) cpSync(secrets, join(conf, "secrets.env"));
		mkdirSync(dirname(out), { recursive: true });
		// Owner-only from the first byte: the file exists with mode 0600 before tar writes to it.
		closeSync(openSync(out, "w", 0o600));
		execFileSync("tar", ["-czf", out, "-C", stage, "data", "config"]);
		chmodSync(out, 0o600);
		const bytes = Number(execFileSync("wc", ["-c", out]).toString().trim().split(/\s+/)[0]);
		log.info("backup written", { path: out, bytes, includeSecrets });
		return { path: out, bytes };
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

/**
 * Restores a backup into an (offline) installation: the current data directory is kept aside as
 * <dataDir>.pre-restore-<time>, config files are restored only when `withConfig`.
 */
export function restoreBackup(file: string, dataDir: string, configDir: string, withConfig: boolean): { previous?: string } {
	const stage = mkdtempSync(join(tmpdir(), "nhermes-restore-"));
	try {
		execFileSync("tar", ["-xzf", file, "-C", stage]);
		if (!existsSync(join(stage, "data", "durable.sqlite"))) throw new Error(`${basename(file)} is not an nhermes backup`);
		let previous: string | undefined;
		if (existsSync(dataDir)) {
			previous = `${dataDir}.pre-restore-${new Date().toISOString().replace(/[:.]/g, "-")}`;
			renameSync(dataDir, previous);
		}
		cpSync(join(stage, "data"), dataDir, { recursive: true });
		if (withConfig) cpSync(join(stage, "config"), configDir, { recursive: true });
		return { previous };
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}
