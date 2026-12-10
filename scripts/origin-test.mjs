import os from "node:os"; import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process"; import fs from "node:fs"; import path from "node:path";
// Dev-server lockdown (#2): only the canvas's own origin may call the local bridge.
// Usage: node origin-test.mjs [project dir]   (starts its own dev server on port 8799)
import { verdict } from "./lib/verdict.mjs";
const cdpPort = 9336; const dir = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv[2] || path.join(dir, ".."));
const server = spawn("node", [path.join(ROOT, "scripts", "dev-server.js"), "--port", "8799"], { stdio: "ignore" });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-chrome-prof-"));
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
const sleep = ms => new Promise(r => setTimeout(r, ms)); let wsUrl;
for (let i = 0; i < 50 && !wsUrl; i++) { await sleep(200); try { wsUrl = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find(t => t.type === "page")?.webSocketDebuggerUrl; } catch {} }
const ws = new WebSocket(wsUrl); await new Promise(r => ws.addEventListener("open", r));
let id = 0; const pending = new Map();
ws.addEventListener("message", ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const evalJs = async (e) => (await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result.result.value;
const probe = `(async () => { try { const r = await fetch("http://127.0.0.1:8799/api/autonomi/upload", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ filename: "t.txt", content_b64: "aGk=" }) }); return r.status + " " + (await r.text()).slice(0, 80); } catch (e) { return "blocked: " + e.message; } })()`;
await send("Page.navigate", { url: "http://127.0.0.1:8799/canvas.html?mode=mock" }); await sleep(1500);
const R = {};
R.sameOrigin = await evalJs(probe);
R.bridgeUrl = await evalJs("app.bridgeUrl");
await send("Page.navigate", { url: pathToFileURL(path.join(dir, "other.html")).href }); await sleep(800);
R.fileOrigin = await evalJs(probe);
await send("Page.navigate", { url: "http://localhost:9/" }); await sleep(800);
await send("Page.navigate", { url: "data:text/html,<p>x" }); await sleep(500);
R.dataOrigin = await evalJs(probe);
console.log(JSON.stringify(R, null, 2));
verdict(R, [
  ["the canvas page itself reaches the bridge", () => typeof R.sameOrigin === "string" && !R.sameOrigin.startsWith("blocked")],
  ["the canvas finds the bridge on its own origin", () => R.bridgeUrl === "http://127.0.0.1:8799"],
  ["a file:// page is blocked", () => R.fileOrigin.startsWith("blocked")],
  ["a data: page is blocked", () => R.dataOrigin.startsWith("blocked")],
]);
ws.close(); chrome.kill("SIGKILL"); server.kill(); await sleep(300); fs.rmSync(profile, { recursive: true, force: true });
