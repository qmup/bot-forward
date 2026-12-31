const fs = require("fs");
const path = require("path");
const config = require("../config");
const state = require("../state");
const { getTeamProfile, profilesMatch } = require("./parser");

const ESPN_HEADER_URL =
  "https://site.web.api.espn.com/apis/v2/scoreboard/header?sport=soccer";
const API_FOOTBALL_URL = "https://v3.football.api-sports.io/fixtures";
const FETCH_TIMEOUT_MS = 15 * 1000;
const FALLBACK_MIN_AGE_MS = 90 * 60 * 1000;
const FALLBACK_LIVE_MIN_AGE_MS = 15 * 60 * 1000;
const FALLBACK_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const MAX_MATCH_TIME_DIFF_MS = 36 * 60 * 60 * 1000;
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

const WOMENS_LEAGUE_RE =
  /\b(?:w|women|womens|femenina|feminine|frauen|femminile|reina)\b/i;
const WOMENS_SLUG_RE = /\.w\./i;
const PEN_RE = /pen/i;
const OU_PREFIX_RE = /^[ou]/i;
const COMPLETED_AF_STATUSES = new Set(["FT", "AET", "PEN"]);

const matchMetaCache = new WeakMap();

function getMatchMeta(m) {
  let meta = matchMetaCache.get(m);
  if (meta) return meta;
  const dateMs = m.date ? Date.parse(m.date) : NaN;
  meta = {
    dateMs,
    home: getTeamProfile(m.homeTeam),
    away: getTeamProfile(m.awayTeam),
  };
  matchMetaCache.set(m, meta);
  return meta;
}

function isWomensLeague(label) {
  return WOMENS_LEAGUE_RE.test(label || "");
}

