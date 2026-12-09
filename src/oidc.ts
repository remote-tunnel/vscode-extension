// OpenID Connect sign-in for the tunnel server: the server's sign-in settings, the
// authorization code flow with PKCE (RFC 7636) and a loopback redirect (RFC 8252), and
// refreshing ID tokens. The server verifies the ID tokens; this module only obtains them.
//
// No runtime dependency on the `vscode` module, so it can be tested with node --test.

import { createHash, randomBytes } from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';

const REQUEST_TIMEOUT_MS = 20_000;
/** How long the user has to finish signing in in the browser. */
export const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
/** ID tokens are refreshed when they expire within this margin. */
export const REFRESH_MARGIN_MS = 60_000;

/** The OIDC settings a tunnel server publishes at /.well-known/remote-tunnel. */
export interface OidcSettings {
	readonly issuer: string;
	readonly clientId: string;
	readonly scopes: readonly string[];
}

/** A user signed in with OIDC to a tunnel server. Stored as JSON in SecretStorage. */
export interface OidcSession {
	readonly serverUrl: string;
	readonly issuer: string;
	readonly clientId: string;
	readonly scopes: readonly string[];
	readonly idToken: string;
	readonly refreshToken?: string;
	/** When the ID token expires, in milliseconds since the epoch. */
	readonly expiresAt: number;
	/** The token's subject, stable for the user at the issuer. */
	readonly subject: string;
	/** How to show the user: the email address, else another name claim, else the subject. */
	readonly account: string;
}

export class OidcError extends Error {
	/**
	 * @param refused the provider answered and refused, so retrying the same request
	 * will not help; otherwise it could not be reached or failed.
	 */
	constructor(
		message: string,
		readonly refused = false,
	) {
		super(message);
		this.name = 'OidcError';
	}
}

/**
 * Reads the server's sign-in settings. Undefined: the server takes static tokens only,
 * including servers that predate the endpoint.
 */
export async function fetchSignInSettings(serverUrl: string): Promise<OidcSettings | undefined> {
	const url = `${serverUrl.replace(/\/+$/, '')}/.well-known/remote-tunnel`;
	const response = await get(url, 'the tunnel server');
	if (response.status === 404) {
		return undefined;
	}
	if (response.status >= 500) {
		throw new OidcError(`the tunnel server returned ${response.status} for ${response.url}`);
	}
	// A proxy in front of an older server may answer any path with a page of its own:
	// that server has no OIDC either.
	let body: { oidc?: Partial<OidcSettings> };
	try {
		body = response.ok ? ((await response.json()) as typeof body) : {};
	} catch {
		return undefined;
	}
	const oidc = body?.oidc;
	if (oidc === undefined || oidc === null) {
		return undefined;
	}
	if (
		typeof oidc.issuer !== 'string' ||
		typeof oidc.clientId !== 'string' ||
		!Array.isArray(oidc.scopes) ||
		!oidc.scopes.every((scope) => typeof scope === 'string')
	) {
		throw new OidcError('the tunnel server published invalid OIDC settings');
	}
	return { issuer: oidc.issuer, clientId: oidc.clientId, scopes: oidc.scopes };
}

interface ProviderMetadata {
	readonly authorizationEndpoint: string;
	readonly tokenEndpoint: string;
}

/** Reads the provider's discovery document (OpenID Connect Discovery 1.0). */
async function discover(issuer: string): Promise<ProviderMetadata> {
	const url = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
	const response = await get(url, 'the identity provider');
	const body = (await json(response, 'the identity provider')) as Record<string, unknown>;
	// The issuer must match exactly, or tokens would come from a different issuer than
	// the one the server trusts.
	if (body.issuer !== issuer) {
		throw new OidcError(`the identity provider names itself ${String(body.issuer)}, not ${issuer}`);
	}
	const { authorization_endpoint: authorizationEndpoint, token_endpoint: tokenEndpoint } = body;
	if (typeof authorizationEndpoint !== 'string' || typeof tokenEndpoint !== 'string') {
		throw new OidcError('the identity provider does not publish its authorization and token endpoints');
	}
	return { authorizationEndpoint, tokenEndpoint };
}

/**
 * Signs in with the authorization code flow: opens the provider's sign-in page with
 * openBrowser, waits for the browser to come back to a loopback listener and exchanges
 * the code for tokens.
 */
