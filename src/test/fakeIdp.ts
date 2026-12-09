// A fake OpenID Connect provider for tests: discovery, JWKS, an authorization endpoint
// that signs the user in at once and redirects back, and a token endpoint for the
// authorization code (with PKCE) and refresh token grants. ID tokens are signed with
// RS256, so a real tunnel server can verify them.

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';

export interface FakeIdpOptions {
	clientId?: string;
	email?: string;
	emailVerified?: boolean;
	groups?: string[];
	/** Lifetime of ID tokens in seconds. */
	idTokenTtl?: number;
}

interface Grant {
	readonly redirectUri: string;
	readonly challenge: string;
	readonly nonce?: string;
}

export class FakeIdp {
	readonly clientId: string;
	issuer = '';
	/** The authorization endpoint answers with this error instead of a code. */
	denyWith?: string;
	/** Refresh responses leave out the ID token, as OIDC Core 12.2 allows. */
	omitIdTokenOnRefresh = false;
	/** Token requests received, by grant type. */
	readonly tokenRequests: Record<string, number> = {};

	private readonly server: http.Server;
	private readonly key: KeyObject;
	private readonly publicJwk: Record<string, unknown>;
	private readonly codes = new Map<string, Grant>();
	private readonly refreshTokens = new Set<string>();

	private constructor(private readonly options: FakeIdpOptions) {
		this.clientId = options.clientId ?? 'remote-tunnel';
		const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
		this.key = privateKey;
		this.publicJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'key-1', alg: 'RS256', use: 'sig' };
		this.server = http.createServer((request, response) => {
			this.handle(request, response).catch((err: unknown) => {
				response.writeHead(500).end(String(err));
			});
		});
	}

	static async start(options: FakeIdpOptions = {}): Promise<FakeIdp> {
		const idp = new FakeIdp(options);
		await new Promise<void>((resolve) => idp.server.listen(0, '127.0.0.1', () => resolve()));
		idp.issuer = `http://127.0.0.1:${(idp.server.address() as AddressInfo).port}`;
		return idp;
	}

	close(): Promise<void> {
		this.server.closeAllConnections();
		return new Promise((resolve) => this.server.close(() => resolve()));
	}

	/** Stands in for the browser: follows the sign-in page's redirect back to the editor. */
	readonly browser = async (url: string): Promise<boolean> => {
		const response = await fetch(url);
		await response.text();
		return true;
	};

	private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
		const url = new URL(request.url ?? '/', this.issuer);
		const sendJson = (status: number, body: unknown) => {
			response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
		};
		switch (`${request.method} ${url.pathname}`) {
			case 'GET /.well-known/openid-configuration':
				return sendJson(200, {
					issuer: this.issuer,
					authorization_endpoint: `${this.issuer}/auth`,
					token_endpoint: `${this.issuer}/token`,
					jwks_uri: `${this.issuer}/keys`,
					response_types_supported: ['code'],
					subject_types_supported: ['public'],
					id_token_signing_alg_values_supported: ['RS256'],
					code_challenge_methods_supported: ['S256'],
				});
			case 'GET /keys':
				return sendJson(200, { keys: [this.publicJwk] });
			case 'GET /auth': {
				const query = url.searchParams;
				const redirect = new URL(query.get('redirect_uri') ?? '');
				if (redirect.hostname !== '127.0.0.1' || query.get('client_id') !== this.clientId || query.get('code_challenge_method') !== 'S256') {
					return sendJson(400, { error: 'invalid_request' });
				}
				redirect.searchParams.set('state', query.get('state') ?? '');
				if (this.denyWith) {
					redirect.searchParams.set('error', this.denyWith);
				} else {
					const code = randomBytes(16).toString('hex');
					this.codes.set(code, {
						redirectUri: query.get('redirect_uri') ?? '',
						challenge: query.get('code_challenge') ?? '',
						nonce: query.get('nonce') ?? undefined,
					});
					redirect.searchParams.set('code', code);
				}
				response.writeHead(302, { Location: redirect.toString() }).end();
				return;
			}
			case 'POST /token': {
				const form = new URLSearchParams(await body(request));
				const grantType = form.get('grant_type') ?? '';
				this.tokenRequests[grantType] = (this.tokenRequests[grantType] ?? 0) + 1;
				if (form.get('client_id') !== this.clientId) {
					return sendJson(401, { error: 'invalid_client' });
				}
				if (grantType === 'authorization_code') {
					const grant = this.codes.get(form.get('code') ?? '');
					this.codes.delete(form.get('code') ?? '');
					const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
					if (!grant || grant.redirectUri !== form.get('redirect_uri') || grant.challenge !== challenge) {
						return sendJson(400, { error: 'invalid_grant', error_description: 'bad code, redirect URI or verifier' });
					}
					return sendJson(200, this.tokens(grant.nonce, true));
				}
				if (grantType === 'refresh_token') {
					const presented = form.get('refresh_token') ?? '';
					if (!this.refreshTokens.delete(presented)) {
						return sendJson(400, { error: 'invalid_grant', error_description: 'unknown refresh token' });
					}
					return sendJson(200, this.tokens(undefined, !this.omitIdTokenOnRefresh));
				}
				return sendJson(400, { error: 'unsupported_grant_type' });
			}
			default:
				response.writeHead(404).end();
		}
	}

	/** A token response; refresh tokens rotate, as Dex's do. */
	private tokens(nonce: string | undefined, withIdToken: boolean): Record<string, unknown> {
		const refreshToken = randomBytes(16).toString('hex');
		this.refreshTokens.add(refreshToken);
		const now = Math.floor(Date.now() / 1000);
		const result: Record<string, unknown> = { access_token: 'opaque', token_type: 'Bearer', expires_in: 3600, refresh_token: refreshToken };
		if (withIdToken) {
			result.id_token = this.idToken({
				iss: this.issuer,
				aud: this.clientId,
				sub: 'user-1',
				iat: now,
				exp: now + (this.options.idTokenTtl ?? 3600),
				email: this.options.email ?? 'alice@example.com',
				email_verified: this.options.emailVerified ?? true,
				...(this.options.groups ? { groups: this.options.groups } : {}),
				...(nonce ? { nonce } : {}),
			});
		}
		return result;
	}

	idToken(claims: Record<string, unknown>): string {
		const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
		const signed = `${encode({ alg: 'RS256', kid: 'key-1', typ: 'JWT' })}.${encode(claims)}`;
		return `${signed}.${sign('sha256', Buffer.from(signed), this.key).toString('base64url')}`;
	}
}

function body(request: http.IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		request.on('data', (chunk: Buffer) => chunks.push(chunk));
		request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		request.on('error', reject);
	});
}
