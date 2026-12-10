// Live test: WebSocket reconnection for canvas and Archivist.
// Usage: node reconnect-e2e.mjs <dir with canvas.html, archivist-agent.js, scripts/dev-server.js> <portBase>
import { verdict, allTrue, cleanScan } from "./lib/verdict.mjs";
import os from "node:os"; import { fileURLToPath, pathToFileURL } from "node:url";
import fs from "node:fs"; import path from "node:path"; import crypto from "node:crypto"; import { spawn } from "node:child_process";
const ROOT = path.resolve(process.argv[2]); const base = Number(process.argv[3] || 23000);
const SCR = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-recon-")); const procs = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const b64e = o => Buffer.from(JSON.stringify(o)).toString("base64");
async function api(port, token, method, route, body = null) { const h = token ? { Authorization: `Bearer ${token}` } : {}; if (body !== null) h["Content-Type"] = "application/json"; const r = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: h, body: body !== null ? JSON.stringify(body) : undefined }); const t = await r.text(); if (!r.ok) throw new Error(`${method} ${route} ${r.status} ${t}`); return t ? JSON.parse(t) : {}; }
async function waitFor(fn, label, ms = 25000) { const s = Date.now(); let e; while (Date.now() - s < ms) { try { const v = await fn(); if (v) return v; } catch (x) { e = x; } await sleep(300); } throw new Error("timeout: " + label + (e ? " " + e.message : "")); }
async function startNode(name, a, q, boot) { const nd = path.join(TMP, name); fs.mkdirSync(path.join(nd, "data"), { recursive: true }); fs.mkdirSync(path.join(nd, "home"), { recursive: true });
  fs.writeFileSync(path.join(nd, "c.toml"), `instance_name="${name}"\nnetwork_id="x0x.testnet"\ndata_dir="${path.join(nd, "data")}"\nbind_address="127.0.0.1:${q}"\napi_address="127.0.0.1:${a}"\nbootstrap_peers=${JSON.stringify(boot)}\n`);
  const launch = () => { const p = spawn("x0xd", ["--config", path.join(nd, "c.toml"), "--no-hard-coded-bootstrap", "--disable-peer-cache", "--skip-update-check"], { env: { ...process.env, HOME: path.join(nd, "home") }, stdio: "ignore" }); procs.push(p); return p; };
  let proc = launch();
  await waitFor(() => api(a, null, "GET", "/health"), name); const token = fs.readFileSync(path.join(nd, "data", "api-token"), "utf8").trim();
  const node = { name, apiPort: a, token, agentId: (await api(a, token, "GET", "/agent")).agent_id, dataDir: path.join(nd, "data") };
  node.stop = async () => { proc.kill("SIGKILL"); await waitFor(async () => { try { await api(a, null, "GET", "/health"); return false; } catch { return true; } }, name + " down"); };
  node.start = async () => { proc = launch(); await waitFor(() => api(a, null, "GET", "/health"), name + " up", 30000); };
  node.freeze = () => proc.kill("SIGSTOP"); node.thaw = () => proc.kill("SIGCONT");
  return node; }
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
  const dave = await startNode("dave", base + 4, base + 104, [`127.0.0.1:${base + 101}`]);
  await waitFor(async () => (await api(alice.apiPort, alice.token, "GET", "/peers")).peers?.length >= 2, "peers");
  const gid = (await api(alice.apiPort, alice.token, "POST", "/groups", { name: "Shared Main", preset: "private_secure", display_name: "Alice" })).group_id;
  await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });
  for (const n of [bob, dave]) {
    const inv = await api(alice.apiPort, alice.token, "POST", `/groups/${gid}/invite`, {});
    await api(n.apiPort, n.token, "POST", "/groups/join", { invite: inv.invite_link, display_name: n.name });
    await waitFor(async () => (await api(n.apiPort, n.token, "GET", `/groups/${gid}/members`)).members?.some(m => m.agent_id === n.agentId && m.state === "active"), n.name + " active");
    await api(n.apiPort, n.token, "POST", `/groups/${gid}/stores`, { name: "spatial-canvas-v1" });
  }
  const httpPort = base + 50;
  procs.push(spawn("node", [path.join(ROOT, "scripts", "dev-server.js"), "--port", String(httpPort), "--simulate-autonomi"], { stdio: "ignore" }));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${httpPort}/canvas.html`)).ok, "dev-server");
  const A = await openCanvas(base + 60, `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${alice.apiPort}&token=${alice.token}&name=Alice&group=${gid}`);
  const B = await openCanvas(base + 61, `http://127.0.0.1:${httpPort}/canvas.html?api=127.0.0.1:${bob.apiPort}&token=${bob.token}&name=Bob&group=${gid}`);
  for (const C of [A, B]) await waitFor(() => C.ev(`!!(window.app && app.mode === 'live' && app.layers.some(l => l.groupId === '${gid}'))`), "canvas live");
  const archLog = path.join(TMP, "arch.log"); const archFd = fs.openSync(archLog, "a");
  procs.push(spawn("node", [path.join(ROOT, "archivist-agent.js"), "--api", `127.0.0.1:${dave.apiPort}`, "--token-file", path.join(dave.dataDir, "api-token"), "--group", gid, "--label", "Archivist", "--dry-run"], { stdio: ["ignore", archFd, archFd] }));
  await waitFor(() => fs.readFileSync(archLog, "utf8").includes("Subscribed via WebSocket"), "archivist");
  await sleep(4000);
  // "A hears B live" = a fresh gossip message from Bob reaches Alice's canvas over her WebSocket.
  const aHearsB = async (ms = 45000) => { const t0 = Date.now(); await B.ev(`app.broadcastPresence(), true`);
    return waitFor(async () => { await B.ev(`app.broadcastPresence(), true`); return A.ev(`[...app.remotePeers.values()].some(p => p.name === 'Bob' && p.lastSeen > ${t0})`); }, "A hears B", ms).then(() => Math.round((Date.now() - t0) / 1000) + "s").catch(() => false); };
  R.baseline_aHearsB = await aHearsB(10000);

  if (!process.env.ONLY_SWITCH) {
  // 1. Alice's daemon goes down for 15s (longer than the old single 2.5s retry), then comes back.
  await alice.stop();
  await sleep(3000);
  R.down_statusPill = await A.ev(`document.getElementById('status-pill-text').textContent`);
  await sleep(12000);
  await alice.start();
  R.afterRestart_aHearsB = await aHearsB(60000);
  R.afterRestart_statusPill = await A.ev(`document.getElementById('status-pill-text').textContent`);

  // 2. Archivist's daemon goes down for 15s; afterwards a member's pin request must still be served.
  await dave.stop(); await sleep(15000); await dave.start();
  await waitFor(() => (fs.readFileSync(archLog, "utf8").match(/Subscribed via WebSocket/g) || []).length >= 2, "archivist resubscribed", 60000).catch(() => {});
  await sleep(3000);
  const bytes = Buffer.from("reconnect pin " + Date.now()); const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  const reqId = "pin_recon_" + Date.now();
  // Sent through Bob's canvas so it is encrypted exactly as a real request.
  await B.ev(`app.sendGossip('${gid}', 'pin', { tag: '#pin-request', kind: 'pin_request', requestId: '${reqId}', groupId: '${gid}', cardId: 'crd_none', attachmentId: 'att_none', filename: 'recon.txt', size: ${bytes.length}, sha256: '${sha}', mime: 'text/plain', inlineBase64: '${bytes.toString("base64")}', requesterAgentId: app.agentId, requesterName: 'Bob', ts: Date.now() }).then(() => true).catch(e => String(e))`)
    .catch(async () => api(bob.apiPort, bob.token, "POST", "/publish", { topic: `x0x.canvas.${gid}.pin`, payload: b64e({ tag: "#pin-request", kind: "pin_request", requestId: reqId, groupId: gid, cardId: "crd_none", attachmentId: "att_none", filename: "recon.txt", size: bytes.length, sha256: sha, mime: "text/plain", inlineBase64: bytes.toString("base64"), requesterAgentId: bob.agentId, requesterName: "Bob", ts: Date.now() }) }));
  R.archivist_servesPinAfterDaemonRestart = await waitFor(() => fs.readFileSync(archLog, "utf8").includes(reqId), "archivist got pin", 20000).then(() => true).catch(() => false);

  // 3. Frozen daemon (process stopped, sockets stay open): must be detected and recovered from.
  if (!process.env.SKIP_FREEZE) {
    alice.freeze(); await sleep(50000); alice.thaw();
    R.afterFreeze_aHearsB = await aHearsB(60000);
  }

  }
  // 4. Switching settings: the old connection must stay closed, and a failed switch must not break the session.
  const urlBefore = await A.ev("app.client.apiUrl");
  R.failedSwitch_threw = await A.ev(`app.connectLive('http://127.0.0.1:${base + 9}', 'x').then(() => false, () => true)`);
  R.failedSwitch_sessionIntact = { sameClient: (await A.ev("app.client.apiUrl")) === urlBefore, syncLoopRunning: await A.ev("!!app.syncTimer"), wsOpen: await A.ev("app.client.ws?.readyState === 1") };
  R.failedSwitch_aHearsB = await aHearsB(15000);
  await A.ev(`(window.__old = app.client, app.connectLive('http://127.0.0.1:${dave.apiPort}', '${dave.token}').then(() => true))`);
  await sleep(8000);
  R.afterSwitch_oldClientStillDeliveringGossip = await A.ev("(() => { let n = 0; const o = window.__old; if (!o.onGossip) return 0; const orig = o.onGossip; o.onGossip = (...a) => { n++; return orig(...a); }; return new Promise(r => setTimeout(() => r(n), 6000)); })()");
  R.afterSwitch_oldConnectionStaysClosed = await A.ev("!(window.__old.ws && window.__old.ws.readyState <= 1)");

  // 5. Simulated offline: no reconnect while offline, immediate reconnect when back online.
  if (await A.ev("typeof app.client.pause === 'function'")) {
    await A.ev("app.toggleSimulateOffline().then(() => true)");
    await A.ev("(app.client.ws?.close(), true)");
    await sleep(5000);
    R.offline_noReconnect = await A.ev("!(app.client.ws && app.client.ws.readyState <= 1)");
    await A.ev("app.toggleSimulateOffline().then(() => true)");
    await sleep(3000);
    R.online_reconnected = await A.ev("app.client.ws?.readyState === 1");
  }
  for (const C of [A, B]) C.ws.close();
} catch (e) { R.error = e.message; }
finally {
  console.log(JSON.stringify(R, null, 2));
  verdict(R, [
    ["baseline: Alice hears Bob", () => !!R.baseline_aHearsB],
    ["status pill says RECONNECTING while the daemon is down", () => /RECONNECTING/.test(R.down_statusPill)],
    ["canvas recovers after a daemon restart", () => !!R.afterRestart_aHearsB && !/RECONNECTING/.test(R.afterRestart_statusPill)],
    ["archivist serves pins after its daemon restarts", () => R.archivist_servesPinAfterDaemonRestart === true],
    ["canvas recovers from a frozen daemon", () => !!R.afterFreeze_aHearsB],
    ["failed switch reports an error", () => R.failedSwitch_threw === true],
    ["failed switch leaves the session working", () => allTrue(R.failedSwitch_sessionIntact) && !!R.failedSwitch_aHearsB],
    ["replaced connection stays closed and silent", () => R.afterSwitch_oldClientStillDeliveringGossip === 0 && R.afterSwitch_oldConnectionStaysClosed === true],
    ["no reconnect while simulated offline", () => R.offline_noReconnect === true],
    ["reconnects when back online", () => R.online_reconnected === true],
  ]);
  for (const p of procs) { try { p.kill("SIGCONT"); p.kill("SIGKILL"); } catch {} }
  await sleep(800); fs.rmSync(TMP, { recursive: true, force: true });
}
