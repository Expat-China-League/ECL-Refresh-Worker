"use strict";

const { setTimeout: sleep } = require("node:timers/promises");
const { buildSnapshot, SnapshotError } = require("./snapshot");

const MAX_FETCH_MS = 5 * 60_000;

// Compare UTC timestamps as PostgreSQL values. Passing timestamp-without-
// time-zone through the driver's local timezone can change the version.
const selectDue = `
  SELECT id, "riotName", "riotTag", "openId", "chinaServerId",
    xmin::text AS revision, "lzyumiLastLookupAt"::text AS "previousStamp",
    CASE WHEN NULLIF("lzyumiRawProfile", 'null'::jsonb) IS NULL AND NULLIF("lzyumiRankedGames", 'null'::jsonb) IS NULL
      THEN '[]'::jsonb ELSE COALESCE("lzyumiRawProfile"#>'{battleInfo,mapOneInfoList}',
        "lzyumiRawProfile"#>'{data,battleInfo,mapOneInfoList}') END AS "previousRanks",
    ("lzyumiRawProfile"->'data'->0) IS NOT NULL AS "hadGames",
    ("lzyumiRankedGames"->'soloGames'->0) IS NOT NULL AS "hadSolo",
    ("lzyumiRankedGames"->'flexGames'->0) IS NOT NULL AS "hadFlex",
    jsonb_typeof("lzyumiRecentStat"#>'{data,recentState,kda}')='number' AS "hadKda",
    ("lzyumiRecentStat"#>'{data,recentState,common_use_champions,0}') IS NOT NULL AS "hadChampions"
  FROM "AccountProfile"
  WHERE "accountStatus"='ACTIVE' AND "verificationStatus"='VERIFIED'
    AND btrim("riotName")<>'' AND btrim("riotTag")<>'' AND btrim("openId")<>''
    AND "chinaServerId"=ANY($1::int[])
    AND ("lzyumiLastLookupAt" IS NULL OR NULLIF("lzyumiRawProfile", 'null'::jsonb) IS NULL OR
      "lzyumiLastLookupAt" < (statement_timestamp() AT TIME ZONE 'UTC') - $2 * interval '1 millisecond')
    AND NOT ((id || ':' || xmin::text)=ANY($3::text[]))
  ORDER BY "lzyumiLastLookupAt" NULLS FIRST, id
  LIMIT $4`;

// One compare-and-set. xmin is a short-lived row version, never a stored
// identifier. It also detects intervening writes with unchanged timestamps.
// Neither the provider nor a network wait runs inside a DB transaction.
const replaceIfCurrent = `
  WITH success AS (
    SELECT date_trunc('milliseconds', statement_timestamp() AT TIME ZONE 'UTC') AS stamp
  ), publication AS (
    SELECT stamp, jsonb_build_object('_eclFetchedAt',
      to_char(stamp, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS metadata
    FROM success
  )
  UPDATE "AccountProfile" AS p SET
    "lzyumiRawProfile" = $8::jsonb || metadata,
    "lzyumiRankedGames" = $9::jsonb || metadata,
    "lzyumiRecentStat" = CASE WHEN $10::jsonb IS NULL THEN 'null'::jsonb ELSE $10::jsonb || metadata END,
    "currentRank" = $11, "lzyumiLastLookupAt" = stamp
  FROM publication
  WHERE p.id=$1 AND p.xmin::text=$2
    AND p."accountStatus"='ACTIVE' AND p."verificationStatus"='VERIFIED'
    AND p."riotName"=$3 AND p."riotTag"=$4 AND p."chinaServerId"=$5 AND p."openId"=$6
    AND p."lzyumiLastLookupAt" IS NOT DISTINCT FROM $7::timestamp
    AND (p."lzyumiLastLookupAt" IS NULL OR p."lzyumiLastLookupAt"<stamp)
  RETURNING to_char(stamp, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "savedAt"`;

function createWorker({ fetchInfo, fetchRecent, areaIds, staleMs, batchSize, delayMs,
  retryMs = Math.min(staleMs, 6 * 3_600_000), now = Date.now }) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 ||
      !Number.isFinite(staleMs) || staleMs <= 0 || !Number.isFinite(retryMs) || retryMs <= 0) {
    throw new Error("Invalid refresh schedule");
  }
  // An unsuccessful profile must yield its place to other stale accounts.
  // This is local pacing, never an update to a user's last successful time.
  const retries = new Map();

  async function runBatch(pool) {
    const start = now();
    for (const [key, until] of retries) if (until <= start) retries.delete(key);
    const { rows } = await pool.query(selectDue, [areaIds, staleMs, [...retries.keys()], batchSize]);
    const result = { checked: rows.length, refreshed: 0, failed: 0, skipped: 0,
      withRecent: 0, withoutRecent: 0, lastSavedAt: null, failureReasons: {},
      failures: { profile: 0, solo: 0, flex: 0, ranks: 0, recent: 0, expired: 0, storage: 0 } };
    for (const [index, target] of rows.entries()) {
      if (index && delayMs) await sleep(delayMs);
      const started = now();
      let stage = "profile";
      try {
        const snapshot = await buildSnapshot(target, {
          fetchInfo, fetchRecent, onSection(section) { stage = section; },
        });
        stage = "expired";
        if (now() - started >= MAX_FETCH_MS) throw new Error("Refresh expired");
        stage = "storage";
        const saved = await pool.query(replaceIfCurrent, [
          target.id, target.revision, target.riotName, target.riotTag, target.chinaServerId,
          target.openId, target.previousStamp, snapshot.rawProfile, snapshot.rankedGames,
          snapshot.recentStat, snapshot.currentRank,
        ]);
        if (saved.rowCount === 0) {
          result.skipped++;
          continue;
        }
        result.refreshed++;
        result.lastSavedAt = saved.rows[0].savedAt;
        if (snapshot.recentStat) result.withRecent++;
        else result.withoutRecent++;
      } catch (error) {
        retries.set(target.id + ":" + target.revision, now() + retryMs);
        const reason = error instanceof SnapshotError ? error.reason :
          stage === "storage" || stage === "expired" ? stage : "unexpected";
        result.failureReasons[reason] = (result.failureReasons[reason] ?? 0) + 1;
        result.failures[stage]++;
        result.failed++;
      }
    }
    return result;
  }

  return { runBatch };
}

module.exports = { createWorker };
