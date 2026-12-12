// Opt-in paid regression. The speech and tool models are real. Only Telegram is stubbed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startTelegramDemo } from "../../services/api/src/telegram-demo-server.js";

const samples = {
  "ms-sale": ["Amira", "Hari ini saya jual sepuluh bungkus nasi lemak biasa, lima ringgit sebungkus."],
  "en-sale": ["Daniel", "Sold twelve packs of nasi lemak at five ringgit fifty each."],
  "zh-sale": ["Tingting", "我今天卖了十包椰浆饭，每包五令吉。"],
  "en-summary": ["Samantha", "What was my total revenue today?"],
  "ms-summary": ["Amira", "Berapakah jumlah jualan saya hari ini?"],
  "zh-summary": ["Meijia", "今天的营业额是多少？"],
  "en-sim": ["Karen", "What if I sell eighty packs at six ringgit each?"],
  "ms-sim": ["Amira", "Kalau saya jual seratus bungkus pada harga lima ringgit lima puluh sen sebungkus, berapa hasil jualan?"],
  "zh-sim": ["Tingting", "如果卖一百包椰浆饭，每包五令吉五十仙，收入会是多少？"],
  "en-trend": ["Daniel", "Show my sales trend over the last seven days"],
  "ms-trend": ["Amira", "Bagaimana trend jualan saya sepanjang tujuh hari yang lalu?"],
  "zh-trend": ["Tingting", "请显示最近七天的销售趋势。"],
  "en-edit": ["Samantha", "Correct my last sale to eight packs please."],
  "ms-edit": ["Amira", "Betulkan jualan terakhir kepada lapan bungkus."],
  "zh-edit": ["Tingting", "请把上一笔销售的数量改成八包。"],
  "mixed": ["Amira", "Hari ini sold ten bungkus nasi lemak biasa, lima ringgit each."],
  "zh-ambiguous": ["Meijia", "我卖了几包椰浆饭。"],
  "ms-negative": ["Amira", "Saya tidak jual nasi lemak hari ini."],
  "ms-yes": ["Amira", "Sahkan"],
  "zh-yes": ["Tingting", "确认"],
  "en-yes": ["Daniel", "Confirm"],
  "en-cost": ["Daniel", "Set the unit cost for nasi lemak biasa to three ringgit per pack."],
  "ms-cost": ["Amira", "Tetapkan kos sebungkus nasi lemak biasa kepada tiga ringgit."],
  "zh-cost": ["Tingting", "把椰浆饭每份成本设为三令吉。"],
};

function synthesize(folder, name) {
  const [voice, phrase] = samples[name];
  const source = join(folder, name + ".aiff");
  const target = join(folder, name + ".ogg");
  const rate = [155, 178, 196][("pasar-" + name).length % 3];
  execFileSync("say", ["-v", voice, "-r", String(rate), "-o", source, phrase]);
  execFileSync("ffmpeg", ["-v", "error", "-i", source, "-ac", "1", "-c:a", "libopus", "-b:a", "24k", target]);
  return readFileSync(target);
}

