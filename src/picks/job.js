const config = require("../config");
const { createClient } = require("../telegram");
const { gradePick } = require("./grader");
const {
  fetchRecentMatches,
  fetchFallbackMatchesForPicks,
  findMatchForPick,
} = require("./livescore");
const {
  getPendingPicks,
  markPicksGraded,
  promoteNewlyParsedMessages,
} = require("./store");
const { checkAndDispatchOverdueAutofix } = require("./autofix");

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
  return String(name || "").replace(/\s+FC$/i, "").trim();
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

async function runGradeJob({
  now = new Date(),
  dryRun = false,
  picksOverride = null,
  skipAutofixTrigger = false,
} = {}) {
  if (!picksOverride && !dryRun) {
    await promoteNewlyParsedMessages(now);
  }

  const pending = picksOverride ?? (await getPendingPicks(now));

  if (!pending.length) {
    console.log("No pending starred picks to grade.");
    let autofix = null;
    if (!dryRun && !picksOverride && !skipAutofixTrigger) {
      autofix = await checkAndDispatchOverdueAutofix({
        remainingPending: [],
        allMatches: [],
        now,
      });
    }
    return { pending: 0, graded: 0, sent: false, autofix };
  }

  console.log(`Checking ${pending.length} pending pick(s)...`);
  const extraDates = pending.map((p) => p.date).filter(Boolean);
  const matches = await fetchRecentMatches(now, extraDates);
  console.log(`Fetched ${matches.length} recent match(es) from ESPN + football-data.`);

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

  const allMatches = [...matches, ...fallbackMatches];

  if (!gradedItems.length) {
    console.log("No pending picks have finished yet.");
    let autofix = null;
    if (!dryRun && !picksOverride && !skipAutofixTrigger) {
      autofix = await checkAndDispatchOverdueAutofix({
        remainingPending: pending,
        allMatches,
        now,
      });
    }
    return { pending: pending.length, graded: 0, sent: false, autofix };
  }

  const text = formatGradedMessage(gradedItems);
  console.log("\n" + text + "\n");

  if (!dryRun) {
    const client = createClient({
      connectionRetries: 5,
      autoReconnect: false,
    });

    await client.connect();

    try {
      for (const target of config.TARGETS) {
        const targetKey = String(target);
        const byReply = new Map();

        for (const item of gradedItems) {
          const replyTo = item.pick.forwardedMessageIds?.[targetKey] || null;
          const bucketKey = replyTo ?? "none";
          if (!byReply.has(bucketKey)) {
            byReply.set(bucketKey, { replyTo, items: [] });
          }
          byReply.get(bucketKey).items.push(item);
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
    } finally {
      await client.destroy();
    }

    if (!picksOverride) {
      await markPicksGraded(
        gradedItems.map((item) => item.pick.dedupeKey),
        now
      );
    }
  }

  let autofix = null;
  if (!dryRun && !picksOverride && !skipAutofixTrigger) {
    const gradedKeySet = new Set(gradedItems.map((i) => i.pick.dedupeKey));
    const remainingPending = pending.filter((p) => !gradedKeySet.has(p.dedupeKey));
    autofix = await checkAndDispatchOverdueAutofix({
      remainingPending,
      allMatches,
      now,
    });
  }

  return {
    pending: pending.length,
    graded: gradedItems.length,
    sent: !dryRun,
    formattedText: text,
    autofix,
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
