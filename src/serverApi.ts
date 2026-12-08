// A small client for the tunnel server's management API. It deliberately does not use
// the Dev Tunnels SDK's management client: that client rewrites the service host name
// with the tunnel's cluster id, which does not fit a self-hosted server.
//
// No runtime dependency on the `vscode` module, so it can be tested with node --test.

import type { TunnelRelayTunnelClient } from '@microsoft/dev-tunnels-connections';

/** The tunnel object as the SDK's relay client takes it. */
export type Tunnel = Parameters<TunnelRelayTunnelClient['connect']>[0];

const API_VERSION = '2023-09-27-preview';
const REQUEST_TIMEOUT_MS = 20_000;

export class ServerApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = 'ServerApiError';
	}
}

export interface TunnelSummary {
	readonly tunnelId: string;
	readonly name?: string;
	readonly online: boolean;
}

export class ServerApi {
	private readonly baseUrl: string;

	constructor(
		baseUrl: string,
		private readonly userToken: string,
	) {
		let parsed: URL;
		try {
			parsed = new URL(baseUrl);
		} catch {
			throw new Error(`invalid server URL: ${baseUrl}`);
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			throw new Error(`the server URL must use http or https: ${baseUrl}`);
		}
		this.baseUrl = baseUrl.replace(/\/+$/, '');
	}

	/** Returns the tunnel with its ports, endpoints and a connect token. */
	async getTunnelForConnect(tunnelId: string): Promise<Tunnel> {
		const query = new URLSearchParams({ includePorts: 'true', tokenScopes: 'connect' });
		return (await this.request(`/tunnels/${encodeURIComponent(tunnelId)}`, query)) as Tunnel;
	}

	/** Lists the user's tunnels. A tunnel is online when a host has registered an endpoint. */
	async listTunnels(): Promise<TunnelSummary[]> {
		const body = (await this.request('/tunnels', new URLSearchParams({ global: 'true' }))) as {
			value?: { value?: Tunnel[] }[];
		};
		const tunnels = (body.value ?? []).flatMap((region) => region.value ?? []);
		return tunnels.map((tunnel) => ({
			tunnelId: tunnel.tunnelId ?? '',
			name: tunnel.name,
			online: (tunnel.endpoints ?? []).length > 0,
		}));
	}

	private async request(path: string, query: URLSearchParams): Promise<unknown> {
		query.set('api-version', API_VERSION);
		const url = `${this.baseUrl}${path}?${query.toString()}`;
		let response: Response;
		try {
			response = await fetch(url, {
				headers: { Authorization: `Bearer ${this.userToken}` },
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (err) {
			throw new ServerApiError(`cannot reach the tunnel server: ${errorMessage(err)}`, 0);
		}
		const text = await response.text();
		if (!response.ok) {
			let detail = '';
			try {
				const problem = JSON.parse(text) as { title?: string; detail?: string };
				detail = [problem.title, problem.detail].filter(Boolean).join(' ');
			} catch {
				// A proxy in front of the server may answer with something other than JSON.
			}
			throw new ServerApiError(
				`the tunnel server returned ${response.status}${detail ? `: ${detail}` : ''}`,
				response.status,
			);
		}
		try {
			return JSON.parse(text);
		} catch {
			throw new ServerApiError('the tunnel server returned an invalid response', response.status);
		}
	}
}

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
