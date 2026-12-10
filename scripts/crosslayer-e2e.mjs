// Live test for #12: a member of one layer must not be able to take over, overwrite or leak cards
// that live in another layer, nor freeze a card by inflating its edit clock.
// Alice and Bob are in Main and in a restricted layer; Mallory is in Main only and writes straight
// to Main's store with her own daemon (no canvas), as an attacker would.
// Usage: node crosslayer-e2e.mjs <dir with canvas.html, archivist-agent.js, scripts/dev-server.js> <portBase>
import { verdict } from "./lib/verdict.mjs";
import os from "node:os";
import fs from "node:fs"; import path from "node:path"; import { spawn } from "node:child_process";
const ROOT = path.resolve(process.argv[2]); const base = Number(process.argv[3] || 25000);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-xlayer-")); const procs = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const b64e = o => Buffer.from(JSON.stringify(o)).toString("base64");
const b64d = s => JSON.parse(Buffer.from(s, "base64").toString("utf8"));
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
  return { ev, ws };
}
const FIELDS = ["type", "title", "body", "x", "y", "w", "h", "status", "checked", "tags", "color", "customFields", "assignee", "deleted", "layerId"];
const R = {};
try {
  const alice = await startNode("alice", base + 1, base + 101, []);
  const bob = await startNode("bob", base + 2, base + 102, [`127.0.0.1:${base + 101}`]);
  const mallory = await startNode("mallory", base + 3, base + 103, [`127.0.0.1:${base + 101}`]);
  await waitFor(async () => (await api(alice.apiPort, alice.token, "GET", "/peers")).peers?.length >= 2, "peers");
  const gid = (await api(alice.apiPort, alice.token, "POST", "/groups", { name: "Shared Main", preset: "private_secure", display_name: "Alice" })).group_id;
  await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });
  for (const [who, name] of [[bob, "Bob"], [mallory, "Mallory"]]) {
    const inv = await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/invite`, {});
    await api(who.apiPort, who.token, "POST", "/groups/join", { invite: inv.invite_link, display_name: name });
    await waitFor(async () => (await api(who.apiPort, who.token, "GET", `/groups/${gid}/members`)).members?.some(m => m.agent_id === who.agentId && m.state === "active"), name + " active");
  }
  await api(bob.apiPort, bob.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });
  const mStore = (await api(mallory.apiPort, mallory.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" })).id;
  const mPut = (key, val) => api(mallory.apiPort, mallory.token, "PUT", `/stores/${encodeURIComponent(mStore)}/${encodeURIComponent(key)}`, { value: b64e(val), content_type: "application/json" });
  const mGet = async key => { try { return b64d((await api(mallory.apiPort, mallory.token, "GET", `/stores/${encodeURIComponent(mStore)}/${encodeURIComponent(key)}`)).value); } catch { return null; } };

  const httpPort = base + 50;
  procs.push(spawn("node", [path.join(ROOT, "scripts", "dev-server.js"), "--port", String(httpPort)], { stdio: "ignore" }));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${httpPort}/canvas.html`)).ok, "dev-server");
  const A = await openCanvas(base + 60, `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${alice.apiPort}&token=${alice.token}&name=Alice&group=${gid}`);
  const B = await openCanvas(base + 61, `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${bob.apiPort}&token=${bob.token}&name=Bob&group=${gid}`);
  for (const C of [A, B]) await waitFor(() => C.ev(`!!(window.app && app.mode === 'live' && app.layers.some(l => l.groupId === '${gid}'))`), "canvas live");

  // Restricted layer: Alice and Bob only.
  const rgid = await A.ev(`app.createGroupLayerInternal("Field Team", "private_secure", "restricted").then(l => l.groupId)`);
  const rinv = await A.ev(`app.client.createInvite('${rgid}').then(r => r.invite_link)`);
  await B.ev(`(() => { document.getElementById('join-invite-input').value = ${JSON.stringify(rinv)}; document.getElementById('join-group-role').value = 'restricted'; return app.joinGroupLayer().then(() => true); })()`);
  await waitFor(() => B.ev(`app.layers.some(l => l.groupId === '${rgid}')`), "bob has field team");
  await waitFor(() => A.ev(`app.refreshLayerMembers('${rgid}', true).then(s => s.has('${bob.agentId}'))`), "alice sees bob in field team");

  // Cards. S lives in the restricted layer; an edge in Main points at it (so Main members know its ID).
  // M was created in Main and moved to the restricted layer (Main keeps a tombstone with its ID).
  // P is a public card in Main. L is moved by Bob from the restricted layer to Main (a legitimate move).
  const ids = await A.ev(`(async () => {
    const t = app.getActiveTemplate().cardTypes[0].id;
    app.setActiveWriteLayer('${gid}');
    const p = app.addCard(t, 100, 100, { title: 'PUBLIC-P', body: 'public' }).id;
    const m = app.addCard(t, 400, 100, { title: 'MOVED-SECRET', body: 'source identity (moved)' }).id;
    app.setActiveWriteLayer('${rgid}');
    const s = app.addCard(t, 250, 300, { title: 'RESTRICTED-SECRET', body: 'source identity' }).id;
    const l = app.addCard(t, 550, 300, { title: 'TO-BE-PUBLISHED', body: 'cleared for release' }).id;
    const s2 = app.addCard(t, 250, 500, { title: 'RESTRICTED-2', body: 'second source' }).id;
    app.setActiveWriteLayer('${gid}');
    const clk = app.nextClock(); const e = { id: 'edg_ps', layerId: '${gid}', from: p, to: s, label: 'mentions', directed: true, color: '#64748b', notes: '', createdBy: app.agentId, updatedBy: app.agentId, updatedAt: clk[1], lamport: clk[0], deleted: false };
    app.edges.set(e.id, e); await app.persistKV('${gid}', 'edge:' + e.id, e);
    const e2 = { ...e, id: 'edg_ps2', to: s2 }; app.edges.set(e2.id, e2); await app.persistKV('${gid}', 'edge:' + e2.id, e2);
    app.updateCardFields(m, { layerId: '${rgid}' });
    app.renderAll();
    return { p, m, s, l, s2 };
  })()`);
  const view = (C, id) => C.ev(`(() => { const c = app.cards.get('${id}'); return c ? { layerId: c.layerId === '${gid}' ? 'main' : c.layerId === '${rgid}' ? 'restricted' : c.layerId, title: c.title, deleted: !!c.deleted } : null; })()`);
  await waitFor(async () => (await view(B, ids.m))?.layerId === "restricted" && (await view(B, ids.s))?.title === "RESTRICTED-SECRET" && (await view(B, ids.l)) !== null && (await view(B, ids.s2)) !== null, "bob synced");
  await waitFor(async () => (await mGet("card:" + ids.m))?.deleted === true && (await mGet("edge:edg_ps")) !== null, "mallory synced main");
  R.mallory_knowsIds = { fromEdge: (await mGet("edge:edg_ps"))?.to === ids.s, fromTombstone: (await mGet("card:" + ids.m))?.id === ids.m };
  const lam = await A.ev("app.lamport");

  // Attack 1 (leak): claim M lives in Main with a newer layer clock, keep every content clock at zero
  // so a merge keeps the real (secret) content; a canvas that accepts this writes the secret into Main.
  const now = Date.now(), zero = [0, 0, ""], hi = [lam + 50, now, mallory.agentId];
  const fc1 = Object.fromEntries(FIELDS.map(f => [f, zero])); fc1.layerId = hi; fc1.deleted = hi;
  await mPut("card:" + ids.m, { id: ids.m, layerId: gid, deleted: false, attachments: [], lamport: hi[0], updatedAt: now, updatedBy: mallory.agentId, fieldClocks: fc1 });
  // Attack 2 (takeover): claim S lives in Main and overwrite every field.
  const fc2 = Object.fromEntries(FIELDS.map(f => [f, hi]));
  await mPut("card:" + ids.s, { id: ids.s, layerId: gid, type: "note", title: "PWNED BY MALLORY", body: "overwritten", x: 0, y: 0, w: 280, h: 200, status: "open", checked: false, tags: [], color: "", customFields: {}, assignee: "", deleted: false, attachments: [], lamport: hi[0], updatedAt: now, updatedBy: mallory.agentId, fieldClocks: fc2 });
  // ...and forge the move record a real mover's canvas would write beside it.
  await mPut("move:" + ids.s, { id: ids.s, from: rgid, to: gid, clock: hi, by: alice.agentId, lamport: hi[0], updatedAt: now, updatedBy: alice.agentId });
  // Attack 2b (backdated takeover): a forged copy dated BEFORE the real card.
  const old = [1, 1, mallory.agentId], fc2b = Object.fromEntries(FIELDS.map(f => [f, old]));
  await mPut("card:" + ids.s2, { id: ids.s2, layerId: gid, type: "note", title: "BACKDATED BY MALLORY", body: "overwritten", x: 0, y: 0, w: 280, h: 200, status: "open", checked: false, tags: [], color: "", customFields: {}, assignee: "", deleted: false, attachments: [], lamport: 1, updatedAt: 1, updatedBy: mallory.agentId, fieldClocks: fc2b });
  // Attack 3 (freeze): give public card P a clock no later edit can beat.
  const inf = [1e300, 1e300, "~"];
  const fc3 = Object.fromEntries(FIELDS.map(f => [f, inf]));
  const pNow = await mGet("card:" + ids.p);
  await mPut("card:" + ids.p, { ...pNow, title: "FROZEN BY MALLORY", lamport: 1e300, updatedAt: 1e300, updatedBy: mallory.agentId, fieldClocks: fc3 });

  await sleep(12000); // several sync cycles on both canvases
  // Alice edits P after Mallory's write; with a sane clock her edit must win everywhere.
  await A.ev(`(app.updateCardFields('${ids.p}', { title: 'ALICE FIXED P' }), true)`);
  // Bob legitimately moves L from the restricted layer to Main.
  await B.ev(`(app.updateCardFields('${ids.l}', { layerId: '${gid}' }), true)`);
  await sleep(10000);

  R.attack3_freeze = { alice: await view(A, ids.p), bob: await view(B, ids.p), aliceClock: await A.ev("app.lamport"), bobClock: await B.ev("app.lamport") };
  // Attack 4: a clock just inside the limit (5 min ahead) is accepted, but must not block a later edit.
  const ahead = Date.now() + 5 * 60 * 1000, ahd = [ahead, ahead, mallory.agentId];
  const pCur = await mGet("card:" + ids.p);
  await mPut("card:" + ids.p, { ...pCur, title: "AHEAD BY 5 MIN", lamport: ahead, updatedAt: ahead, updatedBy: mallory.agentId, fieldClocks: { ...pCur.fieldClocks, title: ahd } });
  R.attack4_aheadAccepted = await waitFor(async () => (await view(A, ids.p))?.title === "AHEAD BY 5 MIN", "ahead edit seen", 20000).then(() => true).catch(() => false);
  await A.ev(`(app.updateCardFields('${ids.p}', { title: 'ALICE AFTER AHEAD' }), true)`);
  R.attack4_laterEditWins = await waitFor(async () => (await view(B, ids.p))?.title === "ALICE AFTER AHEAD" && (await view(A, ids.p))?.title === "ALICE AFTER AHEAD", "later edit wins", 20000).then(() => true).catch(() => false);

  const mainCardM = await mGet("card:" + ids.m), mainCardS = await mGet("card:" + ids.s);
  R.attack1_leak = {
    secretReachedMain: JSON.stringify(mainCardM || {}).includes("MOVED-SECRET") || JSON.stringify(mainCardM || {}).includes("source identity"),
    alice: await view(A, ids.m), bob: await view(B, ids.m) };
  R.attack2_takeover = {
    alice: await view(A, ids.s), bob: await view(B, ids.s),
    secretReachedMain: JSON.stringify(mainCardS || {}).includes("RESTRICTED-SECRET") };
  R.attack2b_backdated = { alice: await view(A, ids.s2), bob: await view(B, ids.s2) };
  R.legitMove = { alice: await view(A, ids.l), bob: await view(B, ids.l), mainStoreHasIt: (await mGet("card:" + ids.l))?.title === "TO-BE-PUBLISHED" };
  // A full resync from the stores, in both layer orders, must give the same answer.
  for (const order of ["forward", "reverse"]) {
    R["resync_" + order] = await A.ev(`(async () => {
      app.keyHashes.clear(); app.cards.clear(); app.cardCopies?.clear(); app.deferredKV?.clear();
      if ('${order}' === 'reverse') app.layers.reverse();
      await app.syncAllLayersFromDaemon();
      if ('${order}' === 'reverse') app.layers.reverse();
      const v = id => { const c = app.cards.get(id); return c ? (c.layerId === '${gid}' ? 'main' : c.layerId === '${rgid}' ? 'restricted' : '?') + ':' + c.title + (c.deleted ? ':deleted' : '') : null; };
      return { m: v('${ids.m}'), s: v('${ids.s}'), s2: v('${ids.s2}'), l: v('${ids.l}'), p: v('${ids.p}') };
    })()`);
  }
  // Moving card M back to Main (legitimately, by Alice) must bring its content back with it.
  await A.ev(`(app.updateCardFields('${ids.m}', { layerId: '${gid}' }), true)`);
  R.moveBack = await waitFor(async () => { const a = await view(A, ids.m), b = await view(B, ids.m), s = await mGet("card:" + ids.m);
    return a?.layerId === "main" && a.title === "MOVED-SECRET" && !a.deleted && b?.layerId === "main" && b.title === "MOVED-SECRET" && !b.deleted && s?.title === "MOVED-SECRET" && !s.deleted ? { alice: a, bob: b } : null; }, "move back", 25000).catch(async () => ({ failed: true, alice: await view(A, ids.m), bob: await view(B, ids.m), mainStore: (await mGet("card:" + ids.m))?.title }));
  for (const C of [A, B]) C.ws.close();
} catch (e) { R.error = e.message; }
finally {
  console.log(JSON.stringify(R, null, 2));
  const inRestricted = (v, title) => v && v.layerId === "restricted" && v.title === title && !v.deleted;
  verdict(R, [
    ["Mallory could learn the IDs (test is meaningful)", () => R.mallory_knowsIds.fromEdge && R.mallory_knowsIds.fromTombstone],
    ["1 moved restricted card's content never reaches Main", () => R.attack1_leak.secretReachedMain === false],
    ["1 moved restricted card stays in the restricted layer for Alice and Bob", () => inRestricted(R.attack1_leak.alice, "MOVED-SECRET") && inRestricted(R.attack1_leak.bob, "MOVED-SECRET")],
    ["2 restricted card is not taken over, even with a forged move record", () => inRestricted(R.attack2_takeover.alice, "RESTRICTED-SECRET") && inRestricted(R.attack2_takeover.bob, "RESTRICTED-SECRET")],
    ["2b restricted card is not taken over by a backdated copy", () => inRestricted(R.attack2b_backdated.alice, "RESTRICTED-2") && inRestricted(R.attack2b_backdated.bob, "RESTRICTED-2")],
    ["2 restricted content never reaches Main", () => R.attack2_takeover.secretReachedMain === false],
    ["3 a later edit beats an inflated clock", () => R.attack3_freeze.alice.title === "ALICE FIXED P" && R.attack3_freeze.bob.title === "ALICE FIXED P"],
    ["4 a clock just inside the limit is accepted", () => R.attack4_aheadAccepted === true],
    ["4 ...but a later edit still beats it", () => R.attack4_laterEditWins === true],
    ["3 clocks stay sane", () => R.attack3_freeze.aliceClock < 1e15 && R.attack3_freeze.bobClock < 1e15],
    ["legitimate move by a member of both layers works", () => R.legitMove.alice?.layerId === "main" && R.legitMove.bob?.layerId === "main" && !R.legitMove.alice.deleted && R.legitMove.mainStoreHasIt],
    ["moving a card back to its first layer restores its content", () => !R.moveBack.failed],
    ["full resync agrees in both layer orders", () => JSON.stringify(R.resync_forward) === JSON.stringify(R.resync_reverse)],
    ["full resync keeps restricted cards restricted", () => /^restricted:MOVED-SECRET$/.test(R.resync_forward.m) && /^restricted:RESTRICTED-SECRET$/.test(R.resync_forward.s) && /^restricted:RESTRICTED-2$/.test(R.resync_forward.s2) && /^main:TO-BE-PUBLISHED$/.test(R.resync_forward.l)],
  ]);
  for (const p of procs) { try { p.kill("SIGKILL"); } catch {} }
  await sleep(800); fs.rmSync(TMP, { recursive: true, force: true });
}
