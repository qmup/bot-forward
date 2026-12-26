const config = require("../config");
const { createClient } = require("../telegram");
const { gradePick } = require("./grader");
const {
  fetchRecentMatches,
  fetchFallbackMatchesForPicks,
  findMatchForPick,
} = require("./livescore");
const { getPendingPicks, markPicksGraded } = require("./store");

const OUTCOME_BADGE = {
  WIN: "✅",
  HALF_WIN: "✅50%",
  DRAW: "Hoà",
  HALF_LOSS: "❌50%",
  LOSS: "❌",
  NEEDS_LINE: "⚠️",
};

function formatStars(stars) {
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

async function runGradeJob({ now = new Date(), dryRun = false, picksOverride = null } = {}) {
  const pending = picksOverride ?? (await getPendingPicks(now));

  if (!pending.length) {
    console.log("No pending starred picks to grade.");
    return { pending: 0, graded: 0, sent: false };
  }

  console.log(`Checking ${pending.length} pending pick(s)...`);
  const matches = await fetchRecentMatches(now);
  console.log(`Fetched ${matches.length} recent match(es) from ESPN + football-data.`);

  const gradedItems = [];
  const unmatchedPicks = [];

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
    const fallbackMatches = await fetchFallbackMatchesForPicks(unmatchedPicks, now);
    if (fallbackMatches.length) {
      console.log(
        `Fetched ${fallbackMatches.length} fallback match(es) from API-Football.`
      );
      for (const pick of unmatchedPicks) {
        const match = findMatchForPick(pick, fallbackMatches);
        if (!match || !match.completed) continue;
        if (match.homeGoals == null || match.awayGoals == null) continue;

        const grade = gradePick(pick, match);
        gradedItems.push({ pick, match, grade });
      }
    }
  }

  if (!gradedItems.length) {
    console.log("No pending picks have finished yet.");
    return { pending: pending.length, graded: 0, sent: false };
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

  return {
    pending: pending.length,
    graded: gradedItems.length,
    sent: !dryRun,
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
