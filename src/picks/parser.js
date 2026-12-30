const aliases = require("./team-aliases.json");

const STAR_CHAR = "[⭐🌟★☆✦✧✨✴✳✪✫✬✭✮✯✰]";
const SHIP_CHAR = "[🛳🚢⛵🛥]";
const RATING_RE = new RegExp(
  `\\(\\s*(?:([0-9]+(?:[.,][0-9]+)?)\\s*${STAR_CHAR}\\uFE0F?|([0-9]+(?:[.,][0-9]+)?)?\\s*(${SHIP_CHAR}\\uFE0F?))\\s*\\)`,
  "u"
);
const UPGRADE_RE = new RegExp(
  `(?:nâng\\s+cấp\\s+lên(?:\\s+thành)?|trận\\s+này\\s*=)\\s*(?:([0-9]+(?:[.,][0-9]+)?)\\s*${STAR_CHAR}\\uFE0F?|([0-9]+(?:[.,][0-9]+)?)?\\s*(${SHIP_CHAR}\\uFE0F?))`,
  "iu"
);
const RECAP_RE = new RegExp(
  `^[+\\-•👉]\\s*(?:\\d+\\/\\d+\\s*:\\s*)?.*\\(\\s*(?:[0-9.,]+\\s*${STAR_CHAR}\\uFE0F?|[0-9.,]*\\s*${SHIP_CHAR}\\uFE0F?)\\s*\\)\\s*[:：]`,
  "u"
);

function extractRatingFromMatch(m) {
  if (!m) return null;
  if (m[1] != null) return parseNumber(m[1]);
  if (m[3] != null) {
    const prefix = m[2] ? String(m[2]).replace(".", ",") : "";
    return `${prefix}🛳️`;
  }
  return null;
}
const MATCH_HEADER_RE =
  /^(?:[✅👉🔥⚽📌⚡]\s*)?(\d{1,2})[hg](\d{0,2})\s*:\s*(.+?)\s*[-–—]\s*(.+)$/iu;

function normalizeWhitespace(str) {
  return String(str || "")
    .replace(/\s+/g, " ")
    .trim();
}

function stripDiacritics(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, (c) => (c === "đ" ? "d" : "D"))
    .replace(/[øØ]/g, (c) => (c === "ø" ? "o" : "O"))
    .replace(/[łŁ]/g, (c) => (c === "ł" ? "l" : "L"))
    .replace(/æ/gi, "ae")
    .replace(/œ/gi, "oe")
    .replace(/ß/g, "ss");
}

const RESERVE_TEAM_RE =
  /(?:^|\s)(?:ii|iii|u17|u18|u19|u20|u21|u23|jong|reserves|castilla)(?:\s|$)|\s+b$/i;

function hasReserveMarker(raw) {
  const s = stripDiacritics(String(raw || "")).trim();
  if (/^willem\s+ii\b/i.test(s)) return false;
  return RESERVE_TEAM_RE.test(s);
}

