import * as vscode from 'vscode';
import {
	AUTHORITY_PREFIX,
	buildAuthority,
	buildLink,
	describeAuthority,
	isValidName,
	parseAuthority,
	sameServer,
	type Authority,
} from './authority';
import { connectionTokenFor } from './controlClient';
import { Credentials, OIDC_SECRET, SignInExpiredError, type Credential } from './credentials';
import { connectEndpoint } from './messagePassing';
import { fetchSignInSettings, signIn as oidcSignIn, type OidcSession, type OidcSettings } from './oidc';
import { errorMessage, ServerApi } from './serverApi';
import { SetupProgress } from './setupProgress';
import { describeEndpoint, parseTargets, type Target } from './targets';
import { TunnelConnection, TunnelUnavailableError, type Log, type ServerBuild } from './tunnelConnection';

const CONNECT_TIMEOUT_MS = 10_000;
const AUTH_PROVIDER_ID = 'vstunnel';
const MAX_RETRY_DELAY_MS = 10_000;

function readTargets(log: vscode.LogOutputChannel): Map<string, Target> {
	const raw = vscode.workspace.getConfiguration('vstunnel').get<unknown>('dev.targets');
	const { targets, problems } = parseTargets(raw);
	for (const problem of problems) {
		log.warn(`ignoring vstunnel.dev.targets entry ${problem}`);
	}
	return targets;
}

function serverUrl(): string {
	return (vscode.workspace.getConfiguration('vstunnel').get<string>('serverUrl') ?? '').trim();
}

/** The credential for the server in vstunnel.serverUrl. Throws SignInExpiredError. */
async function signedIn(credentials: Credentials): Promise<Credential | undefined> {
	const url = serverUrl();
	return url ? credentials.current(url) : undefined;
}

async function serverApi(credentials: Credentials): Promise<ServerApi | undefined> {
	const credential = await signedIn(credentials);
	return credential ? new ServerApi(serverUrl(), credential.token) : undefined;
}

/**
 * The server an authority names, with the token it carries; without either, the server
 * signed in to and its token.
 */
async function serverApiFor(credentials: Credentials, authority: Authority): Promise<ServerApi> {
	try {
		return await serverApiOrThrow(credentials, authority);
	} catch (err) {
		if (err instanceof SignInExpiredError) {
			throw vscode.RemoteAuthorityResolverError.NotAvailable(err.message, true);
		}
		throw err;
	}
}

async function serverApiOrThrow(credentials: Credentials, authority: Authority): Promise<ServerApi> {
	if (authority.server === undefined) {
		const api = await serverApi(credentials);
		if (!api) {
			throw vscode.RemoteAuthorityResolverError.NotAvailable(
				'Not signed in. Set vstunnel.serverUrl and run "VS Tunnel: Sign In".',
				true,
			);
		}
		return api;
	}
	const token =
		authority.token ?? (sameServer(authority.server, serverUrl()) ? (await signedIn(credentials))?.token : undefined);
	if (!token) {
		throw vscode.RemoteAuthorityResolverError.NotAvailable(
			`No access token for ${authority.server}: the link carries none, and you are not signed in to that server.`,
			true,
		);
	}
	return new ServerApi(authority.server, token);
}

async function readConnectionToken(target: Target): Promise<string | undefined> {
	if (target.connectionTokenFile === undefined) {
		return target.connectionToken;
	}
	const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(target.connectionTokenFile));
	return new TextDecoder().decode(bytes).trim();
}

/** The VS Code Server build that matches this editor. */
async function editorBuild(): Promise<ServerBuild> {
	const commit = vscode.env.appCommit;
	if (!commit) {
		throw vscode.RemoteAuthorityResolverError.NotAvailable(
			'This editor build has no commit id, so the matching VS Code Server cannot be determined.',
			true,
		);
	}
	// product.json tells the host which editor this is (serverApplicationName) and
	// carries what some distributions key their server downloads by: VSCodium's release
	// number, Antigravity IDE's own version.
	let product: { release?: unknown; serverApplicationName?: unknown; ideVersion?: unknown } = {};
	try {
		const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(vscode.Uri.file(vscode.env.appRoot), 'product.json'));
		product = JSON.parse(new TextDecoder().decode(bytes)) as typeof product;
	} catch {
		// The host then falls back to its default server.
	}
	const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined);
	return {
		commit_id: commit,
		quality: vscode.env.appQuality ?? 'stable',
		extensions: [],
		vst_version: vscode.version.replace(/-insider$/, ''),
		vst_release: text(product.release),
		vst_server_app: text(product.serverApplicationName),
		vst_ide_version: text(product.ideVersion),
	};
}

