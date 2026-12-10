#!/usr/bin/env bash
#
# Spin up two isolated local x0xd instances (Alice & Bob) + local HTTP/Autonomi bridge
# so you can open two side-by-side browser windows and test live P2P spatial canvas sync.
#
# Usage:
#   ./scripts/test-two-peers.sh [--prejoin] [--with-archivist] [--reset]
#
# Options:
#   --prejoin         Pre-create an encrypted group on Alice and join Bob automatically
#   --with-archivist  Start archivist-agent.js (implies --prejoin; uses --dry-run unless SECRET_KEY is set)
#   --reset           Wipe .tmp-test-peers/ state before starting fresh identities
#

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
WORK_DIR="$ROOT_DIR/.tmp-test-peers"

ALICE_API_PORT=19711
ALICE_QUIC_PORT=19811
BOB_API_PORT=19712
BOB_QUIC_PORT=19812
HTTP_PORT=8787

PREJOIN=0
WITH_ARCHIVIST=0
RESET=0

for arg in "$@"; do
  case "$arg" in
    --prejoin) PREJOIN=1 ;;
    --with-archivist) WITH_ARCHIVIST=1; PREJOIN=1 ;;
    --reset) RESET=1 ;;
    -h|--help)
      sed -n '2,15p' "$0"
      exit 0
      ;;
  esac
done

for bin in x0xd node curl; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "Error: required binary '$bin' not found in PATH." >&2
    exit 1
  fi
done

if [ "$RESET" -eq 1 ]; then
  rm -rf "$WORK_DIR"
fi

mkdir -p "$WORK_DIR/alice/data" "$WORK_DIR/alice/home" "$WORK_DIR/bob/data" "$WORK_DIR/bob/home"

cat > "$WORK_DIR/alice/config.toml" <<EOF
instance_name = "alice"
network_id = "x0x.testnet"
data_dir = "$WORK_DIR/alice/data"
bind_address = "127.0.0.1:$ALICE_QUIC_PORT"
api_address = "127.0.0.1:$ALICE_API_PORT"
bootstrap_peers = []
EOF

cat > "$WORK_DIR/bob/config.toml" <<EOF
instance_name = "bob"
network_id = "x0x.testnet"
data_dir = "$WORK_DIR/bob/data"
bind_address = "127.0.0.1:$BOB_QUIC_PORT"
api_address = "127.0.0.1:$BOB_API_PORT"
bootstrap_peers = ["127.0.0.1:$ALICE_QUIC_PORT"]
EOF

PIDS=()
cleanup() {
  echo ""
  echo "[test-two-peers] Stopping daemons and local server..."
  for pid in "${PIDS[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
  echo "[test-two-peers] Clean exit."
}
trap cleanup EXIT INT TERM

echo "[test-two-peers] Starting x0xd (Alice) on 127.0.0.1:$ALICE_API_PORT (QUIC :$ALICE_QUIC_PORT)..."
HOME="$WORK_DIR/alice/home" x0xd \
  --config "$WORK_DIR/alice/config.toml" \
  --no-hard-coded-bootstrap --disable-peer-cache --skip-update-check \
  > "$WORK_DIR/alice/daemon.log" 2>&1 &
PIDS+=($!)

echo "[test-two-peers] Starting x0xd (Bob)   on 127.0.0.1:$BOB_API_PORT (QUIC :$BOB_QUIC_PORT)..."
HOME="$WORK_DIR/bob/home" x0xd \
  --config "$WORK_DIR/bob/config.toml" \
  --no-hard-coded-bootstrap --disable-peer-cache --skip-update-check \
  > "$WORK_DIR/bob/daemon.log" 2>&1 &
PIDS+=($!)

wait_health() {
  local port=$1 name=$2
  for _ in $(seq 1 50); do
    if curl -sf "http://127.0.0.1:$port/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.2
  done
  echo "Error: $name failed to become healthy on port $port. Log:" >&2
  cat "$WORK_DIR/$name/daemon.log" >&2
  exit 1
}

wait_health "$ALICE_API_PORT" "alice"
wait_health "$BOB_API_PORT" "bob"

ALICE_TOKEN="$(cat "$WORK_DIR/alice/data/api-token")"
BOB_TOKEN="$(cat "$WORK_DIR/bob/data/api-token")"

# Wait for QUIC peer connection
echo "[test-two-peers] Waiting for Alice <-> Bob QUIC connection..."
for _ in $(seq 1 30); do
  PEERS_A="$(curl -sf -H "Authorization: Bearer $ALICE_TOKEN" "http://127.0.0.1:$ALICE_API_PORT/peers")"
  if echo "$PEERS_A" | grep -q '"peers":\[{'; then
    break
  fi
  sleep 0.3
done

