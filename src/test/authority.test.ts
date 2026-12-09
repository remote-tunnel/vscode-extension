import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAuthority, buildLink, describeAuthority, isValidName, parseAuthority, sameServer } from '../authority';
import { describeEndpoint, parseTargets } from '../targets';

test('buildAuthority and parseAuthority are inverses', () => {
	assert.equal(buildAuthority('dev-box1'), 'vstunnel+dev-box1');
	assert.deepEqual(parseAuthority('vstunnel+dev-box1'), { name: 'dev-box1' });
});

test('an authority can carry the server and a token, in lowercase hex', () => {
	const token = 'eyJhbGciOiJIUzI1NiJ9.Mixed-Case_Token';
	const authority = buildAuthority('k8s-dev-ws', 'https://Tunnel.Example.com/', token);
	assert.match(authority, /^vstunnel\+k8s-dev-ws\.[0-9a-f]+$/);
	assert.deepEqual(parseAuthority(authority), { name: 'k8s-dev-ws', server: 'https://Tunnel.Example.com', token });
	// VS Code may change the case of an authority; the hex survives it.
	assert.deepEqual(parseAuthority(authority.toUpperCase().replace('VSTUNNEL+K8S-DEV-WS', 'vstunnel+k8s-dev-ws')), {
		name: 'k8s-dev-ws',
		server: 'https://Tunnel.Example.com',
		token,
	});

	const withoutToken = buildAuthority('k8s-dev-ws', 'http://127.0.0.1:18080');
	assert.deepEqual(parseAuthority(withoutToken), { name: 'k8s-dev-ws', server: 'http://127.0.0.1:18080' });
	assert.equal(describeAuthority(parseAuthority(withoutToken)), 'k8s-dev-ws @ 127.0.0.1:18080');
	assert.equal(describeAuthority({ name: 'a' }), 'a');
	assert.equal(describeAuthority(parseAuthority(authority)).includes(token), false);
});

test('parses the authority the operator writes into a Workspace status.uri', () => {
	// ConnectURI in the Go repository's internal/controller, checked there by TestConnectURI.
	const fromOperator = 'vstunnel+alice-dev.7b22736572766572223a2268747470733a2f2f74756e6e656c2e6578616d706c652e636f6d227d';
	assert.deepEqual(parseAuthority(fromOperator), { name: 'alice-dev', server: 'https://tunnel.example.com' });
	assert.equal(buildAuthority('alice-dev', 'https://tunnel.example.com'), fromOperator);
});

test('buildAuthority rejects bad servers and tokens', () => {
	assert.throws(() => buildAuthority('a', undefined, 'token'));
	assert.throws(() => buildAuthority('a', 'ftp://host'));
	assert.throws(() => buildAuthority('a', 'not a url'));
	assert.throws(() => buildAuthority('a', 'https://user:pw@host'));
	assert.throws(() => buildAuthority('a', 'https://host/?q=1'));
	assert.throws(() => buildAuthority('a', 'https://host', ''));
});

test('parseAuthority rejects malformed connection details without echoing them', () => {
	const hex = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('hex');
	const secret = 'super-secret-token';
	for (const bad of [
		'vstunnel+a.',
		'vstunnel+a.xyz',
		'vstunnel+a.abc',
		`vstunnel+a.${Buffer.from('not json').toString('hex')}`,
		`vstunnel+a.${hex([1])}`,
		`vstunnel+a.${hex({ token: secret })}`,
		`vstunnel+a.${hex({ server: 'ftp://h', token: secret })}`,
		`vstunnel+a.${hex({ server: 'https://h', token: 5 })}`,
		`vstunnel+a.${hex({ server: 'https://h', token: '' })}`,
		`vstunnel+A.${hex({ server: 'https://h' })}`,
	]) {
		assert.throws(
			() => parseAuthority(bad),
			(err: Error) => {
				const details = bad.slice('vstunnel+a.'.length);
				return !err.message.includes(secret) && (details.length < 4 || !err.message.includes(details));
			},
			bad,
		);
	}
});

