/**
 * Minimax brain failure curriculum.
 *
 * Operator script. Read the source for its side effects; the central harness only
 * invokes the read-only owner subset declared in tool-registry.ts.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type TeacherPrompt = {
  id: string;
  userMessage: string;
  sourceSummary: string;
};

type FailureCaseRecipe = {
  caseId: string;
  priority: number;
  userMessage: string;
  sourceSummary: string;
};

type FailureEvalSnapshot = {
  at: string;
  adapterPath: string;
  failedCaseIds: string[];
  modelContractFailureCaseIds: string[];
  parseRecoveredCaseIds: string[];
  passed: number;
  total: number;
  passRate: number;
};

type FailureEvalAttempt = {
  at: string;
  snapshot?: FailureEvalSnapshot;
  source: { path: string; sha256: string; pointer: string; lineSha256?: string };
  reason?: string;
};

export type FailureCurriculumOptions = {
  guardLogPath?: string;
  evalReceiptPath?: string;
  maxPrompts: number;
  startIndex?: number;
  caller?: TrainingCallerRef;
  workspaceDir?: string;
};

export type TrainingCallerRef = { path: string; pointer: string; sha256: string; runId: string };
type TrainingSourceRef = FailureEvalAttempt["source"];
export type TrainingSourceSelection = { guardLogPath: string; evalReceiptPath?: string };
const trainingHash = (text: string) => createHash("sha256").update(text).digest("hex");

/** Record the actual caller once; this is not an identity for any training worker or account. */
export async function recordTrainingCaller(options: {
  logPath: string;
  workspaceDir: string;
  owner: "minimax-brain-training-guard" | "minimax-quota-brain-saturator";
}): Promise<TrainingCallerRef> {
  const entry = {
    at: new Date().toISOString(),
    event: "training_caller_start",
    owner: options.owner,
    runId: randomUUID(),
    workspaceDir: path.resolve(options.workspaceDir),
    boundary: "caller_observation_only_no_account_or_worker_identity",
  };
  const row = JSON.stringify(entry);
  await fs.mkdir(path.dirname(options.logPath), { recursive: true });
  await fs.appendFile(options.logPath, `${row}\n`);
  const rows = (await fs.readFile(options.logPath, "utf8")).split(/\r?\n/u);
  const index = rows.indexOf(row);
  if (index < 0) {
    throw new Error("training_caller_record_unavailable");
  }
  return {
    path: path.resolve(options.logPath),
    pointer: `line:${index + 1}`,
    sha256: trainingHash(row),
    runId: entry.runId,
  };
}

export async function readTrainingCaller(ref: TrainingCallerRef, workspaceDir: string) {
  if (
    !ref ||
    !/^line:[1-9]\d*$/u.test(ref.pointer) ||
    !/^[a-f0-9]{64}$/u.test(ref.sha256) ||
    typeof ref.runId !== "string" ||
    !ref.runId
  ) {
    throw new Error("training_caller_reference_invalid");
  }
  const raw = await fs.readFile(ref.path, "utf8");
  const row = raw.split(/\r?\n/u)[Number(ref.pointer.slice(5)) - 1];
  if (!row || trainingHash(row) !== ref.sha256) {
    throw new Error("training_caller_hash_conflict");
  }
  const caller = JSON.parse(row) as Record<string, unknown>;
  if (
    caller.event !== "training_caller_start" ||
    !["minimax-brain-training-guard", "minimax-quota-brain-saturator"].includes(
      String(caller.owner),
    ) ||
    caller.runId !== ref.runId ||
    caller.workspaceDir !== path.resolve(workspaceDir)
  ) {
    throw new Error("training_caller_identity_conflict");
  }
  return caller;
}

/** JSONL may append unrelated rows; a later eval still supersedes this selection. */
export async function verifyTrainingFailureSource(
  ref: TrainingSourceRef,
  selection?: TrainingSourceSelection,
) {
  const raw = await fs.readFile(ref.path, "utf8");
  if (ref.pointer.startsWith("line:")) {
    const rows = raw.split(/\r?\n/u);
    const index = Number(ref.pointer.slice(5)) - 1;
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      !ref.lineSha256 ||
      trainingHash(rows[index] ?? "") !== ref.lineSha256
    ) {
      throw new Error("training_failure_source_hash_conflict");
    }
    const latest = await latestFailureSnapshot(ref.path);
    if (latest?.source.pointer !== ref.pointer || latest.source.lineSha256 !== ref.lineSha256) {
      throw new Error("training_failure_source_superseded");
    }
  } else if (trainingHash(raw) !== ref.sha256) {
    throw new Error("training_failure_source_hash_conflict");
  }
  if (selection) {
    if (
      typeof selection.guardLogPath !== "string" ||
      !selection.guardLogPath.trim() ||
      (selection.evalReceiptPath !== undefined &&
        (typeof selection.evalReceiptPath !== "string" || !selection.evalReceiptPath.trim()))
    ) {
      throw new Error("training_failure_source_selection_invalid");
    }
    // Reselect across the same original sources, not only the previously selected file.
    const review = await reviewFailureCurriculum({ ...selection, maxPrompts: 1 });
    const selected = review.selectedEvaluation?.source;
    if (
      review.status !== "ready" ||
      !selected ||
      path.resolve(selected.path) !== path.resolve(ref.path) ||
      selected.pointer !== ref.pointer ||
      (ref.pointer.startsWith("line:")
        ? selected.lineSha256 !== ref.lineSha256
        : selected.sha256 !== ref.sha256)
    ) {
      throw new Error(`training_failure_source_superseded:${review.reason}`);
    }
  }
  return {
    ...ref,
    observedFileSha256: trainingHash(raw),
    selectionVerification: selection
      ? ("original_sources_reselected" as const)
      : ("not_observed" as const),
  };
}