/** Resolves a target from vstunnel.dev.targets: a server already running on this machine. */
async function resolveDirect(name: string, target: Target, log: vscode.LogOutputChannel): Promise<vscode.ResolverResult> {
	let connectionToken: string | undefined;
	try {
		connectionToken = await readConnectionToken(target);
	} catch (err) {
		throw vscode.RemoteAuthorityResolverError.NotAvailable(
			`Failed to read ${target.connectionTokenFile}: ${errorMessage(err)}`,
			true,
		);
	}
	const where = describeEndpoint(target.endpoint);
	// Probe once first: an unreachable target then yields a clear, retryable error
	// instead of VS Code's generic connection failure.
	try {
		const probe = await connectEndpoint(target.endpoint, CONNECT_TIMEOUT_MS);
		probe.end();
	} catch (err) {
		log.error(`cannot reach ${where}: ${errorMessage(err)}`);
		throw vscode.RemoteAuthorityResolverError.TemporarilyNotAvailable(`Cannot reach ${where}: ${errorMessage(err)}`);
	}
	let connectionCount = 0;
	return new vscode.ManagedResolvedAuthority(async () => {
		const id = ++connectionCount;
		log.info(`[${name}#${id}] connecting to ${where}`);
		const connection = await connectEndpoint(target.endpoint, CONNECT_TIMEOUT_MS);
		connection.onDidClose((err) => log.info(`[${name}#${id}] closed${err ? `: ${err.message}` : ''}`));
		return connection;
	}, connectionToken);
}

class Resolver {
	/** The live tunnel connection of each authority, replaced when VS Code reconnects. */
	private readonly connections = new Map<string, TunnelConnection>();
	/** How the editor labels each resolved authority, registered once per authority. */
	private readonly labels = new Map<string, vscode.Disposable>();

	constructor(
		private readonly credentials: Credentials,
		private readonly log: vscode.LogOutputChannel,
	) {}

	async resolve(authority: string, context: vscode.RemoteAuthorityResolverContext): Promise<vscode.ResolverResult> {
		// The authority may carry a token: log and show only its description.
		let parsed: Authority;
		try {
			parsed = parseAuthority(authority);
		} catch (err) {
			this.log.error(`resolve: ${errorMessage(err)}`);
			throw vscode.RemoteAuthorityResolverError.NotAvailable(errorMessage(err), true);
		}
		const description = describeAuthority(parsed);
		this.log.info(`resolve ${description} (attempt ${context.resolveAttempt})`);
		this.registerLabel(authority, description);
		// Development targets are local names; an authority naming a server is always a tunnel.
		const target = parsed.server === undefined ? readTargets(this.log).get(parsed.name) : undefined;
		if (target !== undefined) {
			return resolveDirect(parsed.name, target, this.log);
		}
		// VS Code retries a temporarily unavailable authority immediately and repeatedly,
		// so back off here.
		if (context.resolveAttempt > 1) {
			const delay = Math.min(1000 * 2 ** (context.resolveAttempt - 2), MAX_RETRY_DELAY_MS);
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
		return this.resolveTunnel(authority, parsed, description);
	}

	/** Shows the tunnel instead of the raw authority, which may hold a token, in titles and lists. */
	private registerLabel(authority: string, description: string): void {
		if (this.labels.has(authority)) {
			return;
		}
		this.labels.set(
			authority,
			vscode.workspace.registerResourceLabelFormatter({
				scheme: 'vscode-remote',
				authority,
				formatting: { label: '${path}', separator: '/', workspaceSuffix: `VS Tunnel: ${description}` },
			}),
		);
	}

	private async resolveTunnel(authority: string, parsed: Authority, description: string): Promise<vscode.ResolverResult> {
		const tunnelId = parsed.name;
		let api: ServerApi;
		try {
			api = await serverApiFor(this.credentials, parsed);
		} catch (err) {
			this.log.error(`[${description}] ${errorMessage(err)}`);
			throw err;
		}
		const build = await editorBuild();

		// Not awaited: after a network loss disposing can wait on a dead socket, and that
		// must not hold up the reconnection.
		void this.connections.get(authority)?.dispose().catch(() => {});
		this.connections.delete(authority);
		const log: Log = (level, message) => this.log[level](`[${description}] ${message}`);
		let connection: TunnelConnection;
		try {
			connection = await TunnelConnection.connect(api, tunnelId, log);
		} catch (err) {
			this.log.error(`[${description}] ${errorMessage(err)}`);
			if (err instanceof TunnelUnavailableError && !err.retryable) {
				throw vscode.RemoteAuthorityResolverError.NotAvailable(err.message, true);
			}
			throw vscode.RemoteAuthorityResolverError.TemporarilyNotAvailable(errorMessage(err));
		}
		this.connections.set(authority, connection);

		// The first connection may wait minutes for the host to download the server.
		const progress = new SetupProgress((task) => {
			void vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Notification, title: `VS Tunnel: ${description}` },
				task,
			);
		});
		let socketCount = 0;
		return new vscode.ManagedResolvedAuthority(async () => {
			const id = ++socketCount;
			this.log.info(`[${description}#${id}] opening a server socket`);
			const socket = await progress.track((onLine) => connection.openServerSocket(build, onLine));
			socket.onDidClose((err) => this.log.info(`[${description}#${id}] closed${err ? `: ${err.message}` : ''}`));
			return socket;
		}, connectionTokenFor(tunnelId));
	}

	async dispose(): Promise<void> {
		for (const label of this.labels.values()) {
			label.dispose();
		}
		this.labels.clear();
		const connections = [...this.connections.values()];
		this.connections.clear();
		await Promise.all(connections.map((connection) => connection.dispose().catch(() => {})));
	}
}

