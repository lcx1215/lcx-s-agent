import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  financePaperEconomicsPromotionsPath,
  financePaperPromotionsPath,
} from "./finance-state-dir.js";

/** Legacy records are retained for audit, but no longer control paper execution. */
export const FINANCE_PAPER_PROMOTION_SCHEMA_VERSION =
  "lcx_finance_paper_tuning_promotion_v1" as const;
export const FINANCE_DIRECTIONAL_CALIBRATION_BLOCK_REASON =
  "directional_forecast_outcomes_are_not_net_trade_pnl" as const;
export const FINANCE_PAPER_EXECUTION_BLOCK_REASON =
  "net_trade_economics_promotion_contract_unavailable" as const;

export type FinancePaperPromotion = Readonly<{
  schemaVersion: typeof FINANCE_PAPER_PROMOTION_SCHEMA_VERSION;
  promotionId: string;
  proposalId: string;
  knob: "convictionFloor";
  previous: number | null;
  promoted: number;
  sampleCount: number;
  scoredEvidenceRef: string;
  promotedAt: string;
  authority: "paper_only";
  status: "promoted";
  basis: string;
  /** Added on read: the historical evidence was forecast direction, not trade P&L. */
  evidenceScope: "legacy_directional_calibration_only";
  executionEligible: false;
}>;

type StoredFinancePaperPromotion = Omit<
  FinancePaperPromotion,
  "evidenceScope" | "executionEligible"
>;

function isPromotion(value: unknown): value is StoredFinancePaperPromotion {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const row = value as Record<string, unknown>;
  return (
    row.schemaVersion === FINANCE_PAPER_PROMOTION_SCHEMA_VERSION &&
    typeof row.promotionId === "string" &&
    typeof row.proposalId === "string" &&
    row.knob === "convictionFloor" &&
    (row.previous === null ||
      (typeof row.previous === "number" &&
        Number.isFinite(row.previous) &&
        row.previous >= 0 &&
        row.previous <= 1)) &&
    typeof row.promoted === "number" &&
    Number.isFinite(row.promoted) &&
    row.promoted >= 0 &&
    row.promoted <= 1 &&
    Number.isSafeInteger(row.sampleCount) &&
    Number(row.sampleCount) > 0 &&
    typeof row.scoredEvidenceRef === "string" &&
    typeof row.promotedAt === "string" &&
    row.authority === "paper_only" &&
    row.status === "promoted" &&
    typeof row.basis === "string"
  );
}

/** Read historical directional-calibration promotions with their execution boundary attached. */
export function readFinancePaperPromotionHistory(
  directory: string,
): readonly FinancePaperPromotion[] {
  const filename = financePaperPromotionsPath(directory);
  if (!existsSync(filename)) {
    return [];
  }
  return readFileSync(filename, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line, index) => {
      const value: unknown = JSON.parse(line);
      if (!isPromotion(value)) {
        throw new Error(`invalid legacy paper calibration record at line ${index + 1}`);
      }
      return Object.freeze({
        ...value,
        evidenceScope: "legacy_directional_calibration_only" as const,
        executionEligible: false as const,
      });
    });
}

/** Current trade-economics promotions; v1 directional-only history never qualifies. */
export function readFinancePaperPromotions(_directory: string): readonly FinancePaperPromotion[] {
  return [];
}

/** Most recent historical forecast-calibration baseline; never an execution authorization. */
export function latestFinanceDirectionalCalibrationPromotion(
  directory: string,
): FinancePaperPromotion | null {
  return readFinancePaperPromotionHistory(directory).at(-1) ?? null;
}

/** Current paper execution promotion; unavailable until a net-trade evidence contract exists. */
export function latestFinancePaperPromotion(_directory: string): FinancePaperPromotion | null {
  return null;
}

// ---------------------------------------------------------------------------
// Trade-economics promotions
//
// The legacy record above is forecast-direction calibration and is explicitly
// `executionEligible: false`. This section is the *net trade* evidence contract
// that was previously "unavailable": it records that a paper track earned money
// after costs, over enough sessions, with an acceptable drawdown — and only this
// kind of record may authorise a live venue.
// ---------------------------------------------------------------------------

