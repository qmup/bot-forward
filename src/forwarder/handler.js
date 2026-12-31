const { Api } = require("telegram");
const { CustomFile } = require("telegram/client/uploads");
const { TARGETS } = require("../config");
const {
  HAS_RATING_SYMBOL_RE,
  findUnparsedStarredLines,
} = require("../picks/parser");
const { recordParsedEvents, recordUnparsedMessage } = require("../picks/store");
const {
  getText,
  getDocumentSize,
  messageLink,
  getDocumentFileName,
  getDocumentInfo,
  downloadMediaBuffer,
} = require("./media");
const {
  defaultReplyStore,
  resolveReplyToByTarget,
} = require("./reply-map");

const UPLOAD_WORKERS = 4;

function isReplyTargetError(err) {
  const msg = String(err?.errorMessage || err?.message || err || "");
  return /REPLY|MESSAGE_ID_INVALID/i.test(msg);
}

async function sendToAllTargets(sendFn, replyToByTarget = {}) {
  const sentIds = {};
  if (!TARGETS.length) return sentIds;

  await Promise.all(
    TARGETS.map(async (target) => {
      const targetKey = String(target);
      const replyTo = replyToByTarget?.[targetKey] || undefined;
      let sent;
      try {
        sent = await sendFn(target, replyTo);
      } catch (err) {
        if (replyTo) {
          console.warn(
            `Reply to ${replyTo} in ${target} failed (${err?.message || err}), sending without replyTo`
          );
          sent = await sendFn(target, undefined);
        } else {
          throw err;
        }
      }
      if (sent?.id) sentIds[targetKey] = sent.id;
    })
  );

  return sentIds;
}

async function sendFileToTargets(
  client,
  fileName,
  buffer,
  options,
  replyToByTarget = {}
) {
  const sentIds = {};
  if (!TARGETS.length) return sentIds;

  const uploadDirect = async (target, replyTo) => {
    const file = new CustomFile(fileName, buffer.length, "", buffer);
    return client.sendFile(target, {
      ...options,
      file,
      replyTo,
      workers: UPLOAD_WORKERS,
    });
  };

  const [firstTarget, ...restTargets] = TARGETS;
  const firstKey = String(firstTarget);
  const firstReplyTo = replyToByTarget?.[firstKey] || undefined;
  let firstSent;
  try {
    firstSent = await uploadDirect(firstTarget, firstReplyTo);
  } catch (err) {
    if (firstReplyTo) {
      console.warn(
        `Reply to ${firstReplyTo} in ${firstTarget} failed (${err?.message || err}), sending without replyTo`
      );
      firstSent = await uploadDirect(firstTarget, undefined);
    } else {
      throw err;
    }
  }

  if (firstSent?.id) {
    sentIds[firstKey] = firstSent.id;
  }

  if (!restTargets.length) {
    return sentIds;
  }

  const reusableMedia = firstSent?.media;
  await Promise.all(
    restTargets.map(async (target) => {
      const targetKey = String(target);
      let activeReplyTo = replyToByTarget?.[targetKey] || undefined;
      let sent = null;

      if (reusableMedia) {
        try {
          sent = await client.sendFile(target, {
            ...options,
            file: reusableMedia,
            replyTo: activeReplyTo,
          });
        } catch (err) {
          if (activeReplyTo && isReplyTargetError(err)) {
            console.warn(
              `Reply to ${activeReplyTo} in ${target} failed (${err?.message || err}), retrying without replyTo`
            );
            activeReplyTo = undefined;
            try {
              sent = await client.sendFile(target, {
                ...options,
                file: reusableMedia,
              });
            } catch (retryErr) {
              console.warn(
                `Reusing uploaded media for target ${target} failed (${retryErr?.message || retryErr}), uploading directly`
              );
            }
          } else {
            console.warn(
              `Reusing uploaded media for target ${target} failed (${err?.message || err}), uploading directly`
            );
          }
        }
      }

      if (!sent) {
        try {
          sent = await uploadDirect(target, activeReplyTo);
        } catch (err) {
          if (activeReplyTo) {
            console.warn(
              `Reply to ${activeReplyTo} in ${target} failed (${err?.message || err}), sending without replyTo`
            );
            sent = await uploadDirect(target, undefined);
          } else {
            throw err;
          }
        }
      }

      if (sent?.id) sentIds[targetKey] = sent.id;
    })
  );

  return sentIds;
}

async function sendTextMessageToTargets(
  client,
  msg,
  linkPreview,
  replyToByTarget
) {
  const text = getText(msg);
  if (!text) return {};

  return sendToAllTargets(
    (target, replyTo) =>
      client.sendMessage(target, {
        message: text,
        formattingEntities: msg.entities || undefined,
        linkPreview,
        replyTo,
      }),
    replyToByTarget
  );
}

async function sendPhotoToTargets(client, msg, replyToByTarget) {
  if (!TARGETS.length) return {};
  const text = getText(msg);

  console.log(`Downloading photo ${msg.id}...`);

  const buffer = await downloadMediaBuffer(client, msg);
  const fileName = `photo_${msg.id}.jpg`;

  console.log(`Photo downloaded: ${fileName} - ${buffer.length} bytes`);

  return sendFileToTargets(
    client,
    fileName,
    buffer,
    {
      caption: text,
      formattingEntities: msg.entities || undefined,
      forceDocument: false,
    },
    replyToByTarget
  );
}