/** Whether a URL sends credentials in clear text to another machine. */
function isInsecureRemote(url: string): boolean {
	try {
		const parsed = new URL(url);
		return parsed.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
	} catch {
		return false;
	}
}

/** Signs in to a server: with its OpenID Connect provider if it has one, else with a token. */
async function signIn(credentials: Credentials): Promise<void> {
	const url = await vscode.window.showInputBox({
		title: 'VS Tunnel: Server URL',
		prompt: 'Base URL of the tunnel server',
		placeHolder: 'https://tunnel.example.com',
		value: serverUrl(),
		ignoreFocusOut: true,
		validateInput: (value) => (/^https?:\/\/[^/]+\/?$/.test(value.trim()) ? undefined : 'Enter an http(s) URL without a path.'),
	});
	if (!url) {
		return;
	}
	if (isInsecureRemote(url.trim())) {
		const choice = await vscode.window.showWarningMessage(
			'This URL uses plain HTTP, so your access token would be sent unencrypted. Use https unless the server is on this machine.',
			{ modal: true },
			'Continue Anyway',
		);
		if (choice !== 'Continue Anyway') {
			return;
		}
	}
	await vscode.workspace.getConfiguration('vstunnel').update('serverUrl', url.trim(), vscode.ConfigurationTarget.Global);
	let settings: OidcSettings | undefined;
	try {
		settings = await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: `VS Tunnel: contacting ${serverUrl()}` },
			() => fetchSignInSettings(serverUrl()),
		);
	} catch (err) {
		void vscode.window.showErrorMessage(`Sign in failed: ${errorMessage(err)}`);
		return;
	}
	if (settings) {
		await signInWithOidc(credentials, serverUrl(), settings);
		return;
	}
	const token = await vscode.window.showInputBox({
		title: 'VS Tunnel: Sign In',
		prompt: `Access token for ${serverUrl()}`,
		password: true,
		ignoreFocusOut: true,
	});
	if (!token) {
		return;
	}
	const api = new ServerApi(serverUrl(), token.trim());
	try {
		await api.listTunnels();
	} catch (err) {
		void vscode.window.showErrorMessage(`Sign in failed: ${errorMessage(err)}`);
		return;
	}
	await credentials.storeToken(token.trim());
	void vscode.window.showInformationMessage(`Signed in to ${serverUrl()}.`);
}

/** Signs in in the browser and checks the server accepts the ID token. */
async function signInWithOidc(credentials: Credentials, url: string, settings: OidcSettings): Promise<OidcSession | undefined> {
	let session: OidcSession;
	try {
		session = await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: `VS Tunnel: signing in to ${url} in your browser`,
				cancellable: true,
			},
			(_progress, cancellation) => {
				const controller = new AbortController();
				cancellation.onCancellationRequested(() => controller.abort());
				// Passed as a string, which the editor opens as is: a Uri is opened as
				// encodeURI(uri.toString(true)), which decodes the query string first and so
				// breaks values that need their escapes.
				const openBrowser = async (authorizationUrl: string) =>
					vscode.env.openExternal(authorizationUrl as unknown as vscode.Uri);
				return oidcSignIn(url, settings, openBrowser, controller.signal);
			},
		);
		await new ServerApi(url, session.idToken).listTunnels();
	} catch (err) {
		void vscode.window.showErrorMessage(`Sign in failed: ${errorMessage(err)}`);
		return undefined;
	}
	await credentials.storeSession(session);
	void vscode.window.showInformationMessage(`Signed in to ${url} as ${session.account}.`);
	return session;
}

