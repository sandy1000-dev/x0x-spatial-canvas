// Live test for #5: restricted layers must stay out of snapshots and frozen archives.
// Usage: node privacy-e2e.mjs <dir with canvas.html, archivist-agent.js, scripts/dev-server.js> <portBase>
import { verdict, allTrue, cleanScan } from "./lib/verdict.mjs";
import os from "node:os"; import { fileURLToPath, pathToFileURL } from "node:url";
import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto"; import { spawn } from "node:child_process";
const ROOT = path.resolve(process.argv[2]); const base = Number(process.argv[3] || 23000);
const SCR = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-priv-")); const procs = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const b64e = o => Buffer.from(JSON.stringify(o)).toString("base64");
async function api(port, token, method, route, body = null) { const h = token ? { Authorization: `Bearer ${token}` } : {}; if (body !== null) h["Content-Type"] = "application/json"; const r = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: h, body: body !== null ? JSON.stringify(body) : undefined }); const t = await r.text(); if (!r.ok) throw new Error(`${method} ${route} ${r.status} ${t}`); return t ? JSON.parse(t) : {}; }
async function waitFor(fn, label, ms = 25000) { const s = Date.now(); let e; while (Date.now() - s < ms) { try { const v = await fn(); if (v) return v; } catch (x) { e = x; } await sleep(300); } throw new Error("timeout: " + label + (e ? " " + e.message : "")); }
async function startNode(name, a, q, boot) { const nd = path.join(TMP, name); fs.mkdirSync(path.join(nd, "data"), { recursive: true }); fs.mkdirSync(path.join(nd, "home"), { recursive: true });
  fs.writeFileSync(path.join(nd, "c.toml"), `instance_name="${name}"\nnetwork_id="x0x.testnet"\ndata_dir="${path.join(nd, "data")}"\nbind_address="127.0.0.1:${q}"\napi_address="127.0.0.1:${a}"\nbootstrap_peers=${JSON.stringify(boot)}\n`);
  procs.push(spawn("x0xd", ["--config", path.join(nd, "c.toml"), "--no-hard-coded-bootstrap", "--disable-peer-cache", "--skip-update-check"], { env: { ...process.env, HOME: path.join(nd, "home") }, stdio: "ignore" }));
  await waitFor(() => api(a, null, "GET", "/health"), name); const token = fs.readFileSync(path.join(nd, "data", "api-token"), "utf8").trim();
  return { name, apiPort: a, token, agentId: (await api(a, token, "GET", "/agent")).agent_id, dataDir: path.join(nd, "data") }; }
