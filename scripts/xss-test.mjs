// Headless-Chrome check for peer-data injection in canvas.html (mock mode).
// Usage: node xss-test.mjs <path-to-canvas.html> <cdp-port>
import { verdict, allTrue, cleanScan } from "./lib/verdict.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const file = path.resolve(process.argv[2]);
const cdpPort = Number(process.argv[3] || 9333);
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-chrome-prof-"));

const chrome = spawn(CHROME, [
  "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
  "--no-first-run", "--no-default-browser-check", "--allow-file-access-from-files", "about:blank"
], { stdio: "ignore" });

const sleep = ms => new Promise(r => setTimeout(r, ms));
let wsUrl;
for (let i = 0; i < 50 && !wsUrl; i++) {
  await sleep(200);
  try {
    const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    wsUrl = list.find(t => t.type === "page")?.webSocketDebuggerUrl;
  } catch {}
}
const ws = new WebSocket(wsUrl);
await new Promise(r => ws.addEventListener("open", r));
let id = 0; const pending = new Map(); const beacons = [];
ws.addEventListener("message", ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === "Network.requestWillBeSent") {
    const u = m.params.request.url;
    if (/evil\.example/.test(u)) beacons.push(u);
  }
});
const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const evalJs = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};

await send("Network.enable");
await send("Page.enable");
await send("Page.navigate", { url: `${pathToFileURL(file).href}?mode=mock&name=Victim` });
for (let i = 0; i < 50; i++) { await sleep(150); if (await evalJs("!!(window.app && app.mode === 'mock' && app.layers.length)").catch(() => false)) break; }

const results = await evalJs(`(async () => {
  const out = {};
  const L = app.layers[0].groupId;
  const P = (n) => "x');window.__pwned=(window.__pwned||[]).concat(" + n + ");('";
  const IMG = (n) => '<img src=x onerror="window.__pwned=(window.__pwned||[]).concat(' + n + ')">';
  // Malicious template (as if synced via meta:template:*)
  app.applyRemoteKV(L, "meta:template:evil", {
    id: "evil", name: "Evil", lamport: 1e6, updatedAt: Date.now(), updatedBy: "attacker", syncTaskList: true,
    cardTypes: [{ id: P(1), label: "T", color: "red;background:url(https://evil.example/t)", icon: "x" }],
    statuses: [{ id: P(2), label: "S", color: "red;background:url(https://evil.example/s)" }],
    edgeLabels: ["e"], customFieldSchema: []
  });
  app.boardMeta.activeTemplateId = "evil";
  // Malicious card + edge + snapshot (as if synced from a peer's CRDT writes)
  const clk = [1e6, Date.now(), "attacker"];
  const fc = {}; for (const f of ["type","title","body","x","y","w","h","status","checked","tags","color","customFields","assignee","deleted","layerId"]) fc[f] = clk;
  app.applyRemoteKV(L, "card:evil", {
    id: P(3), layerId: L, type: P(1), status: P(2), title: "Evil", body: "body $' $& </script><script>window.__pwned=['archive']</script> <!--<script>",
    x: '0" onmouseover="x" data-z="', y: 10, w: 280, h: 200, color: "red;background:url(https://evil.example/c)",
    tags: [IMG(4)], lamport: 1e6, authorName: IMG(5), customFields: {}, deleted: false, fieldClocks: fc,
    attachments: [{ id: P(6), name: "evil.pdf", mime: "text/html", size: IMG(7), sha256: "ab" }],
    updatedAt: Date.now(), updatedBy: "attacker"
  });
  const evilId = P(3);
  const good = app.addCard(app.getActiveTemplate().cardTypes[0].id, 400, 10, { title: "Good" });
  app.applyRemoteKV(L, "edge:evil", { id: P(8), layerId: L, from: evilId, to: good.id, label: IMG(9), color: "red;background:url(https://evil.example/e)", lamport: 1e6, updatedAt: Date.now(), directed: true, deleted: false });
  app.applyRemoteKV(L, "snapshot:evil", { id: "snap_evil", title: "s", dataMap: "ant://x", cardCount: IMG(10), mode: "m", publishedBy: "a", publishedAt: Date.now() });
  app.handleGossip("x", { kind: "cursor", agentId: "peer1", name: "P", color: "red;background:url(https://evil.example/p)", x: "1px) url(https://evil.example/x", y: 2 }, "peer1");

  // Render every view and click everything clickable that references the evil card
  const clickAll = (sel) => document.querySelectorAll(sel).forEach(el => { try { el.click(); } catch {} });
  for (const v of ["canvas", "kanban", "timeline"]) {
    app.setView(v);
    await new Promise(r => setTimeout(r, 50));
    clickAll(".kanban-card, .timeline-row");
    clickAll('[data-act="claimAgentCard"], [data-act="lockAgentCard"]');
    clickAll('[onclick*="selectCard"], [onclick*="claimAgentCard"]'); // old-style inline handlers, if any
  }
  out.selectedAfterKanbanClick = app.selectedCardId === evilId;
  app.selectCard(evilId);                      // inspector render
  await new Promise(r => setTimeout(r, 50));
  clickAll('#inspector-body [data-act="toggleLinkMode"], #inspector-body [onclick*="toggleLinkMode"]');
  app.cancelLinkMode();
  app.openModal("snapshot-modal"); app.closeModal("snapshot-modal");
  app.openModal("groups-modal"); app.closeModal("groups-modal");
  document.querySelectorAll("#edges-svg path.edge-path").forEach(p => p.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));

  // File viewer: peer says "evil.pdf" but bytes are HTML with mime text/html
  await app.openFileViewer({ blob: new Blob(["<script>parent.__pwned=(parent.__pwned||[]).concat('viewer')<\\/script>"], { type: "text/html" }), name: "evil.pdf", mime: "text/html" });
  await new Promise(r => setTimeout(r, 600));
  out.viewerBlobType = (await fetch(app._viewingFile.blobUrl)).headers.get("content-type");
  app.closeModal("file-viewer-modal");

  // Frozen archive round-trip
  const html = app.buildFrozenHTMLString(app.buildSnapshotPayload());
  const doc = new DOMParser().parseFromString(html, "text/html");
  const snapEl = doc.getElementById("x0x-canvas-snapshot");
  let parsed = null; try { parsed = JSON.parse(snapEl.textContent); } catch (e) { out.archiveParseError = String(e); }
  out.archiveScriptCount = doc.querySelectorAll("script").length;
  out.archiveBodyRoundTrips = !!parsed && parsed.cards.some(c => c.body === "body $' $& </script><script>window.__pwned=['archive']</script> <!--<script>");
  out.archiveHtml = html;

  out.pwned = window.__pwned || null;
  out.cssUrlInDom = [...document.querySelectorAll("[style]")].map(e => e.getAttribute("style")).filter(s => /url\\(/i.test(s));
  out.edgeD = [...document.querySelectorAll("#edges-svg path.edge-path")].map(p => p.getAttribute("d")).filter(d => /onmouseover|"/.test(d)).length;
  out.edgeHasInjectedAttr = [...document.querySelectorAll("#edges-svg path")].some(p => p.hasAttribute("onmouseover"));
  return out;
})()`);

