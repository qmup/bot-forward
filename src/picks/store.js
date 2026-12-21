const fs = require("fs");
const path = require("path");
const state = require("../state");

const PENDING_KEY = "picks:pending";
const GRADED_KEY = "picks:graded";
const LOCAL_STORE_PATH = path.join(__dirname, "..", "..", "tmp", "picks-store.json");
const MAX_GRADED_HISTORY = 500;
const STALE_PICK_MS = 48 * 60 * 60 * 1000;

function readLocalStore() {
  try {
    if (fs.existsSync(LOCAL_STORE_PATH)) {
      return JSON.parse(fs.readFileSync(LOCAL_STORE_PATH, "utf8"));
    }
  } catch (err) {
    console.warn("Failed to read local picks store:", err.message);
  }
  return { pending: [], graded: [] };
}

function writeLocalStore(data) {
  fs.mkdirSync(path.dirname(LOCAL_STORE_PATH), { recursive: true });
  fs.writeFileSync(LOCAL_STORE_PATH, JSON.stringify(data, null, 2), "utf8");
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

async function recordParsedEvents({ picks = [], upgrades = [] }) {
  if (!picks.length && !upgrades.length) {
    return { added: 0, upgraded: 0 };
  }

  const store = await loadState();
  const gradedSet = new Set(store.graded);
  const pendingKeys = new Set(store.pending.map((p) => p.dedupeKey));

  let added = 0;
  let upgraded = 0;

  for (const pick of picks) {
    if (gradedSet.has(pick.dedupeKey) || pendingKeys.has(pick.dedupeKey)) {
      continue;
    }
    store.pending.push(pick);
    pendingKeys.add(pick.dedupeKey);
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

async function getPendingPicks() {
  const store = await loadState();
  return store.pending;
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

module.exports = {
  recordParsedEvents,
  getPendingPicks,
  markPicksGraded,
};
