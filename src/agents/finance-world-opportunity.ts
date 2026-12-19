/**
 * Turn a world digest into opportunity candidates.
 *
 * The digest answers "what does the world look like"; this answers "where could we be
 * wrong, or early". Four shapes are computable from what the digest actually collects,
 * and each one is stated as a hypothesis with the two facts that create it and the
 * check that would kill it — never as a verdict:
 *
 *  - `unpriced_move`: an official level moved hard against its own recent history while
 *    the news leg returned nothing. The tape moved and nobody wrote about it: either an
 *    information gap, or the move is noise. Both are worth a look, neither is a trade.
 *  - `narrative_without_tape`: heavy coverage, flat tape. The narrative may already be
 *    priced, or the market may disagree with it — an expectation gap in either direction.
 *  - `relative_value_spread`: two structurally linked prices (Brent against WTI) moved
 *    apart relative to their own spread history. A relative-value candidate, explicitly
 *    not an executable arbitrage: these prints are lagged official data, not simultaneous
 *    quotes, so a wide spread here can be a data artefact.
 *  - `stale_view`: our newest observation is old. That is an information gap against us,
 *    and it is the one candidate that is always true when it fires.
 *  - `source_disagreement`: two providers disagree about the same print. Resolve it before
 *    believing either.
 *
 * The honesty rule that matters most here: a news leg that FAILED is not a news leg that
 * found nothing. A missing signal is skipped rather than read as "no coverage", because
 * that would turn our own outage into a fake opportunity.
 */

import { NEWS_PARTIAL_COVERAGE_GAP_PREFIX } from "./finance-world-research.js";
import type {
  WorldResearchResult,
  WorldResearchTopicDigest,
  WorldSeriesView,
} from "./finance-world-research.js";

export type WorldOpportunityKind =
  | "unpriced_move"
  | "narrative_without_tape"
  | "relative_value_spread"
  | "stale_view"
  | "source_disagreement";

export type WorldOpportunity = Readonly<{
  id: string;
  kind: WorldOpportunityKind;
  label: string;
  strength: "weak" | "moderate";
  /** Topic ids this candidate came from; the only supported way to map it to an instrument. */
  topics: readonly string[];
  /** The facts that create the gap, each naming its provider and date. */
  evidence: readonly string[];
  /** What would prove this is not an opportunity. */
  falsifier: string;
  /** The cheapest next check, phrased as an action rather than a hope. */
  nextCheck: string;
  /**
   * How much the news leg actually saw. Only set for signals that read silence as
   * evidence: a thin wire makes "no coverage" weak, and saying so is the difference
   * between an information gap and our own blind spot.
   */
  coverage?: Readonly<{
    confidence: "high" | "low";
    headlines: number;
    sourcesOk: number;
    sourcesTotal: number;
    note?: string;
  }>;
}>;

