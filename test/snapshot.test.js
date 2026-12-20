"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { buildSnapshot } = require("../snapshot.js");

const ranks = [
  { type: "单双排", tier: "Gold I", winPoint: 8, wins: 4, losses: 1, total: 5, rate: 80 },
  { type: "灵活排位", tier: "Silver II", winPoint: 12, wins: 7, losses: 3, total: 10, rate: 70 },
];

function fixture(areaId = 1) {
  const target = {
    riotName: "Sample", riotTag: "TEST", chinaServerId: areaId, openId: "sample-account",
    previousRanks: [], hadSolo: false, hadFlex: false, hadGames: false,
  };
  const info = {};
  for (const filter of [1, 2, 3]) {
    info[filter] = {
      code: 1,
      battleInfo: {
        nameInfoNew: "Sample#TEST", areaId, openId: target.openId,
        mapOneInfoList: ranks.map(rank => ({ ...rank, extra: "discard" })),
      },
      data: [{
        gameId: "game-" + filter, championId: 40 + filter, queueId: filter === 3 ? 440 : 420,
        isWin: 1, extra: "discard",
      }],
    };
  }
  const recent = { code: 1, data: { recentState: {
    kda: 2, common_use_champions: [{ key: 42, value: 3, extra: "discard" }], extra: "discard",
  } } };
  const read = (fetchRecent = async () => recent) => buildSnapshot(target, {
    async fetchInfo({ filter }) { return info[filter]; },
    fetchRecent,
  });
  return { target, info, read };
}

