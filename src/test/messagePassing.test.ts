import * as assert from 'node:assert/strict';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { connectEndpoint, type MessagePassing } from '../messagePassing';

let server: net.Server;
let port: number;
const serverSockets = new Set<net.Socket>();
/** Called for every new connection; tests use it to obtain the server-side socket. */
let onServerSocket: (socket: net.Socket) => void = () => {};

before(async () => {
	server = net.createServer((socket) => {
		serverSockets.add(socket);
		socket.on('close', () => serverSockets.delete(socket));
		socket.on('error', () => {});
		onServerSocket(socket);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	port = (server.address() as net.AddressInfo).port;
});

after(async () => {
	for (const socket of serverSockets) {
		socket.destroy();
	}
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

function nextServerSocket(): Promise<net.Socket> {
	return new Promise((resolve) => {
		onServerSocket = resolve;
	});
}

function collect(connection: MessagePassing): { chunks: Buffer[]; text(): string } {
	const chunks: Buffer[] = [];
	connection.onDidReceiveMessage((data) => chunks.push(Buffer.from(data)));
	return { chunks, text: () => Buffer.concat(chunks).toString() };
}

function once<T>(subscribe: (listener: (value: T) => void) => unknown): Promise<T> {
	return new Promise((resolve) => subscribe(resolve));
}

test('both directions: sent bytes reach the peer unchanged and peer bytes fire onDidReceiveMessage', async () => {
	const accepted = nextServerSocket();
	const connection = await connectEndpoint({ kind: 'tcp', host: '127.0.0.1', port }, 2000);
	const remote = await accepted;

	const received = once<Buffer>((listener) => remote.once('data', listener));
	connection.send(new TextEncoder().encode('GET / HTTP/1.1\r\n\r\n'));
	assert.equal((await received).toString(), 'GET / HTTP/1.1\r\n\r\n');

	const incoming = collect(connection);
	remote.write('HTTP/1.1 101\r\n\r\n');
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(incoming.text(), 'HTTP/1.1 101\r\n\r\n');

	const closed = once<Error | undefined>((listener) => connection.onDidClose(listener));
	connection.end();
	remote.end();
	assert.equal(await closed, undefined);
});

test('data arriving before the first subscription is not lost', async () => {
	const accepted = nextServerSocket();
	const connection = await connectEndpoint({ kind: 'tcp', host: '127.0.0.1', port }, 2000);
	const remote = await accepted;

	remote.write('early');
	await new Promise((resolve) => setTimeout(resolve, 100));
	const incoming = collect(connection);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(incoming.text(), 'early');

	remote.destroy();
	await once<Error | undefined>((listener) => connection.onDidClose(listener));
});

test('a half-close from the peer fires onDidEnd, the following close fires onDidClose', async () => {
	const accepted = nextServerSocket();
	const connection = await connectEndpoint({ kind: 'tcp', host: '127.0.0.1', port }, 2000);
	const remote = await accepted;
	collect(connection);

	const ended = once<void>((listener) => connection.onDidEnd(listener));
	const closed = once<Error | undefined>((listener) => connection.onDidClose(listener));
	remote.end();
	await ended;
	connection.end();
	assert.equal(await closed, undefined);
});

test('onDidClose carries the error when the peer resets the connection', async () => {
	const accepted = nextServerSocket();
	const connection = await connectEndpoint({ kind: 'tcp', host: '127.0.0.1', port }, 2000);
	const remote = await accepted;
	collect(connection);

	const closed = once<Error | undefined>((listener) => connection.onDidClose(listener));
	remote.resetAndDestroy();
	const err = await closed;
	assert.ok(err instanceof Error);
	assert.equal((err as NodeJS.ErrnoException).code, 'ECONNRESET');
	// send after close must not throw
	connection.send(new Uint8Array([1]));
	await connection.drain();
});

test('large payload: drain resolves once the write buffer is flushed and the data is intact', async () => {
	const accepted = nextServerSocket();
	const connection = await connectEndpoint({ kind: 'tcp', host: '127.0.0.1', port }, 2000);
	const remote = await accepted;

	let total = 0;
	remote.on('data', (chunk: Buffer) => {
		total += chunk.length;
	});
	const payload = new Uint8Array(8 * 1024 * 1024).fill(7);
	connection.send(payload);
	await connection.drain();
	connection.end();
	await once<void>((listener) => remote.once('end', listener));
	assert.equal(total, payload.length);
	remote.end();
});

test('no events after a subscription is disposed', async () => {
	const accepted = nextServerSocket();
	const connection = await connectEndpoint({ kind: 'tcp', host: '127.0.0.1', port }, 2000);
	const remote = await accepted;

	let count = 0;
	const subscription = connection.onDidReceiveMessage(() => count++);
	const other = collect(connection);
	remote.write('a');
	await new Promise((resolve) => setTimeout(resolve, 50));
	subscription.dispose();
	remote.write('b');
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(count, 1);
	assert.equal(other.text(), 'ab');
	remote.destroy();
});

test('rejects when the connection is refused', async () => {
	const closedServer = net.createServer();
	await new Promise<void>((resolve) => closedServer.listen(0, '127.0.0.1', resolve));
	const closedPort = (closedServer.address() as net.AddressInfo).port;
	await new Promise<void>((resolve) => closedServer.close(() => resolve()));

	await assert.rejects(
		connectEndpoint({ kind: 'tcp', host: '127.0.0.1', port: closedPort }, 2000),
		(err: NodeJS.ErrnoException) => err.code === 'ECONNREFUSED',
	);
});

test('unix socket endpoints work', async () => {
	const socketPath = path.join(os.tmpdir(), `vstunnel-test-${process.pid}.sock`);
	const unixServer = net.createServer((socket) => socket.end('hi'));
	await new Promise<void>((resolve) => unixServer.listen(socketPath, resolve));
	try {
		const connection = await connectEndpoint({ kind: 'unix', socketPath }, 2000);
		const incoming = collect(connection);
		await once<void>((listener) => connection.onDidEnd(listener));
		assert.equal(incoming.text(), 'hi');
		connection.end();
	} finally {
		await new Promise<void>((resolve) => unixServer.close(() => resolve()));
	}
});
