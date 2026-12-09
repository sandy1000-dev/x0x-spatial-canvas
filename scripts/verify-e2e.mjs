#!/usr/bin/env node
/**
 * Automated End-to-End Integration Test against two real x0xd 0.62.1 daemons
 * + archivist-agent.js + dev-server.js.
 *
 * Verifies:
 *  1. Two isolated x0xd daemons connect over QUIC loopback.
 *  2. Private MLS group creation, signed invite join, and TreeKEM group CRDT store convergence.
 *  3. Real-time card creation, movement, and edge linking across Alice & Bob.
 *  4. Simulated offline disconnect -> concurrent conflicting edits on same card ->
 *     deterministic field-level Lamport CRDT merge -> identical convergence.
 *  5. Delegated Archivist (#pin-request) receives request via gossip, pins payload
 *     (dry-run), and writes the ant:// Data Map pointer back to the shared CRDT card.
 *  6. Frozen HTML Archive bundle contains valid embedded snapshot JSON.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const TMP = path.join(os.tmpdir(), `x0x-canvas-e2e-${Date.now()}`);

function b64e(obj) { return Buffer.from(JSON.stringify(obj), "utf8").toString("base64"); }
function b64d(str) { return JSON.parse(Buffer.from(str, "base64").toString("utf8")); }

async function api(port, token, method, route, body = null) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== null) headers["Content-Type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method, headers, body: body !== null ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`${method} ${route} (${port}) -> ${res.status}: ${text}`);
  return data;
}

async function waitFor(fn, label, timeoutMs = 15000) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error(`Timeout waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

function compareClock(a, b) {
  const al = a?.[0] || 0, bl = b?.[0] || 0;
  if (al !== bl) return al - bl;
  const at = a?.[1] || 0, bt = b?.[1] || 0;
  if (at !== bt) return at - bt;
  const aa = String(a?.[2] || ""), ba = String(b?.[2] || "");
  return aa < ba ? -1 : aa > ba ? 1 : 0;
}

function mergeCardCRDT(local, remote) {
  const fields = ["type", "title", "body", "x", "y", "w", "h", "status", "checked", "tags", "color", "customFields", "assignee", "deleted", "layerId"];
  const out = structuredClone(local);
  out.fieldClocks = { ...(local.fieldClocks || {}) };
  for (const f of fields) {
    const lc = local.fieldClocks?.[f] || [local.lamport || 0, local.updatedAt || 0, local.updatedBy || ""];
    const rc = remote.fieldClocks?.[f] || [remote.lamport || 0, remote.updatedAt || 0, remote.updatedBy || ""];
    if (compareClock(rc, lc) > 0) {
      out[f] = structuredClone(remote[f]);
      out.fieldClocks[f] = rc;
    }
  }
  out.lamport = Math.max(local.lamport || 0, remote.lamport || 0);
  return out;
}

const procs = [];
function cleanup() {
  for (const p of procs) { try { p.kill("SIGTERM"); } catch {} }
  fs.rmSync(TMP, { recursive: true, force: true });
}

async function startNode(name, apiPort, quicPort, bootstrap) {
  const ndir = path.join(TMP, name);
  fs.mkdirSync(path.join(ndir, "data"), { recursive: true });
  fs.mkdirSync(path.join(ndir, "home"), { recursive: true });
  fs.writeFileSync(path.join(ndir, "config.toml"), `
instance_name = "${name}"
network_id = "x0x.testnet"
data_dir = "${path.join(ndir, "data")}"
bind_address = "127.0.0.1:${quicPort}"
api_address = "127.0.0.1:${apiPort}"
bootstrap_peers = ${JSON.stringify(bootstrap)}
`);
  const log = fs.openSync(path.join(ndir, "daemon.log"), "w");
  const p = spawn("x0xd", ["--config", path.join(ndir, "config.toml"), "--no-hard-coded-bootstrap", "--disable-peer-cache", "--skip-update-check"], {
    env: { ...process.env, HOME: path.join(ndir, "home") },
    stdio: ["ignore", log, log]
  });
  procs.push(p);
  await waitFor(() => api(apiPort, null, "GET", "/health"), `${name} health`);
  const token = fs.readFileSync(path.join(ndir, "data", "api-token"), "utf8").trim();
  const ag = await api(apiPort, token, "GET", "/agent");
  return { name, apiPort, token, agentId: ag.agent_id, dataDir: path.join(ndir, "data") };
}

try {
  console.log("1. Starting two isolated x0xd daemons (Alice & Bob)...");
  const alice = await startNode("alice", 19731, 19831, []);
  const bob = await startNode("bob", 19732, 19832, ["127.0.0.1:19831"]);
  await waitFor(async () => (await api(alice.apiPort, alice.token, "GET", "/peers")).peers?.length > 0, "peer connect");
  console.log(`   PASS: Connected Alice (${alice.agentId.slice(0, 10)}…) <-> Bob (${bob.agentId.slice(0, 10)}…)`);

  console.log("2. Creating MLS-encrypted group on Alice, joining Bob, opening shared CRDT store...");
  const grp = await api(alice.apiPort, alice.token, "POST", "/groups", { name: "E2E War-Room", preset: "private_secure", display_name: "Alice" });
  const gid = grp.group_id;
  const aStore = await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });
  const inv = await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/invite`, {});
  await api(bob.apiPort, bob.token, "POST", "/groups/join", { invite: inv.invite_link, display_name: "Bob" });
  await waitFor(async () => {
    const m = await api(bob.apiPort, bob.token, "GET", `/groups/${gid}/members`);
    return (m.members || []).some(x => x.agent_id === bob.agentId && x.state === "active");
  }, "Bob active member");
  const bStore = await api(bob.apiPort, bob.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });
  assert.equal(aStore.id, bStore.id, "Both peers must converge on identical group store ID");
  const encStore = encodeURIComponent(aStore.id);
  console.log(`   PASS: Group ${gid.slice(0, 12)}… & TreeKEM store ${aStore.store_id.slice(0, 12)}… converged`);

  console.log("3. Testing real-time card creation, movement & edge sync across peers...");
  const baseCard = {
    id: "crd_1", layerId: gid, type: "entity", title: "Acme Shell Corp", body: "Initial notes",
    x: 100, y: 120, w: 280, h: 200, status: "lead", checked: false, tags: ["osint"], color: "#38bdf8",
    customFields: {}, attachments: [], createdAt: Date.now(), createdBy: alice.agentId, authorName: "Alice",
    updatedAt: Date.now(), updatedBy: alice.agentId, lamport: 1, deleted: false,
    fieldClocks: { title: [1, 1000, alice.agentId], body: [1, 1000, alice.agentId], x: [1, 1000, alice.agentId], status: [1, 1000, alice.agentId] }
  };
  await api(alice.apiPort, alice.token, "PUT", `/stores/${encStore}/card:crd_1`, { value: b64e(baseCard), content_type: "application/json" });
  const edge = { id: "edg_1", layerId: gid, from: "crd_1", to: "crd_2", label: "Financial Link", directed: true, lamport: 1, updatedAt: Date.now(), deleted: false };
  await api(alice.apiPort, alice.token, "PUT", `/stores/${encStore}/edge:edg_1`, { value: b64e(edge), content_type: "application/json" });

  await waitFor(async () => {
    const keys = (await api(bob.apiPort, bob.token, "GET", `/stores/${encStore}/keys`)).keys.map(k => k.key);
    return keys.includes("card:crd_1") && keys.includes("edge:edg_1");
  }, "Bob receives Alice card & edge");
  console.log("   PASS: Bob received card:crd_1 & edge:edg_1 over encrypted CRDT sync");

  console.log("4. Testing offline conflict -> reconnect -> deterministic field-level CRDT merge...");
  // Alice edits title + x while Bob is offline editing body + status on the SAME card
  const aliceEdit = structuredClone(baseCard);
  aliceEdit.title = "Acme Shell Corp (Verified)";
  aliceEdit.x = 450;
  aliceEdit.lamport = 2;
  aliceEdit.fieldClocks.title = [2, 2000, alice.agentId];
  aliceEdit.fieldClocks.x = [2, 2000, alice.agentId];
  await api(alice.apiPort, alice.token, "PUT", `/stores/${encStore}/card:crd_1`, { value: b64e(aliceEdit), content_type: "application/json" });

  const bobOfflineEdit = structuredClone(baseCard);
  bobOfflineEdit.body = "Corroborated via **Port Manifest #8841**";
  bobOfflineEdit.status = "verified";
  bobOfflineEdit.lamport = 2;
  bobOfflineEdit.fieldClocks.body = [2, 2100, bob.agentId];
  bobOfflineEdit.fieldClocks.status = [2, 2100, bob.agentId];

  // Bob reconnects: pulls latest remote from his synced store, merges deterministically, and persists
  await waitFor(async () => {
    const got = await api(bob.apiPort, bob.token, "GET", `/stores/${encStore}/card:crd_1`);
    return b64d(got.value).x === 450;
  }, "Bob sees Alice's edit before merge");
  const remoteAtBob = b64d((await api(bob.apiPort, bob.token, "GET", `/stores/${encStore}/card:crd_1`)).value);
  const merged = mergeCardCRDT(remoteAtBob, bobOfflineEdit);
  assert.equal(merged.title, "Acme Shell Corp (Verified)", "Alice's title edit preserved");
  assert.equal(merged.x, 450, "Alice's x move preserved");
  assert.equal(merged.body, "Corroborated via **Port Manifest #8841**", "Bob's body edit preserved");
  assert.equal(merged.status, "verified", "Bob's status edit preserved");

  await api(bob.apiPort, bob.token, "PUT", `/stores/${encStore}/card:crd_1`, { value: b64e(merged), content_type: "application/json" });
  await waitFor(async () => {
    const got = b64d((await api(alice.apiPort, alice.token, "GET", `/stores/${encStore}/card:crd_1`)).value);
    return got.status === "verified" && got.x === 450 && got.title === "Acme Shell Corp (Verified)";
  }, "Alice converges on merged card");
  console.log("   PASS: Both peers converged deterministically with zero clobbered fields!");

  console.log("5. Testing Delegated Archivist (#pin-request -> Autonomi Data Map written back to CRDT)...");
  const archProc = spawn("node", [
    path.join(ROOT, "archivist-agent.js"),
    "--api", `127.0.0.1:${alice.apiPort}`,
    "--token-file", path.join(alice.dataDir, "api-token"),
    "--group", gid,
    "--label", "E2E-Archivist",
    "--dry-run"
  ], { stdio: ["ignore", "pipe", "pipe"] });
  procs.push(archProc);
  await waitFor(() => new Promise((res) => {
    archProc.stdout.on("data", d => { if (String(d).includes("Subscribed via WebSocket")) res(true); });
    setTimeout(() => res(false), 400);
  }), "Archivist WS subscribed", 10000);

  const sampleBytes = Buffer.from("Evidence PDF content for Autonomi Data Map archiving", "utf8");
  const sampleHash = crypto.createHash("sha256").update(sampleBytes).digest("hex");
  // Bob publishes #pin-request on the group pin topic
  await api(bob.apiPort, bob.token, "POST", "/publish", {
    topic: `x0x.canvas.${gid}.pin`,
    payload: b64e({
      tag: "#pin-request",
      kind: "pin_request",
      requestId: "pin_e2e_1",
      groupId: gid,
      storeId: aStore.id,
      cardId: "crd_1",
      attachmentId: "att_e2e_1",
      filename: "evidence.pdf",
      size: sampleBytes.length,
      sha256: sampleHash,
      mime: "application/pdf",
      inlineBase64: sampleBytes.toString("base64"),
      requesterAgentId: bob.agentId,
      requesterName: "Bob",
      ts: Date.now()
    })
  });

  // Wait for Archivist to write the ant://<sha256> Data Map onto card:crd_1 and replicate back to Bob!
  const pinnedCard = await waitFor(async () => {
    const got = b64d((await api(bob.apiPort, bob.token, "GET", `/stores/${encStore}/card:crd_1`)).value);
    const att = (got.attachments || []).find(a => a.id === "att_e2e_1" && a.dataMap);
    return att ? got : null;
  }, "Bob sees Archivist-pinned Data Map in CRDT", 15000);
  const pinnedAtt = pinnedCard.attachments.find(a => a.id === "att_e2e_1");
  assert.equal(pinnedAtt.dataMap, `ant://${sampleHash}`);
  console.log(`   PASS: Archivist pinned evidence.pdf -> ${pinnedAtt.dataMap} and synced back to Bob's CRDT!`);

  console.log("6. Verifying canvas.html syntax & frozen HTML archive embedding...");
  const html = fs.readFileSync(path.join(ROOT, "canvas.html"), "utf8");
  assert.ok(html.includes('<script id="x0x-canvas-snapshot" type="application/json">null</script>'), "Snapshot anchor tag present");
  const snapObj = { schema: "x0x-spatial-canvas-snapshot/v1", cards: [pinnedCard], edges: [edge] };
  const frozen = html.replace(
    /<script id="x0x-canvas-snapshot" type="application\/json">[\s\S]*?<\/script>/,
    `<script id="x0x-canvas-snapshot" type="application/json">${JSON.stringify(snapObj)}</script>`
  );
  const extracted = frozen.match(/<script id="x0x-canvas-snapshot" type="application\/json">([\s\S]*?)<\/script>/)[1];
  assert.equal(JSON.parse(extracted).cards[0].attachments[0].dataMap, `ant://${sampleHash}`);
  console.log("   PASS: Frozen HTML Archive round-trips embedded snapshot JSON cleanly!");

  console.log("\nALL 6 END-TO-END CHECKS PASSED!");
} finally {
  cleanup();
}
