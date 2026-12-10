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
 *   - GET  /api/daemon?name=  (hands this server's own canvas page the x0xd API token, so
 *                               links never need to carry it; see "Connecting to x0xd" below)
 *
 * Usage:
 *   node scripts/dev-server.js [--port 8787] [--simulate-autonomi] [--allow-origin http://host:port]
 *                              [--daemon name=host:port,/path/to/api-token ...]
 *
 * Connecting to x0xd: a link with ?token= puts the daemon's API token in browser history (and
 * anywhere the address bar is shown or logged). Instead, this server reads the token file itself
 * and gives it only to its own page: open canvas.html?daemon=<name>. Each --daemon names one;
 * without any, "default" is this machine's own x0xd (its api.port and api-token files), if present.
 *
 * Security model: the /api/* endpoints can spend Autonomi wallet funds (SECRET_KEY) and read
 * received P2P files, so they only answer this server's own origin (the page it serves).
 *   - Host header must be 127.0.0.1:<port> or localhost:<port> (blocks DNS-rebinding).
 *   - Browser requests from any other origin are refused (Origin / Sec-Fetch-Site checks).
 *     Pass --allow-origin (repeatable) if you deliberately serve canvas.html from elsewhere
 *     and point it here with ?bridge=.
 *   - Only canvas.html, templates/ and demo-investigation/ are served as static files
 *     (never dotfiles such as .tmp-test-peers/<peer>/data/api-token or .git/).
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

const extraAllowedOrigins = new Set();
const daemons = new Map(); // name -> { api, tokenFile } (api null = read the default daemon's api.port)

for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--port") port = Number(process.argv[++i]) || 8787;
  else if (process.argv[i] === "--simulate-autonomi") simulateAutonomi = true;
  else if (process.argv[i] === "--allow-origin") {
    const o = String(process.argv[++i] || "").replace(/\/+$/, "");
    if (/^https?:\/\/[^/]+$/.test(o)) extraAllowedOrigins.add(o);
    else { console.error(`[dev-server] Ignoring invalid --allow-origin "${o}" (expected http(s)://host:port)`); }
  } else if (process.argv[i] === "--daemon") {
    const spec = String(process.argv[++i] || "");
    const m = /^([A-Za-z0-9_-]{1,32})=([A-Za-z0-9.:[\]-]+),(.+)$/.exec(spec);
    if (m) daemons.set(m[1], { api: m[2], tokenFile: path.resolve(m[3]) });
    else console.error(`[dev-server] Ignoring invalid --daemon "${spec.replace(/,.*/, ",…")}" (expected name=host:port,/path/to/api-token)`);
  }
}

function defaultX0xDataDir() {
  return process.platform === "darwin"
    ? path.join(os.homedir(), "Library", "Application Support", "x0x")
    : path.join(os.homedir(), ".local", "share", "x0x");
}
if (!daemons.size && fs.existsSync(path.join(defaultX0xDataDir(), "api-token"))) {
  daemons.set("default", { api: null, tokenFile: path.join(defaultX0xDataDir(), "api-token") });
}

/** The API address and token of a named daemon, read fresh (tokens survive restarts, ports may not). */
function daemonConnection(name) {
  const d = daemons.get(name);
  if (!d) return null;
  let api = d.api;
  if (!api) {
    try { api = fs.readFileSync(path.join(defaultX0xDataDir(), "api.port"), "utf8").trim(); } catch { api = "127.0.0.1:12700"; }
  }
  let token = "";
  try { token = fs.readFileSync(d.tokenFile, "utf8").trim(); } catch {}
  if (!token) return null;
  return { name, api: /^https?:\/\//.test(api) ? api : `http://${api}`, token };
}

const ALLOWED_HOSTS = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
const SELF_ORIGINS = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
const isAllowedOrigin = (o) => SELF_ORIGINS.has(o) || extraAllowedOrigins.has(o);

/**
 * Decide whether a request may proceed. Returns null if OK, or [status, message] to refuse.
 * Browsers always attach Origin to cross-origin fetches and to every POST, and modern browsers
 * attach Sec-Fetch-Site to everything (including <img>/navigation GETs that carry no Origin).
 * Non-browser clients (curl, scripts) send neither and are allowed: they already run locally.
 */
function checkRequestOrigin(req, isApi) {
  const host = String(req.headers.host || "").toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) return [421, `Refusing request for unexpected Host "${host}"`];
  if (!isApi) return null;
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (!isAllowedOrigin(origin)) return [403, `Origin "${origin}" is not allowed to use this bridge`];
    return null;
  }
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") {
    return [403, `Cross-site request refused (Sec-Fetch-Site: ${site})`];
  }
  return null;
}