async function checkConversation(folder, locale, chatId) {
  let url = "";
  let sequence = 0;
  let clip;
  let reply;
  let tool;
  let transcript;
  const secret = "s".repeat(32);
  const { server, registration } = await startTelegramDemo({
    environment: {
      PORT: "0",
      RAILWAY_PUBLIC_DOMAIN: "speech.test",
      TELEGRAM_WEBHOOK_SECRET: secret,
      TELEGRAM_BOT_TOKEN: ["12345678", "x".repeat(32)].join(":"),
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      PASARAI_OPENAI_TRANSCRIPTION_MODEL: process.env.PASARAI_OPENAI_TRANSCRIPTION_MODEL,
      PASARAI_OPENAI_ROUTING_MODEL: process.env.PASARAI_OPENAI_ROUTING_MODEL,
    },
    log() {},
    async fetchImpl(address, init) {
      const target = new URL(address);
      if (target.origin === "https://api.openai.com") {
        const response = await fetch(address, init);
        assert.ok(response.ok, "Provider HTTP " + response.status);
        const result = await response.clone().json();
        if (target.pathname.endsWith("/transcriptions")) transcript = result.text;
        else tool = result.choices[0].message.tool_calls?.[0]?.function.name;
        return response;
      }
      assert.equal(target.origin, "https://api.telegram.org");
      const ok = (result) => Response.json({ ok: true, result });
      const body = init.body ? JSON.parse(init.body) : {};
      switch (target.pathname.split("/").at(-1)) {
        case "getMe": return ok({ is_bot: true, username: "testing_bot" });
        case "getWebhookInfo": return ok({ url });
        case "setWebhook": url = body.url; return ok(true);
        case "getFile": return ok({ file_path: "voice/test.oga" });
        case "test.oga": return new Response(clip, { headers: { "content-type": "audio/ogg" } });
        case "sendMessage":
          assert.equal(body.chat_id, chatId);
          reply = body.text;
          return ok({ message_id: sequence });
        default: assert.fail("Unexpected Telegram method");
      }
    },
  });

  async function send(step, expectedTool, state, expectedText, text) {
    const name = locale ? locale + "-" + step : step;
    clip = text ? undefined : synthesize(folder, name);
    reply = tool = transcript = undefined;
    sequence += 1;
    const webhook = new URL("/webhooks/telegram", "http://127.0.0.1");
    webhook.port = server.address().port;
    const response = await fetch(webhook, {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": secret },
      body: JSON.stringify({
        update_id: sequence,
        message: {
          message_id: sequence, date: Math.floor(Date.now() / 1000),
          chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false },
          ...(text ? { text } : { voice: { file_id: "test_voice_" + sequence, duration: 5 } }),
        },
      }),
    });
    const result = await response.json();
    console.log(name, text ?? transcript, tool, result.state, reply?.split("\n")[0]);
    assert.equal(response.status, 202);
    if (!text) assert.ok(transcript?.trim());
    assert.equal(result.state, state, name);
    assert.equal(tool, expectedTool, name);
    assert.ok(reply?.trim());
    assert.doesNotMatch(reply, /synthetic demo|undefined|NaN/iu);
    if (expectedText) assert.match(reply, expectedText);
  }

  try {
    assert.equal((await registration).telegram, "registered");
    if (!locale) {
      await send("mixed", "record_sales", "confirmation_required", /10 .*RM5\.00/u);
      await send("zh-ambiguous", "respond_to_merchant", "completed");
      await send("ms-negative", "respond_to_merchant", "completed", /tak tambah apa-apa/u);
      return;
    }
    const english = locale === "en";
    await send("sale", "record_sales", "confirmation_required", english ? /12 .*RM5\.50/u : /10 .*RM5\.00/u);
    await send("yes", undefined, "committed");
    await send("summary", "get_daily_summary", "completed", english ? /RM66\.00/u : /RM50\.00/u);
    await send("edit", "record_correction", "confirmation_required", /8/u);
    await send("save", undefined, "committed", null, "Confirm");
    const revenue = english ? /RM44\.00/u : /RM40\.00/u;
    await send("check", "get_daily_summary", "completed", revenue, "What is my revenue today?");
    await send("cost", "record_product_unit_cost", "confirmation_required", /RM3\.00/u);
    await send("save-cost", undefined, "committed", null, "Confirm");
    await send("sim", "simulate_price", "completed", english ? /RM480\.00.*RM240\.00/su : /RM550\.00.*RM250\.00/su);
    await send("verify", "get_daily_summary", "completed", revenue, "What is my revenue today?");
    await send("trend", "get_business_trend", "completed");
  } finally {
    server.close();
  }
}

test("live speech, routing and ledger outcomes", {
  skip: process.env.RUN_SPEECH_QA !== "1" && "Set RUN_SPEECH_QA=1 for paid speech testing",
}, async () => {
  assert.ok(process.env.OPENAI_API_KEY, "Configure OPENAI_API_KEY for paid speech testing.");
  const folder = mkdtempSync(join(tmpdir(), "pasarai-speech-"));
  try {
    const results = await Promise.allSettled(["en", "ms", "zh", ""].map((locale, index) =>
      checkConversation(folder, locale, index + 1)));
    const errors = results.filter((result) => result.status === "rejected");
    if (errors.length) throw new AggregateError(errors.map((result) => result.reason), "Voice regression");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
