const fs = require("fs");
const path = require("path");
const { parseMessages, normalizeTeam } = require("../src/picks/parser");

const STARRED_PATH = path.join(__dirname, "..", "tmp", "starred.json");
const OUT_PATH = path.join(__dirname, "..", "tmp", "crosscheck.json");

const STAR_CHAR = "[⭐🌟★☆✦✧✨✴✳✪✫✬✭✮✯✰]";
const RECAP_LINE_RE = new RegExp(
  `^[+\\-•👉]\\s*(?:(\\d{1,2}\\/\\d{1,2})\\s*:\\s*)?(.+?)\\s*\\(\\s*([0-9]+(?:[.,][0-9]+)?)\\s*${STAR_CHAR}\\uFE0F?\\s*\\)\\s*[:：]\\s*(.+)$`,
  "u"
);
const DATE_HDR_RE = /^👉\s*(\d{1,2})\/(\d{1,2})\s*:/u;

function normalizeOutcome(raw) {
  const s = String(raw || "").trim();
  if (/hoà/i.test(s)) return "DRAW";
  if (/✅.*50%|đúng\s*50%/i.test(s)) return "HALF_WIN";
  if (/❌.*50%|sai\s*50%/i.test(s)) return "HALF_LOSS";
  if (/✅/.test(s)) return "WIN";
  if (/❌/.test(s)) return "LOSS";
  return "OTHER:" + s;
}