async function openCanvas(cdpPort, url) {
  const prof = path.join(TMP, "chrome-" + cdpPort);
  procs.push(spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${prof}`, "--no-first-run", "about:blank"], { stdio: "ignore" }));
  const wsUrl = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find(t => t.type === "page")?.webSocketDebuggerUrl, "chrome");
  const ws = new WebSocket(wsUrl); await new Promise(r => ws.addEventListener("open", r));
  let id = 0; const pend = new Map(); ws.addEventListener("message", e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async e => { const r = await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400)); return r.result.result.value; };
  await send("Page.navigate", { url });
  return { ev, ws, nav: u => send("Page.navigate", { url: u }) };
}
const SECRET = "SECRET-CARD-XYZ", LEAK_EDGE = "LEAKY-EDGE-LABEL";
const scan = (txt, extra = {}) => { const r = { secretCard: txt.includes(SECRET), edgeIntoSecret: txt.includes(LEAK_EDGE), publicCard: txt.includes("PUBLIC-ALPHA") };
  for (const [k, v] of Object.entries(extra)) r[k] = !!v && txt.includes(v); return r; };
const R = {};
try {
  const alice = await startNode("alice", base + 1, base + 101, []);
  const bob = await startNode("bob", base + 2, base + 102, [`127.0.0.1:${base + 101}`]);
  await waitFor(async () => (await api(alice.apiPort, alice.token, "GET", "/peers")).peers?.length, "peers");
  const gid = (await api(alice.apiPort, alice.token, "POST", "/groups", { name: "Shared Main", preset: "private_secure", display_name: "Alice" })).group_id;
  await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });
  const inv = await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/invite`, {});
  await api(bob.apiPort, bob.token, "POST", "/groups/join", { invite: inv.invite_link, display_name: "Bob" });
  await waitFor(async () => (await api(bob.apiPort, bob.token, "GET", `/groups/${gid}/members`)).members?.some(m => m.agent_id === bob.agentId && m.state === "active"), "bob active");
  await api(bob.apiPort, bob.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });

  const httpPort = base + 50;
  procs.push(spawn("node", [path.join(ROOT, "scripts", "dev-server.js"), "--port", String(httpPort), "--simulate-autonomi"], { stdio: "ignore" }));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${httpPort}/canvas.html`)).ok, "dev-server");
  const urlA = `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${alice.apiPort}&token=${alice.token}&name=Alice&group=${gid}`;
  const A = await openCanvas(base + 60, urlA);
  const B = await openCanvas(base + 61, `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${bob.apiPort}&token=${bob.token}&name=Bob&group=${gid}`);
  for (const C of [A, B]) await waitFor(() => C.ev(`!!(window.app && app.mode === 'live' && app.layers.some(l => l.groupId === '${gid}'))`), "canvas live");

  // Alice makes a restricted layer with a plain name (so the old name-guess can't spot it) and invites Bob.
  const fgid = await A.ev(`app.createGroupLayerInternal("Field Team", "private_secure", "restricted").then(l => l.groupId)`);
  const finv = await A.ev(`app.layers.find(l => l.groupId === '${fgid}').inviteLink || app.client.createInvite('${fgid}').then(r => r.invite_link)`);
  // Bob joins with the default role choice ("main"), as most people would.
  await B.ev(`(() => { document.getElementById('join-invite-input').value = ${JSON.stringify(finv)}; document.getElementById('join-group-role').value = 'main'; return app.joinGroupLayer().then(() => true); })()`);
  await waitFor(() => B.ev(`app.layers.some(l => l.groupId === '${fgid}')`), "bob has field team");

  // Cards: two public, one restricted; an edge between the public ones and one into the restricted card.
  const ids = await A.ev(`(() => {
    const t = app.getActiveTemplate().cardTypes[0].id;
    app.setActiveWriteLayer('${gid}');
    const a = app.addCard(t, 100, 100, { title: 'PUBLIC-ALPHA', body: 'ok' }).id;
    const b = app.addCard(t, 400, 100, { title: 'PUBLIC-BETA', body: 'ok' }).id;
    app.setActiveWriteLayer('${fgid}');
    const s = app.addCard(t, 250, 300, { title: '${SECRET}', body: 'source identity' }).id;
    const mk = (id, from, to, label) => { const clk = app.nextClock(); const e = { id, layerId: '${gid}', from, to, label, directed: true, color: '#64748b', notes: '', createdBy: app.agentId, updatedBy: app.agentId, updatedAt: clk[1], lamport: clk[0], deleted: false }; app.edges.set(id, e); app.persistKV('${gid}', 'edge:' + id, e); };
    mk('edg_pub', a, b, 'public-link'); mk('edg_leak', a, s, '${LEAK_EDGE}');
    app.setActiveWriteLayer('${gid}');
    app.renderAll();
    return { a, b, s };
  })()`);
  // Put secrets on screen: restricted card open in the inspector, groups modal open.
  await A.ev(`(() => { app.selectCard('${ids.s}'); app.openModal('groups-modal'); app.renderGroupsModal(); return true; })()`);
  await waitFor(() => B.ev(`app.cards.has('${ids.s}') && app.edges.has('edg_leak')`), "bob synced cards");

  // Capture downloads, Autonomi bridge uploads and gossip publishes on Alice's canvas.
  await A.ev(`(() => {
    window.__dl = []; app.downloadBlob = (name, content) => { window.__dl.push({ name, content: String(content) }); };
    window.__up = []; const of = window.fetch.bind(window); window.fetch = (u, o) => { if (String(u).includes('/api/autonomi/')) window.__up.push(JSON.parse(o.body)); return of(u, o); };
    window.__pub = []; if (app.sendGossip) { const og = app.sendGossip.bind(app); app.sendGossip = (g, ch, m) => { if (ch === 'pin') window.__pub.push(m); return og(g, ch, m); }; } else { const op = app.client.publish.bind(app.client); app.client.publish = (t, p) => { if (String(t).endsWith('.pin')) window.__pub.push(p); return op(t, p); }; }
    return true; })()`);
  const extra = { restrictedGroupId: fgid, restrictedInvite: finv, restrictedLayerName: "Field Team" };

  R.alice_roleOfFieldTeam = await A.ev(`app.layers.find(l => l.groupId === '${fgid}').role`);
  R.bob_roleOfFieldTeam_joinedAsMain = await waitFor(() => B.ev(`app.layers.find(l => l.groupId === '${fgid}').role === 'restricted' ? 'restricted' : null`), "bob role", 8000).catch(() => "main");

  // 1. Local downloads, box unticked (the default)
  await A.ev(`(() => { const cb = document.getElementById('snapshot-include-restricted'); if (cb) cb.checked = false; app.exportFrozenHTML(); app.exportSnapshotJSON(); return true; })()`);
  const dl = await A.ev("window.__dl");
  R.frozenHTML_default = scan(dl[0].content, extra);
  R.snapshotJSON_default = scan(dl[1].content, extra);
  // 2. Local download with the opt-in box ticked
  R.optIn_available = await A.ev("!!document.getElementById('snapshot-include-restricted')");
  if (R.optIn_available) {
    await A.ev(`(() => { document.getElementById('snapshot-include-restricted').checked = true; app.exportSnapshotJSON(); document.getElementById('snapshot-include-restricted').checked = false; return true; })()`);
    R.snapshotJSON_optedIn = scan((await A.ev("window.__dl"))[2].content, extra);
  }
  // 3. Direct-wallet Autonomi upload (simulated bridge)
  await A.ev("app.publishSnapshotDirectWallet()");
  const up = (await A.ev("window.__up")).find(u => u.content_b64);
  R.autonomiDirectWallet = up ? scan(Buffer.from(up.content_b64, "base64").toString("utf8"), extra) : "no upload captured";

  // 4. Archivist route: start a real archivist on Alice's node (tracks all her groups)
  const archLog = path.join(TMP, "arch.log"); const archFd = fs.openSync(archLog, "a");
  procs.push(spawn("node", [path.join(ROOT, "archivist-agent.js"), "--api", `127.0.0.1:${alice.apiPort}`, "--token-file", path.join(alice.dataDir, "api-token"), "--label", "Archivist", "--dry-run"], { stdio: ["ignore", archFd, archFd] }));
  await waitFor(() => fs.readFileSync(archLog, "utf8").includes("Subscribed via WebSocket"), "archivist");
  const snapsBefore = await A.ev("app.snapshots.size");
  await A.ev("app.requestArchivistSnapshotPin()");
  const pub = (await A.ev("window.__pub")).find(p => p.isSnapshot);
  R.archivistGossipPayload = pub ? scan(Buffer.from(pub.inlineBase64, "base64").toString("utf8"), extra) : "no publish captured";
  R.archivistPinnedCleanSnapshot = await waitFor(() => A.ev(`app.snapshots.size > ${snapsBefore}`), "snapshot pinned", 20000).then(() => true).catch(() => false);

  // 5. Snapshots from older/modified canvases sent straight to the archivist (by Bob, a real member)
  const raw = (layers, cards, tag) => { const json = JSON.stringify({ schema: "x0x-spatial-canvas-snapshot/v1", layers, cards, edges: [] }); const buf = Buffer.from(json);
    return api(bob.apiPort, bob.token, "POST", "/publish", { topic: `x0x.canvas.${gid}.pin`, payload: b64e({ tag: "#pin-request", kind: "pin_request", isSnapshot: true, requestId: `snapreq_${tag}_${Date.now()}`, groupId: gid, title: tag, filename: `${tag}.json`, size: buf.length, sha256: crypto.createHash("sha256").update(buf).digest("hex"), mime: "application/json", cardCount: cards.length, edgeCount: 0, inlineBase64: buf.toString("base64"), requesterAgentId: bob.agentId, requesterName: "Bob", ts: Date.now() }) }); };
  const snapsMid = await A.ev("app.snapshots.size");
  await raw([{ groupId: gid, name: "Shared Main", role: "main" }, { groupId: fgid, name: "Field Team", role: "restricted" }], [{ id: "c1", layerId: fgid, title: SECRET }], "OLDCLIENT_WITH_RESTRICTED_ROLE");
  await raw([{ groupId: fgid, name: "Field Team", role: "main" }], [{ id: "c2", layerId: fgid, title: SECRET }], "MISLABELLED_RESTRICTED_LAYER");
  await raw([{ groupId: gid, name: "Shared Main", role: "main" }], [{ id: "c3", layerId: fgid, title: SECRET }], "CARD_ON_UNLISTED_LAYER");
  await sleep(7000);
  const log = fs.readFileSync(archLog, "utf8");
  R.archivist_badSnapshots = { refused: (log.match(/Refused snapshot/g) || []).length, pinnedAnyway: (await A.ev(`app.snapshots.size`)) - snapsMid, of: 3 };

  // 6. Role survives a reload of Alice's page, and Bob's own snapshot leaves the layer out
  await A.nav(urlA);
  await sleep(1500);
  await waitFor(() => A.ev(`!!(window.app && app.mode === 'live' && app.layers.some(l => l.groupId === '${fgid}'))`), "alice reloaded");
  R.alice_roleAfterReload = await A.ev(`app.layers.find(l => l.groupId === '${fgid}').role`);
  R.alice_snapshotAfterReload = scan(await A.ev("JSON.stringify(app.buildSnapshotPayload())"), extra);
  R.bob_snapshot = scan(await B.ev("JSON.stringify(app.buildSnapshotPayload())"), extra);

  // 7. Restrict button on an existing public layer
  if (await A.ev("typeof app.confirmMarkLayerRestricted === 'function'")) {
    await A.ev(`(async () => { window.confirm = () => true; await app.confirmMarkLayerRestricted('${gid}'); return true; })()`);
    R.restrictButton = { aliceRole: await A.ev(`app.layers.find(l => l.groupId === '${gid}').role`),
      bobRoleViaMarker: await waitFor(() => B.ev(`app.layers.find(l => l.groupId === '${gid}').role === 'restricted' ? 'restricted' : null`), "bob marker", 10000).catch(() => "main"),
      directWalletRefused: await A.ev(`(async () => { await app.publishSnapshotDirectWallet(); return document.getElementById('snapshot-status-box').textContent.startsWith('Every layer'); })()`) };
  }
  for (const C of [A, B]) C.ws.close();
} catch (e) { R.error = e.message; }
finally {
  console.log(JSON.stringify(R, null, 2));
  verdict(R, [
    ["Alice keeps the Field Team layer restricted", () => R.alice_roleOfFieldTeam === "restricted"],
    ["Bob learns Field Team is restricted from the marker", () => R.bob_roleOfFieldTeam_joinedAsMain === "restricted"],
    ["frozen HTML download leaves out restricted content", () => cleanScan(R.frozenHTML_default)],
    ["snapshot JSON download leaves out restricted content", () => cleanScan(R.snapshotJSON_default)],
    ["download offers the opt-in box", () => R.optIn_available === true],
    ["opting in includes the restricted card", () => R.snapshotJSON_optedIn.secretCard === true],
    ["Autonomi direct-wallet upload leaves out restricted content", () => cleanScan(R.autonomiDirectWallet)],
    ["archivist request leaves out restricted content", () => cleanScan(R.archivistGossipPayload)],
    ["archivist pins the clean snapshot", () => R.archivistPinnedCleanSnapshot === true],
    ["archivist refuses all 3 bad snapshots", () => R.archivist_badSnapshots.refused === 3 && R.archivist_badSnapshots.pinnedAnyway === 0],
    ["restricted role survives a reload", () => R.alice_roleAfterReload === "restricted" && cleanScan(R.alice_snapshotAfterReload)],
    ["Bob's snapshot leaves out restricted content", () => cleanScan(R.bob_snapshot)],
    ["Restrict button marks the layer for everyone and blocks upload", () => R.restrictButton.aliceRole === "restricted" && R.restrictButton.bobRoleViaMarker === "restricted" && R.restrictButton.directWalletRefused === true],
  ]);
  for (const p of procs) { try { p.kill("SIGKILL"); } catch {} }
  await sleep(800); fs.rmSync(TMP, { recursive: true, force: true });
}
