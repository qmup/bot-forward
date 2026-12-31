const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { Api } = require("telegram");
const { CustomFile } = require("telegram/client/uploads");
const {
  normalizeTeam,
  parseMessage,
  parseMessages,
  isKnownTeam,
  teamsMatch,
  isCandidateStarredPickLine,
  findUnparsedStarredLines,
} = require("../src/picks/parser");
const { gradePick } = require("../src/picks/grader");
const { formatGradedMessage, runGradeJob } = require("../src/picks/job");
const {
  mergeMatchLists,
  findMatchForPick,
  normalizeApiFootballFixture,
  getFallbackDatesForPicks,
  fetchFallbackMatchesForPicks,
} = require("../src/picks/livescore");
const { findOverdueIssues } = require("../src/picks/autofix");
const { canAttemptAutofix } = require("../src/picks/store");
const {
  getDocumentFileName,
  getDocumentInfo,
} = require("../src/forwarder/media");
const { handleMessage } = require("../src/forwarder/handler");
const {
  createMemoryReplyStore,
  getReplyToSourceId,
  resolveReplyToByTarget,
} = require("../src/forwarder/reply-map");
const { SOURCE_GROUP_ID, TARGETS } = require("../src/config");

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

  // Shorthand "team 3 điểm" and "bri" / "MC" aliases from live autofix commits
  const shorthandParsed = parseMessage({
    id: 90950,
    date: "2026-12-30T19:00:00.000Z",
    text: "✅Update 02h00:\n+ MC 3 điểm (2⭐️)\n+ Bri có điểm (1,5⭐️)",
  });
  assert.strictEqual(shorthandParsed.picks.length, 2);
  assert.strictEqual(shorthandParsed.picks[0].team, "Manchester City");
  assert.strictEqual(shorthandParsed.picks[0].pickType, "WIN");
  assert.strictEqual(shorthandParsed.picks[1].team, "Brighton & Hove Albion");
  assert.strictEqual(shorthandParsed.picks[1].pickType, "GET_POINT");

  // Prototype-key safety & non-starred fast-exit checks
  assert.strictEqual(normalizeTeam("constructor"), "constructor");
  assert.strictEqual(isKnownTeam("toString"), false);
  assert.strictEqual(teamsMatch("constructor", "toString"), false);
  assert.strictEqual(teamsMatch("Willem II", "Willem II"), true);
  assert.deepStrictEqual(
    findUnparsedStarredLines({ id: 1, date: "2026-12-27T00:00:00Z", text: "Tin thường không có sao" }),
    { picks: [], upgrades: [], unparsedLines: [] }
  );

  // Merge ESPN + football-data dedup & single-pass findMatchForPick tie-breaking
  const mergedMatches = mergeMatchLists(
    [
      [
        {
          source: "espn",
          id: "espn:1",
          date: "2026-12-27T15:00:00Z",
          completed: true,
          homeTeam: "Athletic Club",
          awayTeam: "Real Betis",
          homeGoals: 2,
          awayGoals: 1,
          odds: { overUnder: 2.5 },
        },
        {
          source: "espn",
          id: "espn:2",
          date: "2026-12-27T17:00:00Z",
          completed: true,
          homeTeam: "Custom NonCanon FC",
          awayTeam: "Arsenal",
          homeGoals: 0,
          awayGoals: 3,
        },
      ],
    ],
    [
      {
        source: "football-data",
        id: "fd:1",
        date: "2026-12-27T15:00:00Z",
        completed: true,
        homeTeam: "Athletic Bilbao",
        awayTeam: "Real Betis",
        homeGoals: 2,
        awayGoals: 1,
      },
      {
        source: "football-data",
        id: "fd:2",
        date: "2026-12-27T17:00:00Z",
        completed: true,
        homeTeam: "Custom NonCanon",
        awayTeam: "Arsenal FC",
        homeGoals: 0,
        awayGoals: 3,
      },
      {
        source: "football-data",
        id: "fd:3",
        date: "2026-12-27T19:00:00Z",
        completed: true,
        homeTeam: "Liverpool",
        awayTeam: "Chelsea",
        homeGoals: 1,
        awayGoals: 0,
      },
    ]
  );
  assert.deepStrictEqual(
    mergedMatches.map((m) => m.id),
    ["espn:1", "espn:2", "fd:3"],
    "mergeMatchLists should deduplicate canonical and non-canonical matches while preserving ESPN"
  );

  const bestPickMatch = findMatchForPick(
    { date: "2026-12-27T14:00:00Z", team: "Arsenal" },
    [
      { id: "m1", date: "2026-12-27T14:30:00Z", completed: false, homeTeam: "Arsenal", awayTeam: "Chelsea" },
      { id: "m2", date: "2026-12-27T18:00:00Z", completed: true, homeTeam: "Arsenal", awayTeam: "Liverpool" },
      { id: "m3", date: "2026-12-27T15:00:00Z", completed: true, homeTeam: "Arsenal", awayTeam: "Everton" },
      { id: "m4", date: "2026-12-30T15:00:00Z", completed: true, homeTeam: "Arsenal", awayTeam: "Fulham" },
    ]
  );
  assert.strictEqual(bestPickMatch?.id, "m3", "findMatchForPick should prefer closest completed match within 36h");

  console.log("✅ Parser star-update, alias matching, ship (🛳️) & API-Football fallback tests passed");
}

