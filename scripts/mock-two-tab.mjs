// Mock mode: two tabs see each other and sync the same cards.
// Usage: node mock-two-tab.mjs <path-to-canvas.html>
import { verdict, allTrue, cleanScan } from "./lib/verdict.mjs";
import os from "node:os"; import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process"; import fs from "node:fs"; import path from "node:path";
const file = path.resolve(process.argv[2]); const cdpPort = 9351; const dir = path.dirname(fileURLToPath(import.meta.url));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-chrome-prof-"));
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function attach(url) {
  let t; for (let i = 0; i < 50 && !t; i++) { await sleep(200); try { t = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json(); } catch {} }
  const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise(r => ws.addEventListener("open", r));
  let id = 0; const pend = new Map(); ws.addEventListener("message", e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const ev = expr => new Promise(r => { const i = ++id; pend.set(i, m => r(m.result?.result?.value)); ws.send(JSON.stringify({ id: i, method: "Runtime.evaluate", params: { expression: expr, awaitPromise: true, returnByValue: true } })); });
  for (let i = 0; i < 50; i++) { await sleep(150); if (await ev("!!(window.app && app.mode==='mock' && app.layers.length)")) break; }
  return { ws, ev };
}
const url = `${pathToFileURL(file).href}?mode=mock`;
const A = await attach(url + "&name=TabA"); await sleep(500);
const B = await attach(url + "&name=TabB");
await sleep(9000);
const aId = await A.ev("app.agentId"), bId = await B.ev("app.agentId");
const R = {
  A_sees_B: await A.ev(`app.remotePeers.get('${bId}')?.name || null`),
  B_sees_A: await B.ev(`app.remotePeers.get('${aId}')?.name || null`),
  sameGroup: await A.ev("app.layers[0].groupId") === await B.ev("app.layers[0].groupId"),
  syncedCardCountA: await A.ev("app.getVisibleCards().length"), syncedCardCountB: await B.ev("app.getVisibleCards().length")
};
console.log(JSON.stringify(R, null, 2));
verdict(R, [
  ["tab A sees tab B", () => R.A_sees_B === "TabB"],
  ["tab B sees tab A", () => R.B_sees_A === "TabA"],
  ["both tabs share the layer", () => R.sameGroup === true],
  ["both tabs show the same cards", () => R.syncedCardCountA > 0 && R.syncedCardCountA === R.syncedCardCountB],
]);
A.ws.close(); B.ws.close(); chrome.kill("SIGKILL"); await sleep(300); fs.rmSync(profile, { recursive: true, force: true });
