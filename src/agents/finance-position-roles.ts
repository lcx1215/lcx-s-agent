/**
 * Every instrument the book touches has exactly one owner and one job, written down.
 *
 * A trader running many books keeps a roster: this name is in the trend book long, that one is
 * the short leg of a pair, this index short is a hedge, these options are tail insurance, those
 * are on the watch list, and that leftover position nobody owns. The roster answers, for every
 * instrument: which strategy family owns it, which way it faces, why, how it exits, and how long
 * it has had that job. It also measures each family as a book: how much it holds, which way it
 * leans, how much market beta and volatility it carries, and what it has actually earned.
 *
 * A job is two parts, not one fixed list, so a new strategy family needs no new code path:
 *  - family: the owning mechanism, taken from the strategy catalogue (M01–M13) or the rule form
 *    (trend, macro, relative value, mean reversion, event/discount, credit, index event, tail
 *    protection, volatility, pairs / statistical arbitrage, quant factor, intraday, hedge);
 *  - stance: long, short, hedge, watch, exit, unmanaged.
 */
import fs from "node:fs";
import path from "node:path";
import { classifyFinanceInstrument } from "./finance-instrument-classifier.js";

export const FINANCE_POSITION_ROLES_FILENAME = "position-roles-latest.json" as const;
export const FINANCE_POSITION_ROLE_HISTORY_FILENAME = "position-roles-history.jsonl" as const;

export type FinanceStrategyFamily =
  | "trend"
  | "macro"
  | "relative_value"
  | "mean_reversion"
  | "event_discount"
  | "credit"
  | "index_event"
  | "tail_protection"
  | "volatility"
  | "stat_arb"
  | "quant_factor"
  | "intraday"
  | "hedge"
  | "none";
export type FinancePositionStance = "long" | "short" | "hedge" | "watch" | "exit" | "unmanaged";
/** Kept for callers of the first roster: `${family}_${stance}` collapsed to the old names. */
export type FinancePositionRole = string;
export type FinancePositionStatus =
  | "at_target"
  | "building"
  | "waiting"
  | "closing"
  | "reversing"
  | "idle";
export type FinanceAssetKind = "index_etf" | "equity" | "option" | "crypto" | "fx" | "unknown";

/** Strategy catalogue method -> family. */
const METHOD_FAMILY: Record<string, FinanceStrategyFamily> = {
  M02: "trend",
  M03: "macro",
  M04: "quant_factor",
  M05: "relative_value",
  M06: "mean_reversion",
  M07: "event_discount",
  M08: "credit",
  M09: "index_event",
  M10: "tail_protection",
  M11: "volatility",
  M12: "quant_factor",
  M13: "stat_arb",
};

const FAMILY_LABEL: Record<FinanceStrategyFamily, string> = {
  trend: "趋势",
  macro: "宏观",
  relative_value: "多空相对价值",
  mean_reversion: "短期反转/均值回归",
  event_discount: "事件与折价",
  credit: "信用与可转债",
  index_event: "指数事件",
  tail_protection: "尾部保护",
  volatility: "波动率",
  stat_arb: "统计套利/配对",
  quant_factor: "量化因子",
  intraday: "日内",
  hedge: "对冲",
  none: "无",
};

/**
 * Resolve a strategy id (rule id, research candidate id or method id) to its family. Ordered from
 * most to least specific so "pair_trend" reads as a pair, not a trend.
 */
