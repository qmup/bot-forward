const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const config = require("../src/config");
const state = require("../src/state");
const { createClient } = require("../src/telegram");
const { getText } = require("../src/forwarder/media");
const { findOverdueIssues } = require("../src/picks/autofix");
const { runGradeJob } = require("../src/picks/job");
const {
  fetchRecentMatches,
  fetchFallbackMatchesForPicks,
  findMatchForPick,
} = require("../src/picks/livescore");
const {
  HAS_RATING_SYMBOL_RE,
  findUnparsedStarredLines,
  teamsMatch,
} = require("../src/picks/parser");
const {
  MAX_AUTOFIX_ATTEMPTS,
  loadState,
  getUnparsedMessages,
  recordParsedEvents,
  recordUnparsedMessages,
  loadAutofixLedger,
  saveAutofixLedger,
  recordAutofixAttempts,
} = require("../src/picks/store");

const ROOT_DIR = path.join(__dirname, "..");
const TMP_DIR = path.join(ROOT_DIR, "tmp");
const CONTEXT_PATH = path.join(TMP_DIR, "autofix-context.json");
const PROMPT_PATH = path.join(TMP_DIR, "autofix-prompt.txt");
const SUMMARY_PATH = path.join(TMP_DIR, "autofix-summary.json");
const ROOT_SUMMARY_PATH = path.join(ROOT_DIR, "autofix-summary.json");

const ALLOWED_FILES = new Set([
  "src/picks/parser.js",
  "src/picks/team-aliases.json",
  "src/picks/livescore.js",
  "src/picks/grader.js",
  "bin/test-parser.js",
]);

const STALE_SCAN_MS = 48 * 60 * 60 * 1000;
const ALERT_THROTTLE_KEY = "picks:autofix:infra-alert-lock";
const ALERT_THROTTLE_SEC = 12 * 60 * 60;

function writeGithubOutput(key, value) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  fs.appendFileSync(outPath, `${key}=${value}\n`, "utf8");
}

function runGit(args, options = {}) {
  return execFileSync("git", args, {
    cwd: ROOT_DIR,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  }).trim();
}

async function sendPersonalNotification(messageText, { dryRun = false } = {}) {
  console.log("\n=== PERSONAL NOTIFICATION ===\n" + messageText + "\n");
  if (dryRun) return;
  if (!config.apiId || !config.apiHash || !config.session || !config.NOTIFY_USER_ID) {
    console.warn("Telegram credentials or NOTIFY_USER_ID missing; skipped notification.");
    return;
  }

  const client = createClient({
    connectionRetries: 5,
    autoReconnect: false,
  });

  await client.connect();
  try {
    await client.sendMessage(config.NOTIFY_USER_ID, {
      message: messageText,
      linkPreview: false,
    });
    console.log(`Sent auto-fix notification to ${config.NOTIFY_USER_ID}`);
  } finally {
    await client.destroy();
  }
}

const GRADED_LINE_RE =
  /^\+\s+(.+?)\s+(\d+)-(\d+)\s+(.+?)\s+\(\s*(?:[0-9]+(?:[.,][0-9]+)?\s*[⭐🌟★☆✦✧✨✴✳✪✫✬✭✮✯✰]\uFE0F?|[0-9.,]*\s*[🛳🚢⛵🛥]\uFE0F?)\s*\)\s*:/gmu;
const UNRESOLVABLE_KEO_RE =
  /ℹ️ Kèo gắn ⭐️ quá 4h chưa có kết quả[\s\S]*?• Kèo:\s*(.+)/gu;

function extractTelegramGradingHistory(targetMsgsByTarget) {
  const gradedReplyTargets = new Set();
  const gradedMatches = [];
  const handledRawLines = new Set();

  for (const [targetKey, msgs] of Object.entries(targetMsgsByTarget)) {
    for (const m of msgs || []) {
      const text = getText(m);
      if (!text) continue;

      let um;
      UNRESOLVABLE_KEO_RE.lastIndex = 0;
      while ((um = UNRESOLVABLE_KEO_RE.exec(text)) !== null) {
        for (const part of um[1].split(";")) {
          const trimmedPart = part.trim();
          if (trimmedPart) handledRawLines.add(trimmedPart);
        }
      }

      let gm;
      GRADED_LINE_RE.lastIndex = 0;
      let hasGradedLine = false;
      while ((gm = GRADED_LINE_RE.exec(text)) !== null) {
        hasGradedLine = true;
        gradedMatches.push({
          dateMs: m.date ? m.date * 1000 : 0,
          homeTeam: gm[1].trim(),
          awayTeam: gm[4].trim(),
        });
      }

      const replyId = m.replyTo?.replyToMsgId;
      if (hasGradedLine && replyId) {
        gradedReplyTargets.add(`${targetKey}:${replyId}`);
      }
    }
  }

  return {
    gradedReplyTargets,
    gradedMatches,
    handledRawLines,
  };
}

function isPickAlreadyGradedInTelegram(pick, forwardedMessageIds, history, teamsMatchFn) {
  for (const [targetKey, fwdId] of Object.entries(forwardedMessageIds || {})) {
    if (fwdId && history.gradedReplyTargets.has(`${targetKey}:${fwdId}`)) {
      return true;
    }
  }

  const pickMs = pick.date ? Date.parse(pick.date) : 0;
  for (const gm of history.gradedMatches) {
    if (pickMs && gm.dateMs) {
      const diffHours = (gm.dateMs - pickMs) / 3600000;
      if (diffHours < -3 || diffHours > 48) continue;
    }

    if (Array.isArray(pick.matchTeams) && pick.matchTeams.length === 2) {
      const [t1, t2] = pick.matchTeams;
      const bothMatch =
        (teamsMatchFn(t1, gm.homeTeam) && teamsMatchFn(t2, gm.awayTeam)) ||
        (teamsMatchFn(t1, gm.awayTeam) && teamsMatchFn(t2, gm.homeTeam));
      if (bothMatch) return true;
    } else if (pick.team) {
      if (
        teamsMatchFn(pick.team, gm.homeTeam) ||
        teamsMatchFn(pick.team, gm.awayTeam)
      ) {
        return true;
      }
    }
  }

  return false;
}

