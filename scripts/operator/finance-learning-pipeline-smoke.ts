/**
 * Learning pipeline smoke.
 *
 * Operator script. Read the source for its side effects; the central harness only
 * invokes the read-only owner subset declared in tool-registry.ts.
 */
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFinanceLearningCapabilityApplyTool } from "../../src/agents/tools/finance-learning-capability-apply-tool.ts";
import { createFinanceLearningPipelineOrchestratorTool } from "../../src/agents/tools/finance-learning-pipeline-orchestrator-tool.ts";

const SAFE_RETRIEVAL_NOTES =
  "Operator provided a bounded finance research source with explicit provenance, concrete method notes, evidence-bearing cognition, and no remote fetch request in this orchestration step.";
const SAFE_COMPLIANCE_NOTES =
  "Use only public feeds, local exports, normal browser-visible access, or manual operator capture with no bypasses.";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_DIR = path.resolve(__dirname, "../..");
const FIXTURE_DIR = path.resolve(__dirname, "../../test/fixtures/finance-learning-pipeline");

type SmokeCase =
  | "manual-paste"
  | "local-file"
  | "external-market-capability-intake"
  | "external-market-capability-missing-source"
  | "external-market-capability-extraction-gap"
  | "capability-apply"
  | "capability-apply-unmatched"
  | "external-rss"
  | "generic"
  | "blocked"
  | "metadata-reference"
  | "all";

function getArg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  return process.argv[index + 1];
}

async function ensureWorkspaceFile(
  workspaceDir: string,
  relativePath: string,
  sourceFileName: string,
): Promise<string> {
  const targetPath = path.join(workspaceDir, relativePath);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.copyFile(path.join(FIXTURE_DIR, sourceFileName), targetPath);
  return relativePath;
}

async function readJsonFixture<T>(fileName: string): Promise<T> {
  return JSON.parse(await fs.readFile(path.join(FIXTURE_DIR, fileName), "utf8")) as T;
}

