// The user's credentials for the tunnel server: an OIDC session, a token stored with
// Sign In, or the VSTUNNEL_TOKEN environment variable.
//
// Only type imports from `vscode`, so it can be tested with node --test.

import type { SecretStorage } from 'vscode';
import { sameServer } from './authority';
import { needsRefresh, OidcError, parseSession, refresh, type OidcSession } from './oidc';

export const TOKEN_SECRET = 'vstunnel.userToken';
export const OIDC_SECRET = 'vstunnel.oidcSession';

export type Credential =
	| { readonly kind: 'oidc'; readonly token: string; readonly session: OidcSession }
	| { readonly kind: 'token' | 'environment'; readonly token: string };

/** The OIDC sign-in has expired and could not be renewed. */
export class SignInExpiredError extends Error {
	constructor(serverUrl: string, reason: string) {
		super(`Your sign-in to ${serverUrl} has expired (${reason}). Run "VS Tunnel: Sign In" again.`);
		this.name = 'SignInExpiredError';
	}
}

export class Credentials {
	/** The refresh in progress: refresh tokens may be single use, so never two at once. */
	private refreshing?: Promise<OidcSession>;

	constructor(
		private readonly secrets: SecretStorage,
		private readonly environmentToken: () => string | undefined = () => process.env.VSTUNNEL_TOKEN?.trim() || undefined,
		private readonly renew: (session: OidcSession) => Promise<OidcSession> = refresh,
		private readonly now: () => number = Date.now,
	) {}

	/**
	 * The credential for a server, renewing an ID token that is about to expire. Throws
	 * SignInExpiredError when the provider refuses to renew the OIDC session, which is
	 * then removed; when the provider cannot be reached, the session stays and the ID
	 * token is used while it lasts.
	 */
	async current(serverUrl: string): Promise<Credential | undefined> {
		const session = await this.session();
		if (session && sameServer(session.serverUrl, serverUrl)) {
			const fresh = await this.fresh(session);
			return { kind: 'oidc', token: fresh.idToken, session: fresh };
		}
		// The token stored by Sign In wins. The environment variable lets automated runs
		// and throwaway editor profiles connect without signing in.
		const stored = await this.secrets.get(TOKEN_SECRET);
		if (stored) {
			return { kind: 'token', token: stored };
		}
		const fromEnvironment = this.environmentToken();
		return fromEnvironment ? { kind: 'environment', token: fromEnvironment } : undefined;
	}

	/** The stored OIDC session, as is. */
	async session(): Promise<OidcSession | undefined> {
		return parseSession(await this.secrets.get(OIDC_SECRET));
	}

	/** Remembers an OIDC sign-in, replacing a stored token. */
	async storeSession(session: OidcSession): Promise<void> {
		await this.secrets.store(OIDC_SECRET, JSON.stringify(session));
		await this.secrets.delete(TOKEN_SECRET);
	}

	/** Remembers a token, replacing an OIDC sign-in. */
	async storeToken(token: string): Promise<void> {
		await this.secrets.store(TOKEN_SECRET, token);
		await this.secrets.delete(OIDC_SECRET);
	}

	async signOut(): Promise<void> {
		await this.secrets.delete(OIDC_SECRET);
		await this.secrets.delete(TOKEN_SECRET);
	}

	private fresh(session: OidcSession): Promise<OidcSession> {
		if (!needsRefresh(session, this.now())) {
			return Promise.resolve(session);
		}
		this.refreshing ??= this.renewStored(session).finally(() => {
			this.refreshing = undefined;
		});
		return this.refreshing;
	}

	private async renewStored(session: OidcSession): Promise<OidcSession> {
		try {
			const renewed = await this.renew(session);
			await this.secrets.store(OIDC_SECRET, JSON.stringify(renewed));
			return renewed;
		} catch (err) {
			// Another window shares the storage and may have renewed the session first,
			// using up the refresh token this one tried.
			const stored = await this.session();
			if (stored && stored.idToken !== session.idToken && !needsRefresh(stored, this.now())) {
				return stored;
			}
			const reason = err instanceof Error ? err.message : String(err);
			if (!(err instanceof OidcError && err.refused)) {
				// An outage: try again on the next call.
				if (session.expiresAt > this.now()) {
					return session;
				}
				throw new Error(`Cannot renew your sign-in to ${session.serverUrl}: ${reason}`);
			}
			if (stored?.idToken === session.idToken) {
				await this.secrets.delete(OIDC_SECRET);
			}
			throw new SignInExpiredError(session.serverUrl, reason);
		}
	}
}