for (const areaId of [1, 31]) {
  test(`area ${areaId} projects display fields only and leaves timestamps to storage`, async () => {
    const { read, target } = fixture(areaId);
    const result = await read();
    assert.equal(result.currentRank, "Gold I");
    const { rawProfile, rankedGames, recentStat } = result;
    for (const section of [rawProfile, rankedGames, recentStat]) {
      assert.equal(section._eclSnapshotVersion, 2);
      assert.equal(Object.hasOwn(section, "_eclFetchedAt"), false);
    }
    assert.deepEqual(rawProfile.battleInfo.mapOneInfoList, ranks);
    assert.deepEqual(rawProfile.data, [{ championId: 41, isWin: 1 }]);
    assert.deepEqual(rankedGames.soloGames, [{ championId: 42, isWin: 1 }]);
    assert.deepEqual(rankedGames.flexGames, [{ championId: 43, isWin: 1 }]);
    assert.deepEqual(recentStat.data.recentState, { kda: 2, common_use_champions: [{ key: 42, value: 3 }] });
    const json = JSON.stringify(result);
    assert.doesNotMatch(json, /discard|gameId|nameInfoNew|openId|Sample#TEST/);
    assert.ok(!json.includes(target.openId));
  });
}

for (const [filter, label] of [[1, "profile"], [2, "Solo"], [3, "Flex"]]) {
  test(`${label} must independently confirm success, identity and history shape`, async () => {
    for (const [reason, change] of [
      ["provider error", row => { row.code = 7; }],
      ["missing identity", row => { delete row.battleInfo; }],
      ["different tag", row => { row.battleInfo.nameInfoNew = "Sample#OTHER"; }],
      ["different account", row => { row.battleInfo.openId = "other-account"; }],
      ["different server", row => { row.battleInfo.areaId = 31; }],
      ["missing history", row => { delete row.data; }],
      ["invalid history", row => { row.data = {}; }],
      ["missing game ID", row => { delete row.data[0].gameId; }],
      ["duplicate game", row => { row.data.push({ ...row.data[0] }); }],
    ]) {
      const { info, read } = fixture();
      change(info[filter]);
      await assert.rejects(read(), Error, reason);
    }
  });
}

test("ranked games need matching queue evidence and cannot belong to both queues", async () => {
  for (const filter of [2, 3]) {
    const { info, read } = fixture();
    const game = info[filter].data[0];
    delete game.queueId;
    await assert.rejects(read(), Error, "missing queue evidence");
    game.queueId = filter === 2 ? 440 : 420;
    await assert.rejects(read(), Error, "wrong queue");
  }
  const { info, read } = fixture();
  info[3].data[0].gameId = info[2].data[0].gameId;
  await assert.rejects(read(), Error);
});

test("ranked titles can identify the queue when its numeric ID is absent", async () => {
  const { info, read } = fixture();
  for (const [filter, title] of [[2, "单双排"], [3, "灵活排位"]]) {
    delete info[filter].data[0].queueId;
    info[filter].data[0].title = title;
  }
  const { rankedGames } = await read();
  assert.equal(rankedGames.soloGames[0].championId, 42);
  assert.equal(rankedGames.flexGames[0].championId, 43);
  info[2].data[0].title = info[3].data[0].title;
  await assert.rejects(read(), Error, "Flex title on a Solo game");
});

test("the profile needs a rank list even when the histories are valid", async () => {
  const { info, read } = fixture();
  delete info[1].battleInfo.mapOneInfoList;
  await assert.rejects(read(), Error);
});

test("missing rank evidence cannot replace an established Flex rank", async () => {
  const { info, read, target } = fixture();
  info[1].battleInfo.mapOneInfoList = [ranks[0]];
  info[3].data = [];
  assert.equal((await read()).currentRank, "Gold I");
  target.previousRanks = ranks;
  await assert.rejects(read(), Error);
});

test("confirmed empty histories are valid until they would erase existing games", async () => {
  for (const prior of ["hadGames", "hadSolo", "hadFlex"]) {
    const { info, read, target } = fixture();
    for (const section of Object.values(info)) section.data = [];
    const { rawProfile, rankedGames } = await read();
    assert.deepEqual([rawProfile.data, rankedGames.soloGames, rankedGames.flexGames], [[], [], []]);
    target[prior] = true;
    await assert.rejects(read(), Error, prior);
  }
});

test("the current split cannot inherit an older rank or be replaced by an older split", async () => {
  const { info, read, target } = fixture(31);
  const rankRows = info[1].battleInfo.mapOneInfoList;
  for (const row of rankRows) row.type = "S15第二赛段" + row.type;
  rankRows.push(...ranks.map(row => ({ ...row, type: "S15第一赛段" + row.type })));
  Object.assign(rankRows[1], { tier: "-", wins: 0, losses: 0, total: 0, winPoint: undefined });
  info[3].data = [{ titleTime: "这人最近在峡谷之巅没有相关战绩，请重新筛选！！！" }];
  target.previousRanks = rankRows;
  const current = (await read()).rawProfile.battleInfo.mapOneInfoList;
  assert.equal(current.length, 2);
  assert.equal(current[1].tier, "-");
  target.previousRanks = [{ ...ranks[0], type: "S15第三赛段单双排" }];
  await assert.rejects(read());
  target.previousRanks = [];
  rankRows.reverse();
  await assert.rejects(read());
});

test("conflicting rank aliases, unknown tiers and impossible totals fail closed", async () => {
  for (const change of [
    rows => rows.push({ ...ranks[0], type: "Solo/Duo" }),
    rows => { rows[0].tier = "unknown"; },
    rows => { rows[0].total = 0; },
    rows => { rows[1].winPoint = -1; },
  ]) {
    const { info, read } = fixture();
    change(info[1].battleInfo.mapOneInfoList);
    await assert.rejects(read());
  }
});

test("an overlapping game must agree even if the general card has no queue ID", async () => {
  const { info, read } = fixture();
  const card = { ...info[2].data[0] };
  delete card.queueId;
  info[1].data = [card];
  await read();
  for (const title of ["灵活排位", "ARAM", "匹配"]) {
    card.title = title;
    await assert.rejects(read());
  }
});

test("only explicit misses can fall back and every result still needs a binding", async () => {
  const { target, info } = fixture();
  target.riotTag = "##TEST";
  const calls = [];
  const options = {
    async fetchInfo({ nickname, filter, openId }) {
      calls.push([nickname, filter, openId]);
      if (filter === 1 && !openId) return { code: 1, battleInfo: null };
      return info[filter];
    },
    async fetchRecent() { return null; },
  };
  await buildSnapshot(target, options);
  assert.deepEqual(calls, [
    ["Sample", 1, ""], ["Sample#TEST", 1, ""], ["", 1, target.openId],
    ["Sample#TEST", 2, ""], ["Sample#TEST", 3, ""],
  ]);
  for (const refusal of [{ code: 2, battleInfo: null }, { code: 1, battleInfo: null, hidden: true },
    { code: 1, battleInfo: null, openId: "other-account" }, { code: 1, data: [] }]) {
    let attempts = 0;
    await assert.rejects(buildSnapshot(target, {
      ...options, async fetchInfo() { attempts++; return refusal; },
    }));
    assert.equal(attempts, 1);
  }
});

test("private, conflicting or unbound evidence cannot replace the snapshot", async () => {
  const { read, target } = fixture();
  for (const marker of [{ areaId: 31 }, { openId: "wrong" }, { historyHidden: true }, { visibility: "private" }]) {
    await assert.rejects(read(async () => ({ code: 1, data: { recentState: { kda: 2, ...marker } } })));
  }
  target.openId = null;
  await assert.rejects(read());
});

test("an optional recent timeout leaves the required snapshot intact", async () => {
  const { read, target } = fixture(31);
  let request;
  const result = await read(async ({ openId, areaId }) => {
    request = { openId, areaId };
    throw Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" });
  });
  assert.deepEqual(request, { openId: target.openId, areaId: target.chinaServerId });
  assert.deepEqual(result, { ...await read(), recentStat: null });
});
