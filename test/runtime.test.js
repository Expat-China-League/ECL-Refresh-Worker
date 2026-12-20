"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");

test("overlapping triggers skip the active batch and failures preserve the last successful save", async () => {
  const savedAt = "2026-03-04T05:06:07.123Z";
  const target = {
    id: "fixture", revision: "1", previousStamp: null, previousRanks: [],
    riotName: "Example", riotTag: "TEST", chinaServerId: 1, openId: "fixture-account",
  };
  let handler, poll, release;
  const pending = new Promise(resolve => { release = resolve; });
  let batches = 0;
  let saves = 0;

  class Pool {
    on() {}
    async query(sql) {
      if (sql === "SELECT 1") return { rows: [] };
      if (sql.includes('UPDATE "AccountProfile"')) {
        saves++;
        return { rowCount: 1, rows: [{ savedAt }] };
      }
      batches++;
      if (batches === 1) await pending;
      if (batches > 2) throw new Error("Database unavailable");
      return { rows: [{ ...target, id: "fixture-" + batches }] };
    }
  }

  const modules = {
    "./refresh": require("../refresh"),
    "node:crypto": require("node:crypto"),
    dotenv: { config() {} },
    pg: { Pool },
    "node:http": { createServer(callback) { handler = callback; return { listen() {} }; } },
    axios: {
      async get(request) {
        if (batches === 2) throw new Error("Provider unavailable");
        const filter = /[?&]filter=(\d+)/.exec(request)?.[1];
        if (!filter) return { data: { code: 1, data: { recentState: { kda: 2 } } } };
        return { data: {
          code: 1,
          battleInfo: {
            areaId: 1, openId: target.openId, nameInfoNew: "Example#TEST",
            mapOneInfoList: ["Solo/Duo", "Flex"].map(type =>
              ({ type, tier: "Gold I", winPoint: 8, wins: 3, losses: 1 })),
          },
          data: [{ gameId: "game-" + filter, championId: 42, queueId: filter === "3" ? 440 : 420, isWin: 1 }],
        } };
      },
    },
  };
  vm.runInNewContext(readFileSync(require.resolve("../index.js"), "utf8"), {
    require: name => modules[name],
    process: { env: { DATABASE_URL: "fixture" }, exit() { assert.fail("Unexpected exit"); } },
    console: { log() {}, error() {} },
    setTimeout() {},
    setInterval(callback) { poll = callback; },
  });

  async function request(method = "GET", url = "/") {
    let status, body;
    await handler({ method, url }, {
      setHeader() {},
      writeHead(code) { status = code; },
      end(json) { body = JSON.parse(json); },
    });
    assert.equal(status, method === "GET" ? 200 : 202);
    return body;
  }

  const first = poll();
  const running = await request();
  assert.equal(running.isRunning, true);
  assert.equal(running.lastSuccessfulRefreshAt, null);
  await request("POST", "/refresh");
  assert.equal(batches, 1);
  release();
  await first;
  const success = await request();
  assert.equal(success.isRunning, false);
  assert.equal(success.lastResult.refreshed, 1);
  assert.equal(success.lastResult.lastSavedAt, savedAt);
  assert.equal(success.lastSuccessfulRefreshAt, savedAt);

  await poll();
  const failed = await request();
  assert.equal(failed.lastResult.failed, 1);
  assert.equal(failed.lastResult.lastSavedAt, null);
  assert.equal(failed.lastSuccessfulRefreshAt, savedAt);

  await poll();
  const unavailable = await request();
  assert.equal(unavailable.lastResult.error, "batch_unavailable");
  assert.equal(unavailable.lastSuccessfulRefreshAt, savedAt);
  assert.equal(unavailable.isRunning, false);
  assert.equal(saves, 1);
});
