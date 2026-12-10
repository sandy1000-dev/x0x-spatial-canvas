// Live test for #8: snapshots and archives must not name the people who made them, or the group.
// Alice and Bob both edit the board; every export route is then searched for their agent IDs,
// display names, the group ID and the x0x transfer ID. Local downloads may opt in to identities.
// Usage: node identity-e2e.mjs <dir with canvas.html, archivist-agent.js, scripts/dev-server.js> <portBase>
import { verdict } from "./lib/verdict.mjs";
import os from "node:os"; import { pathToFileURL } from "node:url";
import fs from "node:fs"; import path from "node:path"; import { spawn } from "node:child_process";
const ROOT = path.resolve(process.argv[2]); const base = Number(process.argv[3] || 27000);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-ident-")); const procs = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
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
const R = {};
let needles = {};
const scan = txt => Object.fromEntries(Object.entries(needles).map(([k, v]) => [k, txt.includes(v)]));
try {
  const alice = await startNode("alice", base + 1, base + 101, []);
  const bob = await startNode("bob", base + 2, base + 102, [`127.0.0.1:${base + 101}`]);
  await waitFor(async () => (await api(alice.apiPort, alice.token, "GET", "/peers")).peers?.length, "peers");
  const gid = (await api(alice.apiPort, alice.token, "POST", "/groups", { name: "Shared Main", preset: "private_secure", display_name: "AliceRealName" })).group_id;
  await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });
  const inv = await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/invite`, {});
  await api(bob.apiPort, bob.token, "POST", "/groups/join", { invite: inv.invite_link, display_name: "BobRealName" });
  await waitFor(async () => (await api(bob.apiPort, bob.token, "GET", `/groups/${gid}/members`)).members?.some(m => m.agent_id === bob.agentId && m.state === "active"), "bob active");
  await api(bob.apiPort, bob.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });
  needles = { aliceAgentId: alice.agentId, groupIdPrefix: gid.slice(0, 16), bobAgentId: bob.agentId, aliceShortId: alice.agentId.slice(0, 10), bobShortId: bob.agentId.slice(0, 10), aliceName: "AliceRealName", bobName: "BobRealName", groupId: gid, transferId: "xfer_SECRET_TRANSFER" };

  const httpPort = base + 50;
  procs.push(spawn("node", [path.join(ROOT, "scripts", "dev-server.js"), "--port", String(httpPort), "--simulate-autonomi"], { stdio: "ignore" }));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${httpPort}/canvas.html`)).ok, "dev-server");
  const A = await openCanvas(base + 60, `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${alice.apiPort}&token=${alice.token}&name=AliceRealName&group=${gid}`);
  const B = await openCanvas(base + 61, `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${bob.apiPort}&token=${bob.token}&name=BobRealName&group=${gid}`);
  for (const C of [A, B]) await waitFor(() => C.ev(`!!(window.app && app.mode === 'live' && app.layers.some(l => l.groupId === '${gid}'))`), "canvas live");

  // Both people leave their mark: cards, an edit, an edge, attachments (added, removed), the board title.
  const c1 = await A.ev(`(() => { const t = app.getActiveTemplate().cardTypes[0].id; app.setActiveWriteLayer('${gid}');
    const c = app.addCard(t, 100, 100, { title: 'Witness statement', body: 'public facts' });
    app.updateCardFields(c.id, { attachments: [
      { id: 'att_keep', name: 'photo.jpg', size: 3, sha256: 'ab', mime: 'image/jpeg', addedBy: app.displayName, addedAt: Date.now(), updatedAt: Date.now(), transferId: 'xfer_SECRET_TRANSFER', pinStatus: 'pinned', dataMap: 'ant://x', pinnedBy: 'AliceRealName archivist' },
      { id: 'att_gone', name: 'draft.txt', removed: true, removedBy: app.agentId, updatedAt: Date.now() } ] });
    app.boardMeta.title = 'Operation Northstar'; app.bumpBoardMeta && app.bumpBoardMeta(); return c.id; })()`);
  await waitFor(() => B.ev(`app.cards.has('${c1}')`), "bob sees card");
  const c2 = await B.ev(`(() => { const t = app.getActiveTemplate().cardTypes[0].id; app.setActiveWriteLayer('${gid}');
    app.updateCardFields('${c1}', { title: 'Witness statement (checked)' });
    const c = app.addCard(t, 400, 100, { title: 'Vessel registry' });
    const clk = app.nextClock(); const e = { id: 'edg_1', layerId: '${gid}', from: '${c1}', to: c.id, label: 'mentions', directed: true, color: '#64748b', notes: '', createdBy: app.agentId, updatedBy: app.agentId, updatedAt: clk[1], lamport: clk[0], deleted: false };
    app.edges.set(e.id, e); app.persistKV('${gid}', 'edge:' + e.id, e); return c.id; })()`);
  await waitFor(async () => (await A.ev(`app.cards.get('${c1}')?.title`)) === "Witness statement (checked)" && (await A.ev(`app.cards.has('${c2}') && app.edges.has('edg_1')`)), "alice synced");
  await A.ev(`(app.updateCardFields('${c1}', { body: 'public facts, verified' }), true)`); // Alice is c1's latest author, Bob c2's
  // An earlier snapshot record, as the Archivist writes it.
  await A.ev(`(() => { const r = { id: 'snap_old', title: 'earlier', dataMap: 'ant://old', sha256: 'cd', cardCount: 1, edgeCount: 0, publishedBy: 'BobRealName (via Archivist)', publishedAt: Date.now(), mode: 'simulated' }; app.snapshots.set(r.id, r); return true; })()`);
  R.fixtureHasEveryNeedle = scan(await A.ev(`JSON.stringify({ cards: [...app.cards.values()], edges: [...app.edges.values()], snaps: [...app.snapshots.values()], meta: app.boardMeta, layers: app.layers.map(l => l.groupId), me: [app.agentId, app.displayName] })`));

  // Capture downloads, bridge uploads and archivist requests.
  await A.ev(`(() => {
    window.__dl = []; app.downloadBlob = (name, content) => { window.__dl.push({ name, content: String(content) }); };
    window.__up = []; const of = window.fetch.bind(window); window.fetch = (u, o) => { if (String(u).includes('/api/autonomi/')) window.__up.push(JSON.parse(o.body)); return of(u, o); };
    window.__pub = []; const og = app.sendGossip.bind(app); app.sendGossip = (g, ch, m) => { if (ch === 'pin') window.__pub.push(m); return og(g, ch, m); };
    return true; })()`);
  await A.ev("(app.openModal('snapshot-modal'), true)");
  R.public_payload = scan(await A.ev("JSON.stringify(app.buildSnapshotPayload())"));
  await A.ev("(app.exportSnapshotJSON(), app.exportFrozenHTML(), true)");
  const dl = await A.ev("window.__dl");
  R.local_json_default = scan(dl[0].content);
  R.local_html_default = scan(dl[1].content);
  R.optIn_available = await A.ev("!!document.getElementById('snapshot-include-identity')");
  if (R.optIn_available) {
    await A.ev(`(() => { const b = document.getElementById('snapshot-include-identity'); b.checked = true; app.exportSnapshotJSON(); b.checked = false; return true; })()`);
    R.local_json_optedIn = scan((await A.ev("window.__dl"))[2].content);
  }
  await A.ev("app.publishSnapshotDirectWallet()");
  const up = (await A.ev("window.__up")).find(u => u.content_b64);
  R.autonomi_directWallet = up ? scan(Buffer.from(up.content_b64, "base64").toString("utf8")) : "no upload captured";

  // A restricted layer the archivist watches from the start (used below).
  const rgid = await A.ev(`app.createGroupLayerInternal("Field Team", "private_secure", "restricted").then(l => l.groupId)`);
  await waitFor(async () => { try { const st = await api(alice.apiPort, alice.token, "POST", `/groups/${rgid}/stores`, { name: "spatial-canvas-v1" }); const v = await api(alice.apiPort, alice.token, "GET", `/stores/${encodeURIComponent(st.id)}/meta%3Alayer`); return v.value; } catch { return null; } }, "restricted marker", 15000);
  // Archivist route: the request reaches a real archivist, which must still be able to check the layers.
  const archLog = path.join(TMP, "arch.log"); const archFd = fs.openSync(archLog, "a");
  procs.push(spawn("node", [path.join(ROOT, "archivist-agent.js"), "--api", `127.0.0.1:${alice.apiPort}`, "--token-file", path.join(alice.dataDir, "api-token"), "--label", "Archivist", "--dry-run"], { stdio: ["ignore", archFd, archFd] }));
  await waitFor(() => fs.readFileSync(archLog, "utf8").includes("Subscribed via WebSocket"), "archivist");
  const snapsBefore = await A.ev("app.snapshots.size");
  await A.ev("app.requestArchivistSnapshotPin()");
  const pub = (await A.ev("window.__pub")).find(p => p.isSnapshot);
  R.archivist_payload = pub ? scan(Buffer.from(pub.inlineBase64, "base64").toString("utf8")) : "no publish captured";
  R.archivist_pinned = await waitFor(() => A.ev(`app.snapshots.size > ${snapsBefore}`), "snapshot pinned", 20000).then(() => true).catch(() => false);

  // An anonymous snapshot whose "layer-1" is really a restricted group must still be refused.
  const disguised = Buffer.from(JSON.stringify({ schema: "x0x-spatial-canvas-snapshot/v1", anonymized: true, layers: [{ groupId: "layer-1", name: "Field Team", role: "main" }], cards: [{ id: "card-1", layerId: "layer-1", title: "disguised" }], edges: [] }));
  const refusedBefore = (fs.readFileSync(archLog, "utf8").match(/Refused snapshot/g) || []).length;
  R.disguisedPublish = await api(bob.apiPort, bob.token, "POST", "/publish", { topic: `x0x.canvas.${gid}.pin`, payload: Buffer.from(JSON.stringify({ tag: "#pin-request", kind: "pin_request", isSnapshot: true, requestId: "snapreq_disguised_" + Date.now(), groupId: gid, title: "disguised", filename: "disguised.json", size: disguised.length, sha256: (await import("node:crypto")).createHash("sha256").update(disguised).digest("hex"), mime: "application/json", inlineBase64: disguised.toString("base64"), layerMap: { "layer-1": rgid }, requesterAgentId: bob.agentId, ts: Date.now() })).toString("base64") });
  R.archivist_refusesDisguisedRestricted = await waitFor(() => (fs.readFileSync(archLog, "utf8").match(/Refused snapshot/g) || []).length > refusedBefore, "refusal", 15000).then(() => true).catch(() => false);
  if (!R.archivist_refusesDisguisedRestricted) R.archivistLog = fs.readFileSync(archLog, "utf8").split("\n").slice(-15);

  // The anonymous archive still opens and works, showing members as "Member N".
  const archivePath = path.join(TMP, "archive.html"); fs.writeFileSync(archivePath, dl[1].content);
  await B.nav(pathToFileURL(archivePath).href); await sleep(1500);
  R.archive = await B.ev(`(() => { const cs = [...app.cards.values()]; return { mode: app.mode, cards: cs.length, edges: app.edges.size, layers: app.layers.length,
    authors: [...new Set(cs.map(c => c.authorName))].sort(), cardsOnListedLayers: cs.every(c => app.layers.some(l => l.groupId === c.layerId)) }; })()`).catch(e => ({ error: e.message }));
  for (const C of [A, B]) C.ws.close();
} catch (e) { R.error = e.message; }
finally {
  console.log(JSON.stringify(R, null, 2));
  const none = s => !!s && typeof s === "object" && Object.values(s).every(v => v === false);
  verdict(R, [
    ["the board really contains every identity (test is meaningful)", () => Object.values(R.fixtureHasEveryNeedle).every(Boolean)],
    ["snapshot payload names nobody", () => none(R.public_payload)],
    ["local JSON download names nobody by default", () => none(R.local_json_default)],
    ["local HTML archive names nobody by default", () => none(R.local_html_default)],
    ["Autonomi direct-wallet upload names nobody", () => none(R.autonomi_directWallet)],
    ["archivist request names nobody", () => none(R.archivist_payload)],
    ["archivist still accepts and pins the snapshot", () => R.archivist_pinned === true],
    ["archivist still refuses an anonymous snapshot of a restricted layer", () => R.archivist_refusesDisguisedRestricted === true],
    ["local downloads can opt in to names and agent IDs", () => R.optIn_available && R.local_json_optedIn.aliceAgentId && R.local_json_optedIn.bobAgentId && R.local_json_optedIn.aliceName && R.local_json_optedIn.bobName],
    ["anonymous archive opens with every card, edge and layer", () => R.archive.mode === "archive" && R.archive.cards === 2 && R.archive.edges === 1 && R.archive.layers === 1 && R.archive.cardsOnListedLayers],
    ["archive shows authors as Member N", () => R.archive.authors.length === 2 && R.archive.authors.every(a => /^Member \d+$/.test(a))],
  ]);
  for (const p of procs) { try { p.kill("SIGKILL"); } catch {} }
  await sleep(800); fs.rmSync(TMP, { recursive: true, force: true });
}