interface TargetItem extends vscode.QuickPickItem {
	readonly target: string;
}

async function pickAndConnect(credentials: Credentials, log: vscode.LogOutputChannel): Promise<void> {
	const items: TargetItem[] = [];
	let api: ServerApi | undefined;
	try {
		api = await serverApi(credentials);
	} catch (err) {
		void vscode.window.showErrorMessage(errorMessage(err));
	}
	if (api) {
		try {
			for (const tunnel of await api.listTunnels()) {
				if (!isValidName(tunnel.tunnelId)) {
					continue;
				}
				items.push({
					label: tunnel.tunnelId,
					description: tunnel.online ? 'online' : 'offline',
					detail: tunnel.name,
					target: tunnel.tunnelId,
				});
			}
		} catch (err) {
			void vscode.window.showErrorMessage(`Listing tunnels failed: ${errorMessage(err)}`);
		}
	}
	for (const [name, target] of readTargets(log)) {
		items.push({ label: name, description: `direct: ${describeEndpoint(target.endpoint)}`, target: name });
	}
	if (items.length === 0) {
		void vscode.window.showWarningMessage(
			api ? 'No tunnels yet. Start an agent with -vscode on the machine to connect to.' : 'Not signed in. Run "VS Tunnel: Sign In" first.',
		);
		return;
	}
	const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Select a target to connect to' });
	if (picked === undefined) {
		return;
	}
	await vscode.commands.executeCommand('vscode.newWindow', {
		remoteAuthority: buildAuthority(picked.target),
		reuseWindow: true,
	});
}

interface TokenChoice extends vscode.QuickPickItem {
	readonly includeToken: boolean;
}

/** Copies a link that opens a tunnel's folder, naming the server and optionally carrying the token. */
async function copyLink(credentials: Credentials): Promise<void> {
	const url = serverUrl();
	let credential: Credential | undefined;
	try {
		credential = await signedIn(credentials);
	} catch (err) {
		void vscode.window.showErrorMessage(errorMessage(err));
		return;
	}
	if (!credential) {
		void vscode.window.showWarningMessage('Not signed in. Run "VS Tunnel: Sign In" first.');
		return;
	}
	const token = credential.token;
	let tunnels: TargetItem[];
	try {
		tunnels = (await new ServerApi(url, token).listTunnels())
			.filter((tunnel) => isValidName(tunnel.tunnelId))
			.map((tunnel) => ({
				label: tunnel.tunnelId,
				description: tunnel.online ? 'online' : 'offline',
				detail: tunnel.name,
				target: tunnel.tunnelId,
			}));
	} catch (err) {
		void vscode.window.showErrorMessage(`Listing tunnels failed: ${errorMessage(err)}`);
		return;
	}
	if (tunnels.length === 0) {
		void vscode.window.showWarningMessage('No tunnels yet. Start an agent with -vscode on the machine to connect to.');
		return;
	}
	const picked = await vscode.window.showQuickPick(tunnels, { placeHolder: 'Select the tunnel to link to' });
	if (picked === undefined) {
		return;
	}
	const path = await vscode.window.showInputBox({
		title: 'VS Tunnel: Copy Link',
		prompt: `Absolute path of the folder to open on ${picked.target}`,
		value: '/',
		ignoreFocusOut: true,
		validateInput: (value) => (value.startsWith('/') ? undefined : 'Enter an absolute path.'),
	});
	if (path === undefined) {
		return;
	}
	const choice = await vscode.window.showQuickPick<TokenChoice>(
		[
			{
				label: 'Include My Access Token',
				detail:
					credential.kind === 'oidc'
						? `Opens without signing in until the token expires (${new Date(credential.session.expiresAt).toLocaleString()}). Until then, anyone who gets the link can act as you on the server.`
						: 'Opens without signing in. Anyone who gets the link can act as you on the server.',
				includeToken: true,
			},
			{
				label: 'Without a Token',
				detail: `Whoever opens the link must be signed in to ${url}.`,
				includeToken: false,
			},
		],
		{ placeHolder: 'Put your access token into the link?' },
	);
	if (choice === undefined) {
		return;
	}
	const authority = buildAuthority(picked.target, url, choice.includeToken ? token : undefined);
	await vscode.env.clipboard.writeText(buildLink(vscode.env.uriScheme, authority, path));
	void vscode.window.showInformationMessage(
		choice.includeToken
			? `Link to ${picked.target} copied. It contains your access token: share it only with people who may use your account.`
			: `Link to ${picked.target} copied.`,
	);
}

