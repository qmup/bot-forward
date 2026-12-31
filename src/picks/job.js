const config = require("../config");
const { createClient } = require("../telegram");
const { gradePick } = require("./grader");
const {
  fetchRecentMatches,
  fetchFallbackMatchesForPicks,
  findMatchForPick,
} = require("./livescore");
const {
  loadGradingSnapshot,
  getPendingPicks,
  markPicksGraded,
  promoteNewlyParsedMessages,
} = require("./store");
const { checkAndDispatchOverdueAutofix } = require("./autofix");

const FC_SUFFIX_RE = /\s+FC$/i;

const OUTCOME_BADGE = {
  WIN: "✅",
  HALF_WIN: "✅50%",
  DRAW: "Hoà",
  HALF_LOSS: "❌50%",
  LOSS: "❌",
  NEEDS_LINE: "⚠️",
};

function formatStars(stars) {
  if (typeof stars === "string") return stars;
  return `${String(stars).replace(".", ",")}⭐️`;
}

function shortDisplayTeam(name) {
  return String(name || "").replace(FC_SUFFIX_RE, "").trim();
}

function formatGradedMessage(gradedItems) {
  return gradedItems
    .map(({ pick, match, grade }) => {
      const stars = formatStars(pick.stars);
      const badge = OUTCOME_BADGE[grade.outcome] || grade.outcome;
      const home = shortDisplayTeam(match.homeTeam);
      const away = shortDisplayTeam(match.awayTeam);
      return `+ ${home} ${match.homeGoals}-${match.awayGoals} ${away} (${stars}): ${badge}`;
    })
    .join("\n");
}

async function sendGradedToTarget(client, target, gradedItems) {
  const targetKey = String(target);
  const byReply = new Map();

  for (const item of gradedItems) {
    const replyTo = item.pick.forwardedMessageIds?.[targetKey] || null;
    const bucketKey = replyTo ?? "none";
    let bucket = byReply.get(bucketKey);
    if (!bucket) {
      bucket = { replyTo, items: [] };
      byReply.set(bucketKey, bucket);
    }
    bucket.items.push(item);
  }

  for (const { replyTo, items } of byReply.values()) {
    const msgText = formatGradedMessage(items);
    try {
      await client.sendMessage(target, {
        message: msgText,
        replyTo: replyTo || undefined,
      });
    } catch (err) {
      if (replyTo) {
        console.warn(
          `Reply to ${replyTo} in ${target} failed (${err?.message || err}), sending without replyTo`
        );
        await client.sendMessage(target, { message: msgText });
      } else {
        throw err;
      }
    }
  }

  console.log(`Sent graded picks to ${target}`);
}

