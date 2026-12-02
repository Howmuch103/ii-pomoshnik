// Server side of the site chat. The API key stays here, never in the page.
// GET  /api/chat -> { configured: boolean }
// POST /api/chat -> { messages: [{ role, content }] } -> NDJSON stream: {"t":"text"} ... {"done":true} | {"error":"..."}

const MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-5";
const SYSTEM =
  "Ты — дружелюбный ИИ-ассистент на сайте «ИИ-помощник». Отвечай на языке пользователя, " +
  "по делу и без лишних вступлений. Пиши обычным текстом без markdown-разметки; списки через дефис допустимы. " +
  "Если не знаешь ответа или вопрос требует проверки, скажи об этом прямо.";

// Limits that keep a public chat cheap and hard to abuse.
const MAX_MESSAGES = 20; // only the last messages of a dialog are sent
const MAX_CHARS_PER_MESSAGE = 4000;
const MAX_TOTAL_CHARS = 24000;
const MAX_BODY_BYTES = 128 * 1024;
const MAX_OUTPUT_TOKENS = 4096; // cost cap per answer
const RATE_LIMIT = 15; // requests per visitor...
const RATE_WINDOW_MS = 10 * 60 * 1000; // ...per 10 minutes

// Best-effort limit kept in memory: on a hosting platform each server instance
// counts separately, so it slows abuse down but is not a hard guarantee.
const hits = new Map();
function isRateLimited(key) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= RATE_LIMIT) {
    hits.set(key, recent);
    return true;
  }
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) {
    for (const [k, times] of hits) {
      if (!times.some((t) => now - t < RATE_WINDOW_MS)) hits.delete(k);
    }
  }
  return false;
}

// The SDK is loaded only when a key is set, so the page works before setup.
let clientPromise = null;
function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  clientPromise ??= import("@anthropic-ai/sdk").then(({ default: Anthropic }) => ({
    Anthropic,
    client: new Anthropic(),
  }));
  return clientPromise;
}

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

function readMessages(body) {
  if (!body || !Array.isArray(body.messages)) return { error: "Неверный формат запроса." };
  const list = body.messages.slice(-MAX_MESSAGES);
  while (list.length && list[0]?.role !== "user") list.shift();
  if (!list.length) return { error: "Нет вопроса." };
  let total = 0;
  const messages = [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    const expected = i % 2 === 0 ? "user" : "assistant";
    if (!m || m.role !== expected || typeof m.content !== "string") {
      return { error: "Неверный формат диалога." };
    }
    const content = m.content.trim();
    if (!content) return { error: "Пустое сообщение." };
    if (content.length > MAX_CHARS_PER_MESSAGE) {
      return { error: `Сообщение слишком длинное: максимум ${MAX_CHARS_PER_MESSAGE} символов.` };
    }
    total += content.length;
    messages.push({ role: m.role, content });
  }
  if (messages[messages.length - 1].role !== "user") return { error: "Последним должен быть вопрос." };
  if (total > MAX_TOTAL_CHARS) return { error: "Диалог слишком длинный. Нажмите «Очистить» и начните заново." };
  return { messages };
}

function friendlyError(Anthropic, err) {
  if (err instanceof Anthropic.RateLimitError) return "ИИ сейчас перегружен. Попробуйте через минуту.";
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return "ИИ временно недоступен: у сайта проблема с доступом к API.";
  }
  if (err instanceof Anthropic.BadRequestError) return "Запрос не удалось обработать. Попробуйте переформулировать вопрос.";
  if (err instanceof Anthropic.APIConnectionError) return "Нет связи с ИИ. Попробуйте ещё раз.";
  return "Не удалось получить ответ. Попробуйте ещё раз.";
}

export async function GET() {
  return json(200, { configured: Boolean(process.env.ANTHROPIC_API_KEY) });
}

export async function POST(request) {
  // Accept requests only from this site's own pages.
  const origin = request.headers.get("origin");
  if (origin) {
    let sameSite = false;
    try {
      sameSite = new URL(origin).host === new URL(request.url).host;
    } catch {}
    if (!sameSite) return json(403, { error: "Запрос с другого сайта отклонён." });
  }

  const visitor = (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "local";
  if (isRateLimited(visitor)) {
    return json(429, { error: "Слишком много вопросов подряд. Подождите несколько минут." });
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json(413, { error: "Запрос слишком большой." });
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: "Неверный формат запроса." });
  }
  const { messages, error } = readMessages(body);
  if (error) return json(400, { error });

  const pending = getClient();
  if (!pending) return json(503, { error: "ИИ ещё не подключён к этому сайту." });
  let Anthropic, client;
  try {
    ({ Anthropic, client } = await pending);
  } catch (err) {
    clientPromise = null;
    console.error("Anthropic SDK is not installed:", err?.message);
    return json(503, { error: "ИИ временно недоступен." });
  }

  const encoder = new TextEncoder();
  let stream;
  const body$ = new ReadableStream({
    async start(controller) {
      const send = (obj) => controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
      try {
        stream = client.beta.messages.stream(
          {
            model: MODEL,
            max_tokens: MAX_OUTPUT_TOKENS,
            system: SYSTEM,
            messages,
            output_config: { effort: "low" }, // a chat answer does not need deep reasoning
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default", // if the model declines, the API retries on a suitable model
          },
          { signal: request.signal },
        );
        stream.on("text", (delta) => send({ t: delta }));
        const final = await stream.finalMessage();
        if (final.stop_reason === "refusal") {
          send({ error: "Ассистент не может ответить на этот вопрос." });
        } else if (final.stop_reason === "max_tokens") {
          send({ note: "Ответ сокращён из-за ограничения длины." });
        }
        send({ done: true });
      } catch (err) {
        if (err instanceof Anthropic.APIUserAbortError || request.signal?.aborted) return;
        console.error("Claude request failed:", err?.status ?? "", err?.message);
        try {
          send({ error: friendlyError(Anthropic, err) });
        } catch {}
      } finally {
        try {
          controller.close();
        } catch {}
      }
    },
    cancel() {
      stream?.abort();
    },
  });

  return new Response(body$, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
