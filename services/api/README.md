# PasarAI API service

The package contains two isolated surfaces:

- `@pasarai/api` provides Telegram and receipt-ingestion exports.
- `@pasarai/api/backend` provides the deterministic ledger, finance services,
  idempotent API operations, corrections, clarification state and HTTP routes.

## Telegram and receipt ingestion

`createTelegramIngestion` validates the Telegram webhook secret, claims the
`update_id` before processing, stores source evidence before interpretation and
handles text, voice notes and receipt photos. Duplicate deliveries return the
original event identity without storing a second raw event.

The ingestion surface also exports:

- `createTelegramBotClient` for Bot API file download.
- `createElevenLabsScribeTranscriber` for Scribe v2 voice-note transcription.
- `qwen-message-interpreter.js` for multilingual intent routing into the six
  contract-backed business tools through Model Studio function calling, with
  local schema validation and automatic parser fallback. Cash-purchase text and
  voice messages create versioned purchase intakes, request missing fields and
  require an explicit confirmation before the cost ledger is updated.
- `createFileEvidenceStore` for immutable local evidence storage.
- In-memory event and evidence stores for tests.

Receipt extractor output is validated through `@pasarai/contracts` and evaluated
with the canonical confidence, required-pack-size and RM0.05 reconciliation
rules. The live receipt provider remains injected because its Databricks model
and endpoint must be selected from the actual workspace configuration.

The production event store must enforce durable Telegram `update_id` uniqueness
in Lakebase. The in-memory store is a test double, not a live idempotency
guarantee.

All `/api/v1/*` routes are deny-by-default and require an injected
authenticator. `createBearerAuthenticator` binds one configured bearer secret to
one merchant for the hackathon deployment. The Telegram webhook remains on the
single `/webhooks/telegram` route and uses Telegram's secret-token header.

## Cash purchase intake

- `GET /api/v1/catalog/components` returns the authenticated merchant's active
  recipe components for item selection and interpreter grounding.
- `POST /api/v1/purchase-intakes` appends a partial or complete intake snapshot.
  Complete snapshots return a version-bound confirmation token.
- `POST /api/v1/purchase-intakes/confirm` rejects stale versions and delegates
  the final idempotent write to the existing cost service.
- Updates, confirmations and cancellations for the same intake version share
  one transition claim, so concurrent actions produce only one next state.
- Intake snapshots, source evidence, the committed cost event and recipe
  component snapshots are persisted in Lakebase. Reloading a process does not
  discard an active Telegram intake.

## Manual configuration

- Register the Telegram webhook using `TELEGRAM_WEBHOOK_SECRET`.
- Configure `TELEGRAM_BOT_TOKEN` and `ELEVENLABS_API_KEY`.
- Configure `DASHSCOPE_API_KEY`, optionally override
  `DASHSCOPE_ORCHESTRATOR_MODEL`, and set
  `PASARAI_MESSAGE_INTERPRETER_MODULE` to
  `services/api/src/providers/qwen-message-interpreter.js`.
- Optionally set comma-separated `ELEVENLABS_SCRIBE_KEYTERMS` for domain terms
  that Scribe commonly mishears.
- Configure the server-side PasarAI API bearer token and matching ElevenLabs
  secret environment variable `pasarai_api_bearer`.
- Inject the selected live receipt provider.
- Run the Lakebase migration and mount the configured evidence directory on
  durable storage before deployment.

## Private Telegram voice ledger

Deploy `Dockerfile.telegram` from the repository root to a separate service with
one replica. On Railway set `RAILWAY_DOCKERFILE_PATH=Dockerfile.telegram`,
generate a public domain and set the healthcheck to `/healthz`.
`TELEGRAM_BOT_TOKEN` must belong to a dedicated Telegram bot.
Set `TELEGRAM_WEBHOOK_SECRET` to 24–256 random characters from `A-Z a-z 0-9 _ -`.
The webhook URL defaults to the Railway public domain with
`/webhooks/telegram` appended. Set `PASARAI_TELEGRAM_WEBHOOK_URL` to the full
HTTPS URL to configure another domain.

The service registers only after checking the existing Telegram subscription.
`GET /healthz` reports `registered` and the public bot username when verified.
`awaiting_token`, `invalid_configuration`, `registration_failed`, and
`webhook_conflict` leave the webhook closed. A conflicting webhook stays set.

Set `OPENAI_API_KEY` on the server. The defaults are `gpt-transcribe` and
`gpt-4.1-mini`. Override them with `PASARAI_OPENAI_TRANSCRIPTION_MODEL` and
`PASARAI_OPENAI_ROUTING_MODEL`. Health reports whether voice is configured.
Telegram sends the audio to the bot. OpenAI processes the note and the
routing context, including recent sales for corrections. Never send secrets.

Send `/start` in a private chat with [PasarAI](https://t.me/PasarAIbot).
Use `/help` for an example or `/privacy` for processing and session details.
Append `ms` or `zh` for Malay or Mandarin, as in `/help ms` or `/privacy zh`.
Type or speak in English, Bahasa Melayu, Mandarin, or a mix. Voice notes
can be up to 60 seconds and 2 MB. Try these in sequence.

1. “Jual sepuluh bungkus nasi lemak biasa, lima ringgit sebungkus.” Review
   the quantity and price, then say “Sahkan” to save the sale.
2. “今天的营业额是多少？” reads confirmed revenue for the Kuala Lumpur day.
3. “Correct my last sale to eight packs.” Confirm or cancel the proposed change.
4. “Set the unit cost for nasi lemak biasa to three ringgit per pack.” Confirm it.
5. “如果卖一百包椰浆饭，每包五令吉五十仙，收入会是多少？” runs a read-only scenario.
6. “Show my sales trend over the last seven days.” Insufficient history is reported.

Chats start empty, with no default costs unless an operator supplies
`PASARAI_TELEGRAM_UNIT_COST_RM`. This deployment handles Nasi Lemak Biasa.
The private in-memory ledger clears after 30 idle minutes or a restart.
It holds up to 128 updates per chat and 64 active chats. It is separate from the
illustrative web dashboard. Use `TELEGRAM_ALLOWED_CHAT_ID` to restrict access.

For a paid, opt-in regression on macOS with the system voices and FFmpeg,
run `RUN_SPEECH_QA=1 node --test scripts/qa/telegram-voice.test.mjs` with
the server key available locally. It synthesizes 24 Ogg Opus clips, calls
the speech and routing providers, and verifies replies against isolated
ledgers. It substitutes the Telegram transport and never messages a real chat.

## Production composition

```text
pnpm --filter @pasarai/api db:migrate
pnpm --filter @pasarai/api db:seed:synthetic
pnpm --filter @pasarai/api start
```

`start` constructs the merchant-bound bearer authenticator, JavaScript
Lakebase ledger, shared business service, single Telegram route, evidence
storage and optional provider adapters. Receipt and Telegram interpretation
adapters are loaded only from explicitly configured module paths; the runtime
does not invent a model or endpoint.
