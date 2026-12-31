const fs = require("fs");
const path = require("path");
const config = require("../src/config");
const { createClient } = require("../src/telegram");
const { getText } = require("../src/forwarder/media");
const { HAS_RATING_SYMBOL_RE } = require("../src/picks/parser");

const VN_DATE_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: config.TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function parseArgs(argv) {
  const args = {
    chat: config.SOURCE_GROUP_ID,
    limit: null,
    days: null,
    outDir: path.join(__dirname, "..", "tmp"),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = argv[i + 1];

    if (key === "--chat" && next) {
      args.chat = Number(next);
      i += 1;
    } else if (key === "--limit" && next) {
      args.limit = Number(next);
      i += 1;
    } else if (key === "--days" && next) {
      args.days = Number(next);
      i += 1;
    } else if (key === "--out" && next) {
      args.outDir = path.resolve(next);
      i += 1;
    }
  }

  if (args.limit == null && args.days == null) {
    args.limit = 1000;
  }

  return args;
}

function formatVnDateTime(unixSeconds) {
  if (!unixSeconds) return null;
  return VN_DATE_FORMATTER.format(new Date(unixSeconds * 1000));
}

async function run() {
  if (!config.apiId || !config.apiHash || !config.session) {
    console.error(
      "Thiếu API_ID, API_HASH hoặc SESSION trong file .env.\n" +
        "Hãy tạo file .env từ .env.example (hoặc chạy `npm run get-id` để lấy SESSION)."
    );
    process.exit(1);
  }

  const args = parseArgs(process.argv.slice(2));
  const cutoffSec =
    args.days != null
      ? Math.floor((Date.now() - args.days * 24 * 60 * 60 * 1000) / 1000)
      : null;

  console.log("Export config:", {
    chat: args.chat,
    limit: args.limit ?? "unlimited",
    days: args.days ?? "all",
    outDir: args.outDir,
  });

  const client = createClient({
    connectionRetries: 5,
    autoReconnect: false,
  });

  await client.connect();

  const messages = [];

  try {
    const iterOptions = args.limit ? { limit: args.limit } : {};

    for await (const msg of client.iterMessages(args.chat, iterOptions)) {
      if (!msg || !msg.id) continue;

      if (cutoffSec != null && msg.date && msg.date < cutoffSec) {
        break;
      }

      const text = getText(msg);

      messages.push({
        id: msg.id,
        date: msg.date ? new Date(msg.date * 1000).toISOString() : null,
        dateVn: formatVnDateTime(msg.date),
        senderId: msg.senderId ? String(msg.senderId) : null,
        replyToMsgId: msg.replyTo?.replyToMsgId ?? null,
        groupedId: msg.groupedId ? String(msg.groupedId) : null,
        text,
        hasStar: HAS_RATING_SYMBOL_RE.test(text),
        mediaType: msg.media?.className || null,
      });

      if (messages.length % 200 === 0) {
        console.log(`Fetched ${messages.length} messages...`);
      }
    }
  } finally {
    await client.destroy();
  }

  messages.reverse();

  const byId = new Map();
  for (const m of messages) {
    byId.set(m.id, m);
  }

  const starred = [];
  for (const m of messages) {
    if (!m.hasStar) continue;
    const replyMsg = m.replyToMsgId ? byId.get(m.replyToMsgId) : null;
    starred.push({
      ...m,
      replyToText: replyMsg ? replyMsg.text : null,
    });
  }

  fs.mkdirSync(args.outDir, { recursive: true });

  const allPath = path.join(args.outDir, "messages.json");
  const starredPath = path.join(args.outDir, "starred.json");

  const meta = {
    chatId: args.chat,
    exportedAt: new Date().toISOString(),
    total: messages.length,
    starredCount: starred.length,
  };

  fs.writeFileSync(
    allPath,
    JSON.stringify({ ...meta, messages }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    starredPath,
    JSON.stringify({ ...meta, messages: starred }, null, 2),
    "utf8"
  );

  console.log(`\nDone! Exported ${messages.length} messages (${starred.length} starred).`);
  console.log(`- Full history: ${allPath}`);
  console.log(`- Starred only: ${starredPath}`);
}

run().catch((err) => {
  console.error("Export failed:", err?.stack || err?.message || err);
  process.exit(1);
});
