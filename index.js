"use strict";
require("dotenv").config();

/**
 * ECL Profile Stats Refresh Worker
 * ──────────────────────────────────────────────────────────────────────────
 * Standalone Railway service. Connects directly to the same Postgres DB as
 * the ECL website and re-fetches lzyumi stats for every verified player
 * whose data is older than REFRESH_STALE_HOURS hours.
 *
 * Calls lzyumi DIRECTLY – deploy this service to an Asian Railway region
 * (Singapore / Tokyo) so the IP is not blocked by lzyumi.
 *
 * Required env vars (set in Railway):
 *   DATABASE_URL       – same Postgres connection string as the website
 *
 * Optional env vars:
 *   POLL_INTERVAL_MINUTES    – how often to check for stale profiles (default 20)
 *   BATCH_SIZE               – profiles per poll cycle (default 5)
 *   REFRESH_STALE_HOURS      – hours before a profile is considered stale (default 12)
 *   PORT                     – HTTP port for Railway health checks (default 3000)
 *   DB_SSL                   – set to "false" to disable Postgres SSL
 */

const crypto = require("node:crypto");
const http   = require("node:http");
const axios  = require("axios");
const { Pool } = require("pg");
const { createWorker } = require("./refresh");

// ─────────────────────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────────────────────

const DATABASE_URL = process.env.DATABASE_URL;

const POLL_INTERVAL_MS =
  parseFloat(process.env.POLL_INTERVAL_MINUTES || "20") * 60 * 1000;
const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || "5", 10);
const REFRESH_STALE_MS =
  parseFloat(process.env.REFRESH_STALE_HOURS || "12") * 60 * 60 * 1000;
const LZYUMI_TIMEOUT_MS = 20000;
const DELAY_BETWEEN_MS = 2000;
const HTTP_PORT = parseInt(process.env.PORT || "3000", 10);

const LZYUMI_BASE = "https://a.2025lol.top/lzyumi/lol/info";

const CHINA_SERVERS = [
  { id: 1,  name: "艾欧尼亚" },
  { id: 14, name: "黑色玫瑰" },
  { id: 31, name: "峡谷之巅" },
  { id: 30, name: "男爵领域" },
  { id: 3,  name: "祖安" },
  { id: 4,  name: "诺克萨斯" },
  { id: 16, name: "慕里玛" },
];

function getChinaServer(areaId) {
  const server = CHINA_SERVERS.find((s) => s.id === areaId);
  if (!server) throw new Error("Unsupported server");
  return server;
}

// ─────────────────────────────────────────────────────────────────────────────
// lzyumi direct API helpers (mirrors lib/lzyumi.ts on the website)
// ─────────────────────────────────────────────────────────────────────────────

function createLzyumiSignature() {
  const now = new Date();
  const m  = String(now.getMonth() + 1);
  const d  = String(now.getDate());
  const h  = String(now.getHours());
  const mi = String(now.getMinutes());
  const s  = String(now.getSeconds());
  const src =
    "dld" + m.padStart(2,"0") + "o" + d.padStart(2,"0") +
    "u"   + h.padStart(2,"0") + "d" + mi.padStart(2,"0") +
    "o"   + s.padStart(2,"0") + "dld";
  const lzyumiSign = crypto.createHash("md5").update(src).digest("hex");
  const signStr = `${m}${d}${h}${mi}${s}${m.length*3}${d.length*3}${h.length*3}${mi.length*3}${s.length*3}`;
  return { lzyumiSign, signStr };
}

async function lzyumiFetch(url) {
  const res = await axios.get(url, {
    timeout: LZYUMI_TIMEOUT_MS,
    maxRedirects: 0,
    headers: {
      Accept: "application/json, text/plain, */*",
      Referer: "https://a.2025lol.top/",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    },
  });
  return res.data;
}

