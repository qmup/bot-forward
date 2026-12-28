const assert = require("assert");
const fs = require("fs");
const path = require("path");
const {
  parseMessage,
  parseMessages,
  isKnownTeam,
  teamsMatch,
  isCandidateStarredPickLine,
  findUnparsedStarredLines,
} = require("../src/picks/parser");
const { gradePick } = require("../src/picks/grader");
const { formatGradedMessage } = require("../src/picks/job");
const {
  findMatchForPick,
  normalizeApiFootballFixture,
  getFallbackDatesForPicks,
  fetchFallbackMatchesForPicks,
} = require("../src/picks/livescore");
const { findOverdueIssues } = require("../src/picks/autofix");
const { canAttemptAutofix } = require("../src/picks/store");

const STARRED_PATH = path.join(__dirname, "..", "tmp", "starred.json");
const OUT_PATH = path.join(__dirname, "..", "tmp", "parsed-picks.json");

function runGraderUnitTests() {
  const cases = [
    {
      name: "Handicap +0.75 lose by 1 -> HALF_LOSS",
      pick: { pickType: "HANDICAP", team: "West Ham United", handicap: 0.75 },
      result: { homeTeam: "Brentford", awayTeam: "West Ham United", homeGoals: 2, awayGoals: 1 },
      expected: "HALF_LOSS",
    },
    {
      name: "Handicap -0.75 win by 1 -> HALF_WIN",
      pick: { pickType: "HANDICAP", team: "AC Milan", handicap: -0.75 },
      result: { homeTeam: "Sassuolo", awayTeam: "AC Milan", homeGoals: 0, awayGoals: 1 },
      expected: "HALF_WIN",
    },
    {
      name: "Handicap -1 win by 1 -> DRAW",
      pick: { pickType: "HANDICAP", team: "AFC Bournemouth", handicap: -1 },
      result: { homeTeam: "AFC Bournemouth", awayTeam: "Crystal Palace", homeGoals: 1, awayGoals: 0 },
      expected: "DRAW",
    },
    {
      name: "Handicap +0.25 draw -> HALF_WIN",
      pick: { pickType: "HANDICAP", team: "Girona", handicap: 0.25 },
      result: { homeTeam: "Girona", awayTeam: "Sevilla", homeGoals: 1, awayGoals: 1 },
      expected: "HALF_WIN",
    },
    {
      name: "GET_POINT draw -> WIN (APPROX)",
      pick: { pickType: "GET_POINT", team: "Levante" },
      result: { homeTeam: "Villarreal", awayTeam: "Levante", homeGoals: 1, awayGoals: 1 },
      expected: "WIN",
    },
    {
      name: "WIN team wins -> WIN",
      pick: { pickType: "WIN", team: "RB Leipzig" },
      result: { homeTeam: "RB Leipzig", awayTeam: "Augsburg", homeGoals: 2, awayGoals: 0 },
      expected: "WIN",
    },
    {
      name: "DRAW_OR_WIN draw -> DRAW",
      pick: { pickType: "DRAW_OR_WIN", team: "Nottingham Forest" },
      result: { homeTeam: "Nottingham Forest", awayTeam: "Everton", homeGoals: 0, awayGoals: 0 },
      expected: "DRAW",
    },
    {
      name: "NO_HEAVY_LOSS max 2 lose by 2 -> DRAW",
      pick: { pickType: "NO_HEAVY_LOSS", team: "Werder Bremen", maxLossMargin: 2 },
      result: { homeTeam: "Bayern Munich", awayTeam: "Werder Bremen", homeGoals: 2, awayGoals: 0 },
      expected: "DRAW",
    },
    {
      name: "GOALS_UNDER Tối đa 2 bàn with 2 goals -> WIN",
      pick: { pickType: "GOALS_UNDER", goalLine: 2, rawLine: "Tối đa 2 bàn Sunderland - Arsenal (1,5⭐️)" },
      result: { homeTeam: "Sunderland", awayTeam: "Arsenal", homeGoals: 1, awayGoals: 1 },
      expected: "WIN",
    },
    {
      name: "GOALS_OVER 2.5 with 3 goals -> WIN",
      pick: { pickType: "GOALS_OVER", goalLine: 2.5 },
      result: { homeTeam: "Norway", awayTeam: "Senegal", homeGoals: 2, awayGoals: 1 },
      expected: "WIN",
    },
    {
      name: "DRAW_1X2 draw -> WIN",
      pick: { pickType: "DRAW_1X2" },
      result: { homeTeam: "Leeds United", awayTeam: "Tottenham Hotspur", homeGoals: 1, awayGoals: 1 },
      expected: "WIN",
    },
    {
      name: "GET_POINT matches API team name with FC suffix (Central Coast Mariners FC)",
      pick: { pickType: "GET_POINT", team: "Central Coast Mariners" },
      result: { homeTeam: "Macarthur FC", awayTeam: "Central Coast Mariners FC", homeGoals: 2, awayGoals: 3 },
      expected: "WIN",
    },
    {
      name: "WIN matches API team name with accents (Atlético Madrid)",
      pick: { pickType: "WIN", team: "Atletico Madrid" },
      result: { homeTeam: "Celta Vigo", awayTeam: "Atlético Madrid", homeGoals: 0, awayGoals: 2 },
      expected: "WIN",
    },
    {
      name: "WIN Bilbao (Athletic Bilbao) matches ESPN Athletic Club",
      pick: { pickType: "WIN", team: "Athletic Bilbao" },
      result: { homeTeam: "Athletic Club", awayTeam: "Real Betis", homeGoals: 2, awayGoals: 1 },
      expected: "WIN",
    },
    {
      name: "WIN Inter Milan matches ESPN Internazionale",
      pick: { pickType: "WIN", team: "Inter Milan" },
      result: { homeTeam: "Internazionale", awayTeam: "Napoli", homeGoals: 2, awayGoals: 0 },
      expected: "WIN",
    },
    {
      name: "GOALS_UNDER Ít bàn with 2 goals uses ESPN odds.overUnder=3.5 -> WIN",
      pick: { pickType: "GOALS_UNDER", goalLine: null, period: "FT", rawLine: "✅Update 0h23: Ít bàn thắng Hull - Liv (2⭐️)" },
      result: {
        homeTeam: "Hull City",
        awayTeam: "Liverpool",
        homeGoals: 1,
        awayGoals: 1,
        odds: { overUnder: 3.5 },
      },
      expected: "WIN",
    },
    {
      name: "GOALS_UNDER Ít bàn with 2 goals and no odds -> NEEDS_LINE",
      pick: { pickType: "GOALS_UNDER", goalLine: null, period: "FT" },
      result: { homeTeam: "Hull City", awayTeam: "Liverpool", homeGoals: 1, awayGoals: 1, odds: null },
      expected: "NEEDS_LINE",
    },
  ];

  for (const tc of cases) {
    const actual = gradePick(tc.pick, tc.result);
    assert.strictEqual(
      actual.outcome,
      tc.expected,
      `Failed [${tc.name}]: expected ${tc.expected}, got ${actual.outcome} (${actual.reason})`
    );
  }

  console.log(`✅ Grader unit tests passed: ${cases.length}/${cases.length}`);

  // Test duplicate pick update raising stars (e.g. Bilbao 3⭐️ -> 3,5⭐️)
  const seq = parseMessages([
    {
      id: 950,
      date: "2026-12-21T17:04:01.000Z",
      text: "✅Update 0h01: Bilbao có 3 điểm (3⭐️)",
    },
    {
      id: 951,
      date: "2026-12-21T20:01:17.000Z",
      text: "✅Update 03h01: Bilbao có 3 điểm (3,5⭐️)",
    },
  ]);
  assert.strictEqual(seq.picks.length, 1);
  assert.strictEqual(seq.picks[0].team, "Athletic Bilbao");
  assert.strictEqual(seq.picks[0].initialStars, 3);
  assert.strictEqual(seq.picks[0].stars, 3.5);
  assert.strictEqual(seq.picks[0].messageId, 951);

  const matched = findMatchForPick(seq.picks[0], [
    {
      source: "espn",
      id: "espn:401882765",
      date: "2026-12-21T20:00:00Z",
      completed: true,
      homeTeam: "Athletic Club",
      awayTeam: "Real Betis",
      homeGoals: 2,
      awayGoals: 1,
    },
  ]);
  assert(matched && matched.id === "espn:401882765", "Expected Bilbao pick to match Athletic Club");
  assert(teamsMatch("Athletic Bilbao", "Athletic Club"));
  assert(teamsMatch("Bayern Munich", "FC Bayern München"));
  assert(teamsMatch("Bodo/Glimt", "Bodø/Glimt"));
  assert(teamsMatch("Koln", "FC Cologne"));
  assert(teamsMatch("1. FC Köln", "FC Cologne"));
  assert(teamsMatch("USG", "Union St.-Gilloise"));
  assert(teamsMatch("Hearts", "Heart of Midlothian"));
  assert(teamsMatch("Estrela", "Amadora"));
  assert(teamsMatch("Guimaraes", "Vitória SC"));
  assert(teamsMatch("Shakhtar", "Shaktar"));
  assert(teamsMatch("HSV", "Hamburg SV"));
  assert(teamsMatch("QPR", "Queens Park Rangers"));
  assert(teamsMatch("AZ", "AZ Alkmaar"));
  assert(teamsMatch("Yokomaha FC", "Yokohama FC"));
  assert(teamsMatch("Shimuzu S Pulse", "Shimizu S-Pulse"));
  // Ensure distinct clubs sharing prefixes/cities never false-match
  assert(!teamsMatch("Paris FC", "Paris Saint-Germain"));
  assert(!teamsMatch("Deportivo", "Alavés"));
  assert(!teamsMatch("Dundee", "Dundee United"));
  assert(!teamsMatch("FC Tokyo", "Tokyo Verdy"));
  assert(!teamsMatch("Inter", "Inter Miami"));
  assert(!teamsMatch("Real Sociedad", "Real Sociedad II"));

  // Test API-Football fixture normalization & quota-safe fallback date selection
  const afFixture = normalizeApiFootballFixture({
    fixture: { id: 12345, date: "2026-12-23T09:00:00+00:00", status: { short: "FT" } },
    league: { name: "J1 League" },
    teams: { home: { name: "Yokohama FC" }, away: { name: "Gamba Osaka" } },
    goals: { home: 1, away: 1 },
    score: { fulltime: { home: 1, away: 1 }, penalty: { home: null, away: null } },
  });
  assert(afFixture && afFixture.completed && afFixture.homeGoals === 1 && afFixture.awayGoals === 1);
  assert.strictEqual(
    normalizeApiFootballFixture({
      fixture: { id: 99, status: { short: "FT" } },
      league: { name: "WE League Women" },
      teams: { home: { name: "A" }, away: { name: "B" } },
      goals: { home: 1, away: 0 },
    }),
    null
  );
  const refNow = new Date("2026-12-23T12:00:00Z");
  const fbDates = getFallbackDatesForPicks(
    [
      { date: "2026-12-23T11:30:00Z", isLive: false }, // too recent (30m < 90m) -> skip
      { date: "2026-12-23T11:30:00Z", isLive: true },  // live (30m >= 15m) -> include
      { date: "2026-12-21T08:00:00Z", isLive: false }, // too old (> 24h) -> skip
    ],
    refNow
  );
  assert.deepStrictEqual(fbDates, ["2026-12-23"]);

  // Test "Ít bàn thắng Hull - Liv (2⭐️)" parses Hull City vs Liverpool (not "thắng Hull")
  const hullParsed = parseMessage({
    id: 991,
    date: "2026-12-26T17:24:20.000Z",
    text: "✅Update 0h23: Ít bàn thắng Hull - Liv (2⭐️)",
  });
  assert.strictEqual(hullParsed.picks.length, 1);
  assert.strictEqual(hullParsed.picks[0].pickType, "GOALS_UNDER");
  assert.deepStrictEqual(hullParsed.picks[0].matchTeams, ["Hull City", "Liverpool"]);

  // Test ship (🛳️) rating picks, recap exclusion, upgrade, and formatted output
  const shipParsed = parseMessage({
    id: 90831,
    date: "2026-12-27T19:24:49.000Z",
    text: "✅Update 02h24: Arsenal có 3 điểm (🛳️)",
  });
  assert.strictEqual(shipParsed.picks.length, 1);
  assert.strictEqual(shipParsed.picks[0].team, "Arsenal");
  assert.strictEqual(shipParsed.picks[0].pickType, "WIN");
  assert.strictEqual(shipParsed.picks[0].stars, "🛳️");
  assert.strictEqual(
    formatGradedMessage([
      {
        pick: shipParsed.picks[0],
        match: { homeTeam: "Arsenal", awayTeam: "Brighton", homeGoals: 2, awayGoals: 1 },
        grade: { outcome: "WIN" },
      },
    ]),
    "+ Arsenal 2-1 Brighton (🛳️): ✅"
  );
  // Ship recap line must be ignored
  const shipRecap = parseMessage({
    id: 90832,
    date: "2026-12-28T01:00:00.000Z",
    text: "+ Arsenal (🛳️): ✅",
  });
  assert.strictEqual(shipRecap.picks.length, 0);
  // Upgrade from star rating to ship
  const shipUpgradeSeq = parseMessages([
    { id: 1, date: "2026-12-27T18:00:00.000Z", text: "✅Update 01h00: Arsenal có 3 điểm (4⭐️)" },
    { id: 2, date: "2026-12-27T19:00:00.000Z", text: "✅Update 02h00: Arsenal nâng cấp lên 🛳️" },
  ]);
  assert.strictEqual(shipUpgradeSeq.picks.length, 1);
  assert.strictEqual(shipUpgradeSeq.picks[0].initialStars, 4);
  assert.strictEqual(shipUpgradeSeq.picks[0].stars, "🛳️");
  assert.strictEqual(isCandidateStarredPickLine("Mẫu câu lạ ABC (🛳️)"), true);
  assert.strictEqual(isCandidateStarredPickLine("+ Arsenal (🛳️): ✅"), false);

  console.log("✅ Parser star-update, alias matching, ship (🛳️) & API-Football fallback tests passed");
}

