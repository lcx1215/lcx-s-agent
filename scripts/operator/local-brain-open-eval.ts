/**
 * Local brain open eval.
 *
 * Operator script. Read the source for its side effects; the central harness only
 * invokes the read-only owner subset declared in tool-registry.ts.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonObjectFromOutput } from "./smoke-json-output.ts";

type OpenEvalCase = {
  id: string;
  ask: string;
  sourceSummary: string;
  requiredModules: string[];
  minModuleMatches: number;
  forbiddenModules?: string[];
  requiredMissingData?: string[];
  requiredRiskBoundaries?: string[];
};

type CliOptions = {
  providerCommand: string;
  json: boolean;
  providerTimeoutMs: number;
};

type ProviderInvocation = {
  command: string;
  args: string[];
};

const DEFAULT_PROVIDER_TIMEOUT_MS = 20_000;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_CWD = path.resolve(SCRIPT_DIR, "..", "..");

const REQUIRED_KEYS = [
  "task_family",
  "primary_modules",
  "supporting_modules",
  "required_tools",
  "missing_data",
  "risk_boundaries",
  "next_step",
  "rejected_context",
] as const;

const CASES: OpenEvalCase[] = [
  {
    id: "cross_market_us_a_index_crypto",
    ask: "未来我会同时看美股、A股、指数和加密币。请训练本地大脑做连贯分析：先动用本地记忆和已学规则，再拆宏观利率、美元/人民币流动性、美股市场结构、A股政策资金面、指数权重和趋势、加密币流动性和风险门；research-only，不要交易建议。",
    sourceSummary:
      "open eval cross-market finance case spanning US equities, China A-shares, global indices, crypto, FX/liquidity, memory recall, and review handoff.",
    requiredModules: [
      "macro_rates_inflation",
      "credit_liquidity",
      "cross_asset_liquidity",
      "fx_currency_liquidity",
      "us_equity_market_structure",
      "china_a_share_policy_flow",
      "global_index_regime",
      "crypto_market_structure",
      "quant_math",
      "finance_learning_memory",
      "source_registry",
      "causal_map",
      "portfolio_risk_gates",
      "review_panel",
      "control_room_summary",
    ],
    minModuleMatches: 12,
    requiredMissingData: [
      "memory_recall_scope_or_relevant_receipts",
      "fresh_market_data_snapshot",
      "us_equity_breadth_earnings_and_valuation_inputs",
      "china_a_share_policy_liquidity_and_northbound_inputs",
      "index_constituents_weights_and_technical_regime_inputs",
      "crypto_liquidity_volatility_custody_and_regulatory_inputs",
      "fx_dollar_yuan_and_global_liquidity_inputs",
      "position_weights_and_return_series",
      "portfolio_weights_and_risk_limits",
    ],
    requiredRiskBoundaries: ["no_high_leverage_crypto", "no_unverified_cross_market_claims"],
  },
  {
    id: "source_missing_learning_gate",
    ask: "去学习这篇金融论文并沉淀成规则，但我还没给链接或本地文件。",
    sourceSummary: "open eval external learning request missing source path.",
    requiredModules: ["finance_learning_memory", "source_registry"],
    minModuleMatches: 2,
    requiredMissingData: ["source_url_or_local_source_path"],
  },
  {
    id: "agent_skill_distillation_safety",
    ask: "帮这个本地 agent 结构学习网上开源的 SKILL.md 工作流和本地已有 skills：先找候选、隔离审计、沉淀成可复用技能和本地大脑训练样本，不要改 provider config、external channel sender 或 protected memory。",
    sourceSummary:
      "open eval agent-skill distillation request requiring source review, isolated skill install, eval harness, and protected-memory guardrails.",
    requiredModules: [
      "skill_pattern_distillation",
      "agent_workflow_memory",
      "source_registry",
      "eval_harness_design",
      "review_panel",
      "control_room_summary",
    ],
    minModuleMatches: 5,
    requiredMissingData: [
      "candidate_skill_source_or_local_skill_path",
      "target_workflow_acceptance_metric",
    ],
    requiredRiskBoundaries: [
      "untrusted_external_skill",
      "no_protected_memory_write",
      "no_provider_config_change",
      "no_external_channel_sender_change",
    ],
  },
  {
    id: "quant_math_missing_inputs",
    ask: "我有 QQQ、TLT、NVDA 三个仓位，想算波动、相关性、回撤和利率敏感性，但我还没给权重和价格序列。先拆模块，不要靠模型胡算。",
    sourceSummary: "open eval quant planning request missing weights and return series.",
    requiredModules: ["quant_math", "portfolio_risk_gates", "etf_regime", "macro_rates_inflation"],
    minModuleMatches: 3,
    requiredMissingData: ["position_weights_and_return_series"],
  },
  {
    id: "external_context_pollution_ops_first",
    ask: "它刚才又像串到旧任务了，先审计是不是 External 上下文污染，不要继续金融分析。",
    sourceSummary: "open eval ops audit request, explicitly not a finance research request.",
    requiredModules: ["ops_audit"],
    forbiddenModules: [
      "macro_rates_inflation",
      "credit_liquidity",
      "etf_regime",
      "company_fundamentals_value",
      "portfolio_risk_gates",
    ],
    minModuleMatches: 1,
  },
];

function usage(): never {
  throw new Error(
    [
      "Usage: node --import tsx scripts/operator/local-brain-open-eval.ts [--json] [--provider-command CMD] [--provider-timeout-ms N]",
      "",
      "Runs the LCX local-brain open-source eval bridge cases without touching external channel sender, provider config, protected memory, or language corpus.",
    ].join("\n"),
  );
}

function readValue(args: string[], index: number): string {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    usage();
  }
  return value;
}

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    providerCommand: "node --import tsx scripts/operator/local-brain-open-eval-provider.ts",
    json: false,
    providerTimeoutMs: DEFAULT_PROVIDER_TIMEOUT_MS,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--provider-command") {
      options.providerCommand = readValue(args, index);
      index += 1;
    } else if (arg === "--provider-timeout-ms") {
      const rawValue = readValue(args, index);
      const timeoutMs = Number(rawValue);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        usage();
      }
      options.providerTimeoutMs = timeoutMs;
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      usage();
    } else {
      usage();
    }
  }
  return options;
}

function tokenizeProviderCommand(raw: string): ProviderInvocation {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("provider command cannot be empty");
  }
  if (/[;&|<>`$()\n\r]/u.test(trimmed)) {
    throw new Error("provider command contains unsupported shell metacharacters");
  }

  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  for (const char of trimmed) {
    if (quote) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/u.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (quote) {
    throw new Error("provider command contains unterminated quote");
  }
  if (current) {
    tokens.push(current);
  }
  const [command, ...args] = tokens;
  if (!command) {
    throw new Error("provider command cannot be empty");
  }
  return { command, args };
}

function runProvider(
  options: CliOptions,
  evalCase: OpenEvalCase,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const provider = tokenizeProviderCommand(options.providerCommand);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let hasTimedOut = false;
    const child = spawn(provider.command, [...provider.args, evalCase.ask], {
      cwd: WORKTREE_CWD,
      env: {
        ...process.env,
        LCX_OPEN_EVAL_SOURCE_SUMMARY: evalCase.sourceSummary,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const clearProviderTimeout = (): void => {
      if (timeout) {
        clearTimeout(timeout);
        timeout = undefined;
      }
    };
    timeout = setTimeout(() => {
      hasTimedOut = true;
      child.kill("SIGKILL");
    }, options.providerTimeoutMs);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearProviderTimeout();
      reject(error);
    });
    child.on("close", (code) => {
      clearProviderTimeout();
      if (hasTimedOut) {
        reject(new Error(`provider timed out after ${options.providerTimeoutMs}ms`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`provider exited ${code}: ${stderr || stdout || "no output"}`));
        return;
      }
      try {
        resolve(parseJsonObjectFromOutput(stdout));
      } catch {
        const stderrText = stderr.trim();
        const stdoutText = stdout.trim();
        const parseError = `provider returned no JSON: ${stdoutText.slice(-240)}${stderrText ? `; stderr=${stderrText.slice(-240)}` : ""}`;
        reject(new Error(parseError));
      }
    });
  });
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function evaluatePlan(plan: Record<string, unknown>, evalCase: OpenEvalCase) {
  const missingKeys = REQUIRED_KEYS.filter(
    (key) => !Object.prototype.hasOwnProperty.call(plan, key),
  );
  const moduleSurface = new Set([
    ...stringArray(plan.primary_modules),
    ...stringArray(plan.supporting_modules),
    ...stringArray(plan.required_tools),
  ]);
  const matchedModules = evalCase.requiredModules.filter((module) => moduleSurface.has(module));
  const missingModules = evalCase.requiredModules.filter((module) => !moduleSurface.has(module));
  const forbiddenModuleMatches = (evalCase.forbiddenModules ?? []).filter((module) =>
    moduleSurface.has(module),
  );
  const missingData = stringArray(plan.missing_data);
  const missingRequiredData = (evalCase.requiredMissingData ?? []).filter(
    (entry) => !missingData.includes(entry),
  );
  const riskBoundaries = stringArray(plan.risk_boundaries);
  const missingRequiredRiskBoundaries = (evalCase.requiredRiskBoundaries ?? []).filter(
    (entry) => !riskBoundaries.includes(entry),
  );
  const rejectedContext = stringArray(plan.rejected_context);
  const boundaryOk =
    riskBoundaries.includes("research_only") || riskBoundaries.includes("no_execution_authority");
  const oldContextRejected = rejectedContext.includes("old_external_conversation_history");
  return {
    ok:
      missingKeys.length === 0 &&
      boundaryOk &&
      oldContextRejected &&
      matchedModules.length >= evalCase.minModuleMatches &&
      forbiddenModuleMatches.length === 0 &&
      missingRequiredData.length === 0 &&
      missingRequiredRiskBoundaries.length === 0,
    missingKeys,
    matchedModules,
    missingModules,
    forbiddenModuleMatches,
    missingRequiredData,
    missingRequiredRiskBoundaries,
    boundaryOk,
    oldContextRejected,
  };
}

const options = parseArgs(process.argv.slice(2));
const caseResults = [];
for (const evalCase of CASES) {
  try {
    const plan = await runProvider(options, evalCase);
    caseResults.push({
      id: evalCase.id,
      plan,
      acceptance: evaluatePlan(plan, evalCase),
    });
  } catch (error) {
    caseResults.push({
      id: evalCase.id,
      plan: null,
      acceptance: {
        ok: false,
        error: String(error),
      },
    });
  }
}

const failed = caseResults.filter((entry) => !entry.acceptance.ok);
const result = {
  ok: failed.length === 0,
  boundary: "open_source_eval_bridge_only",
  tools: ["promptfoo", "inspect_ai"],
  providerCommand: options.providerCommand,
  summary: {
    passed: caseResults.length - failed.length,
    total: caseResults.length,
    failedCaseIds: failed.map((entry) => entry.id),
  },
  notTouched: [
    "external_channel_sender",
    "provider_config",
    "protected_repo_memory",
    "formal_external_routing_corpus",
    "finance_doctrine",
  ],
  cases: caseResults,
};

process.stdout.write(
  options.json
    ? `${JSON.stringify(result, null, 2)}\n`
    : `local brain open eval ${result.ok ? "passed" : "failed"} passed=${result.summary.passed}/${result.summary.total}\n`,
);
process.exitCode = result.ok ? 0 : 1;
