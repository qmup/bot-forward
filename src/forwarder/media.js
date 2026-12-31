const { Api } = require("telegram");

const MIME_EXTENSIONS = Object.assign(Object.create(null), {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-matroska": ".mkv",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/ogg": ".ogg",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/flac": ".flac",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "application/x-rar-compressed": ".rar",
  "application/x-7z-compressed": ".7z",
  "application/json": ".json",
  "text/plain": ".txt",
});

function getText(msg) {
  return msg.message || msg.text || "";
}

function extensionFromMime(mimeType = "") {
  return MIME_EXTENSIONS[mimeType] || ".bin";
}

function getDocumentFileName(document, msgId) {
  const attributes = document.attributes || [];

  for (const attr of attributes) {
    if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
      return attr.fileName;
    }
  }

  return `file_${msgId}${extensionFromMime(document.mimeType)}`;
}

function getDocumentInfo(document) {
  const attributes = document.attributes || [];
  let isVideo = false;
  let isVideoNote = false;
  let supportsStreaming = false;
  let isAudio = false;
  let isVoice = false;
  let isAnimated = false;
  let isSticker = false;

  for (const attr of attributes) {
    if (attr instanceof Api.DocumentAttributeVideo) {
      isVideo = true;
      if (attr.roundMessage) isVideoNote = true;
      if (attr.supportsStreaming) supportsStreaming = true;
    } else if (attr instanceof Api.DocumentAttributeAudio) {
      isAudio = true;
      if (attr.voice) isVoice = true;
    } else if (attr instanceof Api.DocumentAttributeAnimated) {
      isAnimated = true;
    } else if (attr instanceof Api.DocumentAttributeSticker) {
      isSticker = true;
    }
  }

  return {
    isVideo,
    isVideoNote,
    supportsStreaming,
    isAudio,
    isVoice,
    isAnimated,
    isSticker,
  };
}

async function downloadMediaBuffer(client, msg) {
  const buffer = await client.downloadMedia(msg);

  if (!buffer) {
    throw new Error(`Unable to download media for message ${msg.id}`);
  }

  if (!Buffer.isBuffer(buffer)) {
    throw new Error(
      `downloadMedia did not return a Buffer for message ${msg.id}`
    );
  }

  return buffer;
}

function getDocumentSize(document) {
  return Number(document.size?.toString() ?? 0);
}

function messageLink(chatId, msgId) {
  const internalId = String(chatId).replace(/^-100/, "");
  return `https://t.me/c/${internalId}/${msgId}`;
}

module.exports = {
  getText,
  getDocumentSize,
  messageLink,
  getDocumentFileName,
  getDocumentInfo,
  downloadMediaBuffer,
};
