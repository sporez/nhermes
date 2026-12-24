// Whether an MCP server is on the owner's own networks (this machine, the home network, a tailnet) or somewhere else.
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

const LOOKUP_MS = 2000;

const OWN = new BlockList();
for (const [net, bits] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["127.0.0.0", 8], ["169.254.0.0", 16], ["100.64.0.0", 10]] as const) OWN.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::1", 128], ["fc00::", 7], ["fe80::", 10]] as const) OWN.addSubnet(net, bits, "ipv6");

const own = (address: string) => OWN.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

/** Whether a server's address is outside the owner's own networks. One that cannot be resolved counts as outside. */
export async function isOutside(url: string): Promise<boolean> {
	const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
	if (isIP(host)) return !own(host);
	let timer: NodeJS.Timeout | undefined;
	try {
		const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), LOOKUP_MS)));
		const found = await Promise.race([lookup(host, { all: true }), late]);
		return found.length === 0 || found.some((a) => !own(a.address));
	} catch {
		return true;
	} finally {
		clearTimeout(timer);
	}
}