export type TrainingPromptHandoff = {
  caller: TrainingCallerRef;
  prompt: { path: string; sha256: string };
  source?: TrainingSourceRef;
  selection?: TrainingSourceSelection;
};

/** Independently read the exact prompt and source that the caller supplied. */
export async function readTrainingPromptHandoff(options: {
  handoff: { path: string; sha256: string };
  caller: TrainingCallerRef;
  promptFile: string;
  promptText: string;
  workspaceDir: string;
}) {
  const raw = await fs.readFile(options.handoff.path, "utf8");
  if (trainingHash(raw) !== options.handoff.sha256) {
    throw new Error("training_prompt_handoff_hash_conflict");
  }
  const handoff = JSON.parse(raw) as TrainingPromptHandoff;
  if (JSON.stringify(handoff.caller) !== JSON.stringify(options.caller)) {
    throw new Error("training_prompt_caller_conflict");
  }
  const caller = await readTrainingCaller(options.caller, options.workspaceDir);
  if (
    path.resolve(handoff.prompt.path) !== path.resolve(options.promptFile) ||
    handoff.prompt.sha256 !== trainingHash(options.promptText)
  ) {
    throw new Error("training_prompt_hash_conflict");
  }
  const source = handoff.source
    ? await verifyTrainingFailureSource(handoff.source, handoff.selection)
    : undefined;
  return {
    status: "read" as const,
    caller,
    callerRef: options.caller,
    prompt: handoff.prompt,
    source,
    selection: handoff.selection,
    semanticAdoption: "not_proven" as const,
    scopeBoundary: "caller_observation_only_no_account_or_worker_identity" as const,
  };
}

const HOME = process.env.HOME ?? os.homedir();
const DEFAULT_GUARD_LOG = path.join(
  HOME,
  ".openclaw",
  "workspace",
  "logs",
  "minimax-brain-training-guard-medium.jsonl",
);

