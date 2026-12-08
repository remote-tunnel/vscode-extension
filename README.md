# vscode-remote-tunnel

An editor extension that opens remote windows through a self-hosted
[remote-tunnel](https://github.com/remote-tunnel/remote-tunnel) server: pick a machine or a
Kubernetes pod running `tunnel-agent`, and the extension connects through the server's
relay, has the agent start the matching VS Code Server and attaches the window to it.

> **Status:** early and experimental. It relies on the `resolvers` proposed API, which
> editors only enable for extensions named on the command line or in `argv.json`, and which
> may change with any editor release.

This project is not affiliated with or endorsed by Microsoft.

## Requirements

- An editor built from Code - OSS, such as VSCodium or VS Code, version 1.140 or later.
- A running `tunnel-server` and a `tunnel-agent` started with `-vscode` on the machine to
  connect to.

## Usage

1. Build and install the extension (see Development), then enable its proposed API: run
   **Preferences: Configure Runtime Arguments** and add the extension to `argv.json`:

   ```json
   "enable-proposed-api": ["vstunnel.vstunnel-remote"]
   ```

2. Run **VS Tunnel: Sign In** and enter the server URL and your access token. The URL is
   stored in the `vstunnel.serverUrl` setting; the token goes to the editor's secret
   storage. Setting the `VSTUNNEL_TOKEN` environment variable for the editor works too.
3. Run **VS Tunnel: Connect to Tunnel...** and pick a tunnel.

A remote window has the authority `vstunnel+<tunnel-id>`, so
`vscode-remote://vstunnel+my-box/home/me/project` opens that folder directly.

## Development

```sh
npm install
npm run compile
npm test
```

Press F5 in the editor to start an Extension Development Host with the proposed API
enabled.

`vstunnel.dev.targets` maps names to VS Code Servers that are already running, so the
extension can be tried without a tunnel server. [`scripts/dev-server.sh`](scripts/dev-server.sh)
downloads and starts a server matching the local VS Code for that purpose.

`out/test/e2e/agentDriver.js` is driven by an end-to-end test in the remote-tunnel
repository, which runs this extension's tunnel code against the real server and agent.

## How it connects

1. Looks the tunnel up in the server's management API and obtains a connect token.
2. Connects to the tunnel's host through the relay with the Dev Tunnels SDK client.
3. Opens the host's control port and asks it, over the VS Code CLI control protocol, to
   start the VS Code Server that matches this editor's commit.
4. Hands each server connection to the editor as a managed connection.

## License

[Apache License 2.0](LICENSE).
