import { timingSafeEqual } from "node:crypto";

import { calculateRevenue } from "@pasarai/finance";

import { InMemoryLedgerStore, createPasarAiService } from "./backend/index.js";
import {
  createInMemoryEvidenceStore,
  createInMemoryIngestionStore,
  createTelegramIngestion,
} from "./index.js";
import { createOpenAiTelegramInterpreter } from "./providers/openai-telegram-interpreter.js";

const timeZone = "Asia/Kuala_Lumpur";
const products = [{
  id: "p_nlb_001",
  name: "Nasi Lemak Biasa",
  aliases: ["nasi lemak", "椰浆饭", "椰漿飯", "椰奶饭", "椰奶飯"],
}];
const sessionIdleMs = 30 * 60 * 1000;
const maximumSessions = 64;
const maximumUpdates = 128;
const maximumTextLength = 1000;
const maximumVoiceDuration = 60;
const maximumVoiceBytes = 2 * 1024 * 1024;
const rateWindowMs = 60_000;
const requestsPerChatPerMinute = 20;
const requestsPerServicePerMinute = 72;

function sessionReplies(voiceEnabled, usesOpenAi) {
  const minutes = sessionIdleMs / 60_000;
  const processing = {
    en: voiceEnabled ? "OpenAI processes your messages and voice notes." : "OpenAI processes your messages.",
    ms: voiceEnabled ? "OpenAI memproses mesej dan nota suara." : "OpenAI memproses mesej.",
    zh: voiceEnabled ? "文字和语音会交给 OpenAI 处理。" : "文字会交给 OpenAI 处理。",
  };
  return {
    en: {
      start: "Hey 👋 How’s business today? Want to log a sale or check your numbers?"
        + "\n\nRecords here are temporary." + (usesOpenAi ? " I use OpenAI." : "") + " /privacy",
      greeting: "Hey 👋 How’s business today?",
      thanks: "Anytime 😊",
      available: "Yep, I’m here! What’s up?",
      heard: "Yep, I got your voice note loud and clear 👋",
      help: (voiceEnabled ? "Try saying or typing" : "Try typing")
        + " “Sold 10 packs of Nasi Lemak Biasa at RM5 each.” I’ll check with you before I save it.\n\nOr ask me “How much did I make today?”",
      privacy: (usesOpenAi ? processing.en + " " : "")
        + (voiceEnabled ? "You can send up to 60 seconds of audio (2 MB) in English, Malay or Mandarin. " : "Voice notes are off. ")
        + `Each session starts empty. I lose the records after ${minutes} minutes without a message or if I restart. The limit is ${maximumUpdates} messages per session.`,
      no_sale: "Got it. I’ll leave your sales as they are.",
      missing_details: "I didn’t quite catch that. Could you say it another way?",
      missing_price: "How much was each pack? Send the sale again with the price per pack so I can log it.",
      missing_quantity: "How many packs did you sell? Send the sale again with that number so I can log it.",
      unknown_sale: "Which sale did you mean? If it’s the latest one, just say “fix my last sale” and tell me what to change.",
      unsupported: "I can’t do that yet. Want a hand with your sales or pricing?",
      provider_unavailable: "I’m having trouble checking that. Can you try again in a moment?",
    },
    ms: {
      start: "Hai 👋 Macam mana jualan hari ni? Nak catat jualan atau semak jumlahnya?"
        + "\n\nRekod di sini sementara saja." + (usesOpenAi ? " Saya guna OpenAI." : "") + " /privacy ms",
      greeting: "Hai 👋 Macam mana jualan hari ni?",
      thanks: "Sama-sama 😊",
      available: "Ya, saya ada! Nak tanya apa?",
      heard: "Ya, jelas suara awak 👋",
      help: (voiceEnabled ? "Cuba cakap atau taip" : "Cuba taip")
        + " “Saya jual 10 bungkus nasi lemak biasa, RM5 sebungkus.” Saya akan tanya dulu sebelum simpan.\n\nBoleh juga tanya “Berapa jualan hari ni?”",
      privacy: (usesOpenAi ? processing.ms + " " : "")
        + (voiceEnabled ? "Nota suara boleh sampai 60 saat (2 MB) dalam bahasa Melayu, Inggeris atau Mandarin. " : "Nota suara dimatikan. ")
        + `Setiap sesi bermula tanpa rekod. Rekod dipadam selepas ${minutes} minit tanpa mesej atau bila sistem dimulakan semula. Hadnya ${maximumUpdates} mesej setiap sesi.`,
      no_sale: "Baik, saya tak tambah apa-apa pada rekod jualan.",
      missing_details: "Saya kurang faham tadi. Boleh cuba cakap cara lain?",
      missing_price: "Berapa harga sebungkus? Hantar semula butiran jualan tadi sekali dengan harga tu ya.",
      missing_quantity: "Berapa bungkus yang terjual? Hantar semula butiran jualan tadi sekali dengan jumlah tu ya.",
      unknown_sale: "Jualan yang mana satu? Kalau yang terbaru, sebut “betulkan jualan terakhir” dan beritahu apa yang nak diubah.",
      unsupported: "Yang tu saya belum boleh buat. Nak saya bantu semak jualan atau harga?",
      provider_unavailable: "Saya tak dapat semak sekarang. Boleh cuba lagi sekejap nanti?",
    },
    zh: {
      start: "嗨 👋 今天生意怎么样？想记一笔，还是看看今天卖了多少？"
        + "\n\n这里的记录只会暂时保留。" + (usesOpenAi ? "我会用到 OpenAI。" : "") + " /privacy zh",
      greeting: "嗨 👋 今天生意怎么样？",
      thanks: "不客气 😊",
      available: "在呢！想问什么？",
      heard: "听得很清楚 👋",
      help: (voiceEnabled ? "你可以发语音或打字" : "你可以打字")
        + "说「我卖了10包普通椰浆饭，每包5令吉。」我会先跟你确认再记账。\n\n也可以问我「今天卖了多少钱？」",
      privacy: (usesOpenAi ? processing.zh : "")
        + (voiceEnabled ? "可以用华语、马来语或英语发语音，最长60秒，最大2 MB。" : "目前没开通语音。")
        + `每次聊天都从空账本开始。${minutes}分钟没有新消息或服务重启后，记录就会清空。每次最多${maximumUpdates}条消息。`,
      no_sale: "好，那我就不加这笔了。",
      missing_details: "刚才那句我没太明白，能换个说法吗？",
      missing_price: "一包卖多少钱？把单价和刚才那笔销售一起再发一次吧。",
      missing_quantity: "卖了几包呀？把数量和刚才那笔销售一起再发一次吧。",
      unknown_sale: "你想改哪一笔？如果是刚记的那笔，可以说「修改上一笔销售」，再告诉我要改什么。",
      unsupported: "这个我还帮不上忙。要不要一起看看销量或定价？",
      provider_unavailable: "我这边暂时查不了，等一下再试试好吗？",
    },
  };
}