/** CORS headers only for explicitly allowed *other* origins; same-origin needs none. */
function corsHeaders(req) {
  const origin = req.headers.origin;
  if (origin && extraAllowedOrigins.has(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin"
    };
  }
  return { "Vary": "Origin" };
}

// Static files that may be served. Everything else (dotfiles, .tmp-test-peers/, .git/,
// scripts/, archivist-agent.js, ...) is 404.
function isServableStatic(relPosix) {
  if (relPosix.split("/").some(seg => seg.startsWith("."))) return false;
  return relPosix === "canvas.html" ||
    /^templates\/[A-Za-z0-9._-]+\.json$/.test(relPosix) ||
    /^demo-investigation\/[A-Za-z0-9._-]+$/.test(relPosix);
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

/**
 * Directories where x0xd / this bridge put P2P transfer files. Only x0x's own data dirs
 * (x0x, x0x-<instance>) are included — not every app's folder under Application Support.
 */
function listTransferDirs() {
  const home = os.homedir();
  const dirs = [STAGE_DIR, path.join(home, "Downloads", "x0x")];
  const tmpPeers = path.join(ROOT_DIR, ".tmp-test-peers");
  if (fs.existsSync(tmpPeers)) {
    for (const d of fs.readdirSync(tmpPeers)) {
      dirs.push(path.join(tmpPeers, d, "data", "transfers"));
      dirs.push(path.join(tmpPeers, d, "home", "Downloads", "x0x"));
    }
  }
  for (const base of [path.join(home, "Library", "Application Support"), path.join(home, ".local", "share")]) {
    if (fs.existsSync(base)) {
      for (const d of fs.readdirSync(base)) {
        if (d === "x0x" || d.startsWith("x0x-")) dirs.push(path.join(base, d, "transfers"));
      }
    }
  }
  return dirs;
}

function realpathOrNull(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

function isAllowedTransferPath(p) {
  if (!p || typeof p !== "string") return false;
  // Resolve symlinks so a link inside a transfers dir can't point elsewhere on disk.
  const real = realpathOrNull(path.resolve(p));
  if (!real) return false;
  if (path.basename(real).startsWith(".")) return false;
  return listTransferDirs().some(dir => {
    const root = realpathOrNull(dir);
    return root && real.startsWith(root + path.sep);
  });
}

function findTransferFileBySha256(targetSha) {
  if (!targetSha || !/^[0-9a-f]{64}$/i.test(targetSha)) return null;
  const dirs = listTransferDirs();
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
    "X-Content-Type-Options": "nosniff",
    ...(res.req ? corsHeaders(res.req) : {})
  });
  res.end(body);
}

// Received P2P files are attacker-supplied. Serve them only as inert types, sandboxed, so that
// even navigating to /api/transfer-file directly can never run script on this origin.
const TRANSFER_SAFE_MIME = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif",
  ".webp": "image/webp", ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8",
  ".csv": "text/plain; charset=utf-8", ".json": "text/plain; charset=utf-8"
};

