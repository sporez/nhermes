// Updating every machine from one (src/federation/update-all.ts, src/core/safe-update.ts): throwaway gateways in one
// network, each running from a git checkout of its own, with a restart that really closes the gateway and opens it again
// on the same ports. The order, the backups, machines that are off, busy or not to be updated, and what stops a run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Core } from "../../src/app.ts";
import { FederationError } from "../../src/federation/members.ts";
import type { Notification } from "../../src/notify/notifier.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { http } from "../api/client.ts";
import { code } from "../api/network.ts";
import { fauxModels, tempDir, testConfig, testCore } from "../helpers.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const HURRY = { retryMs: 60, pollMs: 30, limitMs: 20_000, reachMs: 400 };

type Gw = {
	name: string;
	core: Core;
	server: GatewayServer;
	code: string;
	dir: string;
	restarts: number;
	head: () => string;
	backups: () => string[];
	down: () => Promise<void>;
	up: () => Promise<void>;
	/** Called on each new core before it goes on with a run. */
	onUp?: (core: Core) => void;
	install: () => void;
};

/** One gateway per name, all allowing the others to manage them; `log` has what happened, in order. */
async function network(names: string[]) {
	const { dir, cleanup } = await tempDir();
	const dev = join(dir, "dev");
	const origin = join(dir, "origin.git");
	mkdirSync(dev);
	git(dir, "init", "-q", "--bare", "-b", "main", origin);
	git(dev, "init", "-q", "-b", "main");
	git(dev, "remote", "add", "origin", origin);
	const publish = (text: string) => {
		writeFileSync(join(dev, "package-lock.json"), JSON.stringify({ text }));
		git(dev, "add", ".");
		git(dev, "commit", "-q", "-m", text);
		git(dev, "push", "-q", "origin", "main");
		return git(dev, "log", "-1", "--format=%h");
	};
	publish("first");
	const log: string[] = [];
	const notes: Notification[] = [];
	const open = async (name: string): Promise<Gw> => {
		const d = join(dir, name);
		const checkout = join(d, "code");
		mkdirSync(d);
		writeFileSync(join(d, "config.yaml"), "# in every backup\n");
		git(dir, "clone", "-q", origin, checkout);
		const ports = { port: 0, federationPort: 0 };
		const g = { name, code: checkout, dir: d, restarts: 0, install: () => {} } as unknown as Gw;
		g.head = () => git(checkout, "log", "-1", "--format=%h");
		g.backups = () => {
			try {
				return readdirSync(join(d, "data", "update-backups")).sort();
			} catch {
				return [];
			}
		};
		g.up = async () => {
			g.core = await testCore(d, {
				models: fauxModels().models,
				config: testConfig(d, [{ name: `${name}main`, default: true }], { node: { name } }),
				notifier: { name: "test", send: async (n) => void notes.push(n) },
				updateAll: HURRY,
				updates: {
					codeDir: checkout,
					managed: true,
					installPackages: () => g.install(),
					restart: () => {
						g.restarts++;
						log.push(name);
						void g.down().then(g.up);
					},
				},
			});
			g.server = await startServer(g.core, { host: "127.0.0.1", ...ports });
			ports.port = g.server.port;
			ports.federationPort = g.core.members.pskPort()!;
			g.onUp?.(g.core);
			g.core.updateAll.resume();
		};
		g.down = async () => {
			// What this process began counts as an earlier one's, as it does after a real restart.
			g.core.db.run("UPDATE settings SET value = json_set(value, '$.boot', 'earlier') WHERE key LIKE 'actions.run.%'");
			// Its own fetching of the members' profiles is not to meet a closed database: a real process would just be gone.
			await g.core.roster.sync();
			await g.server.close();
			await g.core.close();
		};
		await g.up();
		return g;
	};
	const list: Gw[] = [];
	for (const n of names) list.push(await open(n));
	for (const g of list.slice(1)) await g.core.members.join(list[0]!.core.members.invite().code);
	for (const g of list) g.core.members.setManaged(true);
	for (const g of list) await g.core.roster.sync();
	const first = list[0]!;
	const state = (name: string) => first.core.updateAll.status()?.machines.find((m) => m.name === name)?.state;
	return {
		list,
		log,
		notes,
		publish,
		state,
		/** Waits until `what` holds, looking whenever a machine's state may have changed. */
		until: async (what: () => boolean, label: string) => {
			const end = Date.now() + 25_000;
			while (!what()) {
				assert.ok(Date.now() < end, `${label}: ${JSON.stringify(first.core.updateAll.status()?.machines)}`);
				await new Promise((r) => setTimeout(r, 25));
			}
		},
		close: async () => {
			for (const g of list) {
				await g.server.close().catch(() => {});
				await g.core.close().catch(() => {});
			}
			await cleanup();
		},
	};
}
const ended = (g: Gw) => () => !["running", undefined].includes(g.core.updateAll.status()?.state);

