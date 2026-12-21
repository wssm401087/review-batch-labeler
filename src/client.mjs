export class ApiError extends Error {
  constructor(message, { status = null, retryable = false, retryAfterMs = null } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

export function chatEndpoint(baseUrl) {
  const trimmed = String(baseUrl).trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(trimmed)) throw new Error("AI_BASE_URL must start with http:// or https://.");
  return /\/chat\/completions$/i.test(trimmed) ? trimmed : `${trimmed}/chat/completions`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readContent(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

function parseRetryAfter(response) {
  const value = response.headers.get("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

/**
 * Minimal OpenAI-compatible Chat Completions client with bounded retries.
 * The API key is sent only in the Authorization header and is never logged.
 */
export async function chatCompletion({
  baseUrl,
  apiKey,
  model,
  messages,
  temperature = null,
  maxTokens = null,
  timeoutMs = 120000,
  retries = 3,
  retryBaseMs = 800,
  fetchImpl = globalThis.fetch,
}) {
  if (typeof fetchImpl !== "function") throw new Error("Node.js 18.17 or newer is required (global fetch is missing).");
  const endpoint = chatEndpoint(baseUrl);
  const payload = { model, messages, stream: false };
  if (temperature !== null) payload.temperature = temperature;
  if (maxTokens !== null) payload.max_tokens = maxTokens;
  const body = JSON.stringify(payload);
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body,
        signal: controller.signal,
      });
    } catch (error) {
      lastError = new ApiError(
        error?.name === "AbortError" ? `Request timed out after ${timeoutMs} ms.` : `Network error: ${error.message}`,
        { retryable: true },
      );
      clearTimeout(timer);
      if (attempt < retries) {
        await sleep(retryBaseMs * 2 ** attempt);
        continue;
      }
      throw lastError;
    }

    let raw = "";
    try {
      raw = await response.text();
    } catch (error) {
      clearTimeout(timer);
      throw new ApiError(`Failed to read response body: ${error.message}`, { status: response.status });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const retryable = response.status === 408 || response.status === 409 || response.status === 425 || response.status === 429 || response.status >= 500;
      const excerpt = raw.replace(/\s+/g, " ").slice(0, 500);
      lastError = new ApiError(`API returned HTTP ${response.status}: ${excerpt || response.statusText}`, {
        status: response.status,
        retryable,
        retryAfterMs: parseRetryAfter(response),
      });
      if (!retryable || attempt >= retries) throw lastError;
      const delay = lastError.retryAfterMs ?? retryBaseMs * 2 ** attempt;
      await sleep(Math.min(delay, 30000));
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ApiError("API returned a non-JSON success response.", { status: response.status });
    }

    const choice = parsed?.choices?.[0];
    const content = readContent(choice?.message);
    if (!content.trim()) {
      const reason = choice?.finish_reason ? ` (finish_reason=${choice.finish_reason})` : "";
      throw new ApiError(`API returned empty model content${reason}. Try a larger --max-tokens value.`, {
        status: response.status,
      });
    }
    return { content, usage: parsed.usage ?? null, model: parsed.model ?? model };
  }

  throw lastError ?? new Error("Unexpected API failure.");
}