async function fetchInfo({ nickname, areaId, openId, allCount, filter }) {
  const server = getChinaServer(areaId);
  const { lzyumiSign, signStr } = createLzyumiSignature();
  // lzyumi requires # to be encoded as *~*~* (not %23)
  const encodedNick = encodeURIComponent(nickname.replace(/#/g, "*~*~*"));
  const url =
    `${LZYUMI_BASE}?nickname=${encodedNick}&allCount=${allCount}` +
    `&areaId=${server.id}&areaName=${encodeURIComponent(server.name)}` +
    `&seleMe=1&filter=${filter}&openId=${encodeURIComponent(openId)}&lzyumiSign=${lzyumiSign}&signStr=${signStr}`;
  return lzyumiFetch(url);
}

async function fetchRecent({ openId, areaId }) {
  const { lzyumiSign, signStr } = createLzyumiSignature();
  const url =
    `${LZYUMI_BASE}/getPlayerRecentStat?openId=${encodeURIComponent(openId)}` +
    `&areaId=${areaId}&lzyumiSign=${lzyumiSign}&signStr=${signStr}`;
  return lzyumiFetch(url);
}

const { runBatch } = createWorker({
  fetchInfo, fetchRecent, areaIds: CHINA_SERVERS.map(server => server.id),
  staleMs: REFRESH_STALE_MS, batchSize: BATCH_SIZE, delayMs: DELAY_BETWEEN_MS,
});
// Lock-guard (prevents overlapping batches if a poll fires while one is running)
// ─────────────────────────────────────────────────────────────────────────────

let isRunning = false;
let lastRunAt = null;
let lastSuccessfulRefreshAt = null;
let lastResult = null;

async function runWithLock(pool) {
  if (isRunning) {
    console.log("[refresh] Previous batch still running – skipping this tick.");
    return { skipped: true };
  }
  isRunning = true;
  try {
    lastRunAt = new Date().toISOString();
    lastResult = await runBatch(pool);
    if (lastResult.lastSavedAt) lastSuccessfulRefreshAt = lastResult.lastSavedAt;
    console.log("[refresh] Batch finished", lastResult);
    return lastResult;
  } catch {
    console.error("[refresh] Batch unavailable.");
    lastResult = { error: "batch_unavailable" };
    return lastResult;
  } finally {
    isRunning = false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP server – Railway health check + manual trigger
// ─────────────────────────────────────────────────────────────────────────────

function startHttpServer(pool) {
  const server = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");

    // POST /refresh → manual trigger
    if (req.method === "POST" && req.url === "/refresh") {
      console.log("[refresh] Manual trigger via HTTP POST /refresh");
      void runWithLock(pool);
      res.writeHead(202);
      res.end(JSON.stringify({ ok: true, message: "Refresh triggered." }));
      return;
    }

    // GET / → status / health check
    res.writeHead(200);
    res.end(
      JSON.stringify({
        ok: true,
        service: "ecl-refresh-worker",
        isRunning,
        lastRunAt,
        lastSuccessfulRefreshAt,
        lastResult,
        config: {
          pollIntervalMinutes: POLL_INTERVAL_MS / 60000,
          batchSize: BATCH_SIZE,
          staleWindowHours: REFRESH_STALE_MS / 3600000,
        },
      }),
    );
  });

  server.listen(HTTP_PORT, () => {
    console.log(`[refresh] HTTP server listening on port ${HTTP_PORT}`);
    console.log(`[refresh]   Health check : GET  http://localhost:${HTTP_PORT}/`);
    console.log(`[refresh]   Manual run   : POST http://localhost:${HTTP_PORT}/refresh`);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Boot
// ─────────────────────────────────────────────────────────────────────────────

if (!DATABASE_URL) {
  console.error("[refresh] ✗ DATABASE_URL is not set. Add it to Railway env vars.");
  process.exit(1);
}

console.log("[refresh] ECL Refresh Worker starting...");
console.log(`[refresh]   lzyumi         : direct (${LZYUMI_BASE})`);
console.log(`[refresh]   Poll interval  : every ${POLL_INTERVAL_MS / 60000} minutes`);
console.log(`[refresh]   Batch size     : ${BATCH_SIZE} profiles`);
console.log(`[refresh]   Stale window   : ${REFRESH_STALE_MS / 3600000} hours`);
console.log(`[refresh]   lzyumi timeout : ${LZYUMI_TIMEOUT_MS / 1000} seconds`);

const sslEnabled = process.env.DB_SSL !== "false";
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: sslEnabled ? { rejectUnauthorized: false } : false,
  max: 3,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  statement_timeout: 15000,
  lock_timeout: 5000,
});

pool.on("error", () => {
  console.error("[refresh] Postgres pool error.");
});

// Test DB connection on startup
pool.query("SELECT 1").then(() => {
  console.log("[refresh] ✓ Postgres connected.");
}).catch(() => {
  console.error("[refresh] Postgres connection failed.");
  process.exit(1);
});

startHttpServer(pool);

// Initial run – wait 20 s so Postgres connection fully settles
setTimeout(() => {
  console.log("[refresh] Running initial batch...");
  runWithLock(pool);
}, 20000);

// Recurring poll
setInterval(() => runWithLock(pool), POLL_INTERVAL_MS);
