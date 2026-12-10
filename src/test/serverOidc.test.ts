// Signs in to a real tunnel server with the fake identity provider. Skipped unless
// TUNNEL_SERVER_BIN names a tunnel-server binary built from remote-tunnel/remote-tunnel:
//
//   (cd ../remote-tunnel && go build -o /tmp/tunnel-server ./cmd/tunnel-server)
//   TUNNEL_SERVER_BIN=/tmp/tunnel-server node --test out/test/serverOidc.test.js

import * as assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import * as net from 'node:net';
import { test } from 'node:test';
import { fetchSignInSettings, refresh, signIn } from '../oidc';
import { ServerApi, ServerApiError } from '../serverApi';
import { FakeIdp } from './fakeIdp';

const binary = process.env.TUNNEL_SERVER_BIN;

async function freePort(): Promise<number> {
	const server = net.createServer();
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	const { port } = server.address() as net.AddressInfo;
	await new Promise((resolve) => server.close(resolve));
	return port;
}

async function startServer(idp: FakeIdp, extraArgs: string[]): Promise<{ url: string; process: ChildProcess; output: () => string }> {
	const port = await freePort();
	const url = `http://127.0.0.1:${port}`;
	let output = '';
	const child = spawn(binary ?? '', [
		`-listen=127.0.0.1:${port}`,
		`-public-url=${url}`,
		`-oidc-issuer-url=${idp.issuer}`,
		`-oidc-client-id=${idp.clientId}`,
		...extraArgs,
	]);
	child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
	child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
	const deadline = Date.now() + 10_000;
	for (;;) {
		try {
			// Ready once the server answers and has reached the provider.
			if ((await fetch(`${url}/healthz`)).ok && output.includes('OIDC provider reached')) {
				return { url, process: child, output: () => output };
			}
		} catch {
			// Not listening yet.
		}
		if (Date.now() > deadline || child.exitCode !== null) {
			child.kill();
			throw new Error(`tunnel-server did not start:\n${output}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

test('signs in to a real tunnel server', { skip: !binary && 'set TUNNEL_SERVER_BIN' }, async () => {
	const idp = await FakeIdp.start({ email: 'alice@example.com', groups: ['dev'] });
	const server = await startServer(idp, ['-oidc-groups-claim=groups', '-oidc-required-groups=dev']);
	try {
		const settings = await fetchSignInSettings(server.url);
		assert.deepEqual(settings, { issuer: idp.issuer, clientId: idp.clientId, scopes: ['openid', 'email', 'profile', 'offline_access'] });

		const session = await signIn(server.url, settings, idp.browser);
		assert.equal(session.account, 'alice@example.com');
		assert.deepEqual(await new ServerApi(server.url, session.idToken).listTunnels(), []);

		const renewed = await refresh(session);
		assert.deepEqual(await new ServerApi(server.url, renewed.idToken).listTunnels(), []);

		// Tokens the server must refuse.
		const now = Math.floor(Date.now() / 1000);
		const base = { iss: idp.issuer, aud: idp.clientId, sub: 'user-2', iat: now, exp: now + 600, email: 'bob@example.com', email_verified: true, groups: ['dev'] };
		for (const [name, claims] of Object.entries({
			'email not verified': { ...base, email_verified: false },
			'not in the required group': { ...base, groups: ['ops'] },
			'reserved name': { ...base, email: 'system:serviceaccount:dev:agent' },
			expired: { ...base, exp: now - 60 },
			'another audience': { ...base, aud: 'other-client' },
		})) {
			await assert.rejects(new ServerApi(server.url, idp.idToken(claims)).listTunnels(), (err: unknown) => {
				assert.ok(err instanceof ServerApiError, name);
				assert.equal(err.status, 401, name);
				return true;
			});
		}
	} finally {
		server.process.kill();
		await idp.close();
	}
});
