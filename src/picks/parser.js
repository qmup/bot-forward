const aliases = require("./team-aliases.json");

const ALIAS_MAP = new Map(Object.entries(aliases));
const MAX_TEAM_CACHE = 5000;
const teamProfileCache = new Map();

const STAR_CHAR = "[⭐🌟★☆✦✧✨✴✳✪✫✬✭✮✯✰]";
const SHIP_CHAR = "[🛳🚢⛵🛥]";
const HAS_RATING_SYMBOL_RE = new RegExp(
  `(?:${STAR_CHAR}|${SHIP_CHAR})`,
  "u"
);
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

const MATCH_HEADER_RE =
  /^(?:[✅👉🔥⚽📌⚡]\s*)?(\d{1,2})[hg](\d{0,2})\s*:\s*(.+?)\s*[-–—]\s*(.+)$/iu;
const LINE_SPLIT_RE = /\r?\n/;
const WHITESPACE_RE = /\s+/g;
const NON_ASCII_RE = /[^\x00-\x7F]/;
const DIACRITIC_MARKS_RE = /[\u0300-\u036f]/g;
const SPECIAL_LATIN_RE = /[đĐøØłŁæÆœŒß]/g;
const SPECIAL_LATIN_MAP = {
  đ: "d",
  Đ: "D",
  ø: "o",
  Ø: "O",
  ł: "l",
  Ł: "L",
  æ: "ae",
  Æ: "ae",
  œ: "oe",
  Œ: "oe",
  ß: "ss",
};

const RESERVE_TEAM_RE =
  /(?:^|\s)(?:ii|iii|u17|u18|u19|u20|u21|u23|jong|reserves|castilla)(?:\s|$)|\s+b$/i;
const WILLEM_II_RE = /^willem\s+ii\b/i;
const EDGE_PUNCT_RE = /^[.,:;\-–—\s]+|[.,:;\-–—\s]+$/g;
const LEADING_TRAN_RE = /^trận\s+/i;
const LEADING_NUM_DOT_RE = /^\d+\.\s*/;
const CANON_PREFIX_RE =
  /\b(fc|cf|sc|ac|as|afc|bk|fk|if|sk|ud|cd|rc|rcd|ca|sv|fsv|vfb|vfl|rb|tsg|ss|ssc|us|sd|kv|krc|kaa|kvc|osc|bsc|ogc|aj|es|gd|cs|sl|cp|bc|cfc|jk)\b/g;
const CANON_YEAR_RE =
  /\b(1846|1899|1901|1907|1909|1913|1963|04|05|07|29|96|98)\b/g;
const CLEAN_KEY_PREFIX_RE =
  /\b(fc|cf|sc|ac|as|afc|bk|fk|if|sk|ud|cd|rc|sv|vfb|vfl|rb|tsg|ss|ssc|us|sd)\b/g;
const NON_ALNUM_RE = /[^a-z0-9]+/g;

const FRACTION_RE =
  /^([+-]?)\s*(?:(\d+)\s+(\d+)\/(\d+)|(\d+)\/(\d+)|(\d+(?:\.\d+)?))$/;
const INLINE_MATCH_PREFIX_RE = /^(?:trận|cặp)\s+/i;
const INLINE_MATCH_RE = /^(.+?)\s+[-–—]\s+(.+)$/;
const LINE_PREFIX_RE = /^[✅👉🔥⚽📌⚡+\-•\s]*/u;
const UPDATE_PREFIX_RE = /^Update\s+\d{1,2}[hg]\d{0,2}\s*:\s*/i;
const AFTER_PERCENT_RE = /^(?:đúng|sai)\s+\d+%/i;
const SUB_PICK_RE = /(?:^|[\s.])phụ(?:\s+ấy)?(?:\s|$|[.,!])/i;
const LIVE_SCORE_RE = /lúc\s+(?:tỷ\s+số\s+)?(\d+\s*[-–]\s*\d+)/i;
const EXTRA_TIME_RE = /hiệp\s+phụ/i;
const PEN_WORD_RE = /\bpen\b/i;
const DANG_DA_RE = /đang\s+đá/i;
const TRAILING_PUNCT_RE = /[.,;:]+$/;

const OU_EN_RE =
  /^(over|under|tài|xỉu)(?=\s)\s*(\d+(?:[.,]\d+|\s+\d+\/\d+|\/\d+)?)(?:\s+hiệp\s+phụ)?(?:\s+(.+))?$/iu;
