import assert from "node:assert/strict";
import { test } from "node:test";

import { startTelegramDemo } from "../src/telegram-demo-server.js";

const webhookSecret = "s".repeat(32);
const botToken = ["12345678", "A".repeat(32)].join(":");
const expectedUrl = "https://demo.test/webhooks/telegram";
const messageDate = Date.parse("2026-12-12T17:01:00Z") / 1000;

async function sandbox(t, options = {}) {
  let existingUrl = options.existingUrl ?? "";
  const calls = [];
  const messages = [];
  const logs = [];
  const openAiRequests = [];
  const { server, registration } = await startTelegramDemo({
    environment: {
      PORT: "0",
      RAILWAY_PUBLIC_DOMAIN: "demo.test",
      TELEGRAM_BOT_TOKEN: options.noToken ? "" : botToken,
      TELEGRAM_WEBHOOK_SECRET: webhookSecret,
      ...(options.openAi ? { OPENAI_API_KEY: "provider-test-key" } : {}),
      ...options.environment,
    },
    log: (message) => logs.push(message),
    async fetchImpl(url, init) {
      const parsedUrl = new URL(url);
      const method = parsedUrl.pathname.split("/").at(-1);
      if (parsedUrl.hostname === "api.openai.com") {
        openAiRequests.push(method);
        assert.equal(init.headers.authorization, "Bearer provider-test-key");
        if (method === "transcriptions") {
          assert.equal(init.body.get("model"), "gpt-transcribe");
          assert.match(init.body.get("prompt"), /nasi lemak biasa/u);
          const file = init.body.get("file");
          assert.equal(file.type, "audio/ogg");
          assert.equal(file.name, "voice.ogg");
          const fileId = (await file.text()).slice(4);
          const transcript = options.openAi.files[fileId];
          assert.ok(transcript, `Unknown voice file ${fileId}`);
          return Response.json({ text: transcript });
        }
        assert.equal(method, "completions");
        const request = JSON.parse(init.body);
        assert.equal(request.parallel_tool_calls, false);
        assert.equal(request.store, false);
        const user = request.messages.find(({ role }) => role === "user").content;
        const route = options.openAi.routes[user]
          ?? Object.entries(options.openAi.routes).find(([sample]) => sample.normalize("NFKC") === user)?.[1];
        assert.ok(route, `No route fixture for ${user}`);
        const [name, args] = typeof route === "function" ? route(request) : route;
        assert.ok(request.tools.some(({ function: tool }) => tool.strict && tool.name === name));
        return Response.json({
          choices: [{
            finish_reason: "tool_calls",
            message: { tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] },
          }],
        });
      }
      if (parsedUrl.pathname.startsWith("/file/")) {
        return new Response(`OggS${method.replace(/\.oga$/u, "")}`, {
          headers: { "content-type": "application/octet-stream" },
        });
      }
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
        case "getFile":
          result = { file_path: `voice/${body.file_id}.oga`, file_size: 100 };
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
  return { origin, calls, messages, logs, send, openAiRequests, readiness: await registration };
}

function update(updateId, chatId, text, type = "private") {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: messageDate,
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
  assert.deepEqual(await health.json(), { status: "ok", ...app.readiness, voice: "unavailable" });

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
    return message.text;
  }

  assert.match(await reply(2, 51, "/start"), /Hey 👋.*business today.*\n\n.*temporary.*\/privacy/u);
  assert.match(await reply(3, 51, "How is the business today?"), /don't have any sales recorded/u);
  assert.match(await reply(4, 51, "Sold 10 nasi lemak biasa at RM5.00"), /confirm/i);
  assert.match(await reply(5, 51, "How is the business today?"), /don't have any sales recorded/u);
  assert.match(await reply(6, 51, "Confirm"), /10 Nasi Lemak Biasa at RM5\.00 each/u);
  const confirmedSummary = await reply(7, 51, "How is the business today?");
  assert.match(confirmedSummary, /RM50\.00/u);
  assert.match(confirmedSummary, /cost per pack to work out your gross profit/u);
  const duplicate = await app.send(update(6, 51, "Confirm"));
  assert.deepEqual(await duplicate.json(), { state: "duplicate" });
  assert.equal(app.messages.length, 6);
  assert.match(await reply(8, 52, "How is the business today?"), /don't have any sales recorded/u);
  assert.match(await reply(9, 51, "Bought some eggs"), /Nasi Lemak Biasa/u);
});

test("small talk stays brief, while explicit privacy requests explain the session", async (t) => {
  const app = await sandbox(t, {
    openAi: {
      files: { voice_check_01: "Can you hear me?" },
      routes: {
        "Hey, I sold 4 packs of nasi lemak.": ["respond_to_merchant", { reason: "missing_price", reply_language: "en" }],
        "多谢你帮我算账": ["respond_to_merchant", { reason: "thanks", reply_language: "zh" }],
      },
    },
  });
  let id = 0;
  async function send(text, voice) {
    const body = update(++id, 72, text);
    if (voice) body.message.voice = { file_id: voice, duration: 2 };
    assert.equal((await app.send(body)).status, 202);
    return app.messages.at(-1).text;
  }
  for (const [input, expected] of [
    ["Hey!", /How’s business/], ["你好！", /生意/], ["Selamat pagi", /jualan/],
    ["Thanks 😊", /Anytime/], ["谢谢。", /不客气/], ["Terima kasih!", /Sama-sama/],
    ["Can you hear me?", /I’m here/], ["在吗？", /在呢/], ["Awak ada tak?", /saya ada/],
  ]) {
    const answer = await send(input);
    assert.match(answer, expected);
    assert.ok(answer.length < 65);
    assert.doesNotMatch(answer, /OpenAI|128|ledger|voice note|RM5/u);
  }
  assert.match(await send("/start"), /temporary.*OpenAI.*\/privacy/u);
  assert.match(await send("/help"), /Nasi Lemak Biasa.*before I save/u);
  for (const lang of ["en", "ms", "zh"]) {
    assert.match(await send(`/privacy ${lang}`), /OpenAI.*60.*2 MB.*30.*128/u);
  }
  assert.deepEqual(app.openAiRequests, []);
  assert.match(await send(undefined, "voice_check_01"), /got your voice note/u);
  assert.match(await send("Hey, I sold 4 packs of nasi lemak."), /How much was each pack/u);
  assert.match(await send("多谢你帮我算账"), /不客气/u);
  assert.deepEqual(app.openAiRequests, ["transcriptions", "completions", "completions"]);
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
  assert.deepEqual(rejected.logs, ["PasarAI Telegram: registration_failed"]);
});

test("can reapply registration for the exact same public URL", async (t) => {
  const app = await sandbox(t, { existingUrl: expectedUrl });
  assert.equal(app.readiness.telegram, "registered");
  assert.deepEqual(app.calls, ["getWebhookInfo", "getMe", "setWebhook", "getWebhookInfo"]);
});

test("retries a failed confirmation reply without writing the sale twice", async (t) => {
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
  assert.match(app.messages.at(-1).text, /RM50\.00/u);
});

test("English, Malay, Mandarin and mixed voice notes reach the appropriate tools", async (t) => {
  const files = {
    voice_file_001: "Sold twelve packs of nasi lemak at five ringgit fifty each.",
    voice_file_002: "Confirm.",
    voice_file_003: "今天的營業額是多少？",
    voice_file_004: "Betulkan jualan terakhir kepada lapan bungkus.",
    voice_file_005: "Sahkan.",
    voice_file_006: "如果卖一百包椰浆饭，每包五令吉五十仙，收入会是多少？",
    voice_file_007: "Tetapkan kos sebungkus nasi lemak biasa kepada tiga ringgit.",
    voice_file_008: "確認。",
    voice_file_009: "Hari ini sold ten bungkus nasi lemak biasa, lima ringgit each.",
    voice_file_010: "Show my sales trend over the last seven days.",
    voice_file_011: "我卖了几包椰浆饭。",
    voice_file_012: "Saya tidak jual nasi lemak hari ini.",
    voice_file_013: "我今天卖了十包椰浆饭，每包五令吉。",
    voice_file_014: "Cancel.",
    voice_file_015: "Correct my last sale to 6 packs, please.",
    voice_file_016: "What was my total revenue yesterday?",
  };
  const sale = (lang, quantity, price) => ["record_sales", {
    source_language: lang, reply_language: lang === "ms-en" ? "ms" : lang,
    lines: [{ product_id: "p_nlb_001", quantity, unit_price_rm: price }],
  }];
  const correction = (lang, quantity) => ["record_correction", {
    // The router must resolve explicit "last sale" references itself.
    target_event_id: "invented-id",
    reply_language: lang,
    reason: "Quantity correction",
    changes: [{ kind: "decimal", field: "quantity", line_index: null, previous_value: null, corrected_value: quantity }],
  }];
  const revenue = (lang) => ["get_daily_summary", {
    reply_language: lang, requested_metric: "revenue", date: "2026-12-13", product_id: null,
  }];
  const scenario = ["simulate_price", {
    reply_language: "zh", product_id: "p_nlb_001", quantity: "100", proposed_unit_price_rm: "5.5", as_of: "2026-12-13",
  }];
  const routes = {
    [files.voice_file_001]: sale("en", "12", "5.50"),
    [files.voice_file_003]: revenue("zh"),
    [files.voice_file_004]: correction("ms", "8"),
    [files.voice_file_006]: scenario,
    [files.voice_file_007]: ["record_product_unit_cost", {
      product_id: "p_nlb_001", unit_cost_rm: "3", reply_language: "ms",
    }],
    [files.voice_file_009]: sale("ms-en", "10", "5"),
    [files.voice_file_010]: ["get_business_trend", {
      from: "2026-12-07", to: "2026-12-13", requested_metric: "revenue", product_id: null, reply_language: "en",
    }],
    [files.voice_file_011]: ["respond_to_merchant", { reason: "missing_details", reply_language: "zh" }],
    [files.voice_file_012]: sale("ms", "10", "5"),
    [files.voice_file_013]: sale("zh", "10", "5"),
    [files.voice_file_015]: correction("en", "6"),
    [files.voice_file_016]: revenue("en"),
  };
  const app = await sandbox(t, { openAi: { files, routes } });
  const health = await fetch(`${app.origin}/healthz`);
  assert.equal((await health.json()).voice, "configured");
  async function voice(n, updateId, chatId = 51) {
    const body = update(updateId, chatId);
    body.message.voice = { file_id: `voice_file_${String(n).padStart(3, "0")}`, duration: 8, file_size: 200 };
    const response = await app.send(body);
    assert.equal(response.status, 202);
    assert.equal(app.messages.at(-1).chat_id, chatId);
    assert.equal(app.messages.at(-1).reply_parameters.message_id, updateId);
    return { ...(await response.json()), text: app.messages.at(-1).text };
  }

  const proposed = await voice(1, 100);
  assert.equal(proposed.state, "confirmation_required");
  assert.match(proposed.text, /12 Nasi Lemak Biasa at RM5\.50 each/u);
  assert.match(proposed.text, /13 Dec 2026/u);
  assert.match((await voice(3, 101)).text, /没有销售记录/u);
  assert.equal((await voice(2, 102)).state, "committed");
  assert.match((await voice(3, 103)).text, /RM66\.00/u);
  assert.equal((await voice(4, 104)).state, "confirmation_required");
  assert.match((await voice(3, 105)).text, /RM66\.00/u);
  assert.equal((await voice(5, 106)).state, "committed");
  assert.match((await voice(3, 107)).text, /RM44\.00/u);
  assert.match((await voice(15, 108)).text, /Confirm/iu);
  assert.equal((await voice(2, 109)).state, "committed");
  assert.match((await voice(3, 110)).text, /RM33\.00/u);
  const preCost = await voice(6, 111);
  assert.match(preCost.text, /RM550\.00.*需要单位成本/u);
  const unitCost = await voice(7, 112);
  assert.equal(unitCost.state, "confirmation_required");
  assert.match(unitCost.text, /Tetapkan kos.*RM3\.00 sebungkus/u);
  assert.match((await voice(6, 113)).text, /需要单位成本/u);
  assert.equal((await voice(8, 114)).state, "committed");
  assert.match((await voice(6, 115)).text, /RM550\.00.*RM300\.00.*RM250\.00/u);
  assert.match((await voice(10, 116)).text, /revenue trend/u);
  assert.match((await voice(16, 117)).text, /12 Dec 2026/u);

  assert.match((await voice(3, 200, 52)).text, /没有销售记录/u);
  assert.equal((await voice(9, 201, 52)).state, "confirmation_required");
  assert.equal((await voice(14, 202, 52)).state, "cancelled");
  assert.equal((await voice(11, 203, 52)).state, "completed");
  const negated = await voice(12, 204, 52);
  assert.equal(negated.state, "completed");
  assert.match(negated.text, /tak tambah apa-apa/u);
  assert.match((await voice(3, 205, 52)).text, /没有销售记录/u);
  assert.equal((await voice(13, 206, 52)).state, "confirmation_required");
  assert.equal((await voice(8, 207, 52)).state, "committed");
  assert.match((await voice(3, 208, 52)).text, /RM50\.00/u);

  const prior = app.openAiRequests.length;
  const duplicate = update(207, 52);
  duplicate.message.voice = { file_id: "voice_file_008", duration: 3 };
  assert.deepEqual(await (await app.send(duplicate)).json(), { state: "duplicate" });
  assert.equal(app.openAiRequests.length, prior);

  const oversized = update(209, 52);
  oversized.message.voice = { file_id: "voice_file_001", duration: 61 };
  assert.equal((await app.send(oversized)).status, 202);
  assert.match(app.messages.at(-1).text, /60 seconds/u);
  assert.equal(app.openAiRequests.length, prior);
});

test("generated voice ledgers preserve confirmed totals across corrections, reads and simulations", async (t) => {
  const product = "p_nlb_001";
  const date = "2026-12-13";
  const money = (sen) => (sen / 100).toFixed(2);
  let seed = 20261213;
  const pick = (bound) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % bound;
  };
  for (const lang of ["ms", "zh", "en"]) {
    const files = {};
    const routes = {};
    const app = await sandbox(t, { openAi: { files, routes } });
    let sequence = 0;
    for (let chat = 1; chat <= 5; chat += 1) {
      const quantity = 2 + pick(35);
      const corrected = quantity + 1 + pick(7);
      const cost = 100 + pick(300);
      const price = cost + 50 + pick(450);
      const proposed = price + 20 + pick(75);
      const speak = async (variants, tool, args, expectedState = "completed") => {
        const text = variants[lang];
        const id = "generated_note_" + ++sequence;
        files[id] = text;
        if (tool) routes[text] = [tool, { ...args, reply_language: lang }];
        const body = update(sequence, chat);
        body.message.voice = { file_id: id, duration: 5 };
        const response = await app.send(body);
        const result = await response.json();
        const output = app.messages.at(-1);
        assert.equal(result.state, expectedState, text + " -> " + output?.text);
        assert.equal(output.chat_id, chat);
        assert.doesNotMatch(output.text, /synthetic demo|undefined|NaN/iu);
        if (expectedState === "committed") {
          const count = app.messages.length;
          assert.equal((await (await app.send(body)).json()).state, "duplicate");
          assert.equal(app.messages.length, count);
        }
        return output.text;
      };
      const confirm = () => speak({ en: "Confirm.", ms: "Sahkan.", zh: "確認。" }, null, null, "committed");
      const revenue = () => speak({
        en: "Revenue today?", ms: "Hasil hari ini?", zh: "今天营业额多少？",
      }, "get_daily_summary", { date, requested_metric: "revenue", product_id: null });
      await speak({
        en: `Sold ${quantity} nasi lemak at RM${money(price)} each.`,
        ms: `Saya jual ${quantity} bungkus nasi lemak pada RM${money(price)} sebungkus.`,
        zh: `卖了${quantity}包椰浆饭，每包${money(price)}令吉。`,
      }, "record_sales", {
        source_language: lang,
        lines: [{ product_id: product, quantity: String(quantity), unit_price_rm: money(price) }],
      }, "confirmation_required");
      assert.doesNotMatch(await revenue(), /RM\d/u);
      await confirm();
      assert.ok((await revenue()).includes("RM" + money(quantity * price)));
      await speak({
        en: `Correct my last sale to ${corrected} packs.`,
        ms: `Betulkan jualan terakhir kepada ${corrected} bungkus.`,
        zh: `把上一笔销售改成${corrected}包。`,
      }, "record_correction", {
        target_event_id: "untrusted", reason: "Quantity correction",
        changes: [{ kind: "decimal", field: "quantity", corrected_value: String(corrected),
          previous_value: null, line_index: null }],
      }, "confirmation_required");
      await confirm();
      await speak({
        en: `Set the unit cost of nasi lemak to RM${money(cost)}.`,
        ms: `Tetapkan kos sebungkus nasi lemak kepada RM${money(cost)}.`,
        zh: `把椰浆饭每份成本设为${money(cost)}令吉。`,
      }, "record_product_unit_cost", { product_id: product, unit_cost_rm: money(cost) }, "confirmation_required");
      await confirm();
      const scenario = await speak({
        en: `Simulate ${quantity} at RM${money(proposed)} each.`,
        ms: `Kalau jual ${quantity} bungkus pada RM${money(proposed)} sebungkus?`,
        zh: `如果卖${quantity}包，每包${money(proposed)}令吉呢？`,
      }, "simulate_price", {
        product_id: product, quantity: String(quantity), proposed_unit_price_rm: money(proposed), as_of: date,
      });
      const amounts = scenario.split("\n")[0].match(/RM\d+\.\d{2}/gu);
      assert.deepEqual(amounts, [proposed, cost, proposed - cost].map((n) => "RM" + money(n * quantity)));
      const trend = await speak({
        en: "Show my weekly sales trend", ms: "Trend jualan minggu ini", zh: "最近七天销售趋势",
      }, "get_business_trend", { from: "2026-12-07", to: date, requested_metric: "revenue", product_id: null });
      assert.match(trend, /not enough|enough complete|belum ada cukup|没有足够/iu);
      assert.ok((await revenue()).includes("RM" + money(corrected * price)));
    }
  }
});