function createSessionIngestion({
  chatId, webhookSecret, telegramClient, transcriber, messageInterpreter, unitCostRm, now,
}) {
  const merchantId = `telegram_${chatId}`;
  const productId = products[0].id;
  const store = new InMemoryLedgerStore({
    merchantTimeZones: { [merchantId]: timeZone },
    productProfiles: unitCostRm === undefined ? [] : [{
      merchantId,
      productId,
      timeZone,
      effectiveAt: new Date(now()).toISOString(),
      baselineUnitCogsRm: unitCostRm,
      currentUnitCogsRm: unitCostRm,
    }],
  });
  const ledgerService = createPasarAiService({ store });
  const service = {
    ...ledgerService,
    async recordProductUnitCost(request, { idempotencyKey }) {
      if (request.product_id !== productId || request.merchant_id !== merchantId
        || !/^(?:\d{1,5})(?:\.\d{1,2})?$/u.test(request.unit_cost_rm)
        || Number(request.unit_cost_rm) <= 0 || Number(request.unit_cost_rm) > 10_000) {
        return { state: "rejected" };
      }
      const result = await store.runIdempotent({
        merchantId,
        endpointId: "product-unit-cost.set",
        key: idempotencyKey,
        fingerprint: JSON.stringify(request),
        execute: async () => {
          store.setProductUnitCost({
            merchantId, productId,
            unitCostRm: Number(request.unit_cost_rm).toFixed(2),
            effectiveAt: request.occurred_at,
          });
          return { state: "committed" };
        },
      });
      return result.conflict ? { state: "rejected" } : result.response;
    },
    async simulatePrice(request) {
      const profile = await store.getProductProfile(productId, {
        asOfDate: request.as_of, merchantId,
      });
      if (profile) return {
        ...await ledgerService.simulatePrice(request),
        configured_unit_cost_rm: Number(profile.currentUnitCogsRm).toFixed(2),
      };
      return {
        revenue_rm: calculateRevenue([{
          quantity: request.quantity,
          unitPriceRm: request.proposed_unit_price_rm,
        }]),
        cost_profile_missing: true,
      };
    },
  };

  return createTelegramIngestion({
    webhookSecret,
    eventStore: createInMemoryIngestionStore({ now }),
    evidenceStore: createInMemoryEvidenceStore(),
    telegramClient,
    transcriber,
    messageInterpreter,
    service,
    merchantResolver: () => merchantId,
    defaultBusinessDate: null,
    timeZone,
    now,
  });
}

function sanitizedMessage(message, chatId) {
  return {
    chat: { id: chatId, type: "private" },
    ...(Number.isSafeInteger(message.date) && message.date >= 0
      && message.date < 253402300800 ? { date: message.date } : {}),
    ...(Number.isSafeInteger(message.message_id) && message.message_id > 0
      ? { message_id: message.message_id } : {}),
  };
}

function validVoice(voice) {
  return /^[A-Za-z0-9_-]{10,512}$/u.test(voice?.file_id ?? "")
    && Number.isSafeInteger(voice.duration) && voice.duration >= 0 && voice.duration <= maximumVoiceDuration
    && (voice.file_size === undefined || (Number.isSafeInteger(voice.file_size)
      && voice.file_size > 0 && voice.file_size <= maximumVoiceBytes));
}