export function financeStrategyFamily(
  strategyId: string | undefined,
  form?: string,
): FinanceStrategyFamily {
  if (strategyId === undefined || strategyId.trim() === "") {
    return "none";
  }
  const id = `${strategyId} ${form ?? ""}`.toLowerCase();
  const method = /\bm(0[1-9]|1[0-3])\b/u.exec(id)?.[0].toUpperCase();
  if (method !== undefined && METHOD_FAMILY[method] !== undefined) {
    return METHOD_FAMILY[method];
  }
  // Most specific first: a put spread is protection, not a pair; a low-vol factor is a factor,
  // not a volatility trade; an index inclusion is an index event, not a generic catalyst.
  const rules: [RegExp, FinanceStrategyFamily][] = [
    [/hedge|overlay_beta/u, "hedge"],
    [/tail|protect|insurance|put_?spread|collar/u, "tail_protection"],
    [/index_event|rebalance_event|inclusion|deletion/u, "index_event"],
    [/factor|quant|momentum_rank|carry|quality|low_?vol/u, "quant_factor"],
    [/pair|stat_?arb|spread|cointegrat|basis_trade/u, "stat_arb"],
    [/vol(atility)?_|gamma|straddle|strangle|iv_|option/u, "volatility"],
    [/revers|mean_?rev|liquidity_shock/u, "mean_reversion"],
    [/long_?short|relative|value_spread/u, "relative_value"],
    [/discount|catalyst|event|merger|tender/u, "event_discount"],
    [/credit|convert|bond_/u, "credit"],
    [/macro|rates|curve|regime/u, "macro"],
    [/opening_range|intraday|breakout|breakdown/u, "intraday"],
    [/trend/u, "trend"],
  ];
  for (const [pattern, family] of rules) {
    if (pattern.test(id)) {
      return family;
    }
  }
  return "quant_factor";
}

const INDEX_FUNDS = new Set([
  "SPY",
  "VOO",
  "IVV",
  "QQQ",
  "IWM",
  "DIA",
  "VTI",
  "EFA",
  "IEFA",
  "EEM",
  "VWO",
  "FXI",
  "INDA",
  "EWZ",
  "EWY",
  "EWT",
  "EWJ",
  "XLF",
  "XLP",
  "XLV",
  "XLI",
  "XLE",
  "XLK",
  "XLY",
  "XLU",
  "XLB",
  "XLC",
  "XLRE",
  "KRE",
  "XBI",
  "SMH",
  "TLT",
  "IEF",
  "SHY",
  "LQD",
  "HYG",
  "JNK",
  "USHY",
  "VCIT",
  "VCSH",
  "MUB",
  "VTEB",
  "EMB",
  "GLD",
  "SLV",
  "GDX",
  "USO",
  "DBC",
  "ARKK",
  "BITO",
  "IGSB",
]);

export function financeAssetKind(instrument: string): FinanceAssetKind {
  const symbol = instrument.trim().toUpperCase();
  const kind = classifyFinanceInstrument(symbol);
  if (kind === "option_occ") {
    return "option";
  }
  if (kind === "crypto") {
    return "crypto";
  }
  if (kind === "forex") {
    return "fx";
  }
  if (kind === "us_equity") {
    return INDEX_FUNDS.has(symbol) ? "index_etf" : "equity";
  }
  return "unknown";
}

function returns(closes: readonly number[]): number[] {
  const out: number[] = [];
  for (let index = 1; index < closes.length; index += 1) {
    const prior = closes[index - 1];
    const current = closes[index];
    if (prior > 0 && current > 0) {
      out.push(current / prior - 1);
    }
  }
  return out;
}

/** Beta of one series against the market over the most recent overlapping daily closes. */
export function financeBeta(
  instrumentCloses: readonly number[],
  marketCloses: readonly number[],
  window = 120,
): number | null {
  const a = returns(instrumentCloses);
  const m = returns(marketCloses);
  const n = Math.min(a.length, m.length, window);
  if (n < 40) {
    return null;
  }
  const x = a.slice(-n);
  const y = m.slice(-n);
  const mx = x.reduce((s, v) => s + v, 0) / n;
  const my = y.reduce((s, v) => s + v, 0) / n;
  let cov = 0;
  let varM = 0;
  for (let i = 0; i < n; i += 1) {
    cov += (x[i] - mx) * (y[i] - my);
    varM += (y[i] - my) ** 2;
  }
  return varM > 0 ? cov / varM : null;
}

/** Pearson correlation of daily returns, aligned over the trailing `window` sessions. */
export function financeCorrelation(
  aCloses: readonly number[],
  bCloses: readonly number[],
  window = 120,
): number | null {
  const a = returns(aCloses);
  const b = returns(bCloses);
  const n = Math.min(a.length, b.length, window);
  if (n < 40) {
    return null;
  }
  const x = a.slice(-n);
  const y = b.slice(-n);
  const mx = x.reduce((s, v) => s + v, 0) / n;
  const my = y.reduce((s, v) => s + v, 0) / n;
  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i += 1) {
    cov += (x[i] - mx) * (y[i] - my);
    varX += (x[i] - mx) ** 2;
    varY += (y[i] - my) ** 2;
  }
  return varX > 0 && varY > 0 ? cov / Math.sqrt(varX * varY) : null;
}

