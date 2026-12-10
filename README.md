# vscode-extension

An editor extension that opens remote windows through a self-hosted
[remote-tunnel](https://github.com/remote-tunnel/remote-tunnel) server: pick a machine or a
Kubernetes pod running `tunnel-agent`, and the extension connects through the server's
relay, has the agent start the matching VS Code Server and attaches the window to it.

> **Status:** early and experimental. It relies on the `resolvers` proposed API, which
> editors only enable for extensions named on the command line or in `argv.json`, and which
> may change with any editor release.

This project is not affiliated with or endorsed by Microsoft.

## Requirements

- An editor built from Code - OSS, version 1.107 or later: VSCodium, VS Code, Cursor or
  Antigravity IDE. The agent fetches the server of the editor that connects and starts it
  with its license accepted; only VSCodium's server is free software.
- A running `tunnel-server` and a `tunnel-agent` started with `-vscode` on the machine to
  connect to.

## Usage

1. Build and install the extension (see Development), then enable its proposed API: run
   **Preferences: Configure Runtime Arguments** (the same in Cursor and Antigravity IDE)
   and add the extension to `argv.json`:

   ```json
   "enable-proposed-api": ["vstunnel.vstunnel-remote"]
   ```

2. Run **VS Tunnel: Sign In** and enter the server URL, which is stored in the
   `vstunnel.serverUrl` setting.
   - If the server has an OpenID Connect provider (`/.well-known/remote-tunnel` names
     one), the browser opens its sign-in page; afterwards the account shows in the
     editor's Accounts menu. The extension keeps the ID token and refresh token in the
     editor's secret storage and renews the ID token before it expires; when it can no
     longer renew it, sign in again.
   - Otherwise enter your access token, which goes to the editor's secret storage.
     Setting the `VSTUNNEL_TOKEN` environment variable for the editor works too.
3. Run **VS Tunnel: Connect to Tunnel...** and pick a tunnel.

A remote window has the authority `vstunnel+<tunnel-id>`, so
`vscode-remote://vstunnel+my-box/home/me/project` opens that folder directly on the
server you signed in to.

### Links that name the server and carry a token

An authority can also name the server and carry an access token:
`vstunnel+<tunnel-id>.<hex>`, where `<hex>` is the lowercase hex encoding of
`{"server": "https://tunnel.example.com", "token": "<token>"}` (the token is optional).
Such a link opens without signing in; without a token it uses yours if you are signed in
to that server. **VS Tunnel: Copy Link to Tunnel...** builds one for a tunnel and folder,
as `vscode://vscode-remote/<authority>/<path>` (`vscodium://` in VSCodium), which opens
the remote window when clicked. Workspaces in Kubernetes publish one without a token in
their `status.uri`.

A token in a link is a credential: the editor keeps the authority in its recently opened
list and workspace storage, and anyone with the link can use the token until it expires.
Window titles and the extension's log show only the tunnel and the server's host.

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
`TUNNEL_SERVER_BIN=<path to tunnel-server> node --test out/test/serverOidc.test.js` signs
in to a real server with a fake OpenID Connect provider.

## How it connects

1. Looks the tunnel up in the server's management API and obtains a connect token.
2. Connects to the tunnel's host through the relay with the Dev Tunnels SDK client.
3. Opens the host's control port and asks it, over the VS Code CLI control protocol, to
   start the VS Code Server that matches this editor's commit.
4. Hands each server connection to the editor as a managed connection.

```mermaid
flowchart LR
  win["Remote window<br/>vscode-remote://vstunnel+name/path"]
  ext["extension.ts<br/>remote authority resolver"]
  auth["authority.ts<br/>tunnel, server, token"]
  api["serverApi.ts<br/>management API client"]
  conn["tunnelConnection.ts<br/>Dev Tunnels SDK"]
  ctl["controlClient.ts<br/>serve, servermsg"]
  prog["setupProgress.ts<br/>download progress"]
  srv["tunnel-server"]
  agent["tunnel-agent"]
  win --> ext
  ext --> auth
  ext --> api
  api -- "HTTPS /tunnels" --> srv
  ext --> conn
  conn -- "WSS relay, then SSH" --> agent
  conn -- "stream to port 31545" --> ctl
  ctl -- "serverlog" --> prog
  ctl -- "ManagedMessagePassing" --> win
```

The [remote-tunnel README](https://github.com/remote-tunnel/remote-tunnel#how-it-works)
shows the whole system and the order of the messages.

## License

[Apache License 2.0](LICENSE).
