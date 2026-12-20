"use strict";

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

class SnapshotError extends Error {
  constructor(reason) {
    super("Unverified refresh response");
    this.reason = reason;
  }
}

function check(condition, reason = "invalidData") {
  if (!condition) throw new SnapshotError(reason);
}

// Keep transport diagnostics independent of provider messages, URLs and payloads.
async function request(fetchInfo, input) {
  try {
    return await fetchInfo(input);
  } catch (error) {
    if (["ECONNABORTED", "ETIMEDOUT"].includes(error?.code)) throw new SnapshotError("timeout");
    if (error?.response?.status === 429) throw new SnapshotError("rateLimited");
    if (error?.response?.status) throw new SnapshotError("httpError");
    throw new SnapshotError("transport");
  }
}

function part(value) {
  return typeof value === "string" ? value.normalize("NFKC").replace(/[\p{Cc}\p{Cf}]/gu, "").trim() : "";
}

function key(value) {
  return part(value).replace(/[\s\u1160\uFFA0]/gu, "").toLowerCase();
}

function number(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function fields(row, names) {
  return Object.fromEntries(names.filter(name => row[name] !== undefined).map(name => [name, row[name]]));
}

// A verified worker never binds a first account or rotates an existing one.
function identity(target) {
  const name = part(target.riotName);
  const tag = part(target.riotTag).replace(/^#+/, "").trim();
  check(key(name) && key(tag) && !name.includes("#") && !tag.includes("#"), "binding");
  check(typeof target.openId === "string" && /^\S{1,256}$/u.test(target.openId), "binding");
  check(Number.isSafeInteger(target.chinaServerId) && target.chinaServerId > 0, "binding");
  return { name, full: name + "#" + tag, areaId: target.chinaServerId, openId: target.openId };
}

function checkScope(row, account) {
  check(record(row));
  for (const field of ["areaId", "area", "translateAreaId"]) {
    if (row[field] != null) check(row[field] === account.areaId || row[field] === String(account.areaId), "identityConflict");
  }
  for (const field of ["openId", "openIdNow"]) {
    if (row[field] != null) check(row[field] === account.openId, "identityConflict");
  }
  if (row.nameInfoNew != null) check(key(row.nameInfoNew) === key(account.full), "identityConflict");
  for (const field of ["private", "isPrivate", "hidden", "isHidden", "historyHidden"]) {
    if (row[field] != null) check([false, 0, "0", "false"].includes(row[field]), "visibility");
  }
  for (const field of ["visibility", "historyVisibility", "identityVisibility"]) {
    if (row[field] != null) check(key(row[field]) === "public", "visibility");
  }
  check(!["private", "hidden", "non_public", "不公开", "私密"].includes(key(row.publicInfo)), "visibility");
}

function verified(response, account) {
  check(response?.code != null, "invalidEnvelope");
  check(response.code === 1 || response.code === "1", "providerRefusal");
  checkScope(response, account);
  const info = response.battleInfo;
  check(record(info), "unresolved");
  checkScope(info, account);
  check(info.openId === account.openId && info.areaId != null && key(info.nameInfoNew) === key(account.full), "missingIdentity");
  check(Array.isArray(response.data), "missingHistory");
}

function queueKind(type) {
  if (/^(?:Solo(?:\/Duo)?|RANKED_SOLO_5x5)$/i.test(type) || /单\/?双排$/u.test(type)) return "solo";
  if (/^(?:Flex|RANKED_FLEX_SR)$/i.test(type) || /灵活排位$/u.test(type)) return "flex";
}

function rankPresent(row) {
  return typeof row?.tier === "string" && row.tier.trim() !== "" && row.tier.trim() !== "-";
}

function season(row) {
  return row.type.replace(/(?:单\/?双排|灵活排位|Solo(?:\/Duo)?|Flex|RANKED_SOLO_5x5|RANKED_FLEX_SR)$/iu, "").trim();
}

function splitIndex(row) {
  const parts = /^S(\d{1,3})第([一二三123])赛段$/u.exec(season(row));
  if (!parts) return null;
  return Number(parts[1]) * 10 + ("一二三".indexOf(parts[2]) + 1 || Number(parts[2]));
}

function ranksFor(rows, account, previousRanks, flexGames) {
  check(Array.isArray(rows) && rows.length > 0);
  const ranks = rows.map(row => {
    checkScope(row, account);
    check(typeof row.type === "string" && row.type.trim());
    check(row.tier == null || typeof row.tier === "string");
    for (const field of ["winPoint", "wins", "losses", "total"]) {
      if (row[field] != null) check(number(row[field]));
    }
    const rank = fields(row, ["type", "tier", "winPoint", "wins", "losses", "total"]);
    if (Number.isFinite(row.rate)) rank.rate = row.rate;
    return rank;
  });
  // Season tables can include older splits. Never fill a missing current
  // rank by choosing the first ranked row from a previous split.
  const current = ranks.find(row => queueKind(row.type));
  check(current);
  const selected = ranks.filter(row => queueKind(row.type) && season(row) === season(current));
  const solo = selected.find(row => queueKind(row.type) === "solo");
  const flex = selected.find(row => queueKind(row.type) === "flex");
  check(rankPresent(solo));
  check(selected.length === (flex ? 2 : 1));
  const currentIndex = splitIndex(solo);
  check(!season(solo) || currentIndex !== null);
  for (const row of ranks) {
    if (!queueKind(row.type) || selected.includes(row)) continue;
    // Older seasons may have a preseason or a single season-wide row.
    const olderSeason = /^S(\d{1,3})(?:\D|$)/u.exec(season(row));
    check(currentIndex !== null && olderSeason);
    check(Number(olderSeason[1]) < Math.floor(currentIndex / 10) ||
      (splitIndex(row) !== null && splitIndex(row) < currentIndex));
  }
  const prior = Array.isArray(previousRanks) && previousRanks.find(row => queueKind(row?.type) === "solo");
  if (prior && splitIndex(prior) !== null) {
    check(currentIndex !== null && currentIndex >= splitIndex(prior));
  }
  for (const row of [solo, flex]) {
    if (!row) continue;
    check(number(row.wins) && number(row.losses));
    if (rankPresent(row)) {
      check(number(row.winPoint));
      check(/^(?:Iron|Bronze|Silver|Gold|Platinum|Emerald|Diamond|Master|Grandmaster|Challenger)(?: I{1,3}| IV)?$/iu.test(rankLabel(row.tier)));
    }
    check(row.total == null || row.total === row.wins + row.losses);
  }
  if (!rankPresent(flex)) {
    check(!flexGames.length && (!flex || (!flex.wins && !flex.losses && !flex.winPoint)));
    check(Array.isArray(previousRanks) && !previousRanks.some(r =>
      queueKind(r?.type) === "flex" && (!prior || season(prior) === season(r)) &&
      (rankPresent(r) || r.wins || r.losses || r.total || r.winPoint)));
  }
  // Readers fall back to the first non-empty tier. An older split in this
  // projection would turn a missing current Flex rank into a ranked one.
  return { rows: flex ? [solo, flex] : [solo], solo };
}

const tiers = { "黑铁":"Iron", "青铜":"Bronze", "白银":"Silver", "黄金":"Gold", "铂金":"Platinum",
  "翡翠":"Emerald", "钻石":"Diamond", "大师":"Master", "宗师":"Grandmaster", "王者":"Challenger" };

function rankLabel(tier) {
  const label = tier.normalize("NFKC").trim();
  const prefix = Object.keys(tiers).find(name => label.startsWith(name));
  return prefix ? [tiers[prefix], label.slice(prefix.length).trim()].filter(Boolean).join(" ") : label;
}

function checkQueue(card, filter, requireEvidence = true) {
  const expected = filter === 2 ? 420 : 440;
  const ids = [card.queueId, card.queue_id].filter(id => id != null);
  check(ids.every(id => id === expected || id === String(expected)));
  const label = [card.title, card.battleTypeStr].filter(text => typeof text === "string")
    .map(text => text.split(/\s*-\s*用时/u, 1)[0]).filter(text => !/[<>]/.test(text)).join(" ");
  check(!/乱斗|斗魂|竞技场|无限火力|自定义|人机|匹配|训练|ARAM|CUSTOM|UNRANKED|NORMAL/iu.test(label));
  check(card.gameType == null || card.gameType === "MATCHED_GAME");
  const solo = /单\s*[\/／]?\s*双|单排|双排|\bsolo\b/iu.test(label);
  const flex = /灵活|组排|\bflex\b/iu.test(label);
  check(!(filter === 2 ? flex : solo));
  check(!requireEvidence || ids.length || (filter === 2 ? solo : flex));
}

function gamesFor(rows, account, filter, previous, byId) {
  // Only these observed, single-field responses establish an empty list.
  if (rows.length === 1 && record(rows[0]) && Object.keys(rows[0]).length === 1) {
    const message = rows[0].titleTime;
    if ((account.areaId === 31 && filter === 3 && message === "这人最近在峡谷之巅没有相关战绩，请重新筛选！！！") ||
        (account.areaId === 1 && filter === 2 && message === "这人最近在艾欧尼亚没有相关战绩，请重新筛选！！！")) rows = [];
  }
  check(rows.length <= (filter === 1 ? 10 : 20), "oversizedHistory");
  check(rows.length || !previous, "lostHistory");
  const seen = new Set();
  return rows.map(card => {
    checkScope(card, account);
    check(typeof card.gameId === "string" && /^\S+$/.test(card.gameId) && !seen.has(card.gameId));
    seen.add(card.gameId);
    check((typeof card.championId === "string" && card.championId.trim()) ||
      (number(card.championId) && card.championId > 0));
    check([0, 1, 2].includes(card.isWin));
    if (filter !== 1) checkQueue(card, filter);
    const prior = byId.get(card.gameId);
    if (prior) {
      check(prior.filter === 1 && String(prior.card.championId) === String(card.championId) &&
        prior.card.isWin === card.isWin);
      checkQueue(prior.card, filter, false);
    }
    byId.set(card.gameId, { filter, card });
    const game = fields(card, ["championId", "isWin"]);
    for (const k of ["wasMvp", "wasSvp", "title", "titleTime"]) {
      if (typeof card[k] === "string") game[k] = card[k];
    }
    return game;
  });
}

function recentSnapshot(response, account) {
  if (![1, "1"].includes(response?.code) || !record(response.data?.recentState)) return null;
  const state = response.data.recentState;
  for (const item of [response, response.data, state, response.data.gameCareer]) {
    if (record(item)) checkScope(item, account);
  }
  const champions = state.common_use_champions;
  const common = Array.isArray(champions) ? champions.filter(c => number(c?.key) && number(c?.value))
    .map(c => ({ key: c.key, value: c.value })) : [];
  const recentState = { common_use_champions: common };
  if (Number.isFinite(state.kda) && state.kda >= 0) recentState.kda = state.kda;
  if (!common.length && recentState.kda == null) return null;
  return { _eclSnapshotVersion: 2, data: { recentState } };
}

async function buildSnapshot(target, { fetchInfo, fetchRecent, onSection = () => {} }) {
  const account = identity(target);
  const { name, full, areaId, openId } = account;
  const lookup = (nickname, filter, id = "") =>
    request(fetchInfo, { nickname, openId: id, areaId, filter, allCount: filter === 1 ? 10 : 20 });
  let profile = await lookup(name, 1);
  // Only an explicit miss permits another spelling. Stop on provider
  // refusal, throttling, malformed data or an identity conflict.
  if ([1, "1"].includes(profile?.code) && profile.battleInfo === null) {
    checkScope(profile, account);
    profile = await lookup(full, 1);
    if ([1, "1"].includes(profile?.code) && profile.battleInfo === null) {
      checkScope(profile, account);
      profile = await lookup("", 1, openId);
    }
  }
  verified(profile, account);
  const byId = new Map();
  const data = gamesFor(profile.data, account, 1, target.hadGames, byId);
  onSection("solo");
  const solo = await lookup(full, 2);
  verified(solo, account);
  const soloGames = gamesFor(solo.data, account, 2, target.hadSolo, byId);
  onSection("flex");
  const flex = await lookup(full, 3);
  verified(flex, account);
  const flexGames = gamesFor(flex.data, account, 3, target.hadFlex, byId);
  onSection("ranks");
  const ranks = ranksFor(profile.battleInfo.mapOneInfoList, account, target.previousRanks, flexGames);
  onSection("recent");
  let recent;
  try { recent = await fetchRecent({ openId, areaId }); }
  catch { recent = null; }
  const recentStat = recentSnapshot(recent, account);
  // Recent statistics are optional for a profile without them. Never erase
  // verified data or attach the new observation time to an older supplement.
  const state = recentStat?.data.recentState;
  if (target.hadKda) check(state?.kda != null, "lostRecent");
  if (target.hadChampions) check(state?.common_use_champions.length, "lostRecent");
  return {
    rawProfile: { _eclSnapshotVersion: 2, battleInfo: { mapOneInfoList: ranks.rows }, data },
    rankedGames: { _eclSnapshotVersion: 2, soloGames, flexGames },
    currentRank: rankLabel(ranks.solo.tier),
    recentStat,
  };
}

module.exports = { buildSnapshot, SnapshotError };