export type FinanceCorrelatedRiskCluster = Readonly<{
  instruments: readonly string[];
  /** Signed sum of target weights in the cluster; can net below the instruments' gross. */
  combinedWeight: number;
  /** Sum of |weight| in the cluster: the risk mass being treated as one judgment. */
  combinedAbsWeight: number;
  /** The weakest pairwise correlation that still linked a member into this cluster. */
  minPairwiseCorrelation: number;
  pairwiseCorrelations: readonly Readonly<{ a: string; b: string; correlation: number }>[];
}>;

export type FinanceCorrelatedRiskReport = Readonly<{
  /** Only clusters with 2+ members are reported; a lone name is not a concentration. */
  clusters: readonly FinanceCorrelatedRiskCluster[];
  threshold: number;
  /** Sum of |weight| for instruments too short-lived to correlate against anything. */
  unknownCorrelationWeight: number;
  unknownCorrelationInstruments: readonly string[];
}>;

/**
 * Surface, never silently resize: instruments whose returns move together above `threshold`
 * are one judgment wearing two tickers, not two independent diversifying bets (2026-12-03,
 * the EFA/IEFA case named when this was raised as a pending decision). Clustering is
 * transitive — if A links to B and B links to C, all three report together even if A and C
 * alone fall under the threshold — because the risk that matters is "how much of the book
 * moves on one view", not pairwise bookkeeping. This only reports; it does not change any
 * weight. Mirrors `planIndexHedge`'s `unknownBetaWeight` pattern: an instrument with too
 * little history to correlate against anything is named and its weight totalled, never folded
 * into a cluster by a guessed value.
 */
export function financeCorrelatedRiskClusters(params: {
  weights: ReadonlyMap<string, number>;
  closes: ReadonlyMap<string, readonly number[]>;
  threshold?: number;
}): FinanceCorrelatedRiskReport {
  const threshold = params.threshold ?? 0.8;
  const instruments = [...params.weights.entries()]
    .filter(([, weight]) => weight !== 0)
    .map(([instrument]) => instrument)
    .toSorted();
  const parent = new Map(instruments.map((instrument) => [instrument, instrument]));
  const find = (instrument: string): string => {
    let root = instrument;
    while (parent.get(root) !== root) {
      root = parent.get(root)!;
    }
    parent.set(instrument, root);
    return root;
  };
  const union = (a: string, b: string): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) {
      parent.set(rootA, rootB);
    }
  };
  const pairsByRoot = new Map<string, { a: string; b: string; correlation: number }[]>();
  const unknownCorrelationInstruments = new Set<string>();
  for (let i = 0; i < instruments.length; i += 1) {
    const a = instruments[i];
    const aCloses = params.closes.get(a);
    for (let j = i + 1; j < instruments.length; j += 1) {
      const b = instruments[j];
      const bCloses = params.closes.get(b);
      if (!aCloses || !bCloses) {
        if (!aCloses) {
          unknownCorrelationInstruments.add(a);
        }
        if (!bCloses) {
          unknownCorrelationInstruments.add(b);
        }
        continue;
      }
      const correlation = financeCorrelation(aCloses, bCloses);
      if (correlation === null) {
        // Not enough overlapping history to judge this pair either way; name both sides
        // rather than assuming they are, or are not, the same bet.
        unknownCorrelationInstruments.add(a);
        unknownCorrelationInstruments.add(b);
        continue;
      }
      if (Math.abs(correlation) >= threshold) {
        union(a, b);
        const root = find(a);
        const list = pairsByRoot.get(root) ?? [];
        list.push({ a, b, correlation });
        pairsByRoot.set(root, list);
      }
    }
  }
  const groups = new Map<string, string[]>();
  for (const instrument of instruments) {
    const root = find(instrument);
    const list = groups.get(root) ?? [];
    list.push(instrument);
    groups.set(root, list);
  }
  const clusters: FinanceCorrelatedRiskCluster[] = [];
  for (const [root, members] of groups) {
    if (members.length < 2) {
      continue;
    }
    const sortedMembers = members.toSorted();
    const combinedWeight = sortedMembers.reduce(
      (sum, instrument) => sum + (params.weights.get(instrument) ?? 0),
      0,
    );
    const combinedAbsWeight = sortedMembers.reduce(
      (sum, instrument) => sum + Math.abs(params.weights.get(instrument) ?? 0),
      0,
    );
    const pairs = (pairsByRoot.get(root) ?? []).toSorted(
      (x, y) => Math.abs(x.correlation) - Math.abs(y.correlation),
    );
    clusters.push({
      instruments: sortedMembers,
      combinedWeight: Number(combinedWeight.toFixed(6)),
      combinedAbsWeight: Number(combinedAbsWeight.toFixed(6)),
      minPairwiseCorrelation: pairs.length > 0 ? Number(pairs[0].correlation.toFixed(4)) : 0,
      pairwiseCorrelations: Object.freeze(
        pairs.map((pair) => ({ ...pair, correlation: Number(pair.correlation.toFixed(4)) })),
      ),
    });
  }
  const unknownList = [...unknownCorrelationInstruments].toSorted();
  return Object.freeze({
    clusters: Object.freeze(clusters.toSorted((a, b) => b.combinedAbsWeight - a.combinedAbsWeight)),
    threshold,
    unknownCorrelationWeight: Number(
      unknownList
        .reduce((sum, inst) => sum + Math.abs(params.weights.get(inst) ?? 0), 0)
        .toFixed(6),
    ),
    unknownCorrelationInstruments: Object.freeze(unknownList),
  });
}

