/**
 * Shared evidence summary builder.
 *
 * Leaf module on purpose: both the review executor and the capability dispatcher build
 * evidence summaries, and the dispatcher must not import the executor — that would recreate
 * the module-init cycle fixed earlier. This function imports nothing, so either side can use
 * it without a cycle. Behaviour is byte-identical to the previous local copy.
 */
export function summarizeEvidence(
  output: unknown,
  priority: Record<string, unknown>,
  excludedKeys: readonly string[] = [],
): string {
  const outputRecord =
    output && typeof output === "object" ? (output as Record<string, unknown>) : { value: output };
  const summary: Record<string, unknown> = { ...priority };
  if (Buffer.byteLength(JSON.stringify(summary), "utf8") > 1200) {
    throw new Error("required evidence summary exceeds budget");
  }
  const omittedKeys: string[] = [];
  for (const [key, value] of Object.entries(outputRecord)) {
    if (excludedKeys.includes(key)) {
      omittedKeys.push(key);
      continue;
    }
    if (Object.hasOwn(priority, key)) {
      continue;
    }
    if (Buffer.byteLength(JSON.stringify({ ...summary, [key]: value }), "utf8") <= 1200) {
      summary[key] = value;
    } else {
      omittedKeys.push(key);
    }
  }
  const summaryText = JSON.stringify({
    result: summary,
    omittedKeys,
    ...(omittedKeys.includes("returns") && Array.isArray(outputRecord.returns)
      ? { omittedReturnCount: outputRecord.returns.length }
      : {}),
  });
  if (Buffer.byteLength(summaryText, "utf8") > 1600) {
    throw new Error("evidence summary exceeds budget");
  }
  return summaryText;
}
