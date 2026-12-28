(function () {
  const $ = (sel) => document.querySelector(sel);
  const API = '/api/v1/public/snapshot';
  const PALETTE = ['#4a6a85', '#8799ad', '#b09a76', '#7c8fa3', '#a8b4c2', '#5d7b92', '#c2a98a', '#6f8297'];

  let current = null;
  let lastRenderedId = null;
  let lastPublishedAt = null;
  let pollTimer = null;
  let waitTimer = null;
  let eventSource = null;
  let chartPoints = [];
  let chartScale = null;
  let lastEquity = null;

  const ui = {
    chartMode: 'equity',
    chartRange: 'all',
    marketFilter: 'all',
    sortKey: null,
    sortDesc: true,
    selectedInstrument: null,
    openPositionRow: null,
    openRunRow: null,
    activeTab: 'fills',
    motionOn: true
  };

  /* ---------- 格式化 ---------- */
  const fmtMoney = (v, digits = 2) =>
    v == null || v === '' ? '—' : '$' + Number(v).toLocaleString('en-US', {
      minimumFractionDigits: digits, maximumFractionDigits: digits
    });
  const fmtSignedMoney = (v, digits = 2) => {
    if (v == null || v === '') { return '—'; }
    const n = Number(v);
    const sign = n > 0 ? '+' : n < 0 ? '-' : '';
    return sign + '$' + Math.abs(n).toLocaleString('en-US', {
      minimumFractionDigits: digits, maximumFractionDigits: digits
    });
  };
  const fmtPct = (v, digits = 1, signed = false) => {
    if (v == null || v === '') { return '—'; }
    const n = Number(v) * 100;
    const sign = signed && n > 0 ? '+' : '';
    return sign + n.toFixed(digits) + '%';
  };
  const fmtNum = (v, digits = 0) =>
    v == null || v === '' ? '—' : Number(v).toLocaleString('en-US', {
      minimumFractionDigits: 0, maximumFractionDigits: digits
    });
  const clsOf = (v) => (Number(v) > 0 ? 'pos' : Number(v) < 0 ? 'neg' : 'flat');
  const compactMoney = (v) => {
    const abs = Math.abs(v);
    if (abs >= 1000000) { return '$' + (v / 1000000).toFixed(2) + 'M'; }
    if (abs >= 1000) { return '$' + (v / 1000).toFixed(1) + 'K'; }
    return '$' + Math.round(v);
  };
  const fmtDateTime = (iso) => {
    if (!iso) { return '—'; }
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) { return '—'; }
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    }).format(d).replace(/\//g, '-');
  };
  const fmtFullDateTime = (iso) => {
    if (!iso) { return ''; }
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) { return ''; }
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    }).format(d).replace(/\//g, '-');
  };
  const fmtShortDate = (iso) => {
    if (!iso) { return '—'; }
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) { return String(iso).slice(5, 10); }
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit'
    }).format(d).replace(/\//g, '-');
  };
  const fmtDuration = (ms) => {
    if (!ms) { return '—'; }
    const totalMinutes = Math.round(ms / 60000);
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    if (h > 0) { return m > 0 ? `${h} 小时 ${m} 分钟` : `${h} 小时`; }
    return `${Math.max(1, m)} 分钟`;
  };

  const modeLabel = (m) => ({ day: '日间', night: '夜间' }[m] || '自动');
  const runStatusLabel = (s) => ({ succeeded: '成功', failed: '失败', timed_out: '超时', not_run: '未运行' }[s] || '未知');
  const runStatusClass = (s) => ({ succeeded: 'ok', failed: 'bad', timed_out: 'warn', not_run: '' }[s] || '');
  const outcomeLabel = (o) => ({
    maintenance: '维护', settlement: '结算', failed_or_unknown: '执行失败',
    blocked_or_partial: '部分执行', venue_unavailable: '交易通道不可用', not_run: '未运行'
  }[o] || '');
  const blockLabel = (b) => ({
    venue_unavailable_execution_skipped: '交易通道不可用，已跳过执行',
    research_plan_not_accepted: '研究计划未通过'
  }[b] || '');
  const reconInfo = (recon) => {
    if (recon.status === 'clear') { return { label: '对账正常', note: '无未解释差异', cls: 'ok' }; }
    if (recon.status === 'blocked') {
      const reason = recon.reason === 'cash_difference' ? '现金差异，暂停新开仓'
        : recon.reason === 'position_difference' ? '持仓差异，暂停新开仓'
          : '存在未解释差异，暂停新开仓';
      return { label: '需处理', note: reason, cls: 'bad' };
    }
    if (recon.status === 'pending') { return { label: '等待对账', note: '本轮尚未完成', cls: 'warn' }; }
    return { label: '暂无记录', note: '', cls: '' };
  };
  const esc = (s) => String(s == null ? '—' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const setText = (id, value) => { const el = $(`#${id}`); if (el) { el.textContent = value; } };
  const setHtml = (id, html) => { const el = $(`#${id}`); if (el) { el.innerHTML = html; } };

  let toastTimer = null;
  function toast(msg) {
    const el = $('#focus-toast');
    if (!el) { return; }
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
  }

  /* ---------- 连接状态 ---------- */
  const CONNECTION = {
    live: { label: '实时', cls: 'conn-live', banner: null },
    reconnecting: { label: '重连中', cls: 'conn-warn', banner: '实时连接中断，正在自动重连；当前显示最后一次有效数据。' },
    waiting: { label: '等待数据', cls: 'conn-wait', banner: '服务已启动，等待本地系统推送第一份数据。' },
    snapshot: { label: '静态快照', cls: 'conn-warn', banner: '当前显示的是静态快照，不是实时数据。' },
    offline: { label: '离线', cls: 'conn-bad', banner: '实时数据暂不可用，请稍后重试。' }
  };
  function setConnection(state) {
    const meta = CONNECTION[state] || CONNECTION.snapshot;
    const badge = $('#live-state');
    if (badge) {
      badge.className = `status ${meta.cls}`;
      badge.innerHTML = `<i class="dot"></i>${esc(meta.label)}`;
    }
    const banner = $('#connection-banner');
    if (banner) {
      if (meta.banner) {
        banner.hidden = false;
        banner.textContent = meta.banner;
        banner.className = `connection-banner ${meta.cls === 'conn-bad' ? 'bad' : ''}`;
      } else {
        banner.hidden = true;
        banner.textContent = '';
      }
    }
  }
  function startClock() {
    setInterval(() => {
      if (!lastPublishedAt) { setText('last-updated', '—'); return; }
      const seconds = Math.max(0, Math.round((Date.now() - Date.parse(lastPublishedAt)) / 1000));
      setText('last-updated', seconds < 5 ? '刚刚更新'
        : seconds < 60 ? `更新于 ${seconds} 秒前`
          : seconds < 3600 ? `更新于 ${Math.floor(seconds / 60)} 分钟前`
            : `更新于 ${Math.floor(seconds / 3600)} 小时前`);
    }, 1000);
  }

  /* ---------- 数据流 ---------- */
  async function fetchApi() {
    try {
      const res = await fetch(API, { cache: 'no-store' });
      if (res.ok) { return { state: 'live', data: await res.json() }; }
      if (res.status === 503) { return { state: 'waiting' }; }
      return { state: 'fallback' };
    } catch { return { state: 'unreachable' }; }
  }
  async function loadStaticSnapshot() {
    try {
      const res = await fetch('data.json', { cache: 'no-store' });
      if (res.ok) { return await res.json(); }
    } catch { /* ignore */ }
    return null;
  }
  function applyData(data, source) {
    if (!data || !data.schemaVersion) { return; }
    lastPublishedAt = data.publishedAt || data.meta?.generatedAt || lastPublishedAt;
    const changed = data.snapshotId && data.snapshotId !== lastRenderedId;
    if (!changed) { return; }
    lastRenderedId = data.snapshotId || null;
    current = data;
    setText('snapshot-id', data.snapshotId ? data.snapshotId.slice(0, 8) : '—');
    setText('mode-badge', data.meta?.mode ? String(data.meta.mode).toUpperCase() : 'PAPER');
    renderAll(data);
    if (source === 'live') { setConnection('live'); }
  }
  function renderWaiting() {
    if (current) { return; }
    setText('equity-value', '—');
    setText('equity-delta', '等待第一份数据');
    setText('status-headline', '等待实时数据');
    setText('status-note', '本地系统尚未完成首次推送。');
    setHtml('status-list', '');
    setHtml('equity-chart', '<p class="chart-empty">暂无权益数据</p>');
  }
  function connectStream() {
    if (eventSource || typeof EventSource === 'undefined') { return; }
    try {
      eventSource = new EventSource('/api/v1/public/stream');
      eventSource.addEventListener('state', (event) => {
        try {
          const state = JSON.parse(event.data);
          setConnection(state.status === 'live' ? 'live' : 'waiting');
        } catch { /* ignore */ }
      });
      eventSource.addEventListener('snapshot', (event) => {
        try { applyData(JSON.parse(event.data), 'live'); setConnection('live'); } catch { /* ignore */ }
      });
      eventSource.addEventListener('open', () => setConnection('live'));
      eventSource.addEventListener('error', () => setConnection(current ? 'reconnecting' : 'waiting'));
    } catch { setConnection('reconnecting'); }
  }
  function startPolling() {
    if (pollTimer) { return; }
    pollTimer = setInterval(async () => {
      const result = await fetchApi();
      if (result.state === 'live') { applyData(result.data, 'live'); setConnection('live'); }
      else if (result.state === 'waiting') { setConnection(current ? 'reconnecting' : 'waiting'); }
      else if (current) { setConnection('reconnecting'); }
    }, 10000);
  }
  function startWaitingLoop() {
    if (waitTimer) { return; }
    waitTimer = setInterval(async () => {
      const result = await fetchApi();
      if (result.state === 'live') {
        clearInterval(waitTimer); waitTimer = null;
        applyData(result.data, 'live'); setConnection('live'); connectStream(); startPolling();
      }
    }, 5000);
  }
  async function refreshNow() {
    const result = await fetchApi();
    if (result.state === 'live') {
      applyData(result.data, 'live');
      setConnection('live');
      toast('已同步最新快照');
    } else { toast('快照暂不可达'); }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !current) { return; }
    void fetchApi().then((result) => {
      if (result.state === 'live') { applyData(result.data, 'live'); setConnection('live'); }
    });
  });

  /* ---------- 主渲染 ---------- */
  function renderAll(data) {
    const meta = data.meta || {};
    const lastRun = data.status?.lastRun || {};
    const execution = lastRun.execution || {};
    const sources = meta.sources || [];
    const account = data.account || {};
    const positions = data.positions || [];
    const reconciliation = data.reconciliation || {};
    const performanceData = data.performance || {};
    const activity = data.activity || {};
    const pnl = data.pnl || {};
    const ledgerSource = sources.find((s) => s.key === 'ledger');

    const equity = data.status?.equity ?? account.equity;
    const baseline = data.status?.baseline;
    const pnlTotal = performanceData.totalPnl ?? (equity != null && baseline != null ? equity - baseline : null);
    const returnPct = performanceData.totalReturnPct ?? (pnlTotal != null && baseline ? pnlTotal / baseline : null);
    const eqEl = $('#equity-value');
    if (eqEl) {
      eqEl.setAttribute('aria-label', fmtMoney(equity));
      if (equity == null) { eqEl.textContent = '—'; }
      else {
        const intPart = Math.floor(equity);
        const cents = Math.round((equity - intPart) * 100).toString().padStart(2, '0');
        eqEl.innerHTML = `$${intPart.toLocaleString('en-US')}<span class="cents">.${cents}</span>`;
        if (lastEquity != null && equity !== lastEquity) {
          eqEl.classList.remove('flash', 'flash-down');
          void eqEl.offsetWidth;
          eqEl.classList.add(equity > lastEquity ? 'flash' : 'flash-down');
        }
        lastEquity = equity;
      }
    }
    setHtml('equity-delta',
      `<span class="${clsOf(pnlTotal)}">累计 ${fmtSignedMoney(pnlTotal)}（${fmtPct(returnPct, 2, true)}）</span>` +
      `<span class="dim">初始资金 ${fmtMoney(baseline, 0)}</span>`);
    setText('equity-sub', `峰值 ${fmtMoney(performanceData.peakEquity, 0)} · 峰值日 ${fmtDateTime(performanceData.peakAt)}`);

    const dd = performanceData.maxDrawdownPct;
    setText('stat-drawdown', fmtPct(dd, 2));
    const ddEl = $('#stat-drawdown');
    if (ddEl) { ddEl.className = `peak-value ${dd < 0 ? 'neg' : 'flat'}`; }
    const peakBar = $('#peak-bar');
    if (peakBar) { peakBar.style.width = `${Math.max(0, Math.min(100, Math.abs(Number(dd) || 0) * 100 * 4))}%`; }
    setText('equity-asof', `更新于 ${fmtDateTime(data.status?.equityAsOf || performanceData.asOf)}`);

    setText('stat-cash', fmtMoney(account.cash));
    setText('stat-exposure', fmtMoney(account.grossExposure));
    setText('stat-fills', `${fmtNum(activity.fills7d)} 笔`);
    setText('stat-notional', compactMoney(activity.notional7d));
    setText('stat-runs', `${fmtNum(activity.runsTotal)} 次`);
    const winRate = activity.runs7d ? activity.success7d / activity.runs7d : null;
    setText('stat-winrate', `${fmtNum(activity.success7d)}/${fmtNum(activity.runs7d)} · ${fmtPct(winRate, 0)}`);
    setText('stat-realized', `${fmtNum(pnl.closedCount)} 笔 · ${fmtSignedMoney(pnl.closedRealizedPnl, 0)}`);
    const realizedEl = $('#stat-realized');
    if (realizedEl) { realizedEl.className = clsOf(pnl.closedRealizedPnl); }

    renderEquityChart($('#equity-chart'), data.equityHistory || [], baseline, data.status?.baselineAsOf);
    renderAllocation(positions, account.grossExposure);
    setText('positions-asof', ledgerSource ? `账本 ${fmtDateTime(ledgerSource.asOf)}` : '—');
    setText('positions-foot', positions.length ? `共 ${positions.length} 个持仓 · 点击色块联动持仓表` : '');
    renderMarket(data.market?.rows || []);
    renderAlpha(data.alpha?.signals || []);
    renderResearch(data.research || {});
    renderRuleEvidence(data.strategy?.rules || []);
    renderRiskBreakdown(data.roles || {});
    renderPositions(positions, account.grossExposure);
    renderDetailPanel(data);
    setText('alpha-asof', data.alpha?.asOf ? `观测 ${fmtDateTime(data.alpha.asOf)}` : '—');
    renderRuns(data.runs || [], lastRun);

    const recon = reconInfo(reconciliation);
    const pill = $('#run-pill');
    if (pill) { pill.textContent = runStatusLabel(lastRun.status); pill.className = `status ${runStatusClass(lastRun.status)}`; }
    const reconPill = $('#recon-pill');
    if (reconPill) { reconPill.textContent = recon.label; reconPill.className = `status ${recon.cls}`; }
    setText('status-headline', `${modeLabel(lastRun.mode)}周期 · ${outcomeLabel(execution.outcome) || runStatusLabel(lastRun.status)}`);
    const bits = [];
    if (lastRun.completedAt) { bits.push(`最近完成于 ${fmtDateTime(lastRun.completedAt)}`); }
    if (lastRun.durationMs) { bits.push(`耗时约 ${fmtDuration(lastRun.durationMs)}`); }
    if (recon.note) { bits.push(recon.note); }
    const blocked = blockLabel(execution.blockReason);
    if (blocked) { bits.push(blocked); }
    setText('status-note', bits.length ? `${bits.join('，')}。` : '暂无运行记录。');
    const statusList = $('#status-list');
    if (statusList) {
      const rows = [
        ['最近运行', `${modeLabel(lastRun.mode)} · ${runStatusLabel(lastRun.status)}`, ''],
        ['资金对账', recon.note ? `${recon.label}（${recon.note}）` : recon.label, recon.cls === 'bad' ? 'neg' : recon.cls === 'ok' ? 'pos' : ''],
        ['累计周期', `${fmtNum(activity.runsTotal)} 次`, ''],
        ['近 7 日周期', `${fmtNum(activity.runs7d)} 次（成功 ${fmtNum(activity.success7d)} 次）`, ''],
        ['近 7 日下单', `${fmtNum(activity.placements7d)} 笔（意向 ${fmtNum(activity.intents7d)}，拒绝 ${fmtNum(activity.refused7d)}）`, ''],
        ['当前持仓', `${positions.length} 个`, '']
      ];
      statusList.innerHTML = rows.map(([k, v, cls]) =>
        `<div><dt>${esc(k)}</dt><dd class="${cls}">${esc(v)}</dd></div>`).join('');
    }
    renderMoneyLoop(data.moneyLoop || {});
    renderSources(sources, reconciliation);
  }

  /* ---------- 分布 ---------- */
  function renderAllocation(positions, totalExposure) {
    const bar = $('#alloc-bar');
    const legend = $('#alloc-legend');
    if (!bar || !legend) { return; }
    const rows = positions.map((p) => ({
      instrument: p.instrument,
      value: p.marketValue ?? (p.markPrice != null ? p.markPrice * p.quantity : 0),
      share: (p.marketValue ?? (p.markPrice != null ? p.markPrice * p.quantity : 0)) / (totalExposure || 1)
    })).toSorted((a, b) => b.value - a.value);
    if (!rows.length) {
      bar.innerHTML = '';
      legend.innerHTML = '<span class="alloc-item">暂无持仓</span>';
      return;
    }
    bar.innerHTML = rows.map((r, i) =>
      `<div class="alloc-seg ${ui.selectedInstrument === r.instrument ? 'selected' : ''}" data-instrument="${esc(r.instrument)}" style="width:${(r.share * 100).toFixed(2)}%;background:${PALETTE[i % PALETTE.length]}" title="${esc(r.instrument)} ${fmtPct(r.share, 1)}"></div>`
    ).join('');
    legend.innerHTML = rows.map((r, i) =>
      `<div class="alloc-item" data-instrument="${esc(r.instrument)}" style="cursor:pointer"><span><i class="swatch" style="background:${PALETTE[i % PALETTE.length]}"></i>${esc(r.instrument)}</span><span>${fmtPct(r.share, 1)} · ${compactMoney(r.value)}</span></div>`
    ).join('');
  }

  /* ---------- 市场 / 信号 ---------- */
  function renderMarket(rows) {
    const el = $('#market-grid');
    if (!el) { return; }
    const filtered = rows.filter((r) => ui.marketFilter === 'all'
      || (ui.marketFilter === 'up' && Number(r.return1m) > 0)
      || (ui.marketFilter === 'down' && Number(r.return1m) < 0));
    el.innerHTML = filtered.length ? filtered.map((r) => `<div data-augmented-ui class="mtile ${ui.selectedInstrument === r.instrument ? 'selected' : ''}" data-instrument="${esc(r.instrument)}">
      <div class="mtile-top"><span class="sym">${esc(r.instrument)}</span><span class="regime">${esc(r.regime || '—')}</span></div>
      <div class="mtile-price">${fmtMoney(r.lastClose)}</div>
      <div class="mtile-metrics">
        <span>1M <b class="${clsOf(r.return1m)}">${fmtPct(r.return1m, 1, true)}</b></span>
        <span>3M <b class="${clsOf(r.return3m)}">${fmtPct(r.return3m, 1, true)}</b></span>
        <span>12M <b class="${clsOf(r.return12m)}">${fmtPct(r.return12m, 1, true)}</b></span>
      </div>
      <div class="mtile-metrics" style="margin-top:5px">
        <span>年化波动 ${fmtPct(r.annualizedVolatility, 1)}</span>
        <span>1Y回撤 ${fmtPct(r.maxDrawdown1y, 1)}</span>
      </div>
    </div>`).join('') : '<p class="asof">当前筛选下无标的</p>';
  }
  function renderAlpha(rows) {
    const el = $('#alpha-grid');
    if (!el) { return; }
    el.innerHTML = rows.length ? rows.map((r) => `<div data-augmented-ui class="atile ${ui.selectedInstrument === r.instrument ? 'selected' : ''}" data-instrument="${esc(r.instrument)}">
      <div class="atile-top"><span class="sym">${esc(r.instrument)}</span><span class="trend ${r.trend === 'up' ? 'pos' : r.trend === 'down' ? 'neg' : 'flat'}">${esc(r.trend || '—')}</span></div>
      <div class="atile-metrics" style="margin-top:7px">
        <span>12M <b class="${clsOf(r.return12m)}">${fmtPct(r.return12m, 1, true)}</b></span>
        <span>MA200 ${fmtPct(r.ma200DistancePct, 1, true)}</span>
      </div>
      <div class="atile-metrics" style="margin-top:5px">
        <span>波动 ${fmtPct(r.annualizedVolatility, 1)}</span>
        <span>状态 ${esc(r.regime || '—')}</span>
      </div>
    </div>`).join('') : '<p class="asof">暂无信号快照</p>';
  }

  /* ---------- 研究对照 ---------- */
  function renderResearch(research) {
    const el = $('#research-body');
    if (!el) { return; }
    if (!research || !research.rule) {
      setText('research-verdict', '暂无研究记录');
      el.innerHTML = '<p class="asof">暂无公开研究对照数据</p>';
      return;
    }
    setText('research-verdict', `${esc(research.verdict || '—')} · PBO ${fmtNum(research.pbo, 2)}`);
    const rule = research.rule || {};
    const bench = research.benchmark || {};
    const card = (title, data) => `<div class="rcard">
      <div class="rtitle">${esc(title)}</div>
      <div class="rval ${clsOf(Number(data.cagr))}">${fmtPct(data.cagr, 2, true)}</div>
      <div class="rsub">CAGR · 最大回撤 ${fmtPct(data.maxDrawdown, 1)} · Sharpe ${fmtNum(data.sharpe, 2)} · 波动 ${fmtPct(data.volatility, 1)}</div>
    </div>`;
    el.innerHTML = `<div class="research-meta">
      <span>规则 ${esc(research.ruleId)}</span>
      <span>窗口 ${esc(research.fromDate)} → ${esc(research.toDate)}</span>
      <span>标的 ${fmtNum(research.instruments)} · 试验 ${fmtNum(research.trials)}</span>
      <span>记录于 ${fmtDateTime(research.recordedAt)}</span>
    </div>
    ${card('规则组合', rule)}
    ${card('基准 ' + (research.benchmarkTrialId || 'buy & hold'), bench)}
    <div class="rcard"><div class="rtitle">判定</div><div class="rval" style="font-size:15px">${esc(research.verdict || '—')}</div><div class="rsub">PBO ${fmtNum(research.pbo, 2)} · 激活 ${esc(research.activation || '—')}</div></div>
    <div class="rcard"><div class="rtitle">噪声评估</div><div class="rval" style="font-size:15px">${research.selectionLikelyNoise ? '可能噪声' : '非噪声判定'}</div><div class="rsub">胜出 ${esc(research.winnerTrialId || '—')}</div></div>`;
  }

  /* ---------- 持仓（排序 + 展开） ---------- */
  function positionRows(positions, totalExposure) {
    const rows = positions.map((p) => {
      const marketValue = p.marketValue ?? (p.markPrice != null ? p.markPrice * p.quantity : null);
      const unrealized = p.averageCost != null && p.markPrice != null ? (p.markPrice - p.averageCost) * p.quantity : null;
      return { ...p, marketValue, unrealized, share: marketValue && totalExposure ? marketValue / totalExposure : null };
    });
    if (ui.sortKey) {
      rows.sort((a, b) => {
        const av = Number(a[ui.sortKey]) || 0;
        const bv = Number(b[ui.sortKey]) || 0;
        return ui.sortDesc ? bv - av : av - bv;
      });
    } else {
      rows.sort((a, b) => (b.marketValue || 0) - (a.marketValue || 0));
    }
    return rows;
  }
  function renderPositions(positions, totalExposure) {
    const body = $('#positions-table tbody');
    if (!body) { return; }
    if (!positions.length) { body.innerHTML = '<tr><td colspan="8" class="empty">暂无持仓</td></tr>'; return; }
    const rows = positionRows(positions, totalExposure);
    body.innerHTML = rows.map((p) => {
      const focused = ui.selectedInstrument === p.instrument || ui.openPositionRow === p.instrument;
      const detail = ui.openPositionRow === p.instrument
        ? `<tr class="row-detail"><td colspan="8"><div class="detail-grid">
            <span>角色 <b>${esc(p.role || '—')}</b></span>
            <span>家族 <b>${esc(p.familyLabel || '—')}</b></span>
            <span>成本 <b>${fmtMoney(p.averageCost)}</b></span>
            <span>最新价 <b>${fmtMoney(p.markPrice)}</b></span>
            <span>市值 <b>${fmtMoney(p.marketValue)}</b></span>
            <span>浮动盈亏 <b class="${clsOf(p.unrealized)}">${fmtSignedMoney(p.unrealized)}</b></span>
            <span>净值占比 <b>${fmtPct(p.share, 2)}</b></span>
          </div></td></tr>`
        : '';
      return `<tr data-instrument="${esc(p.instrument)}" class="${focused ? 'focused' : ''} ${ui.openPositionRow === p.instrument ? 'row-open' : ''}">
        <td><span class="sym">${esc(p.instrument)}</span>${p.role ? `<span class="role-tag">${esc(p.role)}</span>` : ''}</td>
        <td class="${p.side === 'short' ? 'neg' : 'pos'}">${p.side === 'short' ? '空' : '多'}</td>
        <td class="num">${fmtNum(p.quantity)}</td>
        <td class="num">${fmtMoney(p.averageCost)}</td>
        <td class="num">${fmtMoney(p.markPrice)}</td>
        <td class="num">${fmtMoney(p.marketValue)}</td>
        <td class="num">${fmtPct(p.share, 1)}</td>
        <td class="num ${clsOf(p.unrealized)}">${fmtSignedMoney(p.unrealized)}</td>
      </tr>${detail}`;
    }).join('');
  }
  function renderDetailPanel(data) {
    const el = $('#detail-panel');
    if (!el) { return; }
    const tab = ui.activeTab;
    if (tab === 'fills') {
      const fills = data.fills || [];
      el.innerHTML = `<div class="table-wrap"><table><thead><tr><th>时间</th><th>标的</th><th>方向</th><th class="num">数量</th><th class="num">成交价</th><th class="num">金额</th></tr></thead><tbody>
        ${fills.length ? fills.map((f) => `<tr>
          <td>${fmtDateTime(f.filledAt)}</td>
          <td><span class="sym">${esc(f.instrument)}</span></td>
          <td class="${f.side === 'buy' ? 'pos' : 'neg'}">${f.side === 'buy' ? '买入' : '卖出'}</td>
          <td class="num">${fmtNum(f.quantity)}</td>
          <td class="num">${fmtMoney(f.price)}</td>
          <td class="num">${fmtMoney(f.notional)}</td>
        </tr>`).join('') : '<tr><td colspan="6" class="empty">暂无成交</td></tr>'}
      </tbody></table></div>`;
    } else if (tab === 'rules') {
      const rules = (data.strategy?.rules || []).slice().toSorted((a, b) => (b.sampleSize || 0) - (a.sampleSize || 0));
      el.innerHTML = `<div class="table-wrap"><table class="detail-table"><thead><tr><th>规则</th><th>状态</th><th class="num">样本</th><th class="num">胜率</th><th class="num">已实现</th></tr></thead><tbody>
        ${rules.length ? rules.map((r) => `<tr>
          <td><span class="sym">${esc(r.ruleId)}</span></td>
          <td class="${r.state === 'active' ? 'pos' : 'flat'}">${esc(r.state)}</td>
          <td class="num">${fmtNum(r.sampleSize)}</td>
          <td class="num">${fmtPct(r.winRate, 0)}</td>
          <td class="num ${clsOf(r.realizedPnl)}">${fmtSignedMoney(r.realizedPnl, 0)}</td>
        </tr>`).join('') : '<tr><td colspan="5" class="empty">暂无策略记录</td></tr>'}
      </tbody></table></div>`;
    } else {
      const rows = (data.pnl?.rows || []).slice().toSorted((a, b) => Math.abs(b.netCash || 0) - Math.abs(a.netCash || 0));
      el.innerHTML = `<div class="table-wrap"><table class="detail-table"><thead><tr><th>规则</th><th>标的</th><th class="num">笔数</th><th class="num">净数量</th><th class="num">净现金流</th><th>平仓</th></tr></thead><tbody>
        ${rows.length ? rows.map((r) => `<tr>
          <td>${esc(r.rule)}</td>
          <td><span class="sym">${esc(r.instrument)}</span></td>
          <td class="num">${fmtNum(r.fills)}</td>
          <td class="num">${fmtNum(r.netQty)}</td>
          <td class="num ${clsOf(r.netCash)}">${fmtSignedMoney(r.netCash, 0)}</td>
          <td>${r.closed ? '是' : '否'}</td>
        </tr>`).join('') : '<tr><td colspan="6" class="empty">暂无盈亏明细</td></tr>'}
      </tbody></table></div>`;
    }
  }
  function renderRuns(runs, lastRun) {
    const el = $('#runs-body');
    if (!el) { return; }
    const rows = runs.length ? runs : (lastRun.etDate ? [lastRun] : []);
    el.innerHTML = rows.length ? rows.map((r, idx) => {
      const placements = r.reportedPlacements ?? r.execution?.reportedPlacements;
      const key = `${r.etDate || fmtShortDate(r.firedAt)}-${idx}`;
      const open = ui.openRunRow === key;
      const detail = open ? `<div class="run-detail">结果 <b>${esc(outcomeLabel(r.outcome) || runStatusLabel(r.status))}</b> · 研究 <b>${esc(r.research || '—')}</b> · 意图 <b>${fmtNum(r.tradeIntentCount ?? r.execution?.tradeIntentCount)}</b> · 拒绝 <b>${fmtNum(r.refusalCount ?? r.execution?.refusalCount)}</b> · 耗时 <b>${fmtDuration(r.completedAt && r.firedAt ? Date.parse(r.completedAt) - Date.parse(r.firedAt) : null)}</b></div>` : '';
      return `<div>
        <div class="run-row ${open ? 'open' : ''}" data-run-key="${esc(key)}">
          <span class="date">${esc(r.etDate || fmtShortDate(r.firedAt))} · ${esc(modeLabel(r.mode))}</span>
          <span class="meta">${esc(runStatusLabel(r.status))} · 下单 ${fmtNum(placements)} · 拒绝 ${fmtNum(r.refusalCount ?? r.execution?.refusalCount)}</span>
        </div>${detail}
      </div>`;
    }).join('') : '<p class="asof">暂无周期记录</p>';
  }
  function renderMoneyLoop(loop) {
    const el = $('#money-body');
    if (!el) { return; }
    const orders = loop.orders || {};
    const decision = loop.decisionLoop || {};
    const cycles = loop.cycles || {};
    const intentRate = orders.intents ? (orders.placed || 0) / orders.intents : null;
    const submitRate = decision.proposed ? (decision.filled || 0) / decision.proposed : null;
    const tiles = [
      ['30 日周期', `${fmtNum(cycles.observed)} 次（${esc(cycles.lastStatus || '—')}）`],
      ['意向 / 下单 / 拒绝', `${fmtNum(orders.intents)} / ${fmtNum(orders.placed)} / ${fmtNum(orders.refused)}`],
      ['意向→下单转化', fmtPct(intentRate, 1)],
      ['决策环提案 / 成交', `${fmtNum(decision.proposed)} / ${fmtNum(decision.filled)}`],
      ['成交率（提案口径）', fmtPct(submitRate, 1)],
      ['决策环拒绝 / 平仓', `${fmtNum(decision.refused)} / ${fmtNum(decision.closed)}`]
    ];
    el.innerHTML = tiles.map(([k, v]) => `<div class="loop-tile"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');
  }
  function renderSources(sources, reconciliation) {
    const el = $('#sources-grid');
    if (!el) { return; }
    const now = Date.now();
    const tiles = [
      ['对账状态', `${reconciliation.status || '—'}${reconciliation.reason ? ' · ' + reconciliation.reason : ''}`, reconciliation.status === 'blocked' ? 'stale' : ''],
      ...sources.map((s) => {
        const ageMin = s.asOf ? Math.round((now - Date.parse(s.asOf)) / 60000) : null;
        return [s.label || s.key, Number.isFinite(ageMin) ? `${ageMin} 分钟前` : '—', ageMin != null && ageMin > 120 ? 'stale' : ''];
      })
    ];
    el.innerHTML = tiles.map(([k, v, cls]) =>
      `<div class="src-tile ${cls || ''}"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');
  }

  /* ---------- 权益曲线（区间 / 口径 / 十字准星） ---------- */
  function renderEquityChart(el, history, baselineValue, baselineAsOf) {
    if (!el) { return; }
    let points = [];
    if (baselineValue != null && baselineAsOf) {
      points.push({ at: baselineAsOf, value: baselineValue, anchor: true });
    }
    (history || []).forEach((h) => points.push({ at: h.at || h.date, value: h.equity, anchor: false }));
    points.sort((a, b) => new Date(a.at) - new Date(b.at));
    if (ui.chartRange !== 'all' && points.length > 2) {
      const tail = points.filter((p) => !p.anchor).slice(-Number(ui.chartRange));
      const anchor = points.find((p) => p.anchor);
      points = anchor ? [anchor, ...tail] : tail;
    }
    chartPoints = points;
    if (points.length === 0) {
      el.querySelectorAll('svg').forEach((n) => n.remove());
      const empty = document.createElement('p');
      empty.className = 'chart-empty';
      empty.textContent = '暂无权益数据';
      el.appendChild(empty);
      return;
    }
    el.querySelectorAll('.chart-empty').forEach((n) => n.remove());
    const width = Math.max(el.clientWidth || 640, 320);
    const height = 250;
    const margin = { l: 58, r: 20, t: 22, b: 30 };
    const innerWidth = width - margin.l - margin.r;
    const innerHeight = height - margin.t - margin.b;
    const times = points.map((p) => new Date(p.at).getTime());
    const t0 = Math.min(...times);
    const t1 = Math.max(...times);
    const span = Math.max(t1 - t0, 1);
    const x = (t) => margin.l + ((t - t0) / span) * innerWidth;
    const rawValues = points.map((p) => Number(p.value));
    const asReturn = ui.chartMode === 'return' && baselineValue;
    const values = asReturn ? rawValues.map((v) => (v - baselineValue) / baselineValue) : rawValues;
    const rawMin = Math.min(...values);
    const rawMax = Math.max(...values);
    const padding = Math.max((rawMax - rawMin) * 0.25, asReturn ? 0.005 : 500);
    const yMin = rawMin - padding;
    const yMax = rawMax + padding;
    const y = (v) => margin.t + (1 - (v - yMin) / (yMax - yMin)) * innerHeight;
    chartScale = { width, height, margin, x, y, t0, span, asReturn, baselineValue };

    const fmtAxis = (v) => asReturn ? fmtPct(v, 1, true) : compactMoney(v);
    let grid = '';
    for (let i = 0; i <= 3; i += 1) {
      const v = yMin + ((yMax - yMin) * i) / 3;
      const gy = y(v);
      grid += `<line x1="${margin.l}" y1="${gy.toFixed(1)}" x2="${width - margin.r}" y2="${gy.toFixed(1)}" stroke="#dce2ea" stroke-width="1"/>`;
      grid += `<text x="${margin.l - 10}" y="${(gy + 4).toFixed(1)}" text-anchor="end" fill="#7c8a9e" font-size="11" font-family="monospace">${fmtAxis(v)}</text>`;
    }
    const linePath = points.map((p, i) =>
      `${i === 0 ? 'M' : 'L'}${x(times[i]).toFixed(2)},${y(values[i]).toFixed(2)}`).join(' ');
    const lastX = x(times[times.length - 1]);
    const firstX = x(times[0]);
    const bottom = margin.t + innerHeight;
    const areaPath = `${linePath} L${lastX.toFixed(2)},${bottom.toFixed(2)} L${firstX.toFixed(2)},${bottom.toFixed(2)} Z`;
    const baseVal = asReturn ? 0 : baselineValue;
    const baseY = baseVal != null && baseVal >= yMin && baseVal <= yMax ? y(baseVal) : null;
    const baselineLine = baseY != null
      ? `<line x1="${margin.l}" y1="${baseY.toFixed(1)}" x2="${width - margin.r}" y2="${baseY.toFixed(1)}" stroke="#a67c36" stroke-opacity="0.7" stroke-width="1" stroke-dasharray="5 5"/>`
      : '';
    const showAllDots = points.length <= 40;
    const dots = points.map((p, i) => {
      const isLast = i === points.length - 1;
      if (!showAllDots && !isLast) { return ''; }
      const cx = x(times[i]).toFixed(1);
      const cy = y(values[i]).toFixed(1);
      if (p.anchor) { return `<circle cx="${cx}" cy="${cy}" r="3.5" fill="#a67c36" stroke="#ffffff" stroke-width="1.5"/>`; }
      return `<circle cx="${cx}" cy="${cy}" r="${isLast ? 4.5 : 3}" fill="${isLast ? '#4a6a85' : '#ffffff'}" stroke="#4a6a85" stroke-width="1.6"/>`;
    }).join('');
    const lastVal = values[values.length - 1];
    const valueTag = `<text x="${(lastX - 10).toFixed(1)}" y="${(y(lastVal) - 12).toFixed(1)}" text-anchor="end" fill="#4a6a85" font-size="12" font-weight="700" font-family="monospace">${fmtAxis(lastVal)}</text>`;
    const labelCount = Math.min(5, points.length);
    const labelIdx = new Set();
    for (let i = 0; i < labelCount; i += 1) {
      labelIdx.add(Math.round((i * (points.length - 1)) / Math.max(1, labelCount - 1)));
    }
    const labels = [...labelIdx].toSorted((a, b) => a - b).map((i) => {
      const cx = x(times[i]);
      const anchor = i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle';
      return `<text x="${cx.toFixed(1)}" y="${height - 8}" text-anchor="${anchor}" fill="#7c8a9e" font-size="11" font-family="monospace">${fmtShortDate(points[i].at)}</text>`;
    }).join('');
    el.querySelectorAll('svg').forEach((n) => n.remove());
    el.insertAdjacentHTML('afterbegin', `<svg viewBox="0 0 ${width} ${height}" width="100%" height="100%" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      <defs>
        <linearGradient id="eq-area" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#4a6a85" stop-opacity="0.16"/>
          <stop offset="100%" stop-color="#4a6a85" stop-opacity="0"/>
        </linearGradient>
      </defs>
      ${grid}<path d="${areaPath}" fill="url(#eq-area)" stroke="none"/>${baselineLine}
      <path d="${linePath}" fill="none" stroke="#4a6a85" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
      <g id="chart-crosshair" style="display:none"><line id="cross-v" y1="${margin.t}" y2="${bottom}" stroke="#4a6a85" stroke-opacity="0.45" stroke-dasharray="3 3"/><circle id="cross-dot" r="4" fill="#4a6a85" stroke="#ffffff" stroke-width="1.5"/></g>
      ${dots}${valueTag}${labels}
    </svg>`);
    hideTooltip();
  }
  function hideTooltip() {
    const tip = $('#chart-tooltip');
    if (tip) { tip.hidden = true; }
    const cross = document.querySelector('#chart-crosshair');
    if (cross) { cross.style.display = 'none'; }
  }
  function onChartMove(event) {
    const el = $('#equity-chart');
    const tip = $('#chart-tooltip');
    if (!el || !tip || !chartScale || !chartPoints.length) { return; }
    const rect = el.getBoundingClientRect();
    const mx = (event.clientX - rect.left) * (chartScale.width / rect.width);
    const clamped = Math.max(chartScale.margin.l, Math.min(chartScale.width - chartScale.margin.r, mx));
    const targetTime = chartScale.t0 + ((clamped - chartScale.margin.l) / (chartScale.width - chartScale.margin.l - chartScale.margin.r)) * chartScale.span;
    let nearest = 0;
    let best = Infinity;
    chartPoints.forEach((p, i) => {
      const diff = Math.abs(new Date(p.at).getTime() - targetTime);
      if (diff < best) { best = diff; nearest = i; }
    });
    const p = chartPoints[nearest];
    const fullDate = fmtFullDateTime(p.at);
    const ret = chartScale.baselineValue ? (p.value - chartScale.baselineValue) / chartScale.baselineValue : null;
    const px = chartScale.x(new Date(p.at).getTime());
    const rawValues = chartPoints.map((q) => Number(q.value));
    const vals = chartScale.asReturn ? rawValues.map((v) => (v - chartScale.baselineValue) / chartScale.baselineValue) : rawValues;
    const py = chartScale.y(vals[nearest]);
    const cross = el.querySelector('#chart-crosshair');
    if (cross) {
      cross.style.display = '';
      const line = el.querySelector('#cross-v');
      const dot = el.querySelector('#cross-dot');
      if (line) { line.setAttribute('x1', px.toFixed(1)); line.setAttribute('x2', px.toFixed(1)); }
      if (dot) { dot.setAttribute('cx', px.toFixed(1)); dot.setAttribute('cy', py.toFixed(1)); }
    }
    tip.innerHTML = `<div class="tip-date">${esc(fullDate)}</div><div class="tip-val ${p.anchor ? 'flat' : clsOf(ret)}">${fmtMoney(p.value)}</div><div>相对初始 ${fmtPct(ret, 2, true)}</div>`;
    tip.hidden = false;
    tip.style.left = `${Math.max(70, Math.min(rect.width - 70, px * rect.width / chartScale.width))}px`;
    tip.style.top = `${Math.max(48, py * rect.height / chartScale.height)}px`;
  }

  /* ---------- 交互绑定 ---------- */
  function selectInstrument(sym) {
    ui.selectedInstrument = ui.selectedInstrument === sym ? null : sym;
    if (current) {
      renderAllocation(current.positions || [], current.account?.grossExposure);
      renderPositions(current.positions || [], current.account?.grossExposure);
      renderMarket(current.market?.rows || []);
      renderAlpha(current.alpha?.signals || []);
    }
    toast(ui.selectedInstrument ? `已聚焦 ${sym}` : '已取消聚焦');
    if (ui.selectedInstrument) {
      const row = document.querySelector(`#positions-table tbody tr[data-instrument="${CSS.escape(ui.selectedInstrument)}"]`);
      if (row) { row.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    }
  }
  function initInteractions() {
    // 图表口径 / 区间
    $('#chart-mode')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-mode]');
      if (!btn) { return; }
      ui.chartMode = btn.dataset.mode;
      $('#chart-mode').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      if (current) { renderEquityChart($('#equity-chart'), current.equityHistory || [], current.status?.baseline, current.status?.baselineAsOf); }
    });
    $('#chart-range')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-range]');
      if (!btn) { return; }
      ui.chartRange = btn.dataset.range;
      $('#chart-range').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      if (current) { renderEquityChart($('#equity-chart'), current.equityHistory || [], current.status?.baseline, current.status?.baselineAsOf); }
    });
    const chartEl = $('#equity-chart');
    chartEl?.addEventListener('mousemove', onChartMove);
    chartEl?.addEventListener('mouseleave', hideTooltip);

    // 市场筛选
    $('#market-filter')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-filter]');
      if (!btn) { return; }
      ui.marketFilter = btn.dataset.filter;
      $('#market-filter').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      if (current) { renderMarket(current.market?.rows || []); }
    });
    // 明细标签
    $('#detail-tabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tab]');
      if (!btn) { return; }
      ui.activeTab = btn.dataset.tab;
      $('#detail-tabs').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      if (current) { renderDetailPanel(current); }
    });
    // 持仓排序 / 展开
    $('#positions-table thead')?.addEventListener('click', (e) => {
      const th = e.target.closest('th[data-sort]');
      if (!th || !current) { return; }
      const key = th.dataset.sort;
      ui.sortDesc = ui.sortKey === key ? !ui.sortDesc : true;
      ui.sortKey = key;
      $('#positions-table thead th').forEach((h) => h.classList.toggle('sorted', h === th));
      renderPositions(current.positions || [], current.account?.grossExposure);
    });
    $('#positions-table tbody')?.addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-instrument]');
      if (!tr || !current) { return; }
      const sym = tr.dataset.instrument;
      ui.openPositionRow = ui.openPositionRow === sym ? null : sym;
      renderPositions(current.positions || [], current.account?.grossExposure);
    });
    // 周期流水展开
    $('#runs-body')?.addEventListener('click', (e) => {
      const row = e.target.closest('.run-row[data-run-key]');
      if (!row || !current) { return; }
      const key = row.dataset.runKey;
      ui.openRunRow = ui.openRunRow === key ? null : key;
      renderRuns(current.runs || [], current.status?.lastRun || {});
    });
    // 标的聚焦（色块、市场、信号）
    document.addEventListener('click', (e) => {
      const target = e.target.closest('[data-instrument]');
      if (!target || target.closest('#positions-table')) { return; }
      const sym = target.dataset.instrument;
      if (sym) { selectInstrument(sym); }
    });
    // 权益数字点击精确值
    $('#equity-value')?.addEventListener('click', () => {
      const equity = current?.status?.equity ?? current?.account?.equity;
      if (equity != null) { toast(`精确权益 ${fmtMoney(equity)}`); }
    });
    // 导航与快捷键
    $('#nav-rail')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-target]');
      if (!btn) { return; }
      document.getElementById(btn.dataset.target)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    const sections = ['sec-overview', 'sec-market', 'sec-book', 'sec-research', 'sec-runtime'];
    window.addEventListener('scroll', () => {
      let active = sections[0];
      for (const id of sections) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top <= 180) { active = id; }
      }
      $('#nav-rail')?.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.target === active));
    }, { passive: true });
    $('#refresh-btn')?.addEventListener('click', () => { void refreshNow(); });
    document.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) { return; }
      if (e.key >= '1' && e.key <= '5') {
        document.getElementById(sections[Number(e.key) - 1])?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else if (e.key.toLowerCase() === 'r') { void refreshNow(); }
      else if (e.key === 'Escape') {
        hideTooltip();
        if (ui.selectedInstrument) { selectInstrument(ui.selectedInstrument); }
      }
    });
  }

  /* ---------- 量化证据与风险分解 ---------- */
  function renderRuleEvidence(rules) {
    const body = $('#rules-table tbody');
    if (!body) { return; }
    const sorted = rules.slice().toSorted((a, b) => (b.sampleSize || 0) - (a.sampleSize || 0));
    body.innerHTML = sorted.length ? sorted.map((r) => {
      const strength = String(r.evidenceStrength || 'insufficient');
      const evCls = strength === 'strong' ? 'strong' : strength === 'moderate' ? '' : 'weak';
      return `<tr>
        <td><span class="sym">${esc(r.ruleId)}</span></td>
        <td class="${r.state === 'active' ? 'pos' : 'flat'}">${esc(r.state)}</td>
        <td class="num">${fmtNum(r.sampleSize)}</td>
        <td class="num">${fmtPct(r.winRate, 0)}</td>
        <td class="num ${clsOf(r.meanReturn)}">${fmtPct(r.meanReturn, 2, true)}</td>
        <td class="num">${fmtNum(r.returnStandardError, 4)}</td>
        <td><span class="evidence ${evCls}">${esc(strength)}</span></td>
        <td class="num">${fmtNum(r.weightMultiplier, 2)}</td>
        <td class="num ${clsOf(r.realizedPnl)}">${fmtSignedMoney(r.realizedPnl, 0)}</td>
      </tr>`;
    }).join('') : '<tr><td colspan="9" class="empty">暂无规则样本</td></tr>';
  }
  function renderRiskBreakdown(roles) {
    const el = $('#risk-body');
    if (!el) { return; }
    const families = roles.families || [];
    const signed = roles.signedBook || {};
    const head = `<div class="research-meta" style="margin-bottom:8px">
      <span>角色 ${fmtNum(roles.summary?.count)}</span>
      <span>多头敞口 ${fmtPct(signed.longGross, 1)}</span>
      <span>空头敞口 ${fmtPct(signed.shortGross, 1)}</span>
      ${signed.reason ? `<span>${esc(signed.reason)}</span>` : ''}
    </div>`;
    if (!families.length) { el.innerHTML = head + '<p class="foot">暂无家族风险分解</p>'; return; }
    el.innerHTML = head + families.map((f) => `<div class="risk-row">
      <span class="risk-name">${esc(f.label || f.family)}</span>
      <span>${fmtPct(f.riskShare, 1)}</span>
      <div class="risk-metrics">
        <span>标的 ${fmtNum(f.names)}</span>
        <span>多 ${fmtNum(f.longs)} / 空 ${fmtNum(f.shorts)}</span>
        <span>Beta ${fmtNum(f.betaToMarket, 3)}</span>
        <span>年化波动 ${fmtPct(f.annualisedVol, 1)}</span>
        <span>已实现均值 ${fmtPct(f.realised?.meanReturn, 2, true)} ± ${fmtNum(f.realised?.standardError, 4)}</span>
      </div>
      <div class="risk-bar"><div style="width:${Math.max(0, Math.min(100, (Number(f.riskShare) || 0) * 100))}%"></div></div>
    </div>`).join('');
  }

  async function bootstrap() {
    initInteractions();
    startClock();
    const result = await fetchApi();
    if (result.state === 'live') {
      applyData(result.data, 'live'); setConnection('live'); connectStream(); startPolling(); return;
    }
    if (result.state === 'waiting') { setConnection('waiting'); renderWaiting(); startWaitingLoop(); return; }
    const staticData = await loadStaticSnapshot();
    if (staticData) { applyData(staticData, 'snapshot'); setConnection('snapshot'); }
    else { setConnection('offline'); renderWaiting(); }
  }

  void bootstrap();
})();
