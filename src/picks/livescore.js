const fs = require("fs");
const path = require("path");
const config = require("../config");
const state = require("../state");
const { teamsMatch } = require("./parser");

const ESPN_HEADER_URL =
  "https://site.web.api.espn.com/apis/v2/scoreboard/header?sport=soccer";
const API_FOOTBALL_URL = "https://v3.football.api-sports.io/fixtures";
const FALLBACK_MIN_AGE_MS = 90 * 60 * 1000;
const FALLBACK_LIVE_MIN_AGE_MS = 15 * 60 * 1000;
const FALLBACK_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const AF_CACHE_KEY = "picks:af-cache";
const AF_LOCAL_CACHE_PATH = path.join(
  __dirname,
  "..",
  "..",
  "tmp",
  "api-football-cache.json"
);
const AF_IN_PROGRESS_TTL_MS = 15 * 60 * 1000;
const AF_UNMATCHED_TTL_MS = 3 * 60 * 60 * 1000;
const AF_CACHE_RETENTION_MS = 48 * 60 * 60 * 1000;

function isWomensLeague(label) {
  return /\b(?:w|women|womens|femenina|feminine|frauen|femminile|reina)\b/i.test(
    label || ""
  );
}

function yyyymmdd(date) {
  return date.toISOString().slice(0, 10).replace(/-/g, "");
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function parseSpreadLine(val) {
  if (val == null || val === "OFF") return null;
  const n = Number(String(val).replace(/^[ou]/i, ""));
  return Number.isFinite(n) ? n : null;
}

async function fetchEspnMatches(dateStr) {
  const url = dateStr ? `${ESPN_HEADER_URL}&dates=${dateStr}` : ESPN_HEADER_URL;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
  });

  if (!res.ok) {
    throw new Error(`ESPN API ${res.status}`);
  }

  const data = await res.json();
  const leagues = data.sports?.[0]?.leagues || [];
  const matches = [];

  for (const league of leagues) {
    const leagueTag = `${league.slug || ""} ${league.name || ""}`;
    if (isWomensLeague(leagueTag) || /\.w\./i.test(league.slug || "")) {
      continue;
    }
    for (const ev of league.events || []) {
      const home = ev.competitors?.find((c) => c.homeAway === "home");
      const away = ev.competitors?.find((c) => c.homeAway === "away");
      if (!home || !away) continue;

      const completed = Boolean(
        ev.fullStatus?.type?.completed || ev.status === "post"
      );
      const homeGoals = home.score != null && home.score !== "" ? Number(home.score) : null;
      const awayGoals = away.score != null && away.score !== "" ? Number(away.score) : null;

      let penaltyWinner = null;
      if (/pen/i.test(ev.summary || "") || /pen/i.test(ev.fullStatus?.type?.name || "")) {
        if (home.winner) penaltyWinner = home.displayName;
        else if (away.winner) penaltyWinner = away.displayName;
      }

      const odds = ev.odds || {};
      const homeSpread = parseSpreadLine(
        odds.pointSpread?.home?.close?.line ??
          odds.pointSpread?.home?.open?.line ??
          odds.spread
      );
      const awaySpread = parseSpreadLine(
        odds.pointSpread?.away?.close?.line ??
          odds.pointSpread?.away?.open?.line ??
          (homeSpread != null ? -homeSpread : null)
      );
      const overUnder = parseSpreadLine(
        odds.total?.over?.close?.line ??
          odds.total?.over?.open?.line ??
          odds.overUnder
      );

      matches.push({
        source: "espn",
        id: `espn:${ev.id}`,
        league: league.name || league.slug || "",
        date: ev.date || null,
        completed,
        statusDetail: ev.summary || ev.fullStatus?.type?.shortDetail || ev.status,
        homeTeam: home.displayName,
        awayTeam: away.displayName,
        homeGoals: Number.isFinite(homeGoals) ? homeGoals : null,
        awayGoals: Number.isFinite(awayGoals) ? awayGoals : null,
        penaltyWinner,
        odds:
          homeSpread != null || overUnder != null
            ? { homeSpread, awaySpread, overUnder }
            : null,
      });
    }
  }

  return matches;
}

