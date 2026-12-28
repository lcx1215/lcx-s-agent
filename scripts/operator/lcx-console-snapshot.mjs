#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
/**
 * Build the public read-only snapshot consumed by the LCX trading console.
 *
 * Entry:   node scripts/operator/lcx-console-snapshot.mjs
 * Output:  apps/web/lcx-trading-console/public/data.json
 * Contract: lcx_public_console_v1 (allowlisted public projection)
 * Boundary: no account IDs, no credentials, no internal reasoning or paths.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(here, "../..");
const defaultOutFile = path.join(defaultRepoRoot, "apps/web/lcx-trading-console/public/data.json");

const readJson = (stateDir, name, fallback = {}) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, name), "utf8"));
  } catch {
    return fallback;
  }
};

const readJsonl = (stateDir, name) =>
  fs
    .readFileSync(path.join(stateDir, name), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const mtimeIso = (stateDir, name) => {
  const p = path.join(stateDir, name);
  return fs.existsSync(p) ? new Date(fs.statSync(p).mtimeMs).toISOString() : null;
};

const readLedgerJson = (stateDir, sql) => {
  try {
    const output = execFileSync(
      "sqlite3",
      ["-json", path.join(stateDir, "position-ledger_1.sqlite"), sql],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    return output.trim() ? JSON.parse(output) : [];
  } catch {
    return [];
  }
};

const readLatestReconciliation = (stateDir) => {
  const rows = readLedgerJson(
    stateDir,
    `select body from finance_broker_history
     where sequence > (select max(sequence) - 80 from finance_broker_history)
       and body like '%reconciliation:%'
       and body like '%moomoo:paper%'
     order by sequence desc limit 1`,
  );
  if (!rows.length) {
    return null;
  }
  try {
    const record = JSON.parse(rows[0].body);
    return record.body?.payload?.[0] ?? null;
  } catch {
    return null;
  }
};

const parseFill = (row) => {
  try {
    const receipt = JSON.parse(row.body)?.body?.receipt;
    if (!receipt || !receipt.instrument) {
      return null;
    }
    const fill = receipt.fill || {};
    if (fill.fillPrice == null) {
      return null;
    }
    return {
      instrument: receipt.instrument,
      side: receipt.side,
      quantity: finite(fill.filledQuantity ?? receipt.quantity),
      price: finite(fill.fillPrice),
      filledAt: fill.filledAt || receipt.recordedAt || null,
      notional: finite(receipt.notional),
    };
  } catch {
    return null;
  }
};

const readFillActivity = (stateDir, displayLimit = 8) => {
  const rows = readLedgerJson(
    stateDir,
    `select body from finance_position_records
     where kind = 'receipt'
     order by sequence desc limit 300`,
  );
  const fills = rows.map(parseFill).filter(Boolean);
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  const recent = fills.filter((fill) => fill.filledAt && Date.parse(fill.filledAt) >= cutoff);
  const firstRows = readLedgerJson(
    stateDir,
    `select body from finance_position_records
     where kind = 'receipt'
     order by sequence asc limit 200`,
  );
  const firstFill = firstRows.map(parseFill).filter(Boolean)[0] ?? null;
  return {
    fills: fills.slice(0, displayLimit),
    fills7d: recent.length,
    notional7d: recent.reduce((sum, fill) => sum + (fill.notional ?? 0), 0),
    firstFill,
    lastFill: fills[0] ?? null,
    total: fills.length,
  };
};

const readLatestBacktest = (stateDir) => {
  const dir = path.join(stateDir, "backtest-records");
  let files = [];
  try {
    files = fs
      .readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .map((file) => ({
        file,
        mtime: fs.statSync(path.join(dir, file)).mtimeMs,
      }))
      .toSorted((a, b) => b.mtime - a.mtime);
  } catch {
    return null;
  }
  for (const { file } of files.slice(0, 10)) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      if (!record?.ruleTrialId || !record?.benchmarkTrialId || !Array.isArray(record.trials)) {
        continue;
      }
      const byId = new Map(record.trials.map((trial) => [trial.trialId, trial.metric || {}]));
      const rule = byId.get(record.ruleTrialId);
      const benchmark = byId.get(record.benchmarkTrialId);
      if (!rule || !benchmark) {
        continue;
      }
      const ruleCagr = finite(rule.cagr);
      const benchmarkCagr = finite(benchmark.cagr);
      return {
        recordId: record.recordId ?? null,
        recordedAt: record.recordedAt ?? null,
        ruleId: record.ruleId ?? null,
        ruleTrialId: record.ruleTrialId,
        benchmarkTrialId: record.benchmarkTrialId,
        fromDate: record.fromDate ?? null,
        toDate: record.toDate ?? null,
        instruments: Array.isArray(record.instruments) ? record.instruments.length : null,
        trials: record.trials.length,
        rule: {
          cagr: ruleCagr,
          maxDrawdown: finite(rule.maxDrawdown),
          volatility: finite(rule.volatility),
          sharpe: finite(rule.sharpe),
        },
        benchmark: {
          cagr: benchmarkCagr,
          maxDrawdown: finite(benchmark.maxDrawdown),
          volatility: finite(benchmark.volatility),
          sharpe: finite(benchmark.sharpe),
        },
        pbo: finite(record.verdict?.probabilityOfBacktestOverfitting),
        winnerTrialId: record.verdict?.winnerTrialId ?? null,
        selectionLikelyNoise: record.verdict?.selectionLikelyNoise ?? null,
        verdict:
          ruleCagr != null && benchmarkCagr != null
            ? ruleCagr > benchmarkCagr
              ? "rule_ahead"
              : "benchmark_ahead"
            : "unknown",
      };
    } catch {
      continue;
    }
  }
  return null;
};

const venueClass = (venue) => {
  const text = String(venue || "").toLowerCase();
  if (text.includes("live")) {
    return "live";
  }
  if (text.includes("paper") || text.includes("simulate")) {
    return "paper";
  }
  return "unknown";
};

const iso = (value) => (value == null ? null : String(value));

const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

export function buildSnapshot(repoRoot = defaultRepoRoot) {
  const stateDir = path.join(repoRoot, "state/finance");
  const runs = readJsonl(stateDir, "daily-cycle-runs.jsonl");
  const last = runs[runs.length - 1] || {};
  let lastOut = {};
  try {
    lastOut = JSON.parse(last.stdout || "{}");
  } catch {
    lastOut = {};
  }

  const scheduler = readJson(stateDir, "daily-cycle-scheduler.json");
  const resident = readJson(stateDir, "resident-status.json");
  const money = readJson(stateDir, "money-loop-latest.json");
  const pnl = readJson(stateDir, "per-instrument-pnl-latest.json");
  const roles = readJson(stateDir, "position-roles-latest.json");
  const regime = readJson(stateDir, "market-regime-brief-latest.json");
  const perf = readJson(stateDir, "strategy-rule-performance-latest.json");
  const discovery = readJson(stateDir, "finance-discovery-latest.json");
  let iterations = [];
  try {
    iterations = readJsonl(stateDir, "strategy-iterations.jsonl");
  } catch {
    iterations = [];
  }
  const ledger = readLatestReconciliation(stateDir);
  const fillActivity = readFillActivity(stateDir);
  const fills = fillActivity.fills;
  const latestBacktest = readLatestBacktest(stateDir);
  const roleByInstrument = new Map((roles.entries || []).map((entry) => [entry.instrument, entry]));

  const equityHistory = readJsonl(stateDir, "venue-equity-history.jsonl").map((d) => ({
    date: d.date,
    at: d.at,
    equity: finite(d.equity),
  }));

  const recentRuns = runs.slice(-10).map((r) => {
    const ex = r.execution || {};
    const rp = r.researchPlanRefresh || {};
    return {
      etDate: r.etDate,
      firedAt: r.firedAt,
      mode: r.mode,
      status: r.status,
      ok: r.ok,
      completedAt: r.completedAt,
      outcome: ex.outcome,
      placementEnabled: ex.placementEnabled,
      reportedPlacements: finite(ex.reportedPlacements),
      tradeIntentCount: finite(ex.tradeIntentCount),
      refusalCount: ex.refusalCount,
      blockReason: ex.blockReason,
      research: rp.status,
    };
  });

  const pnlRows = (pnl.rows || [])
    .slice()
    .toSorted((a, b) => Math.abs(b.netCash || 0) - Math.abs(a.netCash || 0))
    .slice(0, 14)
    .map((r) => ({
      rule: r.rule,
      instrument: r.instrument,
      fills: r.fills,
      netQty: r.netQty,
      netCash: r.netCash,
      closed: r.closed,
    }));

  const strategyRules = (perf.rules || []).map((r) => {
    const wins = finite(r.winningCount);
    const losses = finite(r.losingCount);
    const closed = (wins ?? 0) + (losses ?? 0);
    return {
      ruleId: r.ruleId,
      state: r.state,
      form: r.form ?? null,
      sampleSize: finite(r.sampleSize) ?? 0,
      realizedPnl: finite(r.realizedPnl) ?? 0,
      meanReturn: finite(r.meanReturn),
      returnStandardError: finite(r.returnStandardError),
      evidenceStrength: r.evidenceStrength ?? null,
      weightMultiplier: finite(r.suggestedWeightMultiplier),
      winningCount: wins,
      losingCount: losses,
      winRate: closed > 0 ? (wins ?? 0) / closed : null,
    };
  });

  const marketRows = (regime.instruments || [])
    .filter((i) => (regime.coreInstruments || []).includes(i.instrument))
    .map((i) => ({
      instrument: i.instrument,
      lastDate: i.lastDate,
      lastClose: finite(i.lastClose),
      return1m: finite(i.return1m),
      return3m: finite(i.return3m),
      return12m: finite(i.return12m),
      annualizedVolatility: finite(i.annualizedVolatility),
      maxDrawdown1y: finite(i.maxDrawdown1y),
      ma200DistancePct: finite(i.ma200DistancePct),
      regime: i.regime?.currentLabel ?? null,
    }))
    .toSorted(
      (a, b) =>
        (regime.coreInstruments || []).indexOf(a.instrument) -
        (regime.coreInstruments || []).indexOf(b.instrument),
    );

  const alphaSignals = marketRows.map((m) => {
    let trend = "flat";
    if (m.ma200DistancePct != null && m.ma200DistancePct > 0.02) {
      trend = "up";
    }
    if (m.ma200DistancePct != null && m.ma200DistancePct < -0.02) {
      trend = "down";
    }
    return {
      instrument: m.instrument,
      trend,
      return12m: m.return12m,
      annualizedVolatility: m.annualizedVolatility,
      regime: m.regime,
      ma200DistancePct: m.ma200DistancePct,
    };
  });

  const anyMeasured = strategyRules.some((r) => r.state === "active" && (r.sampleSize ?? 0) > 0);
  const generatedAt = new Date().toISOString();
  const runMode = venueClass(lastOut.venue);
  const publicMode = runMode !== "unknown" ? runMode : venueClass(resident.venue);

  const positions = (ledger?.positions || [])
    .map((p) => {
      const instrument = String(p.symbol || "").replace(/^US\./, "");
      const quantity = finite(p.quantity) ?? 0;
      const marketValue = finite(p.marketValue);
      const averageCost = finite(p.avgPrice);
      const role = roleByInstrument.get(instrument) || null;
      return {
        instrument,
        side: p.side === "short" ? "short" : "long",
        quantity,
        averageCost,
        marketValue,
        markPrice: marketValue != null && quantity !== 0 ? marketValue / quantity : null,
        role: role?.role ?? null,
        familyLabel: role?.familyLabel ?? null,
      };
    })
    .filter((p) => p.instrument && p.quantity !== 0);

  const grossExposure = positions.reduce((sum, p) => sum + (p.marketValue ?? 0), 0);
  const equityHistoryPoints = equityHistory.slice();
  if (ledger?.equity != null && ledger?.observedAt) {
    const point = {
      date: String(ledger.observedAt).slice(0, 10),
      at: iso(ledger.observedAt),
      equity: finite(ledger.equity),
    };
    const last = equityHistoryPoints.at(-1);
    if (!last || String(last.at ?? "").slice(0, 10) !== point.date) {
      equityHistoryPoints.push(point);
    } else {
      equityHistoryPoints[equityHistoryPoints.length - 1] = point;
    }
  }
  const reconciliationIssues = Array.isArray(ledger?.issues) ? ledger.issues : [];
  const reconciliationDifferences = Array.isArray(ledger?.differences) ? ledger.differences : [];
  const reconciliationBlocking =
    ledger != null &&
    ledger.status !== "reconciled" &&
    (reconciliationIssues.length > 0 || reconciliationDifferences.length > 0);
  const reconciliation = !ledger
    ? { status: "unavailable", reason: "no_ledger_observation", asOf: null }
    : {
        status:
          ledger.status === "reconciled" ? "clear" : reconciliationBlocking ? "blocked" : "pending",
        reason:
          reconciliationDifferences.length > 0
            ? "position_difference"
            : reconciliationIssues.includes("cash_difference")
              ? "cash_difference"
              : (reconciliationIssues[0] ?? null),
        asOf: iso(ledger.observedAt),
      };

  const cutoff7d = Date.now() - 7 * 24 * 3600 * 1000;
  const runs7d = runs.filter((r) => r.firedAt && Date.parse(r.firedAt) >= cutoff7d);
  const placementDays = new Set(
    runs7d.filter((r) => (finite(r.execution?.reportedPlacements) ?? 0) > 0).map((r) => r.etDate),
  );
  const placements7d = runs7d.reduce(
    (sum, r) => sum + (finite(r.execution?.reportedPlacements) ?? 0),
    0,
  );
  const intents7d = runs7d.reduce(
    (sum, r) => sum + (finite(r.execution?.tradeIntentCount) ?? 0),
    0,
  );
  const refused7d = runs7d.reduce((sum, r) => sum + (finite(r.execution?.refusalCount) ?? 0), 0);
  const success7d = runs7d.filter((r) => r.ok === true).length;
  const lastPlacementRun =
    runs7d
      .slice()
      .toReversed()
      .find((r) => (finite(r.execution?.reportedPlacements) ?? 0) > 0) ?? null;
  const activity = {
    runsTotal: runs.length,
    runs7d: runs7d.length,
    success7d,
    placementDays7d: placementDays.size,
    placements7d,
    intents7d,
    refused7d,
    fills7d: fillActivity.fills7d,
    notional7d: finite(fillActivity.notional7d),
    firstFill: fillActivity.firstFill,
    lastFill: fillActivity.lastFill,
    lastPlacement: lastPlacementRun
      ? {
          etDate: lastPlacementRun.etDate,
          mode: lastPlacementRun.mode,
          placements: finite(lastPlacementRun.execution?.reportedPlacements),
          intents: finite(lastPlacementRun.execution?.tradeIntentCount),
        }
      : null,
  };

  const baseline = finite(resident.account?.equity) ?? 1000000;
  const currentEquity = finite(ledger?.equity) ?? finite(equityHistoryPoints.at(-1)?.equity);
  const totalPnl = currentEquity != null && baseline != null ? currentEquity - baseline : null;
  const totalReturnPct = totalPnl != null && baseline ? totalPnl / baseline : null;
  let peak = null;
  let peakAt = null;
  let maxDrawdownPct = 0;
  for (const point of equityHistoryPoints) {
    if (point.equity == null) {
      continue;
    }
    if (peak == null || point.equity > peak) {
      peak = point.equity;
      peakAt = point.at;
    }
    const drawdown = (point.equity - peak) / peak;
    if (drawdown < maxDrawdownPct) {
      maxDrawdownPct = drawdown;
    }
  }
  const performance = {
    startEquity: baseline,
    equity: currentEquity,
    totalPnl,
    totalReturnPct,
    peakEquity: peak,
    peakAt,
    maxDrawdownPct: peak ? maxDrawdownPct : null,
    asOf: iso(ledger?.observedAt) ?? iso(equityHistoryPoints.at(-1)?.at),
  };

  const research = latestBacktest
    ? {
        ...latestBacktest,
        activation: latestBacktest.selectionLikelyNoise
          ? "selection_likely_noise"
          : latestBacktest.verdict === "benchmark_ahead"
            ? "benchmark_ahead"
            : "rule_ahead",
      }
    : null;
  const clampText = (value, max = 300) => (typeof value === "string" ? value.slice(0, max) : null);

  const hedgeRaw = lastOut.positionRoles?.hedge ?? null;
  const hedgePublic = hedgeRaw
    ? {
        active: Boolean(hedgeRaw.applied),
        instrument: typeof hedgeRaw.instrument === "string" ? hedgeRaw.instrument : null,
        targetWeight: finite(hedgeRaw.hedgeWeight),
        netBetaBefore: finite(hedgeRaw.netBetaBefore),
        netBetaAfter: finite(hedgeRaw.netBetaAfter),
        reason: clampText(hedgeRaw.reason),
      }
    : null;

  const signedBookRaw = lastOut.signedBook ?? null;
  const signedBookPublic = signedBookRaw
    ? {
        enabled: Boolean(signedBookRaw.enabled),
        longGross: finite(signedBookRaw.longGross),
        shortGross: finite(signedBookRaw.shortGross),
        reason: clampText(signedBookRaw.reason),
      }
    : null;

  const secondOpinion = (
    Array.isArray(lastOut.secondOpinionArbitration) ? lastOut.secondOpinionArbitration : []
  )
    .slice(0, 20)
    .map((row) => ({
      instrument: typeof row.instrument === "string" ? row.instrument : null,
      side: typeof row.side === "string" ? row.side : null,
      verdict: typeof row.verdict === "string" ? row.verdict : null,
      reason: clampText(row.reason),
    }));

  return {
    schemaVersion: "lcx_public_console_v1",
    snapshotId: crypto.randomUUID(),
    publishedAt: generatedAt,
    meta: {
      generatedAt,
      system: "LCX Agent",
      boundary: "public_read_only_projection",
      mode: publicMode,
      sources: [
        { key: "runs", label: "周期运行", asOf: iso(last.completedAt) },
        {
          key: "scheduler",
          label: "调度状态",
          asOf: mtimeIso(stateDir, "daily-cycle-scheduler.json"),
        },
        {
          key: "equity",
          label: "账户权益",
          asOf: iso(ledger?.observedAt) ?? iso(equityHistory.at(-1)?.at),
        },
        { key: "ledger", label: "持仓账本", asOf: iso(ledger?.observedAt) },
        { key: "activity", label: "成交与周期", asOf: iso(fillActivity.lastFill?.filledAt) },
        { key: "strategy", label: "策略归因", asOf: iso(perf.asOf) },
        { key: "research", label: "回测证据", asOf: iso(latestBacktest?.recordedAt) },
        { key: "market", label: "市场状态", asOf: iso(regime.asOf) },
        { key: "roles", label: "组合暴露", asOf: iso(roles.asOf) },
      ],
    },
    status: {
      lastRun: {
        mode: last.mode,
        status: last.status,
        ok: last.ok,
        firedAt: iso(last.firedAt),
        completedAt: iso(last.completedAt),
        durationMs: finite(last.durationMs),
        execution: last.execution
          ? {
              placementEnabled: last.execution.placementEnabled,
              outcome: last.execution.outcome,
              reportedPlacements: finite(last.execution.reportedPlacements),
              tradeIntentCount: finite(last.execution.tradeIntentCount),
              refusalCount: last.execution.refusalCount,
              blockReason: last.execution.blockReason,
            }
          : null,
        research: last.researchPlanRefresh?.status ?? null,
        positions: Array.isArray(lastOut.positions) ? lastOut.positions : [],
        venueClass: venueClass(lastOut.venue),
      },
      scheduler: {
        lastFired: scheduler.lastFired ?? null,
        lastSucceeded: scheduler.lastSucceeded ?? null,
        lastStatus: scheduler.lastStatus ?? null,
      },
      equity: finite(ledger?.equity) ?? finite(equityHistory.at(-1)?.equity),
      equityAsOf: iso(ledger?.observedAt) ?? iso(equityHistory.at(-1)?.at),
      baseline: finite(resident.account?.equity),
      baselineAsOf: iso(resident.asOf),
    },
    account: {
      currency: "USD",
      equity: finite(ledger?.equity) ?? finite(equityHistory.at(-1)?.equity),
      cash: finite(ledger?.cash),
      grossExposure: finite(grossExposure),
    },
    positions,
    fills,
    reconciliation,
    performance,
    activity,
    research,
    equityHistory: equityHistoryPoints,
    pnl: {
      closedCount: finite(pnl.closedCount),
      closedRealizedPnl: finite(pnl.closedRealizedPnl),
      openCount: finite(pnl.openCount),
      rows: pnlRows,
    },
    moneyLoop: {
      generatedAt: iso(money.generatedAt),
      windowDays: finite(money.windowDays),
      cycles: money.cycles ?? null,
      orders: money.orders ?? null,
      decisionLoop: money.decisionLoop ?? null,
    },
    runs: recentRuns,
    strategy: {
      activeCount: strategyRules.filter((r) => r.state === "active").length,
      rules: strategyRules,
      activeRules: strategyRules
        .filter((r) => r.state === "active")
        .map((r) => ({
          ruleId: r.ruleId,
          form: r.form,
          sampleSize: finite(r.sampleSize),
          winRate: r.winRate,
          meanReturn: r.meanReturn,
          returnStandardError: r.returnStandardError,
          evidenceStrength: r.evidenceStrength,
          suggestedAction: r.suggestedAction,
          suggestedWeightMultiplier: finite(r.suggestedWeightMultiplier),
          realizedPnl: finite(r.realizedPnl),
        })),
      iterations: iterations
        .slice(-6)
        .toReversed()
        .map((it) => ({
          at: iso(it.at),
          action: it.action,
          fromRuleId: it.fromRuleId,
          toRuleId: it.toRuleId,
          diagnosis: it.diagnosis,
          rationale: clampText(it.rationale, 240),
          applied: Boolean(it.applied),
          evidence: it.evidence
            ? {
                sessions: finite(it.evidence.sessions),
                fills: finite(it.evidence.fills),
                totalReturnPct: finite(it.evidence.totalReturnPct),
                maxDrawdownPct: finite(it.evidence.maxDrawdownPct),
                verdict: it.evidence.verdict,
              }
            : null,
        })),
      asOf: iso(perf.asOf),
    },
    alpha: {
      status: anyMeasured ? "measured" : "observation",
      asOf: iso(regime.asOf),
      note: "公开市场观察，不构成交易建议",
      signals: alphaSignals,
      channels: [
        {
          name: "机会发现与统计扫描",
          role: "扫描相对价值配对、尾部异常、相关性与领先滞后；每条假设附证伪条件与下一步检查",
          cadence: "日循环",
          authority: "研究假设，非交易指令",
        },
        {
          name: "多源实时行情与宏观信号",
          role: "实时报价源注册表与宏观衍生信号，为研究提供价格与非价格证据",
          cadence: "每轮研究",
          authority: "研究输入",
        },
        {
          name: "策略研究与回测对照",
          role: "规则与基准的年化收益、最大回撤、夏普与过拟合概率对照，决定激活或退役",
          cadence: "研究触发",
          authority: "研究结论，需审批",
        },
        {
          name: "绩效归因与规则迭代",
          role: "把实际成交归因到规则，按样本量、标准误和证据强度调整权重；诊断过保守或过激进后迭代声明",
          cadence: "按结算周期",
          authority: "声明迭代，不绕过执行门",
        },
      ],
      discovery: {
        asOf: iso(discovery.asOf),
        poolSize: finite(discovery.poolSize),
        pairCount: (discovery.pairs || []).length,
        anomalyCount: (discovery.anomalies || []).length,
        relationCount: (discovery.relations || []).length,
        candidates: (discovery.relations || []).slice(0, 4).map((c) => ({
          kind: c.kind,
          label: clampText(c.label, 180),
          evidence: (c.evidence || []).slice(0, 2).map((x) => clampText(x, 180)),
          falsifier: clampText(c.falsifier, 180),
          nextCheck: clampText(c.nextCheck, 180),
        })),
      },
    },
    market: {
      asOf: iso(regime.asOf),
      rows: marketRows,
    },
    roles: {
      asOf: iso(roles.asOf),
      summary: roles.summary ?? null,
      families: roles.families ?? [],
      hedge: hedgePublic,
      signedBook: signedBookPublic,
      secondOpinion,
    },
  };
}

export function writeSnapshot(data, outFile = defaultOutFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(data, null, 2) + "\n");
  return outFile;
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  const data = buildSnapshot();
  writeSnapshot(data);
  console.log(
    JSON.stringify(
      {
        out: path.relative(defaultRepoRoot, defaultOutFile),
        schemaVersion: data.schemaVersion,
        snapshotId: data.snapshotId,
        publishedAt: data.publishedAt,
        latestRun: {
          status: data.status.lastRun.status,
          completedAt: data.status.lastRun.completedAt,
          blockReason: data.status.lastRun.execution?.blockReason ?? null,
        },
        equity: data.status.equity,
        cash: data.account.cash,
        grossExposure: data.account.grossExposure,
        positions: data.positions.length,
        fills: data.fills.length,
        reconciliation: data.reconciliation.status,
        activity: {
          runs7d: data.activity.runs7d,
          placements7d: data.activity.placements7d,
          fills7d: data.activity.fills7d,
          lastFill: data.activity.lastFill,
        },
        strategy: data.strategy.rules.map((r) => `${r.ruleId}:${r.state}`),
        alphaStatus: data.alpha.status,
        marketRows: data.market.rows.length,
      },
      null,
      2,
    ),
  );
}