export type FinanceIndexHedgePlan = Readonly<{
  instrument: string;
  applied: boolean;
  hedgeWeight: number;
  netBetaBefore: number | null;
  netBetaAfter: number | null;
  /** Sum of |weight| for instruments whose beta could not be measured (too little overlapping history). */
  unknownBetaWeight: number;
  /** Instruments folded into netBeta at an assumed beta of 1 for that reason. */
  unknownBetaInstruments: readonly string[];
  reason: string;
}>;

/**
 * Decide whether the book needs an index hedge. Only when the market's own trend is down:
 * the book's beta above `targetNetBeta` is offset with an index short, capped at `maxHedge`.
 */
export function planIndexHedge(params: {
  instrument: string;
  marketTrend: "up" | "down";
  weights: ReadonlyMap<string, number>;
  closes: ReadonlyMap<string, readonly number[]>;
  targetNetBeta?: number;
  maxHedge?: number;
}): FinanceIndexHedgePlan {
  const targetNetBeta = params.targetNetBeta ?? 0.3;
  const maxHedge = params.maxHedge ?? 0.3;
  const market = params.closes.get(params.instrument);
  if (!market) {
    return {
      instrument: params.instrument,
      applied: false,
      hedgeWeight: 0,
      netBetaBefore: null,
      netBetaAfter: null,
      unknownBetaWeight: 0,
      unknownBetaInstruments: [],
      reason: `no ${params.instrument} history; cannot size a hedge`,
    };
  }
  let netBeta = 0;
  const unknownBetaInstruments: string[] = [];
  let unknownBetaWeight = 0;
  for (const [instrument, weight] of params.weights) {
    if (instrument === params.instrument || weight === 0) {
      continue;
    }
    const series = params.closes.get(instrument);
    const measuredBeta = series ? financeBeta(series, market) : null;
    if (measuredBeta === null) {
      // GATE (2026-12-03): no principled reason an unmeasurable instrument has exactly the
      // market's own beta of 1 -- that silently fabricates the one input this hedge exists to
      // protect against being wrong about. Keep the existing default (it errs toward over- not
      // under-hedging, the safer direction for a downside-only mechanism) but make the
      // fabrication visible: before this, a book where several instruments had too little
      // history to measure (new listings, thin series) would size a real SPY short off assumed
      // numbers with no record that they were assumed.
      unknownBetaInstruments.push(instrument);
      unknownBetaWeight += Math.abs(weight);
    }
    netBeta += weight * (measuredBeta ?? 1);
  }
  if (params.marketTrend === "up") {
    return {
      instrument: params.instrument,
      applied: false,
      hedgeWeight: 0,
      netBetaBefore: netBeta,
      netBetaAfter: netBeta,
      unknownBetaWeight,
      unknownBetaInstruments: Object.freeze(unknownBetaInstruments),
      reason: `market trend up; book beta ${netBeta.toFixed(2)} carried unhedged`,
    };
  }
  const hedgeWeight = -Math.min(maxHedge, Math.max(0, netBeta - targetNetBeta));
  const unknownNote =
    unknownBetaWeight > 0
      ? ` (${unknownBetaInstruments.length} instrument(s), ${(unknownBetaWeight * 100).toFixed(1)}% weight, had too little history to measure beta and were assumed beta=1)`
      : "";
  return {
    instrument: params.instrument,
    applied: hedgeWeight < 0,
    hedgeWeight,
    netBetaBefore: netBeta,
    netBetaAfter: netBeta + hedgeWeight,
    unknownBetaWeight,
    unknownBetaInstruments: Object.freeze(unknownBetaInstruments),
    reason:
      hedgeWeight < 0
        ? `market trend down; book beta ${netBeta.toFixed(2)} hedged toward ${targetNetBeta} with ${(hedgeWeight * 100).toFixed(1)}% ${params.instrument}${unknownNote}`
        : `market trend down but book beta ${netBeta.toFixed(2)} is already at or below ${targetNetBeta}${unknownNote}`,
  };
}

