const fs = require("fs");
const path = require("path");
const { utils } = require("telegram");
const { SOURCE_GROUP_ID, TARGETS } = require("../config");
const state = require("../state");
const { findForwardedMessageIdsBySourceId } = require("../picks/store");
const { getText } = require("./media");

const REDIS_KEY_PREFIX = "forwarder:reply:";
const REPLY_MAP_TTL_SECONDS = 14 * 24 * 60 * 60;
const LOCAL_REPLY_MAP_PATH = path.join(
  __dirname,
  "..",
  "..",
  "tmp",
  "reply-map.json"
);
const MAX_CACHE_ENTRIES = 2000;
const HISTORY_WINDOW_SECONDS = 3 * 60 * 60;
const HISTORY_FETCH_LIMIT = 60;
const SEARCH_FETCH_LIMIT = 25;

function sanitizeTargetMap(raw) {
  const clean = {};
  if (!raw || typeof raw !== "object") return clean;
  for (const [targetKey, msgId] of Object.entries(raw)) {
    const numId = Number(msgId);
    if (targetKey && Number.isInteger(numId) && numId > 0) {
      clean[String(targetKey)] = numId;
    }
  }
  return clean;
}

function setBoundedMapEntry(map, key, value, maxEntries = MAX_CACHE_ENTRIES) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

function createMemoryReplyStore(maxEntries = MAX_CACHE_ENTRIES) {
  const map = new Map();
  return {
    async get(sourceMsgId) {
      const key = String(sourceMsgId);
      const found = map.get(key);
      return found ? { ...found } : {};
    },
    async set(sourceMsgId, targetMap) {
      const key = String(sourceMsgId);
      const clean = sanitizeTargetMap(targetMap);
      if (!Object.keys(clean).length) return;
      const existing = map.get(key) || {};
      setBoundedMapEntry(map, key, { ...existing, ...clean }, maxEntries);
    },
  };
}

function createPersistentReplyStore({
  localFilePath = LOCAL_REPLY_MAP_PATH,
  maxEntries = MAX_CACHE_ENTRIES,
} = {}) {
  const memoryCache = new Map();
  let localHydrated = false;

  function hydrateFromDisk() {
    if (localHydrated) return;
    localHydrated = true;
    try {
      const parsed = JSON.parse(fs.readFileSync(localFilePath, "utf8"));
      if (parsed && typeof parsed === "object") {
        const entries = Object.entries(parsed).slice(-maxEntries);
        for (const [sourceKey, targetMap] of entries) {
          const clean = sanitizeTargetMap(targetMap);
          if (Object.keys(clean).length) {
            setBoundedMapEntry(memoryCache, String(sourceKey), clean, maxEntries);
          }
        }
      }
    } catch (err) {
      if (err.code !== "ENOENT") {
        console.warn("Failed to read local reply map:", err.message);
      }
    }
  }

  function flushToDisk() {
    try {
      const serialized = {};
      for (const [sourceKey, targetMap] of memoryCache.entries()) {
        serialized[sourceKey] = targetMap;
      }
      fs.mkdirSync(path.dirname(localFilePath), { recursive: true });
      fs.writeFileSync(
        localFilePath,
        JSON.stringify(serialized, null, 2),
        "utf8"
      );
    } catch (err) {
      console.warn("Failed to write local reply map:", err.message);
    }
  }

  return {
    async get(sourceMsgId) {
      const key = String(sourceMsgId);
      if (!state.hasRedis()) {
        hydrateFromDisk();
      }

      const cached = memoryCache.get(key);
      if (cached) {
        return { ...cached };
      }

      if (state.hasRedis()) {
        try {
          const stored = await state.getJson(`${REDIS_KEY_PREFIX}${key}`, null);
          const clean = sanitizeTargetMap(stored);
          if (Object.keys(clean).length) {
            setBoundedMapEntry(memoryCache, key, clean, maxEntries);
            return { ...clean };
          }
        } catch (err) {
          console.warn(
            `Failed to read reply mapping for ${key} from Redis:`,
            err?.message || err
          );
        }
      }

      return {};
    },

    async set(sourceMsgId, targetMap) {
      const key = String(sourceMsgId);
      const clean = sanitizeTargetMap(targetMap);
      if (!Object.keys(clean).length) return;

      if (!state.hasRedis()) {
        hydrateFromDisk();
      }

      const merged = { ...(memoryCache.get(key) || {}), ...clean };
      setBoundedMapEntry(memoryCache, key, merged, maxEntries);

      if (state.hasRedis()) {
        try {
          await state.setJson(
            `${REDIS_KEY_PREFIX}${key}`,
            merged,
            REPLY_MAP_TTL_SECONDS
          );
        } catch (err) {
          console.warn(
            `Failed to save reply mapping for ${key} to Redis:`,
            err?.message || err
          );
        }
        return;
      }

      flushToDisk();
    },
  };
}

