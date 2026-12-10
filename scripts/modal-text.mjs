// Snapshot dialog says which restricted cards are left out, and the opt-in box includes them.
// Usage: node modal-text.mjs <path-to-canvas.html>
import { verdict, allTrue, cleanScan } from "./lib/verdict.mjs";
import os from "node:os"; import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process"; import fs from "node:fs"; import path from "node:path";
const file = path.resolve(process.argv[2]); const port = 9361; const prof = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-mt-"));
const ch = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${prof}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let wsUrl; for (let i = 0; i < 50 && !wsUrl; i++) { try { wsUrl = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === "page")?.webSocketDebuggerUrl; } catch {} await sleep(200); }
const ws = new WebSocket(wsUrl); await new Promise(r => ws.addEventListener("open", r)); let id = 0; const pend = new Map();
ws.addEventListener("message", e => { const m = JSON.parse(e.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
const send = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async e => (await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result.result.value;
await send("Page.navigate", { url: pathToFileURL(file).href + "?mode=mock&name=T" }); await sleep(2500);
await ev(`(async () => { await app.createGroupLayerInternal("Ops Cell", "private_secure", "restricted"); const l = app.layers.find(x => x.name === "Ops Cell"); app.setActiveWriteLayer(l.groupId); app.addCard(app.getActiveTemplate().cardTypes[0].id, 10, 10, { title: "hidden" }); app.openModal('snapshot-modal'); return 1; })()`);
const R = {};
R.unticked = await ev(`document.getElementById('snapshot-scope-local').textContent`);
R.public = await ev(`document.getElementById('snapshot-scope-public').textContent`);
R.ticked = await ev(`(() => { const c = document.getElementById('snapshot-include-restricted'); c.click(); return document.getElementById('snapshot-scope-local').textContent; })()`);
console.log(JSON.stringify(R, null, 2));
verdict(R, [
  ["local download leaves out the restricted card by default", () => /Leaves out 1 card on 🔒 Ops Cell/.test(R.unticked)],
  ["public snapshot leaves out the restricted card", () => /Leaves out 1 card on 🔒 Ops Cell/.test(R.public)],
  ["ticking the box includes the restricted layer", () => /from 2 layers/.test(R.ticked) && !/Leaves out/.test(R.ticked)],
]);
ws.close(); ch.kill("SIGKILL"); await sleep(500); fs.rmSync(prof, { recursive: true, force: true });
