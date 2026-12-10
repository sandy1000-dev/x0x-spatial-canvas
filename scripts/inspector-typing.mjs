// Two mock-mode tabs: does typing in the inspector survive syncs from the other tab?
// Usage: node inspector-typing.mjs <path-to-canvas.html> <cdpPort>
import { verdict, allTrue, cleanScan } from "./lib/verdict.mjs";
import os from "node:os"; import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process"; import fs from "node:fs"; import path from "node:path";
const file = path.resolve(process.argv[2]); const cdpPort = Number(process.argv[3] || 9371);
const dir = path.dirname(fileURLToPath(import.meta.url));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-insp-prof-"));
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "--no-first-run", "about:blank"], { stdio: "ignore" });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function attach(url) {
  let t; for (let i = 0; i < 50 && !t; i++) { await sleep(200); try { t = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json(); } catch {} }
  const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise(r => ws.addEventListener("open", r));
  let id = 0; const pend = new Map(); ws.addEventListener("message", e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async expr => { const m = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }); if (m.result?.exceptionDetails) throw new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 300)); return m.result?.result?.value; };
  for (let i = 0; i < 50; i++) { await sleep(150); if (await ev("!!(window.app && app.mode==='mock' && app.layers.length)")) break; }
  const type = async text => { await send("Page.bringToFront"); await send("Input.insertText", { text }); };
  const key = async (k, code, keyCode) => { await send("Page.bringToFront"); await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: keyCode }); await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: keyCode }); };
  return { ws, ev, type, key, send };
}
const url = `${pathToFileURL(file).href}?mode=mock`;
const A = await attach(url + "&name=TabA"); await sleep(500);
const B = await attach(url + "&name=TabB");
await sleep(4000);
const R = {};
const st = () => A.ev(`(() => { const a = document.activeElement; return { title: document.getElementById('ins-title')?.value, body: document.getElementById('ins-body')?.value, focused: a?.id || null, caret: a?.selectionStart ?? null, hint: !!document.querySelector('.ins-conflict-hint') }; })()`);
try {
  const ids = await A.ev(`(() => { const t = app.getActiveTemplate().cardTypes[0].id;
    const x = app.addCard(t, 100, 100, { title: 'Card X', body: 'x body' }).id;
    const y = app.addCard(t, 400, 100, { title: 'Card Y', body: 'y body' }).id; return { x, y }; })()`);
  for (let i = 0; i < 40 && !(await B.ev(`app.cards.has('${ids.x}') && app.cards.has('${ids.y}')`)); i++) await sleep(250);
  await A.ev(`(() => { app.selectCard('${ids.x}'); const el = document.getElementById('ins-title'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); return true; })()`);
  await A.type(" — draft");

  // T1: another tab edits a DIFFERENT card while A is typing
  await B.ev(`app.updateCardFields('${ids.y}', { title: 'Card Y edited by B' })`);
  await sleep(3000);
  R.T1_otherCardEdited = await st();

  // T2: another tab edits a different FIELD of the same card
  await A.ev(`(() => { const el = document.getElementById('ins-title'); if (el) { el.focus(); el.setSelectionRange(4, 4); } return true; })()`);
  await B.ev(`app.updateCardFields('${ids.x}', { body: 'body from B' })`);
  await sleep(3000);
  R.T2_sameCardOtherField = { ...(await st()), bobTitleWhileATyping: await B.ev(`app.cards.get('${ids.x}').title`) };

  // T3: Tab out of the title: it commits, reaches B, and focus lands on the next field
  await A.ev(`(() => { const el = document.getElementById('ins-title'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); return true; })()`);
  await A.key("Tab", "Tab", 9);
  await sleep(2500);
  R.T3_tabCommits = { ...(await st()), bobSeesTitle: await B.ev(`app.cards.get('${ids.x}').title`) };

  // T4: both edit the body at once; A is still typing when B's edit arrives
  await A.ev(`(() => { const el = document.getElementById('ins-body'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); return true; })()`);
  await A.type(" + A draft");
  await B.ev(`app.updateCardFields('${ids.x}', { body: 'B rewrote the body' })`);
  await sleep(3000);
  R.T4_sameFieldWhileTyping = await st();
  await A.ev(`document.getElementById('ins-body').blur(), true`);
  await sleep(2500);
  R.T4_afterBlur = { hintGone: !(await A.ev("!!document.querySelector('.ins-conflict-hint')")), aBody: await A.ev(`app.cards.get('${ids.x}').body`), bBody: await B.ev(`app.cards.get('${ids.x}').body`) };

  // T5: a draft restored after a redraw is still saved when the field loses focus without more typing
  await A.ev(`(() => { const el = document.getElementById('ins-title'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); return true; })()`);
  await A.type(" v2");
  await B.ev(`app.updateCardFields('${ids.x}', { status: app.getActiveTemplate().statuses.slice(-1)[0].id })`);
  await sleep(3000);
  await A.ev(`document.getElementById('ins-title').blur(), true`);
  await sleep(2500);
  R.T5_restoredDraftSaves = { aTitle: await A.ev(`app.cards.get('${ids.x}').title`), bTitle: await B.ev(`app.cards.get('${ids.x}').title`) };
} catch (e) { R.error = e.message; }
console.log(JSON.stringify(R, null, 2));
const D = "Card X — draft", MERGED = "body from B + A draft";
verdict(R, [
  ["T1 draft and caret survive an edit to another card", () => R.T1_otherCardEdited.title === D && R.T1_otherCardEdited.focused === "ins-title" && R.T1_otherCardEdited.caret === D.length && !R.T1_otherCardEdited.hint],
  ["T2 draft survives an edit to another field of the same card", () => R.T2_sameCardOtherField.title === D && R.T2_sameCardOtherField.body === "body from B" && R.T2_sameCardOtherField.focused === "ins-title" && !R.T2_sameCardOtherField.hint],
  ["T2 unsaved draft is not sent to peers", () => R.T2_sameCardOtherField.bobTitleWhileATyping === "Card X"],
  ["T3 Tab saves the draft and peers see it", () => R.T3_tabCommits.bobSeesTitle === D],
  ["T4 same-field edit keeps the draft and shows a warning", () => R.T4_sameFieldWhileTyping.body === MERGED && R.T4_sameFieldWhileTyping.focused === "ins-body" && R.T4_sameFieldWhileTyping.hint === true],
  ["T4 warning clears and both peers agree after blur", () => R.T4_afterBlur.hintGone && R.T4_afterBlur.aBody === MERGED && R.T4_afterBlur.bBody === MERGED],
  ["T5 restored draft saves", () => R.T5_restoredDraftSaves.aTitle === D + " v2" && R.T5_restoredDraftSaves.bTitle === D + " v2"],
]);
A.ws.close(); B.ws.close(); chrome.kill("SIGKILL"); await sleep(300); fs.rmSync(profile, { recursive: true, force: true });
