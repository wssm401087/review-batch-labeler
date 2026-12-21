#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { ApiError, chatCompletion } from "./client.mjs";
import { stringifyCsv, tableFromCsv } from "./csv.mjs";

const VERSION = "0.1.0";
const CACHE_VERSION = 1;
const PROMPT_VERSION = "review-labeler-v2";
const AI_COLUMNS = ["ai_sentiment", "ai_topics", "ai_urgent", "ai_status", "ai_error"];
const SENTIMENTS = new Set(["positive", "neutral", "negative", "mixed"]);

export class UsageError extends Error {}
export class FormatError extends Error {}

const HELP = `review-batch-labeler ${VERSION}

Classify each review/ticket in a CSV with any OpenAI-compatible Chat Completions API.
Original columns are preserved. Outputs a UTF-8 CSV with AI columns and a compact summary.

USAGE
  review-batch-labeler --input reviews.csv --text-column review --out labeled.csv [options]

API (key is read only from the environment)
  AI_API_KEY=<key>          Required for real calls; never pass keys in argv
  --base-url <url>          Or env AI_BASE_URL, e.g. https://mysuanli.top/v1
  --model <name>            Or env AI_MODEL, e.g. gpt-6.1-sol or deepseek-v4.1-flash

CLASSIFICATION
  --input <file.csv>        UTF-8 CSV; quoted commas, quotes and newlines are supported
  --text-column <name>      Column containing the review/ticket text
  --out <file.csv>          Output CSV (refuses to overwrite unless --force)
  --topics <a,b,c>          Allowed topic labels, comma-separated
                            Default: 物流,质量,功能,价格,客服,其他
  --limit <n>               Only process the first n data rows
  --summary <file.json>     Optional path for machine-readable summary
  --force                   Overwrite an existing output file

MODEL OUTPUT CONTRACT
  {"sentiment":"positive|neutral|negative|mixed","topics":["allowed label"],"urgent":false}
  Max 3 topics, each must exactly match --topics. Invalid output is retried.

RELIABILITY
  --concurrency <n>         Parallel requests (default 3)
  --retries <n>             Retries for timeout/429/5xx (default 3)
  --format-retries <n>      Extra attempts when model breaks JSON/labels (default 2)
  --timeout-ms <n>          Per-request timeout (default 120000)
  --retry-base-ms <n>       Backoff base (default 800)
  --max-tokens <n>          Optional output cap; leave unset for reasoning models
  --temperature <number>    Optional; omitted by default
  --cache-dir <dir>         Default .review-labeler-cache
  --no-cache                Disable cache
  --quiet
  -h, --help
  -v, --version

EXAMPLE
  AI_API_KEY=sk-xxx AI_BASE_URL=https://mysuanli.top/v1 AI_MODEL=gpt-6.1-sol \\
    review-batch-labeler --input reviews.csv --text-column review --out labeled.csv \\
    --topics "物流,质量,续航,客服,价格,其他" --summary summary.json
`;

function parseNumber(value, name, { integer = false, min = 0 } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number) || (integer && !Number.isInteger(number)) || number < min) {
    throw new UsageError(`${name} requires ${integer ? "an integer" : "a number"} >= ${min}.`);
  }
  return number;
}

