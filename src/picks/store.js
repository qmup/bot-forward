const fs = require("fs");
const path = require("path");
const state = require("../state");

const PENDING_KEY = "picks:pending";
const GRADED_KEY = "picks:graded";
const UNPARSED_KEY = "picks:unparsed";
const AUTOFIX_KEY = "picks:autofix";
const LOCAL_STORE_PATH = path.join(__dirname, "..", "..", "tmp", "picks-store.json");
const MAX_GRADED_HISTORY = 500;
const MAX_UNPARSED_HISTORY = 50;
const STALE_PICK_MS = 48 * 60 * 60 * 1000;
const AUTOFIX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_AUTOFIX_ATTEMPTS = 2;
const AUTOFIX_RETRY_COOLDOWN_MS = 2 * 60 * 60 * 1000;

function readLocalStore() {
  try {
    if (fs.existsSync(LOCAL_STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(LOCAL_STORE_PATH, "utf8"));
      return {
        pending: Array.isArray(parsed.pending) ? parsed.pending : [],
        graded: Array.isArray(parsed.graded) ? parsed.graded : [],
        unparsed: Array.isArray(parsed.unparsed) ? parsed.unparsed : [],
        autofix: parsed.autofix && typeof parsed.autofix === "object" ? parsed.autofix : {},
      };
    }
  } catch (err) {
    console.warn("Failed to read local picks store:", err.message);
  }
  return { pending: [], graded: [], unparsed: [], autofix: {} };
}

function writeLocalStore(data) {
  const existing = readLocalStore();
  fs.mkdirSync(path.dirname(LOCAL_STORE_PATH), { recursive: true });
  fs.writeFileSync(
    LOCAL_STORE_PATH,
    JSON.stringify({ ...existing, ...data }, null, 2),
    "utf8"
  );
}

async function loadState() {
  if (state.hasRedis()) {
    const [pending, graded] = await Promise.all([
      state.getJson(PENDING_KEY, []),
      state.getJson(GRADED_KEY, []),
    ]);
    return {
      pending: Array.isArray(pending) ? pending : [],
      graded: Array.isArray(graded) ? graded : [],
    };
  }
  return readLocalStore();
}

async function saveState({ pending, graded }) {
  const trimmedGraded = graded.slice(-MAX_GRADED_HISTORY);
  if (state.hasRedis()) {
    await Promise.all([
      state.setJson(PENDING_KEY, pending),
      state.setJson(GRADED_KEY, trimmedGraded),
    ]);
    return;
  }
  writeLocalStore({ pending, graded: trimmedGraded });
}

function pickSignature(pick) {
  const subject =
    pick.team ||
    (Array.isArray(pick.matchTeams) ? pick.matchTeams.join(" vs ") : "unknown");
  const lineVal =
    pick.handicap != null ? pick.handicap : pick.goalLine != null ? pick.goalLine : "";
  return `${subject.toLowerCase()}|${pick.pickType}|${lineVal}`;
}

function findMatchingPendingPick(pending, incomingPick) {
  const byExactKey = pending.find((p) => p.dedupeKey === incomingPick.dedupeKey);
  if (byExactKey) return byExactKey;

  const incomingSig = pickSignature(incomingPick);
  const incomingTime = incomingPick.date ? new Date(incomingPick.date).getTime() : null;

  for (let i = pending.length - 1; i >= 0; i -= 1) {
    const p = pending[i];
    if (pickSignature(p) !== incomingSig) continue;
    if (incomingTime != null && p.date) {
      const pTime = new Date(p.date).getTime();
      if (Math.abs(incomingTime - pTime) > 24 * 60 * 60 * 1000) continue;
    }
    return p;
  }

  return null;
}

async function recordParsedEvents({ picks = [], upgrades = [] }) {
  if (!picks.length && !upgrades.length) {
    return { added: 0, upgraded: 0 };
  }

  const store = await loadState();
  const gradedSet = new Set(store.graded);

  let added = 0;
  let upgraded = 0;

  for (const pick of picks) {
    if (gradedSet.has(pick.dedupeKey)) {
      continue;
    }

    const existing = findMatchingPendingPick(store.pending, pick);
    if (existing) {
      if (pick.stars != null && pick.stars !== existing.stars) {
        if (existing.initialStars == null) {
          existing.initialStars = existing.stars;
        }
        existing.stars = pick.stars;
        existing.rawLine = pick.rawLine;
        existing.messageId = pick.messageId;
        if (
          pick.forwardedMessageIds &&
          Object.keys(pick.forwardedMessageIds).length
        ) {
          existing.forwardedMessageIds = {
            ...existing.forwardedMessageIds,
            ...pick.forwardedMessageIds,
          };
        }
        upgraded += 1;
      }
      continue;
    }

    store.pending.push(pick);
    added += 1;
  }

  for (const up of upgrades) {
    if (!up.team) continue;
    const upTime = up.date ? new Date(up.date).getTime() : Date.now();
    for (let i = store.pending.length - 1; i >= 0; i -= 1) {
      const p = store.pending[i];
      if (p.team !== up.team) continue;
      const pTime = p.date ? new Date(p.date).getTime() : upTime;
      if (Math.abs(upTime - pTime) <= 24 * 60 * 60 * 1000) {
        if (p.initialStars == null) p.initialStars = p.stars;
        p.stars = up.stars;
        upgraded += 1;
        break;
      }
    }
  }

  if (added > 0 || upgraded > 0) {
    await saveState(store);
  }

  return { added, upgraded };
}

