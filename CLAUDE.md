# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

An editor extension (`vstunnel.vstunnel-remote`) that opens remote windows through a
self-hosted tunnel server from the sibling repository `../remote-tunnel` (Go server,
agent and operator). It relies on the `resolvers` **proposed API**, so the editor must run
it with `--enable-proposed-api=vstunnel.vstunnel-remote` (or list it under
`enable-proposed-api` in `argv.json`). It targets VSCodium / Code - OSS first and is
tested with the official VS Code; Cursor (VS Code 1.147 based) and Antigravity IDE (1.107
based) work too, which is why the engine is `^1.107.0`: keep `@types/vscode` at that
version so newer APIs do not slip in, and check `vscode.proposed.resolvers.d.ts` against
that release before changing it.

## Commands

```sh
npm install
npm run compile                # tsc -p ./ into out/
npm test                       # compile, then node --test "out/test/**/*.test.js"
node --test out/test/controlClient.test.js                    # one file (compile first)
node --test --test-name-pattern 'connectionTokenFor' out/test/controlClient.test.js  # one test
```

- F5 (`.vscode/launch.json`) starts an Extension Development Host with the proposed API
  enabled.
- `scripts/dev-server.sh --accept-server-license-terms [--port 8000]` downloads and starts
  the VS Code Server matching the local editor; point a `vstunnel.dev.targets` entry at it
  to try the extension without a tunnel server. Only pass the license flag when the user
  has accepted Microsoft's server license.
- `VSTUNNEL_TOKEN=<token> node out/test/e2e/probe.js <server-url> <tunnel-id>` checks a
  deployed tunnel with the extension's own code (lists it, connects through the relay,
  asks the host for its name over the control protocol); it starts no VS Code Server.
- `TUNNEL_SERVER_BIN=<tunnel-server binary> node --test out/test/serverOidc.test.js`
  signs in to a real server with the fake identity provider in `src/test/fakeIdp.ts`
  (skipped without the variable; CI runs it against remote-tunnel's `main`).
- `out/test/e2e/agentDriver.js` is driven by the Go repository's
  `internal/agent/extension_e2e_test.go`
  (`REMOTE_TUNNEL_EXTENSION_DIR=$PWD/../vscode-extension go test ./internal/agent -run EndToEndWithTheExtension`
  from `../remote-tunnel`). Changes to `serverApi`, `tunnelConnection` or `controlClient`
  should keep that test passing.

CI (`.github/workflows/ci.yml`) runs `npm test` and that end-to-end test against
remote-tunnel's `main`, so a protocol change that needs both repositories fails here until
the Go side is merged.

## Architecture

Activation is `onResolveRemoteAuthority:vstunnel`. A remote window's authority is
`vstunnel+<name>` (lowercase only, see `authority.ts`), so
`vscode-remote://vstunnel+<tunnel-id>/<path>` opens a folder directly. `vstunnel+<name>.<hex>`
also names the server and optionally a token (lowercase hex of
`{"server", "token"}` JSON, matching `ConnectURI` in the Go operator); it may hold a
credential, so only `describeAuthority` goes into logs, errors and the label formatter
registered per authority. `extension.ts`
resolves it to a `vscode.ManagedResolvedAuthority` whose factory opens one server socket
per connection:

1. `serverApi.ts`: a small client of the server's Dev Tunnels-compatible management API
   (`2023-09-27-preview`). It deliberately does not use the SDK's management client,
   which rewrites the host name with the tunnel's cluster id.
2. `tunnelConnection.ts`: connects through the relay with the Dev Tunnels SDK
   (`@microsoft/dev-tunnels-connections`) using the `connect` token, waits for the host
   to forward the control port 31545, and opens streams to it.
3. `controlClient.ts`: the VS Code CLI control protocol, msgpack RPC with no length
   prefix, mirroring `cli/src/tunnels/protocol.rs` in microsoft/vscode, compatible with
   both `code tunnel` and the Go agent. `serve` asks the host to start the server
   matching `vscode.env.appCommit`/`appQuality`. The extra `vst_*` fields, ignored by
   the CLI, come from the editor's product.json: `vst_server_app`
   (serverApplicationName) tells the agent which distribution's server to fetch;
   `vst_version` / `vst_release` find VSCodium builds, `vst_ide_version` Antigravity's. Server traffic
   then flows as `servermsg`/`serverclose`. The connection token is
   `connectionTokenFor(tunnelId)` (base64url SHA-256 of the tunnel id, `a`-prefixed if it
   starts with `-`), the same value the host gives the server.
4. `controlClient.ts`'s `openServerSocket` presents the server socket attached to a
   control connection as a `vscode.ManagedMessagePassing`, buffering data and end/close
   events that arrive before VS Code subscribes. `messagePassing.ts` holds the shared
   `Emitter` and does the same for plain sockets (`wrapSocket`, used by dev targets).
5. `setupProgress.ts` turns the host's `serverlog` lines (download progress such as
   `Downloaded 150 of 200 MB (75%)`, server start) into one progress notification per
   authority while server sockets open; no notification when the host reports nothing.

Errors decide how the editor retries: VS Code re-resolves a `TemporarilyNotAvailable`
authority at once and repeatedly, so the resolver backs off exponentially from the
second attempt, and a `TunnelUnavailableError` that is not retryable (e.g. no such
tunnel) becomes `NotAvailable`, which stops the loop.

`targets.ts` handles `vstunnel.dev.targets` (names mapped to already running servers),
which take precedence over tunnels of the same name. The server URL is the
`vstunnel.serverUrl` setting. `credentials.ts` picks the credential for it: an OIDC
session, a token stored by **Sign In**, or the editor's `VSTUNNEL_TOKEN` environment
variable. `oidc.ts` signs in when the server's `/.well-known/remote-tunnel` names an
OpenID Connect provider: authorization code flow with PKCE, a loopback redirect on
127.0.0.1, and `vscode.env.openExternal` with the URL as a **string** (a `Uri` is
re-encoded and breaks the query). The ID token is the bearer token; it is refreshed
within a minute of expiry, one refresh at a time (refresh tokens may rotate), and a
refresh without a new ID token is a failure. The session shows in the Accounts menu
through an `AuthenticationProvider` (`vstunnel`).

Everything except `extension.ts` has no runtime dependency on the `vscode` module, so it
can be unit-tested with `node --test` and reused by the e2e scripts; keep it that way
(type-only imports from `vscode` are fine).

## Gotchas

- `src/vscode.proposed.resolvers.d.ts` is copied from microsoft/vscode; update it together
  with the `@types/vscode` and `engines.vscode` versions.
- Data handed to VS Code must be a fresh `Uint8Array`: a Node `Buffer` slice is a view
  over a pooled buffer and gets overwritten.
- Runtime dependencies are only `@microsoft/dev-tunnels-connections` and
  `@msgpack/msgpack`; `.vscodeignore` must keep `node_modules` in the package.

## Conventions

- All text in code is English: comments, errors, log messages, test names, UI strings.
- Commits follow Conventional Commits.
