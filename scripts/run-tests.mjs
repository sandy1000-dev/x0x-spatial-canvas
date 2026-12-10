#!/usr/bin/env node
// Runs every test in scripts/ one after another and prints a pass/fail summary.
//
//   node scripts/run-tests.mjs                 all tests (needs x0xd, Node 20+, Google Chrome)
//   node scripts/run-tests.mjs --quick         only the browser tests (no x0xd needed, ~1 min)
//   node scripts/run-tests.mjs privacy gossip  only tests whose names contain these words
//
// Each test's full output is saved to a log folder; the output of a failing test is also printed.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPTS, "..");
const CANVAS = path.join(ROOT, "canvas.html");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

// name, what it covers, arguments, needs x0xd daemons
const TESTS = [
  ["func-test", "UI functions still work", [CANVAS], false],
  ["mock-two-tab", "Mock-mode sync between two tabs", [CANVAS], false],
  ["modal-text", "Snapshot dialog explains what is left out", [CANVAS], false],
  ["inspector-typing", "Typing survives syncs; conflict warning", [CANVAS], false],
  ["xss-test", "No code injection from peer data or archives", [CANVAS], false],
  ["origin-test", "Dev server only answers its own origin", [ROOT], false],
  ["verify-e2e", "Merge logic against two real daemons", [], true],
  ["live-e2e", "Archivist authorisation, identity spoofing, layer moves", [ROOT], true],
  ["converge-e2e", "Simultaneous edits converge; removals stick", [ROOT], true],
  ["privacy-e2e", "Restricted layers stay out of snapshots", [ROOT], true],
  ["crosslayer-e2e", "No cross-layer takeover, leak or clock freeze", [ROOT], true],
  ["identity-e2e", "Snapshots and archives name nobody", [ROOT], true],
  ["pin-retry-e2e", "Pin requests survive an offline Archivist", [ROOT], true],
  ["token-url-e2e", "The API token never travels in links", [ROOT], true],
  ["gossip-e2e", "Live messages are encrypted; key rotation", [ROOT], true],
  ["reconnect-e2e", "Recovery from daemon restarts and freezes", [ROOT], true],
];
const TIMEOUT_MS = 10 * 60 * 1000;

const args = process.argv.slice(2);
const quick = args.includes("--quick");
const filters = args.filter((a) => !a.startsWith("--"));
let selected = TESTS.filter(([name, , , live]) => (!quick || !live) && (!filters.length || filters.some((f) => name.includes(f))));
if (!selected.length) { console.error("No tests match " + args.join(" ")); process.exit(2); }

// Check prerequisites up front, so a missing tool is reported once and clearly.
const problems = [];
if (Number(process.versions.node.split(".")[0]) < 20) problems.push(`Node 20 or newer is needed (this is ${process.version}).`);
if (!fs.existsSync(CHROME)) problems.push("Google Chrome was not found in /Applications.");
if (selected.some((t) => t[3]) && spawnSync("x0xd", ["--version"], { stdio: "ignore" }).error)
  problems.push("x0xd is not on your PATH. Install it, or run with --quick to skip the live tests.");
if (problems.length) { for (const p of problems) console.error("✗ " + p); process.exit(2); }

const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "x0x-canvas-test-logs-"));
console.log(`Running ${selected.length} test${selected.length === 1 ? "" : "s"}${quick ? " (quick: browser tests only)" : ""}. Logs: ${logDir}\n`);

function run([name, , testArgs]) {
  return new Promise((resolve) => {
    const started = Date.now();
    const logPath = path.join(logDir, name + ".log");
    const out = fs.openSync(logPath, "w");
    // Own process group, so a timeout also stops the Chrome and x0xd processes the test started.
    const child = spawn(process.execPath, [path.join(SCRIPTS, name + ".mjs"), ...testArgs], { cwd: ROOT, stdio: ["ignore", out, out], detached: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, "SIGKILL"); } catch {} }, TIMEOUT_MS);
    child.on("exit", (code) => {
      clearTimeout(timer); fs.closeSync(out);
      const log = fs.readFileSync(logPath, "utf8");
      // A test passes only if it exited cleanly AND printed its own PASS line.
      const ok = !timedOut && code === 0 && (/^PASS: /m.test(log) || /ALL \d+ END-TO-END CHECKS PASSED/.test(log));
      resolve({ name, ok, secs: Math.round((Date.now() - started) / 1000), log, timedOut, code });
    });
  });
}

const results = [];
for (const t of selected) {
  const tty = process.stdout.isTTY;
  if (tty) process.stdout.write(`  … ${t[0].padEnd(17)} ${t[1]}`);
  const r = await run(t);
  results.push(r);
  process.stdout.write(`${tty ? "\r" : ""}  ${r.ok ? "✓" : "✗"} ${t[0].padEnd(17)} ${t[1]}  (${r.secs}s)\n`);
  if (!r.ok) {
    const why = r.timedOut ? `timed out after ${TIMEOUT_MS / 60000} min` : `exit code ${r.code}`;
    console.log(`\n----- ${t[0]} failed (${why}); last 40 lines of output -----`);
    console.log(r.log.trimEnd().split("\n").slice(-40).join("\n"));
    console.log(`----- full log: ${path.join(logDir, t[0] + ".log")} -----\n`);
  }
}

const failed = results.filter((r) => !r.ok);
const mins = Math.round(results.reduce((s, r) => s + r.secs, 0) / 6) / 10;
console.log(`\n${failed.length ? "FAILED" : "PASSED"}: ${results.length - failed.length} of ${results.length} tests passed in ${mins} min.`);
if (quick) console.log("Live tests were skipped (--quick). Run without --quick before merging.");
process.exit(failed.length ? 1 : 0);
