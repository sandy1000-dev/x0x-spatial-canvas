#!/usr/bin/env node
/**
 * Local Static Server + Optional Direct Wallet & File-Staging Bridge
 *
 * Strictly bound to 127.0.0.1 so `canvas.html` gets clean CORS access to local
 * `x0xd` daemons, plus optional one-click:
 *   - POST /api/stage-file      (stages dropped browser file bytes for x0xd /files/send)
 *   - POST /api/autonomi/cost   (runs `ant file cost --json`)
 *   - POST /api/autonomi/upload (runs `ant file upload --public --json` using SECRET_KEY env)
 *
 * Usage:
 *   node scripts/dev-server.js [--port 8787] [--simulate-autonomi]
 */

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

let port = 8787;
let simulateAutonomi = false;
const antBin = process.env.ANT_BIN || "ant";
const evmNetwork = process.env.ANT_EVM_NETWORK || "";

for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--port") port = Number(process.argv[++i]) || 8787;
  else if (process.argv[i] === "--simulate-autonomi") simulateAutonomi = true;
}

const STAGE_DIR = path.join(os.tmpdir(), "x0x-canvas-staged-files");
fs.mkdirSync(STAGE_DIR, { recursive: true });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml"
};

function isAllowedTransferPath(p) {
  if (!p) return false;
  const resolved = path.resolve(p);
  const home = os.homedir();
  const allowedRoots = [
    path.resolve(STAGE_DIR),
    path.resolve(ROOT_DIR, ".tmp-test-peers"),
    path.resolve(home, "Downloads", "x0x"),
    path.resolve(home, "Library", "Application Support"),
    path.resolve(home, ".local", "share")
  ];
  const inRoot = allowedRoots.some(r => resolved.startsWith(r + path.sep));
  if (!inRoot) return false;
  // Require path to be inside a transfers or staged-files directory for extra safety
  return resolved.includes(`${path.sep}transfers${path.sep}`) ||
         resolved.startsWith(path.resolve(STAGE_DIR) + path.sep) ||
         resolved.startsWith(path.resolve(home, "Downloads", "x0x") + path.sep);
}

function findTransferFileBySha256(targetSha) {
  if (!targetSha || !/^[0-9a-f]{64}$/i.test(targetSha)) return null;
  const dirs = [
    STAGE_DIR,
    path.join(os.homedir(), "Downloads", "x0x")
  ];
  // Check .tmp-test-peers/*/data/transfers
  const tmpPeers = path.join(ROOT_DIR, ".tmp-test-peers");
  if (fs.existsSync(tmpPeers)) {
    for (const d of fs.readdirSync(tmpPeers)) {
      dirs.push(path.join(tmpPeers, d, "data", "transfers"));
      dirs.push(path.join(tmpPeers, d, "home", "Downloads", "x0x"));
    }
  }
  // Check default x0x data dirs
  for (const base of [path.join(os.homedir(), "Library", "Application Support"), path.join(os.homedir(), ".local", "share")]) {
    if (fs.existsSync(base)) {
      for (const d of fs.readdirSync(base)) {
        if (d === "x0x" || d.startsWith("x0x-")) dirs.push(path.join(base, d, "transfers"));
      }
    }
  }
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const fn of fs.readdirSync(dir)) {
      if (fn.startsWith("._")) continue;
      const fp = path.join(dir, fn);
      try {
        if (!fs.statSync(fp).isFile()) continue;
        const hash = crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
        if (hash.toLowerCase() === targetSha.toLowerCase()) return fp;
      } catch {}
    }
  }
  return null;
}

function readBodyJSON(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) { reject(new Error("Payload too large (>25MB)")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch (e) { reject(new Error("Invalid JSON body")); }
    });
    req.on("error", reject);
  });
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(body);
}