export type FinancePositionRoleEntry = Readonly<{
  instrument: string;
  assetKind: FinanceAssetKind;
  family: FinanceStrategyFamily;
  familyLabel: string;
  stance: FinancePositionStance;
  /** `${family}_${stance}`, e.g. trend_long, stat_arb_short, hedge_hedge collapses to hedge. */
  role: FinancePositionRole;
  /** Owning strategy id; pair legs share one, so a pair is visible as a group. */
  strategyId: string | null;
  status: FinancePositionStatus;
  targetWeight: number;
  currentWeight: number;
  beta: number | null;
  why: string;
  exitRule: string;
  since: string;
  daysInRole: number;
}>;

export type FinanceRoleOwnership = Readonly<{
  /** Owning strategy per instrument (largest contribution wins). */
  owner: ReadonlyMap<string, string>;
  /** Strategy id -> rule form, when the rule ledger declares one. */
  forms?: ReadonlyMap<string, string>;
}>;

type PriorRoles = ReadonlyMap<string, { role: string; since: string }>;

function readPriorRoles(directory: string): PriorRoles {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(directory, FINANCE_POSITION_ROLES_FILENAME), "utf8"),
    ) as { entries?: { instrument?: unknown; role?: unknown; since?: unknown }[] };
    const map = new Map<string, { role: string; since: string }>();
    for (const entry of parsed.entries ?? []) {
      if (
        typeof entry.instrument === "string" &&
        typeof entry.role === "string" &&
        typeof entry.since === "string"
      ) {
        map.set(entry.instrument, { role: entry.role, since: entry.since });
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

/** Instruments yesterday's roster held with no owning strategy: today's run prices and exits them. */
export function readFinanceUnmanagedInstruments(directory: string): string[] {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(directory, FINANCE_POSITION_ROLES_FILENAME), "utf8"),
    ) as {
      entries?: {
        instrument?: unknown;
        stance?: unknown;
        role?: unknown;
        currentWeight?: unknown;
      }[];
    };
    return (parsed.entries ?? [])
      .filter(
        (entry) =>
          (entry.stance === "unmanaged" || entry.role === "unmanaged") &&
          typeof entry.instrument === "string" &&
          typeof entry.currentWeight === "number" &&
          entry.currentWeight !== 0,
      )
      .map((entry) => (entry.instrument as string).toUpperCase());
  } catch {
    return [];
  }
}

const EXIT_RULE: Record<
  FinanceStrategyFamily,
  (stance: FinancePositionStance, lookback: number) => string
> = {
  trend: (stance, lookback) =>
    stance === "short"
      ? `covered when the ${lookback}-month trend turns up at a month end`
      : `closed when the ${lookback}-month trend turns down at a month end`,
  hedge: () => "removed when the market trend turns up or book beta falls to target",
  stat_arb: () => "both legs close together when the spread reverts, or on the pair's stop",
  mean_reversion: () => "closed on reversion to the mean or when the holding window lapses",
  relative_value: () => "closed when the relative gap closes or the thesis invalidates",
  event_discount: () => "closed after the catalyst resolves or the discount closes",
  credit: () => "closed when the credit spread normalises or the issuer thesis breaks",
  index_event: () => "closed after the index event settles",
  tail_protection: () => "held to expiry or rolled inside the insurance budget",
  volatility: () => "closed when the volatility gap closes or at expiry",
  quant_factor: () => "rebalanced when the factor ranking drops it",
  macro: () => "closed when the macro regime call changes",
  intraday: () => "flat by the session close",
  none: () => "re-enters when a strategy gives it a position",
};