async function runFallbackCacheTests() {
  let memCache = {};
  let calls = 0;
  const cacheStore = {
    load: async () => ({ ...memCache }),
    save: async (c) => {
      memCache = { ...c };
    },
  };
  const fakeFetcher = async () => {
    calls += 1;
    return [
      {
        source: "api-football",
        id: "af:1",
        date: "2026-12-26T10:00:00Z",
        completed: false,
        homeTeam: "Gamba Osaka",
        awayTeam: "Cerezo Osaka",
        homeGoals: 0,
        awayGoals: 0,
      },
    ];
  };

  // 1) Unmatched pick: 1st call hits API, 2nd call 30m later uses 3h cache (0 new calls)
  const unmatched = [{ date: "2026-12-26T08:00:00Z", team: "Unknown Club XYZ", isLive: false }];
  await fetchFallbackMatchesForPicks(unmatched, new Date("2026-12-26T10:00:00Z"), {
    fetcher: fakeFetcher,
    cacheStore,
  });
  assert.strictEqual(calls, 1);
  await fetchFallbackMatchesForPicks(unmatched, new Date("2026-12-26T10:30:00Z"), {
    fetcher: fakeFetcher,
    cacheStore,
  });
  assert.strictEqual(calls, 1, "Expected 3h cache hit for unmatched pick");

  // 2) Pick matching an in-progress fixture refreshes after 15m
  const inProgressPick = [{ date: "2026-12-26T08:00:00Z", team: "Gamba Osaka", isLive: false }];
  await fetchFallbackMatchesForPicks(inProgressPick, new Date("2026-12-26T10:16:00Z"), {
    fetcher: fakeFetcher,
    cacheStore,
  });
  assert.strictEqual(calls, 2, "Expected 15m refresh when matched fixture is in progress");
  console.log("✅ API-Football two-tier cache tests passed");
}

