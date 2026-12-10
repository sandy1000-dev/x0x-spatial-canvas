// Live test for review item 5: the x0xd API token must not travel in links (browser history,
// screen shares, logs). The dev server hands the token to its own page only.
// Usage: node token-url-e2e.mjs <dir with canvas.html and scripts/dev-server.js> [portBase]
import { verdict } from "./lib/verdict.mjs";
import os from "node:os"; import { fileURLToPath } from "node:url";
import fs from "node:fs"; import path from "node:path"; import http from "node:http"; import { spawn } from "node:child_process";
const ROOT = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const base = Number(process.argv[3] || 30000);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-token-")); const procs = []; const servers = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function api(port, token, method, route) { const r = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} }); const t = await r.text(); if (!r.ok) throw new Error(`${method} ${route} ${r.status} ${t}`); return t ? JSON.parse(t) : {}; }
async function waitFor(fn, label, ms = 25000) { const s = Date.now(); let e; while (Date.now() - s < ms) { try { const v = await fn(); if (v) return v; } catch (x) { e = x; } await sleep(300); } throw new Error("timeout: " + label + (e ? " " + e.message : "")); }
async function startNode(name, a, q) { const nd = path.join(TMP, name); fs.mkdirSync(path.join(nd, "data"), { recursive: true }); fs.mkdirSync(path.join(nd, "home"), { recursive: true });
  fs.writeFileSync(path.join(nd, "c.toml"), `instance_name="${name}"\nnetwork_id="x0x.testnet"\ndata_dir="${path.join(nd, "data")}"\nbind_address="127.0.0.1:${q}"\napi_address="127.0.0.1:${a}"\nbootstrap_peers=[]\n`);
  procs.push(spawn("x0xd", ["--config", path.join(nd, "c.toml"), "--no-hard-coded-bootstrap", "--disable-peer-cache", "--skip-update-check"], { env: { ...process.env, HOME: path.join(nd, "home") }, stdio: "ignore" }));
  await waitFor(() => api(a, null, "GET", "/health"), name); const tokenFile = path.join(nd, "data", "api-token"); const token = fs.readFileSync(tokenFile, "utf8").trim();
  return { apiPort: a, token, tokenFile, agentId: (await api(a, token, "GET", "/agent")).agent_id }; }

