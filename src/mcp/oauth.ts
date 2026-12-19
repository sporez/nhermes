// How a server's `auth` settings become pi-mcp's OAuth settings, and which scope a sign-in asks for.
// Sessions (O2) build on `effectiveScope`; connections only need `oauthSettings`.
import { discoverOAuthServerInfo, type McpOAuthSettings, type OAuthChallenge } from "@earendil-works/pi-mcp/oauth";
import type { McpServerConfig } from "../config.ts";

/** The client name an authorization server shows the owner when it asks to approve. */
export const CLIENT_NAME = "nHermes";

/** `resolve` fills `{{secret:NAME}}` in the client secret, and throws when the key is not set. */
export function oauthSettings(config: McpServerConfig, resolve: (value: string) => string): McpOAuthSettings {
	const a = config.auth;
	if (!a) return {};
	return {
		clientName: CLIENT_NAME,
		...(a.clientId ? { clientId: a.clientId } : {}),
		...(a.clientSecret ? { clientSecret: resolve(a.clientSecret) } : {}),
		...(a.scope ? { scope: a.scope } : {}),
		...(a.callbackPort ? { callbackPort: a.callbackPort } : {}),
		...(a.callbackUrl ? { callbackUrl: a.callbackUrl } : {}),
		...(a.authServerMetadataUrl ? { authServerMetadataUrl: new URL(a.authServerMetadataUrl) } : {}),
	};
}

/**
 * The scope a sign-in asks for. The owner's `scope` wins. Otherwise pi-mcp asks for what the server
 * advertises, which may be nothing, and then the sign-in gets no refresh token and cannot renew; so when the
 * server advertises no scopes and its authorization server lists `offline_access`, ask for that. `undefined`
 * leaves the choice to pi-mcp. Renewals never use this: they keep the scope the sign-in was granted.
 * Discovery trouble also gives `undefined`: the sign-in itself reports it.
 */
export async function effectiveScope(serverUrl: string, settings: McpOAuthSettings, options: { challenge?: OAuthChallenge; fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<string | undefined> {
	if (settings.scope) return settings.scope;
	try {
		const info = await discoverOAuthServerInfo(serverUrl, {
			...(options.challenge?.resourceMetadataUrl ? { resourceMetadataUrl: options.challenge.resourceMetadataUrl } : {}),
			...(settings.authServerMetadataUrl ? { authorizationServerMetadataUrl: settings.authServerMetadataUrl } : {}),
			...(options.fetch ? { fetch: options.fetch } : {}),
			...(options.signal ? { signal: options.signal } : {}),
		});
		const advertised = info.resourceMetadata?.scopes_supported ?? [];
		return advertised.length === 0 && info.authorizationServerMetadata?.scopes_supported?.includes("offline_access") ? "offline_access" : undefined;
	} catch {
		return undefined;
	}
}
