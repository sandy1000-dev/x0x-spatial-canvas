#!/usr/bin/env node
/**
 * x0x Spatial Canvas — Delegated Archivist Node (archivist-agent.js)
 *
 * Joins one or more x0x groups, watches for `#pin-request` gossip messages and
 * incoming x0x direct file transfers from group members, uploads payloads to
 * Autonomi using `ant file upload --public --json` (funded via SECRET_KEY env),
 * and writes the returned content-addressed `Data Map` (`ant://<hex>`) back to
 * the shared group CRDT store automatically.
 *
 * Zero external npm dependencies (requires Node.js 20+ with global fetch & WebSocket).
 *
 * Usage:
 *   SECRET_KEY=0x... node archivist-agent.js --api 127.0.0.1:12700 --group <group_id>
 *   node archivist-agent.js --api 127.0.0.1:19711 --token-file /path/to/api-token --invite "x0x://invite/..." --dry-run
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function parseArgs(argv) {
  const args = {
    api: null,
    name: null,
    tokenFile: null,
    group: null,
    invite: null,
    label: "Archivist",
    antBin: process.env.ANT_BIN || "ant",
    evmNetwork: process.env.ANT_EVM_NETWORK || "",
    workDir: path.join(os.tmpdir(), "x0x-archivist-staging"),
    dryRun: false
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--api") args.api = argv[++i];
    else if (a === "--name") args.name = argv[++i];
    else if (a === "--token-file") args.tokenFile = argv[++i];
    else if (a === "--group") args.group = argv[++i];
    else if (a === "--invite") args.invite = argv[++i];
    else if (a === "--label") args.label = argv[++i];
    else if (a === "--ant-bin") args.antBin = argv[++i];
    else if (a === "--evm-network") args.evmNetwork = argv[++i];
    else if (a === "--work-dir") args.workDir = argv[++i];
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--help" || a === "-h") {
      console.log(`
x0x Spatial Canvas Archivist Agent
Options:
  --api <host:port>      x0xd API address (default: auto-discovered from x0x data dir)
  --name <instance>      x0xd named instance to discover port/token from
  --token-file <path>    Path to api-token file (or set X0X_API_TOKEN env var)
  --group <group_id>     Target group ID (defaults to all groups the daemon belongs to)
  --invite <x0x://...>   Join a group via signed invite link before listening
  --label <name>         Display name announced to canvas peers (default: Archivist)
  --ant-bin <path>       Path to Autonomi CLI binary (default: ant)
  --evm-network <net>    Optional --evm-network flag passed to ant (e.g. arbitrum-one, arbitrum-sepolia, local)
  --dry-run              Simulate Autonomi Data Map generation without spending ANT
`);
      process.exit(0);
    }
  }
  return args;
}

function defaultDataDir(instanceName) {
  const suffix = instanceName ? `-${instanceName}` : "";
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", `x0x${suffix}`);
  }
  return path.join(os.homedir(), ".local", "share", `x0x${suffix}`);
}

function resolveConnection(args) {
  const dataDir = defaultDataDir(args.name);
  let api = args.api;
  if (!api) {
    const portFile = path.join(dataDir, "api.port");
    if (fs.existsSync(portFile)) api = fs.readFileSync(portFile, "utf8").trim();
    else api = "127.0.0.1:12700";
  }
  if (!api.startsWith("http://") && !api.startsWith("https://")) api = `http://${api}`;
  api = api.replace(/\/+$/, "");

  let token = process.env.X0X_API_TOKEN || "";
  if (!token && args.tokenFile && fs.existsSync(args.tokenFile)) {
    token = fs.readFileSync(args.tokenFile, "utf8").trim();
  }
  if (!token) {
    const tf = path.join(dataDir, "api-token");
    if (fs.existsSync(tf)) token = fs.readFileSync(tf, "utf8").trim();
  }
  if (!token) {
    throw new Error("Could not find x0xd API token. Set X0X_API_TOKEN or pass --token-file <path>.");
  }
  return { api, token };
}

class X0xClient {
  constructor(api, token) {
    this.api = api;
    this.token = token;
  }
  async req(method, route, body = null) {
    const headers = { Authorization: `Bearer ${this.token}` };
    if (body !== null) headers["Content-Type"] = "application/json";
    const res = await fetch(`${this.api}${route}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${data.error || text}`);
    return data;
  }
  agent() { return this.req("GET", "/agent"); }
  listGroups() { return this.req("GET", "/groups"); }
  joinGroup(invite, displayName) { return this.req("POST", "/groups/join", { invite, display_name: displayName }); }
  groupMembers(gid) { return this.req("GET", `/groups/${encodeURIComponent(gid)}/members`); }
  openGroupStore(gid, name = "spatial-canvas-v1") { return this.req("POST", `/groups/${encodeURIComponent(gid)}/stores`, { name }); }
  storeGet(storeId, key) { return this.req("GET", `/stores/${encodeURIComponent(storeId)}/${encodeURIComponent(key)}`); }
  storePut(storeId, key, obj) {
    return this.req("PUT", `/stores/${encodeURIComponent(storeId)}/${encodeURIComponent(key)}`, {
      value: Buffer.from(JSON.stringify(obj), "utf8").toString("base64"),
      content_type: "application/json"
    });
  }
  publish(topic, obj) {
    return this.req("POST", "/publish", {
      topic,
      payload: Buffer.from(JSON.stringify(obj), "utf8").toString("base64")
    });
  }
  listTransfers() { return this.req("GET", "/files/transfers"); }
  acceptTransfer(id) { return this.req("POST", `/files/accept/${encodeURIComponent(id)}`, {}); }
  createSession() { return this.req("POST", "/auth/session", {}); }
}

async function uploadToAutonomi(filePath, { antBin, evmNetwork, dryRun }) {
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");

  if (dryRun) {
    return {
      dataMap: `ant://${sha256}`,
      sha256,
      simulated: true,
      note: "Dry-run simulated Data Map (SHA-256 content digest; no ANT spent)"
    };
  }

  if (!process.env.SECRET_KEY) {
    throw new Error("Autonomi wallet SECRET_KEY environment variable is not set on Archivist node (pass --dry-run to simulate)");
  }

  const cliArgs = [];
  if (evmNetwork) cliArgs.push("--evm-network", evmNetwork);
  cliArgs.push("file", "upload", "--public", "--json", filePath);

  try {
    const { stdout, stderr } = await execFileAsync(antBin, cliArgs, {
      env: process.env,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 300_000
    });
    const combined = `${stdout}\n${stderr}`;
    let parsed = null;
    try { parsed = JSON.parse(stdout.trim()); } catch {}

    // Extract 64-hex Data Map address from JSON or text output
    const addr =
      parsed?.address ||
      parsed?.data_map ||
      parsed?.datamap ||
      parsed?.hex_address ||
      (combined.match(/\b([0-9a-fA-F]{64})\b/) || [])[1];

    if (!addr) {
      throw new Error(`Upload completed but could not parse Data Map address from ant output: ${combined.slice(0, 300)}`);
    }
    return {
      dataMap: addr.startsWith("ant://") ? addr : `ant://${addr}`,
      sha256,
      simulated: false,
      raw: parsed || combined.trim()
    };
  } catch (err) {
    const detail = err.stderr || err.stdout || err.message;
    if (/insufficient|balance|fund|gas/i.test(detail)) {
      throw new Error(`Autonomi wallet lacks funds (ANT/ETH): ${detail.trim().slice(0, 260)}`);
    }
    throw new Error(`ant file upload failed: ${String(detail).trim().slice(0, 260)}`);
  }
}

async function main() {
  const args = parseArgs(process.argv);
  fs.mkdirSync(args.workDir, { recursive: true });

  const { api, token } = resolveConnection(args);
  const client = new X0xClient(api, token);
  const ag = await client.agent();
  const agentId = ag.agent_id;

  console.log(`[archivist] Connected to x0xd at ${api}`);
  console.log(`[archivist] Agent ID: ${agentId}`);
  console.log(`[archivist] Mode: ${args.dryRun ? "DRY-RUN (simulated Data Maps)" : (process.env.SECRET_KEY ? "LIVE Autonomi Wallet" : "WARNING: SECRET_KEY unset")}`);

  // Optional invite join
  if (args.invite) {
    console.log(`[archivist] Joining group via invite...`);
    const joined = await client.joinGroup(args.invite, args.label);
    args.group = joined.group_id;
    console.log(`[archivist] Waiting for active membership in ${args.group}...`);
    for (let i = 0; i < 30; i++) {
      const m = await client.groupMembers(args.group);
      if ((m.members || []).some(x => x.agent_id === agentId && x.state === "active")) break;
      await new Promise(r => setTimeout(r, 500));
    }
  }

  // Open target group store(s)
  const trackedGroups = new Map(); // groupId -> { storeId, members: Set }
  const groupsRes = await client.listGroups();
  const groupList = (groupsRes.groups || []).filter(g => !args.group || (g.group_id || g.id) === args.group);
  if (groupList.length === 0) {
    console.error(`[archivist] No matching groups found on daemon. Create a group or pass --invite <x0x://invite/...>.`);
    process.exit(1);
  }

  for (const g of groupList) {
    const gid = g.group_id || g.id;
    const store = await client.openGroupStore(gid, "spatial-canvas-v1");
    const mRes = await client.groupMembers(gid);
    const memberSet = new Set((mRes.members || []).filter(m => m.state === "active").map(m => m.agent_id));
    trackedGroups.set(gid, { name: g.name || gid, storeId: store.id, members: memberSet });
    console.log(`[archivist] Watching group "${g.name}" (${gid.slice(0, 12)}…) -> store ${store.store_id.slice(0, 12)}…`);
  }

  const processedRequests = new Set();
  const pendingTransferPins = new Map(); // transferId -> pinReq

  async function processPinRequest(req) {
    if (!req || req.tag !== "#pin-request" || !req.requestId) return;
    if (processedRequests.has(req.requestId)) return;

    const grp = trackedGroups.get(req.groupId);
    if (!grp) return;

    console.log(`[archivist] Received #pin-request ${req.requestId} for "${req.filename}" from ${req.requesterName || req.requesterAgentId?.slice(0, 10)}`);

    // Resolve file bytes either from inlineBase64 or completed P2P file transfer
    let localFile = null;
    if (req.inlineBase64) {
      const safeName = path.basename(req.filename || `${req.requestId}.bin`).replace(/[^a-zA-Z0-9._-]/g, "_");
      localFile = path.join(args.workDir, `${req.requestId}-${safeName}`);
      const buf = Buffer.from(req.inlineBase64, "base64");
      const actualHash = crypto.createHash("sha256").update(buf).digest("hex");
      if (req.sha256 && actualHash !== req.sha256) {
        throw new Error(`SHA-256 mismatch on inline payload (expected ${req.sha256}, got ${actualHash})`);
      }
      fs.writeFileSync(localFile, buf);
    } else if (req.transferId) {
      const txList = await client.listTransfers();
      const tx = (txList.transfers || []).find(t => (t.transfer_id || t.id) === req.transferId);
      const st = String(tx?.status || tx?.state || "").toLowerCase();
      if (!tx || (st !== "complete" && st !== "completed")) {
        pendingTransferPins.set(req.transferId, req);
        console.log(`[archivist] Waiting for P2P transfer ${req.transferId} to complete...`);
        return;
      }
      localFile = tx.output_path || tx.local_path || tx.path;
      if (!localFile || !fs.existsSync(localFile)) {
        throw new Error(`Completed transfer ${req.transferId} has no accessible local file path`);
      }
    } else {
      throw new Error("Pin request has neither inlineBase64 nor transferId");
    }

    processedRequests.add(req.requestId);
    const liveTopic = `x0x.canvas.${req.groupId}.live`;

    await client.publish(liveTopic, {
      kind: "pin_result",
      requestId: req.requestId,
      status: "uploading",
      filename: req.filename,
      agentId
    }).catch(() => {});

    try {
      const uploaded = await uploadToAutonomi(localFile, {
        antBin: args.antBin,
        evmNetwork: args.evmNetwork,
        dryRun: args.dryRun
      });
      console.log(`[archivist] Pinned "${req.filename}" -> ${uploaded.dataMap} (${uploaded.simulated ? "dry-run" : "autonomi"})`);

      if (req.isSnapshot) {
        const snapId = `snap_${Date.now().toString(36)}`;
        const rec = {
          id: snapId,
          title: req.title || req.filename,
          dataMap: uploaded.dataMap,
          sha256: uploaded.sha256,
          cardCount: req.cardCount || 0,
          edgeCount: req.edgeCount || 0,
          publishedBy: `${req.requesterName || "Peer"} (via ${args.label})`,
          publishedAt: Date.now(),
          mode: uploaded.simulated ? "archivist-dry-run" : "archivist"
        };
        await client.storePut(grp.storeId, `snapshot:${snapId}`, rec);
        await client.publish(liveTopic, { kind: "sync_hint", agentId, key: `snapshot:${snapId}` });
        await client.publish(liveTopic, {
          kind: "pin_result", requestId: req.requestId, status: "pinned",
          snapshotId: snapId, filename: req.filename, dataMap: uploaded.dataMap, agentId
        });
      } else if (req.cardId && req.attachmentId) {
        const key = `card:${req.cardId}`;
        const got = await client.storeGet(grp.storeId, key);
        const card = JSON.parse(Buffer.from(got.value, "base64").toString("utf8"));
        card.attachments = card.attachments || [];
        let att = card.attachments.find(a => a.id === req.attachmentId);
        if (!att) {
          att = { id: req.attachmentId, name: req.filename, size: req.size, sha256: uploaded.sha256, mime: req.mime };
          card.attachments.push(att);
        }
        att.dataMap = uploaded.dataMap;
        att.pinStatus = uploaded.simulated ? "simulated" : "pinned";
        att.pinnedBy = args.label;
        att.updatedAt = Date.now();
        card.lamport = (card.lamport || 0) + 1;
        card.updatedAt = Date.now();
        card.updatedBy = agentId;
        await client.storePut(grp.storeId, key, card);
        await client.publish(liveTopic, { kind: "sync_hint", agentId, key, lamport: card.lamport });
        await client.publish(liveTopic, {
          kind: "pin_result", requestId: req.requestId, status: "pinned",
          cardId: req.cardId, attachmentId: req.attachmentId, filename: req.filename, dataMap: uploaded.dataMap, agentId
        });
      }
    } catch (err) {
      console.error(`[archivist] Failed to pin ${req.filename}: ${err.message}`);
      await client.publish(liveTopic, {
        kind: "pin_result",
        requestId: req.requestId,
        status: "error",
        filename: req.filename,
        error: err.message,
        agentId
      }).catch(() => {});
    }
  }

  // Connect WebSocket for live #pin-request listening
  async function connectWS() {
    const sess = await client.createSession();
    const wsUrl = api.replace(/^http/, "ws") + `/ws?token=${encodeURIComponent(sess.session_token)}`;
    const ws = new WebSocket(wsUrl);
    ws.addEventListener("open", () => {
      const topics = [];
      for (const gid of trackedGroups.keys()) topics.push(`x0x.canvas.${gid}.pin`);
      ws.send(JSON.stringify({ type: "subscribe", topics }));
      console.log(`[archivist] Subscribed via WebSocket to ${topics.length} pin topic(s).`);
    });
    ws.addEventListener("message", async (ev) => {
      try {
        const frame = JSON.parse(String(ev.data));
        const rawPayload = frame.payload || frame.data?.payload;
        if (!rawPayload) return;
        const payload = JSON.parse(Buffer.from(rawPayload, "base64").toString("utf8"));
        if (payload.tag === "#pin-request" || payload.kind === "pin_request") {
          await processPinRequest(payload);
        }
      } catch (err) {
        console.error(`[archivist] Gossip handler error: ${err.message}`);
      }
    });
    ws.addEventListener("close", () => {
      console.warn("[archivist] WebSocket closed — reconnecting in 3s...");
      setTimeout(() => connectWS().catch(e => console.error("[archivist] WS reconnect error:", e.message)), 3000);
    });
    const ping = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
      else clearInterval(ping);
    }, 18000);
  }

  await connectWS();

  // Presence heartbeat + incoming file transfer watcher
  setInterval(async () => {
    for (const [gid, grp] of trackedGroups.entries()) {
      client.publish(`x0x.canvas.${gid}.live`, {
        kind: "presence_ping",
        agentId,
        name: args.label,
        color: "#10b981",
        role: "archivist",
        ts: Date.now()
      }).catch(() => {});

      try {
        const mRes = await client.groupMembers(gid);
        grp.members = new Set((mRes.members || []).filter(m => m.state === "active").map(m => m.agent_id));
      } catch {}
    }

    // Auto-accept incoming P2P transfers from trusted group members & trigger pending pins
    try {
      const txRes = await client.listTransfers();
      for (const tx of (txRes.transfers || [])) {
        const tid = tx.transfer_id || tx.id;
        const state = String(tx.status || tx.state || "").toLowerCase();
        const dir = String(tx.direction || "").toLowerCase();
        const sender = tx.remote_agent_id || tx.sender || tx.peer_id || tx.agent_id;
        if ((dir === "receiving" || dir === "incoming") && state === "pending") {
          const isMember = Array.from(trackedGroups.values()).some(g => g.members.has(sender));
          if (isMember) {
            console.log(`[archivist] Auto-accepting P2P file transfer ${tid} from group member ${sender?.slice(0, 10)}…`);
            await client.acceptTransfer(tid).catch(() => {});
          }
        }
        if ((state === "complete" || state === "completed") && pendingTransferPins.has(tid)) {
          const req = pendingTransferPins.get(tid);
          pendingTransferPins.delete(tid);
          processPinRequest(req).catch(e => console.error("[archivist] Transfer pin error:", e.message));
        }
      }
    } catch {}
  }, 4000);
}

main().catch((err) => {
  console.error("[archivist] Fatal:", err.message);
  process.exit(1);
});
