const { Api } = require("telegram");
const { CustomFile } = require("telegram/client/uploads");
const { TARGETS } = require("../config");
const { parseMessage } = require("../picks/parser");
const { recordParsedEvents } = require("../picks/store");
const {
  getText,
  getDocumentSize,
  messageLink,
  getDocumentFileName,
  getDocumentInfo,
  downloadMediaBuffer,
} = require("./media");

async function sendTextMessageToTargets(client, msg, linkPreview) {
  const text = getText(msg);

  if (!text) {
    return;
  }

  for (const target of TARGETS) {
    await client.sendMessage(target, {
      message: text,
      formattingEntities: msg.entities || undefined,
      linkPreview,
    });
  }
}

async function sendPhotoToTargets(client, msg) {
  const text = getText(msg);

  console.log(`Downloading photo ${msg.id}...`);

  const buffer = await downloadMediaBuffer(client, msg);
  const fileName = `photo_${msg.id}.jpg`;

  console.log(`Photo downloaded: ${fileName} - ${buffer.length} bytes`);

  for (const target of TARGETS) {
    const file = new CustomFile(fileName, buffer.length, "", buffer);

    await client.sendFile(target, {
      file,
      caption: text,
      formattingEntities: msg.entities || undefined,
      forceDocument: false,
    });
  }
}

async function sendOversizeNoticeToTargets(client, msg, size) {
  const text = getText(msg);
  const sizeMb = (size / 1024 / 1024).toFixed(1);
  const notice = `📎 File lớn (${sizeMb} MB), xem trong nhóm gốc: ${messageLink(msg.chatId, msg.id)}`;

  for (const target of TARGETS) {
    await client.sendMessage(target, {
      message: text ? `${text}\n\n${notice}` : notice,
      formattingEntities: text ? msg.entities || undefined : undefined,
      linkPreview: false,
    });
  }
}

async function sendDocumentToTargets(client, msg, maxFileBytes) {
  const text = getText(msg);
  const document = msg.media.document;

  if (!document || !(document instanceof Api.Document)) {
    throw new Error(`Invalid document in message ${msg.id}`);
  }

  const size = getDocumentSize(document);

  if (size > maxFileBytes) {
    console.log(`Document ${msg.id} is ${size} bytes, sending link instead`);
    await sendOversizeNoticeToTargets(client, msg, size);
    return;
  }

  const info = getDocumentInfo(document);
  const fileName = getDocumentFileName(document, msg.id);

  console.log(`Downloading document ${msg.id}:`, {
    fileName,
    mimeType: document.mimeType,
    isVideo: info.isVideo,
    isVideoNote: info.isVideoNote,
    isAudio: info.isAudio,
    isVoice: info.isVoice,
    isAnimated: info.isAnimated,
    isSticker: info.isSticker,
  });

  const buffer = await downloadMediaBuffer(client, msg);

  const shouldForceDocument =
    !info.isVideo && !info.isAudio && !info.isAnimated && !info.isSticker;

  for (const target of TARGETS) {
    const file = new CustomFile(fileName, buffer.length, "", buffer);

    await client.sendFile(target, {
      file,
      caption: text,
      formattingEntities: msg.entities || undefined,
      forceDocument: shouldForceDocument,
      attributes: document.attributes || undefined,
      voiceNote: info.isVoice,
      videoNote: info.isVideoNote,
      supportsStreaming:
        info.isVideo &&
        (info.supportsStreaming || document.mimeType === "video/mp4"),
    });
  }
}

async function sendOtherMediaToTargets(client, msg) {
  for (const target of TARGETS) {
    await client.sendMessage(target, {
      message: msg,
    });
  }
}

async function capturePicksFromMessage(msg, text) {
  if (!text) return;
  try {
    const parsed = parseMessage({
      id: msg.id,
      date: msg.date
        ? new Date(msg.date * 1000).toISOString()
        : new Date().toISOString(),
      text,
    });
    if (parsed.picks.length || parsed.upgrades.length) {
      const res = await recordParsedEvents(parsed);
      console.log(
        `Captured picks from msg ${msg.id}: +${res.added} pick(s), ${res.upgraded} upgrade(s)`
      );
    }
  } catch (err) {
    console.error(`Pick capture failed for msg ${msg.id}:`, err?.message || err);
  }
}

async function handleMessage(client, msg, { maxFileBytes = Infinity } = {}) {
  if (!msg) return;

  const text = getText(msg);

  console.log("\n================================");
  console.log(`Received message ${msg.id}`);
  console.log({
    text: text.length > 100 ? `${text.substring(0, 100)}...` : text,
    media: msg.media?.className || msg.media?.constructor?.name || null,
  });

  await capturePicksFromMessage(msg, text);

  if (!msg.media) {
    if (!text) {
      console.log("Empty text message, skipped");
      return;
    }

    await sendTextMessageToTargets(client, msg, false);
    console.log(`Forwarded text message ${msg.id}`);
    return;
  }

  if (msg.media instanceof Api.MessageMediaWebPage) {
    await sendTextMessageToTargets(client, msg, true);
    console.log(`Forwarded web preview message ${msg.id}`);
    return;
  }

  if (msg.media instanceof Api.MessageMediaPhoto) {
    await sendPhotoToTargets(client, msg);
    console.log(`Forwarded photo ${msg.id}`);
    return;
  }

  if (msg.media instanceof Api.MessageMediaDocument) {
    await sendDocumentToTargets(client, msg, maxFileBytes);
    console.log(`Forwarded document/media ${msg.id}`);
    return;
  }

  console.log(
    `Other media type: ${msg.media.className || msg.media.constructor?.name}`
  );

  await sendOtherMediaToTargets(client, msg);
  console.log(`Forwarded other media ${msg.id}`);
}

module.exports = { handleMessage };