function writeStagedFile(filename, b64) {
  const safe = path.basename(filename || "upload.bin").replace(/[^a-zA-Z0-9._-]/g, "_");
  const outPath = path.join(STAGE_DIR, `${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${safe}`);
  const buf = Buffer.from(b64, "base64");
  fs.writeFileSync(outPath, buf);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  return { path: outPath, size: buf.length, sha256 };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const isApi = url.pathname.startsWith("/api/");

  const refused = checkRequestOrigin(req, isApi || req.method === "OPTIONS");
  if (refused) {
    res.writeHead(refused[0], { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
    return res.end(refused[1]);
  }

  if (req.method === "OPTIONS") {
    // Only reached for allowed origins; same-origin requests never preflight.
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }

  // POSTs must be JSON: a cross-site <form> can't send that without a CORS preflight.
  if (isApi && req.method === "POST" && !/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) {
    return sendJSON(res, 415, { error: "Content-Type must be application/json" });
  }

  try {
    if (req.method === "GET" && url.pathname === "/api/daemon") {
      // The token is for this server's own page only: never for --allow-origin pages, which
      // may use the file bridge but are not trusted with the daemon itself.
      if (req.headers.origin !== undefined && !SELF_ORIGINS.has(req.headers.origin)) {
        return sendJSON(res, 403, { error: "Only this server's own canvas page may ask for a daemon token" });
      }
      const name = url.searchParams.get("name") || "default";
      const conn = daemonConnection(name);
      if (!conn) {
        return sendJSON(res, 404, { error: `No daemon "${name.slice(0, 32)}" here`, daemons: Array.from(daemons.keys()) });
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...corsHeaders(req) });
      return res.end(JSON.stringify(conn));
    }

    if (req.method === "GET" && url.pathname === "/api/transfer-file") {
      const reqPath = url.searchParams.get("path");
      const reqSha = url.searchParams.get("sha256");
      let filePath = null;
      if (reqPath && isAllowedTransferPath(reqPath)) {
        filePath = fs.realpathSync(path.resolve(reqPath));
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
        "Content-Type": TRANSFER_SAFE_MIME[ext] || "application/octet-stream",
        "Content-Length": buf.length,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
        ...corsHeaders(req),
        "Content-Disposition": `inline; filename="${path.basename(filePath).replace(/[^A-Za-z0-9._ -]/g, "_")}"`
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

    // Serve static workspace files: allowlist only (canvas.html, templates/*.json, demo-investigation/*)
    const notFound = () => {
      res.writeHead(404, { "Content-Type": "text/plain", "X-Content-Type-Options": "nosniff" });
      return res.end("Not found");
    };
    if (req.method !== "GET" && req.method !== "HEAD") return notFound();
    let relPosix;
    try { relPosix = decodeURIComponent(url.pathname === "/" ? "/canvas.html" : url.pathname); }
    catch { return notFound(); }
    relPosix = path.posix.normalize(relPosix).replace(/^\/+/, "");
    if (relPosix.includes("\0") || relPosix.split("/").includes("..") || !isServableStatic(relPosix)) return notFound();
    const fullPath = realpathOrNull(path.join(ROOT_DIR, ...relPosix.split("/")));
    const rootReal = realpathOrNull(ROOT_DIR);
    if (!fullPath || !rootReal || !fullPath.startsWith(rootReal + path.sep) || !fs.statSync(fullPath).isFile()) return notFound();
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "X-Content-Type-Options": "nosniff" });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(fullPath).pipe(res);
  } catch (err) {
    const detail = err.stderr || err.stdout || err.message;
    sendJSON(res, 500, { error: String(detail).trim().slice(0, 400) });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[dev-server] Serving canvas.html at http://127.0.0.1:${port}/canvas.html`);
  for (const name of daemons.keys()) {
    console.log(`[dev-server] Daemon "${name}": open http://127.0.0.1:${port}/canvas.html${name === "default" ? "" : `?daemon=${name}`}`);
  }
  console.log(`[dev-server] Autonomi mode: ${simulateAutonomi ? "SIMULATED (--simulate-autonomi)" : (process.env.SECRET_KEY ? "LIVE WALLET (SECRET_KEY detected)" : "No SECRET_KEY set (quote/staging enabled; pass --simulate-autonomi or set SECRET_KEY for uploads)")}`);
});