async function getPendingPicks(now = new Date()) {
  const store = await loadState();
  const nowMs = now.getTime();
  const fresh = store.pending.filter(
    (p) => !p.date || nowMs - new Date(p.date).getTime() <= STALE_PICK_MS
  );

  if (fresh.length !== store.pending.length) {
    const pruned = store.pending.length - fresh.length;
    console.log(`Pruned ${pruned} stale pending pick(s) older than 48h.`);
    await saveState({ pending: fresh, graded: store.graded });
  }

  return fresh;
}

async function markPicksGraded(gradedKeys, now = new Date()) {
  const store = await loadState();
  const doneSet = new Set(gradedKeys);
  const nowMs = now.getTime();

  const remaining = store.pending.filter((p) => {
    if (doneSet.has(p.dedupeKey)) return false;
    // Drop stale picks older than 48h
    if (p.date && nowMs - new Date(p.date).getTime() > STALE_PICK_MS) {
      return false;
    }
    return true;
  });

  const mergedGraded = [...store.graded];
  const existingGraded = new Set(mergedGraded);
  for (const k of gradedKeys) {
    if (!existingGraded.has(k)) {
      mergedGraded.push(k);
      existingGraded.add(k);
    }
  }

  await saveState({ pending: remaining, graded: mergedGraded });
  return { remaining: remaining.length };
}

async function loadUnparsedRaw() {
  if (state.hasRedis()) {
    const list = await state.getJson(UNPARSED_KEY, []);
    return Array.isArray(list) ? list : [];
  }
  return readLocalStore().unparsed;
}

async function saveUnparsedRaw(list) {
  const trimmed = list.slice(-MAX_UNPARSED_HISTORY);
  if (state.hasRedis()) {
    await state.setJson(UNPARSED_KEY, trimmed);
    return;
  }
  writeLocalStore({ unparsed: trimmed });
}

async function recordUnparsedMessage(entry, now = new Date()) {
  if (!entry || entry.id == null || !entry.text) return { recorded: false };
  const nowMs = now.getTime();
  const list = (await loadUnparsedRaw()).filter(
    (item) =>
      item &&
      (!item.date || nowMs - new Date(item.date).getTime() <= STALE_PICK_MS)
  );

  const existingIdx = list.findIndex((item) => item.id === entry.id);
  const normalized = {
    id: entry.id,
    date: entry.date || now.toISOString(),
    text: entry.text,
    unparsedLines: Array.isArray(entry.unparsedLines) ? entry.unparsedLines : [],
    forwardedMessageIds:
      entry.forwardedMessageIds && typeof entry.forwardedMessageIds === "object"
        ? { ...entry.forwardedMessageIds }
        : {},
  };

  if (existingIdx >= 0) {
    list[existingIdx] = {
      ...list[existingIdx],
      ...normalized,
      forwardedMessageIds: {
        ...list[existingIdx].forwardedMessageIds,
        ...normalized.forwardedMessageIds,
      },
    };
  } else {
    list.push(normalized);
  }

  await saveUnparsedRaw(list);
  return { recorded: true, total: list.length };
}

async function getUnparsedMessages(now = new Date()) {
  const list = await loadUnparsedRaw();
  const nowMs = now.getTime();
  const fresh = list.filter(
    (item) =>
      item &&
      (!item.date || nowMs - new Date(item.date).getTime() <= STALE_PICK_MS)
  );

  if (fresh.length !== list.length) {
    await saveUnparsedRaw(fresh);
  }
  return fresh;
}