function resolveCanonicalTeam(raw) {
  if (!raw) return null;
  const cleaned = normalizeWhitespace(raw)
    .replace(/^[.,:;\-–—\s]+|[.,:;\-–—\s]+$/g, "")
    .replace(/^trận\s+/i, "");
  if (!cleaned) return null;

  const key = cleaned.toLowerCase();
  if (aliases[key]) return aliases[key];

  const asciiKey = stripDiacritics(key);
  if (asciiKey.length >= 3 && aliases[asciiKey] && key === asciiKey) {
    return aliases[asciiKey];
  }
  if (asciiKey.length >= 4 && aliases[asciiKey]) {
    return aliases[asciiKey];
  }

  if (hasReserveMarker(cleaned)) {
    return null;
  }

  const stripped = asciiKey
    .replace(/^\d+\.\s*/, "")
    .replace(
      /\b(fc|cf|sc|ac|as|afc|bk|fk|if|sk|ud|cd|rc|rcd|ca|sv|fsv|vfb|vfl|rb|tsg|ss|ssc|us|sd|kv|krc|kaa|kvc|osc|bsc|ogc|aj|es|gd|cs|sl|cp|bc|cfc|jk)\b/g,
      " "
    )
    .replace(/\b(1846|1899|1901|1907|1909|1913|1963|04|05|07|29|96|98)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

  if (stripped.length >= 3 && aliases[stripped]) {
    return aliases[stripped];
  }

  return null;
}

function normalizeTeam(raw) {
  if (!raw) return null;
  const cleaned = normalizeWhitespace(raw)
    .replace(/^[.,:;\-–—\s]+|[.,:;\-–—\s]+$/g, "")
    .replace(/^trận\s+/i, "");
  if (!cleaned) return null;
  return resolveCanonicalTeam(cleaned) || cleaned;
}

function isKnownTeam(raw) {
  return resolveCanonicalTeam(raw) != null;
}

function parseNumber(str) {
  if (str == null) return null;
  const val = Number(String(str).replace(",", "."));
  return Number.isFinite(val) ? val : null;
}

function parseFractionNumber(str) {
  const s = normalizeWhitespace(str).replace(",", ".");
  // Matches: "+1 1/2", "-3/4", "+0", "2 1/2", "0.5", "2"
  const m = s.match(/^([+-]?)\s*(?:(\d+)\s+(\d+)\/(\d+)|(\d+)\/(\d+)|(\d+(?:\.\d+)?))$/);
  if (!m) return null;

  const sign = m[1] === "-" ? -1 : 1;
  let mag = 0;

  if (m[2] != null) {
    mag = Number(m[2]) + Number(m[3]) / Number(m[4]);
  } else if (m[5] != null) {
    mag = Number(m[5]) / Number(m[6]);
  } else if (m[7] != null) {
    mag = Number(m[7]);
  }

  return sign * mag;
}

function parseMatchHeader(line) {
  const m = line.match(MATCH_HEADER_RE);
  if (!m) return null;
  const hh = m[1].padStart(2, "0");
  const mm = (m[2] || "00").padStart(2, "0");
  const home = normalizeTeam(m[3]);
  const away = normalizeTeam(m[4]);
  if (!home || !away) return null;
  return {
    header: line,
    kickoffTimeVn: `${hh}:${mm}`,
    matchTeams: [home, away],
  };
}

function extractInlineMatchTeams(text) {
  const cleaned = normalizeWhitespace(text).replace(/^(?:trận|cặp)\s+/i, "");
  const m = cleaned.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (!m) return null;
  const home = normalizeTeam(m[1]);
  const away = normalizeTeam(m[2]);
  if (!home || !away) return null;
  return [home, away];
}

function stripLinePrefix(line) {
  return line
    .replace(/^[✅👉🔥⚽📌⚡+\-•\s]*/u, "")
    .replace(/^Update\s+\d{1,2}[hg]\d{0,2}\s*:\s*/i, "")
    .trim();
}

function buildDedupeKey(dateIso, team, matchTeams, pickType, handicap, goalLine) {
  const day = dateIso ? dateIso.slice(0, 10) : "unknown";
  const subject =
    team ||
    (Array.isArray(matchTeams) ? matchTeams.join(" vs ") : "unknown");
  const lineVal =
    handicap != null ? handicap : goalLine != null ? goalLine : "";
  return `${day}|${subject.toLowerCase()}|${pickType}|${lineVal}`;
}

function parsePickLine(line, msg, headerInfo) {
  if (RECAP_RE.test(line)) return null;

  const ratingMatch = line.match(RATING_RE);
  if (!ratingMatch) return null;

  // Exclude long commentary paragraphs that only mention a past pick in passing
  const beforeRatingRaw = line.slice(0, ratingMatch.index);
  const afterRatingRaw = line.slice(ratingMatch.index + ratingMatch[0].length).trim();
  if (beforeRatingRaw.length > 90) return null;
  if (/^(?:đúng|sai)\s+\d+%/i.test(afterRatingRaw)) return null;

  const stars = extractRatingFromMatch(ratingMatch);
  if (stars == null) return null;

  const bodyBefore = stripLinePrefix(beforeRatingRaw);
  const fullContext = `${bodyBefore} ${afterRatingRaw}`;

  // Detect modifiers
  const isSubPick = /(?:^|[\s.])phụ(?:\s+ấy)?(?:\s|$|[.,!])/i.test(afterRatingRaw);
  const liveScoreMatch =
    bodyBefore.match(/lúc\s+(?:tỷ\s+số\s+)?(\d+\s*[-–]\s*\d+)/i) ||
    afterRatingRaw.match(/lúc\s+(?:tỷ\s+số\s+)?(\d+\s*[-–]\s*\d+)/i);
  const liveScore = liveScoreMatch
    ? liveScoreMatch[1].replace(/\s+/g, "").replace("–", "-")
    : null;

  let period = "FT";
  if (/hiệp\s+phụ/i.test(fullContext)) period = "ET";
  else if (/\bpen\b/i.test(bodyBefore)) period = "PEN";

  const isLive =
    Boolean(liveScore) ||
    /đang\s+đá/i.test(afterRatingRaw) ||
    period === "ET" ||
    period === "PEN";

  // Remove inline live score phrase from bodyBefore for cleaner predicate parsing
  const cleanedBefore = normalizeWhitespace(
    bodyBefore.replace(/lúc\s+(?:tỷ\s+số\s+)?\d+\s*[-–]\s*\d+/i, "")
  ).replace(/[.,;:]+$/, "").trim();

  let pickType = null;
  let teamRaw = null;
  let handicap = null;
  let goalLine = null;
  let maxLossMargin = null;
  let inlineMatchTeams = null;

  // 1. Goals Over/Under: Over/Under/Tài/Xỉu X, Tối đa/Tối thiểu N bàn (thắng), Ít/Nhiều bàn (thắng)
  const ouEnMatch = cleanedBefore.match(
    /^(over|under|tài|xỉu)(?=\s)\s*(\d+(?:[.,]\d+|\s+\d+\/\d+|\/\d+)?)(?:\s+hiệp\s+phụ)?(?:\s+(.+))?$/iu
  );
  const ouViMaxMatch = cleanedBefore.match(
    /^(?:tối\s+đa|nhiều\s+nhất)\s+(\d+(?:[.,]\d+)?)\s+bàn(?:\s+thắng)?(?:\s+(.+))?$/i
  );
  const ouViMinMatch = cleanedBefore.match(
    /^(?:tối\s+thiểu|ít\s+nhất)\s+(\d+(?:[.,]\d+)?)\s+bàn(?:\s+thắng)?(?:\s+(.+))?$/i
  );
  const ouViFewMatch = cleanedBefore.match(/^ít\s+bàn(?:\s+thắng)?(?:\s+(.+))?$/i);
  const ouViManyMatch = cleanedBefore.match(/^nhiều\s+bàn(?:\s+thắng)?(?:\s+(.+))?$/i);
  const draw1x2Match = cleanedBefore.match(/^hoà\s+châu\s+âu(?:\s+(.+))?$/i);

  if (ouEnMatch) {
    const kw = ouEnMatch[1].toLowerCase();
    pickType = kw === "over" || kw === "tài" ? "GOALS_OVER" : "GOALS_UNDER";
    goalLine = parseFractionNumber(ouEnMatch[2]);
    const matchPart = ouEnMatch[3] || afterRatingRaw;
    inlineMatchTeams = extractInlineMatchTeams(matchPart);
  } else if (ouViMaxMatch) {
    pickType = "GOALS_UNDER";
    goalLine = parseNumber(ouViMaxMatch[1]);
    const matchPart = ouViMaxMatch[2] || afterRatingRaw;
    inlineMatchTeams = extractInlineMatchTeams(matchPart);
  } else if (ouViMinMatch) {
    pickType = "GOALS_OVER";
    goalLine = parseNumber(ouViMinMatch[1]);
    const matchPart = ouViMinMatch[2] || afterRatingRaw;
    inlineMatchTeams = extractInlineMatchTeams(matchPart);
  } else if (ouViFewMatch) {
    pickType = "GOALS_UNDER";
    goalLine = null;
    const matchPart = ouViFewMatch[1] || afterRatingRaw;
    inlineMatchTeams = extractInlineMatchTeams(matchPart);
  } else if (ouViManyMatch) {
    pickType = "GOALS_OVER";
    goalLine = null;
    const matchPart = ouViManyMatch[1] || afterRatingRaw;
    inlineMatchTeams = extractInlineMatchTeams(matchPart);
  } else if (draw1x2Match) {
    pickType = "DRAW_1X2";
    const matchPart = draw1x2Match[1] || afterRatingRaw;
    inlineMatchTeams = extractInlineMatchTeams(matchPart);
  } else {
    // 2. Team-based picks
    const handicapMatch = cleanedBefore.match(
      /^(.+?)\s+([+-]\s*(?:\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:[.,]\d+)?))$/
    );

    if (handicapMatch) {
      teamRaw = handicapMatch[1].trim();
      pickType = "HANDICAP";
      handicap = parseFractionNumber(handicapMatch[2]);
    } else if (/^(.+?)\s+ko\s+thua\s+nhiều\s+hơn\s+(\d+)\s+bàn(?:\s+cách\s+biệt)?$/i.test(cleanedBefore)) {
      const m = cleanedBefore.match(
        /^(.+?)\s+ko\s+thua\s+nhiều\s+hơn\s+(\d+)\s+bàn(?:\s+cách\s+biệt)?$/i
      );
      teamRaw = m[1].trim();
      pickType = "NO_HEAVY_LOSS";
      maxLossMargin = Number(m[2]);
    } else if (/^(.+?)\s+ko\s+thua\s+đậm$/i.test(cleanedBefore)) {
      teamRaw = cleanedBefore.match(/^(.+?)\s+ko\s+thua\s+đậm$/i)[1].trim();
      pickType = "NO_HEAVY_LOSS";
    } else if (/^(.+?)\s+(?:có\s+từ\s+1\s+đến\s+3\s+điểm|có\s+đi[ểề]m|không\s+thua|ko\s+thua)$/i.test(cleanedBefore)) {
      teamRaw = cleanedBefore
        .match(/^(.+?)\s+(?:có\s+từ\s+1\s+đến\s+3\s+điểm|có\s+đi[ểề]m|không\s+thua|ko\s+thua)$/i)[1]
        .trim();
      pickType = "GET_POINT";
    } else if (/^(.+?)\s+từ\s+hoà\s+đến\s+thắng$/i.test(cleanedBefore)) {
      teamRaw = cleanedBefore.match(/^(.+?)\s+từ\s+hoà\s+đến\s+thắng$/i)[1].trim();
      pickType = "DRAW_OR_WIN";
    } else if (/^(.+?)\s+có\s+chiến\s+thắng\s+đậm$/i.test(cleanedBefore)) {
      teamRaw = cleanedBefore.match(/^(.+?)\s+có\s+chiến\s+thắng\s+đậm$/i)[1].trim();
      pickType = "BIG_WIN";
    } else if (
      /^(.+?)\s+(?:3\s+điểm|có\s+3\s+điểm|có\s+chiến\s+thắng|thắng\s+trong\s+90\s+phút|bảo\s+vệ\s+được\s+chiến\s+thắng)$/i.test(
        cleanedBefore
      )
    ) {
      teamRaw = cleanedBefore
        .match(
          /^(.+?)\s+(?:3\s+điểm|có\s+3\s+điểm|có\s+chiến\s+thắng|thắng\s+trong\s+90\s+phút|bảo\s+vệ\s+được\s+chiến\s+thắng)$/i
        )[1]
        .trim();
      pickType = "WIN";
    } else if (/^(.+?)\s+pen$/i.test(cleanedBefore)) {
      teamRaw = cleanedBefore.match(/^(.+?)\s+pen$/i)[1].trim();
      pickType = "PENALTY";
      period = "PEN";
    } else if (liveScore && cleanedBefore) {
      // Live pick with team + score only, e.g. "Fulham lúc 0-1 (2⭐️)"
      teamRaw = cleanedBefore;
      pickType = "LIVE_TEAM";
    } else {
      return null;
    }
  }

  const team = teamRaw ? normalizeTeam(teamRaw) : null;
  const matchTeams = inlineMatchTeams || headerInfo?.matchTeams || null;

  return {
    eventType: "PICK",
    messageId: msg.id,
    date: msg.date || null,
    dateVn: msg.dateVn || null,
    rawLine: line,
    matchHeader: headerInfo?.header || null,
    kickoffTimeVn: headerInfo?.kickoffTimeVn || null,
    matchTeams,
    pickType,
    teamRaw,
    team,
    handicap,
    goalLine,
    maxLossMargin,
    stars,
    initialStars: null,
    period,
    isLive,
    liveScore,
    isSubPick,
    dedupeKey: buildDedupeKey(
      msg.date,
      team,
      matchTeams,
      pickType,
      handicap,
      goalLine
    ),
  };
}