async function syncRecentSourceStarredMessages(now = new Date(), { dryRun = false } = {}) {
  if (!config.apiId || !config.apiHash || !config.session) {
    return { recoveredUnparsed: 0, recoveredPicks: 0 };
  }

  const nowMs = now.getTime();
  const [ledger, store, existingUnparsed] = await Promise.all([
    loadAutofixLedger(now),
    loadState(),
    getUnparsedMessages(now),
  ]);

  if (!ledger._deployedAt && !dryRun) {
    // Baseline starts 12 hours before first activation to catch recent today's picks without ancient history
    ledger._deployedAt = new Date(nowMs - 12 * 60 * 60 * 1000).toISOString();
    await saveAutofixLedger(ledger, now);
  }

  const baselineMs = ledger._deployedAt
    ? Date.parse(ledger._deployedAt)
    : nowMs - 24 * 60 * 60 * 1000;

  const existingUnparsedIds = new Set(existingUnparsed.map((u) => u.id));
  const gradedSet = new Set(store.graded);
  const pendingKeys = new Set(store.pending.map((p) => p.dedupeKey));

  const client = createClient({
    connectionRetries: 3,
    autoReconnect: false,
  });

  let recoveredUnparsed = 0;
  let recoveredPicks = 0;

  try {
    await client.connect();

    const [sourceMsgs, ...targetMsgLists] = await Promise.all([
      client.getMessages(config.SOURCE_GROUP_ID, { limit: 40 }),
      ...config.TARGETS.map((target) =>
        client.getMessages(target, { limit: 80 }).catch(() => [])
      ),
    ]);

    const targetMsgsByTarget = {};
    const targetIndexes = [];
    for (let i = 0; i < config.TARGETS.length; i += 1) {
      const key = String(config.TARGETS[i]);
      const msgs = targetMsgLists[i] || [];
      targetMsgsByTarget[key] = msgs;

      const exactByText = new Map();
      const trimmedList = [];
      for (const m of msgs) {
        const t = getText(m).trim();
        if (!t) continue;
        if (!exactByText.has(t) && m.id) {
          exactByText.set(t, m.id);
        }
        if (m.id) {
          trimmedList.push({ id: m.id, text: t });
        }
      }
      targetIndexes.push({ key, exactByText, trimmedList });
    }

    const history = extractTelegramGradingHistory(targetMsgsByTarget);

    function findForwardedIds(sourceText) {
      const trimmed = sourceText.trim();
      const ids = {};
      for (const { key, exactByText, trimmedList } of targetIndexes) {
        const exactId = exactByText.get(trimmed);
        if (exactId) {
          ids[key] = exactId;
          continue;
        }
        const prefixHit = trimmedList.find((item) => item.text.startsWith(trimmed));
        if (prefixHit) {
          ids[key] = prefixHit.id;
        }
      }
      return ids;
    }

    const newUnparsedEntries = [];
    const newRecoveredPicks = [];

    for (const msg of sourceMsgs) {
      if (!msg || !msg.date) continue;
      const msgDateMs = msg.date * 1000;
      if (msgDateMs < baselineMs || nowMs - msgDateMs > STALE_SCAN_MS) continue;

      const text = getText(msg);
      if (!text || !HAS_RATING_SYMBOL_RE.test(text)) continue;

      const dateIso = new Date(msgDateMs).toISOString();
      const parsed = findUnparsedStarredLines({
        id: msg.id,
        date: dateIso,
        text,
      });

      if (!parsed.picks.length && !parsed.unparsedLines.length) continue;

      const forwardedMessageIds = findForwardedIds(text);
      const alreadyRepliedInTg = Object.entries(forwardedMessageIds).some(
        ([tKey, fwdId]) =>
          fwdId && history.gradedReplyTargets.has(`${tKey}:${fwdId}`)
      );

      const remainingUnparsedLines = parsed.unparsedLines.filter(
        (l) => !history.handledRawLines.has(l.trim())
      );

      if (
        remainingUnparsedLines.length > 0 &&
        !alreadyRepliedInTg &&
        !existingUnparsedIds.has(msg.id) &&
        !ledger[`unparsed:${msg.id}`]
      ) {
        newUnparsedEntries.push({
          id: msg.id,
          date: dateIso,
          text,
          unparsedLines: remainingUnparsedLines,
          forwardedMessageIds,
        });
        existingUnparsedIds.add(msg.id);
      }

      const missingPicks = parsed.picks.filter(
        (p) =>
          !gradedSet.has(p.dedupeKey) &&
          !pendingKeys.has(p.dedupeKey) &&
          !(p.rawLine && history.handledRawLines.has(p.rawLine.trim())) &&
          !isPickAlreadyGradedInTelegram(p, forwardedMessageIds, history, teamsMatch)
      );
      if (missingPicks.length > 0) {
        const hasFwdIds = Object.keys(forwardedMessageIds).length > 0;
        for (const p of missingPicks) {
          if (hasFwdIds) {
            p.forwardedMessageIds = { ...forwardedMessageIds };
          }
          pendingKeys.add(p.dedupeKey);
          newRecoveredPicks.push(p);
        }
      }
    }

    const saveTasks = [];
    if (newUnparsedEntries.length > 0) {
      saveTasks.push(
        recordUnparsedMessages(newUnparsedEntries, now).then((res) => {
          recoveredUnparsed = res.added || newUnparsedEntries.length;
        })
      );
    }
    if (newRecoveredPicks.length > 0) {
      saveTasks.push(
        recordParsedEvents({ picks: newRecoveredPicks, upgrades: [] }).then((res) => {
          recoveredPicks = res.added;
        })
      );
    }
    if (saveTasks.length) {
      await Promise.all(saveTasks);
    }
  } catch (err) {
    console.warn("Telegram source scan warning:", err?.message || err);
  } finally {
    await client.destroy().catch(() => {});
  }

  if (recoveredUnparsed > 0 || recoveredPicks > 0) {
    console.log(
      `Recovered ungraded items from Telegram: +${recoveredUnparsed} unparsed msg(s), +${recoveredPicks} pick(s)`
    );
  }

  return { recoveredUnparsed, recoveredPicks };
}