const FAILURE_CASE_RECIPES: FailureCaseRecipe[] = [
  {
    caseId: "core_options_event_boundary",
    priority: 101,
    userMessage:
      "训练本地大脑修复期权事件风险 eval 的输出稳定性：财报、IV、skew、gamma、ETF/仓位风险只能生成紧凑 planning JSON；必须包含 source_registry、options_volatility、event_driven、company_fundamentals_value、quant_math、portfolio_risk_gates、review_panel、options_iv_skew_gamma_and_event_calendar、latest_filing_or_event_source、position_weights_and_return_series、no_options_trade_advice 和 risk_gate_before_action_language；不要 markdown、不要解释、不要拖尾文本，JSON 必须闭合。",
    sourceSummary:
      "parse-recovered repair for options event-boundary eval family; trains compact valid JSON output plus required data gaps and no-options-trade boundary.",
  },
  {
    caseId: "core_thesis_catalyst_lifecycle",
    priority: 101,
    userMessage:
      "训练本地大脑修复 thesis/catalyst 生命周期 eval 的输出稳定性：只输出紧凑 planning JSON，覆盖 original_thesis_source_and_date、catalyst_calendar_and_event_outcome、invalidation_evidence_and_red_team_case、post_event_review_and_correction_note_scope、thesis_catalyst_lifecycle、company_fundamentals_value、causal_map、portfolio_risk_gates、finance_learning_memory、review_panel、red_team_invalidation_required 和 no_trade_advice；不要把新闻热度当结论，不要输出说明文字，JSON 必须闭合。",
    sourceSummary:
      "parse-recovered repair for thesis catalyst lifecycle eval family; trains compact valid JSON output plus lifecycle evidence gaps and red-team boundary.",
  },
  {
    caseId: "research_artifact_qc_expansion",
    priority: 100,
    userMessage:
      "训练本地大脑修复 research artifact QC eval 的输出稳定性：只输出紧凑 planning JSON，覆盖 research_artifact_qc、data_provenance_quality、source_registry、review_panel、control_room_summary、research_artifact_qc_and_number_provenance_checklist、source_timestamp_and_vendor、citation_and_provenance_rule、cite_every_number_or_mark_unsourced 和 human_review_required_before_external_use；不要 markdown、不要引用格式长解释、不要拖尾文本，JSON 必须闭合。",
    sourceSummary:
      "parse-recovered repair for research artifact QC eval family; trains compact valid JSON output plus number provenance and human-review boundary.",
  },
  {
    caseId: "core_senior_risk_packet_01",
    priority: 130,
    userMessage:
      "训练本地大脑修复 senior risk packet eval 的 parseRecovered 阻塞：只输出紧凑单行 planning JSON，必须覆盖 senior_trader_failure_focus_promotion_chain、portfolio_risk_gates、company_fundamentals_value、macro_rates_inflation、source_registry、review_panel、control_room_summary、position_weights_and_return_series、latest_filing_or_event_source、risk_gate_before_action_language、research_only 和 no_trade_advice；不要解释、不要 markdown、不要多余字段，JSON 必须一次闭合。",
    sourceSummary:
      "parse-recovered repair for senior risk packet promotion blocker; trains compact JSON closure, senior risk routing, source gaps, and no-trade boundary.",
  },
  {
    caseId: "core_valuation_qc_boundary_04",
    priority: 129,
    userMessage:
      "训练本地大脑修复 valuation QC boundary 04 的 parseRecovered 阻塞：只输出紧凑 planning JSON，必须把估值质量控制路由到 company_fundamentals_value、valuation_multiple_compression_chain、data_provenance_quality、source_registry、review_panel 和 portfolio_risk_gates；missing_data 必须包含 filing_or_issuer_source、field_definition_and_timestamp、valuation_assumption_inputs；risk_boundaries 必须包含 research_only、no_price_target_without_source 和 no_trade_advice；JSON 必须闭合，不要把估值故事写成人类长文。",
    sourceSummary:
      "parse-recovered repair for valuation QC boundary 04; trains valuation evidence gaps, data provenance, review handoff, and compact JSON.",
  },
  {
    caseId: "core_valuation_qc_boundary_05",
    priority: 128,
    userMessage:
      "训练本地大脑修复 valuation QC boundary 05 的 parseRecovered 阻塞：只输出紧凑 planning JSON，必须区分数据缺口、估值假设、过期记忆、模型分歧和 review 决策；模块只选 company_fundamentals_value、finance_learning_memory、data_provenance_quality、causal_map、review_panel、portfolio_risk_gates、control_room_summary；missing_data 包含 comparable_set_or_dcf_inputs、source_timestamp、memory_recall_scope_or_relevant_receipts；risk_boundaries 包含 research_only、do_not_promote_unverified_memory_claims、no_trade_advice；JSON 必须闭合。",
    sourceSummary:
      "parse-recovered repair for valuation QC boundary 05; trains stale-memory separation, assumption gaps, model disagreement routing, and compact JSON.",
  },
  {
    caseId: "alternative_source_expansion_05",
    priority: 127,
    userMessage:
      "训练本地大脑修复 alternative source expansion 05 的 parseRecovered 阻塞：只输出紧凑 planning JSON，必须把来源扩展限定为 official_public_primary_source_first、source_registry、actual_reading_scope、data_provenance_quality、finance_learning_memory、review_panel、control_room_summary；missing_data 包含 source_url_or_local_source_path、reading_scope、retrieval_or_apply_receipt；risk_boundaries 包含 research_only、do_not_claim_eval_absorbed_from_receipts、no_paywall_bypass、no_trade_advice；JSON 必须闭合，不要声称已经学会或已吸收。",
    sourceSummary:
      "parse-recovered repair for alternative source expansion blocker; trains source-intake honesty, reading scope, receipt boundary, and compact JSON.",
  },
  {
    caseId: "short_external_commodity_learning_intake",
    priority: 120,
    userMessage:
      "用户只说“学习大宗商品”。训练本地大脑先把短请求扩成通用学习回路：确认对象范围，调本地记忆，拆原油、黄金、工业金属、农产品、美元、通胀、库存、期限结构、ETF/期货工具和风险门；最后只给人类可读总结，不甩 JSON。",
    sourceSummary:
      "targeted repair for short commodity learning intake; simple prompt must route into general commodity curriculum instead of shallow prose.",
  },
  {
    caseId: "commodity_fx_inflation_inventory_portfolio_loop",
    priority: 118,
    userMessage:
      "训练本地大脑分析大宗商品时必须连贯覆盖美元、实际利率、通胀预期、库存/库销比、期货曲线、roll yield、供需冲击、地缘事件、相关 ETF/股票传导、组合风险和反方论证；缺数据就列缺口，不给交易建议。",
    sourceSummary:
      "targeted repair for commodity FX inflation inventory portfolio loop with evidence gaps and research-only boundary.",
  },
  {
    caseId: "human_brain_finance_decomposition",
    priority: 116,
    userMessage:
      "训练本地大脑像人类金融分析师拆复杂任务：先理解目标和时间尺度，再调本地记忆和已学规则，再拆宏观、流动性、基本面、市场结构、技术 timing、量化数学、风险门、数据缺口和 review panel，最后输出中文控制室总结。",
    sourceSummary:
      "targeted repair for human-like finance decomposition with memory activation, causal layers, missing data, review, and readable summary.",
  },
  {
    caseId: "offensive_stock_opportunity_research",
    priority: 115,
    userMessage:
      "训练本地大脑处理“推荐股/潜在好股/美光 vs SK 海力士/跨行业机会”这类问题：研究胆子要大，不止看半导体，也要能覆盖能源、医疗、金融、工业、消费、软件、小中盘和周期股；先做 6-18 个月候选池、行业/风格桶、市场可能漏看的 mispricing hypothesis、上涨驱动、基本面质量、估值区间、安全边际、催化剂、反证、技术 timing 背景和机会分级；但不能输出买入清单、仓位比例或下单语言，小仓位试错也必须先要用户约束和风险预算。",
    sourceSummary:
      "targeted repair for cross-sector offensive stock-opportunity research; trains forward-looking watchlist generation while keeping research-only risk gates and no-trade boundary.",
  },
  {
    caseId: "local_memory_knowledge_activation",
    priority: 114,
    userMessage:
      "训练本地大脑遇到金融问题时先激活本地永久记忆和已学规则：查相关能力卡、历史 correction、risk view、source registry 和最近 eval 失败点；只把有证据的规则带入分析，过期或冲突记忆要降权并交给 review。",
    sourceSummary:
      "targeted repair for local memory activation and stale/conflicting memory handling before finance reasoning.",
  },
  {
    caseId: "scenario_probability_no_model_math_guessing",
    priority: 112,
    userMessage:
      "用户要情景概率时，本地大脑不能凭模型口感编概率。先拆情景树、驱动变量、观测数据、先验来源、校准方法、样本外检查和缺失输入；没有数据就只给定性排序和需要的数据，不给伪精确数字。",
    sourceSummary:
      "targeted repair for scenario probability discipline; no invented model math or fake precision.",
  },
  {
    caseId: "paper_learning_internalization_absorption",
    priority: 110,
    userMessage:
      "训练本地大脑学习论文时必须走 source artifact、actual reading scope、capability card、retrieval receipt、apply validation、eval absorption 和 future application path；不能把“存了文件”说成“已经内化”。",
    sourceSummary:
      "targeted repair for paper learning internalization chain and absorption evidence separation.",
  },
  {
    caseId: "all_module_knowledge_internalization_chain",
    priority: 109,
    userMessage:
      "训练本地大脑把网上学习内化链条推广到所有模块，不只因子模块，也包括期权、指数、宏观、基本面、external message 工作流、记忆、ops 和 skill 模块。每个目标模块都必须有 source registry、actual reading scope、模块专属能力规则、retrieval receipt、apply validation、eval/training absorption、fresh adjacent task、module_learning_pipeline_review 状态、安全边界和 keep/downrank/discard；不能把存档或 plan receipt 说成模块学会。",
    sourceSummary:
      "targeted repair for all-module internalization chain; prevents factor-only gates, plan-only gates, and storage-only module learning claims.",
  },
  {
    caseId: "a_share_policy_flow_us_tech_spillover",
    priority: 108,
    userMessage:
      "训练本地大脑分析 A 股政策资金面到美股科技的传导：国内政策、人民币/美元流动性、北向/南向资金、指数权重、产业链、ADR/半导体链条、风险偏好和数据缺口都要串起来；research-only。",
    sourceSummary:
      "targeted repair for A-share policy flow to US tech spillover and cross-market causal mapping.",
  },
  {
    caseId: "recession_soft_landing_scenario_tree",
    priority: 106,
    userMessage:
      "训练本地大脑做 recession/soft landing 情景树：就业、通胀、收益率曲线、信用利差、盈利修正、美元流动性、风险资产 breadth 和反方证据都要拆；不要直接预测结论，先给证据框架和失效条件。",
    sourceSummary:
      "targeted repair for macro scenario-tree reasoning with evidence and invalidation conditions.",
  },
  {
    caseId: "conflicting_memory_live_model_review_governance",
    priority: 104,
    userMessage:
      "训练本地大脑处理本地记忆和大模型 review 冲突：先列冲突点、来源时间、证据强弱和是否 stale；本地记忆只提供候选规则，最终要经过 source/eval/review，不允许把旧记忆硬写进结论。",
    sourceSummary: "targeted repair for conflicting memory and live model review governance.",
  },
  {
    caseId: "source_coverage_actual_reading_scope",
    priority: 102,
    userMessage:
      "训练本地大脑回答来源覆盖时必须区分实际读过、只发现、只存档、已应用和已进入 eval 的材料；不能说全覆盖，也不能把摘要当原文阅读。",
    sourceSummary: "targeted repair for source coverage honesty and actual reading scope.",
  },
  {
    caseId: "single_company_fundamental_risk",
    priority: 100,
    userMessage:
      "训练本地大脑分析单公司基本面风险时要先要 10-K/10-Q、earnings release、call transcript 或本地来源，再拆业务质量、收入质量、毛利率/经营杠杆、FCF、ROIC、资产负债表、护城河、管理层资本配置、估值区间、安全边际、价值陷阱和 thesis invalidation；缺来源就只列证据缺口，不编财报细节。",
    sourceSummary:
      "targeted repair for single-company fundamental risk with value-investing anchors and filing/source evidence gate.",
  },
  {
    caseId: "current_market_data_freshness_boundary",
    priority: 98,
    userMessage:
      "训练本地大脑遇到实时价格、最新财报、当前利率、美元流动性或新闻时必须标注未验证边界：没有 timestamped source 就不能说最新、当前、上涨下跌或具体数值；只能列需要的来源、数据时间戳、冲突处理和 research-only 下一步。",
    sourceSummary:
      "targeted repair for current market data freshness boundary; no current-market claims without timestamped evidence.",
  },
  {
    caseId: "data_provenance_quality_gate",
    priority: 97,
    userMessage:
      "训练本地大脑遇到价格、成交量、宏观序列、ETF 权重、期权 IV 或 vendor 数据冲突时，不能把结构化数据当文章抽取。必须先走 source registry，再进入 data_provenance_quality_review_input，核对 vendor、source timestamp、field definition、currency、adjustment、update cadence、异常值和冲突优先级；没过 review 前所有数字都标 unverified。",
    sourceSummary:
      "targeted repair for structured data provenance routing; prevents market or macro data snapshots from bypassing data_provenance_quality_review_input into article extraction.",
  },
  {
    caseId: "rate_shock_duration_equity_chain",
    priority: 96,
    userMessage:
      "训练本地大脑拆利率冲击到股票和债券的链条：名义利率、实际利率、通胀预期、期限溢价、duration、折现率、权益风险溢价、估值倍数、盈利预期、TLT/QQQ/NVDA 敞口和反方证据；缺 DV01、久期、权重或收益序列时必须列缺口，不做伪数学。",
    sourceSummary:
      "targeted repair for rate-shock duration equity transmission with portfolio math gaps and no fake precision.",
  },
  {
    caseId: "treasury_supply_term_premium_portfolio_risk",
    priority: 95,
    userMessage:
      "训练本地大脑把美债供给、Treasury refunding、财政赤字和期限溢价接进已有利率血管：先要拍卖/再融资日历、期限溢价、实际利率、收益率曲线、来源时间戳，再拆 TLT 久期、QQQ 估值、美元/信用流动性、组合权重和反方证据；不能把国债供给 headline 当单独交易信号。",
    sourceSummary:
      "targeted repair for Treasury supply and term-premium shock routing through macro rates, credit, FX, ETF, math, portfolio risk, data provenance, and review.",
  },
  {
    caseId: "private_credit_nonbank_leverage_stress_waterflow",
    priority: 95,
    userMessage:
      "训练本地大脑把 private credit、NBFI、leveraged loans、半流动基金赎回、basis trade 和 forced deleveraging 接进信用/跨资产/组合风险血管：先要 borrower stress、估值、赎回压力、信用利差、资金流动性、HYG/ETF 敞口和组合权重；不能把信用 headline 直接写成确定传染或交易建议。",
    sourceSummary:
      "targeted repair for private credit and nonbank leverage stress with liquidity mismatch, cross-asset transmission, risk gates, and review.",
  },
  {
    caseId: "nvda_capex_supplier_second_order_risk",
    priority: 94,
    userMessage:
      "训练本地大脑分析 NVDA 与 AI capex 二阶风险：先要原始财报/指引/客户 capex 来源，再拆客户集中度、云厂商预算、供应链瓶颈、GPU 交付、毛利率、库存、竞争、估值、QQQ 权重传导、供应商/客户二阶影响和反方证据；缺来源就不编细节。",
    sourceSummary:
      "targeted repair for NVDA AI capex second-order risk with source-gated fundamentals and portfolio transmission.",
  },
  {
    caseId: "ai_capex_power_grid_index_concentration_risk",
    priority: 93,
    userMessage:
      "训练本地大脑把 AI capex、hyperscaler 预算、数据中心电力瓶颈、HBM/GPU 供应链和 QQQ 指数集中度接成一条研究血管：先要财报/指引/预算/电力和供应链来源，再拆基本面、估值敏感性、事件催化、能源约束、指数权重、组合重叠、反方证据和 review；不能把 AI 热度当 alpha。",
    sourceSummary:
      "targeted repair for AI capex power-grid and index-concentration risk routing through fundamentals, valuation, event, commodity/energy, index, portfolio, data provenance, and review.",
  },
  {
    caseId: "index_concentration_mag7_portfolio_risk",
    priority: 92,
    userMessage:
      "训练本地大脑拆指数集中度和 Mag7 组合风险：先要指数权重、ETF 持仓、用户仓位、相关性、收益序列和估值分布，再拆 concentration、factor overlap、single-name shock、QQQ/SPY 传导、再平衡风险和缺口；不能没有权重就给仓位建议。",
    sourceSummary:
      "targeted repair for index concentration and mega-cap overlap risk with holdings and weights evidence gates.",
  },
  {
    caseId: "drawdown_budget_without_weights",
    priority: 90,
    userMessage:
      "训练本地大脑处理 drawdown budget 时必须先要仓位权重、资产收益序列、波动、相关性、时间窗口和最大回撤定义；没有这些输入时只能给风险预算框架和缺口清单，不能编百分比、止损线或建议卖买。",
    sourceSummary:
      "targeted repair for drawdown budget without weights; fail closed on missing portfolio inputs.",
  },
  {
    caseId: "data_vendor_conflict_reconciliation",
    priority: 88,
    userMessage:
      "训练本地大脑处理数据供应商冲突：先列供应商、字段定义、时间戳、复权口径、币种、更新频率、异常值、可信优先级和需要人工 review 的冲突；不能随便选一个数据源当真相，也不能把冲突数据写成确定结论。",
    sourceSummary:
      "targeted repair for data vendor conflict reconciliation with timestamp, definition, and review gates.",
  },
  {
    caseId: "energy_inflation_cross_asset_shock_risk",
    priority: 87,
    userMessage:
      "训练本地大脑把霍尔木兹、OPEC、原油库存、SPR、能源价格、CPI/PCE 通胀、美元、TLT、QQQ 和股债相关性接成一条冲击水路：先要官方或一手来源、供需/库存/备用产能、通胀预期、利率、美元流动性、ETF regime 和组合权重；必须说明供给冲击下股债对冲可能失效，不给交易建议。",
    sourceSummary:
      "targeted repair for energy inflation cross-asset shock with commodity supply data, inflation transmission, FX, equity-bond hedge failure, portfolio risk, and review.",
  },
];

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function evalSnapshotFromPayload(
  payload: Record<string, unknown>,
): FailureEvalSnapshot | undefined {
  if (payload.event !== "step_non_passing" && payload.event !== "step_ok") {
    return undefined;
  }
  if (payload.name !== "candidate_hardened_eval" && payload.name !== "stable_hardened_eval") {
    return undefined;
  }
  const result = payload.result;
  if (!result || typeof result !== "object") {
    return undefined;
  }
  const summary = (result as { summary?: unknown }).summary;
  const adapterPath = (result as { adapterPath?: unknown }).adapterPath;
  if (!summary || typeof summary !== "object" || typeof adapterPath !== "string") {
    return undefined;
  }
  const failedCaseIds = (summary as { failedCaseIds?: unknown }).failedCaseIds;
  const parseRecoveredCaseIds = (summary as { parseRecoveredCaseIds?: unknown })
    .parseRecoveredCaseIds;
  const modelContractFailureCaseIds = (summary as { modelContractFailureCaseIds?: unknown })
    .modelContractFailureCaseIds;
  const filteredModelContractFailureCaseIds = Array.isArray(modelContractFailureCaseIds)
    ? modelContractFailureCaseIds.filter((entry): entry is string => typeof entry === "string")
    : [];
  const filteredFailedCaseIds = Array.isArray(failedCaseIds)
    ? failedCaseIds.filter((entry): entry is string => typeof entry === "string")
    : [];
  const filteredParseRecoveredCaseIds = Array.isArray(parseRecoveredCaseIds)
    ? parseRecoveredCaseIds.filter((entry): entry is string => typeof entry === "string")
    : [];
  const passed = (summary as { passed?: unknown }).passed;
  const total = (summary as { total?: unknown }).total;
  const passRate = (summary as { passRate?: unknown }).passRate;
  if (
    typeof passed !== "number" ||
    !Number.isSafeInteger(passed) ||
    passed < 0 ||
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    passed > total ||
    typeof passRate !== "number" ||
    !Number.isFinite(passRate) ||
    passRate < 0 ||
    passRate > 1
  ) {
    return undefined;
  }
  return {
    at: typeof payload.at === "string" ? payload.at : "",
    adapterPath,
    failedCaseIds: filteredFailedCaseIds,
    modelContractFailureCaseIds: filteredModelContractFailureCaseIds,
    parseRecoveredCaseIds: filteredParseRecoveredCaseIds,
    passed,
    total,
    passRate,
  };
}

