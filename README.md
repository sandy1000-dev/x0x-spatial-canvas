# x0x Spatial Canvas & War-Room

A local-first, multiplayer spatial canvas, Kanban board, and timeline workspace powered by **[x0x](https://github.com/saorsa-labs/x0x)** (post-quantum P2P networking over QUIC with NAT traversal, TreeKEM-encrypted group CRDT stores, gossip pub/sub, and SHA-256 verified direct file transfers) and **[Autonomi](https://autonomi.com)** (permanent, content-addressed `Data Map` archiving).

No build step or frontend bundler is required — [canvas.html](canvas.html) is a single self-contained HTML file.

---

## Architecture & Repository Layout

| Component | Path | Purpose |
|---|---|---|
| **Single-File Spatial Canvas** | `canvas.html` | Self-contained HTML5/CSS/JS workspace supporting **Live `x0xd` Mode**, **Mock-Daemon Multi-Tab P2P Mode**, **Offline Conflict/Merge Simulation**, and **Read-Only Archive Mode**. |
| **Delegated Archivist Node** | `archivist-agent.js` | Zero-dependency Node.js background worker that joins your x0x group, listens for `#pin-request` gossip & P2P transfers, uploads payloads via `ant file upload --public`, and writes `ant://<datamap>` pointers back onto the shared CRDT card/board. |
| **Local Dev & Autonomi Bridge** | `scripts/dev-server.js` | Loopback (`127.0.0.1`) static server for `x0xd` CORS compatibility, plus optional one-click `ant file cost`/`upload` Direct Wallet endpoints, `/api/stage-file` for `x0xd /files/send`, and `/api/transfer-file` for viewing accepted P2P files in-browser. |
| **Two-Peer Local Testbed** | `scripts/test-two-peers.sh` | Spins up two isolated local `x0xd` instances (`alice` & `bob`) + local server for side-by-side browser testing without touching `~/.x0x/`. |
| **Automated Test Suite** | `scripts/run-tests.mjs` | Runs all 16 tests (browser-only checks plus live tests against real `x0xd` daemons + `archivist-agent.js`) and prints a pass/fail summary. |
| **Use-Case Templates** | `templates/*.json` | Standalone JSON schemas for *Investigative & OSINT*, *Field Inspection & Site Audit*, and *Multi-Agent / Research War-Room* (also embedded inside `canvas.html`). |
| **Dummy OSINT Investigation Pack** | `demo-investigation/` | Fictional *"Operation Northstar"* maritime investigation pack (registry extract, wire ledger CSV, AIS log JSON, Manifest PDF, restricted witness notes, EXIF/GPS-tagged JPEG, PNG with `tEXt` metadata, and clean scan) ready to drag-and-drop onto cards. |

---

## Key Features

- **Infinite Spatial Canvas + Synchronized Kanban & Timeline Views:** Pan/zoom 2D canvas with draggable, resizable Markdown cards, directed/undirected labeled edges, and live toggleable Kanban and Timeline views backed by the exact same CRDT state.
- **Deterministic Field-Level CRDT Sync (`x0x` TreeKEM Group Stores):** Each canvas layer maps to an x0x group (`POST /groups`) and opens a deterministic group-scoped store (`POST /groups/:id/stores` with `{"name": "spatial-canvas-v1"}`). Cards (`card:<id>`), edges (`edge:<id>`), templates (`meta:template:<id>`), board metadata (`meta:board`), and snapshots (`snapshot:<id>`) merge deterministically per field using Lamport timestamps `(lamport, updatedAt, agentId)` — so simultaneous offline edits to different fields on the same card converge with zero data loss.
- **Ephemeral Multiplayer Presence & Cursors (`x0x` Gossip Pub/Sub):** Live cursor positions, card selection rings, peer avatars, and sync hints stream over `x0x.canvas.<groupId>.live` via WebSocket (`/ws?token=<session_token>`) and are never persisted to CRDTs.
- **Layered Trust & Compartmentalization:** Subscribe to a `Main / Public` group layer alongside one or more `🔒 Restricted / Private` overlay groups on the same canvas, with `👥N` shared vs `👤1` solo member badges and one-click card layer reassignment.
- **Heavy File Attachments, Client-Side EXIF Stripping & In-App Viewer:**
  - Drag-and-drop files onto any card (persisted in local IndexedDB `x0x_canvas_blobs_v1` so previews and send/pin actions survive page refreshes).
  - Built-in **client-side JPEG EXIF/GPS/XMP & PNG `tEXt` scanner** with one-click canvas **🛡 Strip EXIF & Attach Clean Image** before sharing or pinning.
  - **Direct P2P Transfer (`x0xd /files/send`):** One-click **📤 Send P2P** triggers an immediate **📥 Incoming P2P File** top banner and per-card **Accept** button on peers; once accepted, click **👁 View** (built-in lightbox for images, PDFs, Markdown, JSON, CSV, TXT) or **⬇ Save**.
  - **Autonomi Permanent Archiving:** Pin individual files or full frozen board snapshots via **🌐 Pin Wallet** (Direct Wallet) or **🤖 #pin-request** (Delegated Archivist).
- **Read-Only Archive Export:** Export a self-contained `*-archive.html` with embedded snapshot JSON that opens anywhere (even offline via `file://` with no `x0xd`) in interactive Read-Only Archive Mode.

---

## Quick Start

### Prerequisites

- **x0x daemon & CLI** (`x0xd` and `x0x` `>= 0.62.x`) — [saorsa-labs/x0x](https://github.com/saorsa-labs/x0x)
- **Node.js 20+** (for `archivist-agent.js` and `scripts/dev-server.js`; zero `npm install` required)
- **Autonomi CLI** (`ant >= 0.5.0`, optional — required only for live on-chain Autonomi uploads)

### Option 1: Side-by-Side Local Two-Peer Testbed

Launch two isolated local `x0xd` daemons (`Alice` on `:19711` and `Bob` on `:19712`) without modifying your real `~/.x0x/`:

```bash
# Clean start (manually test creating a group & pasting invite between windows)
./scripts/test-two-peers.sh

# Or pre-join Alice & Bob into one shared encrypted group AND start the Archivist node:
./scripts/test-two-peers.sh --prejoin --with-archivist
```

Open the two printed URLs side-by-side (`http://127.0.0.1:8787/canvas.html?daemon=alice...`; they carry no API token, see [Connecting without a token in the link](#connecting-without-a-token-in-the-link)) and drag files from `demo-investigation/` onto cards to test EXIF stripping, P2P file transfers, layered groups, offline conflict merging, and frozen HTML exports. See [demo-investigation/README-SCENARIO.md](demo-investigation/README-SCENARIO.md) for a guided 5-minute scenario.

---

## Cross-Machine Setup (Two Machines in Different Locations)

`x0xd` connects peers across different networks and NATs automatically over post-quantum QUIC using the global x0x bootstrap network — **no port forwarding, VPN, or central server required**.

### On Machine 1 (Host / Initiator)

1. Start the default `x0xd` daemon (joins the live `x0x.prod` gossip network):
   ```bash
   x0x start
   x0x health      # verify ok: true and peers > 0
   ```
2. Serve `canvas.html` locally on loopback:
   ```bash
   node scripts/dev-server.js --port 8787
   ```
   *(Add `--simulate-autonomi` for dry-run Data Maps, or export `SECRET_KEY="0x..."` for live Autonomi uploads.)*
3. Open `http://127.0.0.1:8787/canvas.html`. It connects to your local `x0xd` by itself: the dev server reads the daemon's `api-token` file, so there is nothing to paste. (Without the dev server, click the top-right status pill and enter `http://127.0.0.1:12700` and the token from `~/Library/Application Support/x0x/api-token` on macOS or `~/.local/share/x0x/api-token` on Linux.)
4. Click the top-right status pill to set your display name.
5. Open **🔐 Groups & Layers** → create a `private_secure` group → click **📋 Copy Invite** (`x0x://invite/...`). Send that signed invite token to Machine 2 (it contains no API token or private keys).

### On Machine 2 (Remote Location)

1. Clone this repository and start Machine 2's own local `x0xd` daemon:
   ```bash
   x0x start
   x0x health      # wait until peers > 0
   ```
2. Serve `canvas.html` locally on Machine 2:
   ```bash
   node scripts/dev-server.js --port 8787
   ```
3. Open `http://127.0.0.1:8787/canvas.html` (it connects to Machine 2's own `x0xd` by itself) → open **🔐 Groups & Layers** → paste the `x0x://invite/...` link from Machine 1 → click **🔗 Join Group & Sync CRDT**.
4. Both machines now share the TreeKEM-encrypted `👥2` group layer: cards, edges, live cursors, offline reconnect merges, and SHA-256 verified P2P file transfers sync directly between locations!

### Cross-Machine Connectivity Checks

If Machine 2 doesn't sync within a few seconds after joining:
```bash
x0x health                       # check peers & send_ready_peers > 0
x0x peers                        # verify connected gossip peers
x0x group list                   # confirm both machines show the same group_id
x0x diagnostics connectivity     # inspect NAT traversal / QUIC reachability
```

---

## Connecting without a token in the link

`scripts/dev-server.js` reads each daemon's `api-token` file and gives the token to its own canvas page (`GET /api/daemon`), so links never carry it:

- With no `--daemon` flags, it serves this machine's own `x0xd` as `default`: open `http://127.0.0.1:8787/canvas.html`.
- To serve other daemons, name each one, then open `canvas.html?daemon=<name>`:
  ```bash
  node scripts/dev-server.js --daemon alice=127.0.0.1:19711,/path/to/alice/api-token \
                             --daemon bob=127.0.0.1:19712,/path/to/bob/api-token
  ```

Only the dev server's own page gets a token. Other websites, pages allowed with `--allow-origin` (which may use the file bridge only), cross-site links and other host names are refused.

---

## Running the Delegated Archivist Node

Run `archivist-agent.js` on any machine in the group that holds an Autonomi wallet so collaborators without wallets can click **🤖 #pin-request**:

```bash
# Dry-run mode (generates simulated ant://<sha256> Data Maps without spending ANT)
node archivist-agent.js --group <group_id> --dry-run

# Live Autonomi wallet mode (never hardcode SECRET_KEY in files)
export SECRET_KEY="0x..."
node archivist-agent.js --invite "x0x://invite/..." --label "Team-Archivist"
```

Pass `--evm-network arbitrum-sepolia` (or set `ANT_EVM_NETWORK`) to target a testnet instead of `arbitrum-one`.

Gossip topics are open to anyone on the x0x network, so the Archivist only pays for requests it can attribute to a group member. Each request is identified by the daemon-reported `origin` of the gossip message, never by fields inside it. A request is refused when:
- the sender is not an active member of the watched group,
- the request claims a different `requesterAgentId` than the real sender,
- it arrived on another group's topic,
- it is larger than `--max-bytes` (default 50 MiB), or
- the member has exceeded `--max-pins-per-hour` (default 60).

Files sent by P2P transfer must come from the same member who asked for the pin, and must match the requested SHA-256.

Requests are not lost when the Archivist is offline. Gossip isn't stored, so the canvas keeps each request it sends until the Archivist answers. It sends the request again (with the same request ID) as soon as an Archivist for that layer comes online, and every 30 seconds while one is online but silent. File requests are kept across page reloads; snapshot requests only while the page stays open. The Archivist confirms each request as soon as it takes it on. It answers a repeat with the request's current status instead of uploading again, and remembers finished requests in its `--work-dir` across restarts. It also skips the upload when the attachment is already pinned with the same SHA-256. Members are told why a request was refused for size or rate limits, and the attachment then shows **failed** to everyone instead of "pending" forever; anyone can click **🤖 #pin-request** to try again. A request also fails after 6 unanswered sends to an online Archivist, or 20 minutes without a result once it was taken on. Requests from non-members still get no answer.

Snapshot pins are also refused if the snapshot lists a 🔒 restricted layer, has cards on a layer it does not list, or includes a layer whose group store marks it restricted. Current canvases already leave those out; this catches older or modified ones.

---

## Use-Case Templates & Custom Schema Builder

Switch presets anytime via the top-bar dropdown (persisted to `meta:board` in the group CRDT):

1. **🔍 Investigative & OSINT Board** (`templates/osint.json`) — *Entity*, *Evidence Document*, *Event/Timestamp*, *Hypothesis*; link labels (*Financial Link*, *Alias*, *Witnessed*); client-side EXIF/GPS inspection & canvas EXIF stripping.
2. **🏗️ Field Inspection & Site Audit** (`templates/field-audit.json`) — *Location/Zone*, *Defect/Issue*, *Checklist Item*, *Sign-Off*; statuses (*Open*, *In Review*, *Verified*); IndexedDB offline photo queue & flush.
3. **🤖 Multi-Agent / Research War-Room** (`templates/war-room.json`) — *Goal*, *Agent Task*, *Dataset/Artifact*, *Decision*; columns (*Backlog*, *Agent Running*, *Needs Review*, *Locked*) with one-click Claim/Lock and `x0x /task-lists` CRDT sync.
4. **⚙ Custom Template Builder:** Click **⚙ Schema** to customize card types, colors, statuses, edge labels, and custom fields visually or via raw JSON, and export/import `.json` templates.

---

## Automated Verification & Zero-Daemon Mock Mode

- Run every test with one command (needs Node 20+, Google Chrome and `x0xd` on your PATH; about 9 minutes):
  ```bash
  node scripts/run-tests.mjs
  ```
- Run only the browser tests, which need no `x0xd` (about a minute):
  ```bash
  node scripts/run-tests.mjs --quick
  ```
- Run only some tests by name, e.g. `node scripts/run-tests.mjs privacy gossip`. Each test can also be run on its own; see the usage line at the top of each file in `scripts/`.
- The runner prints one line per test and the output of any test that fails; full logs go to a temporary folder it names. Tests create their temporary files outside the repo and remove them when they finish.
- Open `canvas.html?mode=mock` in two browser tabs to test live multiplayer cursors, CRDT sync, and offline conflict merging without running `x0xd`.

## Security Notes

- No credentials, bearer tokens, or EVM private keys are hardcoded anywhere in this repository.
- The `x0xd` API token never needs to be in a link. A token in the address bar ends up in browser history (and synced history), screenshots and screen shares, so `scripts/dev-server.js` hands it to the canvas instead. See [Connecting without a token in the link](#connecting-without-a-token-in-the-link). Old `?token=` links still work, but the canvas removes the token from the address bar straight away and warns you; it is already in the browser's history by then, so remove that entry. If such a link was shared or synced, change the token: stop `x0xd`, delete its `api-token` file and start it again; it creates a new token and refuses the old one.
- `x0xd` durable API tokens entered in the UI live only in `sessionStorage` and are exchanged for short-lived `/auth/session` tokens before opening WebSockets (`/ws?token=<session_token>`).
- Keep `x0xd` and `scripts/dev-server.js` bound strictly to `127.0.0.1` loopback.
- `scripts/dev-server.js` only answers its own origin: requests with a foreign `Host` (DNS rebinding), a foreign `Origin`, or a cross-site `Sec-Fetch-Site` are refused, so other websites cannot spend your `SECRET_KEY` wallet or read received files. It serves only `canvas.html`, `templates/` and `demo-investigation/`. If you deliberately serve `canvas.html` from another origin and point it at the bridge with `?bridge=`, start the server with `--allow-origin http://host:port`.
- Live messages are encrypted. x0x gossip topics can be read by anyone on the network who knows a group ID, so presence, cursors, sync notices and Archivist pin requests/results are sealed with AES-256-GCM under a key kept in the group's own encrypted store (`meta:gossipkey:<id>`). Outsiders see only that a group is active, who is sending and how much. When a member leaves, the remaining canvases switch to a new key they never receive. Canvases from before this change still sync cards, but don't see live presence from updated ones; update everyone. The canvas must be opened from `http://127.0.0.1`, `localhost` or `file://` (WebCrypto is unavailable elsewhere); it never falls back to sending plaintext.
- 🔒 Restricted layers stay out of snapshots. Autonomi uploads (direct wallet or Archivist) are public and permanent, so they never include restricted layers, or edges that point into them. Local JSON/HTML downloads leave them out too unless you tick **Include 🔒 restricted layers**. Frozen HTML archives are built from the page as it loaded, never from what happens to be on screen.
- Snapshots and archives name nobody. Everyone appears as "Member N", layers as "layer-N" and cards as "card-N"; agent IDs, display names, the group ID and x0x transfer IDs are left out, so an archive can't be used to find the group or its members. This always applies to Autonomi uploads. Local downloads can opt in with **Include names and agent IDs**. Text people typed into cards (including the "Claimed By" field the Claim button fills in) is kept as written. The Archivist receives the real group IDs separately, in the encrypted request, so it can still refuse restricted layers in groups it watches.
- A layer's restricted role is remembered on your machine and written as a `meta:layer` marker into that group's own store, so every member sees it, including people who joined with the default role. The marker is one-way: use **🔒 Restrict** in the groups dialog to mark an existing layer, and note it cannot be undone.
- Layers can't touch each other's cards. Each layer's copy of a card is merged only with records from that layer's own store, so content never crosses layers. A card can leave a layer only by a move made by a member of that layer: moving writes a `move:<card>` record beside the card, and peers accept it only if the daemon-verified writer belongs to the layer the card left. New card IDs name the layer they were created in, so a forged copy elsewhere is ignored whatever date it carries. A move's tombstone erases the card's old content from the layer it left. Cards created before this change don't name their layer; for them, a forged copy dated before the real one can still change what members of both layers see, though never what the real layer holds.
- Edit clocks can't run more than 10 minutes ahead of real time; a record that does is held back until time catches up, and impossible values are refused. A member can no longer freeze a card with a huge clock: any later edit wins.
- Everything a peer writes (cards, templates, edges, presence) is treated as untrusted: the UI never puts peer data into inline event handlers or CSS, and the file viewer forces safe content types for peer-supplied files.
