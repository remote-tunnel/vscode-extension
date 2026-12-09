/** The part before `+` in `vscode-remote://vstunnel+<name>/...`. */
export const AUTHORITY_PREFIX = 'vstunnel';

// VS Code uses the authority as a case-insensitive key internally, so names are
// restricted to lowercase.
const NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

// The connection details after the name: lowercase hex of a JSON object, which keeps
// mixed-case URLs and tokens intact in a case-insensitive authority.
const DETAILS_PATTERN = /^(?:[0-9a-f]{2})+$/;

/**
 * What an authority names: a tunnel or development target, and optionally the server
 * that holds the tunnel and the access token to present to it.
 *
 * - `vstunnel+<name>`: the server and token from the editor's settings (Sign In).
 * - `vstunnel+<name>.<hex>`: `<hex>` encodes `{"server": "<url>", "token": "<token>"}`;
 *   the token is optional.
 */
export interface Authority {
	readonly name: string;
	readonly server?: string;
	readonly token?: string;
}

export function isValidName(name: string): boolean {
	return NAME_PATTERN.test(name);
}

/** Checks a server URL as an authority may carry it and returns it without trailing slashes. */
export function normalizeServerUrl(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error('the server URL is not a valid URL');
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error('the server URL must use http or https');
	}
	if (parsed.username || parsed.password || parsed.search || parsed.hash) {
		throw new Error('the server URL may not contain credentials, a query or a fragment');
	}
	return url.trim().replace(/\/+$/, '');
}

export function buildAuthority(name: string, server?: string, token?: string): string {
	if (!isValidName(name)) {
		throw new Error(`invalid target name ${JSON.stringify(name)}: only lowercase letters, digits and hyphens are allowed`);
	}
	if (server === undefined) {
		if (token !== undefined) {
			throw new Error('a token needs a server URL');
		}
		return `${AUTHORITY_PREFIX}+${name}`;
	}
	const details: { server: string; token?: string } = { server: normalizeServerUrl(server) };
	if (token !== undefined) {
		if (token === '') {
			throw new Error('the token is empty');
		}
		details.token = token;
	}
	return `${AUTHORITY_PREFIX}+${name}.${Buffer.from(JSON.stringify(details), 'utf8').toString('hex')}`;
}

/**
 * Parses `vstunnel+<name>` or `vstunnel+<name>.<hex>`; throws if the format is wrong.
 * Error messages never repeat the connection details, which may hold a token.
 */
export function parseAuthority(authority: string): Authority {
	const plus = authority.indexOf('+');
	if (plus === -1 || authority.slice(0, plus) !== AUTHORITY_PREFIX) {
		throw new Error(`not a ${AUTHORITY_PREFIX} authority`);
	}
	const rest = authority.slice(plus + 1);
	const dot = rest.indexOf('.');
	const name = dot === -1 ? rest : rest.slice(0, dot);
	if (!isValidName(name)) {
		throw new Error(`invalid target name in authority: ${JSON.stringify(name)}`);
	}
	if (dot === -1) {
		return { name };
	}
	const hex = rest.slice(dot + 1).toLowerCase();
	if (!DETAILS_PATTERN.test(hex)) {
		throw new Error(`invalid connection details in the authority of ${name}: expected lowercase hex`);
	}
	let details: unknown;
	try {
		details = JSON.parse(Buffer.from(hex, 'hex').toString('utf8'));
	} catch {
		throw new Error(`invalid connection details in the authority of ${name}: not JSON`);
	}
	if (typeof details !== 'object' || details === null || Array.isArray(details)) {
		throw new Error(`invalid connection details in the authority of ${name}: not an object`);
	}
	const { server, token } = details as { server?: unknown; token?: unknown };
	if (typeof server !== 'string') {
		throw new Error(`invalid connection details in the authority of ${name}: no server URL`);
	}
	if (token !== undefined && (typeof token !== 'string' || token === '')) {
		throw new Error(`invalid connection details in the authority of ${name}: the token must be a non-empty string`);
	}
	let normalized: string;
	try {
		normalized = normalizeServerUrl(server);
	} catch (err) {
		throw new Error(`invalid connection details in the authority of ${name}: ${(err as Error).message}`);
	}
	return token === undefined ? { name, server: normalized } : { name, server: normalized, token };
}

/** A description of an authority that is safe to log and show: never the token. */
export function describeAuthority(authority: Authority): string {
	if (authority.server === undefined) {
		return authority.name;
	}
	return `${authority.name} @ ${new URL(authority.server).host}`;
}

/**
 * A link that opens `path` in a remote window when clicked, through the editor's own URL
 * protocol (`vscode://vscode-remote/<authority><path>`; VSCodium uses `vscodium://`).
 */
export function buildLink(uriScheme: string, authority: string, path: string): string {
	const absolute = path.startsWith('/') ? path : `/${path}`;
	const encoded = absolute.split('/').map(encodeURIComponent).join('/');
	return `${uriScheme}://vscode-remote/${authority}${encoded}`;
}

/** Whether two server URLs name the same server, ignoring case in the host and trailing slashes. */
export function sameServer(a: string, b: string): boolean {
	const canonical = (url: string) => new URL(url.trim()).href.replace(/\/+$/, '');
	try {
		return canonical(a) === canonical(b);
	} catch {
		return false;
	}
}
