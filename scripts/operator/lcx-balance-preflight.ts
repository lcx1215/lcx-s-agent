/**
 * Balance preflight: answer "did the top-up land?" without guessing from 402s.
 *
 * Today the system has no proactive balance check. The only signal is a 402 on
 * the next model call, which then writes a 15-minute payment cooldown. An owner
 * who just topped up cannot tell whether the system will recover without
 * waiting for a real call to fail (or not). This read-only operator asks the
 * provider's balance endpoint directly through the same declared egress as the
 * model path, and reports a three-state verdict.
 *
 * Critical semantics (state-destroying shape avoided):
 * - "read it and saw nothing" is NOT "no money". An unreadable/blocked/missing
 *   balance response is `unknown`, never `unfunded`.
 * - This tool never touches the payment cooldown files or any business state.
 *   It only writes its own observable receipt.
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFinanceUncachedFetch } from "../../src/agents/finance-write-transport.js";
import { loadConfig } from "../../src/config/config.js";
import { DEFAULT_WORKSPACE_LOG_DIR } from "./lcx-local-paths.ts";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const LATEST_PATH = path.join(DEFAULT_WORKSPACE_LOG_DIR, "lcx-balance-preflight-latest.json");
const JSONL_PATH = path.join(DEFAULT_WORKSPACE_LOG_DIR, "lcx-balance-preflight.jsonl");
const BALANCE_URL = "https://api.deepseek.com/user/balance";
const PROVIDER_ID = "custom-api-deepseek-com";
const DEFAULT_TIMEOUT_MS = 15_000;

type Verdict = "funded" | "unfunded" | "unknown";

type BalancePreflightReceipt = {
  schemaVersion: "lcx_balance_preflight_v1";
  runId: string;
  checkedAt: string;
  boundary: "local_balance_preflight_only";
  provider: string;
  endpoint: string;
  verdict: Verdict;
  isAvailable: boolean | null;
  balances: Array<{
    currency: string;
    totalBalance: string;
    grantedBalance: string;
    toppedUpBalance: string;
  }>;
  httpStatus: number | null;
  keyPresent: boolean;
  egressNote: string;
  reason: string;
  nextAction: string;
  configSha256: string;
  liveTouched: false;
  providerConfigTouched: false;
  protectedMemoryTouched: false;
  paymentCooldownTouched: false;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function newRunId(): string {
  return `bp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function readProviderKey(): string | undefined {
  const cfg = loadConfig();
  const provider = (cfg.models?.providers as Record<string, { apiKey?: string }> | undefined)?.[
    PROVIDER_ID
  ];
  return typeof provider?.apiKey === "string" && provider.apiKey.trim()
    ? provider.apiKey
    : undefined;
}

export function classify(
  status: number | null,
  parsed: unknown,
): {
  verdict: Verdict;
  isAvailable: boolean | null;
  balances: BalancePreflightReceipt["balances"];
  reason: string;
} {
  if (status === null) {
    return { verdict: "unknown", isAvailable: null, balances: [], reason: "no_http_response" };
  }
  if (status === 401 || status === 403) {
    return { verdict: "unknown", isAvailable: null, balances: [], reason: `auth_http_${status}` };
  }
  if (status !== 200) {
    return {
      verdict: "unknown",
      isAvailable: null,
      balances: [],
      reason: `unexpected_http_${status}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      verdict: "unknown",
      isAvailable: null,
      balances: [],
      reason: "balance_response_not_object",
    };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.is_available !== "boolean") {
    return { verdict: "unknown", isAvailable: null, balances: [], reason: "is_available_missing" };
  }
  const balances: BalancePreflightReceipt["balances"] = [];
  if (Array.isArray(record.balance_infos)) {
    for (const item of record.balance_infos) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const info = item as Record<string, unknown>;
      if (
        typeof info.currency === "string" &&
        typeof info.total_balance === "string" &&
        typeof info.granted_balance === "string" &&
        typeof info.topped_up_balance === "string"
      ) {
        balances.push({
          currency: info.currency,
          totalBalance: info.total_balance,
          grantedBalance: info.granted_balance,
          toppedUpBalance: info.topped_up_balance,
        });
      }
    }
  }
  return {
    verdict: record.is_available ? "funded" : "unfunded",
    isAvailable: record.is_available,
    balances,
    reason: record.is_available ? "provider_reports_available" : "provider_reports_unavailable",
  };
}

type CliOptions = { json: boolean; write: boolean; timeoutMs: number };

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = { json: false, write: false, timeoutMs: DEFAULT_TIMEOUT_MS };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--write") {
      options.write = true;
    } else if (arg === "--timeout-ms") {
      const value = Number(args[++index]);
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error("--timeout-ms must be a positive integer");
      }
      options.timeoutMs = Math.min(value, 60_000);
    } else if (arg === "--help" || arg === "-h") {
      throw new Error(
        [
          "Usage: node --import tsx scripts/operator/lcx-balance-preflight.ts [--json] [--write] [--timeout-ms N]",
          "",
          "Read-only provider balance check. Three states: funded / unfunded / unknown.",
          "An unreadable response is always `unknown`, never `unfunded`.",
          "Never writes payment cooldowns, provider config, protected memory, or business state.",
        ].join("\n"),
      );
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const key = readProviderKey();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("balance_timeout")), options.timeoutMs);

  let status: number | null = null;
  let parsed: unknown;
  let transportError: string | undefined;
  try {
    if (!key) {
      throw new Error("provider_api_key_missing");
    }
    // createFinanceUncachedFetch reuses the declared finance egress (LCX_FINANCE_HTTP_PROXY
    // three-state decision) and never inherits ambient proxy silently.
    const fetchOnce = createFinanceUncachedFetch({
      directory: path.join(REPO_ROOT, "state", "finance"),
    });
    const response = await fetchOnce(BALANCE_URL, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: controller.signal,
    });
    status = response.status;
    if (status === 200) {
      try {
        parsed = JSON.parse(response.body);
      } catch {
        parsed = undefined;
        transportError = "balance_body_not_json";
      }
    }
  } catch (error) {
    transportError =
      error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
  } finally {
    clearTimeout(timer);
  }

  const classification = classify(status, parsed);
  const reason = classification.reason;
  const receipt: BalancePreflightReceipt = {
    schemaVersion: "lcx_balance_preflight_v1",
    runId: newRunId(),
    checkedAt: new Date().toISOString(),
    boundary: "local_balance_preflight_only",
    provider: PROVIDER_ID,
    endpoint: BALANCE_URL,
    verdict: classification.verdict,
    isAvailable: classification.isAvailable,
    balances: classification.balances,
    httpStatus: status,
    keyPresent: Boolean(key),
    egressNote:
      "uses the declared finance egress (LCX_FINANCE_HTTP_PROXY); ambient proxy is not trusted",
    reason: transportError && classification.verdict === "unknown" ? transportError : reason,
    nextAction:
      classification.verdict === "funded"
        ? "top-up confirmed; next model call will no longer be blocked by payment"
        : classification.verdict === "unfunded"
          ? "provider still reports unavailable; owner must top up, cooldown is only a consequence"
          : "could not read balance; do not conclude 'no money' — inspect transport/config",
    configSha256: sha256(`${PROVIDER_ID}|${BALANCE_URL}`),
    liveTouched: false,
    providerConfigTouched: false,
    protectedMemoryTouched: false,
    paymentCooldownTouched: false,
  };

  const text = JSON.stringify(receipt, null, 2);
  if (options.write) {
    await fs.mkdir(DEFAULT_WORKSPACE_LOG_DIR, { recursive: true });
    await fs.appendFile(JSONL_PATH, `${JSON.stringify(receipt)}\n`, "utf8");
    await fs.writeFile(LATEST_PATH, `${text}\n`, "utf8");
  }
  if (options.json) {
    process.stdout.write(`${text}\n`);
  } else {
    process.stdout.write(`balance: ${receipt.verdict} (is_available=${receipt.isAvailable})\n`);
  }
  // unknown is a valid outcome: this is a read, not a gate. Exit 0 unless a
  // hard config error (missing key) makes the check meaningless.
  if (!key) {
    process.exitCode = 2;
  }
}

// Direct invocation guard: importing this module for unit tests must not fire a
// real provider call. tsx resolves argv[1] to the script path in ESM runs.
const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await main();
}
