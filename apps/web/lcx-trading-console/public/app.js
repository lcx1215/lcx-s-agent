(function () {
  const $ = (sel) => document.querySelector(sel);
  const API = '/api/v1/public/snapshot';

  let current = null;
  let lastRenderedId = null;
  let lastPublishedAt = null;
  let pollTimer = null;
  let waitTimer = null;
  let eventSource = null;

  /* ---------- 格式化 ---------- */

  const fmtMoney = (v, digits = 2) =>
    v == null ? '—' : '$' + Number(v).toLocaleString('en-US', {
      minimumFractionDigits: digits, maximumFractionDigits: digits
    });

  const fmtSignedMoney = (v, digits = 2) => {
    if (v == null) { return '—'; }
    const sign = v > 0 ? '+' : v < 0 ? '-' : '';
    return sign + '$' + Math.abs(v).toLocaleString('en-US', {
      minimumFractionDigits: digits, maximumFractionDigits: digits
    });
  };

  const fmtPct = (v, digits = 1, signed = false) => {
    if (v == null) { return '—'; }
    const n = v * 100;
    const sign = signed && n > 0 ? '+' : '';
    return sign + n.toFixed(digits) + '%';
  };

  const fmtNum = (v, digits = 0) =>
    v == null ? '—' : Number(v).toLocaleString('en-US', {
      minimumFractionDigits: 0, maximumFractionDigits: digits
    });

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

  /* ---------- 中文标签 ---------- */

  const modeLabel = (m) => ({ day: '日间', night: '夜间' }[m] || '自动');

  const runStatusLabel = (s) => ({
    succeeded: '成功', failed: '失败', timed_out: '超时', not_run: '未运行'
  }[s] || '未知');

  const runStatusClass = (s) => ({
    succeeded: 'pill-ok', failed: 'pill-fail', timed_out: 'pill-warn', not_run: 'pill-idle'
  }[s] || 'pill-idle');

  const outcomeLabel = (o) => ({
    maintenance: '维护', settlement: '结算', failed_or_unknown: '执行失败',
    blocked_or_partial: '部分执行', venue_unavailable: '交易通道不可用', not_run: '未运行'
  }[o] || '');

  const blockLabel = (b) => ({
    venue_unavailable_execution_skipped: '交易通道不可用，已跳过执行',
    research_plan_not_accepted: '研究计划未通过'
  }[b] || '');

  const reconInfo = (recon) => {
    if (recon.status === 'clear') {
      return { label: '正常', note: '无未解释差异', cls: 'good' };
    }
    if (recon.status === 'blocked') {
      const reason = recon.reason === 'cash_difference'
        ? '现金差异，暂停新开仓'
        : recon.reason === 'position_difference'
          ? '持仓差异，暂停新开仓'
          : '存在未解释差异，暂停新开仓';
      return { label: '需处理', note: reason, cls: 'bad' };
    }
    if (recon.status === 'pending') {
      return { label: '等待对账', note: '本轮尚未完成', cls: '' };
    }
    return { label: '暂无记录', note: '', cls: '' };
  };

  const esc = (s) => String(s == null ? '—' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  /* ---------- 连接状态 ---------- */

  const CONNECTION = {
    live: { label: '实时', cls: 'conn-live', banner: null },
    reconnecting: {
      label: '重连中', cls: 'conn-warn',
      banner: '实时连接中断，正在自动重连；当前显示最后一次有效数据。'
    },
    waiting: {
      label: '等待数据', cls: 'conn-wait',
      banner: '服务已启动，等待本地系统推送第一份数据。'
    },
    snapshot: {
      label: '静态快照', cls: 'conn-warn',
      banner: '当前显示的是静态快照，不是实时数据。'
    },
    offline: {
      label: '离线', cls: 'conn-bad',
      banner: '实时数据暂不可用，请稍后重试。'
    }
  };

  function setConnection(state) {
    const meta = CONNECTION[state] || CONNECTION.snapshot;
    const badge = $('#live-state');
    if (badge) {
      badge.textContent = meta.label;
      badge.className = `live-badge ${meta.cls}`;
    }
    const banner = $('#connection-banner');
    if (banner) {
      if (meta.banner) {
        banner.hidden = false;
        banner.textContent = meta.banner;
        banner.className = `connection-banner ${meta.cls}`;
      } else {
        banner.hidden = true;
        banner.textContent = '';
        banner.className = 'connection-banner';
      }
    }
  }

  function startClock() {
    setInterval(() => {
      const el = $('#last-updated');
      if (!el) { return; }
      if (!lastPublishedAt) {
        el.textContent = '—';
        return;
      }
      const seconds = Math.max(0, Math.round((Date.now() - Date.parse(lastPublishedAt)) / 1000));
      if (seconds < 5) { el.textContent = '刚刚更新'; }
      else if (seconds < 60) { el.textContent = `更新于 ${seconds} 秒前`; }
      else if (seconds < 3600) { el.textContent = `更新于 ${Math.floor(seconds / 60)} 分钟前`; }
      else { el.textContent = `更新于 ${Math.floor(seconds / 3600)} 小时前`; }
      el.title = fmtFullDateTime(lastPublishedAt);
    }, 1000);
  }

  /* ---------- 数据流 ---------- */

  async function fetchApi() {
    try {
      const res = await fetch(API, { cache: 'no-store' });
      if (res.ok) { return { state: 'live', data: await res.json() }; }
      if (res.status === 503) { return { state: 'waiting' }; }
      return { state: 'fallback' };
    } catch {
      return { state: 'unreachable' };
    }
  }

  async function loadStaticSnapshot() {
    try {
      const res = await fetch('data.json', { cache: 'no-store' });
      if (res.ok) { return await res.json(); }
    } catch {
      // ignore
    }
    return null;
  }

  function applyData(data, source) {
    if (!data || !data.schemaVersion) { return; }
    lastPublishedAt = data.publishedAt || data.meta?.generatedAt || lastPublishedAt;
    if (data.snapshotId && data.snapshotId === lastRenderedId) { return; }
    lastRenderedId = data.snapshotId || null;
    current = data;
    renderAll(data);
    if (source === 'live') { setConnection('live'); }
  }

  function renderWaiting() {
    if (current) { return; }
    const equity = $('#equity-value');
    if (equity) { equity.textContent = '—'; }
    const delta = $('#equity-delta');
    if (delta) { delta.textContent = '等待第一份数据'; }
    const headline = $('#status-headline');
    if (headline) { headline.textContent = '等待实时数据'; }
    const note = $('#status-note');
    if (note) { note.textContent = '本地系统尚未完成首次推送。'; }
    const list = $('#status-list');
    if (list) { list.innerHTML = ''; }
    const chart = $('#equity-chart');
    if (chart) { chart.innerHTML = '<p class="chart-empty">暂无权益数据</p>'; }
  }

  function connectStream() {
    if (eventSource || typeof EventSource === 'undefined') { return; }
    try {
      eventSource = new EventSource('/api/v1/public/stream');
      eventSource.addEventListener('state', (event) => {
        try {
          const state = JSON.parse(event.data);
          setConnection(state.status === 'live' ? 'live' : 'waiting');
        } catch {
          // ignore malformed state
        }
      });
      eventSource.addEventListener('snapshot', (event) => {
        try {
          applyData(JSON.parse(event.data), 'live');
          setConnection('live');
        } catch {
          // ignore malformed snapshot
        }
      });
      eventSource.addEventListener('open', () => setConnection('live'));
      eventSource.addEventListener('error', () => {
        if (current) { setConnection('reconnecting'); }
        else { setConnection('waiting'); }
      });
    } catch {
      setConnection('reconnecting');
    }
  }

  function startPolling() {
    if (pollTimer) { return; }
    pollTimer = setInterval(async () => {
      const result = await fetchApi();
      if (result.state === 'live') {
        applyData(result.data, 'live');
        setConnection('live');
      } else if (result.state === 'waiting') {
        if (current) { setConnection('reconnecting'); }
        else { setConnection('waiting'); }
      } else if (current) {
        setConnection('reconnecting');
      }
    }, 10000);
  }

  function startWaitingLoop() {
    if (waitTimer) { return; }
    waitTimer = setInterval(async () => {
      const result = await fetchApi();
      if (result.state === 'live') {
        clearInterval(waitTimer);
        waitTimer = null;
        applyData(result.data, 'live');
        setConnection('live');
        connectStream();
        startPolling();
      }
    }, 5000);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !current) { return; }
    void fetchApi().then((result) => {
      if (result.state === 'live') {
        applyData(result.data, 'live');
        setConnection('live');
      }
    });
  });

  async function bootstrap() {
    startClock();
    const result = await fetchApi();
    if (result.state === 'live') {
      applyData(result.data, 'live');
      setConnection('live');
      connectStream();
      startPolling();
      return;
    }
    if (result.state === 'waiting') {
      setConnection('waiting');
      renderWaiting();
      startWaitingLoop();
      return;
    }

    const staticData = await loadStaticSnapshot();
    if (staticData) {
      applyData(staticData, 'snapshot');
      setConnection('snapshot');
    } else {
      setConnection('offline');
    }
  }

  /* ---------- 渲染 ---------- */

  function renderAll(data) {
    const meta = data.meta || {};
    const lastRun = data.status?.lastRun || {};
    const execution = lastRun.execution || {};
    const sources = meta.sources || [];
    const account = data.account || {};
    const positions = data.positions || [];
    const fills = data.fills || [];
    const reconciliation = data.reconciliation || {};
    const performanceData = data.performance || {};
    const activity = data.activity || {};
    const ledgerSource = sources.find((s) => s.key === 'ledger');

    /* 账户权益 */
    const equity = data.status?.equity ?? account.equity;
    const baseline = data.status?.baseline;
    const pnl = performanceData.totalPnl ?? (equity != null && baseline != null ? equity - baseline : null);
    const returnPct = performanceData.totalReturnPct ?? (pnl != null && baseline ? pnl / baseline : null);

    const eqEl = $('#equity-value');
    if (eqEl) {
      eqEl.setAttribute('aria-label', fmtMoney(equity));
      if (equity == null) {
        eqEl.textContent = '—';
      } else {
        const intPart = Math.floor(equity);
        const cents = Math.round((equity - intPart) * 100).toString().padStart(2, '0');
        eqEl.innerHTML = `$${intPart.toLocaleString('en-US')}<span class="cents">.${cents}</span>`;
      }
    }

    const deltaEl = $('#equity-delta');
    if (deltaEl) {
      const cls = pnl > 0 ? 'pos' : pnl < 0 ? 'neg' : '';
      deltaEl.innerHTML =
        `<span class="${cls}">累计 ${fmtSignedMoney(pnl)}（${fmtPct(returnPct, 2, true)}）</span>` +
        `<span class="dim">初始资金 ${fmtMoney(baseline, 0)}</span>`;
    }

    const asofEl = $('#equity-asof');
    if (asofEl) {
      const asOf = data.status?.equityAsOf || performanceData.asOf;
      asofEl.textContent = asOf ? `更新于 ${fmtDateTime(asOf)}` : '—';
    }

    const statDrawdown = $('#stat-drawdown');
    if (statDrawdown) { statDrawdown.textContent = fmtPct(performanceData.maxDrawdownPct, 2); }
    const statCash = $('#stat-cash');
    if (statCash) { statCash.textContent = fmtMoney(account.cash); }
    const statExposure = $('#stat-exposure');
    if (statExposure) { statExposure.textContent = fmtMoney(account.grossExposure); }
    const statFills = $('#stat-fills');
    if (statFills) { statFills.textContent = `${fmtNum(activity.fills7d)} 笔`; }

    renderEquityChart($('#equity-chart'), data.equityHistory || [], baseline, data.status?.baselineAsOf);

    /* 当前持仓 */
    const positionsAsOf = $('#positions-asof');
    if (positionsAsOf) {
      positionsAsOf.textContent = ledgerSource ? `账本 ${fmtDateTime(ledgerSource.asOf)}` : '—';
    }

    const positionsBody = $('#positions-table tbody');
    if (positionsBody) {
      positionsBody.innerHTML = positions.length
        ? positions.map((p) => {
            const marketValue = p.marketValue ?? (p.markPrice != null ? p.markPrice * p.quantity : null);
            const unrealized = p.averageCost != null && p.markPrice != null
              ? (p.markPrice - p.averageCost) * p.quantity
              : null;
            const pnlCls = unrealized > 0 ? 'pos' : unrealized < 0 ? 'neg' : '';
            return `<tr>
              <td><span class="sym">${esc(p.instrument)}</span></td>
              <td class="${p.side === 'short' ? 'neg' : 'pos'}">${p.side === 'short' ? '空' : '多'}</td>
              <td class="num">${fmtNum(p.quantity)}</td>
              <td class="num">${fmtMoney(p.averageCost)}</td>
              <td class="num">${fmtMoney(p.markPrice)}</td>
              <td class="num">${marketValue != null ? fmtMoney(marketValue) : '—'}</td>
              <td class="num ${pnlCls}">${unrealized != null ? fmtSignedMoney(unrealized) : '—'}</td>
            </tr>`;
          }).join('')
        : '<tr><td colspan="7" class="empty">暂无持仓</td></tr>';
    }

    const positionsFoot = $('#positions-foot');
    if (positionsFoot) {
      positionsFoot.textContent = positions.length
        ? `共 ${positions.length} 个持仓 · 账本时间 ${fmtDateTime(ledgerSource?.asOf)}`
        : '';
    }

    /* 最近成交 */
    const fillsAsOf = $('#fills-asof');
    if (fillsAsOf) {
      fillsAsOf.textContent = fills[0] ? `最新 ${fmtDateTime(fills[0].filledAt)}` : '—';
    }

    const fillsBody = $('#fills-table tbody');
    if (fillsBody) {
      fillsBody.innerHTML = fills.length
        ? fills.map((f) => `<tr>
            <td>${fmtDateTime(f.filledAt)}</td>
            <td><span class="sym">${esc(f.instrument)}</span></td>
            <td class="${f.side === 'buy' ? 'pos' : 'neg'}">${f.side === 'buy' ? '买入' : '卖出'}</td>
            <td class="num">${fmtNum(f.quantity)}</td>
            <td class="num">${fmtMoney(f.price)}</td>
            <td class="num">${fmtMoney(f.notional)}</td>
          </tr>`).join('')
        : '<tr><td colspan="6" class="empty">暂无成交</td></tr>';
    }

    /* 运行状态 */
    const pill = $('#run-pill');
    if (pill) {
      pill.textContent = runStatusLabel(lastRun.status);
      pill.className = `pill ${runStatusClass(lastRun.status)}`;
    }

    const outcomeText = outcomeLabel(execution.outcome) || runStatusLabel(lastRun.status);
    const headlineEl = $('#status-headline');
    if (headlineEl) {
      headlineEl.textContent = `${modeLabel(lastRun.mode)}周期 · ${outcomeText}`;
    }

    const noteEl = $('#status-note');
    if (noteEl) {
      const bits = [];
      if (lastRun.completedAt) { bits.push(`最近完成于 ${fmtDateTime(lastRun.completedAt)}`); }
      if (lastRun.durationMs) { bits.push(`耗时约 ${fmtDuration(lastRun.durationMs)}`); }
      const blocked = blockLabel(execution.blockReason);
      if (blocked) { bits.push(blocked); }
      noteEl.textContent = bits.length ? `${bits.join('，')}。` : '暂无运行记录。';
    }

    const recon = reconInfo(reconciliation);
    const statusList = $('#status-list');
    if (statusList) {
      const rows = [
        ['最近运行', `${modeLabel(lastRun.mode)} · ${runStatusLabel(lastRun.status)}`, ''],
        ['资金对账', recon.note ? `${recon.label}（${recon.note}）` : recon.label, recon.cls],
        ['累计周期', `${fmtNum(activity.runsTotal)} 次`, ''],
        ['近 7 日周期', `${fmtNum(activity.runs7d)} 次（成功 ${fmtNum(activity.success7d)} 次）`, ''],
        ['近 7 日下单', `${fmtNum(activity.placements7d)} 笔（意向 ${fmtNum(activity.intents7d)}，拒绝 ${fmtNum(activity.refused7d)}）`, ''],
        ['当前持仓', `${positions.length} 个`, '']
      ];
      statusList.innerHTML = rows.map(([k, v, cls]) =>
        `<div><dt>${esc(k)}</dt><dd class="${cls}">${esc(v)}</dd></div>`).join('');
    }
  }

  /* ---------- 权益曲线 ---------- */

  function renderEquityChart(el, history, baselineValue, baselineAsOf) {
    if (!el) { return; }
    const points = [];
    if (baselineValue != null && baselineAsOf) {
      points.push({ at: baselineAsOf, value: baselineValue, anchor: true });
    }
    (history || []).forEach((h) => points.push({ at: h.at || h.date, value: h.equity, anchor: false }));
    points.sort((a, b) => new Date(a.at) - new Date(b.at));
    if (points.length === 0) {
      el.innerHTML = '<p class="chart-empty">暂无权益数据</p>';
      return;
    }

    const width = Math.max(el.clientWidth || 640, 320);
    const height = 240;
    const margin = { l: 56, r: 20, t: 22, b: 30 };
    const innerWidth = width - margin.l - margin.r;
    const innerHeight = height - margin.t - margin.b;

    const times = points.map((p) => new Date(p.at).getTime());
    const t0 = Math.min(...times);
    const t1 = Math.max(...times);
    const span = Math.max(t1 - t0, 1);
    const x = (t) => margin.l + ((t - t0) / span) * innerWidth;

    const values = points.map((p) => p.value);
    const rawMin = Math.min(...values);
    const rawMax = Math.max(...values);
    const padding = Math.max((rawMax - rawMin) * 0.25, 500);
    const yMin = rawMin - padding;
    const yMax = rawMax + padding;
    const y = (v) => margin.t + (1 - (v - yMin) / (yMax - yMin)) * innerHeight;

    let grid = '';
    for (let i = 0; i <= 3; i += 1) {
      const v = yMin + ((yMax - yMin) * i) / 3;
      const gy = y(v);
      grid += `<line x1="${margin.l}" y1="${gy.toFixed(1)}" x2="${width - margin.r}" y2="${gy.toFixed(1)}" stroke="#ece8df" stroke-width="1"/>`;
      grid += `<text x="${margin.l - 10}" y="${(gy + 4).toFixed(1)}" text-anchor="end" fill="#8a8578" font-size="12.5">${compactMoney(v)}</text>`;
    }

    const linePath = points.map((p, i) =>
      `${i === 0 ? 'M' : 'L'}${x(times[i]).toFixed(2)},${y(p.value).toFixed(2)}`).join(' ');
    const lastX = x(times[times.length - 1]);
    const firstX = x(times[0]);
    const bottom = margin.t + innerHeight;
    const areaPath = `${linePath} L${lastX.toFixed(2)},${bottom.toFixed(2)} L${firstX.toFixed(2)},${bottom.toFixed(2)} Z`;

    const baseY = baselineValue != null && baselineValue >= yMin && baselineValue <= yMax
      ? y(baselineValue)
      : null;
    const baselineLine = baseY != null
      ? `<line x1="${margin.l}" y1="${baseY.toFixed(1)}" x2="${width - margin.r}" y2="${baseY.toFixed(1)}" stroke="#c9c3b6" stroke-width="1" stroke-dasharray="4 5"/>`
      : '';

    const showAllDots = points.length <= 40;
    const dots = points.map((p, i) => {
      const isLast = i === points.length - 1;
      if (!showAllDots && !isLast) { return ''; }
      const cx = x(times[i]).toFixed(1);
      const cy = y(p.value).toFixed(1);
      if (p.anchor) {
        return `<circle cx="${cx}" cy="${cy}" r="3" fill="#ffffff" stroke="#c9c3b6" stroke-width="1.5"/>`;
      }
      return `<circle cx="${cx}" cy="${cy}" r="${isLast ? 4.5 : 3}" fill="${isLast ? '#1c7a4d' : '#ffffff'}" stroke="#1c7a4d" stroke-width="1.8"/>`;
    }).join('');

    const last = points[points.length - 1];
    const lastY = y(last.value);
    const valueTag = `<text x="${(lastX - 8).toFixed(1)}" y="${(lastY - 12).toFixed(1)}" text-anchor="end" fill="#1b1a17" font-size="13" font-weight="600">${compactMoney(last.value)}</text>`;

    const labelCount = Math.min(5, points.length);
    const labelIdx = new Set();
    for (let i = 0; i < labelCount; i += 1) {
      labelIdx.add(Math.round((i * (points.length - 1)) / Math.max(1, labelCount - 1)));
    }
    const labels = [...labelIdx].toSorted((a, b) => a - b).map((i) => {
      const cx = x(times[i]);
      const anchor = i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle';
      return `<text x="${cx.toFixed(1)}" y="${height - 8}" text-anchor="${anchor}" fill="#8a8578" font-size="12.5">${fmtShortDate(points[i].at)}</text>`;
    }).join('');

    el.innerHTML = `
      <svg viewBox="0 0 ${width} ${height}" width="100%" height="100%" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
        ${grid}
        <path d="${areaPath}" fill="rgba(28, 122, 77, 0.07)" stroke="none"/>
        ${baselineLine}
        <path d="${linePath}" fill="none" stroke="#1c7a4d" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>
        ${dots}
        ${valueTag}
        ${labels}
      </svg>`;
  }

  function compactMoney(v) {
    const abs = Math.abs(v);
    if (abs >= 1000000) { return '$' + (v / 1000000).toFixed(2) + 'M'; }
    if (abs >= 1000) { return '$' + (v / 1000).toFixed(1) + 'K'; }
    return '$' + Math.round(v);
  }

  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!current) { return; }
      renderEquityChart(
        $('#equity-chart'),
        current.equityHistory || [],
        current.status?.baseline,
        current.status?.baselineAsOf
      );
    }, 160);
  });

  void bootstrap();
})();
