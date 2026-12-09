// Client side of the VS Code CLI control protocol: the msgpack RPC a tunnel client
// speaks to the host on the tunnel's control port to have a VS Code Server started and
// to exchange that server's traffic. It mirrors cli/src/tunnels/protocol.rs in
// microsoft/vscode and is compatible with both the `code tunnel` CLI and our agent.
//
// No runtime dependency on the `vscode` module, so it can be tested with node --test.

import { createHash } from 'crypto';
import type { Duplex } from 'stream';
import { decodeMultiStream, encode } from '@msgpack/msgpack';
import { Emitter, type MessagePassing } from './messagePassing';

/** The tunnel port on which hosts serve the control protocol. */
export const CONTROL_PORT = 31545;

// A request fails when the host goes this long without sending anything. Installing a
// server can take many minutes on a slow link, but the host reports progress meanwhile.
const REQUEST_IDLE_TIMEOUT_MS = 120_000;
const VERSION_TIMEOUT_MS = 15_000;

export interface VersionInfo {
	readonly version: string;
	readonly protocol_version: number;
}

export interface ServeParams {
	readonly socket_id: number;
	readonly commit_id: string;
	readonly quality: string;
	readonly extensions: readonly string[];
	readonly connection_token?: string;
	/** Extensions of this project, ignored by the CLI. See controlproto.ServeParams. */
	readonly vst_version?: string;
	readonly vst_release?: string;
	/** The editor's serverApplicationName (code-server, codium-server, cursor-server...). */
	readonly vst_server_app?: string;
	/** Antigravity IDE's own version (ideVersion), which keys its server downloads. */
	readonly vst_ide_version?: string;
}

interface Message {
	id?: number | null;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code: number; message: string };
}

interface Pending {
	resolve(result: unknown): void;
	reject(err: Error): void;
	/** Restarts the idle timer; called whenever the host sends something. */
	touch(): void;
}

/**
 * The connection token a host gives its VS Code Server when the client does not ask for
 * one: the unpadded URL-safe base64 of the SHA-256 of the tunnel id (protocol version 3).
 */
export function connectionTokenFor(tunnelId: string): string {
	const token = createHash('sha256').update(tunnelId).digest('base64url');
	return token.startsWith('-') ? `a${token}` : token;
}

/** One control connection. Use one per server socket; closing it releases the socket. */
export class ControlConnection {
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	private readonly socketData = new Emitter<{ socketId: number; body: Uint8Array }>();
	private readonly socketClosed = new Emitter<number>();
	private readonly closed = new Emitter<Error | undefined>();
	private closeReason: Error | undefined;
	private isClosed = false;
	private readonly version: Promise<VersionInfo>;
	/** Called with installation and startup output of the server. */
	onLog: (line: string) => void = () => {};

	constructor(
		private readonly stream: Duplex,
		private readonly idleTimeoutMs = REQUEST_IDLE_TIMEOUT_MS,
	) {
		let announce!: (info: VersionInfo) => void;
		let fail!: (err: Error) => void;
		this.version = new Promise<VersionInfo>((resolve, reject) => {
			announce = resolve;
			fail = reject;
		});
		// Avoid an unhandled rejection when nobody waits for the version.
		this.version.catch(() => {});
		const timer = setTimeout(() => fail(new Error('the host did not announce its version')), VERSION_TIMEOUT_MS);

		stream.on('error', (err: Error) => this.close(err));
		stream.on('close', () => this.close(undefined));
		void this.readLoop(announce).catch((err: unknown) => this.close(err instanceof Error ? err : new Error(String(err))));
		this.closed.event(() => {
			clearTimeout(timer);
			fail(this.closeReason ?? new Error('the control connection closed'));
		});
		void this.version.then(() => clearTimeout(timer), () => {});
	}

	/** Resolves with what the host announced when the connection opened. */
	waitForVersion(): Promise<VersionInfo> {
		return this.version;
	}

	readonly onDidReceiveServerData = this.socketData.event;
	readonly onDidCloseServerSocket = this.socketClosed.event;
	readonly onDidClose = this.closed.event;

	/** Asks the host to start the server and attach it to params.socket_id. */
	async serve(params: ServeParams): Promise<void> {
		await this.request('serve', params);
	}

	/** Sends bytes to the server attached to a socket id. */
	sendServerData(socketId: number, body: Uint8Array): void {
		this.write({ id: null, method: 'servermsg', params: { i: socketId, body } });
	}

	/** Waits until everything written so far has been handed to the stream. */
	drain(): Promise<void> {
		if (this.isClosed || !this.stream.writableNeedDrain) {
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => {
			const done = () => {
				this.stream.off('drain', done);
				this.stream.off('close', done);
				resolve();
			};
			this.stream.once('drain', done);
			this.stream.once('close', done);
		});
	}

