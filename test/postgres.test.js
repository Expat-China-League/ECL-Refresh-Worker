"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");

const url = process.env.REFRESH_TEST_DATABASE_URL;
const fixtureUrl = "postgresql://fixture:fixture@127.0.0.1:55487/refresh_worker_fixture";
const day = 86_400_000;
const ranks = [
  { type: "Solo/Duo", tier: "Gold I", winPoint: 8, wins: 4, losses: 1 },
  { type: "Flex", tier: "Silver II", winPoint: 12, wins: 7, losses: 3 },
];

// Keep the table, enums, timestamps and connection search paths local to this run.
async function setup(t) {
  const { Client } = require("pg");
  const schema = "refresh_test_" + randomUUID().replaceAll("-", "");
  const clients = [];
  let created = false;
  t.after(async () => {
    try {
      if (created) await clients[0].query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await Promise.all(clients.map(client => client.end()));
    }
  });
  for (let i = 0; i < 2; i++) {
    const client = new Client({
      connectionString: fixtureUrl,
      connectionTimeoutMillis: 3000,
      ssl: false,
      options: `-c search_path=${schema} -c timezone=UTC -c statement_timeout=5000 -c lock_timeout=2000`,
    });
    await client.connect();
    clients.push(client);
    const { rows } = await client.query(`
      SELECT current_database() AS db, current_user AS role, current_setting('search_path') AS path
    `);
    assert.deepEqual(rows, [{ db: "refresh_worker_fixture", role: "fixture", path: schema }]);
    if (!i) {
      await client.query(`CREATE SCHEMA "${schema}"`);
      created = true;
    }
    assert.equal((await client.query("SELECT current_schema() AS name")).rows[0].name, schema);
  }
  assert.notEqual(clients[0].processID, clients[1].processID);
  await clients[0].query(`
    CREATE TYPE "AccountStatus" AS ENUM ('PENDING','ACTIVE','SUSPENDED');
    CREATE TYPE "VerificationStatus" AS ENUM ('VERIFIED','REJECTED');
    CREATE TABLE "AccountProfile" (
      id text PRIMARY KEY, "displayName" text NOT NULL, "riotName" text NOT NULL,
      "riotTag" text NOT NULL, "chinaServerId" integer, "openId" text,
      "accountStatus" "AccountStatus" NOT NULL, "verificationStatus" "VerificationStatus" NOT NULL,
      "lzyumiVerifiedAt" timestamp(3), "lzyumiLastLookupAt" timestamp(3), "updatedAt" timestamp(3) NOT NULL,
      "currentRank" text, "lzyumiRawProfile" jsonb, "lzyumiRankedGames" jsonb, "lzyumiRecentStat" jsonb
    )
  `);
  return clients;
}

async function seed(client, areaId = 1) {
  const old = new Date(Date.now() - 3 * day);
  old.setUTCMilliseconds(123);
  const meta = { _eclSnapshotVersion: 2, _eclFetchedAt: old.toISOString() };
  const games = [{ championId: 7, isWin: 2 }];
  const previous = ranks.map(row => ({ ...row, tier: "Bronze IV" }));
  await client.query('DELETE FROM "AccountProfile"');
  await client.query(`
    INSERT INTO "AccountProfile" (
      id, "displayName", "riotName", "riotTag", "chinaServerId", "openId",
      "accountStatus", "verificationStatus", "lzyumiVerifiedAt", "lzyumiLastLookupAt", "updatedAt",
      "currentRank", "lzyumiRawProfile", "lzyumiRankedGames", "lzyumiRecentStat"
    ) VALUES ($1,'Fixture','Fixture','TEST',$2,'fixture-account','ACTIVE','VERIFIED',$3,$3,$3,
              'Bronze IV',$4,$5,$6)
  `, [
    randomUUID(), areaId, meta._eclFetchedAt,
    { ...meta, battleInfo: { mapOneInfoList: previous }, data: games },
    { ...meta, soloGames: games, flexGames: games },
    { ...meta, data: { recentState: { kda: 1, common_use_champions: [] } } },
  ]);
}