function yyyymmdd(date) {
  return date.toISOString().slice(0, 10).replace(/-/g, "");
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function parseSpreadLine(val) {
  if (val == null || val === "OFF") return null;
  const n = Number(String(val).replace(OU_PREFIX_RE, ""));
  return Number.isFinite(n) ? n : null;
}

async function fetchEspnMatches(dateStr) {
  const url = dateStr ? `${ESPN_HEADER_URL}&dates=${dateStr}` : ESPN_HEADER_URL;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`ESPN API ${res.status}`);
  }

  const data = await res.json();
  const leagues = data.sports?.[0]?.leagues || [];
  const matches = [];

  for (const league of leagues) {
    const slug = league.slug || "";
    const leagueTag = `${slug} ${league.name || ""}`;
    if (isWomensLeague(leagueTag) || WOMENS_SLUG_RE.test(slug)) {
      continue;
    }
    for (const ev of league.events || []) {
      let home = null;
      let away = null;
      for (const c of ev.competitors || []) {
        if (c.homeAway === "home") home = c;
        else if (c.homeAway === "away") away = c;
      }
      if (!home || !away) continue;

      const completed = Boolean(
        ev.fullStatus?.type?.completed || ev.status === "post"
      );
      const homeGoals =
        home.score != null && home.score !== "" ? Number(home.score) : null;
      const awayGoals =
        away.score != null && away.score !== "" ? Number(away.score) : null;

      let penaltyWinner = null;
      if (
        PEN_RE.test(ev.summary || "") ||
        PEN_RE.test(ev.fullStatus?.type?.name || "")
      ) {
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
        league: league.name || slug,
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
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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

function mergeMatchLists(espnLists, fdMatches) {
  // Merge: ESPN first (has odds + wider league coverage), then football-data
  const seenEspn = new Set();
  const merged = [];
  const canonicalPairs = new Set();
  const nonCanonicalEspn = [];

  for (const list of espnLists) {
    for (const m of list) {
      if (seenEspn.has(m.id)) continue;
      seenEspn.add(m.id);
      merged.push(m);

      const meta = getMatchMeta(m);
      if (meta.home.canonical && meta.away.canonical) {
        canonicalPairs.add(`${meta.home.canonical}\0${meta.away.canonical}`);
      } else {
        nonCanonicalEspn.push(meta);
      }
    }
  }

  const espnCount = merged.length;
  for (const fd of fdMatches) {
    const fdMeta = getMatchMeta(fd);
    let alreadyExists = false;

    if (fdMeta.home.canonical && fdMeta.away.canonical) {
      if (
        canonicalPairs.has(`${fdMeta.home.canonical}\0${fdMeta.away.canonical}`)
      ) {
        alreadyExists = true;
      } else {
        for (let i = 0; i < nonCanonicalEspn.length; i += 1) {
          const em = nonCanonicalEspn[i];
          if (
            profilesMatch(em.home, fdMeta.home) &&
            profilesMatch(em.away, fdMeta.away)
          ) {
            alreadyExists = true;
            break;
          }
        }
      }
    } else {
      for (let i = 0; i < espnCount; i += 1) {
        const em = getMatchMeta(merged[i]);
        if (
          profilesMatch(em.home, fdMeta.home) &&
          profilesMatch(em.away, fdMeta.away)
        ) {
          alreadyExists = true;
          break;
        }
      }
    }

    if (!alreadyExists) {
      merged.push(fd);
    }
  }

  return merged;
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

  return mergeMatchLists(espnLists, fdMatches);
}

function findMatchForPick(pick, matches) {
  if (!pick || !matches || !matches.length) return null;

  const hasPair = Array.isArray(pick.matchTeams) && pick.matchTeams.length === 2;
  const pairA = hasPair ? getTeamProfile(pick.matchTeams[0]) : null;
  const pairB = hasPair ? getTeamProfile(pick.matchTeams[1]) : null;
  const single = !hasPair && pick.team ? getTeamProfile(pick.team) : null;

  if (!hasPair && !single) return null;

  const pickTime = pick.date ? Date.parse(pick.date) : NaN;
  const hasPickTime = Number.isFinite(pickTime);

  let best = null;
  let bestDiff = Infinity;

  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    const meta = getMatchMeta(m);
    const diffMs =
      hasPickTime && m.date ? Math.abs(meta.dateMs - pickTime) : NaN;

    if (diffMs > MAX_MATCH_TIME_DIFF_MS) continue;

    let matched;
    if (hasPair) {
      matched =
        (profilesMatch(pairA, meta.home) && profilesMatch(pairB, meta.away)) ||
        (profilesMatch(pairA, meta.away) && profilesMatch(pairB, meta.home));
    } else {
      matched =
        profilesMatch(single, meta.home) || profilesMatch(single, meta.away);
    }

    if (!matched) continue;

    if (!best) {
      best = m;
      bestDiff = diffMs;
      continue;
    }

    if (m.completed !== best.completed) {
      if (m.completed) {
        best = m;
        bestDiff = diffMs;
      }
      continue;
    }

    if (hasPickTime && m.date && best.date && diffMs < bestDiff) {
      best = m;
      bestDiff = diffMs;
    }
  }

  return best;
}

function normalizeApiFootballFixture(item) {
  const leagueName = item.league?.name || "";
  if (isWomensLeague(leagueName)) return null;

  const shortStatus = item.fixture?.status?.short || "";
  const completed = COMPLETED_AF_STATUSES.has(shortStatus);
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
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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
  const results = [];
  for (const item of list) {
    const normalized = normalizeApiFootballFixture(item);
    if (normalized) results.push(normalized);
  }
  return results;
}

function getFallbackDatesForPicks(unmatchedPicks, now = new Date()) {
  const nowMs = now.getTime();
  const dates = new Set();

  for (const pick of unmatchedPicks) {
    if (!pick.date) continue;
    const pickDate = new Date(pick.date);
    const pickMs = pickDate.getTime();
    const ageMs = nowMs - pickMs;
    const minAge = pick.isLive ? FALLBACK_LIVE_MIN_AGE_MS : FALLBACK_MIN_AGE_MS;

    if (ageMs < minAge || ageMs > FALLBACK_MAX_AGE_MS) {
      continue;
    }

    dates.add(isoDate(pickDate));
    // Picks placed near UTC midnight may kick off on the next UTC day
    if (pickDate.getUTCHours() >= 20) {
      dates.add(isoDate(new Date(pickMs + 24 * 60 * 60 * 1000)));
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
    const parsed = JSON.parse(fs.readFileSync(AF_LOCAL_CACHE_PATH, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn("Failed to read API-Football cache:", err.message);
    }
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
  const datesToFetch = [];

  for (const d of dates) {
    const cached = cache[d];
    if (isCacheFreshForPicks(cached, unmatchedPicks, nowMs)) {
      cacheHits += 1;
      perDateLists.push(cached.matches);
    } else {
      datesToFetch.push({ d, cached });
    }
  }

  if (datesToFetch.length) {
    const fetchedResults = await Promise.all(
      datesToFetch.map(async ({ d, cached }) => {
        apiCalls += 1;
        try {
          const freshMatches = await fetcher(d);
          return { d, matches: freshMatches, ok: true };
        } catch (err) {
          console.warn(`API-Football ${d} failed:`, err.message);
          return {
            d,
            matches: cached && Array.isArray(cached.matches) ? cached.matches : [],
            ok: false,
          };
        }
      })
    );

    for (const r of fetchedResults) {
      if (r.ok) {
        cache[r.d] = { fetchedAt: nowMs, matches: r.matches };
        cacheDirty = true;
      }
      if (r.matches.length) {
        perDateLists.push(r.matches);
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
  for (const list of perDateLists) {
    for (const m of list) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      merged.push(m);
    }
  }

  if (merged.length || apiCalls > 0) {
    console.log(
      `API-Football fallback: ${merged.length} match(es) (${apiCalls} API req, ${cacheHits} cached).`
    );
  }

  return merged;
}

module.exports = {
  mergeMatchLists,
  normalizeApiFootballFixture,
  getFallbackDatesForPicks,
  fetchFallbackMatchesForPicks,
  fetchRecentMatches,
  findMatchForPick,
};