async function fetchFootballDataMatches(fromDate, toDate) {
  if (!config.footballDataToken) return [];

  const url =
    `https://api.football-data.org/v4/matches` +
    `?dateFrom=${isoDate(fromDate)}&dateTo=${isoDate(toDate)}`;

  const res = await fetch(url, {
    headers: { "X-Auth-Token": config.footballDataToken },
  });

  if (!res.ok) {
    throw new Error(`football-data.org ${res.status}`);
  }

  const data = await res.json();
  const list = Array.isArray(data.matches) ? data.matches : [];

  return list.map((m) => {
    const completed = m.status === "FINISHED";
    const homeGoals = m.score?.fullTime?.home ?? null;
    const awayGoals = m.score?.fullTime?.away ?? null;

    let penaltyWinner = null;
    if (m.score?.penalties?.home != null && m.score?.penalties?.away != null) {
      if (m.score.penalties.home > m.score.penalties.away) {
        penaltyWinner = m.homeTeam?.name;
      } else if (m.score.penalties.away > m.score.penalties.home) {
        penaltyWinner = m.awayTeam?.name;
      }
    }

    return {
      source: "football-data",
      id: `fd:${m.id}`,
      league: m.competition?.name || "",
      date: m.utcDate || null,
      completed,
      statusDetail: m.status,
      homeTeam: m.homeTeam?.shortName || m.homeTeam?.name || "",
      awayTeam: m.awayTeam?.shortName || m.awayTeam?.name || "",
      homeGoals,
      awayGoals,
      penaltyWinner,
      odds: null,
    };
  });
}

async function fetchRecentMatches(now = new Date(), extraDates = []) {
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);

  const espnDates = new Set([yyyymmdd(yesterday), yyyymmdd(now)]);
  let minFdDate = yesterday;
  let maxFdDate = tomorrow;

  for (const d of extraDates) {
    if (!d) continue;
    const dt = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(dt.getTime())) continue;
    espnDates.add(yyyymmdd(dt));
    if (dt < minFdDate) minFdDate = dt;
    if (dt > maxFdDate) maxFdDate = dt;
  }

  const espnTasks = [...espnDates].map((dStr) =>
    fetchEspnMatches(dStr).catch((err) => {
      console.warn(`ESPN ${dStr} failed:`, err.message);
      return [];
    })
  );

  const [espnLists, fdMatches] = await Promise.all([
    Promise.all(espnTasks),
    fetchFootballDataMatches(minFdDate, maxFdDate).catch((err) => {
      console.warn("football-data failed:", err.message);
      return [];
    }),
  ]);

  // Merge: ESPN first (has odds + wider league coverage), then football-data
  const seenEspn = new Set();
  const merged = [];

  for (const m of espnLists.flat()) {
    if (seenEspn.has(m.id)) continue;
    seenEspn.add(m.id);
    merged.push(m);
  }

  for (const fd of fdMatches) {
    const alreadyExists = merged.some(
      (e) =>
        teamsMatch(e.homeTeam, fd.homeTeam) &&
        teamsMatch(e.awayTeam, fd.awayTeam)
    );
    if (!alreadyExists) {
      merged.push(fd);
    }
  }

  return merged;
}

function findMatchForPick(pick, matches) {
  const pickTime = pick.date ? new Date(pick.date).getTime() : null;

  const candidates = matches.filter((m) => {
    if (pickTime && m.date) {
      const diffHours = Math.abs(new Date(m.date).getTime() - pickTime) / 3600000;
      if (diffHours > 36) return false;
    }

    if (Array.isArray(pick.matchTeams) && pick.matchTeams.length === 2) {
      const [t1, t2] = pick.matchTeams;
      return (
        (teamsMatch(t1, m.homeTeam) && teamsMatch(t2, m.awayTeam)) ||
        (teamsMatch(t1, m.awayTeam) && teamsMatch(t2, m.homeTeam))
      );
    }

    if (pick.team) {
      return teamsMatch(pick.team, m.homeTeam) || teamsMatch(pick.team, m.awayTeam);
    }

    return false;
  });

  if (!candidates.length) return null;

  // Prefer completed match closest in time to pick date
  candidates.sort((a, b) => {
    if (a.completed !== b.completed) return a.completed ? -1 : 1;
    if (pickTime && a.date && b.date) {
      return (
        Math.abs(new Date(a.date).getTime() - pickTime) -
        Math.abs(new Date(b.date).getTime() - pickTime)
      );
    }
    return 0;
  });

  return candidates[0];
}

