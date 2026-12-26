// The TLS certificate of an MCP server: which connection errors mean it was not accepted, in words the owner can act
// on, and the fetch for a server whose certificate the owner chose not to check (`acceptAnyCertificate`). A refused
// certificate ends the handshake, so nothing of the request, its key included, has left this machine.
import { Agent, buildConnector, fetch as undiciFetch, type RequestInfo as UndiciInput, type RequestInit as UndiciInit } from "undici";

/** Node's codes for a certificate it does not accept, with what is wrong, as the end of "The server's certificate …". */
const PROBLEMS: Record<string, string> = {
	DEPTH_ZERO_SELF_SIGNED_CERT: "is self-signed, so the gateway cannot confirm that this is the right server",
	SELF_SIGNED_CERT_IN_CHAIN: "was issued by a private authority this gateway does not know",
	UNABLE_TO_GET_ISSUER_CERT: "was issued by an authority this gateway does not know",
	UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "was issued by an authority this gateway does not know",
	UNABLE_TO_VERIFY_LEAF_SIGNATURE: "was issued by an authority this gateway does not know, or the server leaves out part of its chain",
	CERT_UNTRUSTED: "was issued by an authority this gateway does not trust",
	CERT_HAS_EXPIRED: "has expired",
	CERT_NOT_YET_VALID: "is not valid yet (is the clock right on both machines?)",
	CERT_REVOKED: "was revoked",
	ERR_TLS_CERT_ALTNAME_INVALID: "was made for another address than the one in the URL",
	HOSTNAME_MISMATCH: "was made for another address than the one in the URL",
};

/** What is wrong with the certificate, for an error code that means it was refused; undefined for any other code. */
export function certificateProblem(code: string): string | undefined {
	return Object.hasOwn(PROBLEMS, code) ? `The server's certificate ${PROBLEMS[code]} (${code}).` : undefined;
}

type Fetch = typeof globalThis.fetch;
const trusting = new Map<string, Fetch>();

/**
 * A fetch that takes any certificate from the host of `url`, on any port. Every other host is checked as usual, also
 * one a request is redirected to: an authorization server elsewhere never loses its check with the MCP server's.
 */
export function trustingFetch(url: string): Fetch {
	const host = new URL(url).hostname;
	let made = trusting.get(host);
	if (!made) {
		const checked = buildConnector({ allowH2: false });
		const unchecked = buildConnector({ allowH2: false, rejectUnauthorized: false });
		const dispatcher = new Agent({ connect: (options, done) => (options.hostname === host ? unchecked : checked)(options, done) });
		// Undici's own fetch: a dispatcher works only with the fetch of its own release, not with the one built into Node.
		made = ((input: UndiciInput, init?: UndiciInit) => undiciFetch(input, { ...init, dispatcher })) as unknown as Fetch;
		trusting.set(host, made);
	}
	return made;
}