export function parseArgs(argv, env = process.env) {
  const options = {
    input: null, out: null, summary: null, textColumn: null,
    topics: "物流,质量,功能,价格,客服,其他", limit: null, force: false,
    baseUrl: env.AI_BASE_URL || null, model: env.AI_MODEL || null, apiKey: env.AI_API_KEY || null,
    concurrency: 3, retries: 3, formatRetries: 2, timeoutMs: 120000, retryBaseMs: 800,
    maxTokens: null, temperature: null, cacheDir: ".review-labeler-cache", useCache: true,
    quiet: false, help: false, version: false,
  };
  const valueFlags = new Set(["--input", "-i", "--out", "-o", "--summary", "--text-column", "--topics", "--limit", "--base-url", "--model", "--concurrency", "--retries", "--format-retries", "--timeout-ms", "--retry-base-ms", "--max-tokens", "--temperature", "--cache-dir"]);
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inline = null;
    if (arg.startsWith("--") && arg.includes("=")) {
      const at = arg.indexOf("=");
      inline = arg.slice(at + 1);
      arg = arg.slice(0, at);
    }
    const take = () => {
      if (inline !== null) return inline;
      if (i + 1 >= argv.length) throw new UsageError(`Missing value for ${arg}.`);
      return argv[++i];
    };
    if (!arg.startsWith("-")) throw new UsageError(`Unexpected positional argument: ${arg}. Use --input and --text-column.`);
    if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg === "-v" || arg === "--version") options.version = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--no-cache") options.useCache = false;
    else if (arg === "--quiet") options.quiet = true;
    else if (arg === "--input" || arg === "-i") options.input = take();
    else if (arg === "--out" || arg === "-o") options.out = take();
    else if (arg === "--summary") options.summary = take();
    else if (arg === "--text-column") options.textColumn = take();
    else if (arg === "--topics") options.topics = take();
    else if (arg === "--limit") options.limit = parseNumber(take(), arg, { integer: true, min: 1 });
    else if (arg === "--base-url") options.baseUrl = take();
    else if (arg === "--model") options.model = take();
    else if (arg === "--cache-dir") options.cacheDir = take();
    else if (arg === "--max-tokens") options.maxTokens = parseNumber(take(), arg, { integer: true, min: 1 });
    else if (arg === "--temperature") options.temperature = parseNumber(take(), arg);
    else if (arg === "--concurrency") options.concurrency = parseNumber(take(), arg, { integer: true, min: 1 });
    else if (arg === "--retries") options.retries = parseNumber(take(), arg, { integer: true });
    else if (arg === "--format-retries") options.formatRetries = parseNumber(take(), arg, { integer: true });
    else if (arg === "--timeout-ms") options.timeoutMs = parseNumber(take(), arg, { integer: true, min: 1000 });
    else if (arg === "--retry-base-ms") options.retryBaseMs = parseNumber(take(), arg, { integer: true });
    else if (valueFlags.has(arg)) throw new UsageError(`Unsupported form for ${arg}.`);
    else throw new UsageError(`Unknown option: ${arg}. Run with --help.`);
  }
  return options;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function buildMessages(text, allowedTopics) {
  return [
    {
      role: "system",
      content:
        "You classify product or service feedback. Return exactly one compact JSON object and nothing else. " +
        'Schema: {"sentiment":"positive|neutral|negative|mixed","topics":["label"],"urgent":boolean}. ' +
        `topics must contain 1 to 3 distinct items copied exactly from this allowed list: ${JSON.stringify(allowedTopics)}. ` +
        "Sentiment definitions: positive means clear satisfaction or praise; negative means a clear complaint or bad experience, even if neutral facts are also present; " +
        'mixed means both clear positive and clear negative points appear; neutral means factual or undecided text with no clear praise or complaint (do not infer satisfaction from a neutral status update). ' +
        "urgent is true only for explicit safety risk, threats, fraud, serious harm, or a severe escalation demand; otherwise false. " +
        "Do not invent facts. Never wrap the JSON in Markdown fences.",
    },
    { role: "user", content: JSON.stringify({ text }) },
  ];
}