export async function signIn(
	serverUrl: string,
	settings: OidcSettings,
	openBrowser: (url: string) => Promise<boolean>,
	signal?: AbortSignal,
): Promise<OidcSession> {
	const provider = await discover(settings.issuer);
	const verifier = base64url(randomBytes(32));
	const state = base64url(randomBytes(16));
	const nonce = base64url(randomBytes(16));
	const loopback = await listenForCallback(state, signal);
	try {
		const params = {
			response_type: 'code',
			client_id: settings.clientId,
			redirect_uri: loopback.redirectUri,
			scope: settings.scopes.join(' '),
			state,
			nonce,
			code_challenge: base64url(createHash('sha256').update(verifier).digest()),
			code_challenge_method: 'S256',
		};
		const authorizationUrl = new URL(provider.authorizationEndpoint);
		for (const [name, value] of Object.entries(params)) {
			authorizationUrl.searchParams.set(name, value);
		}
		if (!(await openBrowser(authorizationUrl.toString()))) {
			throw new OidcError('the browser could not be opened');
		}
		const code = await loopback.code;
		const tokens = await tokenRequest(provider.tokenEndpoint, {
			grant_type: 'authorization_code',
			code,
			redirect_uri: loopback.redirectUri,
			client_id: settings.clientId,
			code_verifier: verifier,
		});
		const session = sessionFrom(serverUrl, settings, tokens, undefined);
		// The nonce ties the ID token to this sign-in. The server checks the signature.
		if (claims(session.idToken).nonce !== nonce) {
			throw new OidcError('the ID token is not for this sign-in (nonce mismatch)');
		}
		return session;
	} finally {
		loopback.close();
	}
}

/** Whether the session's ID token expires within REFRESH_MARGIN_MS. */
export function needsRefresh(session: OidcSession, now = Date.now()): boolean {
	return session.expiresAt - now < REFRESH_MARGIN_MS;
}

/**
 * Trades the session's refresh token for a new ID token. A response without an ID
 * token, which OpenID Connect Core 12.2 allows, is a failure: only ID tokens are
 * accepted by the server.
 */
export async function refresh(session: OidcSession): Promise<OidcSession> {
	if (!session.refreshToken) {
		throw new OidcError('the sign-in has expired and cannot be renewed (no refresh token)', true);
	}
	const provider = await discover(session.issuer);
	const tokens = await tokenRequest(provider.tokenEndpoint, {
		grant_type: 'refresh_token',
		refresh_token: session.refreshToken,
		client_id: session.clientId,
		scope: session.scopes.join(' '),
	});
	const renewed = sessionFrom(session.serverUrl, session, tokens, session.refreshToken);
	if (renewed.subject !== session.subject) {
		throw new OidcError('the renewed ID token is for another user', true);
	}
	return renewed;
}

/** Parses a stored session; undefined when it is missing or malformed. */
export function parseSession(stored: string | undefined): OidcSession | undefined {
	if (!stored) {
		return undefined;
	}
	try {
		const session = JSON.parse(stored) as Partial<OidcSession>;
		const strings = [session.serverUrl, session.issuer, session.clientId, session.idToken, session.subject, session.account];
		if (strings.every((value) => typeof value === 'string') && typeof session.expiresAt === 'number' && Array.isArray(session.scopes)) {
			return session as OidcSession;
		}
	} catch {
		// Treated as not signed in.
	}
	return undefined;
}

interface TokenResponse {
	readonly id_token?: unknown;
	readonly refresh_token?: unknown;
}

function sessionFrom(
	serverUrl: string,
	settings: OidcSettings,
	tokens: TokenResponse,
	previousRefreshToken: string | undefined,
): OidcSession {
	if (typeof tokens.id_token !== 'string' || tokens.id_token === '') {
		throw new OidcError('the identity provider returned no ID token', true);
	}
	const idClaims = claims(tokens.id_token);
	if (typeof idClaims.exp !== 'number' || typeof idClaims.sub !== 'string') {
		throw new OidcError('the ID token has no expiry or subject');
	}
	const name = [idClaims.email, idClaims.preferred_username, idClaims.name, idClaims.sub].find(
		(value): value is string => typeof value === 'string' && value !== '',
	);
	return {
		serverUrl,
		issuer: settings.issuer,
		clientId: settings.clientId,
		scopes: settings.scopes,
		idToken: tokens.id_token,
		// A provider that does not rotate refresh tokens returns none on refresh.
		refreshToken: typeof tokens.refresh_token === 'string' && tokens.refresh_token !== '' ? tokens.refresh_token : previousRefreshToken,
		expiresAt: idClaims.exp * 1000,
		subject: idClaims.sub,
		account: name ?? idClaims.sub,
	};
}

