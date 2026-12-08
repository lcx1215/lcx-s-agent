#!/usr/bin/env node
/**
 * Minimal rubric judge: reads a grading prompt on stdin, asks DeepSeek, prints the
 * raw reply on stdout. This is the `--judge-command` target for lcx-agent-eval's
 * llm_rubric grader — the runner injects the judge rather than building one in,
 * so this stays a thin, swappable adapter.
 *
 * Why a separate file: the eval runner must not assume a provider. Keeping the
 * provider call here means a judge outage is an environment fact (cases skip),
 * not a product regression, exactly as the runner's contract requires.
 *
 * Key source: the same 0600 openclaw.json the DSH wrapper reads, so no new secret
 * is introduced and nothing is printed back. Model is deliberately the cheapest
 * chat model: grading is classification, not reasoning.
 *
 * Usage (as judge): node ops/probes/rubric-judge-deepseek.mjs
 * Env: LCX_JUDGE_MODEL (default deepseek-chat), LCX_JUDGE_TIMEOUT_MS (default 90000)
 */
import fs from "node:fs";
import path from "node:path";

const CONFIG = path.join(process.env.HOME ?? "", ".openclaw", "openclaw.json");
const MODEL = process.env.LCX_JUDGE_MODEL ?? "deepseek-chat";
const TIMEOUT_MS = Number(process.env.LCX_JUDGE_TIMEOUT_MS ?? 90_000);

function readKey() {
  const raw = fs.readFileSync(CONFIG, "utf8");
  const json = JSON.parse(raw);
  const key = json?.models?.providers?.["custom-api-deepseek-com"]?.apiKey;
  if (typeof key !== "string" || key.length === 0) {
    throw new Error("no deepseek api key in openclaw.json");
  }
  return key;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

const prompt = (await readStdin()).trim();
if (!prompt) {
  process.stderr.write("rubric-judge: empty prompt on stdin\n");
  process.exit(2);
}

const key = readKey();
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

try {
  const response = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0,
      max_tokens: 800,
      messages: [
        {
          role: "system",
          content:
            "You are a strict grader. Reply with only the JSON verdict the user's instructions ask for. No prose, no markdown fences.",
        },
        { role: "user", content: prompt },
      ],
    }),
    signal: controller.signal,
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    process.stderr.write(`rubric-judge: http ${response.status} ${body.slice(0, 200)}\n`);
    process.exit(3);
  }
  const payload = await response.json();
  const text = payload?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || text.trim().length === 0) {
    process.stderr.write("rubric-judge: empty completion\n");
    process.exit(4);
  }
  process.stdout.write(text.trim());
} finally {
  clearTimeout(timer);
}