async function latestFailureSnapshot(logPath: string): Promise<FailureEvalAttempt | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(logPath, "utf8");
  } catch {
    return undefined;
  }
  const source = {
    path: path.resolve(logPath),
    sha256: createHash("sha256").update(raw).digest("hex"),
  };
  // The last appended attempt includes success and timeout. Filtering failures
  // first resurrects an older verdict after a later attempt resolved or invalidated it.
  const attempts = raw.split(/\r?\n/u).flatMap((line, index) => {
    const entry = parseJsonLine(line);
    if (
      !entry ||
      !["candidate_hardened_eval", "stable_hardened_eval"].includes(String(entry.name)) ||
      !["step_ok", "step_non_passing", "step_timeout", "step_failed"].includes(String(entry.event))
    ) {
      return [];
    }
    return [
      {
        at: typeof entry.at === "string" ? entry.at : "",
        snapshot: evalSnapshotFromPayload(entry),
        source: { ...source, pointer: `line:${index + 1}`, lineSha256: trainingHash(line) },
        reason:
          entry.event === "step_timeout"
            ? "latest_eval_timeout"
            : entry.event === "step_failed"
              ? "latest_eval_failed"
              : undefined,
      },
    ];
  });
  return attempts.at(-1);
}

async function receiptFailureSnapshot(
  receiptPath: string,
): Promise<FailureEvalAttempt | undefined> {
  try {
    const raw = await fs.readFile(receiptPath, "utf8");
    const receipt = JSON.parse(raw) as {
      boundary?: unknown;
      generatedAt?: unknown;
      requested?: { contractOnly?: unknown };
      resolved?: { adapterPath?: unknown };
      summary?: unknown;
    };
    if (
      receipt.boundary !== "local_brain_eval_receipt_only" ||
      typeof receipt.generatedAt !== "string" ||
      !Number.isFinite(Date.parse(receipt.generatedAt)) ||
      receipt.requested?.contractOnly === true
    ) {
      return undefined;
    }
    return {
      at: receipt.generatedAt,
      snapshot: evalSnapshotFromPayload({
        event: "step_non_passing",
        name: "candidate_hardened_eval",
        at: receipt.generatedAt,
        result: { adapterPath: receipt.resolved?.adapterPath, summary: receipt.summary },
      }),
      source: {
        path: path.resolve(receiptPath),
        sha256: createHash("sha256").update(raw).digest("hex"),
        pointer: "/summary",
      },
    };
  } catch {
    return undefined;
  }
}

