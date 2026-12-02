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

const readRecentFills = (stateDir, limit = 5) => {
  const rows = readLedgerJson(
    stateDir,
    `select body from finance_position_records
     where kind = 'receipt'
     order by sequence desc limit 40`,
  );
  const fills = [];
  for (const row of rows) {
    let receipt;
    try {
      receipt = JSON.parse(row.body)?.body?.receipt;
    } catch {
      continue;
    }
    if (!receipt || !receipt.instrument) {
      continue;
    }
    const fill = receipt.fill || {};
    if (fill.fillPrice == null) {
      continue;
    }
    fills.push({
      instrument: receipt.instrument,
      side: receipt.side,
      quantity: finite(fill.filledQuantity ?? receipt.quantity),
      price: finite(fill.fillPrice),
      filledAt: fill.filledAt || receipt.recordedAt || null,
      notional: finite(receipt.notional),
    });
    if (fills.length >= limit) {
      break;
    }
  }
  return fills;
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
  const ledger = readLatestReconciliation(stateDir);
  const fills = readRecentFills(stateDir);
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

  const perfRules = new Map((perf.rules || []).map((r) => [r.ruleId, r]));
  const strategyRules = (money.outcomes?.rules || []).map((r) => {
    const pr = perfRules.get(r.ruleId) || {};
    const wins = finite(pr.winningCount);
    const losses = finite(pr.losingCount);
    const closed = (wins ?? 0) + (losses ?? 0);
    return {
      ruleId: r.ruleId,
      state: r.state,
      form: pr.form ?? null,
      sampleSize: finite(r.sampleSize) ?? 0,
      realizedPnl: finite(r.realizedPnl) ?? 0,
      meanReturn: finite(pr.meanReturn),
      returnStandardError: finite(pr.returnStandardError),
      evidenceStrength: pr.evidenceStrength ?? null,
      weightMultiplier: finite(pr.suggestedWeightMultiplier),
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

  const anyMeasured = strategyRules.some((r) => (r.sampleSize ?? 0) > 0);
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
        { key: "equity", label: "账户权益", asOf: iso(equityHistory.at(-1)?.at) },
        { key: "ledger", label: "持仓账本", asOf: iso(ledger?.observedAt) },
        {
          key: "pnl",
          label: "历史平仓",
          asOf: mtimeIso(stateDir, "per-instrument-pnl-latest.json"),
        },
        { key: "money", label: "资金循环", asOf: iso(money.generatedAt) },
        { key: "strategy", label: "策略归因", asOf: iso(perf.asOf) },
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
    },
    alpha: {
      status: anyMeasured ? "measured" : "observation",
      asOf: iso(regime.asOf),
      note: "公开市场观察，不构成交易建议",
      signals: alphaSignals,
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
        orders: data.moneyLoop.orders,
        strategy: data.strategy.rules.map((r) => `${r.ruleId}:${r.state}`),
        alphaStatus: data.alpha.status,
        marketRows: data.market.rows.length,
      },
      null,
      2,
    ),
  );
}