test("every machine is updated after a backup, one at a time, the one it was started from last and across its own restart", async () => {
	const net = await network(["alpha", "beta", "gamma"]);
	try {
		const [a, b, c] = net.list as [Gw, Gw, Gw];
		const from = a.head();
		const to = net.publish("second");
		// Older backups than are kept.
		mkdirSync(join(b.dir, "data", "update-backups"));
		for (const n of [1, 2, 3]) writeFileSync(join(b.dir, "data", "update-backups", `2020-01-0${n}.tar.gz`), "");
		const api = http(a.server.port);
		type Answer = { update: { state: string; machines: Record<string, unknown>[] } | null };
		assert.deepEqual(await api<Answer>("GET /network/software-update"), { update: null });
		const started = await api<Answer>("POST /network/software-update");
		assert.deepEqual(started.update!.machines.map((m) => [m.name, m.self, m.state]), [["beta", false, "waiting"], ["gamma", false, "waiting"], ["alpha", true, "waiting"]]);
		assert.equal(await code(api("POST /network/software-update")), "conflict", "it is going already");
		await net.until(ended(a), "the run ends");
		assert.deepEqual(net.log, ["beta", "gamma", "alpha"]);
		const { update } = await http(a.server.port)<Answer>("GET /network/software-update");
		assert.equal(update!.state, "done");
		for (const m of update!.machines) assert.deepEqual([m.state, m.from, m.to], ["done", from, to], String(m.name));
		for (const g of [a, b, c]) {
			assert.equal(g.head(), to);
			assert.equal(g.restarts, 1);
			const newest = g.backups().at(-1)!;
			assert.match(newest, new RegExp(`-before-update-from-${from}\\.tar\\.gz$`));
			assert.equal(statSync(join(g.dir, "data", "update-backups", newest)).mode & 0o777, 0o600);
		}
		assert.deepEqual(b.backups().slice(0, 2), ["2020-01-02.tar.gz", "2020-01-03.tar.gz"], "the three newest are kept");
		assert.equal(net.notes.length, 0);

		// Again, with nothing new: nobody restarts.
		a.core.updateAll.start();
		await net.until(ended(a), "the second run ends");
		assert.deepEqual(a.core.updateAll.status()!.machines.map((m) => m.state), ["current", "current", "current"]);
		assert.equal(net.log.length, 3);
	} finally {
		await net.close();
	}
});