function parseRecaps(messages) {
  const recaps = [];

  for (const msg of messages) {
    const lines = msg.text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const msgYear = msg.date ? Number(msg.date.slice(0, 4)) : 2026;
    const msgMonth = msg.date ? Number(msg.date.slice(5, 7)) : 1;
    let currentDayMonth = null;

    for (const line of lines) {
      const hdr = line.match(DATE_HDR_RE);
      if (hdr && !RECAP_LINE_RE.test(line)) {
        currentDayMonth = `${hdr[1].padStart(2, "0")}/${hdr[2].padStart(2, "0")}`;
        continue;
      }

      const m = line.match(RECAP_LINE_RE);
      if (!m) continue;

      const inlineDm = m[1]
        ? m[1]
            .split("/")
            .map((x) => x.padStart(2, "0"))
            .join("/")
        : currentDayMonth;

      const labelRaw = m[2].trim();
      const stars = Number(m[3].replace(",", "."));
      const outcomeRaw = m[4].trim();
      const outcome = normalizeOutcome(outcomeRaw);

      // Compute approximate UTC date for matching
      let recapDateIso = msg.date ? msg.date.slice(0, 10) : null;
      if (inlineDm) {
        const [dd, mm] = inlineDm.split("/").map(Number);
        let yr = msgYear;
        if (mm > msgMonth + 1) yr -= 1; // Dec recap in Jan
        recapDateIso = `${yr}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
      }

      // Extract team or match label
      const isGoalsOrDraw =
        /ít bàn|tối đa|nhiều nhất|over|under|hoà châu âu/i.test(labelRaw);
      const team = isGoalsOrDraw ? null : normalizeTeam(labelRaw);

      recaps.push({
        recapMsgId: msg.id,
        recapMsgDate: msg.date,
        recapDateIso,
        labelRaw,
        team,
        stars,
        outcomeRaw,
        outcome,
        rawLine: line,
      });
    }
  }

  return recaps;
}

function dayDiff(isoA, isoB) {
  if (!isoA || !isoB) return 999;
  const a = new Date(isoA.slice(0, 10) + "T00:00:00Z").getTime();
  const b = new Date(isoB.slice(0, 10) + "T00:00:00Z").getTime();
  return Math.abs(a - b) / (24 * 60 * 60 * 1000);
}

function run() {
  const data = JSON.parse(fs.readFileSync(STARRED_PATH, "utf8"));
  const { picks } = parseMessages(data.messages);
  const recaps = parseRecaps(data.messages);

  const usedPickIdx = new Set();
  const matched = [];
  const unmatchedRecaps = [];

  for (const r of recaps) {
    let bestIdx = -1;
    let bestScore = -1;

    for (let i = 0; i < picks.length; i += 1) {
      if (usedPickIdx.has(i)) continue;
      const p = picks[i];

      const diff = dayDiff(r.recapDateIso, p.date);
      if (diff > 3) continue;

      let nameMatch = false;
      if (r.team && p.team) {
        nameMatch = r.team.toLowerCase() === p.team.toLowerCase();
      } else if (!r.team && !p.team) {
        // Both are goals/draw picks on same day
        nameMatch = true;
      }

      if (!nameMatch) continue;

      const starMatch =
        p.stars === r.stars ||
        (p.initialStars != null && p.initialStars === r.stars);

      const score = (starMatch ? 10 : 0) + (3 - diff);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0) {
      usedPickIdx.add(bestIdx);
      matched.push({ pick: picks[bestIdx], recap: r });
    } else {
      unmatchedRecaps.push(r);
    }
  }

  // Build matrix: pickType x outcome
  const matrix = {};
  const nonBinaryCases = [];
  const subPickCases = [];

  for (const { pick, recap } of matched) {
    const t = pick.pickType;
    if (!matrix[t]) {
      matrix[t] = {
        total: 0,
        WIN: 0,
        HALF_WIN: 0,
        DRAW: 0,
        HALF_LOSS: 0,
        LOSS: 0,
      };
    }
    matrix[t].total += 1;
    matrix[t][recap.outcome] = (matrix[t][recap.outcome] || 0) + 1;

    if (
      pick.pickType !== "HANDICAP" &&
      ["DRAW", "HALF_WIN", "HALF_LOSS"].includes(recap.outcome)
    ) {
      nonBinaryCases.push({
        date: pick.dateVn?.slice(0, 10),
        pickType: pick.pickType,
        pickLine: pick.rawLine,
        recapLine: recap.rawLine,
        outcome: recap.outcome,
        isSubPick: pick.isSubPick,
      });
    }

    if (pick.isSubPick) {
      subPickCases.push({
        date: pick.dateVn?.slice(0, 10),
        pickType: pick.pickType,
        pickLine: pick.rawLine,
        recapLine: recap.rawLine,
        outcome: recap.outcome,
      });
    }
  }

  // Star-weighted win rate summary
  let totalStars = 0;
  let netStars = 0;
  for (const { pick, recap } of matched) {
    const s = pick.stars;
    totalStars += s;
    if (recap.outcome === "WIN") netStars += s;
    else if (recap.outcome === "HALF_WIN") netStars += s * 0.5;
    else if (recap.outcome === "HALF_LOSS") netStars -= s * 0.5;
    else if (recap.outcome === "LOSS") netStars -= s;
  }

  fs.writeFileSync(
    OUT_PATH,
    JSON.stringify(
      {
        totalPicks: picks.length,
        totalRecaps: recaps.length,
        matchedCount: matched.length,
        unmatchedRecapsCount: unmatchedRecaps.length,
        matrix,
        nonBinaryCases,
        subPickCases,
        matched,
      },
      null,
      2
    ),
    "utf8"
  );

  console.log("=== CROSS-CHECK SUMMARY ===");
  console.log(`Total picks   : ${picks.length}`);
  console.log(`Total recaps  : ${recaps.length}`);
  console.log(`Matched pairs : ${matched.length} (${((matched.length / recaps.length) * 100).toFixed(1)}% of recaps)`);
  console.log(`Unmatched     : ${unmatchedRecaps.length}`);
  console.log(`Net stars     : ${netStars >= 0 ? "+" : ""}${netStars.toFixed(2)}⭐️ / ${totalStars.toFixed(1)}⭐️ tổng đặt`);

  console.log("\n=== MATRIX: pickType x recap outcome ===");
  console.table(matrix);

  console.log(`\n=== NATURAL-LANGUAGE PICKS WITH DRAW / HALF_WIN / HALF_LOSS (${nonBinaryCases.length}) ===`);
  nonBinaryCases.forEach((c) => {
    console.log(
      `  [${c.date}] [${c.pickType}] ${c.outcome}${c.isSubPick ? " (PHỤ)" : ""} | ${c.pickLine}  ==>  ${c.recapLine}`
    );
  });

  console.log(`\n=== SUB-PICKS (. Phụ) (${subPickCases.length}) ===`);
  subPickCases.forEach((c) => {
    console.log(`  [${c.date}] [${c.pickType}] ${c.outcome} | ${c.pickLine}  ==>  ${c.recapLine}`);
  });
}

run();
