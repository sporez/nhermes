// Waiting on MCP connection state in tests.
import type { McpState } from "../../src/mcp/connection.ts";
import type { McpServers } from "../../src/mcp/servers.ts";

/** Resolves once `server` is in `state` (checked now and on every state change). */
export function reach(servers: McpServers, name: string, state: McpState, timeoutMs = 5000): Promise<void> {
	return new Promise((resolve, reject) => {
		const current = () => servers.status().find((s) => s.name === name)?.state;
		if (current() === state) return resolve();
		const t = setTimeout(() => (off(), reject(new Error(`${name} never reached ${state} (is ${current()})`))), timeoutMs);
		const off = servers.onStateChanged((n) => {
			if (n === name && current() === state) {
				clearTimeout(t);
				off();
				resolve();
			}
		});
	});
}