function sanitizeIssueForLlm(issue) {
  if (issue.kind === "UNPARSED_STARRED_MESSAGE") {
    return {
      key: issue.key,
      kind: issue.kind,
      ageHours: issue.ageHours,
      message: {
        id: issue.message.id,
        date: issue.message.date,
        text: issue.message.text,
        unparsedLines: issue.message.unparsedLines,
      },
    };
  }

  const { forwardedMessageIds, ...cleanPick } = issue.pick || {};
  return {
    key: issue.key,
    kind: issue.kind,
    ageHours: issue.ageHours,
    pick: cleanPick,
    matchedFixture: issue.matchedFixture || null,
  };
}

function describeIssuesShort(issues) {
  return issues
    .map((issue) => {
      if (issue.kind === "UNPARSED_STARRED_MESSAGE") {
        return (issue.message?.unparsedLines || []).join(" | ") || `msg #${issue.message?.id}`;
      }
      return issue.pick?.rawLine || issue.key;
    })
    .join("; ");
}

function filterRelevantFixtures(issues, fixtures) {
  if (!Array.isArray(fixtures) || fixtures.length <= 45) return fixtures || [];

  const tokens = new Set();
  for (const issue of issues || []) {
    const raw = [
      issue.message?.text || "",
      issue.pick?.rawLine || "",
      issue.pick?.team || "",
      issue.pick?.teamRaw || "",
      ...(issue.pick?.matchTeams || []),
    ].join(" ");
    for (const tok of raw.toLowerCase().split(/[^a-z0-9]+/)) {
      if (tok.length >= 2) tokens.add(tok);
    }
  }

  const scored = fixtures.map((f) => {
    const hay = `${f.homeTeam || ""} ${f.awayTeam || ""} ${f.league || ""}`.toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) score += tok.length >= 4 ? 3 : 1;
    }
    return { f, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const top = scored.filter((s) => s.score > 0).slice(0, 35).map((s) => s.f);
  if (top.length >= 10) return top;
  return [...top, ...scored.slice(0, 35 - top.length).map((s) => s.f)];
}

function buildGeminiPrompt(contextPayload) {
  const compactContext = {
    generatedAt: contextPayload.generatedAt,
    apiFootballConfigured: contextPayload.apiFootballConfigured,
    issues: contextPayload.issues,
    relevantFixtures: filterRelevantFixtures(
      contextPayload.issues,
      contextPayload.availableFixtures
    ),
  };

  return [
    "You are maintaining the `bot-forward` football pick parser & livescore grader.",
    "One or more starred (`⭐️` / `🛳️`) Telegram picks have not produced a graded result 4+ hours after receipt.",
    "",
    "IMPORTANT EFFICIENCY RULE (Free Tier 5 RPM limit): Be concise and minimize turns (aim for 2-4 total turns).",
    "Do NOT read files inside `tmp/` (it is gitignored). All diagnostic context is already provided below.",
    "",
    "=== DIAGNOSTIC CONTEXT (JSON) ===",
    JSON.stringify(compactContext, null, 2),
    "=== END CONTEXT ===",
    "",
    "Instructions:",
    "1. Diagnose the root cause from the JSON above:",
    "   - `UNPARSED_STARRED_MESSAGE`: inspect `src/picks/parser.js` and add clean support for the missed Vietnamese/English pick syntax without breaking existing patterns.",
    "   - `UNMATCHED_PICK`: check `relevantFixtures` above for the match under a different spelling/abbreviation and add lowercase alias -> canonical name in `src/picks/team-aliases.json` (never alias reserve/youth teams like II/B/U21 to first teams, and never alias distinct same-city clubs together). Only if the league is absent from `relevantFixtures`, inspect `src/picks/livescore.js`.",
    "   - If the match was genuinely postponed/cancelled/absent from all public APIs (NOT a code bug), leave code untouched and set `\"fixed\": false, \"unresolvable\": true`.",
    "2. STRICT FILE ALLOWLIST: Only edit files within: `src/picks/parser.js`, `src/picks/team-aliases.json`, `src/picks/livescore.js`, `src/picks/grader.js`, `bin/test-parser.js`.",
    "3. Add a regression test for the fixed case(s) in `bin/test-parser.js`, run `npm run test:parser` to verify 100% pass, and do NOT run `git commit` or `git push`.",
    "4. Write `autofix-summary.json` in the repository root with valid JSON:",
    "{",
    '  "fixed": true,',
    '  "unresolvable": false,',
    '  "commitMessage": "fix(picks): short English commit title",',
    '  "summaryVi": "Tóm tắt ngắn gọn 1-2 câu tiếng Việt về nguyên nhân và những gì đã sửa"',
    "}",
  ].join("\n");
}

async function runPrepare({ now = new Date(), dryRun = false } = {}) {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  if (fs.existsSync(SUMMARY_PATH)) fs.rmSync(SUMMARY_PATH, { force: true });
  if (fs.existsSync(ROOT_SUMMARY_PATH)) fs.rmSync(ROOT_SUMMARY_PATH, { force: true });

  await syncRecentSourceStarredMessages(now, { dryRun });

  // First attempt normal promotion + grading in case matches recently finished
  const gradeRes = await runGradeJob({ now, dryRun, skipAutofixTrigger: true });

  const pending = gradeRes.remainingPending || [];
  const unparsed = gradeRes.unparsed || [];
  const ledger = gradeRes.autofixLedger || {};

  let allMatches = gradeRes.allMatches || [];
  if ((pending.length || unparsed.length) && !allMatches.length) {
    const candidateDates = [
      ...pending.map((p) => p.date),
      ...unparsed.map((u) => u.date),
    ].filter(Boolean);
    const recent = await fetchRecentMatches(now, candidateDates);
    const unmatchedPending = pending.filter((p) => !findMatchForPick(p, recent));
    const fallback = unmatchedPending.length
      ? await fetchFallbackMatchesForPicks(unmatchedPending, now)
      : [];
    allMatches = fallback.length ? [...recent, ...fallback] : recent;
  } else if (unparsed.length && allMatches.length) {
    const extraUnparsedDates = unparsed.map((u) => u.date).filter(Boolean);
    const coveredDays = new Set([
      new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      now.toISOString().slice(0, 10),
      ...pending.map((p) => p.date && p.date.slice(0, 10)).filter(Boolean),
    ]);
    const missingDates = extraUnparsedDates.filter(
      (d) => !coveredDays.has(String(d).slice(0, 10))
    );
    if (missingDates.length) {
      const extraRecent = await fetchRecentMatches(now, missingDates);
      const seen = new Set(allMatches.map((m) => m.id));
      allMatches = [
        ...allMatches,
        ...extraRecent.filter((m) => !seen.has(m.id)),
      ];
    }
  }

  const issues = findOverdueIssues({
    pending,
    unparsed,
    matches: allMatches,
    ledger,
    now,
  });

  if (!issues.length) {
    console.log("No overdue starred picks or unparsed messages (>= 4h) need auto-fix.");
    writeGithubOutput("needs_fix", "false");
    return { needsFix: false, issues: [] };
  }

  console.log(
    `Preparing auto-fix context for ${issues.length} overdue item(s): ${issues
      .map((i) => i.key)
      .join(", ")}`
  );

  if (!dryRun) {
    await recordAutofixAttempts(
      issues.map((issue) => [issue.key, { status: "fixing" }]),
      now
    );
  }

  const contextPayload = {
    generatedAt: now.toISOString(),
    overdueHoursThreshold: Number((config.OVERDUE_PICK_MS / 3600000).toFixed(2)),
    apiFootballConfigured: Boolean(config.apiFootballKey),
    issues: issues.map(sanitizeIssueForLlm),
    availableFixtures: allMatches.map((m) => ({
      source: m.source,
      league: m.league,
      date: m.date,
      completed: m.completed,
      statusDetail: m.statusDetail,
      homeTeam: m.homeTeam,
      awayTeam: m.awayTeam,
      homeGoals: m.homeGoals,
      awayGoals: m.awayGoals,
      odds: m.odds || null,
    })),
  };

  fs.writeFileSync(CONTEXT_PATH, JSON.stringify(contextPayload, null, 2), "utf8");
  fs.writeFileSync(PROMPT_PATH, buildGeminiPrompt(contextPayload), "utf8");
  writeGithubOutput("needs_fix", "true");

  return { needsFix: true, issues };
}

function enforceAllowedGitChanges() {
  const raw = execFileSync("git", ["status", "--porcelain", "-uall"], {
    cwd: ROOT_DIR,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!raw.trim()) return [];

  const changedAllowed = [];
  const lines = raw.split(/\r?\n/).filter(Boolean);

  for (const line of lines) {
    const status = line.slice(0, 2);
    let filePart = line.slice(3).trim();
    if (filePart.includes(" -> ")) {
      filePart = filePart.split(" -> ").pop().trim();
    }
    filePart = filePart.replace(/^"|"$/g, "");

    if (!ALLOWED_FILES.has(filePart)) {
      console.warn(`Reverting disallowed file modification: ${filePart} (${status})`);
      const abs = path.join(ROOT_DIR, filePart);
      if (status === "??") {
        fs.rmSync(abs, { recursive: true, force: true });
      } else {
        try {
          runGit(["checkout", "HEAD", "--", filePart]);
        } catch {
          fs.rmSync(abs, { recursive: true, force: true });
        }
      }
      continue;
    }

    changedAllowed.push(filePart);
  }

  return [...new Set(changedAllowed)];
}

function clearPicksRequireCache() {
  const picksDir = path.join(ROOT_DIR, "src", "picks") + path.sep;
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(picksDir)) {
      delete require.cache[key];
    }
  }
}

