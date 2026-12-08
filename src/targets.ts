import { isValidName } from './authority';

/** The address of an already running VS Code Server. */
export type Endpoint =
	| { readonly kind: 'tcp'; readonly host: string; readonly port: number }
	| { readonly kind: 'unix'; readonly socketPath: string };

export interface Target {
	readonly endpoint: Endpoint;
	readonly connectionToken?: string;
	readonly connectionTokenFile?: string;
}

export interface ParsedTargets {
	readonly targets: Map<string, Target>;
	/** Skipped entries with their reasons, for the caller to log. */
	readonly problems: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseTarget(raw: unknown): Target | string {
	if (!isRecord(raw)) {
		return 'not an object';
	}
	const socketPath = optionalString(raw.socketPath);
	const hasPort = raw.port !== undefined;
	if (socketPath !== undefined && hasPort) {
		return 'port and socketPath are mutually exclusive';
	}

	let endpoint: Endpoint;
	if (socketPath !== undefined) {
		endpoint = { kind: 'unix', socketPath };
	} else {
		const port = raw.port;
		if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
			return 'port must be an integer between 1 and 65535';
		}
		endpoint = { kind: 'tcp', host: optionalString(raw.host) ?? '127.0.0.1', port };
	}

	const connectionToken = optionalString(raw.connectionToken);
	const connectionTokenFile = optionalString(raw.connectionTokenFile);
	if (connectionToken !== undefined && connectionTokenFile !== undefined) {
		return 'connectionToken and connectionTokenFile are mutually exclusive';
	}
	return { endpoint, connectionToken, connectionTokenFile };
}

/** Validates the raw `vstunnel.dev.targets` value; invalid entries are skipped and reported. */
export function parseTargets(raw: unknown): ParsedTargets {
	const targets = new Map<string, Target>();
	const problems: string[] = [];
	if (raw === undefined || raw === null) {
		return { targets, problems };
	}
	if (!isRecord(raw)) {
		problems.push('vstunnel.dev.targets must be an object');
		return { targets, problems };
	}
	for (const [name, value] of Object.entries(raw)) {
		if (!isValidName(name)) {
			problems.push(`${JSON.stringify(name)}: names may only contain lowercase letters, digits and hyphens`);
			continue;
		}
		const parsed = parseTarget(value);
		if (typeof parsed === 'string') {
			problems.push(`${name}: ${parsed}`);
			continue;
		}
		targets.set(name, parsed);
	}
	return { targets, problems };
}

export function describeEndpoint(endpoint: Endpoint): string {
	return endpoint.kind === 'tcp' ? `${endpoint.host}:${endpoint.port}` : endpoint.socketPath;
}
