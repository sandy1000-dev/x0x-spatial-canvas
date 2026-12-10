// Live E2E for fixes #3 (archivist authorisation), #4 (gossip identity) and #9 (layer move).
// Usage: node live-e2e.mjs <dir containing canvas.html, archivist-agent.js, scripts/dev-server.js> <portBase>
import { verdict, allTrue, cleanScan } from "./lib/verdict.mjs";
import os from "node:os"; import { fileURLToPath, pathToFileURL } from "node:url";
import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto"; import { spawn } from "node:child_process";
const ROOT = path.resolve(process.argv[2]);
const base = Number(process.argv[3] || 19760);
const SCR = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-e2e-"));
const procs = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const b64e = o => Buffer.from(JSON.stringify(o)).toString("base64");
const b64d = s => JSON.parse(Buffer.from(s, "base64").toString("utf8"));
async function api(port, token, method, route, body = null) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== null) headers["Content-Type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers, body: body !== null ? JSON.stringify(body) : undefined });
  const t = await res.text(); let d; try { d = JSON.parse(t); } catch { d = { raw: t }; }
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${t}`);
  return d;
}
async function waitFor(fn, label, ms = 25000) { const s = Date.now(); let e; while (Date.now() - s < ms) { try { const v = await fn(); if (v) return v; } catch (x) { e = x; } await sleep(300); } throw new Error("timeout: " + label + (e ? " " + e.message : "")); }
async function startNode(name, apiPort, quicPort, bootstrap) {
  const nd = path.join(TMP, name); fs.mkdirSync(path.join(nd, "data"), { recursive: true }); fs.mkdirSync(path.join(nd, "home"), { recursive: true });
  fs.writeFileSync(path.join(nd, "config.toml"), `instance_name = "${name}"\nnetwork_id = "x0x.testnet"\ndata_dir = "${path.join(nd, "data")}"\nbind_address = "127.0.0.1:${quicPort}"\napi_address = "127.0.0.1:${apiPort}"\nbootstrap_peers = ${JSON.stringify(bootstrap)}\n`);
  const log = fs.openSync(path.join(nd, "daemon.log"), "w");
  procs.push(spawn("x0xd", ["--config", path.join(nd, "config.toml"), "--no-hard-coded-bootstrap", "--disable-peer-cache", "--skip-update-check"], { env: { ...process.env, HOME: path.join(nd, "home") }, stdio: ["ignore", log, log] }));
  await waitFor(() => api(apiPort, null, "GET", "/health"), name + " health");
  const token = fs.readFileSync(path.join(nd, "data", "api-token"), "utf8").trim();
  return { name, apiPort, token, agentId: (await api(apiPort, token, "GET", "/agent")).agent_id, dataDir: path.join(nd, "data") };
}
const results = {};
const check = (k, v) => { results[k] = v; };
let chrome, ws;
try {
  const alice = await startNode("alice", base + 1, base + 101, []);
  const bob = await startNode("bob", base + 2, base + 102, [`127.0.0.1:${base + 101}`]);
  const carol = await startNode("carol", base + 3, base + 103, [`127.0.0.1:${base + 101}`]);
  await waitFor(async () => (await api(alice.apiPort, alice.token, "GET", "/peers")).peers?.length >= 2, "peers");
  const main = (await api(alice.apiPort, alice.token, "POST", "/groups", { name: "Shared Main", preset: "private_secure", display_name: "Alice" })).group_id;
  const aStore = await api(alice.apiPort, alice.token, "POST", `/groups/${main}/stores`, { name: "spatial-canvas-v1" });
  const inv = await api(alice.apiPort, alice.token, "POST", `/groups/${main}/invite`, {});
  await api(bob.apiPort, bob.token, "POST", "/groups/join", { invite: inv.invite_link, display_name: "Bob" });
  await waitFor(async () => (await api(bob.apiPort, bob.token, "GET", `/groups/${main}/members`)).members?.some(m => m.agent_id === bob.agentId && m.state === "active"), "bob active");
  await api(bob.apiPort, bob.token, "POST", `/groups/${main}/stores`, { name: "spatial-canvas-v1" });

  // Archivist on Alice's daemon (dry-run)
  const archLog = path.join(TMP, "archivist.log");
  const archFd = fs.openSync(archLog, "a");
  const arch = spawn("node", [path.join(ROOT, "archivist-agent.js"), "--api", `127.0.0.1:${alice.apiPort}`, "--token-file", path.join(alice.dataDir, "api-token"), "--group", main, "--label", "Archivist-Node", "--dry-run"], { stdio: ["ignore", archFd, archFd] });
  procs.push(arch);
  await waitFor(() => fs.readFileSync(archLog, "utf8").includes("Subscribed via WebSocket"), "archivist ready");

  // Carol subscribes so gossip routes exist for her publishes
  for (const t of ["live", "pin"]) {
    const s = await api(carol.apiPort, carol.token, "POST", "/auth/session", {});
    const w = new WebSocket(`ws://127.0.0.1:${carol.apiPort}/ws?token=${encodeURIComponent(s.session_token)}`);
    await new Promise(r => w.addEventListener("open", r)); w.send(JSON.stringify({ type: "subscribe", topics: [`x0x.canvas.${main}.${t}`] }));
  }

  // Dev server + Bob's canvas in headless Chrome
  const httpPort = base + 50;
  procs.push(spawn("node", [path.join(ROOT, "scripts", "dev-server.js"), "--port", String(httpPort), "--simulate-autonomi"], { stdio: "ignore" }));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${httpPort}/canvas.html`)).ok, "dev-server");
  const cdpPort = base + 60; const prof = path.join(TMP, "chrome");
  chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${prof}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
  procs.push(chrome);
  const wsUrl = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find(t => t.type === "page")?.webSocketDebuggerUrl, "chrome");
  ws = new WebSocket(wsUrl); await new Promise(r => ws.addEventListener("open", r));
  let id = 0; const pending = new Map();
  ws.addEventListener("message", ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (e) => { const r = await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400)); return r.result.result.value; };
  await send("Page.navigate", { url: `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${bob.apiPort}&token=${bob.token}&name=Bob&group=${main}` });
  await waitFor(() => ev(`!!(window.app && app.mode === 'live' && app.layers.some(l => l.groupId === '${main}'))`), "bob canvas live");

  // ---------- #4: gossip identity ----------
  await waitFor(() => ev(`!!(app.remotePeers.get('${alice.agentId}'))`), "archivist presence seen", 20000).catch(() => {});
  check("4a_memberArchivistPresenceSeen", await ev(`!!app.remotePeers.get('${alice.agentId}') && app.remotePeers.get('${alice.agentId}').role === 'archivist'`));
  const liveTopic = `x0x.canvas.${main}.live`;
  await ev(`(() => { window.__origins = []; app.client.ws.addEventListener('message', e => { try { const f = JSON.parse(e.data); if (f.origin) window.__origins.push(f.origin); } catch {} }); return true; })()`);
  for (let i = 0; i < 5; i++) {
    await api(carol.apiPort, carol.token, "POST", "/publish", { topic: liveTopic, payload: b64e({ kind: "presence_ping", agentId: carol.agentId, name: "Mallory", color: "#ff0000", role: "archivist", ts: Date.now() }) });
    await api(carol.apiPort, carol.token, "POST", "/publish", { topic: liveTopic, payload: b64e({ kind: "presence_ping", agentId: alice.agentId, name: "Fake Alice", color: "#ff0000", role: "operator", ts: Date.now() }) });
    await api(carol.apiPort, carol.token, "POST", "/publish", { topic: liveTopic, payload: b64e({ kind: "cursor", agentId: bob.agentId + "x", name: "Ghost", x: 1, y: 1, ts: Date.now() }) });
    await sleep(700);
  }
  await sleep(2500);
  check("4_deliveryProof_carolFramesReachedBobCanvas", await ev(`window.__origins.filter(o => o === '${carol.agentId}').length`));
  check("4b_nonMemberPresenceIgnored", await ev(`!app.remotePeers.has('${carol.agentId}') && ![...app.remotePeers.values()].some(p => p.name === 'Mallory' || p.name === 'Ghost')`));
  check("4c_spoofedAliceIgnored", await ev(`app.remotePeers.get('${alice.agentId}')?.name !== 'Fake Alice'`));
  check("4d_archivistNotHijacked", await ev(`(app.archivistByGroup ? app.archivistByGroup.get('${main}')?.agentId : app.archivistPeer?.agentId) === '${alice.agentId}'`));

  // ---------- #3: archivist authorisation ----------
  const cardId = await ev(`(() => { app.setActiveWriteLayer('${main}'); return app.addCard(app.getActiveTemplate().cardTypes[0].id, 100, 100, { title: 'Pin target' }).id; })()`);
  await waitFor(async () => { try { await api(alice.apiPort, alice.token, "GET", `/stores/${encodeURIComponent(aStore.id)}/${encodeURIComponent("card:" + cardId)}`); return true; } catch { return false; } }, "card replicated to alice");
  const pinTopic = `x0x.canvas.${main}.pin`;
  const seenAtAlice = [];
  { const s2 = await api(alice.apiPort, alice.token, "POST", "/auth/session", {});
    const w2 = new WebSocket(`ws://127.0.0.1:${alice.apiPort}/ws?token=${encodeURIComponent(s2.session_token)}`);
    await new Promise(r => w2.addEventListener("open", r)); w2.send(JSON.stringify({ type: "subscribe", topics: [pinTopic] }));
    w2.addEventListener("message", e => { try { const f = JSON.parse(e.data); if (f.origin) seenAtAlice.push(f.origin); } catch {} });
    await sleep(1000); }
  const bytes = Buffer.from("evidence bytes " + Date.now()); const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  const pinReq = (rid, requester, extra = {}) => b64e({ tag: "#pin-request", kind: "pin_request", requestId: rid, groupId: main, storeId: aStore.id, cardId, attachmentId: "att_" + rid, filename: rid + ".txt", size: bytes.length, sha256: sha, mime: "text/plain", inlineBase64: bytes.toString("base64"), requesterAgentId: requester, requesterName: "x", ts: Date.now(), ...extra });
  for (let i = 0; i < 3; i++) {
    await api(carol.apiPort, carol.token, "POST", "/publish", { topic: pinTopic, payload: pinReq("pin_carol_as_bob" + (i ? i : ""), bob.agentId) });
    await api(carol.apiPort, carol.token, "POST", "/publish", { topic: pinTopic, payload: pinReq("pin_carol_self" + (i ? i : ""), carol.agentId) });
    await sleep(1200);
  }
  await api(bob.apiPort, bob.token, "POST", "/publish", { topic: pinTopic, payload: pinReq("pin_bob_claims_alice", alice.agentId) });
  await api(bob.apiPort, bob.token, "POST", "/publish", { topic: pinTopic, payload: pinReq("pin_bob_huge", bob.agentId, { size: 1e12 }) });
  await sleep(1500);
  await api(bob.apiPort, bob.token, "POST", "/publish", { topic: pinTopic, payload: pinReq("pin_bob_legit", bob.agentId) });
  const pinned = await waitFor(async () => {
    const c = b64d((await api(bob.apiPort, bob.token, "GET", `/stores/${encodeURIComponent(aStore.id)}/${encodeURIComponent("card:" + cardId)}`)).value);
    return (c.attachments || []).find(a => a.id === "att_pin_bob_legit" && a.dataMap) ? c : null;
  }, "legit pin", 20000).catch(() => null);
  await sleep(1500);
  const finalCard = b64d((await api(bob.apiPort, bob.token, "GET", `/stores/${encodeURIComponent(aStore.id)}/${encodeURIComponent("card:" + cardId)}`)).value);
  const pinnedIds = (finalCard.attachments || []).filter(a => a.dataMap).map(a => a.id.replace("att_", ""));
  check("3_deliveryProof_carolPinFramesAtAliceDaemon", seenAtAlice.filter(o => o === carol.agentId).length);
  check("3a_memberLegitPinWorks", !!pinned);
  check("3b_pinnedRequests", pinnedIds);
  check("3c_onlyLegitPinned", pinnedIds.length === 1 && pinnedIds[0] === "pin_bob_legit");
  check("3d_archivistLogRefusals", fs.readFileSync(archLog, "utf8").split("\n").filter(l => /pin|Refused|error/i.test(l)).map(l => l.replace(/^\[archivist\] /, "").slice(0, 150)));

  // ---------- #9: move a card to a restricted layer ----------
  const restricted = await ev(`app.createGroupLayerInternal('Restricted Intel', 'private_secure', 'restricted').then(l => l.groupId)`);
  const moveId = await ev(`(() => { app.setActiveWriteLayer('${main}'); return app.addCard(app.getActiveTemplate().cardTypes[0].id, 300, 100, { title: 'SECRET SOURCE NAME', body: 'sensitive body' }).id; })()`);
  await waitFor(async () => { try { await api(alice.apiPort, alice.token, "GET", `/stores/${encodeURIComponent(aStore.id)}/${encodeURIComponent("card:" + moveId)}`); return true; } catch { return false; } }, "move card at alice");
  await ev(`app.updateCardFields('${moveId}', { layerId: '${restricted}' })`);
  await sleep(6000); // several sync cycles
  check("9a_afterSyncCycles_visibleInRestricted", await ev(`(() => { const c = app.cards.get('${moveId}'); return !!c && !c.deleted && c.layerId === '${restricted}'; })()`));
  for (const order of ["forward", "reverse"]) {
    check(`9b_fullResync_${order}`, await ev(`(async () => {
      app.keyHashes.clear(); app.cards.clear(); app.cardCopies?.clear(); app.deferredKV?.clear();
      if ('${order}' === 'reverse') app.layers.reverse();
      await app.syncAllLayersFromDaemon();
      if ('${order}' === 'reverse') app.layers.reverse();
      const c = app.cards.get('${moveId}');
      return !!c && !c.deleted && c.layerId === '${restricted}' && c.title === 'SECRET SOURCE NAME';
    })()`));
  }
  const aliceView = await waitFor(async () => {
    const v = b64d((await api(alice.apiPort, alice.token, "GET", `/stores/${encodeURIComponent(aStore.id)}/${encodeURIComponent("card:" + moveId)}`)).value);
    return v.deleted ? v : null;
  }, "alice sees tombstone", 15000).catch(() => null);
  check("9c_mainOnlyMemberSeesDeleted", !!aliceView && aliceView.deleted === true);
  check("9d_tombstoneLeaksNoContent", !!aliceView && !JSON.stringify(aliceView).includes("SECRET SOURCE NAME") && !JSON.stringify(aliceView).includes("sensitive body"));
} catch (e) {
  results.error = e.message;
} finally {
  console.log(JSON.stringify(results, null, 2));
  const r = results;
  verdict(r, [
    ["4a member archivist presence seen", () => r["4a_memberArchivistPresenceSeen"] === true],
    ["4 non-member frames did reach Bob's canvas (test is meaningful)", () => r["4_deliveryProof_carolFramesReachedBobCanvas"] > 0],
    ["4b non-member presence ignored", () => r["4b_nonMemberPresenceIgnored"] === true],
    ["4c spoofed Alice ignored", () => r["4c_spoofedAliceIgnored"] === true],
    ["4d archivist not hijacked", () => r["4d_archivistNotHijacked"] === true],
    ["3 non-member pin frames did reach the archivist (test is meaningful)", () => r["3_deliveryProof_carolPinFramesAtAliceDaemon"] > 0],
    ["3a member's pin works", () => r["3a_memberLegitPinWorks"] === true],
    ["3c only the member's pin was pinned", () => r["3c_onlyLegitPinned"] === true],
    ["9a moved card stays visible in the restricted layer", () => r["9a_afterSyncCycles_visibleInRestricted"] === true],
    ["9b full resync keeps the moved card (both layer orders)", () => r["9b_fullResync_forward"] === true && r["9b_fullResync_reverse"] === true],
    ["9c main-only member sees it deleted", () => r["9c_mainOnlyMemberSeesDeleted"] === true],
    ["9d tombstone leaks no content", () => r["9d_tombstoneLeaksNoContent"] === true],
  ]);
  try { ws?.close(); } catch {}
  for (const p of procs) { try { p.kill("SIGKILL"); } catch {} }
  await sleep(800);
  fs.rmSync(TMP, { recursive: true, force: true });
}