export const FINANCE_PAPER_ECONOMICS_PROMOTION_SCHEMA_VERSION =
  "lcx_finance_paper_economics_promotion_v1" as const;

const EconomicsPromotionSchema = z
  .object({
    schemaVersion: z.literal(FINANCE_PAPER_ECONOMICS_PROMOTION_SCHEMA_VERSION),
    promotionId: z.string().min(1),
    at: z.string().datetime(),
    venue: z.string().min(1),
    evidence: z
      .object({
        sessions: z.number().int().nonnegative(),
        fills: z.number().int().nonnegative(),
        totalReturnPct: z.number().finite(),
        maxDrawdownPct: z.number().finite(),
      })
      .strict(),
    thresholds: z
      .object({
        minFills: z.number().int().nonnegative(),
        minSessions: z.number().int().nonnegative(),
        minNetReturnPct: z.number().finite(),
        maxDrawdownPct: z.number().finite(),
      })
      .strict(),
    executionEligible: z.literal(true),
    basis: z.string().min(1),
  })
  .strict();

export type FinancePaperEconomicsPromotion = Readonly<z.infer<typeof EconomicsPromotionSchema>>;

/**
 * Read trade-economics promotions.
 *
 * A malformed line is skipped rather than thrown: an unreadable promotion must
 * not become "no promotion exists" silently, but it also must not crash the
 * execution gate. Callers treat a short list as "not eligible".
 */
export function readFinancePaperEconomicsPromotions(
  directory: string,
): readonly FinancePaperEconomicsPromotion[] {
  const filename = financePaperEconomicsPromotionsPath(directory);
  if (!existsSync(filename)) {
    return [];
  }
  const out: FinancePaperEconomicsPromotion[] = [];
  for (const line of readFileSync(filename, "utf8").split("\n")) {
    if (!line.trim()) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const result = EconomicsPromotionSchema.safeParse(parsed);
    if (result.success) {
      out.push(Object.freeze(result.data));
    }
  }
  return out;
}

/** Latest trade-economics promotion, or null when the paper track has not qualified. */
/**
 * How long a paper-economics promotion authorises live execution. Aligned with
 * the 30-day settlement horizon: beyond it the evidence is stale and the track
 * must be re-measured. Without this, one good month authorises real money
 * forever, even after the strategy degrades and its parameters are rolled back.
 */
export const FINANCE_PAPER_ECONOMICS_PROMOTION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

export function isFinancePaperEconomicsPromotionFresh(
  promotion: FinancePaperEconomicsPromotion,
  now: number = Date.now(),
): boolean {
  const observedAt = Date.parse(promotion.at);
  const age = now - observedAt;
  return Number.isFinite(age) && age >= 0 && age <= FINANCE_PAPER_ECONOMICS_PROMOTION_TTL_MS;
}

export function latestFinancePaperEconomicsPromotion(
  directory: string,
): FinancePaperEconomicsPromotion | null {
  const promotion = readFinancePaperEconomicsPromotions(directory).at(-1) ?? null;
  // A stale record is not a promotion. Returning null keeps every consumer on
  // the same "no evidence" path instead of inventing a second validity concept.
  return promotion !== null && isFinancePaperEconomicsPromotionFresh(promotion) ? promotion : null;
}

/** Append one promotion. Append-only: an existing record is never rewritten. */
export async function appendFinancePaperEconomicsPromotion(
  directory: string,
  input: Omit<FinancePaperEconomicsPromotion, "schemaVersion">,
): Promise<FinancePaperEconomicsPromotion> {
  const record = EconomicsPromotionSchema.parse({
    ...input,
    schemaVersion: FINANCE_PAPER_ECONOMICS_PROMOTION_SCHEMA_VERSION,
  });
  await fs.mkdir(directory, { recursive: true });
  await fs.appendFile(
    path.join(directory, path.basename(financePaperEconomicsPromotionsPath(directory))),
    `${JSON.stringify(record)}\n`,
    "utf8",
  );
  return Object.freeze(record);
}