function parseUpgradeLine(line, msg) {
  if (RATING_RE.test(line)) return null;
  const m = line.match(UPGRADE_RE);
  if (!m) return null;

  const newStars = extractRatingFromMatch(m);
  if (newStars == null) return null;

  const cleaned = stripLinePrefix(line);
  const teamMatch = cleaned.match(
    /^(.+?)(?:\s+(?:có\s+điểm|có\s+3\s+điểm|nâng\s+cấp|thêm\s+\d))/i
  );
  const teamRaw = teamMatch ? teamMatch[1].trim() : null;
  const team = teamRaw ? normalizeTeam(teamRaw) : null;

  return {
    eventType: "STAR_UPGRADE",
    messageId: msg.id,
    date: msg.date || null,
    dateVn: msg.dateVn || null,
    rawLine: line,
    teamRaw,
    team,
    stars: newStars,
  };
}

function parseMessage(msg) {
  const picks = [];
  const upgrades = [];

  if (!msg || !msg.text) {
    return { picks, upgrades };
  }

  const lines = msg.text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let currentHeader = null;

  for (const line of lines) {
    const header = parseMatchHeader(line);
    if (header) {
      currentHeader = header;
      continue;
    }

    const pick = parsePickLine(line, msg, currentHeader);
    if (pick) {
      picks.push(pick);
      continue;
    }

    const upgrade = parseUpgradeLine(line, msg);
    if (upgrade) {
      upgrades.push(upgrade);
    }
  }

  return { picks, upgrades };
}