export function parseClassification(content, allowedTopics) {
  let output = String(content).trim();
  const fenced = output.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
  if (fenced) output = fenced[1];
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new FormatError("Response was not valid JSON.");
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new FormatError("Response JSON must be an object.");
  const sentiment = typeof parsed.sentiment === "string" ? parsed.sentiment.trim().toLowerCase() : "";
  if (!SENTIMENTS.has(sentiment)) throw new FormatError(`Invalid sentiment: ${JSON.stringify(parsed.sentiment)}.`);
  if (!Array.isArray(parsed.topics) || parsed.topics.length < 1 || parsed.topics.length > 3) throw new FormatError("topics must be an array with 1 to 3 items.");
  const allowed = new Set(allowedTopics);
  const topics = [];
  for (const raw of parsed.topics) {
    if (typeof raw !== "string" || !allowed.has(raw.trim())) throw new FormatError(`Topic is not in allowed list: ${JSON.stringify(raw)}.`);
    const label = raw.trim();
    if (!topics.includes(label)) topics.push(label);
  }
  if (typeof parsed.urgent !== "boolean") throw new FormatError("urgent must be a boolean.");
  return { sentiment, topics, urgent: parsed.urgent };
}

async function readJsonIfExists(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    return null;
  }
}

async function writeAtomic(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, value, "utf8");
  await fs.rename(temp, filePath);
}

function addUsage(total, usage) {
  if (!usage) return;
  for (const key of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
    if (Number.isFinite(usage[key])) total[key] = (total[key] ?? 0) + usage[key];
  }
}

