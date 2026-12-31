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
    const parsed = JSON.parse(fs.readFileSync(LOCAL_STORE_PATH, "utf8"));
    return {
      pending: Array.isArray(parsed.pending) ? parsed.pending : [],
      graded: Array.isArray(parsed.graded) ? parsed.graded : [],
      unparsed: Array.isArray(parsed.unparsed) ? parsed.unparsed : [],
      autofix: parsed.autofix && typeof parsed.autofix === "object" ? parsed.autofix : {},
    };
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn("Failed to read local picks store:", err.message);
    }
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
    const [pending, graded] = await state.getJsons(
      [PENDING_KEY, GRADED_KEY],
      [[], []]
    );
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
    await state.setJsonBatch([
      [PENDING_KEY, pending],
      [GRADED_KEY, trimmedGraded],
    ]);
    return;
  }
  writeLocalStore({ pending, graded: trimmedGraded });
}

async function savePendingPicks(pending) {
  if (state.hasRedis()) {
    await state.setJson(PENDING_KEY, pending);
    return;
  }
  writeLocalStore({ pending });
}

function pickSignature(pick) {
  const subject =
    pick.team ||
    (Array.isArray(pick.matchTeams) ? pick.matchTeams.join(" vs ") : "unknown");
  const lineVal =
    pick.handicap != null ? pick.handicap : pick.goalLine != null ? pick.goalLine : "";
  return `${subject.toLowerCase()}|${pick.pickType}|${lineVal}`;
}

