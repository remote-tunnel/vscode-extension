import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { claims, fetchSignInSettings, needsRefresh, OidcError, parseSession, refresh, REFRESH_MARGIN_MS, signIn, type OidcSettings } from '../oidc';
import { FakeIdp } from './fakeIdp';

const SERVER = 'https://tunnel.example.com';

function settingsFor(idp: FakeIdp): OidcSettings {
	return { issuer: idp.issuer, clientId: idp.clientId, scopes: ['openid', 'email', 'offline_access'] };
}

/** A server answering /.well-known/remote-tunnel with status and body. */
async function wellKnownServer(status: number, body: string): Promise<{ url: string; close: () => void }> {
	const server = http.createServer((request, response) => {
		if (request.url === '/.well-known/remote-tunnel') {
			response.writeHead(status, { 'Content-Type': 'application/json' }).end(body);
		} else {
			response.writeHead(404).end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, close: () => server.close() };
}

test('fetchSignInSettings reads the OIDC settings, or none', async () => {
	const settings = { issuer: 'https://dex.example.com', clientId: 'remote-tunnel', scopes: ['openid', 'email'] };
	for (const [status, body, want] of [
		[200, JSON.stringify({ oidc: settings, future: true }), settings],
		[200, '{}', undefined],
		// A server from before the endpoint existed, maybe behind a proxy with its own pages.
		[404, 'not found', undefined],
		[200, '<!DOCTYPE html><p>Welcome', undefined],
	] as const) {
		const server = await wellKnownServer(status, body);
		try {
			assert.deepEqual(await fetchSignInSettings(server.url), want);
		} finally {
			server.close();
		}
	}
	for (const [status, body] of [
		[200, JSON.stringify({ oidc: { issuer: 'https://dex.example.com' } })],
		[500, '{}'],
	] as const) {
		const server = await wellKnownServer(status, body);
		try {
			await assert.rejects(fetchSignInSettings(server.url), OidcError);
		} finally {
			server.close();
		}
	}
});

test('signIn runs the code flow with PKCE through a loopback redirect', async () => {
	const idp = await FakeIdp.start({ email: 'alice@example.com' });
	try {
		const session = await signIn(SERVER, settingsFor(idp), idp.browser);
		assert.equal(session.serverUrl, SERVER);
		assert.equal(session.account, 'alice@example.com');
		assert.equal(session.subject, 'user-1');
		assert.ok(session.refreshToken);
		assert.ok(session.expiresAt > Date.now() + 30 * 60_000);
		assert.equal(claims(session.idToken).aud, idp.clientId);
		assert.equal(idp.tokenRequests.authorization_code, 1);
		// What is stored can be read back.
		assert.deepEqual(parseSession(JSON.stringify(session)), session);
	} finally {
		await idp.close();
	}
});

test('signIn reports the provider refusing, and a browser that does not open', async () => {
	const idp = await FakeIdp.start();
	try {
		idp.denyWith = 'access_denied';
		await assert.rejects(signIn(SERVER, settingsFor(idp), idp.browser), /access_denied/);
		idp.denyWith = undefined;
		await assert.rejects(signIn(SERVER, settingsFor(idp), async () => false), /browser could not be opened/);
		// An issuer that names itself differently is not trusted.
		await assert.rejects(signIn(SERVER, { ...settingsFor(idp), issuer: `${idp.issuer}/` }, idp.browser), /names itself/);
	} finally {
		await idp.close();
	}
});

test('signIn can be cancelled while the user is in the browser', async () => {
	const idp = await FakeIdp.start();
	try {
		const controller = new AbortController();
		const pending = signIn(SERVER, settingsFor(idp), async () => {
			setTimeout(() => controller.abort(), 10);
			return true;
		}, controller.signal);
		await assert.rejects(pending, /cancelled/);
	} finally {
		await idp.close();
	}
});

test('the loopback listener ignores redirects for another sign-in', async () => {
	const idp = await FakeIdp.start();
	try {
		const session = await signIn(SERVER, settingsFor(idp), async (url) => {
			const redirectUri = new URL(url).searchParams.get('redirect_uri') ?? '';
			// A forged redirect without the right state changes nothing.
			const forged = await fetch(`${redirectUri}?code=forged&state=wrong`);
			assert.equal(forged.status, 400);
			return idp.browser(url);
		});
		assert.equal(session.account, 'alice@example.com');
	} finally {
		await idp.close();
	}
});

test('refresh renews the ID token, and fails without one', async () => {
	const idp = await FakeIdp.start({ idTokenTtl: 30 });
	try {
		const session = await signIn(SERVER, settingsFor(idp), idp.browser);
		assert.ok(needsRefresh(session), `a token living 30s is within the ${REFRESH_MARGIN_MS}ms margin`);
		assert.ok(!needsRefresh(session, session.expiresAt - REFRESH_MARGIN_MS - 1));

		const renewed = await refresh(session);
		assert.notEqual(renewed.idToken, session.idToken);
		assert.notEqual(renewed.refreshToken, session.refreshToken, 'the fake IdP rotates refresh tokens');
		assert.equal(renewed.account, session.account);
		// The old refresh token was used up.
		await assert.rejects(refresh(session), (err: unknown) => err instanceof OidcError && err.refused && /invalid_grant/.test(err.message));

		idp.omitIdTokenOnRefresh = true;
		await assert.rejects(refresh(renewed), /no ID token/);
		await assert.rejects(refresh({ ...renewed, refreshToken: undefined }), /no refresh token/);
	} finally {
		await idp.close();
	}
});

test('parseSession rejects what is not a session', () => {
	for (const stored of [undefined, '', 'not json', '{}', JSON.stringify({ serverUrl: SERVER, idToken: 'x' })]) {
		assert.equal(parseSession(stored), undefined, String(stored));
	}
	assert.throws(() => claims('not-a-jwt'), OidcError);
	assert.throws(() => claims('a.!!!.c'), OidcError);
});
