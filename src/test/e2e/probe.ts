// Probes a deployed tunnel from this machine with the extension's own code, without
// VS Code: looks the tunnel up, connects through the relay and asks the host for its
// host name over the control protocol. It starts no VS Code Server.
//
// Usage: VSTUNNEL_TOKEN=<token> node out/test/e2e/probe.js <server-url> <tunnel-id>

import { ServerApi } from '../../serverApi';
import { TunnelConnection } from '../../tunnelConnection';

async function main(): Promise<void> {
	const [serverUrl, tunnelId] = process.argv.slice(2);
	const token = process.env.VSTUNNEL_TOKEN;
	if (!serverUrl || !tunnelId || !token) {
		throw new Error('usage: VSTUNNEL_TOKEN=<token> node probe.js <server-url> <tunnel-id>');
	}
	const api = new ServerApi(serverUrl, token);
	const step = (n: number, text: string) => console.log(`⏳ ${n}/4 › ${text} ...`);
	const done = (n: number, text: string) => console.log(`✅ ${n}/4 › ${text}`);

	step(1, 'list tunnels');
	const listed = await api.listTunnels();
	done(1, `list tunnels: ${listed.map((t) => `${t.tunnelId}(${t.online ? 'online' : 'offline'})`).join(', ')}`);

	step(2, 'connect through the relay');
	const connection = await TunnelConnection.connect(api, tunnelId, (level, message) => {
		if (level === 'error' || level === 'warn') {
			console.log(`   ${level}: ${message}`);
		}
	});
	const endpoint = connection.tunnel.endpoints?.[0] as { clientRelayUri?: string } | undefined;
	done(2, `connect through the relay: ${endpoint?.clientRelayUri}`);

	step(3, 'open the control port');
	const control = await connection.openControlConnection();
	const version = await control.waitForVersion();
	done(3, `open the control port: host ${version.version}, protocol ${version.protocol_version}`);

	step(4, 'ask the host for its name');
	const hostname = (await control.request('gethostname', {})) as { value: string };
	done(4, `ask the host for its name: ${hostname.value}`);

	control.close();
	await connection.dispose();
	console.log(JSON.stringify({ ok: true, hostname: hostname.value, protocol: version.protocol_version }));
}

main().then(
	() => process.exit(0),
	(err: unknown) => {
		console.log(`❌ ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	},
);
