import * as net from 'net';
import type { Endpoint } from './targets';

// This file deliberately has no runtime dependency on the `vscode` module so it can
// be tested directly with node --test.
// The types below are structurally compatible with vscode.Event and
// vscode.ManagedMessagePassing.

export interface Disposable {
	dispose(): void;
}

export type Event<T> = (
	listener: (e: T) => unknown,
	thisArgs?: unknown,
	disposables?: Disposable[],
) => Disposable;

export interface MessagePassing {
	readonly onDidReceiveMessage: Event<Uint8Array>;
	readonly onDidClose: Event<Error | undefined>;
	readonly onDidEnd: Event<void>;
	send(data: Uint8Array): void;
	end(): void;
	drain(): Promise<void>;
}

export class Emitter<T> {
	private readonly listeners = new Set<(e: T) => unknown>();

	/** Called when the first listener subscribes. */
	onFirstListener?: () => void;

	constructor(onFirstListener?: () => void) {
		this.onFirstListener = onFirstListener;
	}

	readonly event: Event<T> = (listener, thisArgs, disposables) => {
		const bound = thisArgs === undefined ? listener : listener.bind(thisArgs);
		const wasEmpty = this.listeners.size === 0;
		this.listeners.add(bound);
		if (wasEmpty) {
			this.onFirstListener?.();
		}
		const disposable: Disposable = { dispose: () => this.listeners.delete(bound) };
		disposables?.push(disposable);
		return disposable;
	};

	fire(value: T): void {
		for (const listener of [...this.listeners]) {
			listener(value);
		}
	}

	clear(): void {
		this.listeners.clear();
	}
}

/**
 * Wraps a connected socket into the shape VS Code expects for a managed connection.
 * VS Code performs its own HTTP Upgrade handshake on the stream; this only moves
 * bytes through unchanged.
 */
export function wrapSocket(socket: net.Socket): MessagePassing {
	let failure: Error | undefined;
	// Stay paused until VS Code subscribes to data so early bytes are not lost.
	socket.pause();
	const onData = new Emitter<Uint8Array>(() => socket.resume());
	const onClose = new Emitter<Error | undefined>();
	const onEnd = new Emitter<void>();

	socket.on('data', (chunk: Buffer) => onData.fire(chunk));
	socket.on('end', () => onEnd.fire());
	socket.on('error', (err) => {
		failure = err;
	});
	socket.on('close', () => {
		onClose.fire(failure);
		onData.clear();
		onEnd.clear();
		onClose.clear();
	});

	return {
		onDidReceiveMessage: onData.event,
		onDidClose: onClose.event,
		onDidEnd: onEnd.event,
		send: (data) => {
			if (!socket.destroyed) {
				socket.write(data);
			}
		},
		end: () => {
			socket.end();
		},
		drain: () => {
			if (socket.destroyed || !socket.writableNeedDrain) {
				return Promise.resolve();
			}
			return new Promise<void>((resolve) => {
				const done = () => {
					socket.off('drain', done);
					socket.off('close', done);
					resolve();
				};
				socket.once('drain', done);
				socket.once('close', done);
			});
		},
	};
}

/** Connects to a VS Code Server endpoint and resolves with the managed connection; rejects on timeout or failure. */
export function connectEndpoint(endpoint: Endpoint, timeoutMs: number): Promise<MessagePassing> {
	return new Promise<MessagePassing>((resolve, reject) => {
		const socket =
			endpoint.kind === 'tcp'
				? net.createConnection({ host: endpoint.host, port: endpoint.port })
				: net.createConnection({ path: endpoint.socketPath });

		const timer = setTimeout(() => {
			socket.destroy(new Error(`connection timed out after ${timeoutMs}ms`));
		}, timeoutMs);

		const onError = (err: Error) => {
			clearTimeout(timer);
			reject(err);
		};
		socket.once('error', onError);
		socket.once('connect', () => {
			clearTimeout(timer);
			socket.off('error', onError);
			socket.setNoDelay(true);
			resolve(wrapSocket(socket));
		});
	});
}