/** The claims of a JWT, without verifying it. */
export function claims(jwt: string): Record<string, unknown> {
	const parts = jwt.split('.');
	if (parts.length !== 3) {
		throw new OidcError('the ID token is not a JWT');
	}
	try {
		const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
		if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
			return payload as Record<string, unknown>;
		}
	} catch {
		// Reported below.
	}
	throw new OidcError('the ID token has an unreadable payload');
}

async function tokenRequest(endpoint: string, form: Record<string, string>): Promise<TokenResponse> {
	let response: Response;
	try {
		response = await fetch(endpoint, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
			body: new URLSearchParams(form).toString(),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch (err) {
		throw new OidcError(`cannot reach the identity provider: ${message(err)}`);
	}
	const text = await response.text();
	let body: Record<string, unknown> = {};
	try {
		body = JSON.parse(text) as Record<string, unknown>;
	} catch {
		// Reported below with the status.
	}
	if (!response.ok) {
		// RFC 6749 section 5.2: error and error_description.
		const detail = [body.error, body.error_description].filter((value) => typeof value === 'string').join(': ');
		throw new OidcError(
			`the identity provider refused the token request (${response.status}${detail ? `: ${detail}` : ''})`,
			response.status >= 400 && response.status < 500,
		);
	}
	return body;
}

interface Loopback {
	readonly redirectUri: string;
	/** Settles when the browser comes back with a code or an error. */
	readonly code: Promise<string>;
	close(): void;
}

/** Listens on 127.0.0.1 for the provider's redirect with the authorization code. */
async function listenForCallback(state: string, signal?: AbortSignal): Promise<Loopback> {
	let resolveCode!: (code: string) => void;
	let rejectCode!: (err: Error) => void;
	const code = new Promise<string>((resolve, reject) => {
		resolveCode = resolve;
		rejectCode = reject;
	});
	// Callers may stop waiting (cancel, close) before anyone awaits the promise.
	code.catch(() => {});

	const server = http.createServer((request, response) => {
		const url = new URL(request.url ?? '/', 'http://127.0.0.1');
		if (request.method !== 'GET' || url.pathname !== '/callback') {
			response.writeHead(404).end();
			return;
		}
		const page = (status: number, text: string) => {
			response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
			response.end(`<!DOCTYPE html><title>VS Tunnel</title><p>${escapeHtml(text)}</p>`);
		};
		// The state ties the redirect to this sign-in; anything else is someone else's.
		if (url.searchParams.get('state') !== state) {
			page(400, 'This sign-in link is not for the current sign-in. Start it again from the editor.');
			return;
		}
		const error = url.searchParams.get('error');
		if (error) {
			const description = url.searchParams.get('error_description');
			page(400, `Sign-in failed: ${description || error}. You can close this tab.`);
			rejectCode(new OidcError(`the identity provider reported ${error}${description ? `: ${description}` : ''}`));
			return;
		}
		const value = url.searchParams.get('code');
		if (!value) {
			page(400, 'The identity provider sent no authorization code.');
			rejectCode(new OidcError('the identity provider sent no authorization code'));
			return;
		}
		page(200, 'Signed in to VS Tunnel. You can close this tab and return to the editor.');
		resolveCode(value);
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => resolve());
	});

	const timeout = setTimeout(() => rejectCode(new OidcError('signing in took too long')), SIGN_IN_TIMEOUT_MS);
	const onAbort = () => rejectCode(new OidcError('signing in was cancelled'));
	signal?.addEventListener('abort', onAbort, { once: true });
	if (signal?.aborted) {
		onAbort();
	}
	const { port } = server.address() as AddressInfo;
	return {
		redirectUri: `http://127.0.0.1:${port}/callback`,
		code,
		close: () => {
			clearTimeout(timeout);
			signal?.removeEventListener('abort', onAbort);
			server.closeAllConnections();
			server.close();
		},
	};
}

async function get(url: string, what: string): Promise<Response> {
	try {
		return await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
	} catch (err) {
		throw new OidcError(`cannot reach ${what}: ${message(err)}`);
	}
}

async function json(response: Response, what: string): Promise<unknown> {
	if (!response.ok) {
		throw new OidcError(`${what} returned ${response.status} for ${response.url}`);
	}
	try {
		return await response.json();
	} catch {
		throw new OidcError(`${what} returned an invalid response for ${response.url}`);
	}
}

function base64url(bytes: Buffer): string {
	return bytes.toString('base64url');
}

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function message(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