async function runGradeJob({
  now = new Date(),
  dryRun = false,
  picksOverride = null,
  skipAutofixTrigger = false,
  prefetchedMatches = null,
  prefetchedDates = null,
} = {}) {
  let pending;
  let unparsed = null;
  let autofixLedger = null;

  if (picksOverride) {
    pending = picksOverride;
  } else {
    const snapshot = await loadGradingSnapshot(now);
    pending = snapshot.pending;
    unparsed = snapshot.unparsed;
    autofixLedger = snapshot.autofix;

    if (!dryRun && unparsed.length > 0) {
      const promoted = await promoteNewlyParsedMessages(now, null, unparsed);
      unparsed = promoted.unparsed;
      if (promoted.promotedPicks > 0 || promoted.promotedUpgrades > 0) {
        pending = await getPendingPicks(now);
      }
    }
  }

  if (!pending.length) {
    console.log("No pending starred picks to grade.");
    let autofix = null;
    if (!dryRun && !picksOverride && !skipAutofixTrigger) {
      autofix = await checkAndDispatchOverdueAutofix({
        remainingPending: [],
        allMatches: [],
        unparsed,
        ledger: autofixLedger,
        now,
      });
    }
    return {
      pending: 0,
      graded: 0,
      sent: false,
      autofix,
      remainingPending: [],
      unparsed: unparsed || [],
      autofixLedger: autofixLedger || {},
      allMatches: [],
    };
  }

  console.log(`Checking ${pending.length} pending pick(s)...`);

  let matches;
  const extraDates = pending.map((p) => p.date).filter(Boolean);
  const canReusePrefetched =
    Array.isArray(prefetchedMatches) &&
    prefetchedMatches.length > 0 &&
    (!prefetchedDates ||
      extraDates.every((d) => prefetchedDates.has(String(d).slice(0, 10))));

  if (canReusePrefetched) {
    matches = prefetchedMatches;
  } else {
    matches = await fetchRecentMatches(now, extraDates);
    console.log(`Fetched ${matches.length} recent match(es) from ESPN + football-data.`);
  }

  const gradedItems = [];
  const unmatchedPicks = [];
  let fallbackMatches = [];

  for (const pick of pending) {
    const match = findMatchForPick(pick, matches);
    if (!match) {
      unmatchedPicks.push(pick);
      continue;
    }
    if (!match.completed || match.homeGoals == null || match.awayGoals == null) {
      continue;
    }

    const grade = gradePick(pick, match);
    gradedItems.push({ pick, match, grade });
  }

  if (unmatchedPicks.length) {
    fallbackMatches = await fetchFallbackMatchesForPicks(unmatchedPicks, now);
    if (fallbackMatches.length) {
      for (const pick of unmatchedPicks) {
        const match = findMatchForPick(pick, fallbackMatches);
        if (!match || !match.completed) continue;
        if (match.homeGoals == null || match.awayGoals == null) continue;

        const grade = gradePick(pick, match);
        gradedItems.push({ pick, match, grade });
      }
    }
  }

  const allMatches = fallbackMatches.length
    ? [...matches, ...fallbackMatches]
    : matches;

  if (!gradedItems.length) {
    console.log("No pending picks have finished yet.");
    let autofix = null;
    if (!dryRun && !picksOverride && !skipAutofixTrigger) {
      autofix = await checkAndDispatchOverdueAutofix({
        remainingPending: pending,
        allMatches,
        unparsed,
        ledger: autofixLedger,
        now,
      });
    }
    return {
      pending: pending.length,
      graded: 0,
      sent: false,
      autofix,
      remainingPending: pending,
      unparsed: unparsed || [],
      autofixLedger: autofixLedger || {},
      allMatches,
    };
  }

  const text = formatGradedMessage(gradedItems);
  console.log("\n" + text + "\n");

  const gradedKeySet = new Set(gradedItems.map((i) => i.pick.dedupeKey));
  const remainingPending = pending.filter((p) => !gradedKeySet.has(p.dedupeKey));
  let autofix = null;

  if (!dryRun) {
    const client = createClient({
      connectionRetries: 5,
      autoReconnect: false,
    });

    await client.connect();

    try {
      await Promise.all(
        config.TARGETS.map((target) =>
          sendGradedToTarget(client, target, gradedItems)
        )
      );
    } finally {
      await client.destroy();
    }

    const postTasks = [];
    if (!picksOverride) {
      postTasks.push(markPicksGraded([...gradedKeySet], now));
    }
    if (!picksOverride && !skipAutofixTrigger) {
      postTasks.push(
        checkAndDispatchOverdueAutofix({
          remainingPending,
          allMatches,
          unparsed,
          ledger: autofixLedger,
          now,
        }).then((res) => {
          autofix = res;
        })
      );
    }
    if (postTasks.length) {
      await Promise.all(postTasks);
    }
  }

  return {
    pending: pending.length,
    graded: gradedItems.length,
    sent: !dryRun,
    formattedText: text,
    autofix,
    remainingPending: dryRun ? pending : remainingPending,
    unparsed: unparsed || [],
    autofixLedger: autofixLedger || {},
    allMatches,
    items: gradedItems.map((i) => ({
      pick: i.pick.rawLine,
      match: `${i.match.homeTeam} ${i.match.homeGoals}-${i.match.awayGoals} ${i.match.awayTeam}`,
      outcome: i.grade.outcome,
      confidence: i.grade.confidence,
    })),
  };
}

module.exports = {
  formatGradedMessage,
  runGradeJob,
};