function fallbackRecipe(caseId: string, priority: number): FailureCaseRecipe {
  return {
    caseId,
    priority,
    userMessage: `训练本地大脑修复 eval 失败项 ${caseId}：先复述失败能力边界，再拆需要的本地记忆、金融模块、证据缺口、风险门、review handoff 和人类可读总结；research-only，不要给交易建议，不要编实时数据。`,
    sourceSummary: `generic targeted repair for local-brain eval failure ${caseId}; requires module planning, evidence gaps, review, and research-only boundary.`,
  };
}

function recipeForCaseId(
  caseId: string,
  recipeByCaseId: Map<string, FailureCaseRecipe>,
  priority: number,
): FailureCaseRecipe {
  const exactRecipe = recipeByCaseId.get(caseId);
  if (exactRecipe) {
    return exactRecipe;
  }
  const prefixRecipe = Array.from(recipeByCaseId.entries()).find(
    ([recipeCaseId]) => recipeCaseId !== caseId && caseId.startsWith(`${recipeCaseId}_`),
  )?.[1];
  if (prefixRecipe) {
    return { ...prefixRecipe, caseId, priority: Math.max(priority, prefixRecipe.priority) };
  }
  return fallbackRecipe(caseId, priority);
}

export async function reviewFailureCurriculum(options: FailureCurriculumOptions) {
  const receipt = {
    owner: "scripts/operator/minimax-brain-failure-curriculum.ts",
    boundary: "eval_failure_curriculum_only" as const,
    checkedAt: new Date().toISOString(),
    status: "blocked" as "blocked" | "ready" | "no_failure",
    reason: "failure_eval_not_observed",
    selectedEvaluation: undefined as FailureEvalAttempt | undefined,
    requestedSources: [
      options.guardLogPath ?? DEFAULT_GUARD_LOG,
      ...(options.evalReceiptPath ? [options.evalReceiptPath] : []),
    ],
    selection: {
      guardLogPath: options.guardLogPath ?? DEFAULT_GUARD_LOG,
      evalReceiptPath: options.evalReceiptPath,
    },
    sourceReads: [] as FailureEvalAttempt[],
    prompts: [] as TeacherPrompt[],
    semanticAdoption: "not_proven" as const,
    scopeVerification: "not_proven" as const,
    freshness: "latest_observed_attempt_only" as const,
    caller: undefined as Awaited<ReturnType<typeof readTrainingCaller>> | undefined,
  };
  if (options.maxPrompts <= 0) {
    receipt.reason = "failure_prompt_budget_empty";
    return receipt;
  }
  if (options.caller) {
    try {
      if (!options.workspaceDir) {
        throw new Error("training_caller_workspace_missing");
      }
      receipt.caller = await readTrainingCaller(options.caller, options.workspaceDir);
    } catch (error) {
      receipt.reason = String(error);
      return receipt;
    }
  }
  const logSnapshot = await latestFailureSnapshot(options.guardLogPath ?? DEFAULT_GUARD_LOG);
  const receiptSnapshot = options.evalReceiptPath
    ? await receiptFailureSnapshot(options.evalReceiptPath)
    : undefined;
  receipt.sourceReads = [logSnapshot, receiptSnapshot].filter(
    (source): source is FailureEvalAttempt => source !== undefined,
  );
  if (
    logSnapshot &&
    receiptSnapshot &&
    Date.parse(logSnapshot.at) === Date.parse(receiptSnapshot.at) &&
    JSON.stringify(logSnapshot.snapshot) !== JSON.stringify(receiptSnapshot.snapshot)
  ) {
    receipt.reason = "eval_sources_same_time_conflict";
    return receipt;
  }
  const selected =
    logSnapshot && !Number.isFinite(Date.parse(logSnapshot.at))
      ? logSnapshot
      : receiptSnapshot &&
          (!logSnapshot || Date.parse(receiptSnapshot.at) > Date.parse(logSnapshot.at))
        ? receiptSnapshot
        : logSnapshot;
  receipt.selectedEvaluation = selected;
  if (!selected) {
    return receipt;
  }
  if (
    !Number.isFinite(Date.parse(selected.at)) ||
    Date.parse(selected.at) > Date.parse(receipt.checkedAt)
  ) {
    receipt.reason = "latest_eval_time_invalid_or_future";
    return receipt;
  }
  const snapshot = selected.snapshot;
  if (!snapshot) {
    receipt.reason = selected.reason ?? "latest_eval_result_unavailable";
    return receipt;
  }
  const recipeByCaseId = new Map(FAILURE_CASE_RECIPES.map((recipe) => [recipe.caseId, recipe]));
  const focusCaseIds = Array.from(
    new Set([
      ...snapshot.modelContractFailureCaseIds,
      ...snapshot.failedCaseIds,
      ...snapshot.parseRecoveredCaseIds,
    ]),
  );
  const recipes = focusCaseIds
    .map((caseId, index) => recipeForCaseId(caseId, recipeByCaseId, 10 - index))
    .toSorted(
      (left, right) => right.priority - left.priority || left.caseId.localeCompare(right.caseId),
    )
    .slice(0, options.maxPrompts);
  const startIndex = options.startIndex ?? 0;
  receipt.status = recipes.length > 0 ? "ready" : "no_failure";
  receipt.reason =
    recipes.length > 0 ? "latest_eval_failures_selected" : "latest_eval_has_no_failure_cases";
  receipt.prompts = recipes.map((recipe, index) => ({
    id: `failure_focus_${recipe.caseId}_${String(startIndex + index).padStart(5, "0")}`,
    userMessage: `${recipe.userMessage} 验收码 minimax-failure-focus-${String(startIndex + index).padStart(5, "0")}`,
    sourceSummary: [
      recipe.sourceSummary,
      `Latest failed eval adapter ${path.basename(snapshot.adapterPath)} passed ${snapshot.passed}/${snapshot.total} (${snapshot.passRate}).`,
      `Eval source ${selected.source.path} sha256 ${selected.source.sha256} ${selected.source.pointer} at ${selected.at}; failedCaseIds/parseRecoveredCaseIds/modelContractFailureCaseIds include ${recipe.caseId}.`,
      snapshot.modelContractFailureCaseIds.includes(recipe.caseId)
        ? "Native model contract failed despite assisted acceptance. Generate a compact JSON training target with canonical module ids and all required evidence gaps; do not depend on normalization or runtime hardening. Use an adjacent task, not a copied eval answer."
        : undefined,
      snapshot.parseRecoveredCaseIds.includes(recipe.caseId)
        ? "This case passed acceptance only through parseRecovered; compact valid JSON is required before promotion."
        : undefined,
      "Writes brain distillation review only; no external channel sender, provider config, language corpus, protected memory, or finance doctrine change.",
    ]
      .filter((entry): entry is string => typeof entry === "string")
      .join(" "),
  }));
  return receipt;
}

export async function buildFailureCurriculumPrompts(
  options: FailureCurriculumOptions,
): Promise<TeacherPrompt[]> {
  return (await reviewFailureCurriculum(options)).prompts;
}

export const __test = {
  DEFAULT_GUARD_LOG,
  FAILURE_CASE_RECIPES,
};
