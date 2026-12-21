import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tableFromCsv } from "../src/csv.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binary = path.join(root, "bin", "review-batch-labeler.mjs");

function run(args, { cwd, env = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binary, ...args], { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("CLI labels CSV reviews, retries malformed JSON, caches valid rows and preserves original columns", async (t) => {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "review-batch-labeler-test-"));
  t.after(() => fs.rm(work, { recursive: true, force: true }));
  const input = 'id,review,来源\r\n1,"物流很快，但电池没电","测试"\r\n2,"电池鼓包还发烫，太危险","测试"\r\n3,"",普通\r\n';
  await fs.writeFile(path.join(work, "reviews.csv"), input, "utf8");
  let requests = 0;
  const seenKeys = [];
  const attemptsByText = new Map();
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests += 1;
    const parsed = JSON.parse(raw);
    seenKeys.push(req.headers.authorization);
    const text = JSON.parse(parsed.messages[1].content).text;
    const attempt = (attemptsByText.get(text) ?? 0) + 1;
    attemptsByText.set(text, attempt);
    let content;
    if (text.includes("物流") && attempt === 1) {
      content = "Not valid JSON at all";
    } else if (text.includes("物流")) {
      content = JSON.stringify({ sentiment: "mixed", topics: ["物流", "客服"], urgent: false });
    } else if (attempt === 1) {
      content = "{\"sentiment\":\"negative\",\"topics\":[\"不存在的标签\"],\"urgent\":true}";
    } else {
      content = JSON.stringify({ sentiment: "negative", topics: ["续航", "其他"], urgent: true });
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = { AI_API_KEY: "mock-key", AI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, AI_MODEL: "mock-gpt" };
  const args = ["--input", "reviews.csv", "--text-column", "review", "--out", "out/labeled.csv", "--topics", "物流,续航,客服,其他", "--summary", "out/summary.json", "--retry-base-ms", "1"];
  const first = await run(args, { cwd: work, env });
  assert.equal(first.code, 0, first.stderr + first.stdout);
  const table = tableFromCsv(await fs.readFile(path.join(work, "out", "labeled.csv"), "utf8"));
  assert.deepEqual(table.header, ["id", "review", "来源", "ai_sentiment", "ai_topics", "ai_urgent", "ai_status", "ai_error"]);
  assert.equal(table.rows.length, 3);
  assert.equal(table.rows[0].ai_sentiment, "mixed");
  assert.equal(table.rows[0].ai_topics, "物流;客服");
  assert.equal(table.rows[0].ai_urgent, "false");
  assert.equal(table.rows[0].ai_status, "ok");
  assert.equal(table.rows[1].ai_urgent, "true");
  assert.equal(table.rows[1].来源, "测试");
  assert.equal(table.rows[2].ai_status, "empty");
  const summary = JSON.parse(await fs.readFile(path.join(work, "out", "summary.json"), "utf8"));
  assert.equal(summary.ok, 2);
  assert.equal(summary.empty, 1);
  assert.equal(summary.formatFailures, 2, "one malformed JSON and one unknown label");
  assert.equal(summary.urgent, 1);
  assert.equal(summary.usage.prompt_tokens, 400);
  assert.equal(seenKeys.every((value) => value === "Bearer mock-key"), true);
  assert.equal(requests, 4, "one malformed response + one retry for row 1, one malformed + one retry for row 2");

  const second = await run([...args, "--force"], { cwd: work, env });
  assert.equal(second.code, 0, second.stderr + second.stdout);
  assert.equal(requests, 4, "second run should use cached valid rows");
  assert.match(second.stdout, /2 cache hit/);
  const again = tableFromCsv(await fs.readFile(path.join(work, "out", "labeled.csv"), "utf8"));
  assert.equal(again.rows[0].ai_topics, "物流;客服");
});