const OU_VI_MAX_RE =
  /^(?:tối\s+đa|nhiều\s+nhất)\s+(\d+(?:[.,]\d+)?)\s+bàn(?:\s+thắng)?(?:\s+(.+))?$/i;
const OU_VI_MIN_RE =
  /^(?:tối\s+thiểu|ít\s+nhất)\s+(\d+(?:[.,]\d+)?)\s+bàn(?:\s+thắng)?(?:\s+(.+))?$/i;
const OU_VI_FEW_RE = /^ít\s+bàn(?:\s+thắng)?(?:\s+(.+))?$/i;
const OU_VI_MANY_RE = /^nhiều\s+bàn(?:\s+thắng)?(?:\s+(.+))?$/i;
const DRAW_1X2_RE = /^hoà\s+châu\s+âu(?:\s+(.+))?$/i;
const NO_GOALS_ET_RE = /^ko\s+có\s+bàn\s+thắng\s+hiệp\s+phụ(?:\s+(.+))?$/i;
const KHAN_HIEM_RE = /^khan\s+hiếm\s+bàn\s+thắng(?:\s+(.+))?$/i;

const HANDICAP_RE =
  /^(.+?)\s+([+-]\s*(?:\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:[.,]\d+)?))$/;
const NO_HEAVY_LOSS_MAX_RE =
  /^(.+?)\s+ko\s+thua\s+nhiều\s+hơn\s+(\d+)\s+bàn(?:\s+cách\s+biệt)?$/i;
const NO_HEAVY_LOSS_RE = /^(.+?)\s+ko\s+thua\s+đậm$/i;
const GET_POINT_RE =
  /^(.+?)\s+(?:có\s+từ\s+1\s+đến\s+3\s+điểm|có\s+đi[ểề]m|không\s+thua|ko\s+thua)$/i;
const DRAW_OR_WIN_RE = /^(.+?)\s+từ\s+hoà\s+đến\s+thắng$/i;
const BIG_WIN_RE = /^(.+?)\s+có\s+chiến\s+thắng\s+đậm$/i;
const WIN_RE =
  /^(.+?)\s+(?:3\s+điểm|có\s+3\s+điểm|có\s+chiến\s+thắng|thắng\s+trong\s+90\s+phút|bảo\s+vệ\s+được\s+chiến\s+thắng)$/i;
const PENALTY_RE = /^(.+?)\s+pen$/i;
const UPGRADE_TEAM_RE =
  /^(.+?)(?:\s+(?:có\s+điểm|3\s+điểm|có\s+3\s+điểm|nâng\s+cấp|thêm\s+\d))/i;

function extractRatingFromMatch(m) {
  if (!m) return null;
  if (m[1] != null) return parseNumber(m[1]);
  if (m[3] != null) {
    const prefix = m[2] ? String(m[2]).replace(".", ",") : "";
    return `${prefix}🛳️`;
  }
  return null;
}

function normalizeWhitespace(str) {
  return String(str || "")
    .replace(WHITESPACE_RE, " ")
    .trim();
}

function stripDiacritics(str) {
  const s = String(str || "");
  if (!NON_ASCII_RE.test(s)) return s;
  return s
    .normalize("NFD")
    .replace(DIACRITIC_MARKS_RE, "")
    .replace(SPECIAL_LATIN_RE, (c) => SPECIAL_LATIN_MAP[c]);
}

function hasReserveMarker(raw) {
  const s = stripDiacritics(raw).trim();
  if (WILLEM_II_RE.test(s)) return false;
  return RESERVE_TEAM_RE.test(s);
}

function cleanRawTeam(raw) {
  if (!raw) return "";
  return normalizeWhitespace(raw)
    .replace(EDGE_PUNCT_RE, "")
    .replace(LEADING_TRAN_RE, "");
}

function resolveCanonicalCleaned(cleaned) {
  if (!cleaned) return null;

  const key = cleaned.toLowerCase();
  const exact = ALIAS_MAP.get(key);
  if (exact) return exact;

  const asciiKey = stripDiacritics(key);
  if (asciiKey.length >= 4) {
    const asciiHit = ALIAS_MAP.get(asciiKey);
    if (asciiHit) return asciiHit;
  }

  if (hasReserveMarker(cleaned)) {
    return null;
  }

  const stripped = asciiKey
    .replace(LEADING_NUM_DOT_RE, "")
    .replace(CANON_PREFIX_RE, " ")
    .replace(CANON_YEAR_RE, " ")
    .replace(NON_ALNUM_RE, " ")
    .trim();

  if (stripped.length >= 3) {
    const strippedHit = ALIAS_MAP.get(stripped);
    if (strippedHit) return strippedHit;
  }

  return null;
}

