// nHermes: the gateway daemon and its small admin CLI (the `nhermes` command).
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { mcpCommand, type McpOptions } from "./cli-mcp.ts";
import { ConfigError, loadConfig, NODE_NAME } from "./config.ts";
import { prepareStart } from "./core/pi-boot.ts";
import type { UpdateRun } from "./federation/update-all.ts";
import { logger } from "./log.ts";
// Everything that loads Pi is imported where it is used: `serve` first makes sure the Pi this data needs is
// installed (core/pi-boot.ts), which must happen before Pi's modules load.

const log = logger("cli");

const USAGE = `nHermes: your self-hosted agent gateway

nhermes <command> [options]

Commands:
  serve                       Run the gateway (one process owns the data directory)
  init [dir] [--name n] [--port p] [--data-dir d]
                              Write a starter config.yaml and secrets.env into dir (default: .)
  status                      Profiles, running sessions and scheduled jobs of the running gateway
  reload                      Re-read config.yaml (profiles and defaults apply at once; also on SIGHUP)
  backup [--out f] [--secrets]  Consistent backup (.tar.gz) made by the running gateway
  restore <file> [--with-config]  Restore a backup; the gateway must be stopped
  invite [--url u]            A one-time code (10 minutes) for another machine to join this network
  join <code> [--yes]         Join the network a code comes from (asks you to confirm first)
  members                     This machine and the other members, with reachability
  members remove <name>       Remove a member from the whole network
  leave                       Leave the network
  secret list                 The gateway's keys and tokens (names only) and what uses them
  secret set <NAME>           Set a key in secrets.env (asks for the value without showing it)
  secret rm <NAME>            Remove a key
  auth list                   Model providers you can sign in to, and which are signed in
  auth login <provider>       Sign this machine in to a provider (shows a code or link; the login stays on this machine)
  auth logout <provider>      Remove this machine's login for a provider
                              Add --machine <member> to any auth command to act on another machine
                              (it must allow it: Network, "Let other machines sign this machine in")
  update [--check]            Install the latest version from GitHub and restart (--check: only list what is new)
  update --all                Update every machine in the network, one at a time and this one last, each after a backup
                              (the others must allow it: Network, "Let my other machines manage this one")
  update rollback             Go back to the version before the last update
  panel password [--clear]    Set (or remove) the web panel's password; without one it is open on the LAN
  host trust <profile>            Show a profile's SSH host key fingerprints and trust them after you confirm
  memory <profile> [search text]  List or search a profile's memories
  memory <profile> add <text>     Save a memory for a profile (source: owner)
  memory <profile> rm <id>        Forget a memory
  mcp [list]                  MCP servers: state, tools, which profiles have them
  mcp show <name>             One server: status, warnings, its tools and what changed
  mcp add <name> --url u [--header 'Authorization=Bearer {{secret:NAME}}'] [--description d]
                [--read-only 'list_*'] [--include p] [--exclude p] [--exposure direct|deferred]
                              Add a server (keys go in secrets.env: nhermes secret set NAME). A profile gets it
                              by adding mcp:<name> to its tools (panel, Profiles)
                [--accept-any-certificate]
                              Connect without checking the server's certificate, for a self-signed one on your
                              own network (--check-certificate checks it again)
                [--oauth [--client-id id] [--client-secret '{{secret:NAME}}'] [--scope s] [--callback-port n]]
                              The server signs in with OAuth (then: nhermes mcp sign-in <name>). Without a
                              client id the gateway registers itself with the server
  mcp edit <name> [same options]  Change a server's settings (only the options given; --no-oauth turns sign-in off)
  mcp sign-in <name>          Sign in to a server that uses OAuth: shows a link, waits for the browser (or for
                              the address of the page it ended on, pasted here); Ctrl-C cancels
  mcp sign-out <name>         Remove this machine's sign-in to the server
  mcp share <name> <machine…|all>   Let other machines use the server (they turn it on for their profiles); adds to the machines already named
  mcp unshare <name> [machine…]     Stop sharing with those machines, or with all when none are named
  mcp test|refresh|enable|disable|rm <name>
                              Check it now, list its tools again, turn it on or off, remove it

Options:
  -c, --config <path>   Config file (default: $NHERMES_CONFIG or ./config.yaml)
  -h, --help            Show this help
`;