function findMatchingPendingPick(pending, incomingPick, byDedupeKey) {
  const byExactKey = byDedupeKey.get(incomingPick.dedupeKey);
  if (byExactKey) return byExactKey;

  const incomingSig = pickSignature(incomingPick);
  const incomingTime = incomingPick.date ? Date.parse(incomingPick.date) : NaN;
  const hasIncomingTime = Number.isFinite(incomingTime);

  for (let i = pending.length - 1; i >= 0; i -= 1) {
    const p = pending[i];
    if (pickSignature(p) !== incomingSig) continue;
    if (hasIncomingTime && p.date) {
      const pTime = Date.parse(p.date);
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
  const byDedupeKey = new Map();
  for (const p of store.pending) {
    if (p?.dedupeKey) byDedupeKey.set(p.dedupeKey, p);
  }

  let added = 0;
  let upgraded = 0;

  for (const pick of picks) {
    if (gradedSet.has(pick.dedupeKey)) {
      continue;
    }

    const existing = findMatchingPendingPick(store.pending, pick, byDedupeKey);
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
    if (pick.dedupeKey) byDedupeKey.set(pick.dedupeKey, pick);
    added += 1;
  }

  for (const up of upgrades) {
    if (!up.team) continue;
    const upTime = up.date ? Date.parse(up.date) : Date.now();
    for (let i = store.pending.length - 1; i >= 0; i -= 1) {
      const p = store.pending[i];
      if (p.team !== up.team) continue;
      const pTime = p.date ? Date.parse(p.date) : upTime;
      if (Math.abs(upTime - pTime) <= 24 * 60 * 60 * 1000) {
        if (p.initialStars == null) p.initialStars = p.stars;
        p.stars = up.stars;
        upgraded += 1;
        break;
      }
    }
  }

  if (added > 0 || upgraded > 0) {
    await savePendingPicks(store.pending);
  }

  return { added, upgraded };
}

function filterFreshItems(list, nowMs) {
  return list.filter(
    (item) => item && (!item.date || nowMs - Date.parse(item.date) <= STALE_PICK_MS)
  );
}

async function getPendingPicks(now = new Date()) {
  let rawPending;
  if (state.hasRedis()) {
    const val = await state.getJson(PENDING_KEY, []);
    rawPending = Array.isArray(val) ? val : [];
  } else {
    rawPending = readLocalStore().pending;
  }

  const fresh = filterFreshItems(rawPending, now.getTime());

  if (fresh.length !== rawPending.length) {
    const pruned = rawPending.length - fresh.length;
    console.log(`Pruned ${pruned} stale pending pick(s) older than 48h.`);
    await savePendingPicks(fresh);
  }

  return fresh;
}

async function loadGradingSnapshot(now = new Date()) {
  const nowMs = now.getTime();
  let rawPending;
  let rawUnparsed;
  let rawAutofix;

  if (state.hasRedis()) {
    const [p, u, a] = await state.getJsons(
      [PENDING_KEY, UNPARSED_KEY, AUTOFIX_KEY],
      [[], [], {}]
    );
    rawPending = Array.isArray(p) ? p : [];
    rawUnparsed = Array.isArray(u) ? u : [];
    rawAutofix = a && typeof a === "object" ? a : {};
  } else {
    const local = readLocalStore();
    rawPending = local.pending;
    rawUnparsed = local.unparsed;
    rawAutofix = local.autofix;
  }

  const pending = filterFreshItems(rawPending, nowMs);
  const unparsed = filterFreshItems(rawUnparsed, nowMs);
  const autofix = pruneAutofixLedger(rawAutofix, nowMs);

  const writes = [];
  if (pending.length !== rawPending.length) {
    const pruned = rawPending.length - pending.length;
    console.log(`Pruned ${pruned} stale pending pick(s) older than 48h.`);
    writes.push([PENDING_KEY, pending]);
  }
  if (unparsed.length !== rawUnparsed.length) {
    writes.push([UNPARSED_KEY, unparsed.slice(-MAX_UNPARSED_HISTORY)]);
  }

  if (writes.length) {
    if (state.hasRedis()) {
      await state.setJsonBatch(writes);
    } else {
      writeLocalStore({
        pending,
        unparsed: unparsed.slice(-MAX_UNPARSED_HISTORY),
      });
    }
  }

  return { pending, unparsed, autofix };
}

async function markPicksGraded(gradedKeys, now = new Date()) {
  const store = await loadState();
  const doneSet = new Set(gradedKeys);
  const nowMs = now.getTime();

  const remaining = store.pending.filter((p) => {
    if (doneSet.has(p.dedupeKey)) return false;
    // Drop stale picks older than 48h
    if (p.date && nowMs - Date.parse(p.date) > STALE_PICK_MS) {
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

async function recordUnparsedMessages(entries, now = new Date()) {
  const validEntries = (entries || []).filter(
    (entry) => entry && entry.id != null && entry.text
  );
  if (!validEntries.length) return { recorded: false, added: 0 };

  const nowMs = now.getTime();
  const list = filterFreshItems(await loadUnparsedRaw(), nowMs);
  const idxById = new Map();
  for (let i = 0; i < list.length; i += 1) {
    idxById.set(list[i].id, i);
  }

  let added = 0;
  for (const entry of validEntries) {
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

    const existingIdx = idxById.get(entry.id);
    if (existingIdx != null) {
      list[existingIdx] = {
        ...list[existingIdx],
        ...normalized,
        forwardedMessageIds: {
          ...list[existingIdx].forwardedMessageIds,
          ...normalized.forwardedMessageIds,
        },
      };
    } else {
      idxById.set(entry.id, list.length);
      list.push(normalized);
      added += 1;
    }
  }

  await saveUnparsedRaw(list);
  return { recorded: true, added, total: list.length };
}

async function recordUnparsedMessage(entry, now = new Date()) {
  return recordUnparsedMessages([entry], now);
}

async function getUnparsedMessages(now = new Date()) {
  const list = await loadUnparsedRaw();
  const fresh = filterFreshItems(list, now.getTime());

  if (fresh.length !== list.length) {
    await saveUnparsedRaw(fresh);
  }
  return fresh;
}

function stringArraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function promoteNewlyParsedMessages(
  now = new Date(),
  customFinder = null,
  preloadedUnparsed = null
) {
  const list = preloadedUnparsed ?? (await getUnparsedMessages(now));
  if (!list.length) {
    return {
      promotedPicks: 0,
      promotedUpgrades: 0,
      remainingUnparsed: 0,
      unparsed: [],
    };
  }

  const finder = customFinder || require("./parser").findUnparsedStarredLines;

  const allPicks = [];
  const allUpgrades = [];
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
      for (const p of parsed.picks) allPicks.push(p);
      for (const u of parsed.upgrades) allUpgrades.push(u);
      changed = true;
    }

    if (parsed.unparsedLines.length > 0) {
      if (!stringArraysEqual(parsed.unparsedLines, item.unparsedLines)) {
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

  let promotedPicks = 0;
  let promotedUpgrades = 0;

  if (allPicks.length || allUpgrades.length) {
    const res = await recordParsedEvents({
      picks: allPicks,
      upgrades: allUpgrades,
    });
    promotedPicks = res.added;
    promotedUpgrades = res.upgraded;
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
    unparsed: remaining,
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
    const ts = v.lastAttemptAt ? Date.parse(v.lastAttemptAt) : nowMs;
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
    const elapsed = now.getTime() - Date.parse(entry.lastAttemptAt);
    if (Number.isFinite(elapsed) && elapsed < AUTOFIX_RETRY_COOLDOWN_MS) {
      return false;
    }
  }
  return true;
}

async function recordAutofixAttempts(updates, now = new Date()) {
  if (!updates || !updates.length) return {};
  const ledger = await loadAutofixLedger(now);
  const nowIso = now.toISOString();

  for (const [issueKey, patch = {}] of updates) {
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
      lastAttemptAt: nowIso,
    };
  }

  await saveAutofixLedger(ledger, now);
  return ledger;
}

async function findForwardedMessageIdsBySourceId(sourceMsgId) {
  const targetId = Number(sourceMsgId);
  if (!Number.isFinite(targetId) || targetId <= 0) return {};

  let pending = [];
  let unparsed = [];

  if (state.hasRedis()) {
    const [p, u] = await state.getJsons([PENDING_KEY, UNPARSED_KEY], [[], []]);
    pending = Array.isArray(p) ? p : [];
    unparsed = Array.isArray(u) ? u : [];
  } else {
    const local = readLocalStore();
    pending = local.pending;
    unparsed = local.unparsed;
  }

  const merged = {};
  for (const pick of pending) {
    if (Number(pick?.messageId) === targetId && pick?.forwardedMessageIds) {
      Object.assign(merged, pick.forwardedMessageIds);
    }
  }
  for (const item of unparsed) {
    if (Number(item?.id) === targetId && item?.forwardedMessageIds) {
      Object.assign(merged, item.forwardedMessageIds);
    }
  }

  return merged;
}

module.exports = {
  MAX_AUTOFIX_ATTEMPTS,
  loadState,
  savePendingPicks,
  loadGradingSnapshot,
  recordParsedEvents,
  getPendingPicks,
  markPicksGraded,
  recordUnparsedMessage,
  recordUnparsedMessages,
  getUnparsedMessages,
  promoteNewlyParsedMessages,
  loadAutofixLedger,
  saveAutofixLedger,
  canAttemptAutofix,
  recordAutofixAttempts,
  findForwardedMessageIdsBySourceId,
};