async function runForwarderAndJobUnitTests() {
  // 1) Media single-pass document info & filename fallback
  const doc = new Api.Document({
    id: 1,
    accessHash: 1,
    fileReference: Buffer.alloc(0),
    date: 0,
    mimeType: "video/mp4",
    size: 1024,
    dcId: 1,
    attributes: [
      new Api.DocumentAttributeVideo({
        duration: 10,
        w: 1280,
        h: 720,
        supportsStreaming: true,
      }),
    ],
  });
  const docInfo = getDocumentInfo(doc);
  assert.strictEqual(docInfo.isVideo, true);
  assert.strictEqual(docInfo.supportsStreaming, true);
  assert.strictEqual(docInfo.isAudio, false);
  assert.strictEqual(getDocumentFileName(doc, 77), "file_77.mp4");

  // 2) Handler uploads photo once and reuses uploaded media for remaining targets
  if (TARGETS.length >= 2) {
    const testReplyStore = createMemoryReplyStore();
    const sendFileCalls = [];
    const reusedMediaMarker = { reused: true };
    const fakeClient = {
      downloadMedia: async () => Buffer.from("fake-jpg-bytes"),
      sendFile: async (target, opts) => {
        sendFileCalls.push({ target, opts });
        return { id: 100 + sendFileCalls.length, media: reusedMediaMarker };
      },
    };
    const photoMsg = {
      id: 555,
      date: 1798300000,
      message: "Ảnh bình thường không có sao",
      media: new Api.MessageMediaPhoto({}),
    };
    await handleMessage(fakeClient, photoMsg, {
      replyStore: testReplyStore,
      lookupPicksStore: null,
    });
    assert.strictEqual(sendFileCalls.length, TARGETS.length);
    assert(sendFileCalls[0].opts.file instanceof CustomFile, "First target should upload CustomFile");
    assert.strictEqual(sendFileCalls[1].opts.file, reusedMediaMarker, "Subsequent targets should reuse uploaded media");

    // Verify fallback to CustomFile if media reuse fails
    let reuseFailedOnce = false;
    const fallbackCalls = [];
    const fallbackClient = {
      downloadMedia: async () => Buffer.from("fake-jpg-bytes"),
      sendFile: async (target, opts) => {
        fallbackCalls.push({ target, isCustom: opts.file instanceof CustomFile, replyTo: opts.replyTo });
        if (opts.file === reusedMediaMarker && !reuseFailedOnce) {
          reuseFailedOnce = true;
          throw new Error("FILE_REFERENCE_EXPIRED");
        }
        return { id: 200 + fallbackCalls.length, media: reusedMediaMarker };
      },
    };
    await handleMessage(fallbackClient, photoMsg, {
      replyStore: testReplyStore,
      lookupPicksStore: null,
    });
    assert.strictEqual(reuseFailedOnce, true);
    assert.strictEqual(fallbackCalls.filter((c) => c.isCustom).length, 2);

    // 2b) Reply forwarding: text + photo replies preserve per-target replyTo IDs
    const replyStore = createMemoryReplyStore();
    const sentMessages = [];
    const sentFiles = [];
    let nextIdByTarget = {
      [String(TARGETS[0])]: 5000,
      [String(TARGETS[1])]: 9000,
    };
    const replyClient = {
      downloadMedia: async () => Buffer.from("reply-photo"),
      sendMessage: async (target, opts) => {
        const key = String(target);
        nextIdByTarget[key] += 1;
        sentMessages.push({ target: key, opts, id: nextIdByTarget[key] });
        return { id: nextIdByTarget[key] };
      },
      sendFile: async (target, opts) => {
        const key = String(target);
        nextIdByTarget[key] += 1;
        sentFiles.push({ target: key, opts, id: nextIdByTarget[key] });
        return { id: nextIdByTarget[key], media: reusedMediaMarker };
      },
    };

    // Original message forwarded first
    await handleMessage(
      replyClient,
      {
        id: 8001,
        date: 1798749010,
        message: "Tin gốc để reply",
      },
      { replyStore, lookupPicksStore: null }
    );

    // Text reply to 8001
    await handleMessage(
      replyClient,
      {
        id: 8002,
        date: 1798752000,
        message: "Tin mới nhất đang reply tin gốc",
        replyTo: new Api.MessageReplyHeader({ replyToMsgId: 8001 }),
      },
      { replyStore, lookupPicksStore: null }
    );

    const replyCallsForT0 = sentMessages.filter((c) => c.target === String(TARGETS[0]));
    const replyCallsForT1 = sentMessages.filter((c) => c.target === String(TARGETS[1]));
    assert.strictEqual(replyCallsForT0[1].opts.replyTo, 5001, "Target 0 text reply must point to target 0's forwarded ID");
    assert.strictEqual(replyCallsForT1[1].opts.replyTo, 9001, "Target 1 text reply must point to target 1's forwarded ID");

    // Photo reply to 8002 (reply chain!)
    await handleMessage(
      replyClient,
      {
        id: 8003,
        date: 1798752100,
        message: "Ảnh reply nối tiếp",
        media: new Api.MessageMediaPhoto({}),
        replyTo: new Api.MessageReplyHeader({ replyToMsgId: 8002 }),
      },
      { replyStore, lookupPicksStore: null }
    );
    assert.strictEqual(sentFiles[0].opts.replyTo, 5002, "Target 0 photo reply must preserve replyTo");
    assert.strictEqual(sentFiles[1].opts.replyTo, 9002, "Target 1 reused-media photo reply must preserve replyTo");

    // 2c) Pre-existing message fallback via Telegram history lookup (e.g. Bournemouth 2⭐️ forwarded before reply-map)
    const legacyReplyStore = createMemoryReplyStore();
    const bournemouthText = "✅Update 03h30: Bournemouth có 3 điểm (2⭐️)";
    const legacySent = [];
    const legacyClient = {
      getMessages: async (entity, params) => {
        if (String(entity) === String(SOURCE_GROUP_ID) && params?.ids) {
          return [{ id: 7700, date: 1798749000, message: bournemouthText }];
        }
        if (String(entity) === String(TARGETS[0])) {
          return [
            { id: 3105, date: 1798749015, out: true, message: bournemouthText },
            { id: 3100, date: 1798740000, out: true, message: "Tin khác" },
          ];
        }
        if (String(entity) === String(TARGETS[1])) {
          return [
            { id: 6209, date: 1798749016, out: true, message: bournemouthText },
          ];
        }
        return [];
      },
      sendMessage: async (target, opts) => {
        legacySent.push({ target: String(target), replyTo: opts.replyTo, message: opts.message });
        return { id: 9999 };
      },
    };

    await handleMessage(
      legacyClient,
      {
        id: 7715,
        chatId: SOURCE_GROUP_ID,
        date: 1798756000,
        message: "Bournemouth thắng 2-0, ăn đủ 2⭐️ nhé anh em!",
        replyTo: new Api.MessageReplyHeader({ replyToMsgId: 7700 }),
      },
      { replyStore: legacyReplyStore, lookupPicksStore: async () => ({}) }
    );

    assert.strictEqual(
      legacySent.find((c) => c.target === String(TARGETS[0]))?.replyTo,
      3105,
      "Should resolve pre-deploy Bournemouth message in Target 0 via Telegram history"
    );
    assert.strictEqual(
      legacySent.find((c) => c.target === String(TARGETS[1]))?.replyTo,
      6209,
      "Should resolve pre-deploy Bournemouth message in Target 1 via Telegram history"
    );
    assert.deepStrictEqual(await legacyReplyStore.get(7700), {
      [String(TARGETS[0])]: 3105,
      [String(TARGETS[1])]: 6209,
    });

    // 2d) Deleted reply target in one chat retries cleanly without replyTo
    const deletedTargetStore = createMemoryReplyStore();
    await deletedTargetStore.set(8800, {
      [String(TARGETS[0])]: 4040,
      [String(TARGETS[1])]: 7070,
    });
    const retryCalls = [];
    const deletedReplyClient = {
      sendMessage: async (target, opts) => {
        retryCalls.push({ target: String(target), replyTo: opts.replyTo });
        if (String(target) === String(TARGETS[0]) && opts.replyTo === 4040) {
          throw new Error("400: MESSAGE_ID_INVALID");
        }
        return { id: 8888 };
      },
    };
    await handleMessage(
      deletedReplyClient,
      {
        id: 8801,
        date: 1798757000,
        message: "Reply khi tin cũ ở target 0 đã bị xoá",
        replyTo: new Api.MessageReplyHeader({ replyToMsgId: 8800 }),
      },
      { replyStore: deletedTargetStore, lookupPicksStore: null }
    );
    assert.deepStrictEqual(
      retryCalls.filter((c) => c.target === String(TARGETS[0])).map((c) => c.replyTo),
      [4040, undefined],
      "Deleted reply target should retry once without replyTo"
    );
    assert.deepStrictEqual(
      retryCalls.filter((c) => c.target === String(TARGETS[1])).map((c) => c.replyTo),
      [7070],
      "Other target should keep its replyTo intact"
    );

    // 2e) Ignore forum topic non-reply and cross-chat external replies
    assert.strictEqual(
      getReplyToSourceId({
        chatId: SOURCE_GROUP_ID,
        replyTo: new Api.MessageReplyHeader({ forumTopic: true, replyToMsgId: 1 }),
      }),
      null
    );
    assert.strictEqual(
      getReplyToSourceId({
        chatId: SOURCE_GROUP_ID,
        replyTo: new Api.MessageReplyHeader({
          forumTopic: true,
          replyToTopId: 1,
          replyToMsgId: 42,
        }),
      }),
      42
    );
    assert.strictEqual(
      getReplyToSourceId({
        chatId: SOURCE_GROUP_ID,
        replyTo: new Api.MessageReplyHeader({
          replyToMsgId: 99,
          replyToPeerId: new Api.PeerChannel({ channelId: 123456789 }),
        }),
      }),
      null
    );

    // 2f) Picks-store fallback resolves replyTo without hitting Telegram getMessages
    const picksFallbackStore = createMemoryReplyStore();
    const resolvedFromPicks = await resolveReplyToByTarget(
      {},
      {
        id: 9901,
        replyTo: new Api.MessageReplyHeader({ replyToMsgId: 9900 }),
      },
      {
        replyStore: picksFallbackStore,
        lookupPicksStore: async (id) =>
          id === 9900
            ? { [String(TARGETS[0])]: 1111, [String(TARGETS[1])]: 2222 }
            : {},
      }
    );
    assert.deepStrictEqual(resolvedFromPicks.replyToByTarget, {
      [String(TARGETS[0])]: 1111,
      [String(TARGETS[1])]: 2222,
    });
  }

  // 3) runGradeJob reuses prefetchedMatches without live HTTP calls
  const prefetchedRes = await runGradeJob({
    now: new Date("2026-12-27T20:00:00Z"),
    dryRun: true,
    skipAutofixTrigger: true,
    picksOverride: [
      {
        dedupeKey: "2026-12-27|arsenal|WIN|",
        date: "2026-12-27T14:00:00Z",
        team: "Arsenal",
        pickType: "WIN",
        stars: 2,
        rawLine: "Arsenal có 3 điểm (2⭐️)",
      },
    ],
    prefetchedMatches: [
      {
        source: "espn",
        id: "espn:test1",
        date: "2026-12-27T15:00:00Z",
        completed: true,
        homeTeam: "Arsenal",
        awayTeam: "Everton",
        homeGoals: 2,
        awayGoals: 0,
      },
    ],
    prefetchedDates: new Set(["2026-12-27"]),
  });
  assert.strictEqual(prefetchedRes.graded, 1);
  assert.strictEqual(prefetchedRes.formattedText, "+ Arsenal 2-0 Everton (2⭐️): ✅");

  console.log("✅ Forwarder media reuse & prefetched grading job tests passed");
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

  // Find any candidate starred/ship lines that were NOT recap and NOT parsed
  const missed = [];
  for (const msg of data.messages) {
    const res = findUnparsedStarredLines(msg);
    for (const line of res.unparsedLines) {
      missed.push({ id: msg.id, dateVn: msg.dateVn, line });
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
  await runForwarderAndJobUnitTests();
  await runFallbackCacheTests();
  runAutofixDetectionTests();
  runHistoricalBenchmark();
})();