type InitOptions = { name?: string; port?: number; dataDir?: string };

const sampleConfig = (o: InitOptions) => `# nHermes configuration. Secrets go in secrets.env, not here.
server:
  host: 0.0.0.0          # all interfaces (the app, other machines, the panel); 127.0.0.1 keeps it on this machine
  port: ${o.port ?? 9119}
  name: nHermes
${o.name ? `node:\n  name: ${o.name}            # this machine in the network (nhermes invite / join)\n` : ""}dataDir: ${o.dataDir ?? "data"}
timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}

pi:                      # Pi's provider config; shared safely with the Pi CLI
  authPath: ~/.pi/agent/auth.json
  modelsPath: ~/.pi/agent/models.json

defaults:
  model: cerebras/gpt-oss-120b
  thinking: medium
  approvals: smart       # smart | manual | off
  approvalTimeoutS: 600

profiles:
  - name: main
    displayName: Main
    default: true
    description: Personal assistant
    instructions: |
      You are the owner's personal assistant, running on their own machine.
      Be direct and concise. Use tools to check facts instead of guessing.
`;

async function serve(configPath: string): Promise<void> {
	const config = loadConfig(configPath);
	mkdirSync(config.dataDir, { recursive: true });
	for (const line of prepareStart(config.dataDir, resolve(import.meta.dirname, ".."))) log.info(`pi: ${line}`);
	const [{ adminRoutes }, { createCore }, { federationAdminRoutes }, { startServer }, { finishPiUpdate }] = await Promise.all([
		import("./admin.ts"),
		import("./app.ts"),
		import("./federation/routes.ts"),
		import("./server.ts"),
		import("./core/actions.ts"),
	]);
	// After a software update the gateway exits with 75; systemd (Restart=on-failure) and launchd (KeepAlive) start it again.
	let restart: () => void = () => {};
	const core = await createCore(config, { updates: { restart: () => restart() } });
	const piUpdate = core.piUpdates.afterStart();
	if (piUpdate) finishPiUpdate(core, piUpdate);
	const server = await startServer(core, { host: config.server.host, port: config.server.port, federationPort: config.server.federationPort, extraRouters: [adminRoutes(core), federationAdminRoutes(core)] });
	await core.scheduler.start();
	core.members.start(() => core.roster.sync());
	core.updateAll.resume();
	core.updates.start();
	core.piUpdates.start();
	log.info("gateway ready", { profiles: core.profiles.names(), port: server.port, dataDir: config.dataDir });
	let stopping = false;
	const stop = async (signal: string) => {
		if (stopping) return;
		stopping = true;
		log.info("shutting down", { signal });
		await server.close();
		await core.close();
		process.exit(0);
	};
	process.on("SIGHUP", () => {
		try {
			const r = core.settings.reload();
			if (r.restartNeeded.length > 0) log.warn("reloaded; some changes need a restart", { settings: r.restartNeeded });
		} catch (error) {
			log.error("reload failed; keeping the running configuration", { error: error instanceof Error ? error.message : String(error) });
		}
	});
	restart = () => {
		log.info("restarting");
		void (async () => {
			await server.close();
			await core.close();
			process.exit(75);
		})();
	};
	process.on("SIGTERM", () => void stop("SIGTERM"));
	process.on("SIGINT", () => void stop("SIGINT"));
}

function init(dir: string, o: InitOptions = {}): void {
	if (o.name !== undefined && !NODE_NAME.test(o.name)) throw new ConfigError(`--name must match ${NODE_NAME}`);
	const target = resolve(dir);
	mkdirSync(target, { recursive: true });
	const cfg = join(target, "config.yaml");
	const secrets = join(target, "secrets.env");
	if (existsSync(cfg)) throw new ConfigError(`${cfg} already exists; not overwriting`);
	writeFileSync(cfg, sampleConfig(o));
	if (!existsSync(secrets)) {
		writeFileSync(secrets, `# Gateway token: enter it in the nHermes app (and nhermes uses it)\nNHERMES_TOKEN=${randomBytes(24).toString("base64url")}\n# PUSHOVER_USER_KEY=\n# PUSHOVER_APP_TOKEN=\n`, { mode: 0o600 });
	}
	process.stdout.write(`Wrote ${cfg} and ${secrets}\n`);
}