function parseMessages(messages) {
  const picks = [];
  const upgrades = [];
  const seenByKey = new Map();
  let duplicatesRemoved = 0;

  for (const msg of messages) {
    const res = parseMessage(msg);

    for (const pick of res.picks) {
      const existing = seenByKey.get(pick.dedupeKey);
      if (existing) {
        duplicatesRemoved += 1;
        if (pick.stars != null && pick.stars !== existing.stars) {
          if (existing.initialStars == null) {
            existing.initialStars = existing.stars;
          }
          existing.stars = pick.stars;
          existing.rawLine = pick.rawLine;
          existing.messageId = pick.messageId;
        }
        continue;
      }
      seenByKey.set(pick.dedupeKey, pick);
      picks.push(pick);
    }

    for (const up of res.upgrades) {
      upgrades.push(up);
      // Apply upgrade to the most recent matching pick within 24 hours
      if (up.team && up.date) {
        const upTime = new Date(up.date).getTime();
        for (let i = picks.length - 1; i >= 0; i -= 1) {
          const p = picks[i];
          if (p.team !== up.team || !p.date) continue;
          const diffMs = upTime - new Date(p.date).getTime();
          if (diffMs >= 0 && diffMs <= 24 * 60 * 60 * 1000) {
            if (p.initialStars == null) p.initialStars = p.stars;
            p.stars = up.stars;
            break;
          }
        }
      }
    }
  }

  return { picks, upgrades, duplicatesRemoved };
}