function readSummaryFile() {
  for (const p of [ROOT_SUMMARY_PATH, SUMMARY_PATH]) {
    try {
      if (fs.existsSync(p)) {
        return JSON.parse(fs.readFileSync(p, "utf8"));
      }
    } catch (err) {
      console.warn(`Could not parse ${p}:`, err.message);
    }
  }
  return null;
}

function sanitizeCommitMessage(raw) {
  const cleaned = String(raw || "")
    .split(/\r?\n/)[0]
    .replace(/[^\x20-\x7EÀ-ỹ]/g, "")
    .trim();
  if (!cleaned) return "fix(picks): auto-fix overdue starred pick handling";
  if (!/^(?:fix|feat|chore)/i.test(cleaned)) {
    return `fix(picks): ${cleaned}`.slice(0, 100);
  }
  return cleaned.slice(0, 100);
}

async function verifyResolvedIssues(context, now = new Date()) {
  clearPicksRequireCache();
  const freshParser = require("../src/picks/parser");
  const freshLivescore = require("../src/picks/livescore");

  const candidateDates = [];
  const pendingToCheck = [];
  for (const issue of context.issues || []) {
    if (issue.message?.date) candidateDates.push(issue.message.date);
    if (issue.pick?.date) {
      candidateDates.push(issue.pick.date);
      pendingToCheck.push(issue.pick);
    }
  }

  const recent = await freshLivescore.fetchRecentMatches(now, candidateDates);
  const unmatchedForFallback = pendingToCheck.filter(
    (p) => !freshLivescore.findMatchForPick(p, recent)
  );
  const fallback = unmatchedForFallback.length
    ? await freshLivescore.fetchFallbackMatchesForPicks(unmatchedForFallback, now)
    : [];
  const allMatches = fallback.length ? [...recent, ...fallback] : recent;

  const resolvedKeys = [];
  for (const issue of context.issues || []) {
    if (issue.kind === "UNPARSED_STARRED_MESSAGE") {
      const parsed = freshParser.findUnparsedStarredLines(issue.message);
      if (parsed.picks.length > 0 || parsed.upgrades.length > 0) {
        resolvedKeys.push(issue.key);
      }
    } else if (issue.kind === "UNMATCHED_PICK" && issue.pick) {
      const refreshedPick = {
        ...issue.pick,
        team: issue.pick.teamRaw
          ? freshParser.normalizeTeam(issue.pick.teamRaw)
          : issue.pick.team,
      };
      const match = freshLivescore.findMatchForPick(refreshedPick, allMatches);
      if (match) {
        resolvedKeys.push(issue.key);
      } else if (issue.pick.rawLine) {
        const reparsed = freshParser.parseMessage({
          id: issue.pick.messageId,
          date: issue.pick.date,
          text: issue.pick.matchHeader
            ? `${issue.pick.matchHeader}\n${issue.pick.rawLine}`
            : issue.pick.rawLine,
        });
        if (
          reparsed.picks.some(
            (p) => freshLivescore.findMatchForPick(p, allMatches) != null
          )
        ) {
          resolvedKeys.push(issue.key);
        }
      }
    } else if (issue.kind === "STUCK_MATCH_STATUS" && issue.pick) {
      const match = freshLivescore.findMatchForPick(issue.pick, allMatches);
      if (match && match.completed && match.homeGoals != null && match.awayGoals != null) {
        resolvedKeys.push(issue.key);
      }
    }
  }

  const prefetchedDates = new Set([
    new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
    now.toISOString().slice(0, 10),
    ...candidateDates.map((d) => String(d).slice(0, 10)),
  ]);

  return {
    resolvedKeys,
    allMatches,
    prefetchedDates,
    freshParser,
    freshJob: require("../src/picks/job"),
    freshStore: require("../src/picks/store"),
  };
}