// Chrome with a record of every URL the page requests or opens a socket to.
async function openChrome(cdpPort) {
  procs.push(spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${path.join(TMP, "chrome-" + cdpPort)}`, "--no-first-run", "about:blank"], { stdio: "ignore" }));
  const wsUrl = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find(t => t.type === "page")?.webSocketDebuggerUrl, "chrome");
  const ws = new WebSocket(wsUrl); await new Promise(r => ws.addEventListener("open", r));
  let id = 0; const pend = new Map(); const urls = [];
  ws.addEventListener("message", e => { const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
    if (m.method === "Network.requestWillBeSent") urls.push(m.params.request.url + " referer=" + (m.params.request.headers?.Referer || ""));
    if (m.method === "Network.webSocketCreated") urls.push(m.params.url);
  });
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send("Network.enable");
  const ev = async e => { const r = await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300)); return r.result.result.value; };
  const go = url => send("Page.navigate", { url });
  const history = async () => ((await send("Page.getNavigationHistory")).result?.entries || []).map(e => e.url);
  return { ev, go, ws, urls, history };
}
// A raw request to the dev server with chosen headers (fetch can't set Host).
function raw(port, route, headers = {}) {
  return new Promise(resolve => {
    const req = http.request({ host: "127.0.0.1", port, path: route, method: "GET", headers }, res => { let b = ""; res.on("data", c => b += c); res.on("end", () => resolve({ status: res.statusCode, body: b })); });
    req.on("error", e => resolve({ status: 0, body: e.message })); req.end();
  });
}

const R = {};
try {
  const alice = await startNode("alice", base + 1, base + 101);
  const httpPort = base + 50; const otherPort = base + 51;
  const self = `http://127.0.0.1:${httpPort}`;
  const devLog = path.join(TMP, "dev.log"); const devFd = fs.openSync(devLog, "a");
  procs.push(spawn("node", [path.join(ROOT, "scripts", "dev-server.js"), "--port", String(httpPort), "--simulate-autonomi",
    "--daemon", `alice=127.0.0.1:${alice.apiPort},${alice.tokenFile}`, "--daemon", `default=127.0.0.1:${alice.apiPort},${alice.tokenFile}`,
    "--allow-origin", `http://127.0.0.1:${otherPort}`], { stdio: ["ignore", devFd, devFd] }));
  await waitFor(async () => (await fetch(`${self}/canvas.html`)).ok, "dev-server");
  // Another website on this machine (also one the dev server lets use its file bridge).
  const other = http.createServer((q, s) => { s.writeHead(200, { "Content-Type": "text/html" }); s.end("<!doctype html><title>other site</title>"); });
  await new Promise(r => other.listen(otherPort, "127.0.0.1", r)); servers.push(other);

  const isLive = C => C.ev(`!!(window.app && app.mode === 'live' && app.agentId === '${alice.agentId}')`);
  const tokenSeen = C => C.urls.filter(u => u.includes(alice.token));

  // T1: ?daemon= link connects, and the token is in no URL the browser ever loads.
  const A = await openChrome(base + 60);
  await A.go(`${self}/canvas.html?daemon=alice&name=Alice`);
  R.T1_connects = await waitFor(() => isLive(A), "daemon link live", 20000).catch(() => false);
  R.T1_tokenInRequestUrls = tokenSeen(A);
  R.T1_tokenInHistory = (await A.history()).filter(u => u.includes(alice.token));
  // T2: a reload keeps working.
  await A.ev(`window.__beforeReload = true`);
  await A.ev(`location.reload(), true`).catch(() => {});
  await waitFor(() => A.ev(`!window.__beforeReload`), "page reloaded");
  R.T2_reloadConnects = await waitFor(() => isLive(A), "reload live", 20000).catch(() => false);

  // T3: a plain link uses the dev server's "default" daemon.
  const B = await openChrome(base + 61);
  await B.go(`${self}/canvas.html`);
  R.T3_plainLinkConnects = await waitFor(() => isLive(B), "plain link live", 20000).catch(() => false);

  // T4: an unknown daemon name fails clearly.
  await B.go(`${self}/canvas.html?daemon=nobody`);
  await sleep(4000);
  R.T4_unknownDaemon = { live: await B.ev(`!!(window.app && app.mode === 'live')`), message: await B.ev(`document.body.innerText.includes('nobody')`) };

  // T5: an old ?token= link still connects, but the token leaves the address bar at once and
  // the user is warned; the tab can still reload.
  const C = await openChrome(base + 62);
  await C.go(`${self}/canvas.html?api=127.0.0.1:${alice.apiPort}&token=${alice.token}&name=Alice`);
  R.T5_legacyConnects = await waitFor(() => isLive(C), "legacy live", 20000).catch(() => false);
  R.T5_addressBarClean = !(await C.ev(`location.href`)).includes(alice.token);
  R.T5_sessionHistoryClean = (await C.history()).every(u => !u.includes(alice.token));
  R.T5_warned = await C.ev(`[...document.querySelectorAll('#toast-stack .toast')].some(t => /API token/.test(t.textContent))`);
  await C.ev(`window.__beforeReload = true`);
  await C.ev(`location.reload(), true`).catch(() => {});
  await waitFor(() => C.ev(`!window.__beforeReload`), "page reloaded");
  R.T5_reloadConnects = await waitFor(() => isLive(C), "legacy reload live", 20000).catch(() => false);

  // T6: nobody else gets the token: other websites, allowed bridge origins, rebinding hosts.
  const leaks = r => r.body.includes(alice.token);
  const checks = {
    ownPage: await raw(httpPort, "/api/daemon?name=alice", { Origin: self, "Sec-Fetch-Site": "same-origin" }),
    otherSite: await raw(httpPort, "/api/daemon?name=alice", { Origin: "http://evil.example" }),
    allowedBridgeOrigin: await raw(httpPort, "/api/daemon?name=alice", { Origin: `http://127.0.0.1:${otherPort}` }),
    crossSiteNavigation: await raw(httpPort, "/api/daemon?name=alice", { "Sec-Fetch-Site": "cross-site" }),
    rebindingHost: await raw(httpPort, "/api/daemon?name=alice", { Host: `evil.example:${httpPort}` }),
  };
  R.T6_status = Object.fromEntries(Object.entries(checks).map(([k, v]) => [k, v.status]));
  R.T6_onlyOwnPageGetsToken = leaks(checks.ownPage) && !leaks(checks.otherSite) && !leaks(checks.allowedBridgeOrigin) && !leaks(checks.crossSiteNavigation) && !leaks(checks.rebindingHost);
  // The same from a real page on the allowed bridge origin, in Chrome.
  const D = await openChrome(base + 63);
  await D.go(`http://127.0.0.1:${otherPort}/`);
  await waitFor(() => D.ev(`document.title === 'other site'`), "other site");
  R.T6_browserFromAllowedOrigin = await D.ev(`fetch('${self}/api/daemon?name=alice').then(r => r.text()).then(t => t.includes('${alice.token}') ? 'GOT TOKEN' : 'refused').catch(e => 'blocked: ' + e.message)`);
  R.T6_devServerLogClean = !fs.readFileSync(devLog, "utf8").includes(alice.token);
  for (const X of [A, B, C, D]) X.ws.close();
} catch (e) { R.error = e.message; }
finally {
  console.log(JSON.stringify(R, null, 2));
  verdict(R, [
    ["T1 a ?daemon= link connects", () => R.T1_connects === true],
    ["T1 the token is in no URL the browser loads", () => Array.isArray(R.T1_tokenInRequestUrls) && R.T1_tokenInRequestUrls.length === 0],
    ["T1 the token is not in the tab's history", () => Array.isArray(R.T1_tokenInHistory) && R.T1_tokenInHistory.length === 0],
    ["T2 reloading a ?daemon= tab reconnects", () => R.T2_reloadConnects === true],
    ["T3 a plain link uses the default daemon", () => R.T3_plainLinkConnects === true],
    ["T4 an unknown daemon name fails clearly", () => R.T4_unknownDaemon?.live === false && R.T4_unknownDaemon?.message === true],
    ["T5 an old ?token= link still connects", () => R.T5_legacyConnects === true],
    ["T5 the token leaves the address bar and tab history", () => R.T5_addressBarClean === true && R.T5_sessionHistoryClean === true],
    ["T5 the user is warned", () => R.T5_warned === true],
    ["T5 the tab still reconnects after a reload", () => R.T5_reloadConnects === true],
    ["T6 only the dev server's own page gets the token", () => R.T6_onlyOwnPageGetsToken === true],
    ["T6 a page on an allowed bridge origin can't read it", () => typeof R.T6_browserFromAllowedOrigin === "string" && R.T6_browserFromAllowedOrigin !== "GOT TOKEN"],
    ["T6 the dev server never logs the token", () => R.T6_devServerLogClean === true],
  ]);
  for (const s of servers) { try { s.close(); } catch {} }
  for (const p of procs) { try { p.kill("SIGKILL"); } catch {} }
  await sleep(800); fs.rmSync(TMP, { recursive: true, force: true });
}