async function snapshot(client) {
  // Compare the entire row and version so even a timestamp-only write is visible.
  const { rows } = await client.query(`
    SELECT p.xmin::text AS version, to_jsonb(p) AS profile,
           to_char(p."lzyumiLastLookupAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS stamp
      FROM "AccountProfile" p
  `);
  assert.equal(rows.length, 1);
  return rows[0];
}

function worker({ beforeInfo, champion = 42, kda = 2, ...options } = {}) {
  const { createWorker } = require("../refresh.js");
  return createWorker({
    areaIds: [1, 31], staleMs: day, batchSize: 1, delayMs: 0,
    async fetchInfo({ areaId, filter }) {
      await beforeInfo?.(filter);
      return {
        code: 1,
        battleInfo: { nameInfoNew: "Fixture#TEST", areaId, openId: "fixture-account", mapOneInfoList: ranks },
        data: [{ gameId: "id" + filter, championId: champion, isWin: 1, queueId: filter === 3 ? 440 : 420 }],
      };
    },
    async fetchRecent() {
      return { code: 1, data: { recentState: { kda } } };
    },
    ...options,
  });
}

function outcome({ checked, refreshed, failed, skipped }) {
  return { checked, refreshed, failed, skipped };
}

function checkReplacement({ profile, stamp }, champion, kda) {
  assert.equal(profile.currentRank, "Gold I");
  assert.equal(profile.openId, "fixture-account");
  assert.ok(Date.parse(stamp) > Date.now() - day);
  const { lzyumiRawProfile: raw, lzyumiRankedGames: games, lzyumiRecentStat: recent } = profile;
  for (const section of [raw, games, recent]) {
    assert.equal(section._eclSnapshotVersion, 2);
    assert.equal(section._eclFetchedAt, stamp);
    assert.doesNotMatch(JSON.stringify(section), /"gameId"|"openId"|"nameInfoNew"/);
  }
  assert.deepEqual(raw.battleInfo.mapOneInfoList, ranks);
  for (const cards of [raw.data, games.soloGames, games.flexGames]) {
    assert.deepEqual(cards, [{ championId: champion, isWin: 1 }]);
  }
  assert.equal(recent.data.recentState.kda, kda);
}

