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
    dryRun: false,
    maxBytes: 50 * 1024 * 1024,
    maxPinsPerHour: 60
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
    else if (a === "--max-bytes") args.maxBytes = Math.max(1, Number(argv[++i]) || args.maxBytes);
    else if (a === "--max-pins-per-hour") args.maxPinsPerHour = Math.max(1, Number(argv[++i]) || args.maxPinsPerHour);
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
  --max-bytes <n>        Largest payload the Archivist will pay to pin (default: 52428800 = 50 MiB)
  --max-pins-per-hour <n> Per-member pin request limit (default: 60)

Pin requests are only honoured from active members of the watched group(s), identified by
the daemon-verified gossip origin (never by fields inside the request).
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
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000) // a frozen daemon must not stall the pin loop forever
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
  storeKeys(storeId) { return this.req("GET", `/stores/${encodeURIComponent(storeId)}/keys`); }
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

/* ---------- Gossip encryption (same format as canvas.html) ----------
 * Gossip topics can be read by anyone on the x0x network, so every message is sealed with
 * AES-256-GCM under a key kept in the group's MLS-encrypted store at `meta:gossipkey:<kid>`.
 * Send with the highest generation (then kid); accept any key in the store; the topic is bound
 * in as additional data. Plaintext is never sent. */
const GOSSIP_KEY_PREFIX = "meta:gossipkey:";
const GOSSIP_MAX_GEN = 1e6;