async function refreshExistingPendingPicks(freshParser, freshStore) {
  const store = await freshStore.loadState();
  let updated = false;

  const refreshedPending = store.pending.map((pick) => {
    let nextPick = { ...pick };
    if (pick.rawLine) {
      const reparsed = freshParser.parseMessage({
        id: pick.messageId,
        date: pick.date,
        text: pick.matchHeader ? `${pick.matchHeader}\n${pick.rawLine}` : pick.rawLine,
      });
      if (reparsed.picks.length === 1) {
        const rp = reparsed.picks[0];
        nextPick = {
          ...rp,
          stars: pick.stars,
          initialStars: pick.initialStars,
          forwardedMessageIds: pick.forwardedMessageIds,
        };
      }
    }
    if (nextPick.teamRaw) {
      nextPick.team = freshParser.normalizeTeam(nextPick.teamRaw);
    }
    if (JSON.stringify(nextPick) !== JSON.stringify(pick)) {
      updated = true;
    }
    return nextPick;
  });

  if (updated) {
    await freshStore.savePendingPicks(refreshedPending);
  }
}

async function handleUnresolvedOutcome(context, summary, geminiOutcome, now, { dryRun = false } = {}) {
  writeGithubOutput("deployed", "false");
  const issues = context.issues || [];
  const issueDesc = describeIssuesShort(issues);

  if (geminiOutcome && geminiOutcome !== "success") {
    // Roll back attempt count on infra failure (e.g. missing GEMINI_API_KEY) and alert at most once per 12h
    if (!dryRun) {
      const ledger = await loadAutofixLedger(now);
      for (const issue of issues) {
        if (ledger[issue.key]) {
          ledger[issue.key].attempts = Math.max(0, (ledger[issue.key].attempts || 1) - 1);
          ledger[issue.key].status = "retry_pending";
        }
      }
      await saveAutofixLedger(ledger, now);
    }

    let shouldAlert = true;
    if (!dryRun && state.hasRedis()) {
      const lock = await state.acquireLock(ALERT_THROTTLE_KEY, ALERT_THROTTLE_SEC);
      shouldAlert = Boolean(lock);
    }

    if (shouldAlert) {
      await sendPersonalNotification(
        [
          "⚠️ Auto-fix phát hiện kèo gắn ⭐️ quá 4h chưa có kết quả nhưng bước chạy Gemini CLI gặp lỗi:",
          `• Kèo: ${issueDesc}`,
          "• Kiểm tra `GEMINI_API_KEY` trong GitHub Actions Secrets của repo `qmup/bot-forward`.",
        ].join("\n"),
        { dryRun }
      );
    }
    return { deployed: false, reason: "gemini_step_failed" };
  }

  const ledger = await loadAutofixLedger(now);
  const exhausted = [];
  for (const issue of issues) {
    const entry = ledger[issue.key] || { attempts: 1 };
    const isUnresolvable =
      Boolean(summary?.unresolvable) ||
      !state.hasRedis() ||
      Number(entry.attempts || 1) >= MAX_AUTOFIX_ATTEMPTS;
    if (isUnresolvable) {
      entry.status = "unresolvable";
      entry.note = summary?.summaryVi || "Unresolvable after max attempts";
      ledger[issue.key] = entry;
      exhausted.push(issue);
    }
  }

  if (!dryRun && exhausted.length > 0) {
    await saveAutofixLedger(ledger, now);
  }

  if (exhausted.length > 0) {
    const reasonText =
      summary?.summaryVi ||
      `Không tìm được dữ liệu trận đấu sau ${MAX_AUTOFIX_ATTEMPTS} lần tự kiểm tra (có thể trận bị hoãn/huỷ hoặc giải đấu không nằm trên API livescore).`;
    await sendPersonalNotification(
      [
        "ℹ️ Kèo gắn ⭐️ quá 4h chưa có kết quả (không phải lỗi sửa code tự động):",
        `• Kèo: ${describeIssuesShort(exhausted)}`,
        `• Chi tiết: ${reasonText}`,
      ].join("\n"),
      { dryRun }
    );
  }

  return { deployed: false, reason: "no_verified_fix" };
}

