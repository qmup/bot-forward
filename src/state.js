const crypto = require("crypto");
const { Redis } = require("@upstash/redis");

const RELEASE_LOCK_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

let redis;

function getRedisCredentials() {
  const url =
    process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token =
    process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return { url, token };
}

function getRedis() {
  if (!redis) {
    const { url, token } = getRedisCredentials();

    if (!url || !token) {
      throw new Error(
        "Upstash Redis env is missing (KV_REST_API_URL / KV_REST_API_TOKEN)"
      );
    }

    redis = new Redis({ url, token });
  }

  return redis;
}

function hasRedis() {
  const { url, token } = getRedisCredentials();
  return Boolean(url && token);
}

function parseNumberValue(value) {
  return value == null ? null : Number(value);
}

function parseJsonValue(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }
  return value;
}

async function getNumbers(keys) {
  if (!keys.length) return [];
  const values = await getRedis().mget(...keys);
  return values.map(parseNumberValue);
}

async function setNumber(key, value) {
  await getRedis().set(key, String(value));
}

async function acquireLock(key, ttlSeconds) {
  const token = crypto.randomUUID();
  const result = await getRedis().set(key, token, { nx: true, ex: ttlSeconds });
  return result === "OK" ? token : null;
}

async function releaseLock(key, token) {
  await getRedis().eval(RELEASE_LOCK_SCRIPT, [key], [token]);
}

async function getJson(key, fallback = null) {
  const value = await getRedis().get(key);
  return parseJsonValue(value, fallback);
}

async function getJsons(keys, fallbacks = []) {
  if (!keys.length) return [];
  const values = await getRedis().mget(...keys);
  return values.map((val, i) =>
    parseJsonValue(val, i < fallbacks.length ? fallbacks[i] : null)
  );
}

async function setJson(key, value, ttlSeconds = null) {
  const serialized = JSON.stringify(value);
  if (ttlSeconds && ttlSeconds > 0) {
    await getRedis().set(key, serialized, { ex: ttlSeconds });
    return;
  }
  await getRedis().set(key, serialized);
}

async function setJsonBatch(entries) {
  const kv = {};
  let count = 0;
  for (const [key, value] of entries) {
    kv[key] = JSON.stringify(value);
    count += 1;
  }
  if (count === 0) return;
  if (count === 1) {
    const [[key, value]] = entries;
    await getRedis().set(key, JSON.stringify(value));
    return;
  }
  await getRedis().mset(kv);
}

module.exports = {
  hasRedis,
  getNumbers,
  setNumber,
  getJson,
  getJsons,
  setJson,
  setJsonBatch,
  acquireLock,
  releaseLock,
};