class GossipKeyring {
  constructor(client, trackedGroups, agentId) {
    this.client = client;
    this.groups = trackedGroups;
    this.agentId = agentId;
    this.rings = new Map(); // gid -> Map(kid -> { kid, gen, raw })
    this.loadedAt = new Map();
  }
  static gidOf(topic) { return /^x0x\.canvas\.(.+)\.(live|pin)$/.exec(String(topic || ""))?.[1] || null; }
  static parse(key, val) {
    const kid = key.slice(GOSSIP_KEY_PREFIX.length);
    if (!/^[0-9a-f]{16,64}$/.test(kid) || !val || val.kid !== kid || typeof val.key !== "string") return null;
    const gen = Number(val.gen);
    if (!Number.isInteger(gen) || gen < 1 || gen > GOSSIP_MAX_GEN) return null;
    const raw = Buffer.from(val.key, "base64");
    return raw.length === 32 ? { kid, gen, raw } : null;
  }
  ring(gid) {
    if (!this.rings.has(gid)) this.rings.set(gid, new Map());
    return this.rings.get(gid);
  }
  async load(gid) {
    const grp = this.groups.get(gid);
    if (!grp) return;
    this.loadedAt.set(gid, Date.now());
    const ring = this.ring(gid);
    const res = await this.client.storeKeys(grp.storeId);
    for (const item of (res.keys || [])) {
      const key = String(item.key || "");
      if (!key.startsWith(GOSSIP_KEY_PREFIX) || ring.has(key.slice(GOSSIP_KEY_PREFIX.length))) continue;
      try {
        const got = await this.client.storeGet(grp.storeId, key);
        const rec = GossipKeyring.parse(key, JSON.parse(Buffer.from(got.value, "base64").toString("utf8")));
        if (rec) ring.set(rec.kid, rec);
      } catch {}
    }
  }
  current(gid) {
    let best = null;
    for (const r of this.ring(gid).values()) if (!best || r.gen > best.gen || (r.gen === best.gen && r.kid > best.kid)) best = r;
    return best;
  }
  // Only when the group has no key at all (no canvas has connected yet); canvases handle rotation.
  async ensure(gid) {
    if (this.current(gid)) return this.current(gid);
    await this.load(gid).catch(() => {});
    if (this.current(gid)) return this.current(gid);
    const grp = this.groups.get(gid);
    if (!grp) return null;
    const rec = { kid: crypto.randomBytes(12).toString("hex"), gen: 1, raw: crypto.randomBytes(32) };
    await this.client.storePut(grp.storeId, GOSSIP_KEY_PREFIX + rec.kid, {
      kid: rec.kid, gen: rec.gen, key: rec.raw.toString("base64"), createdBy: this.agentId, createdAt: Date.now()
    });
    this.ring(gid).set(rec.kid, rec);
    return rec;
  }
  async seal(topic, obj) {
    const gid = GossipKeyring.gidOf(topic);
    const rec = gid && await this.ensure(gid);
    if (!rec) throw new Error(`no gossip key for ${topic}; not sending plaintext`);
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", rec.raw, iv);
    c.setAAD(Buffer.from(topic, "utf8"));
    const ct = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final(), c.getAuthTag()]);
    return { x0xenc: 1, kid: rec.kid, iv: iv.toString("base64"), ct: ct.toString("base64") };
  }
  // Returns the plaintext message, or null if it can't be authenticated with a key of this group.
  async open(topic, env) {
    const gid = GossipKeyring.gidOf(topic);
    if (!gid || env?.x0xenc !== 1) return null;
    const kid = String(env.kid || "");
    let rec = this.ring(gid).get(kid);
    if (!rec && Date.now() - (this.loadedAt.get(gid) || 0) > 2000) {
      await this.load(gid).catch(() => {});
      rec = this.ring(gid).get(kid);
    }
    if (!rec) return null;
    try {
      const buf = Buffer.from(String(env.ct), "base64");
      if (buf.length < 16) return null;
      const d = crypto.createDecipheriv("aes-256-gcm", rec.raw, Buffer.from(String(env.iv), "base64"));
      d.setAAD(Buffer.from(topic, "utf8"));
      d.setAuthTag(buf.subarray(buf.length - 16));
      return JSON.parse(Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString("utf8"));
    } catch { return null; }
  }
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

  // Every publish from here on is sealed with the group's gossip key.
  const gossip = new GossipKeyring(client, trackedGroups, agentId);
  const publishPlain = client.publish.bind(client);
  client.publish = async (topic, obj) => publishPlain(topic, await gossip.seal(topic, obj));
  for (const gid of trackedGroups.keys()) {
    await gossip.ensure(gid).catch(e => console.warn(`[archivist] Gossip key for ${gid.slice(0, 12)}… unavailable: ${e.message}`));
  }

  // requestId -> the last pin_result we sent for it. Canvases send a request again until they hear
  // an answer, so a repeat gets the current status again instead of a second (paid) upload.
  // Finished requests are kept on disk, so a restart doesn't upload them twice either.
  const requestState = new Map();
  const resultsFile = path.join(args.workDir, `pin-results-${agentId.slice(0, 16)}.json`);
  try {
    for (const r of JSON.parse(fs.readFileSync(resultsFile, "utf8"))) if (r?.requestId) requestState.set(r.requestId, r);
  } catch {}
  function saveFinishedResults() {
    const done = Array.from(requestState.values()).filter(r => r.status === "pinned" || r.status === "error").slice(-1000);
    try { fs.writeFileSync(resultsFile, JSON.stringify(done)); } catch (e) { console.warn(`[archivist] Could not save ${resultsFile}: ${e.message}`); }
  }
  async function reply(req, result) {
    const msg = { kind: "pin_result", requestId: req.requestId, filename: req.filename, ...result, agentId };
    requestState.set(req.requestId, msg);
    if (msg.status === "pinned" || msg.status === "error") saveFinishedResults();
    await client.publish(`x0x.canvas.${req.groupId}.live`, msg).catch(() => {});
  }
  const pendingTransferPins = new Map(); // transferId -> { req, origin }
  const pinHistory = new Map();          // origin agentId -> [timestamps] for rate limiting
  const memberRefreshAt = new Map();     // groupId -> last on-demand refresh (ms)

  const transferSender = (tx) => tx?.remote_agent_id || tx?.sender || tx?.peer_id || tx?.agent_id || null;

  async function isActiveMember(groupId, agentId) {
    const grp = trackedGroups.get(groupId);
    if (!grp || !agentId) return false;
    if (grp.members.has(agentId)) return true;
    // Someone may have joined since the last 4s refresh: re-check, at most every 3s per group.
    if (Date.now() - (memberRefreshAt.get(groupId) || 0) < 3000) return false;
    memberRefreshAt.set(groupId, Date.now());
    try {
      const mRes = await client.groupMembers(groupId);
      grp.members = new Set((mRes.members || []).filter(m => m.state === "active").map(m => m.agent_id));
    } catch {}
    return grp.members.has(agentId);
  }

  function withinRateLimit(origin) {
    const now = Date.now();
    const recent = (pinHistory.get(origin) || []).filter(t => now - t < 3_600_000);
    if (recent.length >= args.maxPinsPerHour) { pinHistory.set(origin, recent); return false; }
    recent.push(now);
    pinHistory.set(origin, recent);
    return true;
  }

  /**
   * Authorise the sender of a #pin-request before any work is done. `origin` is the publisher agent ID that
   * x0xd reports on the gossip frame; fields inside the request (requesterAgentId, groupId, ...)
   * are claims by the sender and are only accepted when they agree with the verified facts.
   * Returns an error string to refuse, or null to accept. A refusal here gets no answer: the
   * sender is not (verifiably) a member, so it should learn nothing.
   */
  async function authorisePinRequest(req, origin, topic) {
    if (!origin) return "gossip frame carried no verified origin";
    const m = /^x0x\.canvas\.(.+)\.pin$/.exec(String(topic || ""));
    if (!m || m[1] !== req.groupId) return `topic ${topic} does not match request groupId`;
    if (!trackedGroups.has(req.groupId)) return "group is not watched by this Archivist";
    if (req.requesterAgentId && req.requesterAgentId !== origin) {
      return `requesterAgentId ${String(req.requesterAgentId).slice(0, 10)}… does not match verified origin ${origin.slice(0, 10)}…`;
    }
    if (!(await isActiveMember(req.groupId, origin))) return `origin ${origin.slice(0, 10)}… is not an active member of the group`;
    return null;
  }

  /**
   * Checks on a request from a verified member. Unlike the checks above, the requester is told
   * why (so the canvas can show it instead of waiting). Returns an error string, or null.
   */
  function pinRequestLimits(req, origin) {
    const declared = Number(req.size);
    if (Number.isFinite(declared) && declared > args.maxBytes) return `declared size ${declared} exceeds --max-bytes ${args.maxBytes}`;
    if (req.inlineBase64 && typeof req.inlineBase64 === "string" && req.inlineBase64.length * 0.75 > args.maxBytes + 4) {
      return `inline payload exceeds --max-bytes ${args.maxBytes}`;
    }
    if (!withinRateLimit(origin)) return `rate limit exceeded (${args.maxPinsPerHour} pins/hour)`;
    return null;
  }

  // Is this group marked restricted in its own store (the canvas's `meta:layer` marker)?
  async function isRestrictedGroup(gid) {
    const grp = trackedGroups.get(gid);
    if (!grp) return false;
    try {
      const got = await client.storeGet(grp.storeId, "meta:layer");
      if (!got?.value) return false;
      return JSON.parse(Buffer.from(got.value, "base64").toString("utf8"))?.restricted === true;
    } catch { return false; }
  }

  // Autonomi uploads are public and permanent, so a snapshot must not carry restricted layers.
  // Current canvases leave them out; this refuses snapshots from older or modified ones.
  // Current canvases send anonymous snapshots ("layer-1", ...) plus a `layerMap` back to the real
  // group IDs in the (encrypted) request, so the restricted-marker check still sees the real groups.
  async function snapshotPrivacyRefusal(buf, layerMap = null) {
    let snap;
    try { snap = JSON.parse(buf.toString("utf8")); } catch { return "snapshot is not valid JSON"; }
    if (!snap || typeof snap !== "object") return "snapshot is not a JSON object";
    const layers = Array.isArray(snap.layers) ? snap.layers : [];
    const restricted = layers.filter(l => l?.role === "restricted");
    if (restricted.length) return `snapshot includes restricted layer(s): ${restricted.map(l => String(l.name || l.groupId)).join(", ")}`;
    const allowed = new Set(layers.map(l => l?.groupId).filter(Boolean));
    const cards = Array.isArray(snap.cards) ? snap.cards : [];
    const stray = cards.filter(c => !allowed.has(c?.layerId));
    if (stray.length) return `snapshot has ${stray.length} card(s) on layers it does not list`;
    const realGroup = id => (layerMap && typeof layerMap === "object" && typeof layerMap[id] === "string" ? layerMap[id] : id);
    for (const id of allowed) {
      const gid = realGroup(id);
      if (await isRestrictedGroup(gid)) return `layer ${String(id).slice(0, 10)}… is marked restricted in its group store`;
    }
    return null;
  }

  async function processPinRequest(req, origin, { resumed = false } = {}) {
    if (!req || req.tag !== "#pin-request" || !req.requestId) return;
    const grp = trackedGroups.get(req.groupId);
    if (!grp) return;
    if (!resumed) {
      // Mark immediately (the ack is the mark) so a repeat can't start a second (paid) upload.
      if (requestState.has(req.requestId)) return;
      await reply(req, { status: "received" });
    }
    try {
      await pinRequestJob(req, origin, grp);
    } catch (err) {
      console.error(`[archivist] Failed to pin ${req.filename}: ${err.message}`);
      await reply(req, { status: "error", error: err.message });
    }
  }

  // Is this attachment already pinned with these exact bytes? Then there is nothing to upload.
  async function existingPin(grp, req) {
    if (!req.cardId || !req.attachmentId || !req.sha256) return null;
    try {
      const got = await client.storeGet(grp.storeId, `card:${req.cardId}`);
      const card = JSON.parse(Buffer.from(got.value, "base64").toString("utf8"));
      const att = (card.attachments || []).find(a => a.id === req.attachmentId && !a.removed);
      return att?.dataMap && String(att.sha256 || "").toLowerCase() === String(req.sha256).toLowerCase() ? att.dataMap : null;
    } catch { return null; }
  }

  async function pinRequestJob(req, origin, grp) {
    console.log(`[archivist] Received #pin-request ${req.requestId} for "${req.filename}" from ${req.requesterName || "?"} (${origin.slice(0, 10)}…)`);

    const already = !req.isSnapshot && await existingPin(grp, req);
    if (already) {
      console.log(`[archivist] "${req.filename}" is already pinned (${already}); not uploading again`);
      await reply(req, { status: "pinned", cardId: req.cardId, attachmentId: req.attachmentId, dataMap: already });
      return;
    }

    // Resolve file bytes either from inlineBase64 or completed P2P file transfer
    let localFile = null;
    if (req.inlineBase64) {
      const safeName = path.basename(req.filename || `${req.requestId}.bin`).replace(/[^a-zA-Z0-9._-]/g, "_");
      localFile = path.join(args.workDir, `${req.requestId}-${safeName}`);
      const buf = Buffer.from(req.inlineBase64, "base64");
      if (buf.length > args.maxBytes) throw new Error(`Inline payload ${buf.length} bytes exceeds --max-bytes`);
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
        pendingTransferPins.set(req.transferId, { req, origin });
        console.log(`[archivist] Waiting for P2P transfer ${req.transferId} to complete...`);
        return;
      }
      // The transfer must come from the same verified member who asked for the pin.
      const sender = transferSender(tx);
      if (sender && sender !== origin) {
        throw new Error(`Transfer ${req.transferId} was sent by ${String(sender).slice(0, 10)}…, not the requester`);
      }
      localFile = tx.output_path || tx.local_path || tx.path;
      if (!localFile || !fs.existsSync(localFile)) {
        throw new Error(`Completed transfer ${req.transferId} has no accessible local file path`);
      }
      const stat = fs.statSync(localFile);
      if (stat.size > args.maxBytes) throw new Error(`Transfer file ${stat.size} bytes exceeds --max-bytes`);
      if (req.sha256) {
        const actualHash = crypto.createHash("sha256").update(fs.readFileSync(localFile)).digest("hex");
        if (actualHash !== String(req.sha256).toLowerCase()) {
          throw new Error(`SHA-256 mismatch on transferred file (expected ${req.sha256}, got ${actualHash})`);
        }
      }
    } else {
      throw new Error("Pin request has neither inlineBase64 nor transferId");
    }

    const liveTopic = `x0x.canvas.${req.groupId}.live`;

    if (req.isSnapshot) {
      const refusal = await snapshotPrivacyRefusal(fs.readFileSync(localFile), req.layerMap);
      if (refusal) {
        console.warn(`[archivist] Refused snapshot ${String(req.requestId).slice(0, 40)}: ${refusal}`);
        if (req.inlineBase64) fs.rmSync(localFile, { force: true });
        await reply(req, { status: "error", error: `Refused: ${refusal}` });
        return;
      }
    }

    await reply(req, { status: "uploading" });

    {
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
        await reply(req, { status: "pinned", snapshotId: snapId, dataMap: uploaded.dataMap });
      } else if (req.cardId && req.attachmentId) {
        const key = `card:${req.cardId}`;
        const pinnedAt = Date.now();
        const hasPin = (card) => (card.attachments || []).some(a => a.id === req.attachmentId && a.dataMap === uploaded.dataMap);
        // The x0x store keeps only the last write of a key. Our read-modify-write only touches this
        // one attachment (no card fields or clocks), and canvases write back merges that include
        // it — but a concurrent write could still replace ours before anyone read it. So re-read
        // after writing and re-apply the pin until it sticks.
        for (let attempt = 1; attempt <= 5; attempt++) {
          const got = await client.storeGet(grp.storeId, key);
          const card = JSON.parse(Buffer.from(got.value, "base64").toString("utf8"));
          if (attempt > 1 && hasPin(card)) break;
          card.attachments = Array.isArray(card.attachments) ? card.attachments : [];
          let att = card.attachments.find(a => a.id === req.attachmentId);
          if (!att) {
            att = { id: req.attachmentId, name: req.filename, size: req.size, sha256: uploaded.sha256, mime: req.mime };
            card.attachments.push(att);
          }
          att.dataMap = uploaded.dataMap;
          att.pinStatus = uploaded.simulated ? "simulated" : "pinned";
          att.pinnedBy = args.label;
          att.updatedAt = Math.max(pinnedAt, Number(att.updatedAt) || 0);
          await client.storePut(grp.storeId, key, card);
          await client.publish(liveTopic, { kind: "sync_hint", agentId, key }).catch(() => {});
          await new Promise(r => setTimeout(r, 2500));
          const check = JSON.parse(Buffer.from((await client.storeGet(grp.storeId, key)).value, "base64").toString("utf8"));
          if (hasPin(check)) break;
          console.warn(`[archivist] Pin for ${req.attachmentId} was overwritten by a concurrent write — re-applying (attempt ${attempt})`);
        }
        await reply(req, { status: "pinned", cardId: req.cardId, attachmentId: req.attachmentId, dataMap: uploaded.dataMap });
      } else {
        throw new Error("Pin request names neither a snapshot nor a card attachment");
      }
    }
  }

  // Connect WebSocket for live #pin-request listening
  // Keep the pin-request socket alive: retry with backoff (1s ... 30s) for as long as it takes,
  // including when x0xd is down and the session request itself fails, and treat 40s without any
  // frame (x0xd answers every ping) as a dead connection.
  let currentWs = null;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let lastFrameAt = 0;
  function scheduleReconnect(reason) {
    if (reconnectTimer) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(reconnectAttempts, 5)) * (0.75 + Math.random() * 0.5);
    reconnectAttempts++;
    console.warn(`[archivist] WebSocket ${reason} — reconnecting in ${Math.round(delay / 1000)}s (attempt ${reconnectAttempts})`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWS().catch(e => { console.error(`[archivist] WS reconnect failed: ${e.message}`); scheduleReconnect("still unavailable"); });
    }, delay);
  }

  async function connectWS() {
    const sess = await client.createSession();
    const wsUrl = api.replace(/^http/, "ws") + `/ws?token=${encodeURIComponent(sess.session_token)}`;
    const ws = new WebSocket(wsUrl);
    currentWs = ws;
    let ping = null;
    const openTimer = setTimeout(() => { if (ws.readyState === WebSocket.CONNECTING) ws.close(); }, 10000);
    ws.addEventListener("open", () => {
      clearTimeout(openTimer);
      reconnectAttempts = 0;
      lastFrameAt = Date.now();
      ping = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - lastFrameAt > 40000) { console.warn("[archivist] No frames from x0xd for 40s — dropping connection"); ws.close(); return; }
        ws.send(JSON.stringify({ type: "ping" }));
      }, 15000);
      const topics = [];
      for (const gid of trackedGroups.keys()) topics.push(`x0x.canvas.${gid}.pin`);
      ws.send(JSON.stringify({ type: "subscribe", topics }));
      console.log(`[archivist] Subscribed via WebSocket to ${topics.length} pin topic(s).`);
    });
    ws.addEventListener("message", async (ev) => {
      lastFrameAt = Date.now();
      try {
        const frame = JSON.parse(String(ev.data));
        const rawPayload = frame.payload || frame.data?.payload;
        if (!rawPayload) return;
        const topic = frame.topic || frame.data?.topic;
        let payload = JSON.parse(Buffer.from(rawPayload, "base64").toString("utf8"));
        // Sealed messages must open with one of this group's keys. Plaintext comes from canvases
        // that predate gossip encryption; it still passes every membership check below.
        if (payload && payload.x0xenc !== undefined) payload = await gossip.open(topic, payload);
        if (payload && (payload.tag === "#pin-request" || payload.kind === "pin_request")) {
          // `origin` is set by x0xd to the publisher's agent ID; anyone on the gossip network can
          // publish to this topic, so it is the only trustworthy identity on the message.
          const origin = frame.origin || frame.data?.origin || null;
          const refusal = await authorisePinRequest(payload, origin, topic);
          if (refusal) {
            console.warn(`[archivist] Refused #pin-request ${String(payload.requestId || "?").slice(0, 40)}: ${refusal}`);
            return;
          }
          if (!payload.requestId || typeof payload.requestId !== "string") return;
          // A request we already know (the canvas didn't hear us): answer with where it stands.
          const known = requestState.get(payload.requestId);
          if (known) {
            await client.publish(`x0x.canvas.${payload.groupId}.live`, known).catch(() => {});
            return;
          }
          const limit = pinRequestLimits(payload, origin);
          if (limit) {
            console.warn(`[archivist] Refused #pin-request ${payload.requestId.slice(0, 40)}: ${limit}`);
            await reply(payload, { status: "error", error: `Refused: ${limit}` });
            return;
          }
          await processPinRequest(payload, origin);
        }
      } catch (err) {
        console.error(`[archivist] Gossip handler error: ${err.message}`);
      }
    });
    ws.addEventListener("close", () => {
      clearTimeout(openTimer);
      if (ping) clearInterval(ping);
      if (currentWs !== ws) return;
      currentWs = null;
      scheduleReconnect("closed");
    });
  }

  await connectWS().catch(e => scheduleReconnect(`failed to open (${e.message})`));

  // Presence heartbeat + incoming file transfer watcher
  setInterval(async () => {
    for (const [gid, grp] of trackedGroups.entries()) {
      await gossip.load(gid).catch(() => {}); // pick up rotated keys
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
        const sender = transferSender(tx);
        if ((dir === "receiving" || dir === "incoming") && state === "pending") {
          const isMember = Array.from(trackedGroups.values()).some(g => g.members.has(sender));
          const size = Number(tx.total_size ?? tx.size ?? 0);
          if (isMember && size > args.maxBytes) {
            console.warn(`[archivist] Not accepting transfer ${tid}: ${size} bytes exceeds --max-bytes`);
          } else if (isMember) {
            console.log(`[archivist] Auto-accepting P2P file transfer ${tid} from group member ${sender?.slice(0, 10)}…`);
            await client.acceptTransfer(tid).catch(() => {});
          }
        }
        if ((state === "complete" || state === "completed") && pendingTransferPins.has(tid)) {
          const { req, origin } = pendingTransferPins.get(tid);
          pendingTransferPins.delete(tid);
          processPinRequest(req, origin, { resumed: true }).catch(e => console.error("[archivist] Transfer pin error:", e.message));
        }
      }
    } catch {}
  }, 4000);
}

main().catch((err) => {
  console.error("[archivist] Fatal:", err.message);
  process.exit(1);
});