GROUP_PARAM=""
if [ "$PREJOIN" -eq 1 ]; then
  echo "[test-two-peers] Pre-creating MLS-encrypted group on Alice and joining Bob..."
  GRP_JSON="$(curl -sf -X POST "http://127.0.0.1:$ALICE_API_PORT/groups" \
    -H "Authorization: Bearer $ALICE_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"name":"Shared War-Room","preset":"private_secure","display_name":"Alice"}')"
  GID="$(node -e "console.log(JSON.parse(process.argv[1]).group_id)" "$GRP_JSON")"

  curl -sf -X POST "http://127.0.0.1:$ALICE_API_PORT/groups/$GID/stores" \
    -H "Authorization: Bearer $ALICE_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"name":"spatial-canvas-v1"}' >/dev/null

  INV_JSON="$(curl -sf -X POST "http://127.0.0.1:$ALICE_API_PORT/groups/$GID/invite" \
    -H "Authorization: Bearer $ALICE_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{}')"
  INVITE="$(node -e "console.log(JSON.parse(process.argv[1]).invite_link)" "$INV_JSON")"

  curl -sf -X POST "http://127.0.0.1:$BOB_API_PORT/groups/join" \
    -H "Authorization: Bearer $BOB_TOKEN" \
    -H "Content-Type: application/json" \
    -d "{\"invite\":\"$INVITE\",\"display_name\":\"Bob\"}" >/dev/null

  sleep 1.2
  curl -sf -X POST "http://127.0.0.1:$BOB_API_PORT/groups/$GID/stores" \
    -H "Authorization: Bearer $BOB_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"name":"spatial-canvas-v1"}' >/dev/null || true

  GROUP_PARAM="&group=$GID"

  if [ "$WITH_ARCHIVIST" -eq 1 ]; then
    ARCH_FLAGS=(--api "127.0.0.1:$ALICE_API_PORT" --token-file "$WORK_DIR/alice/data/api-token" --group "$GID" --label "Archivist-Node")
    if [ -z "${SECRET_KEY:-}" ]; then
      ARCH_FLAGS+=(--dry-run)
    fi
    echo "[test-two-peers] Starting archivist-agent.js..."
    node "$ROOT_DIR/archivist-agent.js" "${ARCH_FLAGS[@]}" > "$WORK_DIR/archivist.log" 2>&1 &
    PIDS+=($!)
  fi
fi

# Start local static server + Autonomi/staging bridge on 127.0.0.1
# The server hands each canvas its daemon's token, so the links below carry no token
# (a token in a link ends up in browser history).
SERVER_FLAGS=(--port "$HTTP_PORT"
  --daemon "alice=127.0.0.1:$ALICE_API_PORT,$WORK_DIR/alice/data/api-token"
  --daemon "bob=127.0.0.1:$BOB_API_PORT,$WORK_DIR/bob/data/api-token")
if [ -z "${SECRET_KEY:-}" ]; then
  SERVER_FLAGS+=(--simulate-autonomi)
fi
node "$ROOT_DIR/scripts/dev-server.js" "${SERVER_FLAGS[@]}" > "$WORK_DIR/server.log" 2>&1 &
PIDS+=($!)
sleep 0.5

ALICE_URL="http://127.0.0.1:$HTTP_PORT/canvas.html?daemon=alice&name=Alice$GROUP_PARAM"
BOB_URL="http://127.0.0.1:$HTTP_PORT/canvas.html?daemon=bob&name=Bob$GROUP_PARAM"

cat <<EOF

========================================================================
 x0x Spatial Canvas — Two-Peer Local Testbed Ready!
========================================================================

 Open these two URLs side-by-side in your browser:

  Window 1 (Alice):
    $ALICE_URL

  Window 2 (Bob):
    $BOB_URL

 Verification Walkthrough:
  1. Group Join:      In Alice -> "Groups & Layers" -> Copy Invite ->
                      In Bob -> "Groups & Layers" -> Paste Invite & Join.
                      (Or re-run with --prejoin --with-archivist!)
  2. Live Sync:       Create cards, drag/resize, connect edges, and watch
                      live ephemeral cursors & CRDT sync across windows.
  3. Offline Merge:   Click "Online" -> Simulate Offline in Bob, edit a
                      card's body/status in Bob while editing its title/x
                      in Alice, then click "Reconnect" in Bob -> observe
                      deterministic field-level CRDT merge!
  4. Archive Export:  Click "Snapshot / Autonomi" -> Download Frozen
                      Read-Only HTML (opens standalone via file://!) or
                      publish directly / delegate via #pin-request.

 Logs: $WORK_DIR/{alice,bob}/daemon.log
 Press Ctrl+C to stop all daemons cleanly.
========================================================================
EOF

wait