function runAutofixDetectionTests() {
  // 1) Detect unparsed starred lines while ignoring recap lines and long commentary
  const unparsedCheck = findUnparsedStarredLines({
    id: 2001,
    date: "2026-12-27T01:00:00.000Z",
    text: [
      "+ Hull City 1-1 Liverpool (2⭐️): ✅",
      "✅Update 08h00: Kèo đặc biệt chưa từng có XYZ (2,5⭐️)",
      "✅Update 08h05: Arsenal -0.5 (2⭐️)",
    ].join("\n"),
  });
  assert.strictEqual(unparsedCheck.picks.length, 1);
  assert.strictEqual(unparsedCheck.unparsedLines.length, 1);
  assert.strictEqual(
    unparsedCheck.unparsedLines[0],
    "✅Update 08h00: Kèo đặc biệt chưa từng có XYZ (2,5⭐️)"
  );

  // 2) 4-hour overdue threshold & upcoming fixture exemption
  const now = new Date("2026-12-27T12:00:00.000Z");
  const overdueUnparsed = [
    {
      id: 3001,
      date: "2026-12-27T07:30:00.000Z", // 4.5h old -> overdue
      text: "Mẫu câu mới ABC (2⭐️)",
      unparsedLines: ["Mẫu câu mới ABC (2⭐️)"],
    },
    {
      id: 3002,
      date: "2026-12-27T09:30:00.000Z", // 2.5h old -> NOT overdue yet
      text: "Mẫu câu mới DEF (2⭐️)",
      unparsedLines: ["Mẫu câu mới DEF (2⭐️)"],
    },
  ];
  const pendingPicks = [
    {
      // Early pre-match pick posted 5h ago for a match kicking off in 2h -> matched upcoming fixture, NOT broken
      dedupeKey: "2026-12-27|arsenal|HANDICAP|-0.5",
      date: "2026-12-27T07:00:00.000Z",
      team: "Arsenal",
      pickType: "HANDICAP",
      handicap: -0.5,
      rawLine: "Arsenal -0.5 (2⭐️)",
    },
    {
      // Typo team posted 4.5h ago with no matching fixture -> overdue UNMATCHED_PICK
      dedupeKey: "2026-12-27|clb la hoac|WIN|",
      date: "2026-12-27T07:30:00.000Z",
      team: "CLB La Hoac",
      pickType: "WIN",
      rawLine: "CLB La Hoac có 3 điểm (2⭐️)",
    },
  ];
  const matches = [
    {
      source: "espn",
      id: "espn:999",
      date: "2026-12-27T14:00:00.000Z", // future kickoff
      completed: false,
      homeTeam: "Arsenal",
      awayTeam: "Chelsea",
      homeGoals: null,
      awayGoals: null,
    },
  ];

  const ledger = {
    "pick:already-fixed": { status: "fixed", attempts: 1, lastAttemptAt: "2026-12-27T10:00:00.000Z" },
  };
  const issues = findOverdueIssues({
    pending: pendingPicks,
    unparsed: overdueUnparsed,
    matches,
    ledger,
    now,
    overdueMs: 4 * 60 * 60 * 1000,
  });

  assert.strictEqual(issues.length, 2);
  assert.strictEqual(issues[0].kind, "UNPARSED_STARRED_MESSAGE");
  assert.strictEqual(issues[0].key, "unparsed:3001");
  assert.strictEqual(issues[1].kind, "UNMATCHED_PICK");
  assert.strictEqual(issues[1].key, "pick:2026-12-27|clb la hoac|WIN|");

  // 3) Cooldown & max attempts check
  assert.strictEqual(
    canAttemptAutofix(
      "pick:x",
      { "pick:x": { attempts: 1, status: "fixing", lastAttemptAt: "2026-12-27T11:00:00.000Z" } },
      now
    ),
    false,
    "Should respect 2h retry cooldown"
  );
  assert.strictEqual(
    canAttemptAutofix(
      "pick:x",
      { "pick:x": { attempts: 2, status: "fixing", lastAttemptAt: "2026-12-27T08:00:00.000Z" } },
      now
    ),
    false,
    "Should stop after MAX_AUTOFIX_ATTEMPTS=2"
  );
  console.log("✅ Autofix 4h overdue detection & guardrail tests passed");
}

