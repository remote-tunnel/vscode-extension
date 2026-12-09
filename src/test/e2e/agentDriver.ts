// End-to-end driver run by the Go agent tests (internal/agent/extension_e2e_test.go in
// remote-tunnel/remote-tunnel).
//
// Usage: E2E_USER_TOKEN=<token> node out/test/e2e/agentDriver.js <server-url> <tunnel-id>
//
// It uses the extension's own modules, without VS Code, against the real tunnel server
// and a Go agent whose VS Code Server is a fake echo server: it lists the tunnel,
// connects through the relay, opens two server sockets through the control protocol and
// pushes data through each. The result is printed on stdout as one JSON line.

import { randomBytes } from 'crypto';
import type { MessagePassing } from '../../messagePassing';
import { ServerApi } from '../../serverApi';
import { TunnelConnection, TunnelUnavailableError } from '../../tunnelConnection';

const TIMEOUT_MS = 30_000;
const PAYLOAD_SIZE = 1024 * 1024 + 17;

function echoThrough(socket: MessagePassing, payload: Uint8Array): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let received = 0;
		socket.onDidClose((err) => reject(new Error(`socket closed after ${received} bytes${err ? `: ${err.message}` : ''}`)));
		socket.onDidReceiveMessage((data) => {
			chunks.push(Buffer.from(data));
			received += data.length;
			if (received >= payload.length) {
				resolve(Buffer.concat(chunks));
			}
		});
		// Send in pieces, as VS Code does.
		for (let offset = 0; offset < payload.length; offset += 64 * 1024) {
			socket.send(payload.subarray(offset, offset + 64 * 1024));
		}
	});
}

async function main(): Promise<Record<string, unknown>> {
	const [serverUrl, tunnelId] = process.argv.slice(2);
	const token = process.env.E2E_USER_TOKEN;
	if (!serverUrl || !tunnelId || !token) {
		throw new Error('usage: E2E_USER_TOKEN=<token> node agentDriver.js <server-url> <tunnel-id>');
	}
	const api = new ServerApi(serverUrl, token);
	const listed = (await api.listTunnels()).find((tunnel) => tunnel.tunnelId === tunnelId);

	let missingRetryable: boolean | undefined;
	try {
		await TunnelConnection.connect(api, 'no-such-tunnel', () => {});
	} catch (err) {
		missingRetryable = err instanceof TunnelUnavailableError ? err.retryable : undefined;
	}

	const logs: string[] = [];
	const connection = await TunnelConnection.connect(api, tunnelId, (level, message) => {
		if (level !== 'debug') {
			logs.push(message);
		}
	});
	const build = {
		commit_id: '0123456789abcdef0123456789abcdef01234567',
		quality: 'stable',
		extensions: [],
		vst_version: '1.2.3',
		vst_release: '45',
		vst_server_app: 'antigravity-ide-server',
		vst_ide_version: '2.10.0',
	};
	const intact: boolean[] = [];
	for (let i = 0; i < 2; i++) {
		const socket = await connection.openServerSocket(build);
		const payload = randomBytes(PAYLOAD_SIZE + i);
		const echoed = await echoThrough(socket, payload);
		intact.push(echoed.equals(payload));
		socket.end();
	}
	await connection.dispose();
	return {
		ok: intact.every(Boolean) && listed?.online === true && missingRetryable === false,
		intact,
		listedOnline: listed?.online,
		missingRetryable,
		hostLogs: logs.filter((line) => line.startsWith('[host]')),
	};
}

const timer = setTimeout(() => {
	process.stdout.write(`${JSON.stringify({ ok: false, error: `timed out after ${TIMEOUT_MS}ms` })}\n`);
	process.exit(1);
}, TIMEOUT_MS);

main().then(
	(result) => {
		clearTimeout(timer);
		process.stdout.write(`${JSON.stringify(result)}\n`);
		process.exit(result.ok ? 0 : 1);
	},
	(err: unknown) => {
		clearTimeout(timer);
		const text = err instanceof Error && err.stack ? err.stack : String(err);
		process.stdout.write(`${JSON.stringify({ ok: false, error: text })}\n`);
		process.exit(1);
	},
);