function normalizeApiFootballFixture(item) {
  const leagueName = item.league?.name || "";
  if (isWomensLeague(leagueName)) return null;

  const shortStatus = item.fixture?.status?.short || "";
  const completed = ["FT", "AET", "PEN"].includes(shortStatus);
  const homeTeam = item.teams?.home?.name || "";
  const awayTeam = item.teams?.away?.name || "";
  if (!homeTeam || !awayTeam) return null;

  // Use 90-minute fulltime score when available (important if match went to AET/PEN)
  const homeGoals = item.score?.fulltime?.home ?? item.goals?.home ?? null;
  const awayGoals = item.score?.fulltime?.away ?? item.goals?.away ?? null;

  let penaltyWinner = null;
  if (
    item.score?.penalty?.home != null &&
    item.score?.penalty?.away != null
  ) {
    if (item.score.penalty.home > item.score.penalty.away) {
      penaltyWinner = homeTeam;
    } else if (item.score.penalty.away > item.score.penalty.home) {
      penaltyWinner = awayTeam;
    }
  }

  return {
    source: "api-football",
    id: `af:${item.fixture?.id}`,
    league: leagueName,
    date: item.fixture?.date || null,
    completed,
    statusDetail: shortStatus || item.fixture?.status?.long || "",
    homeTeam,
    awayTeam,
    homeGoals,
    awayGoals,
    penaltyWinner,
    odds: null,
  };
}

async function fetchApiFootballMatches(dateStr) {
  if (!config.apiFootballKey) return [];

  const url = `${API_FOOTBALL_URL}?date=${dateStr}`;
  const res = await fetch(url, {
    headers: { "x-apisports-key": config.apiFootballKey },
  });

  if (!res.ok) {
    throw new Error(`API-Football ${res.status}`);
  }

  const data = await res.json();
  if (data.errors && Object.keys(data.errors).length) {
    const errMsg = Array.isArray(data.errors)
      ? data.errors.join("; ")
      : Object.values(data.errors).join("; ");
    if (errMsg) {
      throw new Error(`API-Football error: ${errMsg}`);
    }
  }

  const list = Array.isArray(data.response) ? data.response : [];
  return list.map(normalizeApiFootballFixture).filter(Boolean);
}

function getFallbackDatesForPicks(unmatchedPicks, now = new Date()) {
  const nowMs = now.getTime();
  const dates = new Set();

  for (const pick of unmatchedPicks) {
    if (!pick.date) continue;
    const pickDate = new Date(pick.date);
    const ageMs = nowMs - pickDate.getTime();
    const minAge = pick.isLive ? FALLBACK_LIVE_MIN_AGE_MS : FALLBACK_MIN_AGE_MS;

    if (ageMs < minAge || ageMs > FALLBACK_MAX_AGE_MS) {
      continue;
    }

    dates.add(isoDate(pickDate));
    // Picks placed near UTC midnight may kick off on the next UTC day
    if (pickDate.getUTCHours() >= 20) {
      dates.add(isoDate(new Date(pickDate.getTime() + 24 * 60 * 60 * 1000)));
    }
  }

  return [...dates];
}

