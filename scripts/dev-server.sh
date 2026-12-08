#!/usr/bin/env bash
# Local debugging helper: downloads and starts the VS Code Server matching the local
# editor so the extension can connect to it directly.
#
# Usage:
#   scripts/dev-server.sh --accept-server-license-terms [--port 8000]
#
# Environment:
#   VSCODE_PRODUCT_JSON  path to the editor's product.json; defaults to VS Code on macOS
#
# The downloaded server, the token and the logs live under .dev/ (git-ignored).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEV="$ROOT/.dev"
PORT=8000
ACCEPT_LICENSE=0
PRODUCT_JSON="${VSCODE_PRODUCT_JSON:-/Applications/Visual Studio Code.app/Contents/Resources/app/product.json}"

while [[ $# -gt 0 ]]; do
	case "$1" in
		--accept-server-license-terms) ACCEPT_LICENSE=1; shift ;;
		--port) PORT="$2"; shift 2 ;;
		-h|--help) sed -n '2,11p' "${BASH_SOURCE[0]}"; exit 0 ;;
		*) echo "unknown argument: $1" >&2; exit 2 ;;
	esac
done

mkdir -p "$DEV"
LOG="$DEV/dev-server.log"
exec > >(tee -a "$LOG") 2>&1

TOTAL=4
STEP=0
STEP_NAME=""
STEP_START=0
step() {
	STEP=$((STEP + 1))
	STEP_NAME="$1"
	STEP_START=$SECONDS
	echo "⏳ $STEP/$TOTAL › $STEP_NAME ..."
}
ok() {
	echo "✅ $STEP/$TOTAL › $STEP_NAME  $((SECONDS - STEP_START))s"
}
trap 'echo "❌ $STEP/$TOTAL › $STEP_NAME  failed, log: $LOG"' ERR

step "read editor version"
if [[ ! -f "$PRODUCT_JSON" ]]; then
	echo "$PRODUCT_JSON not found; set VSCODE_PRODUCT_JSON" >&2
	exit 1
fi
read -r COMMIT QUALITY UPDATE_URL APP_NAME LICENSE_URL < <(node -e '
	const p = require(process.argv[1]);
	console.log([p.commit, p.quality, p.updateUrl, p.serverApplicationName, p.serverLicenseUrl || "-"].join(" "));
' "$PRODUCT_JSON")
case "$(uname -s)-$(uname -m)" in
	Darwin-arm64) PLATFORM=server-darwin-arm64 ;;
	Darwin-x86_64) PLATFORM=server-darwin ;;
	Linux-x86_64) PLATFORM=server-linux-x64 ;;
	Linux-aarch64) PLATFORM=server-linux-arm64 ;;
	*) echo "unsupported platform: $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
SERVER_DIR="$DEV/server-$COMMIT"
URL="$UPDATE_URL/commit:$COMMIT/$PLATFORM/$QUALITY"
echo "commit=$COMMIT quality=$QUALITY platform=$PLATFORM"
ok

if [[ "$ACCEPT_LICENSE" -ne 1 ]]; then
	echo "Starting the server requires accepting its license terms: $LICENSE_URL" >&2
	echo "Read them, then rerun with --accept-server-license-terms." >&2
	exit 2
fi

step "download server"
# The macOS archive is a zip and the Linux one a tar.gz. The URL carries no extension,
# so the format is chosen by platform.
case "$PLATFORM" in
	server-darwin*) ARCHIVE="$DEV/server-$COMMIT.zip" ;;
	*) ARCHIVE="$DEV/server-$COMMIT.tar.gz" ;;
esac
if [[ -x "$SERVER_DIR/bin/$APP_NAME" ]]; then
	echo "$SERVER_DIR already exists, skipping download"
elif [[ -f "$ARCHIVE" ]]; then
	echo "$ARCHIVE already exists, skipping download"
else
	echo "source: $URL"
	curl --fail --location --progress-bar --output "$ARCHIVE.part" "$URL"
	mv "$ARCHIVE.part" "$ARCHIVE"
fi
ok

step "unpack server"
if [[ -x "$SERVER_DIR/bin/$APP_NAME" ]]; then
	echo "already unpacked, skipping"
else
	# The archive has a single top-level directory. Unpack into a temporary directory and
	# rename it, so a half-extracted tree is never mistaken for a complete one.
	UNPACK="$DEV/unpack-$COMMIT"
	rm -rf "$UNPACK" "$SERVER_DIR"
	mkdir -p "$UNPACK"
	case "$ARCHIVE" in
		*.zip) unzip -q "$ARCHIVE" -d "$UNPACK" ;;
		*) tar -xzf "$ARCHIVE" -C "$UNPACK" ;;
	esac
	mv "$UNPACK"/* "$SERVER_DIR"
	rmdir "$UNPACK"
fi
ok

step "start server"
TOKEN_FILE="$DEV/connection-token"
if [[ ! -s "$TOKEN_FILE" ]]; then
	(umask 077 && openssl rand -hex 16 > "$TOKEN_FILE")
fi
cat <<EOF
Add this to the editor's user settings:
  "vstunnel.dev.targets": {
    "local": { "port": $PORT, "connectionTokenFile": "$TOKEN_FILE" }
  }
Listening on 127.0.0.1:$PORT. Press Ctrl-C to stop. Log: $LOG
EOF
trap - ERR
exec "$SERVER_DIR/bin/$APP_NAME" \
	--host=127.0.0.1 \
	--port="$PORT" \
	--connection-token-file="$TOKEN_FILE" \
	--server-data-dir="$DEV/server-data" \
	--telemetry-level=off \
	--accept-server-license-terms