test("machines that are off or busy hold nobody up and are updated later; ones that do not allow it or are too old are skipped", async () => {
	const net = await network(["alpha", "beta", "gamma", "delta", "old"]);
	try {
		const [a, b, c, d] = net.list as [Gw, Gw, Gw, Gw];
		const to = net.publish("second");
		await b.down();
		let spaces = [{}] as never[];
		c.core.spaces.list = () => spaces;
		d.core.members.setManaged(false);
		// An nHermes from before this feature has no such route.
		a.onUp = (core) => {
			const call = core.members.call.bind(core.members);
			core.members.call = (async (m, path, ...rest) => {
				if (m.name === "old" && path.startsWith("/federation/manage/software")) throw new FederationError(404, "not found");
				return call(m, path, ...rest);
			}) as typeof core.members.call;
		};
		a.onUp(a.core);
		a.core.updateAll.start();
		await net.until(() => net.state("alpha") === "done", "alpha is updated without waiting for them");
		const run = a.core.updateAll.status()!;
		assert.equal(run.state, "running");
		const of = (name: string) => run.machines.find((m) => m.name === name)!;
		assert.deepEqual([of("beta").state, of("gamma").state, of("delta").state, of("old").state], ["offline", "busy", "skipped", "skipped"]);
		assert.match(of("gamma").detail!, /1 space is open/);
		assert.match(of("delta").detail!, /^Delta doesn't let other machines manage it; turn on.*settings\.$/);
		assert.match(of("old").detail!, /too old to be updated from here/);
		assert.deepEqual(net.log, ["alpha"]);

		spaces = [];
		await net.until(() => net.state("gamma") === "done", "gamma is updated once it is idle");
		await b.up();
		await net.until(ended(a), "beta is updated once it is back");
		assert.equal(a.core.updateAll.status()!.state, "done");
		assert.deepEqual([b.head(), c.head()], [to, to]);
		assert.notEqual(d.head(), to);
	} finally {
		await net.close();
	}
});

test("an update that fails changes nothing there, stops the rest and tells the owner", async () => {
	const net = await network(["alpha", "beta", "gamma"]);
	try {
		const [a, b, c] = net.list as [Gw, Gw, Gw];
		const from = b.head();
		net.publish("second");
		let tries = 0;
		b.install = () => {
			if (++tries === 1) throw new Error("npm ERR! network");
		};
		a.core.updateAll.start();
		await net.until(ended(a), "the run stops");
		const run = a.core.updateAll.status()!;
		assert.equal(run.state, "stopped");
		assert.deepEqual(run.machines.map((m) => m.state), ["failed", "skipped", "skipped"]);
		assert.match(run.machines[0]!.detail!, /^The other version's packages could not be installed, so this one stays \(npm ERR! network\)\.$/);
		assert.match(run.machines[1]!.detail!, /because beta failed/);
		assert.equal(tries, 2, "its own packages are put back");
		assert.deepEqual([a.head(), b.head(), c.head()], [from, from, from]);
		assert.deepEqual(net.log, []);
		assert.deepEqual(net.notes.map((n) => n.title), ["Updating beta failed"]);

		// The next run finds it as it was, and works.
		a.core.updateAll.start();
		await net.until(ended(a), "the next run ends");
		assert.equal(a.core.updateAll.status()!.state, "done");
	} finally {
		await net.close();
	}
});

test("a machine that comes back cut off from another one stops the rest; one whose answer is lost is updated once", async () => {
	const net = await network(["alpha", "beta", "gamma"]);
	try {
		const [a, b, c] = net.list as [Gw, Gw, Gw];
		net.publish("second");
		b.onUp = (core) => {
			const call = core.members.call.bind(core.members);
			core.members.call = (async (m, ...rest) => (m.name === "gamma" ? Promise.reject(new FederationError(502, "no link")) : call(m, ...rest))) as typeof core.members.call;
		};
		const call = a.core.members.call.bind(a.core.members);
		let lost = 0;
		a.core.members.call = (async (m, path, body, method, ...rest) => {
			const r = await call(m, path, body, method, ...rest);
			if (method !== "POST" || !path.startsWith("/federation/manage/software")) return r;
			lost++;
			throw Object.assign(new FederationError(502, "socket hang up"), { requestSent: true });
		}) as typeof a.core.members.call;
		a.core.updateAll.start();
		await net.until(ended(a), "the run stops");
		const run = a.core.updateAll.status()!;
		assert.deepEqual(run.machines.map((m) => m.state), ["failed", "skipped", "skipped"]);
		assert.match(run.machines[0]!.detail!, /can no longer reach gamma/);
		assert.deepEqual([lost, b.restarts, c.restarts, a.restarts], [1, 1, 0, 0]);
	} finally {
		await net.close();
	}
});

test("only a member with the switch on can ask, for a run it names; waiting can be cancelled, an update cannot", async () => {
	const net = await network(["alpha", "beta"]);
	try {
		const [a, b] = net.list as [Gw, Gw];
		net.publish("second");
		const beta = a.core.members.byName("beta")!;
		const path = "/federation/manage/software";
		const run = "00000000-0000-4000-8000-000000000001";
		const status = (p: Promise<unknown>) => p.then(() => 200, (e: FederationError) => e.status);
		assert.equal(await status(a.core.members.call(beta, path, { run: "../x" })), 400);
		assert.equal(await status(a.core.members.call(beta, path, {})), 400);
		b.core.members.setManaged(false);
		for (const [method, p] of [["POST", path], ["GET", `${path}?run=${run}`], ["GET", `${path}/reach`]] as const) assert.equal(await status(a.core.members.call(beta, p, method === "POST" ? { run } : undefined, method)), 403);
		assert.equal((await fetch(`http://127.0.0.1:${b.server.port}${path}?run=${run}`)).status, 404, "not on the main port");
		assert.equal(b.restarts, 0);

		b.core.members.setManaged(true);
		await b.down();
		a.core.spaces.list = () => [{}] as never[];
		const api = http(a.server.port);
		await api("POST /network/software-update");
		await net.until(() => net.state("beta") === "offline" && net.state("alpha") === "busy", "both wait");
		const { update } = await api<{ update: { state: string; machines: { state: string }[] } }>("DELETE /network/software-update");
		assert.deepEqual([update.state, ...update.machines.map((m) => m.state)], ["cancelled", "skipped", "skipped"]);
		await b.up();
		a.core.spaces.list = () => [];
		await net.until(() => true, "");
		assert.deepEqual(net.log, []);
		// While one updates, it is left to finish.
		await api("POST /network/software-update");
		await net.until(() => net.state("beta") === "updating", "beta updates");
		assert.equal(await code(api("DELETE /network/software-update")), "conflict");
		await net.until(ended(a), "the run ends");
	} finally {
		await net.close();
	}
});
