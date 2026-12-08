import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as net from 'node:net';
import { after, before, test } from 'node:test';
import { decodeMultiStream, encode } from '@msgpack/msgpack';
import { connectionTokenFor, ControlConnection, openServerSocket } from '../controlClient';

// A fake host: a TCP server whose connections are handed to the test, which plays the
// host side of the control protocol by hand.
let server: net.Server;
let port: number;
let onHostSocket: (socket: net.Socket) => void = () => {};
const hostSockets = new Set<net.Socket>();

before(async () => {
	server = net.createServer((socket) => {
		socket.on('error', () => {});
		hostSockets.add(socket);
		socket.on('close', () => hostSockets.delete(socket));
		onHostSocket(socket);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	port = (server.address() as net.AddressInfo).port;
});

after(async () => {
	// A failed test may leave a connection open, which would keep close() waiting.
	for (const socket of hostSockets) {
		socket.destroy();
	}
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

interface Message {
	id?: number | null;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: { code: number; message: string };
}

/** The host side of one connection: reads decoded messages, writes encoded ones. */
class FakeHost {
	private readonly queue: Message[] = [];
	private waiter: ((message: Message) => void) | undefined;
	readonly raw: Buffer[] = [];

	constructor(readonly socket: net.Socket) {
		socket.on('data', (chunk: Buffer) => this.raw.push(chunk));
		void (async () => {
			for await (const value of decodeMultiStream(socket)) {
				const message = value as Message;
				if (this.waiter) {
					const waiter = this.waiter;
					this.waiter = undefined;
					waiter(message);
				} else {
					this.queue.push(message);
				}
			}
		})().catch(() => {});
	}

	next(): Promise<Message> {
		const queued = this.queue.shift();
		if (queued) {
			return Promise.resolve(queued);
		}
		return new Promise((resolve) => {
			this.waiter = resolve;
		});
	}

	send(message: Message): void {
		this.socket.write(encode(message));
	}

	announce(): void {
		this.send({ id: null, method: 'version', params: { version: 'fake-host', protocol_version: 4 } });
	}
}

async function connectPair(): Promise<{ client: net.Socket; host: FakeHost }> {
	const accepted = new Promise<net.Socket>((resolve) => {
		onHostSocket = resolve;
	});
	const client = net.createConnection({ host: '127.0.0.1', port });
	await new Promise<void>((resolve) => client.once('connect', () => resolve()));
	return { client, host: new FakeHost(await accepted) };
}

const BUILD = { commit_id: '0123456789abcdef0123456789abcdef01234567', quality: 'stable', extensions: [] as string[] };

test('connectionTokenFor matches the CLI derivation', () => {
	// Same vector as the Go test, computed independently with openssl.
	assert.equal(connectionTokenFor('my-tunnel'), 'CNL-uNcA9RyFZWueZrU7PV8neJCUob8YrPeQ54wlP1I');
	for (let i = 0; i < 2000; i++) {
		const id = `tunnel-${i}`;
		const token = connectionTokenFor(id);
		assert.notEqual(token[0], '-');
		const plain = createHash('sha256').update(id).digest('base64url');
		assert.equal(token, plain.startsWith('-') ? `a${plain}` : plain);
	}
});

test('requests and notifications are encoded the way the CLI expects', async () => {
	const { client, host } = await connectPair();
	const control = new ControlConnection(client);
	host.announce();
	assert.deepEqual(await control.waitForVersion(), { version: 'fake-host', protocol_version: 4 });

	const served = control.serve({ ...BUILD, socket_id: 300, vst_version: '1.2.3' });
	const request = await host.next();
	assert.equal(request.method, 'serve');
	assert.equal(typeof request.id, 'number');
	// Fields left undefined are omitted, not sent as nil.
	assert.deepEqual(request.params, { ...BUILD, socket_id: 300, vst_version: '1.2.3' });
	host.send({ id: request.id, result: {} });
	await served;

	control.sendServerData(300, new Uint8Array([1, 2, 255]));
	const data = await host.next();
	// A notification carries an explicit nil id, and the body travels as binary.
	assert.equal(data.id, null);
	assert.equal(data.method, 'servermsg');
	assert.equal(data.params?.i, 300);
	assert.deepEqual(Buffer.from(data.params?.body as Uint8Array), Buffer.from([1, 2, 255]));
	const wire = Buffer.concat(host.raw);
	assert.ok(wire.includes(Buffer.from([0xa2, 0x69, 0x64, 0xc0])), 'the id key with a nil value must be on the wire');
	assert.ok(wire.includes(Buffer.from([0xc4, 0x03, 0x01, 0x02, 0xff])), 'the body must be encoded as bin');
	control.close();
});

test('a failed request rejects with the host message, and unknown host requests are refused', async () => {
	const { client, host } = await connectPair();
	const control = new ControlConnection(client);
	host.announce();
	await control.waitForVersion();

	const served = control.serve({ ...BUILD, socket_id: 1 });
	const request = await host.next();
	host.send({ id: request.id, error: { code: -1, message: 'compressed server messages are not supported' } });
	await assert.rejects(served, /not supported/);

	host.send({ id: 41, method: 'makehttpreq', params: { url: 'http://x', method: 'GET', req_id: 1 } });
	const refusal = await host.next();
	assert.deepEqual(refusal, { id: 41, error: { code: -1, message: 'Method not found: makehttpreq' } });
	control.close();
});

test('closing the stream rejects pending requests', async () => {
	const { client, host } = await connectPair();
	const control = new ControlConnection(client);
	host.announce();
	await control.waitForVersion();
	const served = control.serve({ ...BUILD, socket_id: 1 });
	await host.next();
	host.socket.destroy();
	await assert.rejects(served);
	await assert.rejects(control.serve({ ...BUILD, socket_id: 2 }));
});

test('openServerSocket presents the attached socket as a managed connection', async () => {
	const { client, host } = await connectPair();
	host.announce();
	const opening = openServerSocket(client, BUILD);
	const request = await host.next();
	assert.equal(request.method, 'serve');
	assert.equal(request.params?.socket_id, 1);
	host.send({ id: null, method: 'serverlog', params: { line: 'starting', level: 2 } });
	// Server data that arrives before VS Code subscribes is kept for it.
	host.send({ id: request.id, result: {} });
	const socket = await opening;
	host.send({ id: null, method: 'servermsg', params: { i: 1, body: new Uint8Array([7, 8]) } });
	host.send({ id: null, method: 'servermsg', params: { i: 2, body: new Uint8Array([99]) } });
	await new Promise((resolve) => setTimeout(resolve, 50));

	const received: number[] = [];
	socket.onDidReceiveMessage((data) => received.push(...data));
	host.send({ id: null, method: 'servermsg', params: { i: 1, body: new Uint8Array([9]) } });
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.deepEqual(received, [7, 8, 9], 'only socket 1 data, early data first');

	socket.send(new Uint8Array([5]));
	const sent = await host.next();
	assert.equal(sent.method, 'servermsg');
	assert.equal(sent.params?.i, 1);

	const ended = new Promise<void>((resolve) => socket.onDidEnd(() => resolve()));
	const closed = new Promise<Error | undefined>((resolve) => socket.onDidClose(resolve));
	host.send({ id: null, method: 'serverclose', params: { i: 1 } });
	await ended;
	assert.equal(await closed, undefined);
});

test('ending the managed connection closes the control connection', async () => {
	const { client, host } = await connectPair();
	host.announce();
	const opening = openServerSocket(client, BUILD);
	const request = await host.next();
	host.send({ id: request.id, result: {} });
	const socket = await opening;
	const hostSawClose = new Promise<void>((resolve) => host.socket.once('close', () => resolve()));
	socket.end();
	await hostSawClose;
});

test('a request stays alive while the host keeps reporting progress', async () => {
	const { client, host } = await connectPair();
	const control = new ControlConnection(client, 150);
	host.announce();
	await control.waitForVersion();
	const served = control.serve({ ...BUILD, socket_id: 1 });
	const request = await host.next();
	// Far longer than the idle timeout in total, but never silent for that long.
	for (let i = 0; i < 6; i++) {
		await new Promise((resolve) => setTimeout(resolve, 80));
		host.send({ id: null, method: 'serverlog', params: { line: `Downloaded ${i} MB`, level: 2 } });
	}
	host.send({ id: request.id, result: {} });
	await served;

	// A host that goes silent fails the request.
	const silent = control.serve({ ...BUILD, socket_id: 2 });
	await host.next();
	await assert.rejects(silent, /stopped responding/);
	control.close();
});

test('an end and close before VS Code subscribes are replayed', async () => {
	const { client, host } = await connectPair();
	host.announce();
	const opening = openServerSocket(client, BUILD);
	const request = await host.next();
	host.send({ id: request.id, result: {} });
	const socket = await opening;
	host.send({ id: null, method: 'serverclose', params: { i: 1 } });
	await new Promise((resolve) => setTimeout(resolve, 100));

	let ended = false;
	let closed = false;
	socket.onDidEnd(() => {
		ended = true;
	});
	socket.onDidClose(() => {
		closed = true;
	});
	assert.equal(ended, true, 'onDidEnd must be replayed');
	assert.equal(closed, true, 'onDidClose must be replayed');
});

test('server data is copied out of the decoder buffers', async () => {
	const { client, host } = await connectPair();
	const control = new ControlConnection(client);
	host.announce();
	await control.waitForVersion();
	const bodies: Uint8Array[] = [];
	control.onDidReceiveServerData(({ body }) => bodies.push(body));
	host.send({ id: null, method: 'servermsg', params: { i: 1, body: new Uint8Array([1, 2, 3]) } });
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(bodies.length, 1);
	assert.equal(bodies[0].byteOffset, 0);
	assert.equal(bodies[0].buffer.byteLength, 3, 'the body must own its buffer');
	control.close();
});

test('openServerSocket fails when the host refuses to serve', async () => {
	const { client, host } = await connectPair();
	host.announce();
	const opening = openServerSocket(client, BUILD);
	const request = await host.next();
	host.send({ id: request.id, error: { code: -1, message: 'download failed: status 404' } });
	await assert.rejects(opening, /download failed/);
});
