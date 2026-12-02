import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  InMemoryLedgerStore,
  createPasarAiService,
} from "./backend/index.js";
import {
  createInMemoryEvidenceStore,
  createInMemoryIngestionStore,
  createTelegramIngestion,
} from "./index.js";
import { createMessageInterpreter } from "./providers/local-message-interpreter.js";

const snapshot = JSON.parse(readFileSync(
  new URL("../../../fixtures/demo/current-snapshot.json", import.meta.url),
  "utf8",
));
const { merchant_id: merchantId, timezone } = snapshot.merchant;
const { product_id: productId, name: productName } = snapshot.product;
const businessDate = snapshot.dashboard_date;
const sessionIdleMs = 30 * 60 * 1000;
const maximumSessions = 64;
const maximumUpdates = 64;
const maximumTextLength = 320;
const help = [
  `Try the sample day, ${businessDate}, for ${productName}.`,
  '• Send "How is the business today?"',
  '• Send "Sold 10 nasi lemak biasa at RM5.00", then "Confirm".',
  '• Send "Simulate 100 at RM5.50".',
  "",
  "Use text and sample data only. Each chat’s sample ledger resets after 30 minutes of inactivity or a service restart.",
].join("\n");

function messageInterpreter() {
  const local = createMessageInterpreter({ environment: {} });
  return {
    async interpret(input) {
      const simulation = /^simulate\s+([1-9]\d{0,3})\s+at\s+rm\s*(0|[1-9]\d{0,2})(?:\.(\d{1,2}))?\s*$/iu
        .exec(input.text.trim());
      if (simulation && Number(simulation[1]) <= 1000
        && Number(`${simulation[2]}.${simulation[3] ?? "0"}`) <= 100) {
        return {
          endpoint_id: "price-simulation.create",
          payload: {
            product_id: productId,
            as_of: businessDate,
            quantity: simulation[1],
            proposed_unit_price_rm:
              `${simulation[2]}.${(simulation[3] ?? "").padEnd(2, "0")}`,
            reply_language: "en",
          },
        };
      }

      const operation = await local.interpret(input);
      if (operation?.endpoint_id === "daily-summary.get"
        && (!operation.payload.product_id || operation.payload.product_id === productId)) {
        return operation;
      }
      const line = operation?.payload?.lines?.[0];
      if (operation?.endpoint_id === "sales.create"
        && operation.payload.lines.length === 1
        && line.product_id === productId
        && Number(line.quantity) <= 1000
        && Number(line.unit_price_rm) <= 100) {
        return operation;
      }
      return { endpoint_id: "agent.reply", payload: { text: help } };
    },
  };
}

async function createSessionIngestion({ webhookSecret, telegramClient, now }) {
  const store = new InMemoryLedgerStore({
    productProfiles: [{
      merchantId,
      productId,
      timeZone: timezone,
      baselineUnitCogsRm: snapshot.metrics.baseline_unit_cogs_rm,
      currentUnitCogsRm: snapshot.metrics.current_unit_cogs_rm,
    }],
  });
  const service = createPasarAiService({ store });
  const seeded = await service.recordSale({
    merchant_id: merchantId,
    occurred_at: snapshot.sale.occurred_at,
    source: "api",
    source_language: "en",
    lines: [{
      product_id: productId,
      quantity: snapshot.sale.quantity,
      unit_price_rm: snapshot.sale.unit_price_rm,
    }],
    evidence: { transcript: snapshot.sale.transcript },
  }, { idempotencyKey: "public-demo-seed" });
  if (seeded.state !== "committed") throw new Error("Demo seed failed");

  return createTelegramIngestion({
    webhookSecret,
    eventStore: createInMemoryIngestionStore({ now }),
    evidenceStore: createInMemoryEvidenceStore(),
    telegramClient: {
      sendMessage(message) {
        return telegramClient.sendMessage({
          ...message,
          text: `PasarAI · Synthetic demo\n\n${message.text}`,
        });
      },
    },
    messageInterpreter: messageInterpreter(),
    service,
    merchantResolver: () => merchantId,
    defaultBusinessDate: businessDate,
    timeZone: timezone,
    now,
  });
}

export function createTelegramDemo({
  webhookSecret,
  telegramClient,
  allowedChatId,
  now = () => Date.now(),
}) {
  const secret = Buffer.from(webhookSecret);
  const sessions = new Map();

  return {
    acceptsSecret(header) {
      if (typeof header !== "string") return false;
      const supplied = Buffer.from(header);
      return supplied.length === secret.length && timingSafeEqual(supplied, secret);
    },

    async handleUpdate(headers, body) {
      const message = body?.message;
      const chatId = message?.chat?.id;
      if (!Number.isSafeInteger(body?.update_id) || body.update_id < 0) {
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
        if (!session.busy && time - session.lastUsed >= sessionIdleMs) {
          sessions.delete(key);
        }
      }
      let session = sessions.get(chatId);
      if (!session) {
        if (sessions.size >= maximumSessions) {
          return { status: 200, state: "capacity_reached" };
        }
        session = { busy: false, lastUsed: time, updates: new Set() };
        sessions.set(chatId, session);
      }
      if (session.busy) return { status: 503, state: "busy" };
      if (session.updates.size >= maximumUpdates && !session.updates.has(body.update_id)) {
        return { status: 200, state: "session_limit" };
      }

      const rawText = typeof message.text === "string" ? message.text.trim() : "";
      const text = rawText && rawText.length <= maximumTextLength ? rawText : "/help";
      session.busy = true;
      session.updates.add(body.update_id);
      try {
        session.ingestion ??= await createSessionIngestion({
          webhookSecret, telegramClient, now,
        });
        const { status, body: result } = await session.ingestion.handleWebhook({
          headers,
          body: {
            update_id: body.update_id,
            message: {
              text,
              chat: { id: chatId, type: "private" },
              ...(Number.isSafeInteger(message.date) && message.date >= 0
                && message.date < 253402300800 ? { date: message.date } : {}),
              ...(Number.isSafeInteger(message.message_id) && message.message_id > 0
                ? { message_id: message.message_id }
                : {}),
            },
          },
        });
        return { status, state: result.state };
      } finally {
        session.lastUsed = now();
        session.busy = false;
      }
    },
  };
}
