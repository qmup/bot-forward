const { Api } = require("telegram");
const { CustomFile } = require("telegram/client/uploads");
const { TARGETS } = require("../config");
const { findUnparsedStarredLines } = require("../picks/parser");
const { recordParsedEvents, recordUnparsedMessage } = require("../picks/store");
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
  const sentIds = {};

  if (!text) {
    return sentIds;
  }

  for (const target of TARGETS) {
    const sent = await client.sendMessage(target, {
      message: text,
      formattingEntities: msg.entities || undefined,
      linkPreview,
    });
    if (sent?.id) sentIds[String(target)] = sent.id;
  }

  return sentIds;
}

async function sendPhotoToTargets(client, msg) {
  const text = getText(msg);
  const sentIds = {};

  console.log(`Downloading photo ${msg.id}...`);

  const buffer = await downloadMediaBuffer(client, msg);
  const fileName = `photo_${msg.id}.jpg`;

  console.log(`Photo downloaded: ${fileName} - ${buffer.length} bytes`);

  for (const target of TARGETS) {
    const file = new CustomFile(fileName, buffer.length, "", buffer);

    const sent = await client.sendFile(target, {
      file,
      caption: text,
      formattingEntities: msg.entities || undefined,
      forceDocument: false,
    });
    if (sent?.id) sentIds[String(target)] = sent.id;
  }

  return sentIds;
}

async function sendOversizeNoticeToTargets(client, msg, size) {
  const text = getText(msg);
  const sentIds = {};
  const sizeMb = (size / 1024 / 1024).toFixed(1);
  const notice = `📎 File lớn (${sizeMb} MB), xem trong nhóm gốc: ${messageLink(msg.chatId, msg.id)}`;

  for (const target of TARGETS) {
    const sent = await client.sendMessage(target, {
      message: text ? `${text}\n\n${notice}` : notice,
      formattingEntities: text ? msg.entities || undefined : undefined,
      linkPreview: false,
    });
    if (sent?.id) sentIds[String(target)] = sent.id;
  }

  return sentIds;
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
    return sendOversizeNoticeToTargets(client, msg, size);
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

  const sentIds = {};

  for (const target of TARGETS) {
    const file = new CustomFile(fileName, buffer.length, "", buffer);

    const sent = await client.sendFile(target, {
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
    if (sent?.id) sentIds[String(target)] = sent.id;
  }

  return sentIds;
}

async function sendOtherMediaToTargets(client, msg) {
  const sentIds = {};
  for (const target of TARGETS) {
    const sent = await client.sendMessage(target, {
      message: msg,
    });
    if (sent?.id) sentIds[String(target)] = sent.id;
  }
  return sentIds;
}

async function capturePicksFromMessage(msg, text, forwardedMessageIds = {}) {
  if (!text) return;
  try {
    const dateIso = msg.date
      ? new Date(msg.date * 1000).toISOString()
      : new Date().toISOString();
    const parsed = findUnparsedStarredLines({
      id: msg.id,
      date: dateIso,
      text,
    });
    if (parsed.picks.length || parsed.upgrades.length) {
      if (Object.keys(forwardedMessageIds).length) {
        for (const pick of parsed.picks) {
          pick.forwardedMessageIds = { ...forwardedMessageIds };
        }
      }
      const res = await recordParsedEvents(parsed);
      console.log(
        `Captured picks from msg ${msg.id}: +${res.added} pick(s), ${res.upgraded} upgrade(s)`
      );
    }
    if (parsed.unparsedLines.length) {
      await recordUnparsedMessage({
        id: msg.id,
        date: dateIso,
        text,
        unparsedLines: parsed.unparsedLines,
        forwardedMessageIds: { ...forwardedMessageIds },
      });
      console.log(
        `Recorded ${parsed.unparsedLines.length} unparsed starred line(s) from msg ${msg.id}`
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

  let sentIds = {};

  if (!msg.media) {
    if (!text) {
      console.log("Empty text message, skipped");
      return;
    }

    sentIds = await sendTextMessageToTargets(client, msg, false);
    console.log(`Forwarded text message ${msg.id}`);
  } else if (msg.media instanceof Api.MessageMediaWebPage) {
    sentIds = await sendTextMessageToTargets(client, msg, true);
    console.log(`Forwarded web preview message ${msg.id}`);
  } else if (msg.media instanceof Api.MessageMediaPhoto) {
    sentIds = await sendPhotoToTargets(client, msg);
    console.log(`Forwarded photo ${msg.id}`);
  } else if (msg.media instanceof Api.MessageMediaDocument) {
    sentIds = await sendDocumentToTargets(client, msg, maxFileBytes);
    console.log(`Forwarded document/media ${msg.id}`);
  } else {
    console.log(
      `Other media type: ${msg.media.className || msg.media.constructor?.name}`
    );

    sentIds = await sendOtherMediaToTargets(client, msg);
    console.log(`Forwarded other media ${msg.id}`);
  }

  await capturePicksFromMessage(msg, text, sentIds);
}

module.exports = { handleMessage };