export function assignFinancePositionRoles(params: {
  directory: string;
  asOf: string;
  targets: readonly { instrument: string; weight: number; signal: string }[];
  current: ReadonlyMap<string, number>;
  hedge: FinanceIndexHedgePlan | null;
  waiting: ReadonlySet<string>;
  building: ReadonlySet<string>;
  blocked: ReadonlySet<string>;
  lookbackMonths: number;
  bandFraction: number;
  /** Instruments an active strategy owns; a held instrument outside it is unmanaged. */
  owned: ReadonlySet<string>;
  ownership: FinanceRoleOwnership;
  closes?: ReadonlyMap<string, readonly number[]>;
  marketInstrument?: string;
}): readonly FinancePositionRoleEntry[] {
  const prior = readPriorRoles(params.directory);
  const asOfMs = Date.parse(params.asOf);
  const market = params.closes?.get(params.marketInstrument ?? "SPY");
  const instruments = new Set<string>([
    ...params.targets.map((t) => t.instrument),
    ...[...params.current].filter(([, w]) => w !== 0).map(([i]) => i),
  ]);
  const targetOf = new Map(params.targets.map((t) => [t.instrument, t]));
  const entries: FinancePositionRoleEntry[] = [];
  for (const instrument of [...instruments].toSorted()) {
    const target = targetOf.get(instrument);
    const targetWeight = target?.weight ?? 0;
    const currentWeight = params.current.get(instrument) ?? 0;
    const strategyId = params.ownership.owner.get(instrument) ?? null;
    let family = financeStrategyFamily(
      strategyId ?? undefined,
      strategyId ? params.ownership.forms?.get(strategyId) : undefined,
    );
    // An option is never "trend" by default: it is volatility or protection by construction.
    if (
      financeAssetKind(instrument) === "option" &&
      (family === "trend" || family === "quant_factor")
    ) {
      family = "volatility";
    }
    let stance: FinancePositionStance;
    let why: string;
    if (target === undefined || !params.owned.has(instrument)) {
      stance = "unmanaged";
      family = "none";
      why = "held, but no active strategy owns this instrument; exited from the next run";
    } else if (
      params.hedge?.applied &&
      instrument === params.hedge.instrument &&
      targetWeight < 0
    ) {
      stance = "hedge";
      family = "hedge";
      why = params.hedge.reason;
    } else if (params.blocked.has(instrument) || (target.signal === "cash" && targetWeight === 0)) {
      stance = currentWeight !== 0 ? "exit" : "watch";
      why = params.blocked.has(instrument)
        ? "blocked this run (conflicting intentions or quarantined history)"
        : "no position from its strategy today";
    } else if (targetWeight > 0) {
      stance = "long";
      why =
        family === "trend"
          ? `${params.lookbackMonths}-month trend up; inverse-volatility weight`
          : `${FAMILY_LABEL[family]} long leg${strategyId ? ` of ${strategyId}` : ""}`;
    } else if (targetWeight < 0) {
      stance = "short";
      why =
        family === "trend"
          ? `${params.lookbackMonths}-month trend down; short sleeve, inverse-volatility weight`
          : `${FAMILY_LABEL[family]} short leg${strategyId ? ` of ${strategyId}` : ""}`;
    } else {
      stance = currentWeight !== 0 ? "exit" : "watch";
      why = "target is flat";
    }
    const role =
      stance === "hedge" || stance === "unmanaged" || stance === "watch" || stance === "exit"
        ? stance
        : `${family}_${stance}`;
    const exitRule =
      stance === "unmanaged"
        ? "closed in full; re-enters only if a strategy adds it to its universe"
        : stance === "watch" || stance === "exit"
          ? "re-enters when its strategy gives a position and nothing blocks it"
          : EXIT_RULE[family](stance, params.lookbackMonths);
    const gap = targetWeight - currentWeight;
    const status: FinancePositionStatus =
      (currentWeight > 0 && targetWeight < 0) || (currentWeight < 0 && targetWeight > 0)
        ? "reversing"
        : params.waiting.has(instrument)
          ? "waiting"
          : stance === "exit" || stance === "unmanaged"
            ? currentWeight !== 0
              ? "closing"
              : "idle"
            : targetWeight === 0 && currentWeight === 0
              ? "idle"
              : currentWeight !== 0 &&
                  Math.sign(currentWeight) === Math.sign(targetWeight) &&
                  Math.abs(gap) <= params.bandFraction
                ? "at_target"
                : "building";
    const previous = prior.get(instrument);
    const since = previous !== undefined && previous.role === role ? previous.since : params.asOf;
    const series = params.closes?.get(instrument);
    entries.push({
      instrument,
      assetKind: financeAssetKind(instrument),
      family,
      familyLabel: FAMILY_LABEL[family],
      stance,
      role,
      strategyId,
      status: params.building.has(instrument) && status === "at_target" ? "building" : status,
      targetWeight: Number(targetWeight.toFixed(4)),
      currentWeight: Number(currentWeight.toFixed(4)),
      beta: series && market ? (financeBeta(series, market) ?? null) : null,
      why,
      exitRule,
      since,
      daysInRole: Number.isFinite(asOfMs)
        ? Math.max(0, Math.floor((asOfMs - Date.parse(since)) / 86_400_000))
        : 0,
    });
  }
  return entries;
}