function runHistoricalBenchmark() {
  if (!fs.existsSync(STARRED_PATH)) {
    console.log("⚠️ tmp/starred.json not found, skipping historical benchmark.");
    return;
  }

  const data = JSON.parse(fs.readFileSync(STARRED_PATH, "utf8"));
  const { picks, upgrades, duplicatesRemoved } = parseMessages(data.messages);

  // Find any lines with (X⭐) that were NOT recap and NOT parsed
  const RATING_RE = /\(\s*([0-9]+(?:[.,][0-9]+)?)\s*[⭐🌟★☆✦✧✨✴✳✪✫✬✭✮✯✰]\uFE0F?\s*\)/u;
  const RECAP_RE = /^[+\-•👉]\s*(?:\d+\/\d+\s*:\s*)?.*\(\s*[0-9.,]+\s*⭐\uFE0F?\s*\)\s*[:：]/u;
  const missed = [];
  for (const msg of data.messages) {
    const res = parseMessage(msg);
    const msgParsedLines = new Set(res.picks.map((p) => p.rawLine));
    const lines = msg.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (!RATING_RE.test(line)) continue;
      if (RECAP_RE.test(line)) continue;
      if (!msgParsedLines.has(line)) {
        missed.push({ id: msg.id, dateVn: msg.dateVn, line });
      }
    }
  }

  const byType = {};
  const unknownTeams = new Set();
  let teamPickCount = 0;
  let knownTeamCount = 0;

  for (const p of picks) {
    byType[p.pickType] = (byType[p.pickType] || 0) + 1;
    if (p.teamRaw) {
      teamPickCount += 1;
      if (isKnownTeam(p.teamRaw)) {
        knownTeamCount += 1;
      } else {
        unknownTeams.add(p.teamRaw);
      }
    }
  }

  const upgradedPicks = picks.filter((p) => p.initialStars != null);

  fs.writeFileSync(
    OUT_PATH,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        sourceMessages: data.messages.length,
        totalPicks: picks.length,
        duplicatesRemoved,
        upgradesFound: upgrades.length,
        upgradesApplied: upgradedPicks.length,
        byType,
        picks,
      },
      null,
      2
    ),
    "utf8"
  );

  console.log("\n=== HISTORICAL BENCHMARK (tmp/starred.json) ===");
  console.log(`Messages scanned   : ${data.messages.length}`);
  console.log(`Parsed picks       : ${picks.length}`);
  console.log(`Duplicates removed : ${duplicatesRemoved}`);
  console.log(`Star upgrades      : ${upgrades.length} found, ${upgradedPicks.length} applied to picks`);
  console.log(
    `Team alias coverage: ${knownTeamCount}/${teamPickCount} (${((knownTeamCount / teamPickCount) * 100).toFixed(2)}%)`
  );
  console.log(`Unknown teams      : ${unknownTeams.size > 0 ? [...unknownTeams].join(", ") : "NONE"}`);
  console.log("\nBreakdown by pickType:");
  console.table(byType);

  // Filter out expected duplicates and long narrative commentary from missed
  const trueMissed = missed.filter(
    (m) => m.line.length <= 120 && !/(?:đúng|sai)\s+\d+%/i.test(m.line)
  );
  console.log(`Unparsed candidate lines (excluding duplicates/commentary): ${trueMissed.length}`);
  if (trueMissed.length > 0) {
    trueMissed.forEach((m) => console.log(`  [${m.id}] ${m.line}`));
  }

  console.log(`\nSaved standardized picks to: ${OUT_PATH}`);
}

(async () => {
  runGraderUnitTests();
  await runFallbackCacheTests();
  runAutofixDetectionTests();
  runHistoricalBenchmark();
})();