async function loadApiFootballCache() {
  if (state.hasRedis()) {
    const data = await state.getJson(AF_CACHE_KEY, {});
    return data && typeof data === "object" ? data : {};
  }
  try {
    if (fs.existsSync(AF_LOCAL_CACHE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(AF_LOCAL_CACHE_PATH, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    }
  } catch (err) {
    console.warn("Failed to read API-Football cache:", err.message);
  }
  return {};
}

async function saveApiFootballCache(cache, nowMs = Date.now()) {
  const pruned = {};
  const entries = Object.entries(cache)
    .filter(
      ([, v]) =>
        v &&
        typeof v.fetchedAt === "number" &&
        nowMs - v.fetchedAt <= AF_CACHE_RETENTION_MS
    )
    .sort((a, b) => b[1].fetchedAt - a[1].fetchedAt)
    .slice(0, 3);

  for (const [k, v] of entries) {
    pruned[k] = v;
  }

  if (state.hasRedis()) {
    await state.setJson(AF_CACHE_KEY, pruned);
    return;
  }
  try {
    fs.mkdirSync(path.dirname(AF_LOCAL_CACHE_PATH), { recursive: true });
    fs.writeFileSync(AF_LOCAL_CACHE_PATH, JSON.stringify(pruned), "utf8");
  } catch (err) {
    console.warn("Failed to write API-Football cache:", err.message);
  }
}

function isCacheFreshForPicks(entry, unmatchedPicks, nowMs) {
  if (!entry || typeof entry.fetchedAt !== "number" || !Array.isArray(entry.matches)) {
    return false;
  }
  const ageMs = nowMs - entry.fetchedAt;
  if (ageMs < 0) return false;

  // If any unmatched pick maps to an in-progress fixture in this date's cache,
  // refresh every 15m so full-time is picked up promptly; otherwise reuse for 3h.
  const hasInProgressMatch = unmatchedPicks.some((pick) => {
    const m = findMatchForPick(pick, entry.matches);
    return Boolean(m && !m.completed);
  });

  const ttlMs = hasInProgressMatch ? AF_IN_PROGRESS_TTL_MS : AF_UNMATCHED_TTL_MS;
  return ageMs < ttlMs;
}

async function fetchFallbackMatchesForPicks(
  unmatchedPicks,
  now = new Date(),
  { fetcher = fetchApiFootballMatches, cacheStore = null } = {}
) {
  if (!config.apiFootballKey && fetcher === fetchApiFootballMatches) return [];
  if (!unmatchedPicks.length) return [];

  const dates = getFallbackDatesForPicks(unmatchedPicks, now);
  if (!dates.length) return [];

  const nowMs = now.getTime();
  const cache = cacheStore
    ? await cacheStore.load()
    : await loadApiFootballCache();
  let cacheDirty = false;
  let apiCalls = 0;
  let cacheHits = 0;

  const perDateLists = [];

  for (const d of dates) {
    const cached = cache[d];
    if (isCacheFreshForPicks(cached, unmatchedPicks, nowMs)) {
      cacheHits += 1;
      perDateLists.push(cached.matches);
      continue;
    }

    try {
      apiCalls += 1;
      const freshMatches = await fetcher(d);
      cache[d] = { fetchedAt: nowMs, matches: freshMatches };
      cacheDirty = true;
      perDateLists.push(freshMatches);
    } catch (err) {
      console.warn(`API-Football ${d} failed:`, err.message);
      if (cached && Array.isArray(cached.matches)) {
        perDateLists.push(cached.matches);
      }
    }
  }

  if (cacheDirty) {
    if (cacheStore) {
      await cacheStore.save(cache, nowMs);
    } else {
      await saveApiFootballCache(cache, nowMs);
    }
  }

  const seen = new Set();
  const merged = [];
  for (const m of perDateLists.flat()) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    merged.push(m);
  }

  if (merged.length || apiCalls > 0) {
    console.log(
      `API-Football fallback: ${merged.length} match(es) (${apiCalls} API req, ${cacheHits} cached).`
    );
  }

  return merged;
}

module.exports = {
  teamsMatch,
  fetchEspnMatches,
  fetchFootballDataMatches,
  fetchApiFootballMatches,
  normalizeApiFootballFixture,
  getFallbackDatesForPicks,
  isCacheFreshForPicks,
  fetchFallbackMatchesForPicks,
  fetchRecentMatches,
  findMatchForPick,
};
