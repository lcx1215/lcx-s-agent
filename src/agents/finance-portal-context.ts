/**
 * Read-only bridge from portal decisions into the trading decision context.
 *
 * This is operator context for the approval seat, NOT an order, NOT execution
 * authority, and NOT permission to relax any safety gate. The path is fixed to
 * the canonical workspace memory file; callers cannot supply a path.
 */

import fs from "node:fs";
import path from "node:path";

const PORTAL_DECISIONS_FILENAME = "portal-decisions.md";
const LINE_PATTERN = /^- \[([^\]]+)\] \[([^\]]+)\] (.+?)(?: — (.+))?$/u;
const HEADER =
  "[operator portal decisions · context only · no execution authority · read from memory/portal-decisions.md]";

export type PortalDecisionContext = Readonly<{
  text?: string;
  count: number;
  source?: string;
}>;

function decisionsPath(params: { home?: string }): string {
  const home =
    params.home ?? process.env.OPENCLAW_HOME ?? path.join(process.env.HOME ?? "", ".openclaw");
  return path.join(home, "workspace", "memory", PORTAL_DECISIONS_FILENAME);
}

/** Return the most recent valid portal decisions as bounded approval-seat context. */
export function readPortalDecisionContext(
  params: {
    home?: string;
    limit?: number;
    maxBytes?: number;
  } = {},
): PortalDecisionContext {
  const limit = params.limit ?? 5;
  const maxBytes = params.maxBytes ?? 3000;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error("portal decision limit must be an integer in [1,50]");
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 100 || maxBytes > 32_000) {
    throw new Error("portal decision maxBytes must be an integer in [100,32000]");
  }
  const source = decisionsPath(params);
  let content: string;
  try {
    content = fs.readFileSync(source, "utf8");
  } catch {
    return { count: 0 };
  }
  const lines: string[] = [];
  for (const line of content.split("\n")) {
    const match = LINE_PATTERN.exec(line.trim());
    if (!match) {
      continue;
    }
    lines.push(`- ${match[1]} [${match[2]}] ${match[3]}${match[4] ? ` (${match[4]})` : ""}`);
  }
  const tail = lines.slice(-limit);
  if (tail.length === 0) {
    return { count: 0, source };
  }
  const accepted: string[] = [];
  let bytes = Buffer.byteLength(HEADER, "utf8");
  for (const line of tail.toReversed()) {
    const size = Buffer.byteLength(`\n${line}`, "utf8");
    if (bytes + size > maxBytes) {
      break;
    }
    accepted.unshift(line);
    bytes += size;
  }
  if (accepted.length === 0) {
    return { count: 0, source };
  }
  return {
    text: `${HEADER}\n${accepted.join("\n")}`,
    count: accepted.length,
    source,
  };
}
