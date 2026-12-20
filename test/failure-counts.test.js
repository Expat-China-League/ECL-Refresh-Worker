"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createWorker } = require("../refresh");

test("rejected profiles count only fixed causes, with no writes or upstream values", async () => {
  const hidden = "never-emit-this";
  const cases = {
    timeout: () => { throw Object.assign(new Error(hidden), { code: "ETIMEDOUT" }); },
    rateLimited: () => { throw { response: { status: 429, data: hidden } }; },
    httpError: () => { throw { response: { status: 502, data: hidden } }; },
    transport: () => { throw new Error(hidden); },
    invalidEnvelope: () => hidden,
    providerRefusal: () => ({ code: 7, message: hidden }),
    unresolved: () => ({ code: 1, battleInfo: null }),
    identityConflict: info => ({ code: 1, battleInfo: { ...info, openId: "other" } }),
    visibility: info => ({ code: 1, battleInfo: info, hidden: true }),
    missingIdentity: () => ({ code: 1, battleInfo: {} }),
    missingHistory: info => ({ code: 1, battleInfo: info, data: null }),
    lostHistory: info => ({ code: 1, battleInfo: info, data: [] }),
    oversizedHistory: info => ({ code: 1, battleInfo: info, data: new Array(11).fill({}) }),
    invalidData: info => ({ code: 1, battleInfo: info, data: [{ extra: hidden }] }),
  };
  const names = Object.keys(cases);
  const rows = names.map(name => ({
    id: name, revision: "1", riotName: name, riotTag: "FIX",
    chinaServerId: 1, openId: hidden, hadGames: true,
  }));
  let queries = 0, calls = 0;
  const worker = createWorker({
    batchSize: rows.length, delayMs: 0, areaIds: [1], staleMs: 3600000,
    async fetchInfo({ nickname, areaId }) {
      calls++;
      const name = nickname.split("#")[0] || "unresolved";
      return cases[name]({ areaId, openId: hidden, nameInfoNew: name + "#FIX" });
    },
    async fetchRecent() { assert.fail("Unexpected supplement"); },
  });
  const result = await worker.runBatch({
    async query() { queries++; return { rows }; },
  });
  assert.equal(queries, 1);
  assert.equal(calls, rows.length + 2); // Only the explicit miss tried both fallbacks.
  assert.equal(result.failed, rows.length);
  assert.equal(result.failures.profile, rows.length);
  assert.equal(result.refreshed, 0);
  assert.equal(result.lastSavedAt, null);
  assert.deepEqual(result.failureReasons, Object.fromEntries(names.map(name => [name, 1])));
  assert.ok(!JSON.stringify(result).includes(hidden));
});
