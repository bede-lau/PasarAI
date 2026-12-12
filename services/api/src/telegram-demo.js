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

function sessionReplies(voiceEnabled) {
  return {
    en: {
      help: "PasarAI helps you record sales, set the cost per pack, correct recent entries, check daily results or trends, and try a price scenario. Tell me the quantity, the product (Nasi Lemak Biasa), and the price per item when recording a sale. Say or type Confirm to save a change. " + (voiceEnabled
        ? "You can type or send a voice note up to 60 seconds in English, Bahasa Melayu, or Mandarin. PasarAI sends voice notes and messages to OpenAI for processing. "
        : "Voice notes are currently unavailable. ") + "This private chat starts with an empty ledger and clears after 30 minutes of inactivity or a service restart. Up to 128 messages per session.",
      missing_details: "I couldn't identify the request or all the details. For a sale or a price scenario, give the product, quantity and price per item.",
      unknown_sale: "Which sale should I correct? Give me its date and the product, or say “last sale” if that is the one you mean.",
      unsupported: "I can record sales, correct recent entries, check daily results and trends, and try a price scenario.",
      provider_unavailable: "I couldn't process your request right now. Please try again shortly.",
    },
    ms: {
      help: "PasarAI boleh merekod jualan, menetapkan kos sebungkus, membetulkan rekod terkini, menyemak jualan harian dan trend, serta menguji harga. Untuk merekod jualan, nyatakan kuantiti, produk (Nasi Lemak Biasa), dan harga seunit. Sebut atau taip Sahkan untuk menyimpan perubahan. " + (voiceEnabled
        ? "Taip atau hantar nota suara sehingga 60 saat dalam Bahasa Melayu, bahasa Inggeris atau Mandarin. PasarAI menghantar nota suara dan mesej kepada OpenAI untuk diproses. "
        : "Nota suara tidak tersedia buat masa ini. ") + "Lejar perbualan peribadi ini bermula kosong dan dipadam selepas 30 minit tanpa aktiviti atau apabila perkhidmatan dimulakan semula. Maksimum 128 mesej setiap sesi.",
      missing_details: "Saya tidak dapat mengenal pasti permintaan atau butiran yang diperlukan. Untuk jualan atau simulasi harga, nyatakan produk, kuantiti dan harga seunit.",
      unknown_sale: "Jualan mana yang perlu saya betulkan? Beritahu saya tarikh dan produknya, atau sebut “jualan terakhir” jika itu yang dimaksudkan.",
      unsupported: "Saya boleh merekod jualan, membetulkan rekod terkini, menyemak jualan harian dan trend, serta menguji harga.",
      provider_unavailable: "Saya tidak dapat memproses permintaan anda sekarang. Cuba lagi sebentar nanti.",
    },
    zh: {
      help: "PasarAI 可以记录销售、设置单位成本、更正近期记录、查看每日营业额和趋势，以及模拟定价。记录销售时，请提供数量、商品（普通椰浆饭）和单价，再说或输入「确认」保存。" + (voiceEnabled
        ? "你可以用华语、马来语或英语发送文字或最长 60 秒的语音。PasarAI 会将语音和消息发送给 OpenAI 处理。"
        : "目前无法处理语音。") + "此私聊的账本起初为空，闲置 30 分钟或服务重启后会清空。每次会话最多 128 条消息。",
      missing_details: "我未能识别你的请求或所需信息。若要记录销售或模拟定价，请提供商品、数量和单价。",
      unknown_sale: "你想更正哪一笔销售？请提供日期和商品，或者说「上一笔销售」。",
      unsupported: "我可以记录销售、更正近期记录、查看每日营业额和趋势，以及模拟定价。",
      provider_unavailable: "我目前无法处理你的请求，请稍后再试。",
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
  const replies = sessionReplies(Boolean(transcriber));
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
        return notice(chatId, incoming.message_id, "PasarAI is receiving too many messages right now. Try again in a minute.", "rate_limited");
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
