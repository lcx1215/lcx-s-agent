(function () {
  const $ = (sel) => document.querySelector(sel);
  const API = '/api/v1/public/snapshot';
  const PALETTE = ['#3b7ea1', '#6f8fa8', '#b08d57', '#8c9fb2', '#5b9c8a', '#9d8bb5', '#c2a17f', '#7b90a6'];

  let current = null;
  let lastRenderedId = null;
  let lastPublishedAt = null;
  let pollTimer = null;
  let eventSource = null;
  let equityChart = null;
  let allocChart = null;
  const ui = { chartRange: 'all', marketFilter: 'all', activeTab: 'fills', openRunRow: null };

  const fmtMoney = (v, digits = 2) => v == null || v === '' ? '—' : '$' + Number(v).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const fmtSignedMoney = (v, digits = 2) => {
    if (v == null || v === '') { return '—'; }
    const n = Number(v);
    return (n > 0 ? '+' : n < 0 ? '-' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  };
  const fmtPct = (v, digits = 1, signed = false) => {
    if (v == null || v === '') { return '—'; }
    const n = Number(v) * 100;
    return (signed && n > 0 ? '+' : '') + n.toFixed(digits) + '%';
  };
  const fmtNum = (v, digits = 0) => v == null || v === '' ? '—' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: digits });
  const compactMoney = (v) => Math.abs(v) >= 1e6 ? '$' + (v / 1e6).toFixed(2) + 'M' : Math.abs(v) >= 1e3 ? '$' + (v / 1e3).toFixed(1) + 'K' : '$' + Math.round(v);
  // Chinese convention: up = red (Bootstrap text-danger), down = green (text-success).
  const clsOf = (v) => Number(v) > 0 ? 'text-danger' : Number(v) < 0 ? 'text-success' : 'text-body-secondary';
  const fmtDateTime = (iso) => {
    if (!iso) { return '—'; }
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) { return '—'; }
    return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(d).replace(/\//g, '-');
  };
  const fmtShortDate = (iso) => {
    if (!iso) { return '—'; }
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) { return String(iso).slice(5, 10); }
    return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit' }).format(d).replace(/\//g, '-');
  };
  const modeLabel = (m) => ({ day: '日间', night: '夜间' }[m] || '自动');
  const runStatusLabel = (s) => ({ succeeded: '成功', failed: '失败', timed_out: '超时', not_run: '未运行' }[s] || '未知');
  const outcomeLabel = (o) => ({ maintenance: '维护', settlement: '结算', failed_or_unknown: '执行失败', blocked_or_partial: '部分执行', venue_unavailable: '交易通道不可用', not_run: '未运行' }[o] || '');
  const blockLabel = (b) => ({ venue_unavailable_execution_skipped: '交易通道不可用，已跳过执行', research_plan_not_accepted: '研究计划未通过' }[b] || '');
  // Internal machine identifiers never surface in the public ledger.
  const LABELS = {
    benchmark_ahead: '基准领先', blocked_by_readiness: '准备度未就绪', blocked_or_partial: '部分执行',
    cash_difference: '现金差异', cross_asset_trend: '跨资产趋势', failed_or_unknown: '执行失败',
    intraday_opening_range_breakdown: '盘中开盘区间跌破', intraday_opening_range_breakout: '盘中开盘区间突破',
    lcx_public_console_v1: '公开账本 v1', live_rule_replica_all_positive_invvol: '实盘规则复制 · 逆波动加权',
    not_run: '未运行', opening_range_breakdown_short_v1: '开盘区间跌破 · 空头 v1',
    opening_range_breakout_long_dynamic_universe_v3: '开盘区间突破 · 动态池 v3',
    opening_range_breakout_long_next_bar_v1: '开盘区间突破 · 次根 v1',
    opening_range_breakout_long_pre_close_v2: '开盘区间突破 · 尾盘 v2',
    placement_reported: '已报下单', public_read_only_projection: '公开只读投影',
    research_plan_not_accepted: '研究计划未通过', small_sample: '小样本', spy_buy_and_hold: 'SPY 买入持有',
    timed_out: '超时', trend_long: '趋势多头', trend_risk_normalised_v1: '趋势风险归一化 v1',
    trend_risk_normalised_v2_top1_vol18: '趋势风险归一化 v2 · 18%波动',
    trend_risk_normalised_v2_top1_vol26: '趋势风险归一化 v2 · 26%波动',
    trend_risk_normalised_v3_top1_vol26: '趋势风险归一化 v3 · 26%波动',
    venue_unavailable: '交易通道不可用', active: '启用', retired: '退役', strong: '强证据',
    moderate: '中等证据', insufficient: '证据不足', weak: '弱证据', ready: '就绪', pending: '待对账',
    blocked: '已阻断', clear: '正常', succeeded: '成功', failed: '失败', up: '上行', down: '下行',
    flat: '震荡', low: '低位', mid: '中位', high: '高位', day: '日间', night: '夜间',
    maintenance: '维护', settlement: '结算', long: '多头', short: '空头',
    declared_and_activated: '声明并启用', too_conservative: '过于保守', not_ready: '尚未就绪',
    data_profile: '数据画像', relative_value: '相对价值', tail_anomaly: '尾部异常',
    lead_lag: '领先滞后', statistical_relation: '统计关系', observed: '继续观察',
    rule_ahead: '规则领先', selection_likely_noise: '选择可能噪声',
    scale_up: '提高权重', scale_down: '降低权重', retire: '退役', hold: '保持',
    tentative: '初步', promising: '有迹象', established: '已确立', concurrent_relation: '同期关系'
  };
  const cleanLabel = (v) => {
    const s = String(v == null ? '—' : v);
    if (LABELS[s]) { return LABELS[s]; }
    return s.includes('_') ? s.replace(/_/g, ' ').replace(/\s+/g, ' ').trim() : s;
  };
  const esc = (s) => cleanLabel(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const setText = (id, v) => { const el = $(`#${id}`); if (el) { el.textContent = v; } };
  const setHtml = (id, html) => { const el = $(`#${id}`); if (el) { el.innerHTML = html; } };

  const CONNECTION = {
    live: { label: '实时', cls: 'text-success', banner: null },
    reconnecting: { label: '重连中', cls: 'text-warning', banner: '实时连接中断，正在自动重连；当前显示最后一次有效数据。' },
    waiting: { label: '等待数据', cls: 'text-warning', banner: '服务已启动，等待本地系统推送第一份数据。' },
    snapshot: { label: '静态快照', cls: 'text-warning', banner: '当前显示的是静态快照，不是实时数据。' },
    offline: { label: '离线', cls: 'text-danger', banner: '实时数据暂不可用，请稍后重试。' }
  };
  function setConnection(state) {
    const meta = CONNECTION[state] || CONNECTION.snapshot;
    const badge = $('#live-state');
    if (badge) { badge.className = `nav-link small ${meta.cls}`; badge.innerHTML = `<i class="dot"></i>${esc(meta.label)}`; }
    const banner = $('#connection-banner');
    if (banner) {
      banner.hidden = !meta.banner;
      banner.textContent = meta.banner || '';
      banner.className = meta.banner ? (state === 'offline' ? 'alert alert-danger' : 'alert alert-warning') : 'alert alert-warning';
    }
  }
  function startClock() {
    setInterval(() => {
      if (!lastPublishedAt) { setText('last-updated', '—'); return; }
      const s = Math.max(0, Math.round((Date.now() - Date.parse(lastPublishedAt)) / 1000));
      setText('last-updated', s < 5 ? '刚刚更新' : s < 60 ? `${s} 秒前` : s < 3600 ? `${Math.floor(s / 60)} 分钟前` : `${Math.floor(s / 3600)} 小时前`);
    }, 1000);
  }
  async function fetchApi() {
    try {
      const res = await fetch(API, { cache: 'no-store' });
      if (res.ok) { return { state: 'live', data: await res.json() }; }
      if (res.status === 503) { return { state: 'waiting' }; }
      return { state: 'fallback' };
    } catch { return { state: 'unreachable' }; }
  }
  function applyData(data, source) {
    if (!data || !data.schemaVersion || (data.snapshotId && data.snapshotId === lastRenderedId)) { return; }
    lastRenderedId = data.snapshotId || null;
    lastPublishedAt = data.publishedAt || data.meta?.generatedAt || lastPublishedAt;
    current = data;
    setText('mode-badge', data.meta?.mode ? String(data.meta.mode).toUpperCase() : 'PAPER');
    renderAll(data);
    if (source === 'live') { setConnection('live'); }
  }
  function connectStream() {
    if (eventSource || typeof EventSource === 'undefined') { return; }
    try {
      eventSource = new EventSource('/api/v1/public/stream');
      eventSource.addEventListener('state', (e) => { try { setConnection(JSON.parse(e.data).status === 'live' ? 'live' : 'waiting'); } catch { /* ignore */ } });
      eventSource.addEventListener('snapshot', (e) => { try { applyData(JSON.parse(e.data), 'live'); setConnection('live'); } catch { /* ignore */ } });
      eventSource.addEventListener('open', () => setConnection('live'));
      eventSource.addEventListener('error', () => setConnection(current ? 'reconnecting' : 'waiting'));
    } catch { setConnection('reconnecting'); }
  }
  function startPolling() {
    if (pollTimer) { return; }
    pollTimer = setInterval(async () => {
      const r = await fetchApi();
      if (r.state === 'live') { applyData(r.data, 'live'); setConnection('live'); }
      else if (r.state === 'waiting') { setConnection(current ? 'reconnecting' : 'waiting'); }
      else if (current) { setConnection('reconnecting'); }
    }, 10000);
  }
  async function refreshNow() {
    const r = await fetchApi();
    if (r.state === 'live') { applyData(r.data, 'live'); setConnection('live'); }
  }

  /* ---------- render ---------- */
  function renderAll(data) {
    const meta = data.meta || {};
    const lastRun = data.status?.lastRun || {};
    const execution = lastRun.execution || {};
    const sources = meta.sources || [];
    const account = data.account || {};
    const positions = data.positions || [];
    const reconciliation = data.reconciliation || {};
    const perf = data.performance || {};
    const activity = data.activity || {};
    const pnl = data.pnl || {};

    const equity = data.status?.equity ?? account.equity;
    const baseline = data.status?.baseline;
    const totalPnl = perf.totalPnl ?? (equity != null && baseline != null ? equity - baseline : null);
    const retPct = perf.totalReturnPct ?? (totalPnl != null && baseline ? totalPnl / baseline : null);
    const eqEl = $('#equity-value');
    if (eqEl) {
      const intPart = Math.floor(equity);
      const cents = Math.round((equity - intPart) * 100).toString().padStart(2, '0');
      eqEl.innerHTML = `$${intPart.toLocaleString('en-US')}<span class="fs-5 text-body-secondary">.${cents}</span>`;
    }
    setHtml('equity-delta', `<span class="${clsOf(totalPnl)}">累计 ${fmtSignedMoney(totalPnl)}（${fmtPct(retPct, 2, true)}）</span> <span class="text-body-secondary">初始 ${fmtMoney(baseline, 0)}</span>`);
    setText('stat-exposure', fmtMoney(account.grossExposure));
    setText('stat-cash', `可用现金 ${fmtMoney(account.cash)}`);
    setText('stat-drawdown', fmtPct(perf.maxDrawdownPct, 2));
    setText('equity-sub', `峰值 ${fmtMoney(perf.peakEquity, 0)}`);
    setText('stat-fills', `${fmtNum(activity.fills7d)} 笔`);
    setText('stat-winrate', `累计 ${fmtNum(activity.runsTotal)} 周期 · 近 7 日 ${fmtNum(activity.success7d)}/${fmtNum(activity.runs7d)} 成功`);
    setText('equity-asof', `权益更新于 ${fmtDateTime(data.status?.equityAsOf || perf.asOf)} · 快照 ${data.snapshotId ? data.snapshotId.slice(0, 8) : '—'}`);

    renderEquityChart(data.equityHistory || [], baseline, data.status?.baselineAsOf);
    renderAllocation(positions, account.grossExposure);
    renderPositions(positions, account.grossExposure);
    renderMarket(data.market?.rows || []);
    renderAlpha(data.alpha?.signals || []);
    renderResearch(data.research || {});
    renderRules(data.strategy?.rules || []);
    renderRisk(data.roles || {});
    renderDetailPanel(data);
    renderRuns(data.runs || [], lastRun);
    renderStatus(data, lastRun, execution, reconciliation, sources, activity, pnl);
    renderEngine(data.strategy || {}, data.alpha || {});
  }

  /* ---------- charts (AdminKit bundled Chart.js) ---------- */
  function themeColors() {
    const cs = getComputedStyle(document.documentElement);
    return {
      line: (cs.getPropertyValue('--bs-border-color') || '#dee2e6').trim(),
      muted: (cs.getPropertyValue('--bs-secondary-color') || '#6c757d').trim(),
      accent: (cs.getPropertyValue('--bs-primary') || '#3b7ea1').trim()
    };
  }
  function renderEquityChart(history, baseline, baselineAsOf) {
    const canvas = $('#equity-chart');
    if (!canvas || typeof window.Chart === 'undefined') { return; }
    let points = [];
    if (baseline != null && baselineAsOf) { points.push({ at: baselineAsOf, value: baseline, anchor: true }); }
    (history || []).forEach((h) => points.push({ at: h.at || h.date, value: h.equity, anchor: false }));
    points.sort((a, b) => new Date(a.at) - new Date(b.at));
    if (ui.chartRange !== 'all' && points.length > 2) {
      const tail = points.filter((p) => !p.anchor).slice(-Number(ui.chartRange));
      const anchor = points.find((p) => p.anchor);
      points = anchor ? [anchor, ...tail] : tail;
    }
    const c = themeColors();
    if (equityChart) { equityChart.destroy(); }
    equityChart = new window.Chart(canvas, {
      type: 'line',
      data: {
        labels: points.map((p) => fmtShortDate(p.at)),
        datasets: [{
          label: '账户权益 (USD)',
          data: points.map((p) => Number(p.value)),
          borderColor: c.accent,
          backgroundColor: c.accent + '22',
          fill: true,
          tension: 0.25,
          pointRadius: points.length <= 40 ? 2 : 0,
          borderWidth: 2
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: { legend: { display: false } },
        scales: {
          x: { grid: { color: c.line }, ticks: { color: c.muted, maxTicksLimit: 8 } },
          y: { grid: { color: c.line }, ticks: { color: c.muted, callback: (v) => compactMoney(v) } }
        }
      }
    });
  }
  function renderAllocation(positions, totalExposure) {
    const canvas = $('#alloc-chart');
    const legend = $('#alloc-legend');
    if (!canvas || typeof window.Chart === 'undefined') { return; }
    const rows = positions.map((p) => ({ instrument: p.instrument, value: p.marketValue ?? (p.markPrice != null ? p.markPrice * p.quantity : 0) })).toSorted((a, b) => b.value - a.value);
    const c = themeColors();
    if (allocChart) { allocChart.destroy(); allocChart = null; }
    allocChart = new window.Chart(canvas, {
      type: 'doughnut',
      data: { labels: rows.map((r) => r.instrument), datasets: [{ data: rows.map((r) => r.value), backgroundColor: PALETTE, borderColor: c.line, borderWidth: 1 }] },
      options: { responsive: true, maintainAspectRatio: false, cutout: '62%', plugins: { legend: { display: false } } }
    });
    if (legend) {
      legend.innerHTML = rows.map((r, i) => `<div class="d-flex justify-content-between small font-monospace"><span><i class="swatch" style="background:${PALETTE[i % PALETTE.length]}"></i>${esc(r.instrument)}</span><span>${fmtPct(totalExposure ? r.value / totalExposure : null, 1)}</span></div>`).join('');
    }
    setText('positions-foot', positions.length ? `共 ${positions.length} 个持仓 · 账本实时投影` : '暂无持仓');
  }

  /* ---------- tables ---------- */
  function renderPositions(positions, totalExposure) {
    const body = $('#positions-table tbody');
    if (!body) { return; }
    const rows = positions.map((p) => {
      const mv = p.marketValue ?? (p.markPrice != null ? p.markPrice * p.quantity : null);
      const unrealized = p.averageCost != null && p.markPrice != null ? (p.markPrice - p.averageCost) * p.quantity : null;
      return { ...p, marketValue: mv, unrealized, share: mv && totalExposure ? mv / totalExposure : null };
    }).toSorted((a, b) => (b.marketValue || 0) - (a.marketValue || 0));
    body.innerHTML = rows.length ? rows.map((p) => `<tr>
      <td><strong>${esc(p.instrument)}</strong>${p.role ? `<span class="badge bg-secondary-subtle text-secondary-emphasis ms-1">${esc(p.role)}</span>` : ''}</td>
      <td class="${p.side === 'short' ? 'text-success' : 'text-danger'}">${p.side === 'short' ? '空' : '多'}</td>
      <td class="text-end">${fmtNum(p.quantity)}</td>
      <td class="text-end">${fmtMoney(p.averageCost)}</td>
      <td class="text-end">${fmtMoney(p.markPrice)}</td>
      <td class="text-end">${fmtMoney(p.marketValue)}</td>
      <td class="text-end">${fmtPct(p.share, 1)}</td>
      <td class="text-end ${clsOf(p.unrealized)}">${fmtSignedMoney(p.unrealized)}</td>
    </tr>`).join('') : '<tr><td colspan="8" class="text-center text-body-secondary py-4">暂无持仓</td></tr>';
  }
  function renderMarket(rows) {
    const body = $('#market-table tbody');
    if (!body) { return; }
    const filtered = rows.filter((r) => ui.marketFilter === 'all' || (ui.marketFilter === 'up' && Number(r.return1m) > 0) || (ui.marketFilter === 'down' && Number(r.return1m) < 0));
    body.innerHTML = filtered.length ? filtered.map((r) => `<tr>
      <td><strong>${esc(r.instrument)}</strong></td>
      <td class="text-end">${fmtMoney(r.lastClose)}</td>
      <td class="text-end ${clsOf(r.return1m)}">${fmtPct(r.return1m, 1, true)}</td>
      <td class="text-end ${clsOf(r.return3m)}">${fmtPct(r.return3m, 1, true)}</td>
      <td class="text-end ${clsOf(r.return12m)}">${fmtPct(r.return12m, 1, true)}</td>
      <td class="text-end">${fmtPct(r.annualizedVolatility, 1)}</td>
    </tr>`).join('') : '<tr><td colspan="6" class="text-center text-body-secondary py-4">无匹配标的</td></tr>';
  }
  function renderAlpha(rows) {
    const body = $('#alpha-table tbody');
    if (!body) { return; }
    body.innerHTML = rows.length ? rows.map((r) => `<tr>
      <td><strong>${esc(r.instrument)}</strong></td>
      <td class="${r.trend === 'up' ? 'text-danger' : r.trend === 'down' ? 'text-success' : 'text-body-secondary'}">${esc(r.trend || '—')}</td>
      <td class="text-end ${clsOf(r.return12m)}">${fmtPct(r.return12m, 1, true)}</td>
      <td class="text-end">${fmtPct(r.ma200DistancePct, 1, true)}</td>
      <td class="text-end">${fmtPct(r.annualizedVolatility, 1)}</td>
      <td><span class="badge bg-info-subtle text-info-emphasis">${esc(r.regime || '—')}</span></td>
    </tr>`).join('') : '<tr><td colspan="6" class="text-center text-body-secondary py-4">暂无信号</td></tr>';
  }
  function renderResearch(research) {
    const el = $('#research-body');
    if (!el) { return; }
    if (!research || !research.rule) { setText('research-verdict', '暂无研究记录'); el.innerHTML = '<p class="text-body-secondary mb-0">暂无公开研究对照数据</p>'; return; }
    setText('research-verdict', `${cleanLabel(research.verdict || '—')} · PBO ${fmtNum(research.pbo, 2)}`);
    const card = (title, d) => `<div class="col-md-6 col-xl-3"><div class="card h-100"><div class="card-body py-3">
      <div class="text-body-secondary small">${esc(title)}</div>
      <div class="h3 mb-1 ${clsOf(Number(d.cagr))}">${fmtPct(d.cagr, 2, true)}</div>
      <div class="text-body-secondary small">CAGR · 回撤 ${fmtPct(d.maxDrawdown, 1)} · Sharpe ${fmtNum(d.sharpe, 2)} · 波动 ${fmtPct(d.volatility, 1)}</div>
    </div></div></div>`;
    el.innerHTML = `<div class="row g-2 mb-2"><div class="col-12 text-body-secondary small font-monospace">
      规则 ${esc(research.ruleId)} · 窗口 ${esc(research.fromDate)} → ${esc(research.toDate)} · 标的 ${fmtNum(research.instruments)} · 试验 ${fmtNum(research.trials)} · 记录 ${fmtDateTime(research.recordedAt)}
    </div></div>
    <div class="row g-2">
      ${card('规则组合', research.rule || {})}
      ${card('基准 ' + (research.benchmarkTrialId || ''), research.benchmark || {})}
      <div class="col-md-6 col-xl-3"><div class="card h-100"><div class="card-body py-3"><div class="text-body-secondary small">判定</div>
        <div class="h5 mb-1">${esc(research.verdict || '—')}</div><div class="text-body-secondary small">PBO ${fmtNum(research.pbo, 2)} · 激活 ${esc(research.activation || '—')}</div></div></div></div>
      <div class="col-md-6 col-xl-3"><div class="card h-100"><div class="card-body py-3"><div class="text-body-secondary small">噪声评估</div>
        <div class="h5 mb-1">${research.selectionLikelyNoise ? '可能噪声' : '非噪声判定'}</div><div class="text-body-secondary small">胜出 ${esc(research.winnerTrialId || '—')}</div></div></div></div>
    </div>`;
  }
  function renderRules(rules) {
    const body = $('#rules-table tbody');
    if (!body) { return; }
    const sorted = rules.slice().toSorted((a, b) => (b.sampleSize || 0) - (a.sampleSize || 0));
    body.innerHTML = sorted.length ? sorted.map((r) => {
      const s = String(r.evidenceStrength || 'insufficient');
      const badge = s === 'strong' ? 'bg-success-subtle text-success-emphasis' : s === 'moderate' ? 'bg-info-subtle text-info-emphasis' : 'bg-secondary-subtle text-secondary-emphasis';
      return `<tr>
        <td class="font-monospace small">${esc(r.ruleId)}</td>
        <td class="${r.state === 'active' ? 'text-danger fw-bold' : 'text-body-secondary'}">${esc(r.state)}</td>
        <td class="text-end">${fmtNum(r.sampleSize)}</td>
        <td class="text-end">${fmtPct(r.winRate, 0)}</td>
        <td class="text-end ${clsOf(r.meanReturn)}">${fmtPct(r.meanReturn, 2, true)}</td>
        <td class="text-end">${fmtNum(r.returnStandardError, 4)}</td>
        <td><span class="badge ${badge}">${esc(s)}</span></td>
        <td class="text-end">${fmtNum(r.weightMultiplier, 2)}</td>
      </tr>`;
    }).join('') : '<tr><td colspan="8" class="text-center text-body-secondary py-4">暂无规则样本</td></tr>';
  }
  function renderRisk(roles) {
    const el = $('#risk-body');
    if (!el) { return; }
    const families = roles.families || [];
    const signed = roles.signedBook || {};
    const head = `<div class="d-flex flex-wrap gap-3 small text-body-secondary font-monospace mb-2">
      <span>角色 ${fmtNum(roles.summary?.count)}</span><span>多头敞口 ${fmtPct(signed.longGross, 1)}</span><span>空头敞口 ${fmtPct(signed.shortGross, 1)}</span>
    </div>`;
    el.innerHTML = head + (families.length ? families.map((f) => `<div class="mb-3">
      <div class="d-flex justify-content-between small"><strong>${esc(f.label || f.family)}</strong><span class="font-monospace">${fmtPct(f.riskShare, 1)}</span></div>
      <div class="progress mt-1" style="height:5px"><div class="progress-bar" style="width:${Math.max(0, Math.min(100, (Number(f.riskShare) || 0) * 100))}%"></div></div>
      <div class="small text-body-secondary font-monospace mt-1">
        标的 ${fmtNum(f.names)} · 多 ${fmtNum(f.longs)} / 空 ${fmtNum(f.shorts)} · Beta ${fmtNum(f.betaToMarket, 3)} · 年化波动 ${fmtPct(f.annualisedVol, 1)} · 均值 ${fmtPct(f.realised?.meanReturn, 2, true)} ± ${fmtNum(f.realised?.standardError, 4)}
      </div>
    </div>`).join('') : '<p class="text-body-secondary small mb-0">暂无风险分解</p>');
  }
  function renderDetailPanel(data) {
    const el = $('#detail-panel');
    if (!el) { return; }
    if (ui.activeTab === 'fills') {
      const fills = data.fills || [];
      el.innerHTML = `<div class="table-responsive"><table class="table table-sm table-hover my-0"><thead><tr><th>时间</th><th>标的</th><th>方向</th><th class="text-end">数量</th><th class="text-end">成交价</th><th class="text-end">金额</th></tr></thead><tbody>
        ${fills.length ? fills.map((f) => `<tr><td>${fmtDateTime(f.filledAt)}</td><td><strong>${esc(f.instrument)}</strong></td><td class="${f.side === 'buy' ? 'text-danger' : 'text-success'}">${f.side === 'buy' ? '买入' : '卖出'}</td><td class="text-end">${fmtNum(f.quantity)}</td><td class="text-end">${fmtMoney(f.price)}</td><td class="text-end">${fmtMoney(f.notional)}</td></tr>`).join('') : '<tr><td colspan="6" class="text-center text-body-secondary py-4">暂无成交</td></tr>'}
      </tbody></table></div>`;
    } else if (ui.activeTab === 'rules') {
      const rules = (data.strategy?.rules || []).slice().toSorted((a, b) => (b.realizedPnl || 0) - (a.realizedPnl || 0));
      el.innerHTML = `<div class="table-responsive"><table class="table table-sm table-hover my-0"><thead><tr><th>规则</th><th>状态</th><th class="text-end">样本</th><th class="text-end">胜率</th><th class="text-end">已实现</th></tr></thead><tbody>
        ${rules.length ? rules.map((r) => `<tr><td class="small">${esc(r.ruleId)}</td><td>${esc(r.state)}</td><td class="text-end">${fmtNum(r.sampleSize)}</td><td class="text-end">${fmtPct(r.winRate, 0)}</td><td class="text-end ${clsOf(r.realizedPnl)}">${fmtSignedMoney(r.realizedPnl, 0)}</td></tr>`).join('') : '<tr><td colspan="5" class="text-center text-body-secondary py-4">暂无策略</td></tr>'}
      </tbody></table></div>`;
    } else {
      const rows = (data.pnl?.rows || []).slice().toSorted((a, b) => Math.abs(b.netCash || 0) - Math.abs(a.netCash || 0));
      el.innerHTML = `<div class="table-responsive"><table class="table table-sm table-hover my-0"><thead><tr><th>规则</th><th>标的</th><th class="text-end">笔数</th><th class="text-end">净数量</th><th class="text-end">净现金流</th></tr></thead><tbody>
        ${rows.length ? rows.map((r) => `<tr><td class="small">${esc(r.rule)}</td><td><strong>${esc(r.instrument)}</strong></td><td class="text-end">${fmtNum(r.fills)}</td><td class="text-end">${fmtNum(r.netQty)}</td><td class="text-end ${clsOf(r.netCash)}">${fmtSignedMoney(r.netCash, 0)}</td></tr>`).join('') : '<tr><td colspan="5" class="text-center text-body-secondary py-4">暂无盈亏明细</td></tr>'}
      </tbody></table></div>`;
    }
  }
  function renderRuns(runs, lastRun) {
    const el = $('#runs-body');
    if (!el) { return; }
    const rows = runs.length ? runs : (lastRun.etDate ? [lastRun] : []);
    el.innerHTML = rows.length ? rows.map((r, idx) => {
      const key = `${r.etDate || fmtShortDate(r.firedAt)}-${idx}`;
      const open = ui.openRunRow === key;
      const detail = open ? `<div class="small text-body-secondary font-monospace mb-2 p-2 bg-body-tertiary rounded">结果 ${esc(outcomeLabel(r.outcome) || runStatusLabel(r.status))} · 研究 ${esc(r.research || '—')} · 意图 ${fmtNum(r.tradeIntentCount ?? r.execution?.tradeIntentCount)} · 拒绝 ${fmtNum(r.refusalCount ?? r.execution?.refusalCount)}</div>` : '';
      return `<div class="d-flex justify-content-between align-items-center py-2 border-bottom small font-monospace" style="cursor:pointer" data-run-key="${esc(key)}">
        <span>${esc(r.etDate || fmtShortDate(r.firedAt))} · ${esc(modeLabel(r.mode))}</span>
        <span class="text-body-secondary">${esc(runStatusLabel(r.status))} · 下单 ${fmtNum(r.reportedPlacements ?? r.execution?.reportedPlacements)}</span>
      </div>${detail}`;
    }).join('') : '<p class="text-body-secondary small mb-0">暂无周期记录</p>';
  }
  function renderStatus(data, lastRun, execution, reconciliation, sources, activity, pnl) {
    setText('status-headline', `${modeLabel(lastRun.mode)}周期 · ${outcomeLabel(execution.outcome) || runStatusLabel(lastRun.status)}`);
    const reconNote = reconciliation.status === 'blocked' ? `对账需处理（${cleanLabel(reconciliation.reason || '未解释差异')}）` : reconciliation.status === 'clear' ? '对账正常' : '暂无对账结论';
    setText('status-note', `${lastRun.completedAt ? '最近完成 ' + fmtDateTime(lastRun.completedAt) : '暂无完成记录'} · ${reconNote}${blockLabel(execution.blockReason) ? ' · ' + blockLabel(execution.blockReason) : ''}`);
    const loop = data.moneyLoop || {};
    const orders = loop.orders || {};
    const decision = loop.decisionLoop || {};
    const cycles = loop.cycles || {};
    const tiles = [
      ['30 日周期', `${fmtNum(cycles.observed)} 次（${esc(cycles.lastStatus || '—')}）`],
      ['意向 / 下单 / 拒绝', `${fmtNum(orders.intents)} / ${fmtNum(orders.placed)} / ${fmtNum(orders.refused)}`],
      ['意向→下单转化', fmtPct(orders.intents ? (orders.placed || 0) / orders.intents : null, 1)],
      ['决策环提案 / 成交', `${fmtNum(decision.proposed)} / ${fmtNum(decision.filled)}`],
      ['成交率（提案口径）', fmtPct(decision.proposed ? (decision.filled || 0) / decision.proposed : null, 1)],
      ['决策环拒绝 / 平仓', `${fmtNum(decision.refused)} / ${fmtNum(decision.closed)}`],
      ['近 7 日下单 / 拒绝', `${fmtNum(activity.placements7d)} / ${fmtNum(activity.refused7d)}`],
      ['已平仓 / 已实现', `${fmtNum(pnl.closedCount)} 笔 · ${fmtSignedMoney(pnl.closedRealizedPnl, 0)}`]
    ];
    setHtml('money-body', tiles.map(([k, v]) => `<div class="col-6"><div class="p-2 bg-body-tertiary rounded small"><div class="text-body-secondary">${esc(k)}</div><strong class="font-monospace">${esc(v)}</strong></div></div>`).join(''));
    const now = Date.now();
    const srcTiles = [
      ['对账状态', `${reconciliation.status || '—'}${reconciliation.reason ? ' · ' + reconciliation.reason : ''}`, reconciliation.status === 'blocked' ? 'text-warning' : ''],
      ...sources.map((s) => {
        const age = s.asOf ? Math.round((now - Date.parse(s.asOf)) / 60000) : null;
        return [s.label || s.key, Number.isFinite(age) ? `${age} 分钟前` : '—', age != null && age > 120 ? 'text-warning' : ''];
      })
    ];
    setHtml('sources-grid', srcTiles.map(([k, v, cls]) => `<div class="col-6"><div class="p-2 bg-body-tertiary rounded small d-flex justify-content-between gap-2"><span class="text-body-secondary">${esc(k)}</span><strong class="font-monospace ${cls || ''}">${esc(v)}</strong></div></div>`).join(''));
  }

  /* ---------- 全自动策略与 Alpha 引擎 ---------- */
  function renderEngine(strategy, alpha) {
    const engine = {
      asOf: strategy.asOf,
      activeRules: strategy.activeRules || [],
      iterations: strategy.iterations || [],
      channels: alpha.channels || [],
      discovery: alpha.discovery || {}
    };
    const active = engine.activeRules || [];
    setHtml('engine-active', active.length ? active.map((r) => `<div class="border-bottom py-2">
      <div class="d-flex justify-content-between align-items-center gap-2">
        <strong>${esc(r.ruleId)}</strong>
        <span class="badge bg-success-subtle text-success-emphasis">${esc(cleanLabel('active'))}</span>
      </div>
      <div class="small text-body-secondary font-monospace mt-1">
        ${esc(r.form)} · 样本 ${fmtNum(r.sampleSize)} · 胜率 ${fmtPct(r.winRate, 0)} · 均值 ${fmtPct(r.meanReturn, 2, true)} ± ${fmtNum(r.returnStandardError, 4)}
      </div>
      <div class="small font-monospace mt-1">
        证据 <span class="badge bg-info-subtle text-info-emphasis">${esc(r.evidenceStrength)}</span>
        · 权重 ${fmtNum(r.suggestedWeightMultiplier, 2)} · 建议 ${esc(r.suggestedAction)}
        · 已实现 <span class="${clsOf(r.realizedPnl)}">${fmtSignedMoney(r.realizedPnl, 0)}</span>
      </div>
    </div>`).join('') + `<p class="text-body-secondary small mb-0 mt-2">策略绩效统计截至 ${fmtDateTime(engine.asOf)}；当前启用 ${active.length} 条规则。</p>`
      : '<p class="text-body-secondary small mb-0">暂无启用规则</p>');

    const iterations = engine.iterations || [];
    setHtml('engine-iterations', iterations.length ? iterations.map((it) => `<div class="border-bottom py-2">
      <div class="d-flex justify-content-between gap-2 small font-monospace">
        <span>${fmtDateTime(it.at)} · ${esc(it.action)}</span>
        <span class="badge ${it.applied ? 'bg-success-subtle text-success-emphasis' : 'bg-secondary-subtle text-secondary-emphasis'}">${it.applied ? '已应用' : '未应用'}</span>
      </div>
      <div class="small mt-1"><strong>${esc(it.fromRuleId || '—')}</strong> → <strong>${esc(it.toRuleId || '—')}</strong></div>
      <div class="small text-body-secondary">诊断 ${esc(it.diagnosis || '—')} · ${esc(it.rationale || '—')}</div>
      ${it.evidence ? `<div class="small text-body-secondary font-monospace mt-1">样本 ${fmtNum(it.evidence.sessions)} 日 / ${fmtNum(it.evidence.fills)} 笔 · 收益 ${fmtPct(it.evidence.totalReturnPct, 2, true)} · 回撤 ${fmtPct(it.evidence.maxDrawdownPct, 2)} · ${esc(it.evidence.verdict)}</div>` : ''}
    </div>`).join('') : '<p class="text-body-secondary small mb-0">暂无迭代记录</p>');

    const channels = engine.channels || [];
    setHtml('engine-channels', channels.map((ch, i) => `<div class="py-2 ${i ? 'border-top' : ''}">
      <div class="d-flex justify-content-between align-items-center gap-2"><strong>${esc(ch.name)}</strong><span class="badge bg-secondary-subtle text-secondary-emphasis">${esc(ch.cadence)}</span></div>
      <div class="small text-body-secondary mt-1">${esc(ch.role)}</div>
      <div class="small text-body-secondary font-monospace">${esc(ch.authority)}</div>
    </div>`).join('') || '<p class="text-body-secondary small mb-0">暂无链路说明</p>');

    const d = engine.discovery || {};
    setText('engine-discovery-meta', d.asOf ? `观测 ${fmtDateTime(d.asOf)} · 池 ${fmtNum(d.poolSize)} · 配对 ${fmtNum(d.pairCount)} / 异常 ${fmtNum(d.anomalyCount)} / 关系 ${fmtNum(d.relationCount)}` : '—');
    const candidates = d.candidates || [];
    setHtml('engine-discovery', candidates.length ? candidates.map((c) => `<div class="border-bottom py-2">
      <div class="d-flex justify-content-between gap-2"><strong>${esc(c.label)}</strong><span class="badge bg-info-subtle text-info-emphasis">${esc(c.kind)}</span></div>
      ${c.evidence?.length ? `<div class="small text-body-secondary mt-1">证据：${c.evidence.map((x) => esc(x)).join('；')}</div>` : ''}
      ${c.falsifier ? `<div class="small text-body-secondary mt-1">证伪：${esc(c.falsifier)}</div>` : ''}
      ${c.nextCheck ? `<div class="small text-body-secondary mt-1">下一步：${esc(c.nextCheck)}</div>` : ''}
    </div>`).join('') : '<p class="text-body-secondary small mb-0">暂无发现假设</p>');
  }

  /* ---------- interactions ---------- */
  function initInteractions() {
    $('#chart-range')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-range]');
      if (!btn || !current) { return; }
      ui.chartRange = btn.dataset.range;
      $('#chart-range').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      renderEquityChart(current.equityHistory || [], current.status?.baseline, current.status?.baselineAsOf);
    });
    $('#market-filter')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-filter]');
      if (!btn || !current) { return; }
      ui.marketFilter = btn.dataset.filter;
      $('#market-filter').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      renderMarket(current.market?.rows || []);
    });
    $('#detail-tabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tab]');
      if (!btn || !current) { return; }
      ui.activeTab = btn.dataset.tab;
      $('#detail-tabs').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      renderDetailPanel(current);
    });
    $('#runs-body')?.addEventListener('click', (e) => {
      const row = e.target.closest('[data-run-key]');
      if (!row || !current) { return; }
      const key = row.dataset.runKey;
      ui.openRunRow = ui.openRunRow === key ? null : key;
      renderRuns(current.runs || [], current.status?.lastRun || {});
    });
    $('#refresh-btn')?.addEventListener('click', () => { void refreshNow(); });
    document.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) { return; }
      if (e.key.toLowerCase() === 'r') { void refreshNow(); }
    });
    document.addEventListener('adminkit:themechange', () => {
      if (!current) { return; }
      renderEquityChart(current.equityHistory || [], current.status?.baseline, current.status?.baselineAsOf);
      renderAllocation(current.positions || [], current.account?.grossExposure);
    });
  }

  function renderIcons() {
    try { window.lucide?.createIcons?.(); } catch { /* AdminKit native icons are advisory */ }
  }
  async function bootstrap() {
    renderIcons();
    document.addEventListener('DOMContentLoaded', renderIcons, { once: true });
    setTimeout(renderIcons, 400);
    initInteractions();
    startClock();
    const r = await fetchApi();
    if (r.state === 'live') { applyData(r.data, 'live'); setConnection('live'); connectStream(); startPolling(); return; }
    if (r.state === 'waiting') { setConnection('waiting'); return; }
    setConnection('offline');
  }
  void bootstrap();
})();