const defaultReplyStore = createPersistentReplyStore();

function getReplyToSourceId(msg, sourceChatId = SOURCE_GROUP_ID) {
  if (!msg) return null;
  const header = msg.replyTo;
  const rawReplyId = header?.replyToMsgId ?? msg.replyToMsgId ?? null;
  const replyId = Number(rawReplyId);

  if (!Number.isInteger(replyId) || replyId <= 0) {
    return null;
  }

  // Top-level message posted inside a forum topic (not replying to a message)
  if (header?.forumTopic && !header?.replyToTopId) {
    return null;
  }

  // Cross-chat reply (Telegram Replies 2.0 pointing to an external channel/group)
  if (header?.replyToPeerId) {
    try {
      const replyPeerId = String(utils.getPeerId(header.replyToPeerId));
      const expectedChatId = String(msg.chatId ?? sourceChatId);
      if (replyPeerId && expectedChatId && replyPeerId !== expectedChatId) {
        return null;
      }
    } catch {
      // Ignore unparseable peer objects in mocks
    }
  }

  return replyId;
}

function normalizeTextForMatch(text) {
  return String(text || "").replace(/\r\n/g, "\n").trim();
}

function buildSearchSnippet(normalizedText) {
  if (!normalizedText) return "";
  const lines = normalizedText
    .split("\n")
    .map((line) =>
      line
        .replace(/[^\p{L}\p{N}\s:.,+-]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter((line) => line.length >= 3);

  if (!lines.length) return "";
  return lines[0].slice(0, 48).trim();
}

function pickBestMatchingTargetMessage(candidates, normalizedSourceText, sourceDateSec) {
  if (!Array.isArray(candidates) || !normalizedSourceText) return null;
  const oversizePrefix = `${normalizedSourceText}\n\n📎 File lớn (`;
  const hasSourceDate = Number.isFinite(sourceDateSec) && sourceDateSec > 0;

  let bestMsg = null;
  let bestOutRank = -1;
  let bestTimeDiff = Infinity;

  for (const cand of candidates) {
    if (!cand || !cand.id) continue;
    const candText = normalizeTextForMatch(getText(cand));
    if (!candText) continue;

    const isMatch =
      candText === normalizedSourceText || candText.startsWith(oversizePrefix);
    if (!isMatch) continue;

    if (hasSourceDate && Number.isFinite(cand.date) && cand.date > 0) {
      if (cand.date < sourceDateSec - 60) {
        continue;
      }
    }

    const outRank = cand.out === true ? 1 : 0;
    const timeDiff =
      hasSourceDate && Number.isFinite(cand.date) && cand.date > 0
        ? Math.abs(cand.date - sourceDateSec)
        : 0;

    if (
      outRank > bestOutRank ||
      (outRank === bestOutRank && timeDiff < bestTimeDiff)
    ) {
      bestMsg = cand;
      bestOutRank = outRank;
      bestTimeDiff = timeDiff;
    }
  }

  return bestMsg ? Number(bestMsg.id) : null;
}

async function fetchSourceReplyMessage(client, msg, sourceReplyId, sourceChatId) {
  if (typeof client?.getMessages === "function") {
    try {
      const res = await client.getMessages(msg.chatId ?? sourceChatId, {
        ids: [sourceReplyId],
      });
      const first = Array.isArray(res) ? res[0] : null;
      if (first) return first;
    } catch (err) {
      console.warn(
        `Could not fetch source message ${sourceReplyId} for reply lookup: ${err?.message || err}`
      );
    }
  }

  if (typeof msg?.getReplyMessage === "function") {
    try {
      return await msg.getReplyMessage();
    } catch {
      return null;
    }
  }

  return null;
}

async function findTargetMessageByContent(client, target, sourceReplyMsg, normalizedSourceText) {
  const sourceDateSec = Number(sourceReplyMsg?.date) || 0;
  const historyParams =
    sourceDateSec > 0
      ? {
          offsetDate: sourceDateSec + HISTORY_WINDOW_SECONDS,
          limit: HISTORY_FETCH_LIMIT,
        }
      : { limit: HISTORY_FETCH_LIMIT };

  try {
    const windowMsgs = await client.getMessages(target, historyParams);
    const hit = pickBestMatchingTargetMessage(
      windowMsgs,
      normalizedSourceText,
      sourceDateSec
    );
    if (hit) return hit;
  } catch (err) {
    console.warn(
      `History reply lookup in target ${target} failed: ${err?.message || err}`
    );
  }

  const snippet = buildSearchSnippet(normalizedSourceText);
  if (!snippet) return null;

  try {
    const searchMsgs = await client.getMessages(target, {
      search: snippet,
      limit: SEARCH_FETCH_LIMIT,
    });
    return pickBestMatchingTargetMessage(
      searchMsgs,
      normalizedSourceText,
      sourceDateSec
    );
  } catch (err) {
    console.warn(
      `Search reply lookup in target ${target} failed: ${err?.message || err}`
    );
    return null;
  }
}

async function resolveReplyToByTarget(
  client,
  msg,
  {
    replyStore = defaultReplyStore,
    targets = TARGETS,
    sourceChatId = SOURCE_GROUP_ID,
    lookupPicksStore = findForwardedMessageIdsBySourceId,
  } = {}
) {
  const sourceReplyId = getReplyToSourceId(msg, sourceChatId);
  if (!sourceReplyId || !targets.length) {
    return { sourceReplyId: null, replyToByTarget: {} };
  }

  const targetKeys = targets.map((t) => String(t));
  const resolved = sanitizeTargetMap(await replyStore.get(sourceReplyId));

  let missingTargets = targets.filter((t) => !resolved[String(t)]);
  if (!missingTargets.length) {
    return { sourceReplyId, replyToByTarget: resolved };
  }

  let discoveredNew = false;

  if (typeof lookupPicksStore === "function") {
    try {
      const fromPicks = sanitizeTargetMap(await lookupPicksStore(sourceReplyId));
      for (const key of targetKeys) {
        if (!resolved[key] && fromPicks[key]) {
          resolved[key] = fromPicks[key];
          discoveredNew = true;
        }
      }
    } catch (err) {
      console.warn(
        `Picks store reply fallback failed for ${sourceReplyId}: ${err?.message || err}`
      );
    }
  }

  missingTargets = targets.filter((t) => !resolved[String(t)]);
  if (missingTargets.length > 0 && typeof client?.getMessages === "function") {
    const sourceReplyMsg = await fetchSourceReplyMessage(
      client,
      msg,
      sourceReplyId,
      sourceChatId
    );
    const normalizedSourceText = normalizeTextForMatch(getText(sourceReplyMsg));

    if (normalizedSourceText) {
      await Promise.all(
        missingTargets.map(async (target) => {
          const foundId = await findTargetMessageByContent(
            client,
            target,
            sourceReplyMsg,
            normalizedSourceText
          );
          if (foundId) {
            resolved[String(target)] = foundId;
            discoveredNew = true;
          }
        })
      );
    }
  }

  if (discoveredNew && Object.keys(resolved).length > 0) {
    await replyStore.set(sourceReplyId, resolved);
  }

  return { sourceReplyId, replyToByTarget: resolved };
}

module.exports = {
  defaultReplyStore,
  createMemoryReplyStore,
  createPersistentReplyStore,
  getReplyToSourceId,
  resolveReplyToByTarget,
};
