import assert from "node:assert/strict";
import { test } from "node:test";

import { startTelegramDemo } from "../src/telegram-demo-server.js";

const webhookSecret = "s".repeat(32);
const botToken = ["12345678", "A".repeat(32)].join(":");
const expectedUrl = "https://demo.test/webhooks/telegram";

async function sandbox(t, options = {}) {
  let existingUrl = options.existingUrl ?? "";
  const calls = [];
  const messages = [];
  const logs = [];
  const { server, registration } = await startTelegramDemo({
    environment: {
      PORT: "0",
      RAILWAY_PUBLIC_DOMAIN: "demo.test",
      TELEGRAM_BOT_TOKEN: options.noToken ? "" : botToken,
      TELEGRAM_WEBHOOK_SECRET: webhookSecret,
    },
    log: (message) => logs.push(message),
    async fetchImpl(url, init) {
      const method = new URL(url).pathname.split("/").at(-1);
      const body = JSON.parse(init.body);
      calls.push(method);
      assert.equal(init.method, "POST");
      if (options.rejectCredentials) return Response.json({ ok: false }, { status: 401 });
      let result;
      switch (method) {
        case "getWebhookInfo":
          result = { url: existingUrl };
          break;
        case "getMe":
          result = { is_bot: true, username: "PasarSampleBot" };
          break;
        case "setWebhook":
          assert.deepEqual(body, {
            url: expectedUrl,
            secret_token: webhookSecret,
            allowed_updates: ["message"],
            max_connections: 4,
            drop_pending_updates: false,
          });
          existingUrl = body.url;
          result = true;
          break;
        case "sendMessage":
          if (options.shouldFailReply?.(body)) {
            return Response.json({ ok: false }, { status: 500 });
          }
          messages.push(body);
          result = { message_id: messages.length };
          break;
        default:
          assert.fail(`Unexpected Bot API method ${method}`);
      }
      return Response.json({ ok: true, result });
    },
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = new URL("http://127.0.0.1/");
  address.port = server.address().port;
  const origin = address.origin;
  async function send(body, secret = webhookSecret) {
    return fetch(`${origin}/webhooks/telegram`, {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": secret },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }
  return { origin, calls, messages, logs, send, readiness: await registration };
}

function update(updateId, chatId, text, type = "private") {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1_800_000_000,
      chat: { id: chatId, type },
      from: { id: chatId, is_bot: false },
      text,
    },
  };
}

test("registers a fresh bot then runs the isolated text flow end to end", async (t) => {
  const app = await sandbox(t);
  assert.deepEqual(app.calls, ["getWebhookInfo", "getMe", "setWebhook", "getWebhookInfo"]);
  assert.deepEqual(app.readiness, { telegram: "registered", bot_username: "PasarSampleBot" });
  const health = await fetch(`${app.origin}/healthz`);
  assert.deepEqual(await health.json(), { status: "ok", ...app.readiness });

  assert.equal((await app.send("unparsed", "wrong")).status, 401);
  assert.equal((await app.send("x".repeat(17 * 1024))).status, 413);
  assert.equal((await app.send(update(1, 51, "/start", "group"))).status, 200);
  assert.deepEqual(app.messages, []);
  assert.equal((await fetch(`${app.origin}/api/v1/summary/daily`)).status, 404);

  async function reply(id, chat, text) {
    const response = await app.send(update(id, chat, text));
    assert.equal(response.status, 202, `${text}: ${await response.text()}`);
    const message = app.messages.at(-1);
    assert.equal(message.chat_id, chat);
    assert.equal(message.reply_parameters.message_id, id);
    assert.match(message.text, /^PasarAI · Synthetic demo/u);
    return message.text;
  }

  assert.match(await reply(2, 51, "/start"), /sample data only/u);
  assert.match(await reply(3, 51, "How is the business today?"), /RM200\.00/u);
  assert.match(await reply(4, 51, "Sold 10 nasi lemak biasa at RM5.00"), /confirm/i);
  assert.match(await reply(5, 51, "How is the business today?"), /RM200\.00/u);
  assert.match(await reply(6, 51, "Confirm"), /10 Nasi Lemak Biasa at RM5\.00 each/u);
  const confirmedSummary = await reply(7, 51, "How is the business today?");
  assert.match(confirmedSummary, /RM250\.00/u);
  assert.match(confirmedSummary, /RM89\.00/u);
  const duplicate = await app.send(update(6, 51, "Confirm"));
  assert.deepEqual(await duplicate.json(), { state: "duplicate" });
  assert.equal(app.messages.length, 6);
  assert.match(await reply(8, 52, "How is the business today?"), /RM200\.00/u);
  assert.match(await reply(9, 51, "Simulate 100 at RM5.50"), /RM228\.00/u);
  assert.match(await reply(10, 51, "Bought some eggs"), /sample data only/u);
});

test("never replaces another webhook and keeps the route closed", async (t) => {
  const app = await sandbox(t, { existingUrl: "https://another.test/webhooks/telegram" });
  assert.deepEqual(app.calls, ["getWebhookInfo"]);
  assert.deepEqual(app.readiness, { telegram: "webhook_conflict" });
  assert.equal((await app.send(update(1, 51, "/start"))).status, 503);
  assert.equal((await fetch(`${app.origin}/healthz`)).status, 200);
});

test("tolerates missing or rejected credentials without opening the webhook", async (t) => {
  const missing = await sandbox(t, { noToken: true });
  assert.deepEqual(missing.calls, []);
  assert.deepEqual(missing.readiness, { telegram: "awaiting_token" });
  assert.equal((await missing.send(update(1, 51, "/start"))).status, 503);

  const rejected = await sandbox(t, { rejectCredentials: true });
  assert.deepEqual(rejected.calls, ["getWebhookInfo"]);
  assert.deepEqual(rejected.readiness, { telegram: "registration_failed" });
  assert.equal((await rejected.send(update(1, 51, "/start"))).status, 503);
  assert.deepEqual(rejected.logs, ["PasarAI Telegram demo: registration_failed"]);
});

test("can reapply registration for the exact same public URL", async (t) => {
  const app = await sandbox(t, { existingUrl: expectedUrl });
  assert.equal(app.readiness.telegram, "registered");
  assert.deepEqual(app.calls, ["getWebhookInfo", "getMe", "setWebhook", "getWebhookInfo"]);
});

test("retries a failed confirmation reply without writing the sample sale twice", async (t) => {
  let failedOnce = false;
  const app = await sandbox(t, {
    shouldFailReply(body) {
      if (body.reply_parameters.message_id !== 2 || failedOnce) return false;
      failedOnce = true;
      return true;
    },
  });

  assert.equal((await app.send(update(1, 51, "Sold 10 nasi lemak biasa at RM5.00"))).status, 202);
  assert.equal((await app.send(update(2, 51, "Confirm"))).status, 503);
  assert.equal((await app.send(update(2, 51, "Confirm"))).status, 202);
  assert.equal((await app.send(update(3, 51, "How is the business today?"))).status, 202);
  assert.match(app.messages.at(-1).text, /RM250\.00/u);
});