function getTeamProfile(raw) {
  const key = String(raw || "");
  let profile = teamProfileCache.get(key);
  if (profile) return profile;

  const cleaned = cleanRawTeam(key);
  const reserve = hasReserveMarker(key);
  const canonical = cleaned ? resolveCanonicalCleaned(cleaned) : null;
  const normalized = canonical || cleaned || null;

  profile = {
    reserve,
    canonical,
    normalized,
    cleanKey: null,
  };

  if (teamProfileCache.size >= MAX_TEAM_CACHE) {
    teamProfileCache.clear();
  }
  teamProfileCache.set(key, profile);
  return profile;
}

function getCleanKey(profile) {
  if (profile.cleanKey !== null) return profile.cleanKey;

  const baseNormalized = profile.canonical
    ? getTeamProfile(profile.canonical).normalized || profile.canonical
    : profile.normalized || "";

  const stripped = stripDiacritics(baseNormalized)
    .toLowerCase()
    .replace(CLEAN_KEY_PREFIX_RE, "")
    .replace(NON_ALNUM_RE, " ")
    .trim();

  let result = stripped;
  if (stripped.length >= 4) {
    const aliased = ALIAS_MAP.get(stripped);
    if (aliased) {
      result = stripDiacritics(aliased)
        .toLowerCase()
        .replace(NON_ALNUM_RE, " ")
        .trim();
    }
  }

  profile.cleanKey = result;
  return result;
}

function normalizeTeam(raw) {
  if (!raw) return null;
  return getTeamProfile(raw).normalized;
}

function isKnownTeam(raw) {
  if (!raw) return false;
  return getTeamProfile(raw).canonical != null;
}

function parseNumber(str) {
  if (str == null) return null;
  const val = Number(String(str).replace(",", "."));
  return Number.isFinite(val) ? val : null;
}

function parseFractionNumber(str) {
  const s = normalizeWhitespace(str).replace(",", ".");
  // Matches: "+1 1/2", "-3/4", "+0", "2 1/2", "0.5", "2"
  const m = FRACTION_RE.exec(s);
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
  const m = MATCH_HEADER_RE.exec(line);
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
  if (!text) return null;
  const cleaned = normalizeWhitespace(text).replace(INLINE_MATCH_PREFIX_RE, "");
  const m = INLINE_MATCH_RE.exec(cleaned);
  if (!m) return null;
  const home = normalizeTeam(m[1]);
  const away = normalizeTeam(m[2]);
  if (!home || !away) return null;
  return [home, away];
}

