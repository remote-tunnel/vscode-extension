import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAuthority, isValidName, parseAuthority } from '../authority';
import { describeEndpoint, parseTargets } from '../targets';

test('buildAuthority and parseAuthority are inverses', () => {
	assert.equal(buildAuthority('dev-box1'), 'vstunnel+dev-box1');
	assert.equal(parseAuthority('vstunnel+dev-box1'), 'dev-box1');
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