test("PostgreSQL conditional refresh", {
  skip: url === undefined && "Set REFRESH_TEST_DATABASE_URL to use the disposable local fixture",
}, async t => {
  // Never fall back to DATABASE_URL, a default connection, or a caller-supplied host.
  if (url !== fixtureUrl) throw new Error("Only the exact local refresh fixture URL is allowed");
  const [first, second] = await setup(t);

  for (const areaId of [1, 31]) {
    await t.test(`area ${areaId} replaces one stale snapshot and leaves a fresh row alone`, async () => {
      await seed(first, areaId);
      const instance = worker();
      assert.deepEqual(outcome(await instance.runBatch(first)), { checked: 1, refreshed: 1, failed: 0, skipped: 0 });
      const stored = await snapshot(second);
      checkReplacement(stored, 42, 2);
      assert.equal(stored.profile.chinaServerId, areaId);
      assert.equal((await instance.runBatch(first)).checked, 0);
      assert.deepEqual(await snapshot(second), stored);
    });
  }

  for (const [label, change] of [
    ["newer refresh", `"lzyumiLastLookupAt" = CURRENT_TIMESTAMP, "currentRank" = 'Diamond II'`],
    ["different data with unchanged millisecond timestamps", `"currentRank" = 'Diamond II'`],
    ["name change", `"riotName" = 'Renamed'`],
    ["tag change", `"riotTag" = 'NEW'`],
    ["account change", `"openId" = 'another-fixture'`],
    ["server change", `"chinaServerId" = 31`],
    ["suspension", `"accountStatus" = 'SUSPENDED'`],
    ["revoked verification", `"verificationStatus" = 'REJECTED'`],
  ]) {
    await t.test(`a late response cannot overwrite a concurrent ${label}`, async () => {
      await seed(first);
      const prior = await snapshot(first);
      let committed;
      const instance = worker({
        async beforeInfo(filter) {
          if (filter !== 1) return;
          // The candidate has been selected. Commit a different version before returning its response.
          await second.query(`UPDATE "AccountProfile" SET ${change}`);
          committed = await snapshot(second);
        },
      });
      const result = await instance.runBatch(first);
      assert.ok(committed);
      assert.notEqual(committed.version, prior.version);
      assert.equal(committed.profile.updatedAt, prior.profile.updatedAt);
      if (label !== "newer refresh") assert.equal(committed.stamp, prior.stamp);
      assert.deepEqual(outcome(result), { checked: 1, refreshed: 0, failed: 0, skipped: 1 });
      assert.deepEqual(await snapshot(second), committed);
    });
  }

  for (const [label, failureAt] of [["profile error", 1], ["timeout on the last history", 3]]) {
    await t.test(`${label} preserves every prior field including freshness`, async () => {
      await seed(first);
      const prior = await snapshot(second);
      let failed = false;
      const instance = worker({
        async beforeInfo(filter) {
          if (filter !== failureAt) return;
          failed = true;
          if (filter === 3) throw Object.assign(new Error("Fixture timeout"), { code: "ETIMEDOUT" });
          throw new Error("Fixture error");
        },
      });
      const result = await instance.runBatch(first);
      assert.ok(failed);
      assert.deepEqual(outcome(result), { checked: 1, refreshed: 0, failed: 1, skipped: 0 });
      assert.deepEqual(await snapshot(second), prior);
    });
  }

  await t.test("the first verified save can omit recent data when no prior data exists", async () => {
    await seed(first);
    await first.query('UPDATE "AccountProfile" SET "lzyumiLastLookupAt"=NULL, "lzyumiRawProfile"=NULL, "lzyumiRankedGames"=NULL, "lzyumiRecentStat"=NULL');
    const result = await worker({ async fetchRecent() { throw new Error("Timeout"); } }).runBatch(first);
    const stored = await snapshot(second);
    assert.equal(result.refreshed, 1);
    assert.equal(result.withoutRecent, 1);
    assert.equal(result.lastSavedAt, stored.stamp);
    assert.ok(stored.stamp);
    assert.equal(stored.profile.lzyumiRawProfile._eclFetchedAt, stored.stamp);
    assert.equal(stored.profile.lzyumiRankedGames._eclFetchedAt, stored.stamp);
    assert.equal(stored.profile.lzyumiRecentStat, null);
  });

  await t.test("a recent attempt timestamp cannot hide a missing profile", async () => {
    await seed(first);
    await first.query('UPDATE "AccountProfile" SET "lzyumiRawProfile"=NULL, "lzyumiLastLookupAt"=CURRENT_TIMESTAMP - interval \'1 minute\'');
    const before = await snapshot(second);
    const failed = worker({ async beforeInfo() { throw new Error("Offline"); } });
    assert.equal((await failed.runBatch(first)).failed, 1);
    assert.equal((await failed.runBatch(first)).checked, 0);
    assert.deepEqual(await snapshot(second), before);
    assert.equal((await worker().runBatch(first)).refreshed, 1);
    checkReplacement(await snapshot(second), 42, 2);
  });

  await t.test("losing existing recent data keeps the entire last success", async () => {
    await seed(first);
    const prior = await snapshot(first);
    const result = await worker({ async fetchRecent() { throw new Error("Timeout"); } }).runBatch(first);
    assert.equal(result.failures.recent, 1);
    assert.equal(result.lastSavedAt, null);
    assert.deepEqual(await snapshot(second), prior);
    await first.query('UPDATE "AccountProfile" SET "lzyumiRecentStat"=$1', [
      { data: { recentState: { kda: 2, common_use_champions: [{ key: 42, value: 1 }] } } },
    ]);
    const withChampions = await snapshot(first);
    assert.equal((await worker().runBatch(first)).failures.recent, 1);
    assert.deepEqual(await snapshot(second), withChampions);
  });

  await t.test("failed rows yield a limited batch to another due account until retry", async () => {
    await seed(first);
    await first.query('UPDATE "AccountProfile" SET id=$1', ["a"]);
    await first.query('INSERT INTO "AccountProfile" SELECT (jsonb_populate_record(NULL::"AccountProfile", to_jsonb(p) || jsonb_build_object(\'id\', \'b\'))).* FROM "AccountProfile" p');
    let clock = 0, fail = true;
    const instance = worker({
      retryMs: 1000, now: () => clock,
      async beforeInfo() { if (fail) throw new Error("Offline"); },
    });
    const due = async () => (await second.query('SELECT id FROM "AccountProfile" WHERE "currentRank"=$1 ORDER BY id', ["Bronze IV"])).rows;
    assert.equal((await instance.runBatch(first)).failures.profile, 1);
    assert.deepEqual(await due(), [{ id: "a" }, { id: "b" }]);
    fail = false;
    assert.equal((await instance.runBatch(first)).refreshed, 1);
    assert.deepEqual(await due(), [{ id: "a" }]);
    clock = 999;
    assert.equal((await instance.runBatch(first)).checked, 0);
    clock = 1000;
    assert.equal((await instance.runBatch(first)).refreshed, 1);
    assert.deepEqual(await due(), []);
  });

  await t.test("a corrected row is eligible immediately despite a failed earlier version", async () => {
    await seed(first);
    let fail = true;
    const instance = worker({ async beforeInfo() { if (fail) throw new Error("Offline"); } });
    assert.equal((await instance.runBatch(first)).failed, 1);
    fail = false;
    assert.equal((await instance.runBatch(first)).checked, 0);
    await second.query('UPDATE "AccountProfile" SET "displayName"=$1', ["Updated"]);
    assert.equal((await instance.runBatch(first)).refreshed, 1);
  });

  await t.test("a database rejection or expired response never causes a fallback write", async () => {
    await seed(first);
    const old = await snapshot(first);
    let clock = 0;
    const expired = worker({ now: () => clock, async beforeInfo() { clock += 100000; } });
    assert.equal((await expired.runBatch(first)).failures.expired, 1);
    assert.deepEqual(await snapshot(second), old);
    await first.query('ALTER TABLE "AccountProfile" ADD CONSTRAINT block_refresh CHECK ("currentRank" <> \'Gold I\')');
    try {
      const result = await worker().runBatch(first);
      assert.equal(result.failures.storage, 1);
      assert.equal(result.lastSavedAt, null);
      assert.deepEqual(await snapshot(second), old);
    } finally {
      await first.query('ALTER TABLE "AccountProfile" DROP CONSTRAINT block_refresh');
    }
  });

  await t.test("incomplete bindings and unsupported regions are excluded before any request", async () => {
    for (const change of ['"riotTag"=\' \'', '"openId"=NULL', '"chinaServerId"=999']) {
      await seed(first);
      await first.query('UPDATE "AccountProfile" SET ' + change);
      const old = await snapshot(first);
      assert.equal((await worker().runBatch(first)).checked, 0);
      assert.deepEqual(await snapshot(second), old);
    }
  });

  await t.test("two workers reading one version commit exactly one coherent snapshot", async () => {
    await seed(first, 31);
    let arrivals = 0, release;
    const bothSelected = new Promise(resolve => { release = resolve; });
    const beforeInfo = async filter => {
      if (filter !== 1) return;
      if (++arrivals === 2) release();
      await bothSelected;
    };
    // A broken candidate query must fail the test instead of leaving the peer blocked.
    const timeout = setTimeout(release, 5000);
    try {
      const results = await Promise.all([
        worker({ beforeInfo }).runBatch(first),
        worker({ beforeInfo, champion: 55, kda: 3 }).runBatch(second),
      ]);
      assert.equal(arrivals, 2);
      const winner = results.findIndex(r => r.refreshed === 1);
      assert.notEqual(winner, -1);
      assert.deepEqual(outcome(results[winner]), { checked: 1, refreshed: 1, failed: 0, skipped: 0 });
      assert.deepEqual(outcome(results[1 - winner]), { checked: 1, refreshed: 0, failed: 0, skipped: 1 });
      checkReplacement(await snapshot(second), winner === 0 ? 42 : 55, winner === 0 ? 2 : 3);
    } finally {
      clearTimeout(timeout);
      release();
    }
  });
});