async function runFinalize({ now = new Date(), dryRun = false } = {}) {
  if (!fs.existsSync(CONTEXT_PATH)) {
    console.log("No tmp/autofix-context.json found; nothing to finalize.");
    return { deployed: false, reason: "no_context" };
  }

  const context = JSON.parse(fs.readFileSync(CONTEXT_PATH, "utf8"));
  const summary = readSummaryFile();
  const geminiOutcome = process.env.GEMINI_STEP_OUTCOME || "success";

  const changedFiles = enforceAllowedGitChanges();
  if (!changedFiles.length) {
    console.log("No allowlisted files were modified by Gemini.");
    return handleUnresolvedOutcome(context, summary, geminiOutcome, now, { dryRun });
  }

  console.log(`Allowlisted files modified: ${changedFiles.join(", ")}`);

  // Gate 1: Run full parser & grader test suite deterministically
  try {
    execFileSync("npm", ["run", "test:parser"], {
      cwd: ROOT_DIR,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    console.log("Test gate passed: npm run test:parser");
  } catch (err) {
    const errTail = String(err.stderr || err.stdout || err.message || "").slice(-400);
    console.error("Test gate FAILED; reverting candidate changes:\n", errTail);
    runGit(["checkout", "HEAD", "--", ...changedFiles]);
    await sendPersonalNotification(
      [
        "⚠️ Auto-fix thử sửa code cho kèo gắn ⭐️ quá hạn nhưng không vượt qua `npm run test:parser` (đã chặn deploy bản lỗi):",
        `• Kèo: ${describeIssuesShort(context.issues || [])}`,
        `• Lỗi test: ${errTail.split(/\r?\n/).slice(-3).join(" | ")}`,
      ].join("\n"),
      { dryRun }
    );
    return { deployed: false, reason: "test_failed" };
  }

  // Gate 2: Verify the change actually resolves >= 1 overdue issue
  const verification = await verifyResolvedIssues(context, now);
  if (!verification.resolvedKeys.length) {
    console.warn("Modified files passed tests but did not resolve any overdue issue; reverting.");
    runGit(["checkout", "HEAD", "--", ...changedFiles]);
    return handleUnresolvedOutcome(context, summary, geminiOutcome, now, { dryRun });
  }

  console.log(`Verified fix resolves: ${verification.resolvedKeys.join(", ")}`);

  // Gate 3: Commit & push to main so Vercel auto-deploys
  const commitMsg = sanitizeCommitMessage(summary?.commitMessage);
  let shortSha = "dry-run";

  if (!dryRun) {
    runGit(["config", "user.name", "Quan"]);
    runGit(["config", "user.email", "quannmse@gmail.com"]);
    runGit(["add", "--", ...changedFiles]);
    runGit(["commit", "-m", commitMsg]);

    if (process.env.GITHUB_TOKEN && config.githubRepo) {
      const authedUrl = `https://x-access-token:${process.env.GITHUB_TOKEN}@github.com/${config.githubRepo}.git`;
      runGit(["remote", "set-url", "origin", authedUrl]);
    }

    runGit(["pull", "--rebase", "origin", "main"]);
    runGit(["push", "origin", "HEAD:main"]);

    const fullSha = runGit(["rev-parse", "HEAD"]);
    shortSha = fullSha.slice(0, 7);
    console.log(`Pushed auto-fix commit ${shortSha} to origin/main.`);
  }

  // Step 4: Promote newly parseable messages, refresh pending picks, and grade retroactively
  if (!dryRun) {
    await verification.freshStore.promoteNewlyParsedMessages(
      now,
      verification.freshParser.findUnparsedStarredLines
    );
    await refreshExistingPendingPicks(
      verification.freshParser,
      verification.freshStore
    );
  }

  const gradeRes = await verification.freshJob.runGradeJob({
    now,
    dryRun,
    skipAutofixTrigger: true,
    prefetchedMatches: verification.allMatches,
    prefetchedDates: verification.prefetchedDates,
  });

  if (!dryRun) {
    await verification.freshStore.recordAutofixAttempts(
      verification.resolvedKeys.map((key) => [
        key,
        {
          status: "fixed",
          commitSha: shortSha,
          incrementAttempt: false,
        },
      ]),
      now
    );
  }

  // Step 5: Send concise summary + deploy notification to Minh Quân (@doom_victor_von)
  const summaryLine =
    summary?.summaryVi || commitMsg.replace(/^fix(?:\([^)]+\))?:\s*/i, "");
  const retroStatus =
    gradeRes.graded > 0 && gradeRes.formattedText
      ? `Đã chấm & gửi bù:\n${gradeRes.formattedText}`
      : "Đã khớp kèo vào hàng đợi, bot sẽ tự gửi kết quả ngay khi trận đấu kết thúc.";

  const notifyLines = [
    "🛠 Đã tự động fix & deploy bản mới!",
    `• Kèo kẹt: ${describeIssuesShort(context.issues || [])}`,
    `• Đã sửa: ${summaryLine}`,
    `• File: ${changedFiles.join(", ")}`,
    `• ${retroStatus}`,
  ];

  await sendPersonalNotification(notifyLines.join("\n"), { dryRun });
  writeGithubOutput("deployed", dryRun ? "false" : "true");

  return {
    deployed: !dryRun,
    shortSha,
    changedFiles,
    resolvedKeys: verification.resolvedKeys,
    retroGraded: gradeRes.graded,
  };
}

function mergeStoreFiles(incomingPath) {
  if (!incomingPath || !fs.existsSync(incomingPath)) {
    console.log("No incoming store file to merge.");
    return;
  }

  const localPath = path.join(TMP_DIR, "picks-store.json");
  const readJsonSafe = (p) => {
    try {
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch (err) {
      console.warn(`Failed reading ${p}:`, err.message);
    }
    return {};
  };

  const local = readJsonSafe(localPath);
  const incoming = readJsonSafe(incomingPath);

  const mergedGraded = [
    ...new Set([
      ...(Array.isArray(local.graded) ? local.graded : []),
      ...(Array.isArray(incoming.graded) ? incoming.graded : []),
    ]),
  ].slice(-500);
  const gradedSet = new Set(mergedGraded);

  const localPending = Array.isArray(local.pending) ? local.pending : [];
  const incomingPending = Array.isArray(incoming.pending) ? incoming.pending : [];
  const pendingByKey = new Map();
  for (const p of [...incomingPending, ...localPending]) {
    if (!p || !p.dedupeKey || gradedSet.has(p.dedupeKey)) continue;
    pendingByKey.set(p.dedupeKey, p);
  }

  const incomingUnparsedIds = new Set(
    (Array.isArray(incoming.unparsed) ? incoming.unparsed : []).map((u) => u?.id)
  );
  const incomingAutofix =
    incoming.autofix && typeof incoming.autofix === "object" ? incoming.autofix : {};
  const localAutofix =
    local.autofix && typeof local.autofix === "object" ? local.autofix : {};

  const mergedAutofix = { ...localAutofix };
  for (const [k, v] of Object.entries(incomingAutofix)) {
    if (!v || typeof v !== "object") continue;
    const prev = mergedAutofix[k];
    if (
      !prev ||
      k.startsWith("_") ||
      (v.attempts || 0) >= (prev.attempts || 0) ||
      v.status === "fixed" ||
      v.status === "unresolvable"
    ) {
      mergedAutofix[k] = v;
    }
  }

  // Keep local unparsed messages unless incoming fixed/promoted them
  const localUnparsed = Array.isArray(local.unparsed) ? local.unparsed : [];
  const mergedUnparsed = localUnparsed.filter((u) => {
    if (!u || u.id == null) return false;
    const af = mergedAutofix[`unparsed:${u.id}`];
    if (af && (af.status === "fixed" || af.status === "unresolvable")) {
      return false;
    }
    // If message existed before incoming snapshot and was promoted out of incoming.unparsed, drop it
    if (af && !incomingUnparsedIds.has(u.id)) {
      return false;
    }
    return true;
  });

  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.writeFileSync(
    localPath,
    JSON.stringify(
      {
        pending: [...pendingByKey.values()],
        graded: mergedGraded,
        unparsed: mergedUnparsed,
        autofix: mergedAutofix,
      },
      null,
      2
    ),
    "utf8"
  );
  console.log(
    `Merged remote picks-store.json: pending=${pendingByKey.size}, graded=${mergedGraded.length}, unparsed=${mergedUnparsed.length}`
  );
}

function extractRelevantAliases(issues, fixtures) {
  const aliases = require("../src/picks/team-aliases.json");
  const tokens = new Set();
  for (const issue of issues || []) {
    const raw = [
      issue.message?.text || "",
      issue.pick?.rawLine || "",
      issue.pick?.team || "",
      issue.pick?.teamRaw || "",
      ...(issue.pick?.matchTeams || []),
    ].join(" ");
    for (const tok of raw.toLowerCase().split(/[^a-z0-9]+/)) {
      if (tok.length >= 2) tokens.add(tok);
    }
  }
  for (const f of fixtures || []) {
    for (const tok of `${f.homeTeam || ""} ${f.awayTeam || ""}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)) {
      if (tok.length >= 4) tokens.add(tok);
    }
  }

  const subset = {};
  let count = 0;
  for (const [k, v] of Object.entries(aliases)) {
    const hay = `${k} ${v}`.toLowerCase();
    for (const tok of tokens) {
      if (hay.includes(tok)) {
        subset[k] = v;
        count += 1;
        break;
      }
    }
    if (count >= 60) break;
  }
  return subset;
}

function buildCompactApiPrompt(contextPayload, retryError = null) {
  const relevantFixtures = filterRelevantFixtures(
    contextPayload.issues,
    contextPayload.availableFixtures
  ).slice(0, 25);
  const relevantAliases = extractRelevantAliases(
    contextPayload.issues,
    relevantFixtures
  );

  const needsParser = (contextPayload.issues || []).some(
    (i) => i.kind === "UNPARSED_STARRED_MESSAGE" || i.kind === "UNMATCHED_PICK"
  );
  const parserSource = needsParser
    ? fs.readFileSync(path.join(ROOT_DIR, "src/picks/parser.js"), "utf8")
    : "";

  const parts = [
    "You are fixing `bot-forward` (football pick parser & livescore grader). Return ONLY valid JSON matching the schema below.",
    "",
    "=== OVERDUE ISSUES ===",
    JSON.stringify(contextPayload.issues, null, 2),
    "",
    "=== RELEVANT LIVE FIXTURES ===",
    JSON.stringify(relevantFixtures, null, 2),
    "",
    "=== RELEVANT EXISTING TEAM ALIASES (subset of src/picks/team-aliases.json) ===",
    JSON.stringify(relevantAliases, null, 2),
  ];

  if (parserSource) {
    parts.push("", "=== FILE: src/picks/parser.js ===", parserSource);
  }

  if (retryError) {
    parts.push(
      "",
      "=== PREVIOUS ATTEMPT FAILED npm run test:parser ===",
      retryError.slice(-1500)
    );
  }

  parts.push(
    "",
    "Rules:",
    "1. For missing team abbreviations/spellings (e.g. 'bri' -> 'Brighton & Hove Albion'), put lowercase keys in `aliasesToAdd` (never alias reserve/youth teams like II/B/U21 or distinct same-city clubs).",
    "2. For unparsed Vietnamese/English pick syntax (e.g. 'MC 3 điểm'), add an exact `{ file, target, replacement }` edit in `fileEdits` for `src/picks/parser.js` (make `target` verbatim from the file above, unique, and preserve all existing patterns).",
    "3. Only edit files in: `src/picks/parser.js`, `src/picks/livescore.js`, `src/picks/grader.js`. Do NOT put `team-aliases.json` in `fileEdits` (use `aliasesToAdd` instead).",
    "4. If the match was genuinely postponed/cancelled/absent from all APIs (not a code bug), set `fixed: false, unresolvable: true`.",
    "",
    "Return JSON schema:",
    "{",
    '  "fixed": true,',
    '  "unresolvable": false,',
    '  "commitMessage": "fix(picks): short English commit title",',
    '  "summaryVi": "Tóm tắt ngắn gọn 1-2 câu tiếng Việt về nguyên nhân và cách đã sửa",',
    '  "aliasesToAdd": { "lowercase_alias": "Canonical Team Name" },',
    '  "fileEdits": [{ "file": "src/picks/parser.js", "target": "exact snippet", "replacement": "new snippet" }]',
    "}"
  );

  return parts.join("\n");
}

async function callGeminiJsonApi(promptText) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured");
  }

  const models = [
    process.env.GEMINI_MODEL || "",
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
  ].filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx);

  let lastErr = null;
  for (const model of models) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    console.log(
      `Calling Gemini REST API (${model}, prompt ~${Math.round(
        promptText.length / 4
      )} tokens)...`
    );

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: promptText }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json",
        },
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      console.warn(`Gemini API (${model}) failed: ${msg}`);
      lastErr = new Error(`${model}: ${msg}`);
      continue;
    }

    const rawText =
      data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ||
      "";
    const cleaned = rawText
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");

    try {
      return JSON.parse(cleaned);
    } catch (err) {
      console.warn(`Gemini API (${model}) returned invalid JSON:`, err.message);
      lastErr = err;
    }
  }

  throw lastErr || new Error("All Gemini models failed");
}

function replaceSnippetFlexible(content, target, replacement) {
  if (content.includes(target)) {
    return content.replace(target, replacement);
  }
  const contentLines = content.split(/\r?\n/);
  const targetLines = target.split(/\r?\n/).map((l) => l.trim());
  while (targetLines.length && !targetLines[0]) targetLines.shift();
  while (targetLines.length && !targetLines[targetLines.length - 1]) targetLines.pop();
  if (!targetLines.length) return null;

  for (let i = 0; i <= contentLines.length - targetLines.length; i += 1) {
    let ok = true;
    for (let j = 0; j < targetLines.length; j += 1) {
      if (contentLines[i + j].trim() !== targetLines[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const before = contentLines.slice(0, i);
      const after = contentLines.slice(i + targetLines.length);
      return [...before, replacement, ...after].join("\n");
    }
  }
  return null;
}

function applyGeminiPlan(plan) {
  let appliedAny = false;
  const failedEdits = [];

  if (plan.aliasesToAdd && typeof plan.aliasesToAdd === "object") {
    const entries = Object.entries(plan.aliasesToAdd).filter(
      ([k, v]) => typeof k === "string" && typeof v === "string" && k.trim() && v.trim()
    );
    if (entries.length) {
      const aliasesPath = path.join(ROOT_DIR, "src/picks/team-aliases.json");
      const aliases = JSON.parse(fs.readFileSync(aliasesPath, "utf8"));
      let addedCount = 0;
      for (const [k, v] of entries) {
        const key = k.trim().toLowerCase();
        if (!aliases[key]) {
          aliases[key] = v.trim();
          addedCount += 1;
        }
      }
      if (addedCount > 0) {
        fs.writeFileSync(
          aliasesPath,
          JSON.stringify(aliases, null, 2) + "\n",
          "utf8"
        );
        console.log(`Added ${addedCount} team alias(es) to src/picks/team-aliases.json`);
        appliedAny = true;
      }
    }
  }

  if (Array.isArray(plan.fileEdits)) {
    for (const edit of plan.fileEdits) {
      if (!edit || !ALLOWED_FILES.has(edit.file) || edit.file === "src/picks/team-aliases.json") {
        continue;
      }
      if (typeof edit.target !== "string" || typeof edit.replacement !== "string" || !edit.target) {
        continue;
      }
      const absPath = path.join(ROOT_DIR, edit.file);
      const current = fs.readFileSync(absPath, "utf8");
      const updated = replaceSnippetFlexible(current, edit.target, edit.replacement);
      if (updated == null) {
        console.warn(`Target snippet not found in ${edit.file}; skipping edit.`);
        failedEdits.push(edit.file);
        continue;
      }
      if (updated !== current) {
        fs.writeFileSync(absPath, updated, "utf8");
        console.log(`Applied edit to ${edit.file}`);
        appliedAny = true;
      }
    }
  }

  return { appliedAny, failedEdits };
}

async function runApplyGemini() {
  if (!fs.existsSync(CONTEXT_PATH)) {
    console.log("No tmp/autofix-context.json found; skipping Gemini step.");
    return;
  }
  const contextPayload = JSON.parse(fs.readFileSync(CONTEXT_PATH, "utf8"));

  let retryError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const prompt = buildCompactApiPrompt(contextPayload, retryError);
    const plan = await callGeminiJsonApi(prompt);

    fs.writeFileSync(
      ROOT_SUMMARY_PATH,
      JSON.stringify(
        {
          fixed: Boolean(plan.fixed),
          unresolvable: Boolean(plan.unresolvable),
          commitMessage: plan.commitMessage || "fix(picks): auto-fix overdue pick",
          summaryVi: plan.summaryVi || "",
        },
        null,
        2
      ),
      "utf8"
    );

    if (!plan.fixed || plan.unresolvable) {
      console.log("Gemini marked issues as unresolvable or no code fix needed.");
      return;
    }

    const { appliedAny, failedEdits } = applyGeminiPlan(plan);
    if (!appliedAny) {
      retryError = `Previous fileEdits target snippets did not match ${failedEdits.join(", ") || "file"}; copy target lines verbatim from the provided file.`;
      console.warn("Gemini plan produced no applicable edits; retrying.");
      continue;
    }

    try {
      execFileSync("npm", ["run", "test:parser"], {
        cwd: ROOT_DIR,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      console.log(`Gemini fix passed npm run test:parser on attempt ${attempt}!`);
      return;
    } catch (err) {
      retryError = String(err.stderr || err.stdout || err.message || "");
      console.warn(`Attempt ${attempt} failed tests; reverting before retry.`);
      runGit(["checkout", "HEAD", "--", ...[...ALLOWED_FILES]]);
    }
  }

  throw new Error("Gemini fix failed test suite after 2 attempts");
}

async function main() {
  const mode = process.argv[2] || "prepare";
  const dryRun = process.argv.includes("--dry-run");

  if (mode === "prepare") {
    const res = await runPrepare({ dryRun });
    console.log("Autofix prepare done:", JSON.stringify({ needsFix: res.needsFix, count: res.issues.length }));
    return;
  }

  if (mode === "apply-gemini") {
    await runApplyGemini();
    return;
  }

  if (mode === "finalize") {
    const res = await runFinalize({ dryRun });
    console.log("Autofix finalize done:", JSON.stringify(res));
    return;
  }

  if (mode === "merge-store") {
    mergeStoreFiles(process.argv[3]);
    return;
  }

  throw new Error(`Unknown autofix subcommand "${mode}" (expected "prepare", "apply-gemini", "finalize", or "merge-store")`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Autofix error:", err?.stack || err?.message || err);
    process.exit(1);
  });