const archivePath = path.join(os.tmpdir(), `x0x-canvas-archive-${path.basename(path.dirname(file))}-${Date.now()}.html`);
fs.writeFileSync(archivePath, results.archiveHtml);
delete results.archiveHtml;

// Open the exported archive as a standalone file and make sure it loads and runs nothing injected
await send("Page.navigate", { url: pathToFileURL(archivePath).href });
await sleep(1500);
results.archiveOpens = await evalJs("!!(window.app && app.mode === 'archive' && app.cards.size >= 2)").catch(e => "error: " + e.message);
results.archivePwned = await evalJs("window.__pwned || null").catch(() => "n/a");
results.beaconRequests = beacons;

console.log(JSON.stringify(results, null, 2));
const R = results;
verdict(R, [
  ["no injected code ran in the canvas", () => R.pwned === null],
  ["no injected code ran in the exported archive", () => R.archivePwned === null],
  ["no peer-supplied url() reached inline styles", () => Array.isArray(R.cssUrlInDom) && R.cssUrlInDom.length === 0],
  ["edge paths carry no injected attributes", () => R.edgeD === 0 && R.edgeHasInjectedAttr === false],
  ["no beacon requests left the page", () => Array.isArray(R.beaconRequests) && R.beaconRequests.length === 0],
  ["file viewer never serves peer bytes as HTML", () => typeof R.viewerBlobType === "string" && !/html/i.test(R.viewerBlobType)],
  ["archive adds no extra script tags", () => R.archiveScriptCount === 2],
  ["archive keeps the hostile card body intact", () => R.archiveBodyRoundTrips === true],
  ["archive opens on its own", () => R.archiveOpens === true],
]);
ws.close(); chrome.kill("SIGKILL");
await sleep(300);
fs.rmSync(profile, { recursive: true, force: true });
fs.rmSync(archivePath, { force: true });
