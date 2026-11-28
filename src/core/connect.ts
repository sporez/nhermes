// Connecting another client (the nHermes app) to this gateway: the addresses it can use and the gateway token,
// for the panel and the client API. Only the owner is shown the token.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import type { Core } from "../app.ts";

/** The URLs a client on the LAN or the tailnet can reach this gateway at, most useful first. */
export function clientAddresses(c: Core): { label: string; url: string }[] {
	const { host, port } = c.config.server;
	const out: { label: string; url: string }[] = [];
	const add = (label: string, h: string) => {
		const url = `http://${h.includes(":") ? `[${h}]` : h}:${port}`;
		if (!out.some((a) => a.url === url)) out.push({ label, url });
	};
	if (c.config.node.url) out.push({ label: "Configured address (node.url)", url: c.config.node.url.replace(/\/$/, "") });
	if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
		add("This machine only (server.host is local)", "127.0.0.1");
		return out;
	}
	if (host !== "0.0.0.0" && host !== "::") {
		add("Listening address", host);
		return out;
	}
	const ipv4 = Object.values(networkInterfaces()).flatMap((l) => l ?? []).filter((i) => i.family === "IPv4" && !i.internal).map((i) => i.address);
	for (const a of ipv4.filter((a) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a))) add("Home network", a);
	// A .local name answers only where an mDNS responder runs: always on macOS, Avahi on Linux.
	const name = hostname().split(".")[0];
	if (name && (process.platform === "darwin" || existsSync("/run/avahi-daemon/pid"))) add("Home network, by name", `${name}.local`);
	for (const a of ipv4.filter((a) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a))) add("Tailscale (away from home)", a);
	const magic = tailscaleName();
	if (magic) add("Tailscale, by name", magic);
	return out;
}

/** This machine's Tailscale MagicDNS name, when the tailscale command is there to ask. */
function tailscaleName(): string | undefined {
	for (const bin of ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]) {
		try {
			const s = JSON.parse(execFileSync(bin, ["status", "--json"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] })) as { Self?: { DNSName?: string } };
			const n = s.Self?.DNSName?.replace(/\.$/, "");
			if (n) return n;
		} catch {
			// Not installed or not running.
		}
	}
	return undefined;
}

/**
 * The token clients use now. A new one generated since the start (secrets.newToken) replaces it at the next
 * restart: `newTokenAfterRestart` says so.
 */
export function gatewayToken(c: Core): { token: string; newTokenAfterRestart: boolean } {
	return { token: c.config.token, newTokenAfterRestart: (process.env[c.config.tokenEnv] ?? c.config.token) !== c.config.token };
}