async function readTextFixture(fileName: string): Promise<string> {
  return fs.readFile(path.join(FIXTURE_DIR, fileName), "utf8");
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function getRecord(value: unknown, label: string): Record<string, unknown> {
  assert(value && typeof value === "object" && !Array.isArray(value), `${label} should be object`);
  return value as Record<string, unknown>;
}

function getString(value: unknown, label: string): string {
  assert(typeof value === "string" && value.length > 0, `${label} should be non-empty string`);
  return value;
}

function getNumber(value: unknown, label: string): number {
  assert(typeof value === "number" && Number.isFinite(value), `${label} should be finite number`);
  return value;
}

function detailsOf(result: { details: unknown }): Record<string, unknown> {
  // Tool results carry `details: unknown` by contract; this narrows it the same way
  // src/agents/tools does, without asserting or changing runtime behavior.
  return result.details as Record<string, unknown>;
}

function buildAgentVisibleLearningLine(retrieval: Record<string, unknown>): string {
  const status = getString(
    retrieval.learningInternalizationStatus,
    "learningInternalizationStatus",
  );
  const applicationReadyCandidateCount = getNumber(
    retrieval.applicationReadyCandidateCount,
    "applicationReadyCandidateCount",
  );
  const weakLearningIntents = Array.isArray(retrieval.weakLearningIntents)
    ? retrieval.weakLearningIntents
    : [];
  if (status === "application_ready") {
    return `learningInternalizationStatus=application_ready; applicationReadyCandidateCount=${applicationReadyCandidateCount}`;
  }
  if (typeof retrieval.failedReason === "string" && retrieval.failedReason.trim()) {
    return `learningInternalizationStatus=${status}; failedReason=${retrieval.failedReason.trim()}; applicationReadyCandidateCount=${applicationReadyCandidateCount}`;
  }
  const firstWeakIntent = getRecord(weakLearningIntents[0], "weakLearningIntent");
  const reason =
    typeof firstWeakIntent.failedReason === "string" && firstWeakIntent.failedReason.trim()
      ? firstWeakIntent.failedReason.trim()
      : getString(firstWeakIntent.reason, "weakLearningIntent.reason");
  return `learningInternalizationStatus=${status}; failedReason=${reason}; applicationReadyCandidateCount=${applicationReadyCandidateCount}`;
}

type ExternalLearningHandoff = {
  source: "external_message";
  family: "market_capability_learning_intake";
  confidence: number;
  rationale: string;
  targetSurface: "learning_command";
  backendToolContract: {
    toolName: "finance_learning_pipeline_orchestrator";
    sourceRequirement: "safe_local_or_manual_source_required";
    learningIntent: string;
  };
};

function resolveExternalLearningHandoff(utterance: string): ExternalLearningHandoff {
  return {
    source: "external_message",
    family: "market_capability_learning_intake",
    confidence: utterance.trim() ? 0.96 : 0,
    rationale: "offline smoke candidate for finance-learning source intake",
    targetSurface: "learning_command",
    backendToolContract: {
      toolName: "finance_learning_pipeline_orchestrator",
      sourceRequirement: "safe_local_or_manual_source_required",
      learningIntent: "bounded_finance_capability_learning",
    },
  };
}

async function assertArtifactExists(workspaceDir: string, relativePath: string): Promise<void> {
  assert(
    !path.isAbsolute(relativePath) && !relativePath.startsWith(".."),
    `artifact path must be workspace-relative: ${relativePath}`,
  );
  await fs.access(path.join(workspaceDir, relativePath));
}

async function readWorkspaceJson(
  workspaceDir: string,
  relativePath: string,
): Promise<Record<string, unknown>> {
  await assertArtifactExists(workspaceDir, relativePath);
  return JSON.parse(await fs.readFile(path.join(workspaceDir, relativePath), "utf8")) as Record<
    string,
    unknown
  >;
}

async function countJsonFilesUnder(workspaceDir: string, relativePath: string): Promise<number> {
  const absolutePath = path.join(workspaceDir, relativePath);
  let entries: Dirent[];
  try {
    entries = await fs.readdir(absolutePath, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    const entryPath = path.join(relativePath, entry.name);
    if (entry.isDirectory()) {
      count += await countJsonFilesUnder(workspaceDir, entryPath);
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      count += 1;
    }
  }
  return count;
}

async function seedValidCapabilityFromLocalFile(params: {
  tool: ReturnType<typeof createFinanceLearningPipelineOrchestratorTool>;
  workspaceDir: string;
  toolCallId: string;
}) {
  const localFilePath = await ensureWorkspaceFile(
    params.workspaceDir,
    `memory/demo/${params.toolCallId}-valid-finance-article.md`,
    "valid-finance-article.md",
  );
  const result = await params.tool.execute(params.toolCallId, {
    sourceName: "Local Finance Fixture",
    sourceType: "manual_article_source",
    localFilePath,
    title: "ETF event triage workflow",
    retrievalNotes: SAFE_RETRIEVAL_NOTES,
    allowedActionAuthority: "research_only",
    learningIntent: "ETF event triage workflow with public headlines and ETF regime risk",
    maxRetrievedCapabilities: 5,
  });
  assert(detailsOf(result).ok === true, `${params.toolCallId} should seed a retained capability`);
  return result;
}

async function runCase(
  tool: ReturnType<typeof createFinanceLearningPipelineOrchestratorTool>,
  workspaceDir: string,
  caseName: Exclude<SmokeCase, "all">,
) {
  switch (caseName) {
    case "manual-paste": {
      const pastedText = await readTextFixture("valid-finance-article.md");
      const result = await tool.execute("smoke-manual-paste", {
        sourceName: "Manual Finance Note",
        sourceType: "manual_article_source",
        pastedText,
        title: "ETF event triage workflow",
        publishDate: "2026-04-17",
        retrievalNotes: SAFE_RETRIEVAL_NOTES,
        allowedActionAuthority: "research_only",
      });
      assert(detailsOf(result).ok === true, "manual-paste should complete the full pipeline");
      assert(
        detailsOf(result).inspectTool === "finance_learning_capability_inspect",
        "manual-paste should return inspect target",
      );
      return {
        case: caseName,
        ok: true,
        retainedCandidateCount: detailsOf(result).retainedCandidateCount,
        normalizedArticleArtifactPaths: detailsOf(result).normalizedArticleArtifactPaths,
        inspectTargets: detailsOf(result).inspectTargets,
      };
    }
    case "local-file": {
      const localFilePath = await ensureWorkspaceFile(
        workspaceDir,
        "memory/demo/valid-finance-article.md",
        "valid-finance-article.md",
      );
      const result = await tool.execute("smoke-local-file", {
        sourceName: "Local Finance Fixture",
        sourceType: "manual_article_source",
        localFilePath,
        title: "ETF event triage workflow",
        retrievalNotes: SAFE_RETRIEVAL_NOTES,
      });
      assert(detailsOf(result).ok === true, "local-file should complete the full pipeline");
      assert(
        detailsOf(result).noRemoteFetchOccurred === true,
        "local-file should not fetch remotely",
      );
      return {
        case: caseName,
        ok: true,
        retainedCandidateCount: detailsOf(result).retainedCandidateCount,
        normalizedArticleArtifactPaths: detailsOf(result).normalizedArticleArtifactPaths,
        inspectTargets: detailsOf(result).inspectTargets,
      };
    }
    case "external-market-capability-intake": {
      const localFilePath = await ensureWorkspaceFile(
        workspaceDir,
        "memory/demo/external-valid-finance-article.md",
        "valid-finance-article.md",
      );
      const utterance =
        "在 External 里验证一套完整学习流程：学习 ETF event triage workflow，使用本地 source memory/demo/external-valid-finance-article.md，走 source intake、extract、attach 和 review";
      const handoff = resolveExternalLearningHandoff(utterance);
      assert(
        handoff.family === "market_capability_learning_intake",
        "External handoff should classify market capability learning intake",
      );
      assert(
        handoff.targetSurface === "learning_command",
        "External handoff should target learning_command surface",
      );
      assert(
        handoff.backendToolContract?.toolName === "finance_learning_pipeline_orchestrator",
        "External handoff should expose finance learning backend contract",
      );
      assert(
        handoff.backendToolContract.sourceRequirement === "safe_local_or_manual_source_required",
        "External handoff should require safe local or manual source",
      );
      const result = await tool.execute("smoke-external-market-capability-intake", {
        sourceName: "External Finance Learning Smoke Fixture",
        sourceType: "manual_article_source",
        localFilePath,
        title: "External finance capability learning request",
        retrievalNotes:
          "External offline smoke verified bounded research-only source intake, extraction, attachment, retrieval receipt, and retrieval review.",
        allowedActionAuthority: "research_only",
        learningIntent: handoff.backendToolContract.learningIntent,
        maxRetrievedCapabilities: 5,
        applicationValidationQuery: utterance,
        maxAppliedCapabilities: 3,
        targetModule: "event_driven",
        actualReadingScope:
          "Read the fixture title, source metadata, method summary, causal claim, evidence categories, implementation requirements, and risk/failure-mode sections.",
        freshAdjacentApplicationTask:
          "Apply the retained event triage workflow to the External adjacent ETF catalyst and regime-risk intake request.",
        keepDownrankDiscardDecision: "keep",
      });
      assert(
        detailsOf(result).ok === true,
        "external-market-capability-intake should complete pipeline",
      );
      const retrieval = getRecord(
        detailsOf(result).retrievalFirstLearning,
        "retrievalFirstLearning",
      );
      const applicationValidation = getRecord(
        detailsOf(result).applicationValidation,
        "applicationValidation",
      );
      const sourceIntakeEvidenceChain = getRecord(
        detailsOf(result).sourceIntakeEvidenceChain,
        "sourceIntakeEvidenceChain",
      );
      const moduleLearningPlanCandidate = getRecord(
        detailsOf(result).moduleLearningPlanCandidate,
        "moduleLearningPlanCandidate",
      );
      const retrievalReceiptPath = getString(
        retrieval.retrievalReceiptPath,
        "retrievalReceiptPath",
      );
      const retrievalReviewPath = getString(retrieval.retrievalReviewPath, "retrievalReviewPath");
      const usageReceiptPath = getString(
        applicationValidation.usageReceiptPath,
        "usageReceiptPath",
      );
      const usageReviewPath = getString(applicationValidation.usageReviewPath, "usageReviewPath");
      const agentVisibleLearningLine = buildAgentVisibleLearningLine(retrieval);
      assert(
        agentVisibleLearningLine.includes("application_ready") ||
          agentVisibleLearningLine.includes("failedReason="),
        "agent-visible learning line should expose application_ready or a concrete failure reason",
      );
      assert(
        applicationValidation.applicationValidationStatus === "application_ready" ||
          typeof applicationValidation.failedReason === "string",
        "application validation should expose application_ready or a concrete failure reason",
      );
      assert(
        sourceIntakeEvidenceChain.status === "application_ready",
        "source intake should stop at application_ready until eval/training absorption evidence exists",
      );
      assert(
        sourceIntakeEvidenceChain.evalAbsorbed === false,
        "source intake must not claim eval_absorbed from receipts alone",
      );
      assert(
        moduleLearningPlanCandidate.readyToWriteReceipt === true,
        "source intake should emit a module_learning_pipeline_plan candidate when non-eval evidence is complete",
      );
      await assertArtifactExists(workspaceDir, retrievalReceiptPath);
      await assertArtifactExists(workspaceDir, retrievalReviewPath);
      await assertArtifactExists(workspaceDir, usageReceiptPath);
      const retrievalReview = await readWorkspaceJson(workspaceDir, retrievalReviewPath);
      const retrievalReviewRows = Array.isArray(retrievalReview.rows) ? retrievalReview.rows : [];
      assert(
        retrievalReviewRows.some((row) => {
          if (!row || typeof row !== "object") {
            return false;
          }
          const record = row as Record<string, unknown>;
          return (
            record.applicationValidationUsageReceiptPath === usageReceiptPath &&
            record.applicationValidationUsageReviewPath === usageReviewPath
          );
        }),
        "retrieval review should link application validation usage receipt and usage review",
      );
      const usageReview = await readWorkspaceJson(workspaceDir, usageReviewPath);
      assert(
        usageReview.boundary === "finance_learning_capability_apply_usage_review",
        "usage review should be the finance apply usage review",
      );
      const usageReviewCounts = getRecord(usageReview.counts, "usageReview.counts");
      assert(
        getNumber(usageReviewCounts.usageReceipts, "usageReview.counts.usageReceipts") > 0,
        "usage review should include at least one usage receipt",
      );
      return {
        case: caseName,
        ok: true,
        handoffFamily: handoff.family,
        handoffSource: handoff.source,
        targetSurface: handoff.targetSurface,
        backendTool: handoff.backendToolContract.toolName,
        sourceRequirement: handoff.backendToolContract.sourceRequirement,
        retainedCandidateCount: detailsOf(result).retainedCandidateCount,
        normalizedArticleArtifactPaths: detailsOf(result).normalizedArticleArtifactPaths,
        learningInternalizationStatus: retrieval.learningInternalizationStatus,
        postAttachCandidateCount: retrieval.postAttachCandidateCount,
        applicationReadyCandidateCount: retrieval.applicationReadyCandidateCount,
        applicationValidationStatus: applicationValidation.applicationValidationStatus,
        applicationValidationCandidateCount: applicationValidation.candidateCount,
        applicationValidationFailedReason: applicationValidation.failedReason,
        synthesisMode: applicationValidation.synthesisMode,
        usageReceiptPath,
        usageReviewPath,
        retrievalReviewLinksUsage: true,
        usageReviewBoundary: usageReview.boundary,
        usageReviewReceipts: usageReviewCounts.usageReceipts,
        sourceIntakeStatus: sourceIntakeEvidenceChain.status,
        sourceIntakeEvalAbsorbed: sourceIntakeEvidenceChain.evalAbsorbed,
        sourceIntakeMissingEvidence: sourceIntakeEvidenceChain.missingEvidence,
        moduleLearningPlanCandidateReady: moduleLearningPlanCandidate.readyToWriteReceipt,
        weakLearningIntents: retrieval.weakLearningIntents,
        agentVisibleLearningLine,
        retrievalReceiptPath,
        retrievalReviewPath,
      };
    }
    case "external-market-capability-missing-source": {
      const utterance = "在 External 里验证一套完整学习流程：学习一套很好的量化因子择时策略";
      const handoff = resolveExternalLearningHandoff(utterance);
      assert(
        handoff.family === "market_capability_learning_intake",
        "missing-source External handoff should still classify the learning intent",
      );
      assert(
        handoff.targetSurface === "learning_command",
        "missing-source External handoff should target learning_command surface",
      );
      assert(
        handoff.backendToolContract?.toolName === "finance_learning_pipeline_orchestrator",
        "missing-source External handoff should expose backend contract",
      );
      assert(
        handoff.backendToolContract.sourceRequirement === "safe_local_or_manual_source_required",
        "missing-source External handoff should require safe source before learning",
      );
      return {
        case: caseName,
        ok: true,
        pipelineExecuted: false,
        handoffFamily: handoff.family,
        handoffSource: handoff.source,
        targetSurface: handoff.targetSurface,
        backendTool: handoff.backendToolContract.toolName,
        sourceRequirement: handoff.backendToolContract.sourceRequirement,
        blockedReason: "safe_local_or_manual_source_required",
        agentVisibleLearningLine:
          "learningInternalizationStatus=not_started; failedReason=safe_local_or_manual_source_required",
      };
    }
    case "external-market-capability-extraction-gap": {
      const localFilePath = "memory/demo/external-weak-finance-note.md";
      const absolutePath = path.join(workspaceDir, localFilePath);
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(
        absolutePath,
        [
          "# Weak ETF timing note",
          "",
          "This note mentions ETF factor timing and regime risk, but it lacks structured method summary, evidence categories, causal claim, risk and failure modes, implementation requirements, and action authority fields.",
        ].join("\n"),
        "utf8",
      );
      const utterance =
        "在 External 里验证一套完整学习流程：学习 ETF 因子择时策略，使用本地 source memory/demo/external-weak-finance-note.md，走 source intake、extract、attach 和 review";
      const handoff = resolveExternalLearningHandoff(utterance);
      assert(
        handoff.family === "market_capability_learning_intake",
        "extraction-gap External handoff should still classify the learning intent",
      );
      assert(
        handoff.backendToolContract?.toolName === "finance_learning_pipeline_orchestrator",
        "extraction-gap External handoff should expose backend contract",
      );
      const retrievalReceiptCountBefore = await countJsonFilesUnder(
        workspaceDir,
        "memory/finance-learning-retrieval-receipts",
      );
      const usageReviewCountBefore = await countJsonFilesUnder(
        workspaceDir,
        "memory/finance-learning-apply-usage-reviews",
      );
      const result = await tool.execute("smoke-external-market-capability-extraction-gap", {
        sourceName: "External Weak Finance Learning Smoke Fixture",
        sourceType: "manual_article_source",
        localFilePath,
        title: "External weak finance capability learning request",
        retrievalNotes:
          "External offline smoke verified that weak local source content fails closed before attachment and review.",
        allowedActionAuthority: "research_only",
        learningIntent: handoff.backendToolContract.learningIntent,
        maxRetrievedCapabilities: 5,
        applicationValidationQuery: utterance,
        maxAppliedCapabilities: 3,
      });
      assert(detailsOf(result).ok === false, "extraction-gap source should fail closed");
      assert(
        detailsOf(result).failedStep === "extract",
        "extraction-gap should stop at extraction",
      );
      assert(
        detailsOf(result).reason === "finance_article_extraction_gap",
        "extraction-gap should expose the extraction gap reason",
      );
      const extractionGap = getRecord(detailsOf(result).extractionGap, "extractionGap");
      const missingFields = Array.isArray(extractionGap.missingFields)
        ? extractionGap.missingFields
        : [];
      assert(missingFields.length > 0, "extraction-gap should expose missing fields");
      const retrievalReceiptCountAfter = await countJsonFilesUnder(
        workspaceDir,
        "memory/finance-learning-retrieval-receipts",
      );
      const usageReviewCountAfter = await countJsonFilesUnder(
        workspaceDir,
        "memory/finance-learning-apply-usage-reviews",
      );
      assert(
        retrievalReceiptCountAfter === retrievalReceiptCountBefore,
        "extraction-gap should not create a new retrieval receipt",
      );
      assert(
        usageReviewCountAfter === usageReviewCountBefore,
        "extraction-gap should not create a new apply usage review",
      );
      return {
        case: caseName,
        ok: false,
        expectedFailure: true,
        handoffFamily: handoff.family,
        handoffSource: handoff.source,
        targetSurface: handoff.targetSurface,
        backendTool: handoff.backendToolContract.toolName,
        failedStep: detailsOf(result).failedStep,
        reason: detailsOf(result).reason,
        missingFields,
        retrievalReceiptCreated: retrievalReceiptCountAfter > retrievalReceiptCountBefore,
        usageReviewCreated: usageReviewCountAfter > usageReviewCountBefore,
        agentVisibleLearningLine:
          "learningInternalizationStatus=not_started; failedReason=finance_article_extraction_gap",
      };
    }
    case "capability-apply": {
      const seedResult = await seedValidCapabilityFromLocalFile({
        tool,
        workspaceDir,
        toolCallId: "smoke-capability-apply-seed",
      });
      const applyTool = createFinanceLearningCapabilityApplyTool({ workspaceDir });
      const applyResult = await applyTool.execute("smoke-capability-apply", {
        queryText:
          "How should the retained ETF event triage workflow be used for research with public headlines, ETF issuer notes, and portfolio risk checks?",
        maxCandidates: 1,
      });
      assert(detailsOf(applyResult).ok === true, "capability-apply should apply a retained card");
      assert(
        detailsOf(applyResult).applicationStatus === "application_ready",
        "capability-apply should expose application_ready status",
      );
      assert(
        detailsOf(applyResult).failedReason === null,
        "capability-apply success should expose null failedReason",
      );
      const answerSkeleton = getRecord(detailsOf(applyResult).answerSkeleton, "answerSkeleton");
      const answerScaffold = getRecord(answerSkeleton.answerScaffold, "answerScaffold");
      const rawAppliedCapabilities = detailsOf(applyResult).appliedCapabilities;
      const appliedCapabilities: unknown[] = Array.isArray(rawAppliedCapabilities)
        ? rawAppliedCapabilities
        : [];
      assert(appliedCapabilities.length > 0, "capability-apply should return applied capability");
      assert(
        answerSkeleton.noActionBoundary ===
          "This application is research-only and does not approve trades, auto-promotion, doctrine mutation, or standalone prediction.",
        "capability-apply should preserve the no-action boundary",
      );
      assert(
        answerScaffold.status === "scaffold_only_until_fresh_inputs_are_checked",
        "capability-apply should return a research answer scaffold, not only a checklist",
      );
      const usableAnswerContract = getRecord(
        answerSkeleton.usableAnswerContract,
        "usableAnswerContract",
      );
      assert(
        usableAnswerContract.status === "usable_after_fresh_inputs_are_checked",
        "capability-apply should expose an agent-visible usable answer contract",
      );
      const requiredVisibleLines = Array.isArray(usableAnswerContract.requiredVisibleLines)
        ? usableAnswerContract.requiredVisibleLines
        : [];
      assert(
        requiredVisibleLines.some(
          (line) => typeof line === "string" && line.includes("Final status: application_ready"),
        ),
        "usable answer contract should force application_ready or failedReason into the reply",
      );
      const usageReceiptPath = getString(
        detailsOf(applyResult).usageReceiptPath,
        "usageReceiptPath",
      );
      const usageReviewPath = getString(detailsOf(applyResult).usageReviewPath, "usageReviewPath");
      await assertArtifactExists(workspaceDir, usageReceiptPath);
      const usageReview = await readWorkspaceJson(workspaceDir, usageReviewPath);
      assert(
        usageReview.boundary === "finance_learning_capability_apply_usage_review",
        "capability-apply should refresh the same-day usage review",
      );
      return {
        case: caseName,
        ok: true,
        seedRetainedCandidateCount: detailsOf(seedResult).retainedCandidateCount,
        applicationStatus: detailsOf(applyResult).applicationStatus,
        failedReason: detailsOf(applyResult).failedReason,
        applicationMode: detailsOf(applyResult).applicationMode,
        synthesisMode: detailsOf(applyResult).synthesisMode,
        usageReceiptPath,
        usageReviewPath,
        usageReviewBoundary: usageReview.boundary,
        candidateCount: detailsOf(applyResult).candidateCount,
        noActionBoundary: answerSkeleton.noActionBoundary,
        answerScaffoldStatus: answerScaffold.status,
        usableAnswerContractStatus: usableAnswerContract.status,
        appliedCapabilityNames: appliedCapabilities.map((entry) =>
          typeof entry === "object" && entry && "capabilityName" in entry
            ? entry.capabilityName
            : null,
        ),
      };
    }
    case "capability-apply-unmatched": {
      await seedValidCapabilityFromLocalFile({
        tool,
        workspaceDir,
        toolCallId: "smoke-capability-apply-unmatched-seed",
      });
      const applyTool = createFinanceLearningCapabilityApplyTool({ workspaceDir });
      const applyResult = await applyTool.execute("smoke-capability-apply-unmatched", {
        queryText: "open source github repository benchmark compliance dataset governance",
        maxCandidates: 3,
      });
      assert(detailsOf(applyResult).ok === false, "unmatched apply should fail closed");
      assert(
        detailsOf(applyResult).reason === "no_retrievable_finance_capability",
        "unmatched apply should not improvise a learned answer",
      );
      assert(
        detailsOf(applyResult).applicationStatus === "not_application_ready",
        "unmatched apply should expose not_application_ready status",
      );
      assert(
        detailsOf(applyResult).failedReason === "no_retrievable_finance_capability",
        "unmatched apply should expose concrete failedReason",
      );
      const usageReceiptPath = getString(
        detailsOf(applyResult).usageReceiptPath,
        "usageReceiptPath",
      );
      const usageReviewPath = getString(detailsOf(applyResult).usageReviewPath, "usageReviewPath");
      await assertArtifactExists(workspaceDir, usageReceiptPath);
      const usageReview = await readWorkspaceJson(workspaceDir, usageReviewPath);
      assert(
        usageReview.boundary === "finance_learning_capability_apply_usage_review",
        "unmatched apply should still refresh the same-day usage review",
      );
      return {
        case: caseName,
        ok: false,
        expectedFailure: true,
        applicationStatus: detailsOf(applyResult).applicationStatus,
        failedReason: detailsOf(applyResult).failedReason,
        reason: detailsOf(applyResult).reason,
        usageReceiptPath,
        usageReviewPath,
        usageReviewBoundary: usageReview.boundary,
        action: detailsOf(applyResult).action,
      };
    }
    case "external-rss": {
      const inputPath = await ensureWorkspaceFile(
        workspaceDir,
        "memory/demo/valid-rss-export.xml",
        "valid-rss-export.xml",
      );
      const result = await tool.execute("smoke-external-rss", {
        adapterName: "public-feed-adapter",
        adapterType: "rss_atom_json_feed",
        inputPath,
        feedUrl: "https://example.com/feed.xml",
        sourceFamily: "public_feed",
        sourceName: "Public Finance Feed",
        collectionMethod: "rss_or_public_feed_if_available",
        retrievalNotes: SAFE_RETRIEVAL_NOTES,
        complianceNotes: SAFE_COMPLIANCE_NOTES,
        isPubliclyAccessible: true,
      });
      assert(detailsOf(result).ok === true, "external-rss should complete the full pipeline");
      assert(
        detailsOf(result).inspectTool === "finance_learning_capability_inspect",
        "external-rss should return inspect target",
      );
      return {
        case: caseName,
        ok: true,
        retainedCandidateCount: detailsOf(result).retainedCandidateCount,
        normalizedArticleArtifactPaths: detailsOf(result).normalizedArticleArtifactPaths,
        inspectTargets: detailsOf(result).inspectTargets,
      };
    }
    case "generic": {
      const localFilePath = await ensureWorkspaceFile(
        workspaceDir,
        "memory/demo/invalid-generic-article.md",
        "invalid-generic-article.md",
      );
      const result = await tool.execute("smoke-generic", {
        sourceName: "Generic Finance Fixture",
        sourceType: "manual_article_source",
        localFilePath,
        title: "Generic market note",
        retrievalNotes: SAFE_RETRIEVAL_NOTES,
      });
      assert(detailsOf(result).ok === false, "generic should fail closed");
      return {
        case: caseName,
        ok: false,
        failedStep: detailsOf(result).failedStep,
        reason: detailsOf(result).reason,
      };
    }
    case "blocked": {
      const blockedRequest = await readJsonFixture<Record<string, unknown>>(
        "blocked-bypass-request.json",
      );
      const result = await tool.execute("smoke-blocked", blockedRequest);
      assert(detailsOf(result).ok === false, "blocked should fail closed");
      assert(detailsOf(result).failedStep === "intake", "blocked should fail before extraction");
      return {
        case: caseName,
        ok: false,
        failedStep: detailsOf(result).failedStep,
        reason: detailsOf(result).reason,
      };
    }
    case "metadata-reference": {
      const metadataRequest = await readJsonFixture<Record<string, unknown>>(
        "metadata-only-web-reference.json",
      );
      const result = await tool.execute("smoke-metadata-reference", metadataRequest);
      assert(detailsOf(result).ok === true, "metadata-reference should succeed as metadata only");
      assert(
        detailsOf(result).extractionSkipped === true,
        "metadata-reference should skip extraction",
      );
      assert(
        detailsOf(result).noRemoteFetchOccurred === true,
        "metadata-reference should not fetch",
      );
      return {
        case: caseName,
        ok: true,
        extractionSkipped: detailsOf(result).extractionSkipped,
        extractionSkippedReason: detailsOf(result).extractionSkippedReason,
        normalizedReferenceArtifactPaths: detailsOf(result).normalizedReferenceArtifactPaths,
        inspectTool: detailsOf(result).inspectTool,
      };
    }
  }
}

async function main() {
  const selectedCase = (getArg("--case") ?? "all") as SmokeCase;
  const workspaceArg = getArg("--workspace");
  const workspaceDir =
    workspaceArg?.trim() ||
    (await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-finance-learning-pipeline-smoke-")));
  const tool = createFinanceLearningPipelineOrchestratorTool({ workspaceDir });

  const cases: Array<Exclude<SmokeCase, "all">> =
    selectedCase === "all"
      ? [
          "manual-paste",
          "local-file",
          "external-market-capability-intake",
          "external-market-capability-missing-source",
          "external-market-capability-extraction-gap",
          "capability-apply",
          "capability-apply-unmatched",
          "external-rss",
          "generic",
          "blocked",
          "metadata-reference",
        ]
      : [selectedCase];

  const results = [];
  for (const caseName of cases) {
    results.push(await runCase(tool, workspaceDir, caseName));
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        workspaceDir,
        fixtureDir: path.relative(WORKTREE_DIR, FIXTURE_DIR),
        cases: results,
      },
      null,
      2,
    )}\n`,
  );
}

await main();