async function admin(configPath: string, method: string, path: string, body?: unknown): Promise<unknown> {
	const config = loadConfig(configPath);
	const host = config.server.host === "0.0.0.0" ? "127.0.0.1" : config.server.host;
	let res: Response;
	try {
		res = await fetch(`http://${host}:${config.server.port}${path}`, {
			method,
			headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	} catch {
		throw new ConfigError(`the gateway is not running on ${host}:${config.server.port}`);
	}
	const json = (await res.json()) as { detail?: string };
	if (!res.ok) throw new ConfigError(json.detail ?? `HTTP ${res.status}`);
	return json;
}

/** Starts updating every machine, or joins a run that is going, and prints each step until no machine is updating. */
async function updateAll(configPath: string): Promise<void> {
	const label: Record<string, string> = { waiting: "waiting", offline: "off", busy: "busy", updating: "updating", done: "updated", current: "up to date", skipped: "skipped", failed: "FAILED" };
	const printed = new Map<string, string>();
	const print = (r: UpdateRun) => {
		for (const m of r.machines) {
			const line = `${m.name}: ${label[m.state] ?? m.state}${m.state === "done" ? ` ${m.from} → ${m.to}` : ""}${m.detail ? `. ${m.detail}` : ""}`;
			if (m.state !== "waiting" && printed.get(m.name) !== line) process.stdout.write(`${line}\n`);
			printed.set(m.name, line);
		}
	};
	const status = async () => ((await admin(configPath, "GET", "/admin/software/all")) as { update: UpdateRun | null }).update;
	const going = await status();
	let run = going?.state === "running" && going.machines.some((m) => m.state === "waiting" || m.state === "updating") ? going : ((await admin(configPath, "POST", "/admin/software/all")) as { update: UpdateRun }).update;
	// This gateway goes away for its own update, the last one: long enough for a backup, packages and a restart.
	let silentSince: number | undefined;
	for (;;) {
		print(run);
		if (run.state !== "running") break;
		if (!run.machines.some((m) => m.state === "waiting" || m.state === "updating")) {
			process.stdout.write("The rest is updated once it is back or idle; this gateway keeps trying.\n");
			return;
		}
		await new Promise((r) => setTimeout(r, 1000));
		try {
			run = (await status()) ?? run;
			silentSince = undefined;
		} catch (error) {
			silentSince ??= Date.now();
			if (Date.now() - silentSince > 15 * 60_000) throw error;
		}
	}
	if (run.state === "stopped") process.exitCode = 1;
}

async function gatewayRunning(configPath: string): Promise<boolean> {
	const config = loadConfig(configPath);
	const host = config.server.host === "0.0.0.0" ? "127.0.0.1" : config.server.host;
	return fetch(`http://${host}:${config.server.port}/api/health`).then(
		() => true,
		() => false,
	);
}

/** Reads one line from the terminal without echoing it (falls back to a plain read when stdin is not a terminal). */
async function readHidden(prompt: string): Promise<string> {
	process.stdout.write(prompt);
	if (!process.stdin.isTTY) {
		const rl = createInterface({ input: process.stdin });
		const line = await new Promise<string>((resolve) => rl.once("line", resolve));
		rl.close();
		return line.trim();
	}
	return new Promise((resolve) => {
		let value = "";
		process.stdin.setRawMode(true);
		process.stdin.resume();
		const onData = (buf: Buffer) => {
			for (const ch of buf.toString("utf8")) {
				if (ch === "\r" || ch === "\n" || ch === "\u0004") {
					process.stdin.setRawMode(false);
					process.stdin.pause();
					process.stdin.off("data", onData);
					process.stdout.write("\n");
					return resolve(value.trim());
				}
				if (ch === "\u0003") {
					// Raw mode swallows Ctrl-C; hand it to the SIGINT handlers (a login cancels itself there).
					process.stdin.setRawMode(false);
					process.stdout.write("\n");
					process.kill(process.pid, "SIGINT");
					return;
				}
				if (ch === "\u007f") value = value.slice(0, -1);
				else value += ch;
			}
		};
		process.stdin.on("data", onData);
	});
}

type SoftwareView = { updatable: boolean; reason?: string; current?: { hash: string; subject: string }; available: { hash: string; subject: string }[] };

function describeSoftware(s: SoftwareView): string {
	const lines = [`Running ${s.current ? `${s.current.hash} (${s.current.subject})` : "an unknown version"}.`];
	if (!s.updatable && s.reason) lines.push(`Cannot update here: ${s.reason}.`);
	if (s.available.length === 0) lines.push("Up to date.");
	else lines.push(`${s.available.length} new commit${s.available.length === 1 ? "" : "s"}:`, ...s.available.map((c) => `  ${c.hash} ${c.subject}`), "Run nhermes update to install.");
	return `${lines.join("\n")}\n`;
}

type LoginView = {
	id: string;
	state: "waiting" | "prompt" | "done" | "failed" | "cancelled";
	events: ({ type: string; message?: string; links?: { url: string; label?: string }[]; url?: string; instructions?: string; userCode?: string; verificationUri?: string; expiresInSeconds?: number })[];
	prompt?: { type: "text" | "secret" | "select" | "manual_code"; message: string; options?: { id: string; label: string; description?: string }[] };
	message?: string;
};

function describeLoginEvent(e: LoginView["events"][number]): string {
	if (e.type === "device_code") return `Open ${e.verificationUri} and enter the code ${e.userCode}${e.expiresInSeconds ? ` (valid for ${Math.max(1, Math.round(e.expiresInSeconds / 60))} min)` : ""}.`;
	if (e.type === "auth_url") return `Open this link in a browser:\n  ${e.url}${e.instructions ? `\n${e.instructions}` : ""}\nIf the browser ends on a page that cannot load (127.0.0.1), copy that page's address and paste it when asked.`;
	const links = (e.links ?? []).map((l) => `\n  ${l.label ? `${l.label}: ` : ""}${l.url}`).join("");
	return `${e.message ?? ""}${links}`;
}

async function readLine(prompt: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return (await rl.question(prompt)).trim();
	} finally {
		rl.close();
	}
}

/** Starts a login through the gateway, shows what the provider asks for, and cancels it on Ctrl-C. */
async function authLogin(configPath: string, provider: string, base: string): Promise<void> {
	let session = (await admin(configPath, "POST", base, { provider })) as LoginView;
	const cancel = (): void => {
		void admin(configPath, "DELETE", `${base}/${session.id}`).catch(() => {}).finally(() => {
			process.stderr.write("\nCancelled.\n");
			process.exit(130);
		});
	};
	process.once("SIGINT", cancel);
	let shown = 0;
	let answered = "";
	for (;;) {
		for (const e of session.events.slice(shown)) process.stdout.write(`${describeLoginEvent(e)}\n`);
		shown = session.events.length;
		if (session.state === "done") return void process.stdout.write(`${session.message ?? "Signed in."}\n`);
		if (session.state === "failed" || session.state === "cancelled") throw new ConfigError(session.message ?? `login ${session.state}`);
		const p = session.prompt;
		if (session.state !== "prompt") answered = "";
		if (session.state === "prompt" && p && answered !== p.message) {
			answered = p.message;
			let value: string;
			if (p.type === "secret") value = await readHidden(`${p.message} (not shown): `);
			else if (p.type === "select") {
				const options = p.options ?? [];
				const list = options.map((o, i) => `  ${i + 1}. ${o.label}${o.description ? ` · ${o.description}` : ""}`).join("\n");
				const n = Number(await readLine(`${p.message}\n${list}\nNumber: `));
				value = options[n - 1]?.id ?? "";
			} else value = await readLine(`${p.message}: `);
			session = (await admin(configPath, "POST", `${base}/${session.id}/answer`, { value })) as LoginView;
			continue;
		}
		await new Promise((r) => setTimeout(r, 1000));
		session = (await admin(configPath, "GET", `${base}/${session.id}`)) as LoginView;
	}
}

const print = (v: unknown): void => void process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			config: { type: "string", short: "c" },
			help: { type: "boolean", short: "h" },
			out: { type: "string" },
			secrets: { type: "boolean" },
			"with-config": { type: "boolean" },
			url: { type: "string" },
			clear: { type: "boolean" },
			yes: { type: "boolean", short: "y" },
			check: { type: "boolean" },
			all: { type: "boolean" },
			name: { type: "string" },
			port: { type: "string" },
			"data-dir": { type: "string" },
			machine: { type: "string" },
			header: { type: "string", multiple: true },
			description: { type: "string" },
			"read-only": { type: "string", multiple: true },
			include: { type: "string", multiple: true },
			exclude: { type: "string", multiple: true },
			exposure: { type: "string" },
			"accept-any-certificate": { type: "boolean" },
			"check-certificate": { type: "boolean" },
			oauth: { type: "boolean" },
			"no-oauth": { type: "boolean" },
			"client-id": { type: "string" },
			"client-secret": { type: "string" },
			scope: { type: "string" },
			"callback-port": { type: "string" },
		},
	});
	const [command, ...rest] = positionals;
	if (values.help || !command) {
		process.stdout.write(USAGE);
		return;
	}
	const configPath = values.config ?? process.env.NHERMES_CONFIG ?? "config.yaml";
	switch (command) {
		case "serve":
			return serve(configPath);
		case "init":
			return init(rest[0] ?? ".", { name: values.name, port: values.port ? Number(values.port) : undefined, dataDir: values["data-dir"] });
		case "status":
			return print(await admin(configPath, "GET", "/admin/status"));
		case "reload": {
			const r = (await admin(configPath, "POST", "/admin/reload")) as { added: string[]; removed: string[]; changed: string[]; restartNeeded: string[] };
			const groups: [string, string[]][] = [["added", r.added], ["removed", r.removed], ["changed", r.changed]];
			const parts = groups.filter(([, v]) => v.length > 0).map(([k, v]) => `${k}: ${v.join(", ")}`);
			process.stdout.write(`Reloaded${parts.length ? ` (${parts.join("; ")})` : ", no profile changes"}.\n`);
			if (r.restartNeeded.length > 0) process.stdout.write(`Needs a restart to take effect: ${r.restartNeeded.join(", ")}\n`);
			return;
		}
		case "backup":
			return print(await admin(configPath, "POST", "/admin/backup", { out: values.out ? resolve(values.out) : undefined, includeSecrets: values.secrets === true }));
		case "restore": {
			const file = rest[0];
			if (!file) throw new ConfigError("restore needs a backup file");
			if (await gatewayRunning(configPath)) throw new ConfigError("stop the gateway first (systemctl --user stop nhermes)");
			const config = loadConfig(configPath);
			const { restoreBackup } = await import("./core/backup.ts");
			const r = restoreBackup(resolve(file), config.dataDir, config.configDir, values["with-config"] === true);
			process.stdout.write(`Restored into ${config.dataDir}${r.previous ? `; the previous data is in ${r.previous}` : ""}. Start the gateway again.\n`);
			return;
		}
		case "invite": {
			const r = (await admin(configPath, "POST", "/admin/federation/invite", { url: values.url })) as { code: string; expiresAt: number };
			process.stdout.write(`On the machine that should join, run:\n\n  nhermes join ${r.code}\n\nThe code works once, until ${new Date(r.expiresAt * 1000).toLocaleTimeString()}.\n`);
			return;
		}
		case "join": {
			const code = rest[0];
			if (!code) throw new ConfigError("usage: nhermes join <code>");
			const p = (await admin(configPath, "POST", "/admin/federation/preview", { code })) as { name: string; url: string; members: number };
			let answer = "y";
			if (!values.yes) {
				const rl = createInterface({ input: process.stdin, output: process.stdout });
				answer = (await rl.question(`Join the network of "${p.name}" (${p.url}, ${p.members} member${p.members === 1 ? "" : "s"})? Its members will be able to use this machine's profiles, and this machine theirs. [y/N] `)).trim().toLowerCase();
				rl.close();
			} else process.stdout.write(`Joining the network of "${p.name}" (${p.url}).\n`);
			if (answer !== "y" && answer !== "yes") return void process.stdout.write("Not joined.\n");
			const r = (await admin(configPath, "POST", "/admin/federation/join", { code })) as { members: string[] };
			return void process.stdout.write(`Joined. Members: ${r.members.join(", ")}\n`);
		}
		case "members": {
			if (rest[0] === "remove") {
				if (!rest[1]) throw new ConfigError("usage: nhermes members remove <name>");
				await admin(configPath, "DELETE", `/admin/members/${encodeURIComponent(rest[1])}`);
				return void process.stdout.write(`Removed ${rest[1]} from the network.\n`);
			}
			const r = (await admin(configPath, "GET", "/admin/members")) as { self: { name: string; url: string }; members: { name: string; url: string; reachable: boolean; last_error: string | null }[] };
			process.stdout.write(`${r.self.name} (this machine) ${r.self.url}\n`);
			for (const m of r.members) process.stdout.write(`${m.name} ${m.url} ${m.reachable ? "reachable" : `unreachable${m.last_error ? `: ${m.last_error}` : ""}`}\n`);
			if (r.members.length === 0) process.stdout.write("No other members. Add one with nhermes invite.\n");
			return;
		}
		case "secret": {
			const [sub, name] = rest;
			if (sub === "list" || !sub) {
				const r = (await admin(configPath, "GET", "/admin/secrets")) as { secrets: { name: string; set: boolean; source: string; usedBy: string[] }[] };
				for (const s of r.secrets) process.stdout.write(`${s.set ? "set  " : "unset"} ${s.name}${s.source === "environment" ? " (from the environment)" : ""}${s.usedBy.length ? `  · ${s.usedBy.join(", ")}` : ""}\n`);
				return;
			}
			if (!name) throw new ConfigError("usage: nhermes secret list | set <NAME> | rm <NAME>");
			if (sub === "rm") {
				const r = (await admin(configPath, "DELETE", `/admin/secrets/${encodeURIComponent(name)}`)) as { restartNeeded: boolean };
				return void process.stdout.write(`Removed ${name}.${r.restartNeeded ? " Restart the gateway for it to take effect." : ""}\n`);
			}
			if (sub !== "set") throw new ConfigError("usage: nhermes secret list | set <NAME> | rm <NAME>");
			const value = await readHidden(`Value for ${name} (not shown): `);
			const r = (await admin(configPath, "PUT", `/admin/secrets/${encodeURIComponent(name)}`, { value })) as { restartNeeded: boolean };
			return void process.stdout.write(`Set ${name}.${r.restartNeeded ? " Restart the gateway for it to take effect." : " In effect now."}\n`);
		}
		case "auth": {
			const [sub, provider] = rest;
			// --machine: the same routes, forwarded by this gateway to that member (which must allow it).
			const base = values.machine ? `/admin/remote/${encodeURIComponent(values.machine)}/logins` : "/admin/logins";
			if (sub === "list" || !sub) {
				const r = (await admin(configPath, "GET", base)) as { providers: { id: string; name: string; oauth: unknown; apiKey: boolean; status: { kind: string; expires?: number; source?: string }; lastError?: string }[] };
				for (const p of r.providers) {
					const st = p.status.kind === "oauth" ? `signed in${p.status.expires ? `, until ${new Date(p.status.expires).toLocaleString()}` : ""}` : p.status.kind === "key" ? `key (${p.status.source})` : "not signed in";
					process.stdout.write(`${p.id}  ${p.name}  ${st}${p.oauth ? "" : "  (key only; see nhermes secret)"}${p.lastError ? `  · last error: ${p.lastError}` : ""}\n`);
				}
				return;
			}
			if ((sub !== "login" && sub !== "logout") || !provider) throw new ConfigError("usage: nhermes auth list | login <provider> | logout <provider> [--machine <member>]");
			if (sub === "login") return authLogin(configPath, provider, base);
			await admin(configPath, "DELETE", `${base}/providers/${encodeURIComponent(provider)}`);
			return void process.stdout.write(`Signed out of ${provider}${values.machine ? ` on ${values.machine}` : ""}.\n`);
		}
		case "update": {
			if (values.check) {
				const s = (await admin(configPath, "POST", "/admin/software/check")) as SoftwareView;
				return void process.stdout.write(describeSoftware(s));
			}
			if (values.all) return updateAll(configPath);
			const path = rest[0] === "rollback" ? "/admin/software/rollback" : "/admin/software/update";
			const r = (await admin(configPath, "POST", path)) as { from: { hash: string }; to: { hash: string; subject: string }; packagesReinstalled: boolean; restarting: boolean };
			process.stdout.write(`Updated ${r.from.hash} → ${r.to.hash} (${r.to.subject})${r.packagesReinstalled ? ", packages reinstalled" : ""}.\n`);
			return void process.stdout.write(r.restarting ? "The gateway is restarting.\n" : "Restart the gateway to run the new version.\n");
		}
		case "panel": {
			if (rest[0] !== "password") throw new ConfigError("usage: nhermes panel password [--clear]");
			if (values.clear) {
				await admin(configPath, "POST", "/admin/panel/password", { password: null });
				return void process.stdout.write("The panel no longer asks for a password.\n");
			}
			const password = await readHidden("New panel password (not shown): ");
			await admin(configPath, "POST", "/admin/panel/password", { password });
			return void process.stdout.write("Panel password set; browsers sign in again.\n");
		}
		case "leave": {
			await admin(configPath, "POST", "/admin/federation/leave");
			return void process.stdout.write("Left the network.\n");
		}
		case "host": {
			const [sub, profile] = rest;
			if (sub !== "trust" || !profile) throw new ConfigError("usage: nhermes host trust <profile>");
			const scan = (await admin(configPath, "POST", `/admin/hosts/${profile}/scan`)) as { lines: string[]; fingerprints: string[] };
			process.stdout.write(`Host key fingerprints for ${profile}'s host:\n${scan.fingerprints.map((f) => `  ${f}`).join("\n")}\nCompare them with the host's own (ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub on it).\n`);
			const rl = createInterface({ input: process.stdin, output: process.stdout });
			const answer = (await rl.question("Trust these keys? [y/N] ")).trim().toLowerCase();
			rl.close();
			if (answer !== "y" && answer !== "yes") return void process.stdout.write("Not trusted.\n");
			await admin(configPath, "POST", `/admin/hosts/${profile}/trust`, { lines: scan.lines });
			return void process.stdout.write("Trusted.\n");
		}
		case "memory": {
			const [profile, sub, ...words] = rest;
			if (!profile) throw new ConfigError("usage: nhermes memory <profile> [search text | add <text> | rm <id>]");
			if (sub === "add") return print(await admin(configPath, "POST", `/admin/memory/${profile}`, { text: words.join(" ") }));
			if (sub === "rm") return print(await admin(configPath, "DELETE", `/admin/memory/${profile}/${words[0]}`));
			const q = [sub, ...words].filter(Boolean).join(" ");
			const r = (await admin(configPath, "GET", `/admin/memory/${profile}${q ? `?q=${encodeURIComponent(q)}` : ""}`)) as { items: { id: number; owner: string; pinned: number; body: string }[] };
			for (const m of r.items) process.stdout.write(`#${m.id} ${m.owner}${m.pinned ? " pinned" : ""}: ${m.body}\n`);
			return;
		}
		case "mcp":
			return mcpCommand((method, path, body) => admin(configPath, method, path, body), rest, values as McpOptions);
		default:
			process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
			process.exit(2);
	}
}

main().catch((error) => {
	if (error instanceof ConfigError) {
		process.stderr.write(`config error: ${error.message}\n`);
		process.exit(2);
	}
	process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
	process.exit(1);
});
