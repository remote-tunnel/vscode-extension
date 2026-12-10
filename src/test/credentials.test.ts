import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SecretStorage } from 'vscode';
import { Credentials, OIDC_SECRET, SignInExpiredError, TOKEN_SECRET } from '../credentials';
import { OidcError, type OidcSession } from '../oidc';

const SERVER = 'https://tunnel.example.com';
const NOW = 1_800_000_000_000;

class MemorySecrets {
	readonly values = new Map<string, string>();
	async get(key: string) {
		return this.values.get(key);
	}
	async store(key: string, value: string) {
		this.values.set(key, value);
	}
	async delete(key: string) {
		this.values.delete(key);
	}
}

function session(idToken: string, expiresAt: number, serverUrl = SERVER): OidcSession {
	return {
		serverUrl,
		issuer: 'https://dex.example.com',
		clientId: 'remote-tunnel',
		scopes: ['openid'],
		idToken,
		refreshToken: `refresh-${idToken}`,
		expiresAt,
		subject: 'user-1',
		account: 'alice@example.com',
	};
}

function setup(renew: (s: OidcSession) => Promise<OidcSession>, environment?: string) {
	const secrets = new MemorySecrets();
	const credentials = new Credentials(secrets as unknown as SecretStorage, () => environment, renew, () => NOW);
	return { secrets, credentials };
}

test('an OIDC session for the server comes first, then a stored token, then the environment', async () => {
	const { secrets, credentials } = setup(async () => assert.fail('no refresh expected'), 'env-token');
	assert.deepEqual(await credentials.current(SERVER), { kind: 'environment', token: 'env-token' });
	await credentials.storeToken('static-token');
	assert.deepEqual(await credentials.current(SERVER), { kind: 'token', token: 'static-token' });

	await credentials.storeSession(session('id-1', NOW + 3600_000));
	assert.equal(secrets.values.has(TOKEN_SECRET), false, 'signing in with OIDC replaces the stored token');
	const current = await credentials.current(`${SERVER}/`);
	assert.equal(current?.kind, 'oidc');
	assert.equal(current?.token, 'id-1');
	// A session for another server does not apply.
	assert.deepEqual(await credentials.current('https://other.example.com'), { kind: 'environment', token: 'env-token' });

	await credentials.storeToken('static-token');
	assert.equal(secrets.values.has(OIDC_SECRET), false, 'a stored token replaces the OIDC session');
	await credentials.signOut();
	assert.equal(secrets.values.size, 0);
});

test('an expiring ID token is renewed once, however many callers ask', async () => {
	let renewals = 0;
	const { secrets, credentials } = setup(async (old) => {
		renewals++;
		await new Promise((resolve) => setTimeout(resolve, 10));
		return session(`${old.idToken}-renewed`, NOW + 3600_000);
	});
	await credentials.storeSession(session('id-1', NOW + 30_000));
	const tokens = await Promise.all([1, 2, 3].map(() => credentials.current(SERVER)));
	assert.deepEqual(tokens.map((c) => c?.token), ['id-1-renewed', 'id-1-renewed', 'id-1-renewed']);
	assert.equal(renewals, 1);
	assert.equal(JSON.parse(secrets.values.get(OIDC_SECRET) ?? '{}').idToken, 'id-1-renewed');
	// Fresh now: no more renewals.
	await credentials.current(SERVER);
	assert.equal(renewals, 1);
});

test('a failed renewal removes the session and asks to sign in again', async () => {
	const { secrets, credentials } = setup(async () => {
		throw new OidcError('the identity provider returned no ID token', true);
	});
	await credentials.storeSession(session('id-1', NOW - 1000));
	await assert.rejects(credentials.current(SERVER), (err: unknown) => {
		assert.ok(err instanceof SignInExpiredError);
		assert.match(err.message, /no ID token.*Sign In/);
		return true;
	});
	assert.equal(secrets.values.has(OIDC_SECRET), false);
});

test('an unreachable provider keeps the session, and its token while it lasts', async () => {
	let renewals = 0;
	const { secrets, credentials } = setup(async () => {
		renewals++;
		throw new OidcError('cannot reach the identity provider: fetch failed');
	});
	await credentials.storeSession(session('id-1', NOW + 30_000));
	assert.equal((await credentials.current(SERVER))?.token, 'id-1');
	assert.equal((await credentials.current(SERVER))?.token, 'id-1');
	assert.equal(renewals, 2, 'each call tries again');

	await credentials.storeSession(session('id-2', NOW - 1000));
	await assert.rejects(credentials.current(SERVER), (err: unknown) => {
		assert.ok(!(err instanceof SignInExpiredError));
		assert.match(String(err), /Cannot renew.*fetch failed/);
		return true;
	});
	assert.equal(secrets.values.has(OIDC_SECRET), true, 'the session stays for the next try');
});

test('a renewal lost to another window uses the session that window stored', async () => {
	const { secrets, credentials } = setup(async () => {
		// Meanwhile another window renewed the session and used up the refresh token.
		secrets.values.set(OIDC_SECRET, JSON.stringify(session('id-other-window', NOW + 3600_000)));
		throw new OidcError('invalid_grant', true);
	});
	await credentials.storeSession(session('id-1', NOW + 10_000));
	assert.equal((await credentials.current(SERVER))?.token, 'id-other-window');
	assert.equal(secrets.values.has(OIDC_SECRET), true);
});