export async function runCli(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const options = parseArgs(argv, env);
    if (options.help) { stdout.write(HELP); return 0; }
    if (options.version) { stdout.write(`${VERSION}\n`); return 0; }
    if (!options.input || !options.out || !options.textColumn) throw new UsageError("--input, --text-column and --out are required.");
    if (!options.baseUrl || !options.model || !options.apiKey) throw new UsageError("Set AI_BASE_URL, AI_MODEL and AI_API_KEY (or --base-url/--model).");
    const allowedTopics = [...new Set(options.topics.split(/[,，]/).map((s) => s.trim()).filter(Boolean))];
    if (allowedTopics.length === 0) throw new UsageError("--topics must contain at least one label.");
    const inputPath = path.resolve(options.input);
    const outPath = path.resolve(options.out);
    const cacheDir = options.useCache ? path.resolve(options.cacheDir) : null;
    if (!options.force) {
      try { await fs.access(outPath); throw new UsageError(`Output already exists: ${options.out}. Use --force to overwrite.`); }
      catch (error) { if (error instanceof UsageError) throw error; }
    }
    let table;
    try { table = tableFromCsv(await fs.readFile(inputPath, "utf8")); }
    catch (error) { throw new UsageError(`Input CSV problem: ${error.message}`); }
    const { header, rows: allRows } = table;
    if (!header.includes(options.textColumn)) throw new UsageError(`Text column not found: ${options.textColumn}. Available: ${header.join(", ")}`);
    const conflicts = [...header.filter((name) => AI_COLUMNS.includes(name)), ...AI_COLUMNS.filter((name) => header.includes(name))];
    if (conflicts.length) throw new UsageError(`Input already contains reserved output column: ${[...new Set(conflicts)].join(", ")}`);
    const rows = options.limit ? allRows.slice(0, options.limit) : allRows;
    const log = options.quiet ? () => {} : (line) => stdout.write(`${line}\n`);
    const endpoint = options.baseUrl.replace(/\/+$/, "") + (/\/chat\/completions$/i.test(options.baseUrl) ? "" : "/chat/completions");
    const stats = { rowsTotal: rows.length, ok: 0, failed: 0, empty: 0, apiCalls: 0, cacheHits: 0, formatFailures: 0, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } };
    if (cacheDir) await fs.mkdir(cacheDir, { recursive: true });
    const results = new Array(rows.length);
    let cursor = 0;

    async function worker() {
      while (true) {
        const index = cursor++;
        if (index >= rows.length) return;
        const text = String(rows[index][options.textColumn] ?? "").trim();
        if (!text) { results[index] = { status: "empty", error: "", result: null }; stats.empty += 1; continue; }
        const key = sha256(JSON.stringify({ version: CACHE_VERSION, promptVersion: PROMPT_VERSION, endpoint, model: options.model, allowedTopics, text }));
        const cacheFile = cacheDir ? path.join(cacheDir, `${key}.json`) : null;
        try {
          if (cacheFile) {
            const cached = await readJsonIfExists(cacheFile);
            if (cached?.version === CACHE_VERSION && cached.result) {
              results[index] = { status: "ok", error: "", result: cached.result };
              stats.ok += 1; stats.cacheHits += 1; continue;
            }
          }
          let classification = null;
          let lastError = null;
          for (let attempt = 0; attempt <= options.formatRetries; attempt++) {
            stats.apiCalls += 1;
            const response = await chatCompletion({
              baseUrl: options.baseUrl, apiKey: options.apiKey, model: options.model,
              messages: buildMessages(text, allowedTopics), temperature: options.temperature,
              maxTokens: options.maxTokens, timeoutMs: options.timeoutMs, retries: options.retries, retryBaseMs: options.retryBaseMs,
            });
            addUsage(stats.usage, response.usage);
            try { classification = parseClassification(response.content, allowedTopics); break; }
            catch (error) { lastError = error; if (error instanceof FormatError) stats.formatFailures += 1; }
          }
          if (!classification) throw lastError ?? new FormatError("Classification failed.");
          if (cacheFile) await writeAtomic(cacheFile, JSON.stringify({ version: CACHE_VERSION, result: classification }));
          results[index] = { status: "ok", error: "", result: classification };
          stats.ok += 1;
        } catch (error) {
          const message = error instanceof ApiError && error.status === 429 ? `${error.message} (upstream rate/quota limit)` : error.message;
          results[index] = { status: "error", error: message.slice(0, 500), result: null };
          stats.failed += 1;
          log(`[error] data row ${index + 1}: ${message.slice(0, 180)}`);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(options.concurrency, Math.max(rows.length, 1)) }, () => worker()));

    const mergedRows = rows.map((row, index) => {
      const item = results[index];
      return [...header.map((name) => row[name]),
        item.result?.sentiment ?? "", item.result?.topics.join(";") ?? "", item.result ? String(item.result.urgent) : "",
        item.status, item.error];
    });
    await writeAtomic(outPath, stringifyCsv([...header, ...AI_COLUMNS], mergedRows));
    const summary = { version: VERSION, generatedAt: new Date().toISOString(), model: options.model, allowedTopics,
      total: rows.length, ok: stats.ok, failed: stats.failed, empty: stats.empty,
      sentiment: Object.fromEntries([...SENTIMENTS].map((s) => [s, results.filter((r) => r.result?.sentiment === s).length])),
      topics: Object.fromEntries(allowedTopics.map((topic) => [topic, results.filter((r) => r.result?.topics.includes(topic)).length])),
      urgent: results.filter((r) => r.result?.urgent === true).length,
      apiCalls: stats.apiCalls, cacheHits: stats.cacheHits, formatFailures: stats.formatFailures, usage: stats.usage };
    if (options.summary) await writeAtomic(path.resolve(options.summary), JSON.stringify(summary, null, 2) + "\n");
    log(`Done: ${stats.ok} labeled, ${stats.failed} failed, ${stats.empty} empty; ${stats.apiCalls} API call(s), ${stats.cacheHits} cache hit(s).`);
    log(`Sentiment: positive=${summary.sentiment.positive}, neutral=${summary.sentiment.neutral}, negative=${summary.sentiment.negative}, mixed=${summary.sentiment.mixed}; urgent=${summary.urgent}.`);
    log("Topics: " + allowedTopics.map((topic) => `${topic}=${summary.topics[topic]}`).join(", "));
    log(`Actual reported usage: input ${stats.usage.prompt_tokens}, output ${stats.usage.completion_tokens} tokens. Output: ${path.relative(process.cwd(), outPath)}`);
    return stats.failed > 0 ? 1 : 0;
  } catch (error) {
    if (error instanceof UsageError) { stderr.write(`Error: ${error.message}\nRun with --help for usage.\n`); return 2; }
    stderr.write(`Error: ${error.message}\n`);
    return 1;
  }
}