test('buildLink opens the folder through the editor URL protocol', () => {
	assert.equal(buildLink('vscode', 'vstunnel+a', '/workspace'), 'vscode://vscode-remote/vstunnel+a/workspace');
	assert.equal(buildLink('vscodium', 'vstunnel+a', 'home/my dir'), 'vscodium://vscode-remote/vstunnel+a/home/my%20dir');
	assert.equal(buildLink('vscode', 'vstunnel+a', '/'), 'vscode://vscode-remote/vstunnel+a/');
});

test('sameServer ignores host case and trailing slashes', () => {
	assert.equal(sameServer('https://Tunnel.example.com/', 'https://tunnel.example.com'), true);
	assert.equal(sameServer('https://tunnel.example.com', 'https://tunnel.example.com:8443'), false);
	assert.equal(sameServer('http://tunnel.example.com', 'https://tunnel.example.com'), false);
	assert.equal(sameServer('', 'https://tunnel.example.com'), false);
});

test('names: only lowercase letters, digits and hyphens, with no leading or trailing hyphen', () => {
	for (const ok of ['a', 'local', 'dev-box1', '0', 'a'.repeat(63)]) {
		assert.equal(isValidName(ok), true, ok);
	}
	for (const bad of ['', 'Local', '-a', 'a-', 'a.b', 'a+b', 'a/b', 'a b', 'a'.repeat(64)]) {
		assert.equal(isValidName(bad), false, bad);
	}
});

test('parseAuthority rejects other prefixes and invalid names', () => {
	assert.throws(() => parseAuthority('ssh-remote+host'));
	assert.throws(() => parseAuthority('vstunnel'));
	assert.throws(() => parseAuthority('vstunnel+'));
	assert.throws(() => parseAuthority('vstunnel+Bad'));
	assert.throws(() => parseAuthority('vstunnel+a+b'));
	assert.throws(() => buildAuthority('Bad'));
});

test('parseTargets: default tcp host, unix socket, tokens passed through', () => {
	const { targets, problems } = parseTargets({
		local: { port: 8000, connectionToken: 'abc' },
		sock: { socketPath: '/tmp/x.sock', connectionTokenFile: '/tmp/token' },
		other: { host: '10.0.0.5', port: 9000 },
	});
	assert.deepEqual(problems, []);
	assert.deepEqual(targets.get('local'), {
		endpoint: { kind: 'tcp', host: '127.0.0.1', port: 8000 },
		connectionToken: 'abc',
		connectionTokenFile: undefined,
	});
	assert.deepEqual(targets.get('sock')?.endpoint, { kind: 'unix', socketPath: '/tmp/x.sock' });
	assert.equal(targets.get('sock')?.connectionTokenFile, '/tmp/token');
	assert.equal(describeEndpoint(targets.get('other')!.endpoint), '10.0.0.5:9000');
	assert.equal(describeEndpoint(targets.get('sock')!.endpoint), '/tmp/x.sock');
});

test('parseTargets: invalid entries are skipped and reported', () => {
	const { targets, problems } = parseTargets({
		Bad: { port: 1 },
		noport: {},
		badport: { port: 70000 },
		strport: { port: '8000' },
		both: { port: 1, socketPath: '/tmp/a' },
		twotokens: { port: 1, connectionToken: 'a', connectionTokenFile: '/b' },
		notobj: 5,
		ok: { port: 1 },
	});
	assert.deepEqual([...targets.keys()], ['ok']);
	assert.equal(problems.length, 7);
});

test('parseTargets: empty values and non-objects', () => {
	assert.equal(parseTargets(undefined).targets.size, 0);
	assert.equal(parseTargets(null).problems.length, 0);
	assert.equal(parseTargets([]).problems.length, 1);
	assert.equal(parseTargets('x').problems.length, 1);
});