function writeStagedFile(filename, b64) {
  const safe = path.basename(filename || "upload.bin").replace(/[^a-zA-Z0-9._-]/g, "_");
  const outPath = path.join(STAGE_DIR, `${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${safe}`);
  const buf = Buffer.from(b64, "base64");
  fs.writeFileSync(outPath, buf);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  return { path: outPath, size: buf.length, sha256 };
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    return res.end();
  }

  const url = new URL(req.url, `http://127.0.0.1:${port}`);

  try {
    if (req.method === "GET" && url.pathname === "/api/transfer-file") {
      const reqPath = url.searchParams.get("path");
      const reqSha = url.searchParams.get("sha256");
      let filePath = null;
      if (reqPath && isAllowedTransferPath(reqPath) && fs.existsSync(reqPath)) {
        filePath = path.resolve(reqPath);
      } else if (reqSha) {
        filePath = findTransferFileBySha256(reqSha);
      }
      if (!filePath || !fs.existsSync(filePath)) {
        return sendJSON(res, 404, { error: "Transfer file not found locally (accept the P2P transfer first or wait for completion)" });
      }
      const buf = fs.readFileSync(filePath);
      if (reqSha) {
        const actual = crypto.createHash("sha256").update(buf).digest("hex");
        if (actual.toLowerCase() !== reqSha.toLowerCase()) {
          return sendJSON(res, 409, { error: "SHA-256 verification mismatch on local file" });
        }
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME[ext] || "application/octet-stream",
        "Content-Length": buf.length,
        "Access-Control-Allow-Origin": "*",
        "Content-Disposition": `inline; filename="${path.basename(filePath).replace(/"/g, "")}"`
      });
      return res.end(buf);
    }

    if (req.method === "POST" && url.pathname === "/api/stage-file") {
      const body = await readBodyJSON(req);
      if (!body.content_b64) return sendJSON(res, 400, { error: "content_b64 required" });
      const staged = writeStagedFile(body.filename, body.content_b64);
      return sendJSON(res, 200, { ok: true, ...staged });
    }

    if (req.method === "POST" && url.pathname === "/api/autonomi/cost") {
      const body = await readBodyJSON(req);
      if (!body.content_b64) return sendJSON(res, 400, { error: "content_b64 required" });
      const staged = writeStagedFile(body.filename || "snapshot.html", body.content_b64);
      if (simulateAutonomi) {
        return sendJSON(res, 200, { ok: true, simulated: true, bytes: staged.size, estimated_ant: "0.000012 (simulated)", sha256: staged.sha256 });
      }
      const cliArgs = [];
      if (evmNetwork) cliArgs.push("--evm-network", evmNetwork);
      cliArgs.push("file", "cost", "--json", staged.path);
      const { stdout, stderr } = await execFileAsync(antBin, cliArgs, { timeout: 60_000 });
      try { return sendJSON(res, 200, { ok: true, quote: JSON.parse(stdout.trim()) }); }
      catch { return sendJSON(res, 200, { ok: true, output: (stdout + stderr).trim() }); }
    }

    if (req.method === "POST" && url.pathname === "/api/autonomi/upload") {
      const body = await readBodyJSON(req);
      if (!body.content_b64) return sendJSON(res, 400, { error: "content_b64 required" });
      const staged = writeStagedFile(body.filename || "snapshot.html", body.content_b64);

      if (simulateAutonomi) {
        return sendJSON(res, 200, {
          ok: true,
          simulated: true,
          dataMap: `ant://${staged.sha256}`,
          sha256: staged.sha256,
          note: "Simulated Autonomi Data Map (--simulate-autonomi)"
        });
      }

      if (!process.env.SECRET_KEY) {
        return sendJSON(res, 400, {
          error: "Autonomi wallet SECRET_KEY environment variable is not set. Export SECRET_KEY for live uploads, restart dev-server with --simulate-autonomi for dry-run testing, or use Delegated Archivist Mode (#pin-request)."
        });
      }

      const cliArgs = [];
      if (evmNetwork) cliArgs.push("--evm-network", evmNetwork);
      cliArgs.push("file", "upload", "--public", "--json", staged.path);
      const { stdout, stderr } = await execFileAsync(antBin, cliArgs, { env: process.env, timeout: 300_000 });
      const combined = `${stdout}\n${stderr}`;
      let parsed = null;
      try { parsed = JSON.parse(stdout.trim()); } catch {}
      const addr =
        parsed?.address || parsed?.data_map || parsed?.datamap ||
        (combined.match(/\b([0-9a-fA-F]{64})\b/) || [])[1];
      if (!addr) return sendJSON(res, 500, { error: `Could not parse Data Map from ant output: ${combined.slice(0, 260)}` });
      return sendJSON(res, 200, {
        ok: true,
        simulated: false,
        dataMap: addr.startsWith("ant://") ? addr : `ant://${addr}`,
        sha256: staged.sha256
      });
    }

    // Serve static workspace files (canvas.html, templates/*.json)
    let relPath = decodeURIComponent(url.pathname === "/" ? "/canvas.html" : url.pathname);
    const fullPath = path.resolve(ROOT_DIR, "." + relPath);
    if (!fullPath.startsWith(ROOT_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Not found");
    }
    const ext = path.extname(fullPath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(fullPath).pipe(res);
  } catch (err) {
    const detail = err.stderr || err.stdout || err.message;
    sendJSON(res, 500, { error: String(detail).trim().slice(0, 400) });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[dev-server] Serving canvas.html at http://127.0.0.1:${port}/canvas.html`);
  console.log(`[dev-server] Autonomi mode: ${simulateAutonomi ? "SIMULATED (--simulate-autonomi)" : (process.env.SECRET_KEY ? "LIVE WALLET (SECRET_KEY detected)" : "No SECRET_KEY set (quote/staging enabled; pass --simulate-autonomi or set SECRET_KEY for uploads)")}`);
});