export function createTelegramDemo({
  webhookSecret,
  telegramClient,
  transcriber,
  apiKey,
  routingModel,
  unitCostRm,
  fetchImpl = fetch,
  allowedChatId,
  now = () => Date.now(),
}) {
  const secret = Buffer.from(webhookSecret);
  const sessions = new Map();
  const replies = sessionReplies(Boolean(transcriber), Boolean(apiKey?.trim() || transcriber));
  const messageInterpreter = createOpenAiTelegramInterpreter({
    apiKey, model: routingModel, products, timeZone, replies, fetchImpl,
  });
  let serviceRate = { startedAt: now(), count: 0 };

  function acceptsSecret(header) {
    if (typeof header !== "string") return false;
    const supplied = Buffer.from(header);
    return supplied.length === secret.length && timingSafeEqual(supplied, secret);
  }

  async function notice(chatId, messageId, text, state) {
    try {
      await telegramClient.sendMessage({ chatId, text, replyToMessageId: messageId });
      return { status: 202, state };
    } catch {
      return { status: 503, state: "unavailable" };
    }
  }

  return {
    acceptsSecret,
    async handleUpdate(headers, body) {
      if (!acceptsSecret(headers["x-telegram-bot-api-secret-token"])) {
        return { status: 401, state: "unauthorized" };
      }
      const updateId = body?.update_id;
      const message = body?.message;
      const chatId = message?.chat?.id;
      if (!Number.isSafeInteger(updateId) || updateId < 0) {
        return { status: 400, state: "invalid_update" };
      }
      if (message?.chat?.type !== "private" || message.from?.is_bot
        || !Number.isSafeInteger(chatId) || chatId <= 0
        || message.from?.id !== chatId
        || (allowedChatId && String(chatId) !== allowedChatId)) {
        return { status: 200, state: "ignored" };
      }

      const time = now();
      for (const [key, session] of sessions) {
        if (!session.busy && time - session.lastUsed >= sessionIdleMs) sessions.delete(key);
      }
      let session = sessions.get(chatId);
      if (!session) {
        if (sessions.size >= maximumSessions) {
          return { status: 200, state: "capacity_reached" };
        }
        session = { busy: false, lastUsed: time, updates: new Map(), rate: { startedAt: time, count: 0 } };
        sessions.set(chatId, session);
      }
      if (session.updates.get(updateId) === true) return { status: 200, state: "duplicate" };
      if (session.busy) return { status: 503, state: "busy" };
      const incoming = sanitizedMessage(message, chatId);
      if (session.updates.size >= maximumUpdates && !session.updates.has(updateId)) {
        if (session.limitNoticeSent) return { status: 200, state: "session_limit" };
        session.limitNoticeSent = true;
        return notice(chatId, incoming.message_id, "This chat session reached its message limit. It opens a new empty ledger after 30 minutes of inactivity.", "session_limit");
      }

      if (time - session.rate.startedAt >= rateWindowMs) session.rate = { startedAt: time, count: 0 };
      if (time - serviceRate.startedAt >= rateWindowMs) serviceRate = { startedAt: time, count: 0 };
      if (session.rate.count >= requestsPerChatPerMinute || serviceRate.count >= requestsPerServicePerMinute) {
        if (session.rateNotifiedAt !== undefined && time - session.rateNotifiedAt < rateWindowMs) {
          return { status: 200, state: "rate_limited" };
        }
        session.rateNotifiedAt = time;
        return notice(chatId, incoming.message_id, "Give me a minute to catch up, then try again.", "rate_limited");
      }

      session.rate.count += 1;
      serviceRate.count += 1;
      session.busy = true;
      session.updates.set(updateId, false);
      try {
        let result;
        if (message.voice && (!transcriber || !validVoice(message.voice))) {
          const warning = transcriber
            ? "Please send a voice note up to 60 seconds and 2 MB. / Sila hantar nota suara sehingga 60 saat dan 2 MB. / 请发送不超过 60 秒和 2 MB 的语音。"
            : "Voice notes are temporarily unavailable. Please type your request. / Sila taip permintaan anda. / 请发送文字消息。";
          result = await notice(chatId, incoming.message_id, warning, "voice_unavailable");
        } else {
          const rawText = typeof message.text === "string" ? message.text.trim() : "";
          const input = message.voice
            ? { voice: { file_id: message.voice.file_id } }
            : { text: rawText && rawText.length <= maximumTextLength ? rawText : "/help" };
          session.ingestion ??= createSessionIngestion({
            chatId, webhookSecret, telegramClient, transcriber, messageInterpreter, unitCostRm, now,
          });
          const { status, body: response } = await session.ingestion.handleWebhook({
            headers, body: { update_id: updateId, message: { ...incoming, ...input } },
          });
          result = { status, state: response.state };
        }
        session.updates.set(updateId, result.status < 500);
        return result;
      } finally {
        session.lastUsed = now();
        session.busy = false;
      }
    },
  };
}
