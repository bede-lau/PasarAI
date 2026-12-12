import { once } from "node:events";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

import { createOpenAiVoiceTranscriber } from "./providers/openai-voice-transcriber.js";
import { createTelegramBotClient } from "./providers/telegram-bot-client.js";
import { PayloadTooLargeError, requestBody } from "./server.js";
import { createTelegramDemo } from "./telegram-demo.js";

const webhookPath = "/webhooks/telegram";
const maximumBodyBytes = 16 * 1024;

function configuredWebhookUrl(environment) {
  const scheme = "https";
  const raw = environment.PASARAI_TELEGRAM_WEBHOOK_URL
    || (environment.RAILWAY_PUBLIC_DOMAIN
      && `${scheme}://${environment.RAILWAY_PUBLIC_DOMAIN}${webhookPath}`);
  if (!raw) return null;
  const url = URL.parse(raw);
  if (url?.protocol !== "https:" || url.pathname !== webhookPath
    || url.username || url.password || url.search || url.hash) return null;
  return url.href;
}

async function registerWebhook({ client, url, secretToken }) {
  const current = await client.getWebhookInfo();
  if (typeof current?.url !== "string") {
    throw new Error("Invalid webhook status");
  }
  if (current.url && current.url !== url) return { telegram: "webhook_conflict" };

  const bot = await client.getMe();
  if (bot?.is_bot !== true || typeof bot.username !== "string"
    || !/^[A-Za-z0-9_]{3,64}$/u.test(bot.username)) {
    throw new Error("Invalid Telegram bot identity");
  }
  if (await client.setWebhook({ url, secretToken }) !== true) {
    throw new Error("Telegram could not apply the webhook");
  }
  if ((await client.getWebhookInfo())?.url !== url) {
    throw new Error("Telegram could not confirm the webhook");
  }
  return { telegram: "registered", bot_username: bot.username };
}

function json(response, status, payload) {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

export async function startTelegramDemo({
  environment = process.env,
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  const token = environment.TELEGRAM_BOT_TOKEN?.trim();
  const secretToken = environment.TELEGRAM_WEBHOOK_SECRET;
  const url = configuredWebhookUrl(environment);
  const allowedChatId = environment.TELEGRAM_ALLOWED_CHAT_ID;
  const apiKey = environment.OPENAI_API_KEY?.trim();
  const unitCostRm = environment.PASARAI_TELEGRAM_UNIT_COST_RM?.trim() || undefined;
  const unitCostValid = unitCostRm === undefined || /^(?:0|[1-9]\d{0,3})(?:\.\d{1,2})?$/u.test(unitCostRm);
  const transcriber = createOpenAiVoiceTranscriber({
    apiKey,
    model: environment.PASARAI_OPENAI_TRANSCRIPTION_MODEL?.trim() || undefined,
    fetchImpl,
  });
  const configured = token && /^\d{5,19}:[A-Za-z0-9_-]{20,}$/u.test(token)
    && /^[A-Za-z0-9_-]{24,256}$/u.test(secretToken ?? "")
    && (!allowedChatId || /^[1-9]\d{0,15}$/u.test(allowedChatId))
    && unitCostValid && url;
  const client = configured ? createTelegramBotClient({
    botToken: token,
    fetchImpl,
    timeoutMs: 5_000,
    maximumDownloadBytes: 2 * 1024 * 1024,
  }) : null;
  const demo = client ? createTelegramDemo({
    webhookSecret: secretToken,
    telegramClient: client,
    allowedChatId,
    transcriber,
    apiKey,
    routingModel: environment.PASARAI_OPENAI_ROUTING_MODEL?.trim() || undefined,
    unitCostRm,
    fetchImpl,
  }) : null;
  let readiness = { telegram: !token ? "awaiting_token"
    : configured ? "registering" : "invalid_configuration" };

  const server = createServer(
    { headersTimeout: 10_000, requestTimeout: 15_000 },
    async (request, response) => {
      if (request.method === "GET" && request.url === "/healthz") {
        return json(response, 200, {
          status: "ok",
          ...readiness,
          voice: configured && transcriber ? "configured" : "unavailable",
        });
      }
      try {
        if (request.method !== "POST" || request.url !== webhookPath) {
          request.resume();
          return json(response, 404, { state: "not_found" });
        }
        if (readiness.telegram !== "registered") {
          request.resume();
          return json(response, 503, { state: "unavailable" });
        }
        if (!demo.acceptsSecret(request.headers["x-telegram-bot-api-secret-token"])) {
          request.resume();
          return json(response, 401, { state: "unauthorized" });
        }
        let body;
        try {
          body = JSON.parse((await requestBody(request, maximumBodyBytes)).toString("utf8"));
        } catch (error) {
          if (error instanceof PayloadTooLargeError) {
            request.resume();
            return json(response, 413, { state: "payload_too_large" });
          }
          return json(response, 400, { state: "invalid_json" });
        }
        const result = await demo.handleUpdate(request.headers, body);
        return json(response, result.status, { state: result.state });
      } catch {
        return json(response, 503, { state: "unavailable" });
      }
    },
  );
  server.listen(Number(environment.PORT ?? 3001), "0.0.0.0");
  await once(server, "listening");

  const registration = (async () => {
    if (client) {
      try {
        readiness = await registerWebhook({ client, url, secretToken });
      } catch {
        readiness = { telegram: "registration_failed" };
      }
    }
    log(`PasarAI Telegram: ${readiness.telegram}`);
    return readiness;
  })();
  return { server, registration };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await startTelegramDemo();
  } catch {
    console.error("PasarAI Telegram could not start");
    process.exitCode = 1;
  }
}