/** A move this large against the series' own history is worth explaining. */
const MOVE_Z_MODERATE = 2;
const MOVE_Z_WEAK = 1.5;
/** Below this the tape is flat, which is what makes heavy coverage interesting. */
const FLAT_Z = 0.5;
/** Coverage count that counts as "much talk". */
const NARRATIVE_MIN_NEWS = 3;
/** Points needed before a z-score means anything at all. */
const MIN_POINTS = 8;
/** Days after which an official print is too old to call a current view. */
const STALE_DAYS = 10;
/** Below this the wire is too thin to treat silence as evidence of no coverage. */
const WIRE_MIN_HEADLINES = 30;
const WIRE_MIN_SOURCES = 2;

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function stdDev(values: readonly number[]): number {
  if (values.length < 2) {
    return 0;
  }
  const average = mean(values);
  const variance =
    values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

/**
 * How far the newest point sits from the mean of the points before it, in standard
 * deviations. Leave-one-out on purpose: including the outlier in its own baseline
 * shrinks the score exactly when the move is most interesting.
 */
export function latestMoveZ(
  points: readonly Readonly<{ date: string; value: number }>[],
): number | null {
  if (points.length < MIN_POINTS) {
    return null;
  }
  const history = points.slice(0, -1).map((point) => point.value);
  const latest = points.at(-1)!.value;
  const deviation = stdDev(history);
  if (deviation === 0) {
    return null;
  }
  return (latest - mean(history)) / deviation;
}

function strengthOf(z: number): "weak" | "moderate" {
  return Math.abs(z) >= MOVE_Z_MODERATE ? "moderate" : "weak";
}

function fmt(value: number): string {
  return Math.abs(value) >= 100 ? value.toFixed(2) : value.toFixed(4);
}

/**
 * True when the topic's news leg failed as a whole, so its silence proves nothing.
 *
 * A partial wire outage is not a dead leg: when most feeds answered, "no headline"
 * still means something, only less — the coverage block already marks a thin wire.
 * Treating any failed feed as an unreadable leg suppressed every news-based candidate
 * for eleven consecutive days (2026-12-09..19: ft-world unreachable while 6/7 feeds
 * answered 155 headlines).
 */
function newsLegUnreadable(digest: WorldResearchTopicDigest): boolean {
  return digest.gaps.some(
    (gap) => gap.startsWith("news:") && !gap.startsWith(NEWS_PARTIAL_COVERAGE_GAP_PREFIX),
  );
}

function seriesEvidence(
  digest: WorldResearchTopicDigest,
  view: WorldSeriesView,
  z: number,
): string[] {
  const latest = view.points.at(-1)!;
  const previous = view.points.at(-2)!;
  return [
    `${digest.topic.label}: ${fmt(latest.value)} on ${latest.date}, ${fmt(previous.value)} on ${previous.date} (${view.provider})`,
    `that is ${z >= 0 ? "+" : ""}${z.toFixed(1)}σ against the ${view.points.length - 1} observations before it`,
  ];
}

/** Structurally linked pairs whose divergence is a relative-value question. */
export const WORLD_SPREAD_PAIRS: readonly Readonly<{
  left: string;
  right: string;
  label: string;
  unit: string;
}>[] = Object.freeze([
  {
    left: "brent",
    right: "wti",
    label: "Brent minus WTI",
    unit: "USD/bbl",
  },
]);

function alignByDate(
  left: WorldSeriesView,
  right: WorldSeriesView,
): { date: string; value: number }[] {
  const rightByDate = new Map(right.points.map((point) => [point.date, point.value]));
  const aligned: { date: string; value: number }[] = [];
  for (const point of left.points) {
    const other = rightByDate.get(point.date);
    if (other !== undefined) {
      aligned.push({ date: point.date, value: point.value - other });
    }
  }
  return aligned;
}

function findView(
  digests: readonly WorldResearchTopicDigest[],
  topicId: string,
): WorldSeriesView | undefined {
  return digests.find((digest) => digest.topic.id === topicId)?.series[0];
}

/**
 * Scan a digest for opportunity candidates. Pure: same digest in, same candidates out.
 */
export function scanWorldOpportunities(
  result: WorldResearchResult,
  options: { asOf?: Date; staleDays?: number } = {},
): readonly WorldOpportunity[] {
  const asOf = options.asOf ?? new Date(result.asOf);
  // An artifact from before the multi-source wire has no coverage field. Unknown
  // coverage is treated as thin, never as wide: silence must earn its confidence.
  const wire = result.newsCoverage ?? { items: 0, sourcesOk: 0, sourcesTotal: 0 };
  const wireConfident = wire.items >= WIRE_MIN_HEADLINES && wire.sourcesOk >= WIRE_MIN_SOURCES;
  const newsCoverage = {
    confidence: wireConfident ? ("high" as const) : ("low" as const),
    headlines: wire.items,
    sourcesOk: wire.sourcesOk,
    sourcesTotal: wire.sourcesTotal,
    ...(wireConfident
      ? {}
      : {
          note: `wire had ${wire.items} headline(s) from ${wire.sourcesOk}/${wire.sourcesTotal} source(s), so silence is weak evidence`,
        }),
  };
  const staleDays = options.staleDays ?? STALE_DAYS;
  const opportunities: WorldOpportunity[] = [];
  const ordered: { opportunity: WorldOpportunity; score: number }[] = [];

  for (const digest of result.topics) {
    const view = digest.series[0];
    if (view === undefined || view.points.length === 0) {
      continue;
    }
    const latest = view.points.at(-1)!;
    const ageDays = (asOf.getTime() - Date.parse(`${latest.date}T00:00:00.000Z`)) / 86_400_000;
    if (Number.isFinite(ageDays) && ageDays > staleDays) {
      ordered.push({
        score: ageDays / staleDays,
        opportunity: {
          id: `stale:${digest.topic.id}`,
          kind: "stale_view",
          topics: [digest.topic.id],
          label: `${digest.topic.label}: our newest print is ${Math.floor(ageDays)} days old`,
          strength: ageDays > staleDays * 3 ? "moderate" : "weak",
          evidence: [
            `newest observation ${latest.date} = ${fmt(latest.value)} (${view.provider})`,
            `digest as-of ${result.asOf}`,
          ],
          falsifier:
            "a fresher print from the same provider, or a statement that the series was discontinued, makes this a source problem rather than a market gap",
          nextCheck: `re-read ${view.seriesId} and check whether the provider still publishes it`,
        },
      });
    }
    const z = latestMoveZ(view.points);
    // Two providers on the same series and date: a disagreement is a data question, so
    // it must not be gated behind the move score — a short series still has a conflict.
    if (digest.series.length > 1) {
      for (let index = 0; index < digest.series.length; index += 1) {
        for (let other = index + 1; other < digest.series.length; other += 1) {
          const left = digest.series[index];
          const right = digest.series[other];
          if (left.seriesId !== right.seriesId || left.provider === right.provider) {
            continue;
          }
          const rightByDate = new Map(right.points.map((point) => [point.date, point.value]));
          for (const point of left.points.slice(-3)) {
            const compare = rightByDate.get(point.date);
            if (compare === undefined || compare === 0) {
              continue;
            }
            const relative = Math.abs(point.value - compare) / Math.abs(compare);
            if (relative > 0.01) {
              ordered.push({
                score: relative * 100,
                opportunity: {
                  id: `disagree:${digest.topic.id}:${left.provider}:${right.provider}:${point.date}`,
                  kind: "source_disagreement",
                  topics: [digest.topic.id],
                  label: `${digest.topic.label}: ${left.provider} and ${right.provider} disagree by ${(relative * 100).toFixed(1)}%`,
                  strength: relative > 0.05 ? "moderate" : "weak",
                  evidence: [
                    `${left.provider}: ${fmt(point.value)} on ${point.date}`,
                    `${right.provider}: ${fmt(compare)} on ${point.date}`,
                  ],
                  falsifier:
                    "one of the two is a revision or a different unit, not a different market",
                  nextCheck: "read both sources' units and revision notes before choosing one",
                },
              });
            }
          }
        }
      }
    }
    if (z === null) {
      continue;
    }
    if (Math.abs(z) >= MOVE_Z_WEAK && digest.newsCount === 0 && !newsLegUnreadable(digest)) {
      ordered.push({
        score: Math.abs(z),
        opportunity: {
          id: `unpriced:${digest.topic.id}`,
          kind: "unpriced_move",
          topics: [digest.topic.id],
          label: `${digest.topic.label} moved ${z >= 0 ? "up" : "down"} ${Math.abs(z).toFixed(1)}σ with no coverage${wireConfident ? "" : " (thin wire)"}`,
          strength: strengthOf(z),
          evidence: seriesEvidence(digest, view, z),
          falsifier:
            "if the move is a data revision or the news leg is simply thin for this topic, there is no gap to trade",
          nextCheck: `look for a dated story explaining the ${latest.date} print before treating it as under-covered`,
          coverage: newsCoverage,
        },
      });
    }
    if (
      Math.abs(z) < FLAT_Z &&
      digest.newsCount >= NARRATIVE_MIN_NEWS &&
      !newsLegUnreadable(digest)
    ) {
      ordered.push({
        score: digest.newsCount / NARRATIVE_MIN_NEWS,
        opportunity: {
          id: `narrative:${digest.topic.id}`,
          kind: "narrative_without_tape",
          topics: [digest.topic.id],
          label: `${digest.topic.label}: ${digest.newsCount} stories, flat tape${wireConfident ? "" : " (thin wire)"}`,
          strength: digest.newsCount >= NARRATIVE_MIN_NEWS * 2 ? "moderate" : "weak",
          evidence: [
            `${digest.newsCount} news records in the digest`,
            `latest ${fmt(view.points.at(-1)!.value)} on ${view.points.at(-1)!.date} is ${z.toFixed(1)}σ from its recent mean`,
          ],
          falsifier:
            "if the stories are all about a forward event the level cannot show yet, the tape is not disagreeing with the narrative — it is simply early",
          nextCheck:
            "check whether the coverage names a dated catalyst the level would only reflect later",
        },
      });
    }
  }

  for (const pair of WORLD_SPREAD_PAIRS) {
    const left = findView(result.topics, pair.left);
    const right = findView(result.topics, pair.right);
    if (left === undefined || right === undefined) {
      continue;
    }
    const spread = alignByDate(left, right);
    const z = latestMoveZ(spread);
    if (z === null || Math.abs(z) < MOVE_Z_WEAK) {
      continue;
    }
    const latest = spread.at(-1)!;
    ordered.push({
      score: Math.abs(z),
      opportunity: {
        id: `spread:${pair.left}:${pair.right}`,
        kind: "relative_value_spread",
        topics: [pair.left, pair.right],
        label: `${pair.label} at ${fmt(latest.value)} ${pair.unit}, ${z >= 0 ? "+" : ""}${z.toFixed(1)}σ vs its own history`,
        strength: strengthOf(z),
        evidence: [
          `${left.provider} ${pair.left} and ${right.provider} ${pair.right}, aligned on ${spread.length} shared dates`,
          `spread ${fmt(latest.value)} ${pair.unit} on ${latest.date}`,
        ],
        falsifier:
          "these are lagged official prints, not simultaneous quotes: if the two markets were not open together, the spread is a data artefact rather than a tradable difference",
        nextCheck:
          "confirm both legs are live quotes for the same session before calling it relative value",
      },
    });
  }

  const ranked = ordered.toSorted((a, b) => b.score - a.score);
  for (const entry of ranked) {
    opportunities.push(entry.opportunity);
  }
  return opportunities;
}

/** Render candidates as the section a model or an operator reads first. */
export function renderWorldOpportunities(opportunities: readonly WorldOpportunity[]): string {
  if (opportunities.length === 0) {
    return [
      "## Opportunity candidates",
      "",
      "None. No computable gap crossed its threshold on this digest: no large move without",
      "coverage, no heavy coverage on a flat tape, no wide linked spread, no stale print.",
      "",
    ].join("\n");
  }
  const lines = [
    "## Opportunity candidates",
    "",
    "Hypotheses, not verdicts. Each names the two facts that create it and the check that",
    "would kill it; none of them is an order, and a spread here is not an executable",
    "arbitrage because the underlying prints are lagged official data.",
    "",
  ];
  for (const opportunity of opportunities) {
    lines.push(`### ${opportunity.label}`);
    lines.push(`kind: ${opportunity.kind}; strength: ${opportunity.strength}`);
    for (const evidence of opportunity.evidence) {
      lines.push(`- ${evidence}`);
    }
    lines.push(`- falsifier: ${opportunity.falsifier}`);
    lines.push(`- next check: ${opportunity.nextCheck}`);
    lines.push("");
  }
  return lines.join("\n");
}
