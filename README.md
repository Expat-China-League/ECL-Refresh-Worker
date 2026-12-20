# ECL Refresh Worker

The worker refreshes stale, active, verified profiles that already have a complete Riot ID, a supported server and an account binding. It never creates or updates an account binding. An absent profile remains eligible even if an earlier attempt recorded a recent lookup time.

## What counts as a successful refresh

Profile, Solo and Flex responses must each confirm the same account, full name, tag and server. An explicit lookup miss allows another spelling. A refusal, malformed result or conflicting identity stops the refresh. Ranked games require matching queue evidence. An empty list cannot replace a nonempty one. Only the current split is used for display. An older split cannot supply a missing current rank.

Recent stats may be unavailable on a profile that had none. If a replacement would drop existing KDA or champion data, the entire previous snapshot stays in place. The worker never copies an old supplement into a newly dated snapshot.

A single conditional PostgreSQL update saves the display fields, both histories, recent data when available, current rank and a common UTC timestamp. The worker checks the selected row version, eligibility, identity and prior lookup time again at publication. A concurrent change skips the write. No database lock is held during network calls. The request timeout is 20 seconds per call. Results taking five minutes or more are discarded before publication.

A failed attempt leaves the profile and its last successful time unchanged. The worker defers that row version for the shorter of six hours and the freshness interval. Other accounts can proceed. A changed row is eligible again. The delay and the batch lock are process-local and reset at restart. Run one instance to avoid duplicate requests.

## Status

`GET /` reports the latest batch start (`lastRunAt`) and latest confirmed save in this process (`lastSuccessfulRefreshAt`). The latter starts at null. A failed or empty batch leaves it unchanged. The per-profile timestamp in PostgreSQL survives restarts. Earlier timestamps cannot establish which sections were delivered and are never backfilled.

`lastResult` contains aggregate counts. A skipped row changed before publication. Each failure contributes once to `failures` by processing stage and once to `failureReasons` by cause. Only observed categories appear. These counters contain no upstream message, request URL or player identifiers. `withRecent` and `withoutRecent` count successful saves only. A database connection loss during an update can leave the outcome unknown. Check the stored snapshot before interpreting a missing acknowledgement.

## Tests

Use Node.js 22 or newer and run `npm ci --ignore-scripts` followed by `npm test`. The runtime test substitutes the network, database and timers. No live service or account is required.

The PostgreSQL suite skips when `REFRESH_TEST_DATABASE_URL` is unset. It accepts only the disposable loopback fixture below. It creates a unique schema with two connections and removes that schema on completion. It ignores `DATABASE_URL`.

```sh
docker run --rm -d --name refresh-fixture -p 127.0.0.1:55487:5432 \
  -e POSTGRES_USER=fixture -e POSTGRES_PASSWORD=fixture \
  -e POSTGRES_DB=refresh_worker_fixture postgres:17
# Wait until the fixture is ready.
docker exec refresh-fixture pg_isready -U fixture -d refresh_worker_fixture
REFRESH_TEST_DATABASE_URL=postgresql://fixture:fixture@127.0.0.1:55487/refresh_worker_fixture npm test
docker stop refresh-fixture
```

The integration tests use generated accounts, concurrent updates, timeouts, an actual rejected SQL update and recovery after a failed attempt. They do not measure live availability or repair historical data.
