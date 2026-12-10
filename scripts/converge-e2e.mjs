// Live convergence test for #10 (and #11 attachment removal) with two real canvases.
// Usage: node converge-e2e.mjs <dir with canvas.html, archivist-agent.js, scripts/dev-server.js> <portBase>
import { verdict, allTrue, cleanScan } from "./lib/verdict.mjs";
import os from "node:os"; import { fileURLToPath, pathToFileURL } from "node:url";
import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto"; import { spawn } from "node:child_process";
const ROOT = path.resolve(process.argv[2]); const base = Number(process.argv[3] || 21000);
const SCR = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-conv-")); const procs = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const b64e = o => Buffer.from(JSON.stringify(o)).toString("base64"); const b64d = s => JSON.parse(Buffer.from(s, "base64").toString("utf8"));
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
  const ev = async e => { const r = await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300)); return r.result.result.value; };
  await send("Page.navigate", { url });
  return { ev, ws };
}
const R = {};
try {
  const alice = await startNode("alice", base + 1, base + 101, []);
  const bob = await startNode("bob", base + 2, base + 102, [`127.0.0.1:${base + 101}`]);
  await waitFor(async () => (await api(alice.apiPort, alice.token, "GET", "/peers")).peers?.length, "peers");
  const gid = (await api(alice.apiPort, alice.token, "POST", "/groups", { name: "Shared Main", preset: "private_secure", display_name: "Alice" })).group_id;
  const store = (await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" })).id;
  const inv = await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/invite`, {});
  await api(bob.apiPort, bob.token, "POST", "/groups/join", { invite: inv.invite_link, display_name: "Bob" });
  await waitFor(async () => (await api(bob.apiPort, bob.token, "GET", `/groups/${gid}/members`)).members?.some(m => m.agent_id === bob.agentId && m.state === "active"), "bob active");
  await api(bob.apiPort, bob.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });
  const archLog = path.join(TMP, "arch.log"); const archFd = fs.openSync(archLog, "a");
  procs.push(spawn("node", [path.join(ROOT, "archivist-agent.js"), "--api", `127.0.0.1:${alice.apiPort}`, "--token-file", path.join(alice.dataDir, "api-token"), "--group", gid, "--label", "Archivist", "--dry-run"], { stdio: ["ignore", archFd, archFd] }));
  await waitFor(() => fs.readFileSync(archLog, "utf8").includes("Subscribed via WebSocket"), "archivist");
  const httpPort = base + 50;
  procs.push(spawn("node", [path.join(ROOT, "scripts", "dev-server.js"), "--port", String(httpPort), "--simulate-autonomi"], { stdio: "ignore" }));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${httpPort}/canvas.html`)).ok, "dev-server");
  const A = await openCanvas(base + 60, `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${alice.apiPort}&token=${alice.token}&name=Alice&group=${gid}`);
  const B = await openCanvas(base + 61, `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${bob.apiPort}&token=${bob.token}&name=Bob&group=${gid}`);
  for (const C of [A, B]) await waitFor(() => C.ev(`!!(window.app && app.mode === 'live' && app.layers.some(l => l.groupId === '${gid}'))`), "canvas live");

  const storeCard = async (node, id) => b64d((await api(node.apiPort, node.token, "GET", `/stores/${encodeURIComponent(store)}/${encodeURIComponent("card:" + id)}`)).value);
  const view = (C, id) => C.ev(`(() => { const c = app.cards.get('${id}'); return c ? { title: c.title, body: c.body, deleted: !!c.deleted, atts: (c.attachments||[]).filter(a => !a.removed).map(a => a.id + (a.dataMap ? '@pinned' : '')).sort() } : null; })()`);
  const newCard = async (title) => {
    const id = await A.ev(`(() => { app.setActiveWriteLayer('${gid}'); return app.addCard(app.getActiveTemplate().cardTypes[0].id, ${Math.floor(Math.random() * 800)}, 100, { title: '${title}', body: 'base body' }).id; })()`);
    await waitFor(async () => (await view(B, id))?.title === title, "card reaches bob " + title);
    return id;
  };
  // Converged = both canvases AND both daemon stores agree on the expected values.
  const converged = async (id, expect, ms = 20000) => {
    try {
      return await waitFor(async () => {
        const [va, vb, sa, sb] = await Promise.all([view(A, id), view(B, id), storeCard(alice, id), storeCard(bob, id)]);
        const sv = s => ({ title: s.title, body: s.body, deleted: !!s.deleted, atts: (s.attachments || []).filter(a => !a.removed).map(a => a.id + (a.dataMap ? "@pinned" : "")).sort() });
        const all = [va, vb, sv(sa), sv(sb)].map(v => JSON.stringify(v));
        const ok = all.every(x => x === all[0]) && Object.entries(expect).every(([k, v]) => JSON.stringify(va[k]) === JSON.stringify(v));
        return ok ? true : null;
      }, "converge", ms);
    } catch {
      const [va, vb, sa, sb] = await Promise.all([view(A, id), view(B, id), storeCard(alice, id), storeCard(bob, id)]);
      return { aliceCanvas: va, bobCanvas: vb, aliceStore: { title: sa.title, body: sa.body, atts: (sa.attachments || []).filter(a => !a.removed).map(a => a.id) }, bobStore: { title: sb.title, body: sb.body } };
    }
  };

  // S1: stale overwrite (what an Archivist read-modify-write or any slow writer does)
  {
    const id = await newCard("S1 original");
    const stale = await storeCard(bob, id);                      // read BEFORE Alice's edit
    await A.ev(`app.updateCardFields('${id}', { title: 'S1 Alice edit' })`);
    await waitFor(async () => (await storeCard(bob, id)).title === "S1 Alice edit", "alice edit stored");
    stale.attachments = [{ id: "att_s1", name: "x.txt", size: 1, sha256: "00", dataMap: "ant://s1", pinStatus: "simulated", updatedAt: Date.now() }];
    await api(bob.apiPort, bob.token, "PUT", `/stores/${encodeURIComponent(store)}/${encodeURIComponent("card:" + id)}`, { value: b64e(stale), content_type: "application/json" });
    R.S1_staleOverwrite_keepsAliceEditAndPin = await converged(id, { title: "S1 Alice edit", atts: ["att_s1@pinned"] });
  }
  // S2: simultaneous edits to different fields of the same card, 5 rounds
  {
    const outcomes = [];
    for (let i = 1; i <= 5; i++) {
      const id = await newCard("S2 card " + i);
      await Promise.all([
        A.ev(`app.updateCardFields('${id}', { title: 'S2 Alice title ${i}' })`),
        B.ev(`app.updateCardFields('${id}', { body: 'S2 Bob body ${i}' })`)
      ]);
      outcomes.push(await converged(id, { title: `S2 Alice title ${i}`, body: `S2 Bob body ${i}` }, 15000));
    }
    R.S2_simultaneousEdits_roundsConverged = `${outcomes.filter(o => o === true).length}/5`;
    const firstBad = outcomes.find(o => o !== true); if (firstBad) R.S2_firstFailure = firstBad;
  }
  // S3: attachment removal must not be resurrected by a peer that still holds it
  {
    const id = await newCard("S3 card");
    await A.ev(`app.updateCardFields('${id}', { attachments: [{ id: 'att_s3', name: 'doc.txt', size: 3, sha256: 'ab', mime: 'text/plain', pinStatus: 'local', updatedAt: Date.now() }] })`);
    await waitFor(async () => (await view(B, id))?.atts.includes("att_s3"), "bob has attachment");
    await A.ev(`app.removeAttachment('${id}', 'att_s3')`);
    await sleep(4000);
    await B.ev(`app.updateCardFields('${id}', { title: 'S3 Bob edit after removal' })`);
    R.S3_removalSticks = await converged(id, { title: "S3 Bob edit after removal", atts: [] });
  }
  // S4: real Archivist pin while Alice keeps editing the same card
  {
    const id = await newCard("S4 card");
    const bytes = Buffer.from("s4 " + Date.now()); const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    let stop = false; let n = 0;
    const editing = (async () => { while (!stop) { n++; await A.ev(`app.updateCardFields('${id}', { title: 'S4 Alice edit ${n}' })`); await sleep(250); } })();
    await sleep(400);
    await api(bob.apiPort, bob.token, "POST", "/publish", { topic: `x0x.canvas.${gid}.pin`, payload: b64e({ tag: "#pin-request", kind: "pin_request", requestId: "pin_s4_" + Date.now(), groupId: gid, storeId: store, cardId: id, attachmentId: "att_s4", filename: "s4.txt", size: bytes.length, sha256: sha, mime: "text/plain", inlineBase64: bytes.toString("base64"), requesterAgentId: bob.agentId, requesterName: "Bob", ts: Date.now() }) });
    await sleep(3500); stop = true; await editing;
    R.S4_archivistPinDuringEdits = await converged(id, { title: `S4 Alice edit ${n}`, atts: ["att_s4@pinned"] });
  }
  await sleep(3000);
  for (const C of [A, B]) await C.ev(`(() => { window.__puts = 0; const orig = app.client.storePut.bind(app.client); app.client.storePut = (...a) => { window.__puts++; return orig(...a); }; return true; })()`);
  await sleep(15000);
  R.quietPeriod_storeWrites = { alice: await A.ev("window.__puts"), bob: await B.ev("window.__puts"), cards: await A.ev("app.cards.size") };
  for (const C of [A, B]) C.ws.close();
} catch (e) { R.error = e.message; }
finally {
  console.log(JSON.stringify(R, null, 2));
  verdict(R, [
    ["S1 stale overwrite keeps Alice's edit and pin", () => R.S1_staleOverwrite_keepsAliceEditAndPin === true],
    ["S2 simultaneous edits converge (5/5 rounds)", () => R.S2_simultaneousEdits_roundsConverged === "5/5"],
    ["S3 attachment removal sticks", () => R.S3_removalSticks === true],
    ["S4 archivist pin during edits survives", () => R.S4_archivistPinDuringEdits === true],
  ]);
  for (const p of procs) { try { p.kill("SIGKILL"); } catch {} }
  await sleep(800); fs.rmSync(TMP, { recursive: true, force: true });
}
