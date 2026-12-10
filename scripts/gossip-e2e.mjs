// Live test for #6: gossip must be unreadable to non-members, and still work for members.
// Usage: node gossip-e2e.mjs <dir with canvas.html, archivist-agent.js, scripts/dev-server.js> <portBase>
import { verdict, allTrue, cleanScan } from "./lib/verdict.mjs";
import os from "node:os"; import { fileURLToPath, pathToFileURL } from "node:url";
import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto"; import { spawn } from "node:child_process";
const ROOT = path.resolve(process.argv[2]); const base = Number(process.argv[3] || 23000);
const SCR = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-goss-")); const procs = [];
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

const R = {};
try {
  const alice = await startNode("alice", base + 1, base + 101, []);
  const bob = await startNode("bob", base + 2, base + 102, [`127.0.0.1:${base + 101}`]);
  const carol = await startNode("carol", base + 3, base + 103, [`127.0.0.1:${base + 101}`]);
  const dave = await startNode("dave", base + 4, base + 104, [`127.0.0.1:${base + 101}`]);
  await waitFor(async () => (await api(alice.apiPort, alice.token, "GET", "/peers")).peers?.length >= 3, "peers");
  const gid = (await api(alice.apiPort, alice.token, "POST", "/groups", { name: "Shared Main", preset: "private_secure", display_name: "Alice" })).group_id;
  await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });
  const inv = await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/invite`, {});
  await api(bob.apiPort, bob.token, "POST", "/groups/join", { invite: inv.invite_link, display_name: "Bob" });
  await waitFor(async () => (await api(bob.apiPort, bob.token, "GET", `/groups/${gid}/members`)).members?.some(m => m.agent_id === bob.agentId && m.state === "active"), "bob active");
  await api(bob.apiPort, bob.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });
  const inv2 = await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/invite`, {});
  await api(dave.apiPort, dave.token, "POST", "/groups/join", { invite: inv2.invite_link, display_name: "Dave" });
  await waitFor(async () => (await api(dave.apiPort, dave.token, "GET", `/groups/${gid}/members`)).members?.some(m => m.agent_id === dave.agentId && m.state === "active"), "dave active");

  // Carol is on the network but NOT in the group. She just listens to the group's topics.
  const frames = [];
  const cs = await api(carol.apiPort, carol.token, "POST", "/auth/session", {});
  const cws = new WebSocket(`ws://127.0.0.1:${carol.apiPort}/ws?token=${encodeURIComponent(cs.session_token)}`);
  await new Promise(r => cws.addEventListener("open", r));
  cws.addEventListener("message", ev => { try { const f = JSON.parse(String(ev.data)); const p = f.payload || f.data?.payload; if (p) frames.push({ t: Date.now(), origin: f.origin, topic: f.topic, text: Buffer.from(p, "base64").toString("utf8") }); } catch {} });
  cws.send(JSON.stringify({ type: "subscribe", topics: [`x0x.canvas.${gid}.live`, `x0x.canvas.${gid}.pin`] }));

  const httpPort = base + 50;
  procs.push(spawn("node", [path.join(ROOT, "scripts", "dev-server.js"), "--port", String(httpPort), "--simulate-autonomi"], { stdio: "ignore" }));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${httpPort}/canvas.html`)).ok, "dev-server");
  const A = await openCanvas(base + 60, `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${alice.apiPort}&token=${alice.token}&name=AliceSecretName&group=${gid}`);
  const B = await openCanvas(base + 61, `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${bob.apiPort}&token=${bob.token}&name=BobSecretName&group=${gid}`);
  for (const C of [A, B]) await waitFor(() => C.ev(`!!(window.app && app.mode === 'live' && app.layers.some(l => l.groupId === '${gid}'))`), "canvas live");

  const archLog = path.join(TMP, "arch.log"); const archFd = fs.openSync(archLog, "a");
  procs.push(spawn("node", [path.join(ROOT, "archivist-agent.js"), "--api", `127.0.0.1:${dave.apiPort}`, "--token-file", path.join(dave.dataDir, "api-token"), "--group", gid, "--label", "ArchivistSecretLabel", "--dry-run"], { stdio: ["ignore", archFd, archFd] }));
  await waitFor(() => fs.readFileSync(archLog, "utf8").includes("Subscribed via WebSocket"), "archivist");

  // Normal use: a card, selection, cursor movement, a file attached and pinned via the Archivist.
  const FILE_TEXT = "TOP-SECRET-FILE-CONTENT " + Date.now();
  const cardId = await A.ev(`(() => { app.setActiveWriteLayer('${gid}'); return app.addCard(app.getActiveTemplate().cardTypes[0].id, 100, 100, { title: 'CardTitleSecret' }).id; })()`);
  await A.ev(`(() => { app.selectCard('${cardId}'); (() => { const r = document.querySelector('#canvas-view')?.getBoundingClientRect() || { left: 300, top: 200, width: 10, height: 10 }; window.dispatchEvent(new MouseEvent('mousemove', { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 })); })(); return true; })()`);
  await A.ev(`app.handleFileDropOnCard('${cardId}', [new File([${JSON.stringify(FILE_TEXT)}], 'secret-witness.txt', { type: 'text/plain' })]).then(() => true)`);
  const attId = await waitFor(() => A.ev(`app.cards.get('${cardId}').attachments.find(a => !a.removed)?.id || null`), "attached");
  R.alice_seesArchivist = await waitFor(() => A.ev(`app.archivistByGroup.has('${gid}')`), "archivist presence", 15000).catch(() => false);
  await A.ev(`app.requestArchivistPin('${cardId}', '${attId}').then(() => true)`);
  R.archivistPinnedFile_bobSees = await waitFor(() => B.ev(`!!app.cards.get('${cardId}')?.attachments.find(a => a.id === '${attId}' && a.dataMap)`), "pin reaches bob", 25000).catch(() => false);
  await A.ev(`(() => { (() => { const r = document.querySelector('#canvas-view')?.getBoundingClientRect() || { left: 300, top: 200, width: 10, height: 10 }; window.dispatchEvent(new MouseEvent('mousemove', { clientX: r.left + r.width / 2 + 7, clientY: r.top + r.height / 2 + 5 })); })(); return true; })()`);
  await sleep(3000);
  R.debug = { bobPeers: await B.ev(`[...app.remotePeers.values()].map(p => ({ name: p.name, role: p.role, sel: p.selectedCardId, cur: p.cursor, age: Date.now() - p.lastSeen }))`),
    aliceArch: await A.ev(`[...app.archivistByGroup.entries()].map(([g, p]) => ({ g: g.slice(0, 8), name: p.name, age: Date.now() - p.lastSeen }))`),
    alicePeers: await A.ev(`[...app.remotePeers.values()].map(p => ({ name: p.name, role: p.role }))`),
    view: await A.ev("app.view"), vp: await A.ev(`JSON.stringify(document.getElementById('viewport')?.getBoundingClientRect() || null)`) };
  R.bob_seesAlicePresence = await B.ev(`[...app.remotePeers.values()].some(p => p.name === 'AliceSecretName')`);
  R.bob_seesAliceSelection = await B.ev(`[...app.remotePeers.values()].some(p => p.selectedCardId === '${cardId}')`);
  R.bob_seesAliceCursor = await B.ev(`[...app.remotePeers.values()].some(p => p.cursor && p.cursor.x !== undefined)`);

  // What did the eavesdropper learn?
  const b64file = Buffer.from(FILE_TEXT).toString("base64");
  const needles = { names: /AliceSecretName|BobSecretName|ArchivistSecretLabel/, cardId: new RegExp(cardId), cardTitle: /CardTitleSecret/, filename: /secret-witness/, fileContent: new RegExp(FILE_TEXT.split(" ")[0] + "|" + b64file.slice(0, 20)), messageKinds: /presence_ping|pin_request|sync_hint|pin_result|cursor/ };
  const leaks = Object.fromEntries(Object.entries(needles).map(([k, re]) => [k, frames.filter(f => re.test(f.text)).length]));
  R.eavesdropper = { framesSeen: frames.length, encryptedFrames: frames.filter(f => /"x0xenc":1/.test(f.text)).length, framesLeaking: leaks };

  // Rotation: Bob leaves the group. Alice's canvas should mint a new key generation he never gets.
  const kidBefore = await A.ev(`app.currentGossipKey && app.currentGossipKey('${gid}')?.kid || null`);
  if (kidBefore && !process.env.SKIP_ROT) {
    await api(bob.apiPort, bob.token, "DELETE", `/groups/${gid}`);
    const rotated = await waitFor(async () => { const k = await A.ev(`app.currentGossipKey('${gid}')`); return k && k.kid !== kidBefore ? k : null; }, "rotation", 40000).catch(() => null);
    const rotAt = Date.now();
    await sleep(12000); // long enough for each sender to send several messages after the rotation
    // Which key each frame used, and when it arrived relative to the rotation (for diagnosis).
    const kidOf = f => (f.text.match(/"kid":"([^"]+)"/) || [])[1] || "?";
    const sentBy = who => frames.filter(f => f.origin === who.agentId);
    // Frames that arrived after a grace period: Alice rotates herself, so 2s covers network delay;
    // the archivist picks the key up on its next 4s store load, so it gets 6s.
    const after = (who, graceMs) => sentBy(who).filter(f => f.t > rotAt + graceMs).map(f => kidOf(f) === rotated.kid);
    R.rotation = rotated ? { newGen: rotated.gen, bobHasNewKey: await B.ev(`!!app.gossipKeys.get('${gid}')?.has('${rotated.kid}')`),
      aliceStillSeesArchivist: await A.ev(`(() => { const p = app.archivistByGroup.get('${gid}'); return !!p && Date.now() - p.lastSeen < 8000; })()`),
      laterFramesUseNewKey: { alice: after(alice, 2000), dave_archivist: after(dave, 6000), bob_leftGroup: after(bob, 0) },
      framesAroundRotation: { newKid: rotated.kid, oldKid: kidBefore,
        ...Object.fromEntries([["alice", alice], ["dave", dave], ["bob", bob]].map(([n, w]) => [n, sentBy(w).filter(f => f.t > rotAt - 6000).map(f => kidOf(f).slice(0, 6) + "@" + ((f.t - rotAt) / 1000).toFixed(1) + "s")])) } } : "no rotation within 40s";
  }
  for (const C of [A, B]) C.ws.close();
} catch (e) { R.error = e.message; }
finally {
  console.log(JSON.stringify(R, null, 2));
  const rot = R.rotation, newKey = (a) => Array.isArray(a) && a.length > 0 && a.every((x) => x === true);
  verdict(R, [
    ["Alice sees the archivist", () => R.alice_seesArchivist === true],
    ["archivist pin reaches Bob", () => R.archivistPinnedFile_bobSees === true],
    ["Bob sees Alice's presence, selection and cursor", () => R.bob_seesAlicePresence === true && R.bob_seesAliceSelection === true && R.bob_seesAliceCursor === true],
    ["eavesdropper saw traffic", () => R.eavesdropper.framesSeen > 0],
    ["every frame the eavesdropper saw was encrypted", () => R.eavesdropper.encryptedFrames === R.eavesdropper.framesSeen],
    ["nothing readable leaked to the eavesdropper", () => Object.values(R.eavesdropper.framesLeaking).every((n) => n === 0)],
    ["key rotated after Bob left", () => typeof rot === "object" && rot !== null],
    ["Bob never gets the new key", () => rot.bobHasNewKey === false],
    ["Alice still sees the archivist after rotation", () => rot.aliceStillSeesArchivist === true],
    ["Alice and the archivist send with the new key", () => newKey(rot.laterFramesUseNewKey.alice) && newKey(rot.laterFramesUseNewKey.dave_archivist)],
  ]);
  for (const p of procs) { try { p.kill("SIGKILL"); } catch {} }
  await sleep(800); fs.rmSync(TMP, { recursive: true, force: true });
}
