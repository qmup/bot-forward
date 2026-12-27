const path = require("path");

require("dotenv").config({
  path: path.join(__dirname, "..", ".env"),
  quiet: true,
});

const SOURCE_GROUP_ID = -1004424683355;

const TARGET_USER_ID = 1830174364;
const TARGET_GROUP_ID = 1078433024;

const TARGETS = [TARGET_USER_ID, TARGET_GROUP_ID];

// Personal Telegram ID for auto-fix & deploy notifications: Minh Quân / Doom (@doom_victor_von)
const NOTIFY_USER_ID = Number(process.env.NOTIFY_USER_ID) || 1078433024;

// Trigger auto-fix when a starred message/pick has no result 4 hours after receipt
const OVERDUE_PICK_MS =
  Number(process.env.OVERDUE_PICK_MS) || 4 * 60 * 60 * 1000;

const TIMEZONE = "Asia/Ho_Chi_Minh";

// Polling mode (Vercel): keeps each run well inside the Hobby 300s limit.
const POLL_MAX_MESSAGES = 20;
const POLL_MAX_FILE_BYTES = 20 * 1024 * 1024;
const POLL_TIME_BUDGET_MS = 240 * 1000;
// A gap this long since the last run means the bot was off-hours: skip the backlog.
const POLL_NEW_WINDOW_GAP_MS = 2 * 60 * 60 * 1000;

module.exports = {
  apiId: Number(process.env.API_ID),
  apiHash: process.env.API_HASH,
  session: process.env.SESSION || "",
  phone: process.env.PHONE,
  footballDataToken: process.env.FOOTBALL_DATA_TOKEN,
  apiFootballKey: process.env.API_FOOTBALL_KEY,
  githubRepo: process.env.GITHUB_REPO || "qmup/bot-forward",
  githubPat: process.env.GITHUB_PAT || "",
  SOURCE_GROUP_ID,
  TARGETS,
  NOTIFY_USER_ID,
  OVERDUE_PICK_MS,
  TIMEZONE,
  POLL_MAX_MESSAGES,
  POLL_MAX_FILE_BYTES,
  POLL_TIME_BUDGET_MS,
  POLL_NEW_WINDOW_GAP_MS,
  cronSecret: process.env.CRON_SECRET,
  configPath: __filename,
};