export type FinanceFamilyBookStats = Readonly<{
  family: FinanceStrategyFamily;
  label: string;
  names: number;
  longs: number;
  shorts: number;
  longGross: number;
  shortGross: number;
  net: number;
  /** Beta of the family's target book to the market (sum of weight x beta). */
  betaToMarket: number | null;
  /** Annualised volatility of the family's target book from aligned daily returns. */
  annualisedVol: number | null;
  /** Share of the whole book's variance this family contributes (can be negative for a hedge). */
  riskShare: number | null;
  /** Realised outcome evidence from the strategy performance review, when it exists. */
  realised: Readonly<{
    closed: number;
    meanReturn: number | null;
    standardError: number | null;
  }> | null;
}>;

function bookReturns(
  weights: readonly (readonly [string, number])[],
  closes: ReadonlyMap<string, readonly number[]>,
  window = 120,
): number[] | null {
  const series = weights
    .map(([instrument, weight]) => {
      const c = closes.get(instrument);
      return c ? ([returns(c), weight] as const) : null;
    })
    .filter((row): row is readonly [number[], number] => row !== null && row[0].length > 0);
  if (series.length === 0) {
    return null;
  }
  const n = Math.min(window, ...series.map(([r]) => r.length));
  if (n < 40) {
    return null;
  }
  const out = Array.from({ length: n }, () => 0);
  for (const [r, w] of series) {
    const tail = r.slice(-n);
    for (let i = 0; i < n; i += 1) {
      out[i] += w * tail[i];
    }
  }
  return out;
}

function variance(values: readonly number[]): number {
  const n = values.length;
  const m = values.reduce((s, v) => s + v, 0) / n;
  return values.reduce((s, v) => s + (v - m) ** 2, 0) / Math.max(1, n - 1);
}

function covariance(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  const x = a.slice(-n);
  const y = b.slice(-n);
  const mx = x.reduce((s, v) => s + v, 0) / n;
  const my = y.reduce((s, v) => s + v, 0) / n;
  let c = 0;
  for (let i = 0; i < n; i += 1) {
    c += (x[i] - mx) * (y[i] - my);
  }
  return c / Math.max(1, n - 1);
}