	request(method: string, params: unknown): Promise<unknown> {
		if (this.isClosed) {
			return Promise.reject(this.closeReason ?? new Error('the control connection is closed'));
		}
		const id = this.nextId++;
		return new Promise<unknown>((resolve, reject) => {
			const expire = () => {
				this.pending.delete(id);
				reject(new Error(`the host stopped responding to ${method}`));
			};
			let timer = setTimeout(expire, this.idleTimeoutMs);
			this.pending.set(id, {
				resolve: (result) => {
					clearTimeout(timer);
					resolve(result);
				},
				reject: (err) => {
					clearTimeout(timer);
					reject(err);
				},
				touch: () => {
					clearTimeout(timer);
					timer = setTimeout(expire, this.idleTimeoutMs);
				},
			});
			this.write({ id, method, params });
		});
	}

	close(err?: Error): void {
		if (this.isClosed) {
			return;
		}
		this.isClosed = true;
		this.closeReason = err;
		const reason = err ?? new Error('the control connection closed');
		for (const pending of this.pending.values()) {
			pending.reject(reason);
		}
		this.pending.clear();
		this.stream.destroy();
		this.closed.fire(err);
	}

	private write(message: Message): void {
		if (this.isClosed) {
			return;
		}
		// Undefined fields are left out entirely, as the CLI's serializer does with options.
		this.stream.write(encode(message, { ignoreUndefined: true }));
	}

	private async readLoop(announce: (info: VersionInfo) => void): Promise<void> {
		for await (const value of decodeMultiStream(this.stream)) {
			const message = value as Message;
			// Any traffic shows the host is alive and working on what was asked.
			for (const pending of this.pending.values()) {
				pending.touch();
			}
			if (typeof message.method === 'string') {
				this.handleNotificationOrRequest(message, announce);
				continue;
			}
			if (typeof message.id !== 'number') {
				continue;
			}
			const pending = this.pending.get(message.id);
			if (!pending) {
				continue;
			}
			this.pending.delete(message.id);
			if (message.error) {
				pending.reject(new Error(message.error.message));
			} else {
				pending.resolve(message.result);
			}
		}
		this.close(undefined);
	}

	private handleNotificationOrRequest(message: Message, announce: (info: VersionInfo) => void): void {
		switch (message.method) {
			case 'version':
				announce(message.params as VersionInfo);
				return;
			case 'servermsg': {
				const params = message.params as { i: number; body: Uint8Array };
				// The decoder hands out views into its input buffers; copy so that what VS
				// Code keeps neither pins those buffers nor changes if they are reused.
				// Not .slice(): on a Node Buffer that returns another view.
				this.socketData.fire({ socketId: params.i, body: new Uint8Array(params.body) });
				return;
			}
			case 'serverclose':
				this.socketClosed.fire((message.params as { i: number }).i);
				return;
			case 'serverlog':
				this.onLog(String((message.params as { line?: unknown }).line ?? ''));
				return;
			default:
				// Hosts may make requests the client does not implement, such as delegated
				// HTTP requests. Refuse them so the host does not wait forever.
				if (typeof message.id === 'number') {
					this.write({ id: message.id, error: { code: -1, message: `Method not found: ${message.method}` } });
				}
		}
	}
}

/** The socket id used on a control connection that carries a single server socket. */
const SOCKET_ID = 1;

/**
 * Starts a server through a fresh control connection and presents the attached socket as
 * a managed connection for VS Code. Ending it closes the control connection, which makes
 * the host release the server socket.
 */
export async function openServerSocket(stream: Duplex, params: Omit<ServeParams, 'socket_id'>, onLog?: (line: string) => void): Promise<MessagePassing> {
	const control = new ControlConnection(stream);
	if (onLog) {
		control.onLog = onLog;
	}
	try {
		await control.waitForVersion();
		await control.serve({ ...params, socket_id: SOCKET_ID });
	} catch (err) {
		control.close();
		throw err;
	}

	const data = new Emitter<Uint8Array>();
	const ended = new Emitter<void>();
	const closed = new Emitter<Error | undefined>();
	// End and close can also happen before VS Code subscribes; replay them when it does.
	let endedEarly = false;
	let closedEarly: { error: Error | undefined } | undefined;
	ended.onFirstListener = () => {
		if (endedEarly) {
			ended.fire();
		}
	};
	closed.onFirstListener = () => {
		if (closedEarly) {
			closed.fire(closedEarly.error);
		}
	};
	// Data can arrive before VS Code subscribes; keep it until then.
	let buffered: Uint8Array[] | undefined = [];
	data.onFirstListener = () => {
		const early = buffered ?? [];
		buffered = undefined;
		for (const chunk of early) {
			data.fire(chunk);
		}
	};
	control.onDidReceiveServerData(({ socketId, body }) => {
		if (socketId !== SOCKET_ID) {
			return;
		}
		if (buffered) {
			buffered.push(body);
		} else {
			data.fire(body);
		}
	});
	control.onDidCloseServerSocket((socketId) => {
		if (socketId === SOCKET_ID) {
			endedEarly = true;
			ended.fire();
			control.close();
		}
	});
	control.onDidClose((err) => {
		closedEarly = { error: err };
		closed.fire(err);
	});

	return {
		onDidReceiveMessage: data.event,
		onDidEnd: ended.event,
		onDidClose: closed.event,
		send: (body) => control.sendServerData(SOCKET_ID, body),
		end: () => control.close(),
		drain: () => control.drain(),
	};
}