function stripLinePrefix(line) {
  return line
    .replace(LINE_PREFIX_RE, "")
    .replace(UPDATE_PREFIX_RE, "")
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

function parsePickLineWithMeta(line, msg, headerInfo) {
  const ratingMatch = RATING_RE.exec(line);
  if (!ratingMatch) {
    return { pick: null, hasRating: false, isCandidate: false };
  }
  if (RECAP_RE.test(line)) {
    return { pick: null, hasRating: true, isCandidate: false };
  }

  // Exclude long commentary paragraphs that only mention a past pick in passing
  const beforeRatingRaw = line.slice(0, ratingMatch.index);
  const afterRatingRaw = line.slice(ratingMatch.index + ratingMatch[0].length).trim();
  if (beforeRatingRaw.length > 90 || AFTER_PERCENT_RE.test(afterRatingRaw)) {
    return { pick: null, hasRating: true, isCandidate: false };
  }

  const stars = extractRatingFromMatch(ratingMatch);
  if (stars == null) {
    return { pick: null, hasRating: true, isCandidate: false };
  }

  const bodyBefore = stripLinePrefix(beforeRatingRaw);
  const fullContext = `${bodyBefore} ${afterRatingRaw}`;

  // Detect modifiers
  const isSubPick = SUB_PICK_RE.test(afterRatingRaw);
  const liveScoreMatch =
    LIVE_SCORE_RE.exec(bodyBefore) || LIVE_SCORE_RE.exec(afterRatingRaw);
  const liveScore = liveScoreMatch
    ? liveScoreMatch[1].replace(WHITESPACE_RE, "").replace("–", "-")
    : null;

  let period = "FT";
  if (EXTRA_TIME_RE.test(fullContext)) period = "ET";
  else if (PEN_WORD_RE.test(bodyBefore)) period = "PEN";

  const isLive =
    Boolean(liveScore) ||
    DANG_DA_RE.test(afterRatingRaw) ||
    period === "ET" ||
    period === "PEN";

  // Remove inline live score phrase from bodyBefore for cleaner predicate parsing
  const cleanedBefore = normalizeWhitespace(
    bodyBefore.replace(LIVE_SCORE_RE, "")
  )
    .replace(TRAILING_PUNCT_RE, "")
    .trim();

  let pickType = null;
  let teamRaw = null;
  let handicap = null;
  let goalLine = null;
  let maxLossMargin = null;
  let inlineMatchTeams = null;
  let m;

  // 1. Goals Over/Under & Draw 1X2 (short-circuiting regex checks)
  if ((m = OU_EN_RE.exec(cleanedBefore))) {
    const kw = m[1].toLowerCase();
    pickType = kw === "over" || kw === "tài" ? "GOALS_OVER" : "GOALS_UNDER";
    goalLine = parseFractionNumber(m[2]);
    inlineMatchTeams = extractInlineMatchTeams(m[3] || afterRatingRaw);
  } else if ((m = OU_VI_MAX_RE.exec(cleanedBefore))) {
    pickType = "GOALS_UNDER";
    goalLine = parseNumber(m[1]);
    inlineMatchTeams = extractInlineMatchTeams(m[2] || afterRatingRaw);
  } else if ((m = OU_VI_MIN_RE.exec(cleanedBefore))) {
    pickType = "GOALS_OVER";
    goalLine = parseNumber(m[1]);
    inlineMatchTeams = extractInlineMatchTeams(m[2] || afterRatingRaw);
  } else if ((m = OU_VI_FEW_RE.exec(cleanedBefore))) {
    pickType = "GOALS_UNDER";
    inlineMatchTeams = extractInlineMatchTeams(m[1] || afterRatingRaw);
  } else if ((m = OU_VI_MANY_RE.exec(cleanedBefore))) {
    pickType = "GOALS_OVER";
    inlineMatchTeams = extractInlineMatchTeams(m[1] || afterRatingRaw);
  } else if ((m = DRAW_1X2_RE.exec(cleanedBefore))) {
    pickType = "DRAW_1X2";
    inlineMatchTeams = extractInlineMatchTeams(m[1] || afterRatingRaw);
  } else if ((m = NO_GOALS_ET_RE.exec(cleanedBefore))) {
    pickType = "GOALS_UNDER";
    goalLine = 0.5;
    period = "ET";
    inlineMatchTeams = extractInlineMatchTeams(m[1] || afterRatingRaw);
  } else if ((m = KHAN_HIEM_RE.exec(cleanedBefore))) {
    pickType = "GOALS_UNDER";
    inlineMatchTeams = extractInlineMatchTeams(m[1] || afterRatingRaw);
  } else if ((m = HANDICAP_RE.exec(cleanedBefore))) {
    // 2. Team-based picks
    teamRaw = m[1].trim();
    pickType = "HANDICAP";
    handicap = parseFractionNumber(m[2]);
  } else if ((m = NO_HEAVY_LOSS_MAX_RE.exec(cleanedBefore))) {
    teamRaw = m[1].trim();
    pickType = "NO_HEAVY_LOSS";
    maxLossMargin = Number(m[2]);
  } else if ((m = NO_HEAVY_LOSS_RE.exec(cleanedBefore))) {
    teamRaw = m[1].trim();
    pickType = "NO_HEAVY_LOSS";
  } else if ((m = GET_POINT_RE.exec(cleanedBefore))) {
    teamRaw = m[1].trim();
    pickType = "GET_POINT";
  } else if ((m = DRAW_OR_WIN_RE.exec(cleanedBefore))) {
    teamRaw = m[1].trim();
    pickType = "DRAW_OR_WIN";
  } else if ((m = BIG_WIN_RE.exec(cleanedBefore))) {
    teamRaw = m[1].trim();
    pickType = "BIG_WIN";
  } else if ((m = WIN_RE.exec(cleanedBefore))) {
    teamRaw = m[1].trim();
    pickType = "WIN";
  } else if ((m = PENALTY_RE.exec(cleanedBefore))) {
    teamRaw = m[1].trim();
    pickType = "PENALTY";
    period = "PEN";
  } else if (liveScore && cleanedBefore) {
    // Live pick with team + score only, e.g. "Fulham lúc 0-1 (2⭐️)"
    teamRaw = cleanedBefore;
    pickType = "LIVE_TEAM";
  } else {
    return { pick: null, hasRating: true, isCandidate: true };
  }

  const team = teamRaw ? normalizeTeam(teamRaw) : null;
  const matchTeams = inlineMatchTeams || headerInfo?.matchTeams || null;

  return {
    hasRating: true,
    isCandidate: true,
    pick: {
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
    },
  };
}

function parseUpgradeLine(line, msg, hasRating) {
  if (hasRating) return null;
  const m = UPGRADE_RE.exec(line);
  if (!m) return null;

  const newStars = extractRatingFromMatch(m);
  if (newStars == null) return null;

  const cleaned = stripLinePrefix(line);
  const teamMatch = UPGRADE_TEAM_RE.exec(cleaned);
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

function parseMessageInternal(msg, collectUnparsed) {
  const picks = [];
  const upgrades = [];
  const unparsedLines = collectUnparsed ? [] : null;

  if (!msg || !msg.text || !HAS_RATING_SYMBOL_RE.test(msg.text)) {
    return collectUnparsed
      ? { picks, upgrades, unparsedLines }
      : { picks, upgrades };
  }

  const lines = msg.text.split(LINE_SPLIT_RE);
  let currentHeader = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;

    const header = parseMatchHeader(line);
    if (header) {
      currentHeader = header;
      if (collectUnparsed && isCandidateStarredPickLine(line)) {
        unparsedLines.push(line);
      }
      continue;
    }

    if (!HAS_RATING_SYMBOL_RE.test(line)) {
      continue;
    }

    const pickRes = parsePickLineWithMeta(line, msg, currentHeader);
    if (pickRes.pick) {
      picks.push(pickRes.pick);
      continue;
    }

    const upgrade = parseUpgradeLine(line, msg, pickRes.hasRating);
    if (upgrade) {
      upgrades.push(upgrade);
      continue;
    }

    if (collectUnparsed && pickRes.isCandidate) {
      unparsedLines.push(line);
    }
  }

  return collectUnparsed
    ? { picks, upgrades, unparsedLines }
    : { picks, upgrades };
}

function parseMessage(msg) {
  return parseMessageInternal(msg, false);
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
        const upTime = Date.parse(up.date);
        for (let i = picks.length - 1; i >= 0; i -= 1) {
          const p = picks[i];
          if (p.team !== up.team || !p.date) continue;
          const diffMs = upTime - Date.parse(p.date);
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

function profilesMatch(profA, profB) {
  if (profA.reserve !== profB.reserve) {
    return false;
  }

  if (profA.canonical && profB.canonical) {
    return profA.canonical === profB.canonical;
  }

  const a = getCleanKey(profA);
  const b = getCleanKey(profB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 4 && b.includes(a)) return true;
  if (b.length >= 4 && a.includes(b)) return true;
  return false;
}

function teamsMatch(pickTeam, apiTeam) {
  if (!pickTeam || !apiTeam) return false;
  if (pickTeam === apiTeam) return true;
  return profilesMatch(getTeamProfile(pickTeam), getTeamProfile(apiTeam));
}

function isCandidateStarredPickLine(line) {
  if (!line || !HAS_RATING_SYMBOL_RE.test(line) || RECAP_RE.test(line)) {
    return false;
  }
  const ratingMatch = RATING_RE.exec(line);
  if (!ratingMatch) return false;

  const beforeRatingRaw = line.slice(0, ratingMatch.index);
  const afterRatingRaw = line.slice(ratingMatch.index + ratingMatch[0].length).trim();
  if (beforeRatingRaw.length > 90 || AFTER_PERCENT_RE.test(afterRatingRaw)) {
    return false;
  }

  return extractRatingFromMatch(ratingMatch) != null;
}

function findUnparsedStarredLines(msg) {
  return parseMessageInternal(msg, true);
}

module.exports = {
  HAS_RATING_SYMBOL_RE,
  getTeamProfile,
  profilesMatch,
  normalizeTeam,
  isKnownTeam,
  teamsMatch,
  parseMessage,
  parseMessages,
  isCandidateStarredPickLine,
  findUnparsedStarredLines,
};