async function sendOversizeNoticeToTargets(client, msg, size, replyToByTarget) {
  const text = getText(msg);
  const sizeMb = (size / 1024 / 1024).toFixed(1);
  const notice = `📎 File lớn (${sizeMb} MB), xem trong nhóm gốc: ${messageLink(msg.chatId, msg.id)}`;
  const message = text ? `${text}\n\n${notice}` : notice;
  const formattingEntities = text ? msg.entities || undefined : undefined;

  return sendToAllTargets(
    (target, replyTo) =>
      client.sendMessage(target, {
        message,
        formattingEntities,
        linkPreview: false,
        replyTo,
      }),
    replyToByTarget
  );
}

async function sendDocumentToTargets(client, msg, maxFileBytes, replyToByTarget) {
  if (!TARGETS.length) return {};
  const text = getText(msg);
  const document = msg.media.document;

  if (!document || !(document instanceof Api.Document)) {
    throw new Error(`Invalid document in message ${msg.id}`);
  }

  const size = getDocumentSize(document);

  if (size > maxFileBytes) {
    console.log(`Document ${msg.id} is ${size} bytes, sending link instead`);
    return sendOversizeNoticeToTargets(client, msg, size, replyToByTarget);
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

  return sendFileToTargets(
    client,
    fileName,
    buffer,
    {
      caption: text,
      formattingEntities: msg.entities || undefined,
      forceDocument: shouldForceDocument,
      attributes: document.attributes || undefined,
      voiceNote: info.isVoice,
      videoNote: info.isVideoNote,
      supportsStreaming:
        info.isVideo &&
        (info.supportsStreaming || document.mimeType === "video/mp4"),
    },
    replyToByTarget
  );
}

async function sendOtherMediaToTargets(client, msg, replyToByTarget) {
  return sendToAllTargets(
    (target, replyTo) =>
      client.sendMessage(target, {
        message: msg,
        replyTo,
      }),
    replyToByTarget
  );
}

async function capturePicksFromMessage(msg, text, forwardedMessageIds = {}) {
  if (!text || !HAS_RATING_SYMBOL_RE.test(text)) return;
  try {
    const dateIso = msg.date
      ? new Date(msg.date * 1000).toISOString()
      : new Date().toISOString();
    const parsed = findUnparsedStarredLines({
      id: msg.id,
      date: dateIso,
      text,
    });

    const tasks = [];
    if (parsed.picks.length || parsed.upgrades.length) {
      if (Object.keys(forwardedMessageIds).length) {
        for (const pick of parsed.picks) {
          pick.forwardedMessageIds = { ...forwardedMessageIds };
        }
      }
      tasks.push(
        recordParsedEvents(parsed).then((res) => {
          console.log(
            `Captured picks from msg ${msg.id}: +${res.added} pick(s), ${res.upgraded} upgrade(s)`
          );
        })
      );
    }
    if (parsed.unparsedLines.length) {
      tasks.push(
        recordUnparsedMessage({
          id: msg.id,
          date: dateIso,
          text,
          unparsedLines: parsed.unparsedLines,
          forwardedMessageIds: { ...forwardedMessageIds },
        }).then(() => {
          console.log(
            `Recorded ${parsed.unparsedLines.length} unparsed starred line(s) from msg ${msg.id}`
          );
        })
      );
    }
    if (tasks.length) {
      await Promise.all(tasks);
    }
  } catch (err) {
    console.error(`Pick capture failed for msg ${msg.id}:`, err?.message || err);
  }
}

async function handleMessage(
  client,
  msg,
  {
    maxFileBytes = Infinity,
    replyStore = defaultReplyStore,
    lookupPicksStore,
  } = {}
) {
  if (!msg) return;

  const text = getText(msg);

  console.log("\n================================");
  console.log(`Received message ${msg.id}`);
  console.log({
    text: text.length > 100 ? `${text.substring(0, 100)}...` : text,
    media: msg.media?.className || msg.media?.constructor?.name || null,
    replyToMsgId: msg.replyTo?.replyToMsgId ?? msg.replyToMsgId ?? null,
  });

  if (!msg.media && !text) {
    console.log("Empty text message, skipped");
    return;
  }

  const { sourceReplyId, replyToByTarget } = await resolveReplyToByTarget(
    client,
    msg,
    {
      replyStore,
      ...(lookupPicksStore !== undefined ? { lookupPicksStore } : {}),
    }
  );

  if (sourceReplyId) {
    console.log(
      `Resolved reply target(s) for source msg ${sourceReplyId}:`,
      replyToByTarget
    );
  }

  let sentIds = {};

  if (!msg.media) {
    sentIds = await sendTextMessageToTargets(
      client,
      msg,
      false,
      replyToByTarget
    );
    console.log(`Forwarded text message ${msg.id}`);
  } else if (msg.media instanceof Api.MessageMediaWebPage) {
    sentIds = await sendTextMessageToTargets(
      client,
      msg,
      true,
      replyToByTarget
    );
    console.log(`Forwarded web preview message ${msg.id}`);
  } else if (msg.media instanceof Api.MessageMediaPhoto) {
    sentIds = await sendPhotoToTargets(client, msg, replyToByTarget);
    console.log(`Forwarded photo ${msg.id}`);
  } else if (msg.media instanceof Api.MessageMediaDocument) {
    sentIds = await sendDocumentToTargets(
      client,
      msg,
      maxFileBytes,
      replyToByTarget
    );
    console.log(`Forwarded document/media ${msg.id}`);
  } else {
    console.log(
      `Other media type: ${msg.media.className || msg.media.constructor?.name}`
    );

    sentIds = await sendOtherMediaToTargets(client, msg, replyToByTarget);
    console.log(`Forwarded other media ${msg.id}`);
  }

  const postTasks = [capturePicksFromMessage(msg, text, sentIds)];
  if (msg.id && replyStore && Object.keys(sentIds).length > 0) {
    postTasks.push(replyStore.set(msg.id, sentIds));
  }
  await Promise.all(postTasks);
}

module.exports = { handleMessage };