/** Per-family book statistics: exposure, direction, beta, volatility, risk share, realised record. */
export function financeFamilyBookStats(params: {
  entries: readonly FinancePositionRoleEntry[];
  closes?: ReadonlyMap<string, readonly number[]>;
  rulePerformance?: readonly {
    ruleId: string;
    sampleSize: number;
    meanReturn?: number | null;
    returnStandardError?: number | null;
  }[];
}): readonly FinanceFamilyBookStats[] {
  const families = new Map<FinanceStrategyFamily, FinancePositionRoleEntry[]>();
  for (const entry of params.entries) {
    if (entry.targetWeight === 0) {
      continue;
    }
    families.set(entry.family, [...(families.get(entry.family) ?? []), entry]);
  }
  const all = params.entries
    .filter((e) => e.targetWeight !== 0)
    .map((e) => [e.instrument, e.targetWeight] as const);
  const total = params.closes ? bookReturns(all, params.closes) : null;
  const totalVar = total ? variance(total) : null;
  const stats: FinanceFamilyBookStats[] = [];
  for (const [family, rows] of families) {
    const weights = rows.map((e) => [e.instrument, e.targetWeight] as const);
    const own = params.closes ? bookReturns(weights, params.closes) : null;
    const betas = rows.map((e) => (e.beta === null ? null : e.targetWeight * e.beta));
    const strategies = new Set(
      rows.map((e) => e.strategyId).filter((s): s is string => s !== null),
    );
    const perf = (params.rulePerformance ?? []).filter((r) => strategies.has(r.ruleId));
    const closed = perf.reduce((s, r) => s + r.sampleSize, 0);
    stats.push({
      family,
      label: FAMILY_LABEL[family],
      names: rows.length,
      longs: rows.filter((e) => e.targetWeight > 0).length,
      shorts: rows.filter((e) => e.targetWeight < 0).length,
      longGross: Number(rows.reduce((s, e) => s + Math.max(0, e.targetWeight), 0).toFixed(4)),
      shortGross: Number(rows.reduce((s, e) => s + Math.max(0, -e.targetWeight), 0).toFixed(4)),
      net: Number(rows.reduce((s, e) => s + e.targetWeight, 0).toFixed(4)),
      betaToMarket: betas.every((b) => b !== null)
        ? Number(betas.reduce((s, b) => s + b, 0).toFixed(3))
        : null,
      annualisedVol: own ? Number(Math.sqrt(variance(own) * 252).toFixed(4)) : null,
      riskShare:
        own && total && totalVar && totalVar > 0
          ? Number((covariance(own, total) / totalVar).toFixed(3))
          : null,
      realised:
        perf.length === 0
          ? null
          : {
              closed,
              meanReturn: perf.length === 1 ? (perf[0].meanReturn ?? null) : null,
              standardError: perf.length === 1 ? (perf[0].returnStandardError ?? null) : null,
            },
    });
  }
  return stats.toSorted((a, b) => b.longGross + b.shortGross - (a.longGross + a.shortGross));
}

export function summarizeFinancePositionRoles(entries: readonly FinancePositionRoleEntry[]) {
  const byRole: Record<string, number> = {};
  const byFamily: Record<string, number> = {};
  for (const entry of entries) {
    byRole[entry.role] = (byRole[entry.role] ?? 0) + 1;
    byFamily[entry.family] = (byFamily[entry.family] ?? 0) + 1;
  }
  return { count: entries.length, byRole, byFamily };
}

/** Write the roster and append one history line per role change. Never throws. */
export function persistFinancePositionRoles(
  directory: string,
  asOf: string,
  entries: readonly FinancePositionRoleEntry[],
  familyStats: readonly FinanceFamilyBookStats[] = [],
): string | null {
  try {
    const prior = readPriorRoles(directory);
    const changes = entries.filter((entry) => prior.get(entry.instrument)?.role !== entry.role);
    if (changes.length > 0) {
      fs.appendFileSync(
        path.join(directory, FINANCE_POSITION_ROLE_HISTORY_FILENAME),
        changes
          .map((entry) =>
            JSON.stringify({
              at: asOf,
              instrument: entry.instrument,
              from: prior.get(entry.instrument)?.role ?? null,
              to: entry.role,
              strategyId: entry.strategyId,
              why: entry.why,
            }),
          )
          .join("\n") + "\n",
        { mode: 0o600 },
      );
    }
    const file = path.join(directory, FINANCE_POSITION_ROLES_FILENAME);
    const temporary = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(
      temporary,
      `${JSON.stringify(
        {
          schemaVersion: "lcx_finance_position_roles_v2",
          asOf,
          summary: summarizeFinancePositionRoles(entries),
          families: familyStats,
          entries,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    fs.renameSync(temporary, file);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
