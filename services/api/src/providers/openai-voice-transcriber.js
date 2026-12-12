const maximumVoiceBytes = 2 * 1024 * 1024;

function audioFormat(bytes) {
  if (bytes.toString("ascii", 0, 4) === "OggS") return ["ogg", "audio/ogg"];
  if (bytes.toString("ascii", 0, 3) === "ID3"
    || (bytes[0] === 255 && (bytes[1] & 224) === 224)) return ["mp3", "audio/mpeg"];
  if (bytes.toString("ascii", 4, 8) === "ftyp") return ["m4a", "audio/mp4"];
  return null;
}

export function createOpenAiVoiceTranscriber({
  apiKey,
  model = "gpt-transcribe",
  fetchImpl = fetch,
  timeoutMs = 12_000,
}) {
  if (!apiKey?.trim()) return null;
  return {
    provider: "openai",
    async transcribe({ bytes }) {
      const audio = Buffer.from(bytes);
      const format = audioFormat(audio);
      if (!format || audio.length > maximumVoiceBytes) {
        throw new Error("Unsupported or oversized Telegram voice note");
      }
      const [extension, type] = format;
      const body = new FormData();
      body.set("model", model);
      body.set("response_format", "json");
      body.set("file", new Blob([audio], { type }), `voice.${extension}`);
      body.set("prompt", "Transcribe verbatim in the original languages. Malaysian food stall vocabulary: nasi lemak biasa, bungkus, ringgit, sen, sold, packs, sahkan, 椰浆饭, 令吉, 确认. Preserve code switching and numbers.");

      let response;
      try {
        response = await fetchImpl("https://api.openai.com/v1/audio/transcriptions", {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey.trim()}` },
          body,
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw new Error("Voice transcription request failed");
      }
      if (!response.ok) {
        throw Object.assign(new Error("Voice transcription provider rejected the request"), {
          status: response.status,
        });
      }
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error("Voice transcription returned invalid JSON");
      }
      const transcript = typeof payload?.text === "string" ? payload.text.trim() : "";
      if (!transcript || transcript.length > 2000) {
        throw new Error("Voice transcription did not return a usable transcript");
      }

      const language = payload.languages?.[0]?.code;
      return { text: transcript, languageCode: ["en", "ms", "zh"].includes(language) ? language : null };
    },
  };
}
