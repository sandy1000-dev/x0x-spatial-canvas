// Live test for lost pin requests (review item 4): requests made while the Archivist is offline,
// across a page reload, refused requests, and repeats after the Archivist restarts.
// Usage: node pin-retry-e2e.mjs <dir with canvas.html, archivist-agent.js, scripts/dev-server.js> [portBase]
import { verdict } from "./lib/verdict.mjs";
import os from "node:os"; import { fileURLToPath } from "node:url";
import fs from "node:fs"; import path from "node:path"; import { spawn } from "node:child_process";
const ROOT = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const base = Number(process.argv[3] || 28000);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-pinretry-")); const procs = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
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
  const ev = async e => { const r = await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300)); return r.result.result.value; };
  const go = () => send("Page.navigate", { url });
  await go();
  return { ev, ws, reload: go };
}

const R = {};
let arch = null; let archLog = null;
try {
  const alice = await startNode("alice", base + 1, base + 101, []);
  const bob = await startNode("bob", base + 2, base + 102, [`127.0.0.1:${base + 101}`]);
  await waitFor(async () => (await api(alice.apiPort, alice.token, "GET", "/peers")).peers?.length, "peers");
  const gid = (await api(alice.apiPort, alice.token, "POST", "/groups", { name: "Main", preset: "private_secure", display_name: "Alice" })).group_id;
  const store = (await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" })).id;
  const inv = await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/invite`, {});
  await api(bob.apiPort, bob.token, "POST", "/groups/join", { invite: inv.invite_link, display_name: "Archivist host" });
  await waitFor(async () => (await api(bob.apiPort, bob.token, "GET", `/groups/${gid}/members`)).members?.some(m => m.agent_id === bob.agentId && m.state === "active"), "bob active");
  await api(bob.apiPort, bob.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });

  // The Archivist runs on Bob's daemon (not Alice's, whose canvas would ignore its own agent's
  // messages). Its work dir persists across restarts, as a real deployment's would.
  const workDir = path.join(TMP, "arch-work"); archLog = path.join(TMP, "arch.log");
  const startArchivist = async (extra = []) => {
    const fd = fs.openSync(archLog, "a"); const before = fs.existsSync(archLog) ? fs.readFileSync(archLog, "utf8").split("Subscribed via WebSocket").length : 1;
    arch = spawn("node", [path.join(ROOT, "archivist-agent.js"), "--api", `127.0.0.1:${bob.apiPort}`, "--token-file", path.join(bob.dataDir, "api-token"), "--group", gid, "--label", "Archivist", "--dry-run", "--work-dir", workDir, ...extra], { stdio: ["ignore", fd, fd] });
    procs.push(arch);
    await waitFor(() => fs.readFileSync(archLog, "utf8").split("Subscribed via WebSocket").length > before, "archivist up");
  };
  const stopArchivist = async () => { if (arch) { arch.kill("SIGKILL"); arch = null; } await sleep(500); };
  const archCount = (needle) => fs.readFileSync(archLog, "utf8").split(needle).length - 1;

  const httpPort = base + 50;
  procs.push(spawn("node", [path.join(ROOT, "scripts", "dev-server.js"), "--port", String(httpPort), "--simulate-autonomi"], { stdio: "ignore" }));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${httpPort}/canvas.html`)).ok, "dev-server");
  const A = await openCanvas(base + 60, `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${alice.apiPort}&token=${alice.token}&name=Alice&group=${gid}`);
  const live = () => waitFor(() => A.ev(`!!(window.app && app.mode === 'live' && app.layers.some(l => l.groupId === '${gid}'))`), "canvas live");
  await live();
  // Record what the canvas sends and hears about pins.
  const instrument = () => A.ev(`(() => { window.__pinSent = []; window.__pinHeard = [];
    const sg = app.sendGossip.bind(app); app.sendGossip = (g, ch, m) => { if (ch === 'pin') window.__pinSent.push(structuredClone(m)); return sg(g, ch, m); };
    const hg = app.handleGossip.bind(app); app.handleGossip = (t, m, s, x) => { if (m && m.kind === 'pin_result') window.__pinHeard.push({ requestId: m.requestId, status: m.status, error: m.error || null }); return hg(t, m, s, x); };
    return true; })()`);
  await instrument();

  const storeAtt = async (cardId, attId) => { try { return (b64d((await api(alice.apiPort, alice.token, "GET", `/stores/${encodeURIComponent(store)}/${encodeURIComponent("card:" + cardId)}`)).value).attachments || []).find(a => a.id === attId) || null; } catch { return null; } };
  const canvasAtt = (cardId, attId) => A.ev(`(() => { const a = app.cards.get('${cardId}')?.attachments?.find(x => x.id === '${attId}'); return a ? { pinStatus: a.pinStatus, dataMap: a.dataMap || null, status: app.pinStatusText ? app.pinStatusText('${cardId}', a) : a.pinStatus, outbox: app.pinRequestFor ? (app.pinRequestFor('${cardId}', '${attId}')?.state || null) : null } : null; })()`);
  const newAttachment = async (title, fileName, bytes) => {
    const cardId = await A.ev(`(() => { app.setActiveWriteLayer('${gid}'); return app.addCard(app.getActiveTemplate().cardTypes[0].id, ${Math.floor(Math.random() * 600)}, 120, { title: '${title}' }).id; })()`);
    await A.ev(`app.handleFileDropOnCard('${cardId}', [new File([${JSON.stringify("x".repeat(bytes))}], '${fileName}', { type: 'text/plain' })]).then(() => true)`);
    const attId = await waitFor(() => A.ev(`app.cards.get('${cardId}')?.attachments?.find(a => a.name === '${fileName}')?.id || null`), "attachment added");
    await sleep(800); // let the bytes reach IndexedDB
    return { cardId, attId };
  };

  // T1: request while no Archivist is running, then start one: the request must still be pinned, once.
  // The Archivist stays away for over a minute: x0xd sometimes hands a message from the last few
  // seconds to a new subscriber, which would hide the bug; measured, it never does after a minute.
  {
    const { cardId, attId } = await newAttachment("T1 card", "t1-offline.txt", 2000);
    await A.ev(`app.requestArchivistPin('${cardId}', '${attId}').then(() => true)`);
    await sleep(70000);
    R.T1_whileOffline = await canvasAtt(cardId, attId);
    await startArchivist();
    R.T1_pinnedAfterArchivistStarts = await waitFor(async () => { const s = await storeAtt(cardId, attId); const c = await canvasAtt(cardId, attId); return s?.dataMap && c?.dataMap && !c.outbox ? true : null; }, "T1 pinned", 45000).catch(async () => ({ store: await storeAtt(cardId, attId), canvas: await canvasAtt(cardId, attId) }));
    R.T1_uploads = archCount('Pinned "t1-offline.txt"');
    R.T1_heard = await A.ev(`window.__pinHeard.map(h => h.status).join(',')`);
    R.T1_requestId = await A.ev(`window.__pinSent.find(m => m.filename === 't1-offline.txt')?.requestId || null`);
    R.T1_sends = await A.ev(`window.__pinSent.filter(m => m.filename === 't1-offline.txt').map(m => new Date(m.ts).toISOString().slice(11, 19))`);
    R.t1 = { cardId, attId };
  }

  // T2: request while the Archivist is down, then reload the page before it comes back.
  {
    await stopArchivist();
    await waitFor(async () => !(await A.ev(`!!app.archivistByGroup.get('${gid}')`)), "canvas notices archivist gone", 30000);
    const { cardId, attId } = await newAttachment("T2 card", "t2-reload.txt", 3000);
    await A.ev(`app.requestArchivistPin('${cardId}', '${attId}').then(() => true)`);
    await sleep(1500);
    await A.reload();
    await live(); await instrument();
    R.T2_afterReload = await canvasAtt(cardId, attId);
    await startArchivist();
    R.T2_pinnedAfterReloadAndRestart = await waitFor(async () => { const s = await storeAtt(cardId, attId); const c = await canvasAtt(cardId, attId); return s?.dataMap && c?.dataMap && !c.outbox ? true : null; }, "T2 pinned", 45000).catch(async () => ({ store: await storeAtt(cardId, attId), canvas: await canvasAtt(cardId, attId) }));
  }

  // T3: the Archivist refuses (file over its size limit): the card must say "failed", with the
  // reason, instead of "pending" forever, and other members must see "failed" too.
  {
    await stopArchivist();
    await startArchivist(["--max-bytes", "1000"]);
    await waitFor(() => A.ev(`!!app.archivistByGroup.get('${gid}')`), "canvas sees archivist", 30000);
    const { cardId, attId } = await newAttachment("T3 card", "t3-too-big.txt", 5000);
    await A.ev(`app.requestArchivistPin('${cardId}', '${attId}').then(() => true)`);
    R.T3_failedWithReason = await waitFor(async () => { const c = await canvasAtt(cardId, attId); return c?.pinStatus === "failed" && /max-bytes/.test(c.status) ? true : null; }, "T3 failed", 30000).catch(async () => await canvasAtt(cardId, attId));
    R.T3_storeSaysFailed = await waitFor(async () => (await storeAtt(cardId, attId))?.pinStatus === "failed" || null, "T3 store", 15000).catch(async () => (await storeAtt(cardId, attId))?.pinStatus || null);
  }

  // T4: T1's request arrives again after the Archivist restarted (as from a canvas that missed the
  // answer): it must be answered "pinned" again, without a second upload.
  {
    await stopArchivist();
    await startArchivist();
    await waitFor(() => A.ev(`!!app.archivistByGroup.get('${gid}')`), "canvas sees archivist", 30000);
    const uploadsBefore = archCount('Pinned "t1-offline.txt"');
    const heardBefore = await A.ev(`window.__pinHeard.length`);
    // Re-send the original request through the canvas, as its outbox would.
    const resent = await A.ev(`(async () => {
      const id = '${R.T1_requestId}'; const c = app.cards.get('${R.t1.cardId}'); const a = c.attachments.find(x => x.id === '${R.t1.attId}');
      const cached = await app.ensureAttachmentCached(c.id, a.id); const layer = app.layers.find(l => l.groupId === '${gid}');
      await app.sendGossip('${gid}', 'pin', { tag: '#pin-request', kind: 'pin_request', requestId: id, groupId: '${gid}', storeId: layer.storeId, cardId: c.id, attachmentId: a.id, filename: a.name, size: a.size, sha256: a.sha256, mime: a.mime, inlineBase64: cached?.b64, requesterAgentId: app.agentId, requesterName: 'Alice', ts: Date.now() });
      return true; })()`);
    await sleep(6000);
    R.T4_resent = resent;
    R.T4_answeredPinned = await A.ev(`window.__pinHeard.slice(${heardBefore}).some(h => h.requestId === '${R.T1_requestId}' && h.status === 'pinned')`);
    R.T4_secondUpload = archCount('Pinned "t1-offline.txt"') - uploadsBefore;
  }
  A.ws.close();
} catch (e) { R.error = e.message; }
finally {
  if (archLog && fs.existsSync(archLog)) R.archivistLog = fs.readFileSync(archLog, "utf8").trim().split("\n").slice(process.env.PIN_TEST_FULL_LOG ? 0 : -15);
  console.log(JSON.stringify(R, null, 2));
  verdict(R, [
    ["T1 request made while the Archivist is offline waits in the outbox", () => R.T1_whileOffline?.pinStatus === "pending" && R.T1_whileOffline?.outbox === "waiting"],
    ["T1 it is pinned once the Archivist starts", () => R.T1_pinnedAfterArchivistStarts === true],
    ["T1 the Archivist uploaded it exactly once", () => R.T1_uploads === 1],
    ["T1 the canvas heard received, then pinned", () => /received/.test(R.T1_heard || "") && /pinned/.test(R.T1_heard || "")],
    ["T2 the request survives a page reload", () => R.T2_afterReload?.outbox === "waiting"],
    ["T2 it is pinned after the reload and an Archivist restart", () => R.T2_pinnedAfterReloadAndRestart === true],
    ["T3 a refused request shows failed, with the reason", () => R.T3_failedWithReason === true],
    ["T3 other members see failed, not pending", () => R.T3_storeSaysFailed === true],
    ["T4 a repeat after an Archivist restart is answered pinned", () => R.T4_answeredPinned === true],
    ["T4 the repeat causes no second upload", () => R.T4_secondUpload === 0],
  ]);
  for (const p of procs) { try { p.kill("SIGKILL"); } catch {} }
  await sleep(800); fs.rmSync(TMP, { recursive: true, force: true });
}
