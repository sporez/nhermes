// Throwaway gateways for client API tests that need a network: one or more gateways with a scripted model,
// each listening on its own port, joined through the first one's invite codes.
import { join } from "node:path";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import type { CoreOptions } from "../../src/app.ts";
import type { ProfileConfig, Config } from "../../src/config.ts";
import { startServer } from "../../src/server.ts";
import { tempDir, testConfig, testCore } from "../helpers.ts";
import { http } from "./client.ts";

export type GatewayOptions = { profiles?: ProfileConfig[]; config?: Partial<Config>; core?: Omit<CoreOptions, "config" | "models"> };

export async function startGateway(dir: string, name: string, opts: GatewayOptions = {}) {
	const d = join(dir, name);
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const config = testConfig(d, opts.profiles ?? [{ name: `${name}main`, default: true }], { node: { name }, ...opts.config });
	const core = await testCore(d, { ...opts.core, models, config });
	const server = await startServer(core, { host: "127.0.0.1", port: 0 });
	return { name, core, config, server, faux, port: server.port, api: http(server.port) };
}

export type Gateway = Awaited<ReturnType<typeof startGateway>>;

/** One gateway per name; `join` puts the others in the first one's network. */
export async function gateways(names: string[], opts: GatewayOptions & { join?: boolean; each?: Record<string, GatewayOptions> } = {}) {
	const { dir, cleanup } = await tempDir();
	const list: Gateway[] = [];
	for (const name of names) list.push(await startGateway(dir, name, { ...opts, ...opts.each?.[name] }));
	if (opts.join !== false) {
		for (const g of list.slice(1)) await g.core.members.join(list[0]!.core.members.invite().code);
		for (const g of list) await g.core.roster.sync();
	}
	return {
		dir,
		list,
		close: async () => {
			for (const g of list) {
				// A test may have taken a gateway offline already.
				await g.server.close().catch(() => {});
				await g.core.close();
			}
			await cleanup();
		},
	};
}

/** The code an API call fails with, "ok" when it succeeds. */
export const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code: string }) => e.code);