function cleanTeamKey(name) {
  const stripped = stripDiacritics(normalizeTeam(name || ""))
    .toLowerCase()
    .replace(/\b(fc|cf|sc|ac|as|afc|bk|fk|if|sk|ud|cd|rc|sv|vfb|vfl|rb|tsg|ss|ssc|us|sd)\b/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (stripped.length >= 4 && aliases[stripped]) {
    return stripDiacritics(aliases[stripped])
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }
  return stripped;
}

function teamsMatch(pickTeam, apiTeam) {
  if (!pickTeam || !apiTeam) return false;
  if (hasReserveMarker(pickTeam) !== hasReserveMarker(apiTeam)) {
    return false;
  }

  const canonA = resolveCanonicalTeam(pickTeam);
  const canonB = resolveCanonicalTeam(apiTeam);
  if (canonA && canonB) {
    return canonA === canonB;
  }

  const a = cleanTeamKey(canonA || pickTeam);
  const b = cleanTeamKey(canonB || apiTeam);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 4 && b.includes(a)) return true;
  if (b.length >= 4 && a.includes(b)) return true;
  return false;
}

function isCandidateStarredPickLine(line) {
  if (!line || RECAP_RE.test(line)) return false;
  const ratingMatch = line.match(RATING_RE);
  if (!ratingMatch) return false;

  const beforeRatingRaw = line.slice(0, ratingMatch.index);
  const afterRatingRaw = line.slice(ratingMatch.index + ratingMatch[0].length).trim();
  if (beforeRatingRaw.length > 90) return false;
  if (/^(?:đúng|sai)\s+\d+%/i.test(afterRatingRaw)) return false;

  return extractRatingFromMatch(ratingMatch) != null;
}

function findUnparsedStarredLines(msg) {
  const parsed = parseMessage(msg);
  if (!msg || !msg.text) {
    return { ...parsed, unparsedLines: [] };
  }

  const handledLines = new Set([
    ...parsed.picks.map((p) => p.rawLine),
    ...parsed.upgrades.map((u) => u.rawLine),
  ]);

  const lines = msg.text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const unparsedLines = lines.filter(
    (line) => isCandidateStarredPickLine(line) && !handledLines.has(line)
  );

  return {
    ...parsed,
    unparsedLines,
  };
}

module.exports = {
  normalizeTeam,
  isKnownTeam,
  teamsMatch,
  parseFractionNumber,
  parseMatchHeader,
  parseMessage,
  parseMessages,
  isCandidateStarredPickLine,
  findUnparsedStarredLines,
};
