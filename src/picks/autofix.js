const config = require("../config");
const state = require("../state");
const { findMatchForPick } = require("./livescore");
const {
  getUnparsedMessages,
  loadAutofixLedger,
  canAttemptAutofix,
} = require("./store");

const DISPATCH_LOCK_KEY = "picks:autofix:dispatch-lock";
const DISPATCH_COOLDOWN_SEC = 25 * 60;
const STUCK_MATCH_DURATION_MS = 3.5 * 60 * 60 * 1000;
const DISPATCH_TIMEOUT_MS = 15 * 1000;

function findOverdueIssues({
  pending = [],
  unparsed = [],
  matches = [],
  ledger = {},
  now = new Date(),
  overdueMs = config.OVERDUE_PICK_MS,
} = {}) {
  const nowMs = now.getTime();
  const issues = [];

  for (const msg of unparsed) {
    if (!msg || !msg.date) continue;
    const ageMs = nowMs - Date.parse(msg.date);
    if (!Number.isFinite(ageMs) || ageMs < overdueMs) continue;

    const key = `unparsed:${msg.id}`;
    if (!canAttemptAutofix(key, ledger, now)) continue;

    issues.push({
      key,
      kind: "UNPARSED_STARRED_MESSAGE",
      ageHours: Number((ageMs / 3600000).toFixed(2)),
      message: msg,
    });
  }

  for (const pick of pending) {
    if (!pick || !pick.date) continue;
    const ageMs = nowMs - Date.parse(pick.date);
    if (!Number.isFinite(ageMs) || ageMs < overdueMs) continue;

    const key = `pick:${pick.dedupeKey}`;
    if (!canAttemptAutofix(key, ledger, now)) continue;

    const match = findMatchForPick(pick, matches);
    if (!match) {
      issues.push({
        key,
        kind: "UNMATCHED_PICK",
        ageHours: Number((ageMs / 3600000).toFixed(2)),
        pick,
      });
      continue;
    }

    if (!match.completed || match.homeGoals == null || match.awayGoals == null) {
      const matchStartMs = match.date ? Date.parse(match.date) : NaN;
      const sinceKickoffMs = Number.isFinite(matchStartMs)
        ? nowMs - matchStartMs
        : ageMs;

      // If fixture hasn't started yet or started < 3.5h ago, wait normally.
      if (sinceKickoffMs < STUCK_MATCH_DURATION_MS) {
        continue;
      }

      issues.push({
        key,
        kind: "STUCK_MATCH_STATUS",
        ageHours: Number((ageMs / 3600000).toFixed(2)),
        pick,
        matchedFixture: match,
      });
    }
  }

  return issues;
}

async function triggerGithubAutofixDispatch(issues) {
  if (!issues.length || !config.githubPat || !config.githubRepo) {
    return { dispatched: false, reason: !issues.length ? "no_issues" : "no_pat" };
  }

  if (state.hasRedis()) {
    const lock = await state.acquireLock(DISPATCH_LOCK_KEY, DISPATCH_COOLDOWN_SEC);
    if (!lock) {
      console.log("Autofix dispatch throttled (recent workflow already triggered).");
      return { dispatched: false, reason: "throttled" };
    }
  }

  const url = `https://api.github.com/repos/${config.githubRepo}/dispatches`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.githubPat}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "bot-forward-autofix",
    },
    body: JSON.stringify({
      event_type: "autofix-overdue-picks",
      client_payload: {
        issueCount: issues.length,
        keys: issues.map((i) => i.key).slice(0, 10),
        triggeredAt: new Date().toISOString(),
      },
    }),
    signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.warn(`GitHub repository_dispatch failed (${res.status}): ${body}`);
    return { dispatched: false, reason: `http_${res.status}` };
  }

  console.log(
    `Triggered GitHub Actions autofix for ${issues.length} overdue item(s): ${issues
      .map((i) => i.key)
      .join(", ")}`
  );
  return { dispatched: true, count: issues.length };
}

async function checkAndDispatchOverdueAutofix({
  remainingPending = [],
  allMatches = [],
  unparsed = null,
  ledger = null,
  now = new Date(),
} = {}) {
  const [resolvedUnparsed, resolvedLedger] = await Promise.all([
    unparsed != null ? unparsed : getUnparsedMessages(now),
    ledger != null ? ledger : loadAutofixLedger(now),
  ]);

  const issues = findOverdueIssues({
    pending: remainingPending,
    unparsed: resolvedUnparsed,
    matches: allMatches,
    ledger: resolvedLedger,
    now,
  });

  if (!issues.length) {
    return { overdueCount: 0, dispatched: false };
  }

  console.log(
    `Detected ${issues.length} overdue starred item(s) (>= ${(
      config.OVERDUE_PICK_MS / 3600000
    ).toFixed(1)}h): ${issues.map((i) => `${i.kind}[${i.key}]`).join(", ")}`
  );

  const dispatchRes = await triggerGithubAutofixDispatch(issues);
  return {
    overdueCount: issues.length,
    dispatched: dispatchRes.dispatched,
    dispatchReason: dispatchRes.reason,
  };
}

module.exports = {
  findOverdueIssues,
  checkAndDispatchOverdueAutofix,
};