function toAuthenticationSession(session: OidcSession): vscode.AuthenticationSession {
	return {
		id: `${session.issuer}#${session.subject}`,
		accessToken: session.idToken,
		account: { id: session.subject, label: session.account },
		scopes: session.scopes,
	};
}

/**
 * Shows an OIDC sign-in in the editor's Accounts menu, where the user can also sign out.
 * Signing in with a token is not an account there.
 */
class AccountProvider implements vscode.AuthenticationProvider, vscode.Disposable {
	private readonly changes = new vscode.EventEmitter<vscode.AuthenticationProviderAuthenticationSessionsChangeEvent>();
	readonly onDidChangeSessions = this.changes.event;
	private shown?: vscode.AuthenticationSession;
	private readonly subscription: vscode.Disposable;

	constructor(
		private readonly credentials: Credentials,
		secrets: vscode.SecretStorage,
		private readonly signIn: () => Promise<void>,
	) {
		// Fires for changes made by other windows too.
		this.subscription = secrets.onDidChange((event) => {
			if (event.key === OIDC_SECRET) {
				void this.update();
			}
		});
		void this.update();
	}

	async getSessions(): Promise<vscode.AuthenticationSession[]> {
		const session = await this.credentials.session();
		return session ? [toAuthenticationSession(session)] : [];
	}

	async createSession(): Promise<vscode.AuthenticationSession> {
		await this.signIn();
		const [session] = await this.getSessions();
		if (!session) {
			throw new Error('Not signed in to a tunnel server with an identity provider.');
		}
		return session;
	}

	async removeSession(): Promise<void> {
		await this.credentials.signOut();
	}

	private async update(): Promise<void> {
		const [current] = await this.getSessions();
		const shown = this.shown;
		this.shown = current;
		if (shown?.id === current?.id && shown?.accessToken === current?.accessToken) {
			return;
		}
		const same = shown !== undefined && current !== undefined && shown.id === current.id;
		this.changes.fire({
			added: current && !same ? [current] : [],
			removed: shown && !same ? [shown] : [],
			changed: same ? [current] : [],
		});
	}

	dispose(): void {
		this.subscription.dispose();
		this.changes.dispose();
	}
}

let resolver: Resolver | undefined;

export function activate(context: vscode.ExtensionContext): void {
	const log = vscode.window.createOutputChannel('VS Tunnel', { log: true });
	const credentials = new Credentials(context.secrets);
	resolver = new Resolver(credentials, log);
	const active = resolver;
	const accounts = new AccountProvider(credentials, context.secrets, () => signIn(credentials));
	context.subscriptions.push(
		log,
		accounts,
		vscode.authentication.registerAuthenticationProvider(AUTH_PROVIDER_ID, 'VS Tunnel', accounts),
		vscode.workspace.registerRemoteAuthorityResolver(AUTHORITY_PREFIX, {
			resolve: (authority, resolverContext) => active.resolve(authority, resolverContext),
		}),
		vscode.commands.registerCommand('vstunnel.connect', () => pickAndConnect(credentials, log)),
		vscode.commands.registerCommand('vstunnel.copyLink', () => copyLink(credentials)),
		vscode.commands.registerCommand('vstunnel.signIn', () => signIn(credentials)),
		vscode.commands.registerCommand('vstunnel.signOut', async () => {
			await credentials.signOut();
			if (process.env.VSTUNNEL_TOKEN?.trim()) {
				void vscode.window.showWarningMessage(
					'Signed out, but the VSTUNNEL_TOKEN environment variable is set for this editor, so connections still use it.',
				);
				return;
			}
			void vscode.window.showInformationMessage('Signed out.');
		}),
		vscode.commands.registerCommand('vstunnel.showLog', () => log.show()),
	);
}

export async function deactivate(): Promise<void> {
	await resolver?.dispose();
	resolver = undefined;
}
