import type { SecFactsPayload } from "./finance-us-equity-source-adapters.js";

/** Retain missing fields; never combine different filing accessions or annual durations. */
export function secAnnualOperatingStatements(
  payload: SecFactsPayload,
  instrument: string,
  asOf: string,
) {
  const namespace = payload.facts?.["us-gaap"] ? "us-gaap" : "ifrs-full";
  const facts = payload.facts?.[namespace] ?? {};
  const ifrs = namespace === "ifrs-full";
  const operatingTag = ifrs
    ? "CashFlowsFromUsedInOperatingActivities"
    : "NetCashProvidedByUsedInOperatingActivities";
  const available = (filed: unknown) =>
    typeof filed === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(filed)
      ? Date.parse(filed + "T00:00:00Z") + 36 * 3600_000
      : NaN;
  const cohorts = Object.entries(facts[operatingTag]?.units ?? {})
    .filter(([unit]) => /^[A-Z]{3}$/u.test(unit))
    .flatMap(([currency, rows]) => rows.map((row) => ({ ...row, currency })))
    .filter((f): f is typeof f & { accn: string; start: string; end: string } => {
      const days = (Date.parse(String(f.end)) - Date.parse(String(f.start))) / 86400_000;
      return (
        typeof f.form === "string" &&
        /^(?:10-K|20-F|40-F)(?:\/A)?$/u.test(f.form) &&
        typeof f.accn === "string" &&
        typeof f.start === "string" &&
        typeof f.end === "string" &&
        days >= 300 &&
        days <= 380 &&
        available(f.filed) <= Date.parse(asOf)
      );
    });
  const seen = new Set<string>();
  return cohorts
    .toSorted(
      (a, b) =>
        String(b.end).localeCompare(String(a.end)) ||
        String(b.filed).localeCompare(String(a.filed)),
    )
    .flatMap((cohort) => {
      const key = `${cohort.accn}:${cohort.start}:${cohort.end}`;
      if (seen.has(key)) {
        return [];
      }
      seen.add(key);
      const provenance: Record<string, string> = {};
      const pick = (
        name: string,
        tags: string[],
        unit = cohort.currency,
        duration = true,
      ): number | undefined => {
        for (const tag of tags) {
          const rows = (facts[tag]?.units?.[unit] ?? []).filter(
            (f) =>
              f.accn === cohort.accn &&
              f.end === cohort.end &&
              f.filed === cohort.filed &&
              (duration ? f.start === cohort.start : f.start === undefined),
          );
          const values = [
            ...new Set(
              rows
                .map((f) => f.val)
                .filter((v): v is number => typeof v === "number" && Number.isFinite(v)),
            ),
          ];
          if (values.length > 1) {
            return undefined;
          }
          if (values.length === 1) {
            provenance[name] = tag;
            return values[0];
          }
        }
        return undefined;
      };
      const debtCurrent = pick("debtCurrent", ["LongTermDebtCurrent"], cohort.currency, false);
      const debtNoncurrent = pick(
        "debtNoncurrent",
        ["LongTermDebtNoncurrent"],
        cohort.currency,
        false,
      );
      const commercialPaper = pick("commercialPaper", ["CommercialPaper"], cohort.currency, false);
      // This supported decomposition must be explicit; absent short-term debt is not zero.
      const totalDebt =
        debtCurrent !== undefined && debtNoncurrent !== undefined && commercialPaper !== undefined
          ? debtCurrent + debtNoncurrent + commercialPaper
          : undefined;
      return [
        {
          symbol: instrument,
          reportedCurrency: cohort.currency,
          accountingStandard: namespace,
          period: "FY",
          date: String(cohort.end),
          periodStart: cohort.start,
          filingDate: String(cohort.filed),
          accessionNumber: cohort.accn,
          publicationPrecision: "date_only_conservative_36h",
          statementProvider: "sec_edgar",
          revenue: pick(
            "revenue",
            ifrs
              ? ["Revenue", "RevenueFromContractsWithCustomers"]
              : [
                  "RevenueFromContractWithCustomerExcludingAssessedTax",
                  "Revenues",
                  "SalesRevenueNet",
                ],
          ),
          netIncome: pick("netIncome", [ifrs ? "ProfitLoss" : "NetIncomeLoss"]),
          weightedAverageShsOutDil: pick(
            "dilutedShares",
            [
              ifrs
                ? "AdjustedWeightedAverageShares"
                : "WeightedAverageNumberOfDilutedSharesOutstanding",
            ],
            "shares",
          ),
          operatingCashFlow: pick("operatingCashFlow", [operatingTag]),
          capitalExpenditure: pick("capitalExpenditure", [
            ifrs
              ? "PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities"
              : "PaymentsToAcquirePropertyPlantAndEquipment",
          ]),
          cashAndCashEquivalents: pick(
            "cash",
            [ifrs ? "CashAndCashEquivalents" : "CashAndCashEquivalentsAtCarryingValue"],
            cohort.currency,
            false,
          ),
          totalDebt,
          debtCurrent,
          debtNoncurrent,
          commercialPaper,
          debtDefinition: ifrs
            ? "IFRS borrowing and lease obligations are not normalized by this projection"
            : "long-term debt current and noncurrent plus commercial paper; inspect other borrowing and lease obligations separately",
          factTags: provenance,
        },
      ];
    });
}