async function promoteNewlyParsedMessages(now = new Date(), customFinder = null) {
  const list = await getUnparsedMessages(now);
  if (!list.length) {
    return { promotedPicks: 0, promotedUpgrades: 0, remainingUnparsed: 0 };
  }

  const finder =
    customFinder || require("./parser").findUnparsedStarredLines;

  let promotedPicks = 0;
  let promotedUpgrades = 0;
  let changed = false;
  const remaining = [];

  for (const item of list) {
    const parsed = finder({
      id: item.id,
      date: item.date,
      text: item.text,
    });

    if (parsed.picks.length || parsed.upgrades.length) {
      if (
        item.forwardedMessageIds &&
        Object.keys(item.forwardedMessageIds).length
      ) {
        for (const pick of parsed.picks) {
          pick.forwardedMessageIds = { ...item.forwardedMessageIds };
        }
      }
      const res = await recordParsedEvents(parsed);
      promotedPicks += res.added;
      promotedUpgrades += res.upgraded;
      changed = true;
    }

    if (parsed.unparsedLines.length > 0) {
      if (
        JSON.stringify(parsed.unparsedLines) !==
        JSON.stringify(item.unparsedLines)
      ) {
        changed = true;
      }
      remaining.push({
        ...item,
        unparsedLines: parsed.unparsedLines,
      });
    } else {
      changed = true;
    }
  }

  if (changed) {
    await saveUnparsedRaw(remaining);
  }

  if (promotedPicks > 0 || promotedUpgrades > 0) {
    console.log(
      `Promoted newly parsed starred message(s): +${promotedPicks} pick(s), ${promotedUpgrades} upgrade(s)`
    );
  }

  return {
    promotedPicks,
    promotedUpgrades,
    remainingUnparsed: remaining.length,
  };
}

function pruneAutofixLedger(ledger, nowMs) {
  const cleaned = {};
  if (!ledger || typeof ledger !== "object") return cleaned;
  for (const [k, v] of Object.entries(ledger)) {
    if (!v || typeof v !== "object") continue;
    // Keep internal metadata keys like _deployedAt indefinitely
    if (k.startsWith("_")) {
      cleaned[k] = v;
      continue;
    }
    const ts = v.lastAttemptAt ? new Date(v.lastAttemptAt).getTime() : nowMs;
    if (!Number.isFinite(ts) || nowMs - ts <= AUTOFIX_RETENTION_MS) {
      cleaned[k] = v;
    }
  }
  return cleaned;
}

async function loadAutofixLedger(now = new Date()) {
  let raw = {};
  if (state.hasRedis()) {
    raw = (await state.getJson(AUTOFIX_KEY, {})) || {};
  } else {
    raw = readLocalStore().autofix || {};
  }
  return pruneAutofixLedger(raw, now.getTime());
}

async function saveAutofixLedger(ledger, now = new Date()) {
  const cleaned = pruneAutofixLedger(ledger, now.getTime());
  if (state.hasRedis()) {
    await state.setJson(AUTOFIX_KEY, cleaned);
    return;
  }
  writeLocalStore({ autofix: cleaned });
}

function canAttemptAutofix(issueKey, ledger = {}, now = new Date()) {
  const entry = ledger?.[issueKey];
  if (!entry) return true;
  if (entry.status === "fixed" || entry.status === "unresolvable") {
    return false;
  }
  const attempts = Number(entry.attempts || 0);
  if (attempts >= MAX_AUTOFIX_ATTEMPTS) {
    return false;
  }
  if (entry.lastAttemptAt) {
    const elapsed = now.getTime() - new Date(entry.lastAttemptAt).getTime();
    if (Number.isFinite(elapsed) && elapsed < AUTOFIX_RETRY_COOLDOWN_MS) {
      return false;
    }
  }
  return true;
}

async function recordAutofixAttempt(issueKey, patch = {}, now = new Date()) {
  const ledger = await loadAutofixLedger(now);
  const prev = ledger[issueKey] || { attempts: 0 };
  const nextAttempts =
    patch.incrementAttempt === false
      ? Number(prev.attempts || 0)
      : Number(prev.attempts || 0) + 1;

  const { incrementAttempt, ...restPatch } = patch;
  ledger[issueKey] = {
    ...prev,
    ...restPatch,
    attempts: nextAttempts,
    lastAttemptAt: now.toISOString(),
  };

  await saveAutofixLedger(ledger, now);
  return ledger[issueKey];
}

module.exports = {
  MAX_AUTOFIX_ATTEMPTS,
  AUTOFIX_RETRY_COOLDOWN_MS,
  loadState,
  recordParsedEvents,
  getPendingPicks,
  markPicksGraded,
  recordUnparsedMessage,
  getUnparsedMessages,
  promoteNewlyParsedMessages,
  loadAutofixLedger,
  saveAutofixLedger,
  canAttemptAutofix,
  recordAutofixAttempt,
};
