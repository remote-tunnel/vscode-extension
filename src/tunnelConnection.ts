// Connects to a tunnel's host through the relay with the Dev Tunnels SDK client and opens
// VS Code Server sockets on it through the control protocol.
//
// No runtime dependency on the `vscode` module, so it can be tested with node --test.

import { TunnelRelayTunnelClient } from '@microsoft/dev-tunnels-connections';
import { CONTROL_PORT, ControlConnection, openServerSocket, type ServeParams } from './controlClient';
import type { MessagePassing } from './messagePassing';
import { errorMessage, type ServerApi, type Tunnel } from './serverApi';

const PORT_WAIT_MS = 15_000;

/** Why connecting failed, so the caller can tell retryable failures from final ones. */
export class TunnelUnavailableError extends Error {
	constructor(
		message: string,
		readonly retryable: boolean,
	) {
		super(message);
		this.name = 'TunnelUnavailableError';
	}
}

export type Log = (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;

/** What the host must start: the server build that matches the editor. */
export type ServerBuild = Omit<ServeParams, 'socket_id'>;

export class TunnelConnection {
	private constructor(
		private readonly client: TunnelRelayTunnelClient,
		readonly tunnel: Tunnel,
		private readonly log: Log,
	) {}

	/**
	 * Looks the tunnel up, connects to its host through the relay and waits until the host
	 * offers the control port.
	 */
	static async connect(api: ServerApi, tunnelId: string, log: Log): Promise<TunnelConnection> {
		let tunnel: Tunnel;
		try {
			tunnel = await api.getTunnelForConnect(tunnelId);
		} catch (err) {
			const status = (err as { status?: number }).status;
			if (status === 404) {
				throw new TunnelUnavailableError(`tunnel "${tunnelId}" does not exist`, false);
			}
			if (status === 401 || status === 403) {
				throw new TunnelUnavailableError(`the tunnel server rejected the credentials: ${errorMessage(err)}`, false);
			}
			throw new TunnelUnavailableError(errorMessage(err), true);
		}
		if ((tunnel.endpoints ?? []).length === 0) {
			throw new TunnelUnavailableError(`the host of tunnel "${tunnelId}" is offline`, true);
		}

		// No management client: the SDK then uses the endpoint and connect token already in
		// the tunnel object instead of asking the service for them.
		const client = new TunnelRelayTunnelClient(undefined, (level, _eventId, message, err) => {
			const text = err ? `${message} ${errorMessage(err)}` : message;
			// TraceLevel is a string enum: error, warning, info, verbose.
			const mapped = String(level) === 'error' ? 'error' : String(level) === 'warning' ? 'warn' : 'debug';
			log(mapped, `[sdk] ${text}`);
		});
		// Forwarded ports are handed out as streams instead of local listeners.
		client.acceptLocalConnectionsForForwardedPorts = false;
		try {
			await client.connect(tunnel);
			await withTimeout(client.waitForForwardedPort(CONTROL_PORT), PORT_WAIT_MS, 'the host does not offer the VS Code control port; start the agent with -vscode');
		} catch (err) {
			await client.dispose().catch(() => {});
			if (err instanceof TunnelUnavailableError) {
				throw err;
			}
			throw new TunnelUnavailableError(`connecting to the host failed: ${errorMessage(err)}`, true);
		}
		log('info', `connected to the host of tunnel "${tunnelId}"`);
		return new TunnelConnection(client, tunnel, log);
	}

	/**
	 * Opens a new VS Code Server socket on the host, starting the server if needed.
	 * onHostLine also receives what the host reports meanwhile, such as download progress.
	 */
	async openServerSocket(build: ServerBuild, onHostLine?: (line: string) => void): Promise<MessagePassing> {
		const stream = await this.client.connectToForwardedPort(CONTROL_PORT);
		return openServerSocket(stream, build, (line) => {
			this.log('info', `[host] ${line}`);
			onHostLine?.(line);
		});
	}

	/** Opens a bare control connection, for diagnostics. */
	async openControlConnection(): Promise<ControlConnection> {
		return new ControlConnection(await this.client.connectToForwardedPort(CONTROL_PORT));
	}

	dispose(): Promise<void> {
		return this.client.dispose();
	}
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new TunnelUnavailableError(message, true)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
