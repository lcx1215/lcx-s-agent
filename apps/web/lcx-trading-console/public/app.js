(function () {
  const $ = (sel) => document.querySelector(sel);
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const API = '/api/v1/public/snapshot';

  let current = null;
  let lastRenderedId = null;
  let lastPublishedAt = null;
  let connection = 'snapshot';
  let pollTimer = null;
  let waitTimer = null;
  let eventSource = null;

  /* ---------- formatters ---------- */

  const fmtMoney = (v, digits = 2) =>
    v == null ? '—' : '$' + Number(v).toLocaleString('en-US', {
      minimumFractionDigits: digits, maximumFractionDigits: digits
    });

  const fmtSignedMoney = (v) => {
    if (v == null) {return '—';}
    const sign = v > 0 ? '+' : v < 0 ? '−' : '';
    return sign + '$' + Math.abs(v).toLocaleString('en-US', {
      minimumFractionDigits: 2, maximumFractionDigits: 2
    });
  };

  const fmtPct = (v, digits = 1, signed = false) => {
    if (v == null) {return '—';}
    const n = v * 100;
    const sign = signed && n > 0 ? '+' : '';
    return sign + n.toFixed(digits) + '%';
  };

  const fmtNum = (v) => v == null ? '—' : Number(v).toLocaleString('en-US');

  const dtf = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  });

  const fmtDateTime = (iso) => {
    if (!iso) {return '—';}
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) {return '—';}
    return dtf.format(d).replace(/\//g, '-') + ' UTC+8';
  };

  const fmtShortDate = (iso) => {
    if (!iso) {return '—';}
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) {return String(iso).slice(5, 10);}
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit'
    }).format(d).replace(/\//g, '-');
  };

  const fmtClock = (iso) => {
    if (!iso) {return '—';}
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) {return '—';}
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).format(d);
  };

  const fmtDuration = (ms) => {
    if (!ms) {return '—';}
    const h = Math.floor(ms / 3600000);
    const m = Math.round((ms % 3600000) / 60000);
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  };

  const modeLabel = (m) => m === 'day' ? '日间' : m === 'night' ? '夜间' : (m || '—');
  const statusMeta = (s) => ({
    succeeded: { label: 'OK', cls: 'pill-ok' },
    failed: { label: 'FAIL', cls: 'pill-fail' },
    timed_out: { label: 'TIMEOUT', cls: 'pill-warn' },
    not_run: { label: 'IDLE', cls: 'pill-idle' }
  }[s] || { label: String(s || '—').toUpperCase(), cls: 'pill-idle' });

  const outcomeLabel = (o) => ({
    maintenance: '维护',
    settlement: '结算',
    failed_or_unknown: '失败/未知',
    blocked_or_partial: '阻塞/部分',
    venue_unavailable: '通道不可用',
    not_run: '未运行'
  }[o] || (o || '—'));

  const blockLabel = (b) => ({
    venue_unavailable_execution_skipped: '交易通道不可用 · 执行跳过',
    research_plan_not_accepted: '研究计划未通过'
  }[b] || (b || '—'));

  const researchLabel = (r) => ({
    timed_out: '超时', failed: '失败', succeeded: '完成'
  }[r] || (r || '—'));

  const regimeLabel = (r) => ({
    lowest: '低波动', mid: '中波动', highest: '高波动'
  }[r] || (r || '—'));

  const STANCE_LABELS = {
    long: '多头', short: '空头', hedge: '对冲', watch: '观察',
    exit: '退出中', unmanaged: '未纳入策略'
  };
  const roleLabel = (p) => {
    if (!p || !p.role) {return p?.familyLabel ? p.familyLabel : '—';}
    const stance = String(p.role).split('_').pop();
    const stanceLabel = STANCE_LABELS[stance] || stance;
    return p.familyLabel ? `${p.familyLabel}·${stanceLabel}` : stanceLabel;
  };
  const verdictLabel = (v) => ({
    unproven_disagreement: '分歧未获采信', adopted: '已采纳', overruled: '被否决'
  }[v] || (v || '—'));

  const formLabel = (f) => ({
    intraday_opening_range_breakdown: 'ORB 做空',
    intraday_opening_range_breakout: 'ORB 突破',
    cross_asset_trend: '跨资产趋势'
  }[f] || (f || '—'));

  const esc = (s) => String(s == null ? '—' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  /* ---------- connection ---------- */

  const CONNECTION = {
    live: { label: '实时', code: 'LIVE', banner: null, cls: 'conn-live' },
    reconnecting: {
      label: '重连中',
      code: 'RETRY',
      banner: '实时通道重连中，已启用轮询兜底；当前展示最后一次有效快照。',
      cls: 'conn-warn'
    },
    waiting: {
      label: '等待数据',
      code: 'WAIT',
      banner: '认证后端已上线，等待本地系统推送第一份签名快照。',
      cls: 'conn-wait'
    },
    snapshot: {
      label: '快照',
      code: 'SNAP',
      banner: '当前为部署时的静态快照，非实时数据。',
      cls: 'conn-warn'
    },
    offline: {
      label: '离线',
      code: 'DOWN',
      banner: '实时与快照数据均不可用。',
      cls: 'conn-bad'
    }
  };

  function setConnection(state) {
    const meta = CONNECTION[state] || CONNECTION.snapshot;
    const label = $('#connection-label');
    const liveState = $('#live-state');
    if (label) {label.textContent = meta.label;}
    if (liveState) {
      liveState.textContent = meta.label;
      liveState.className = meta.cls;
    }
    const telemetrySse = $('#telemetry-sse');
    if (telemetrySse) {telemetrySse.textContent = meta.code;}
    const pipeApi = $('#pipe-api');
    if (pipeApi) {pipeApi.textContent = meta.code;}
    const banner = $('#connection-banner');
    if (banner) {
      if (meta.banner) {
        banner.hidden = false;
        banner.textContent = meta.banner;
        banner.className = `connection-banner ${meta.cls}`;
      } else {
        banner.hidden = true;
        banner.textContent = '';
      }
    }
  }

  function startClock() {
    setInterval(() => {
      const el = $('#last-updated');
      if (!el) {return;}
      if (!lastPublishedAt) {
        el.textContent = '—';
        const emptyAge = $('#telemetry-age');
        if (emptyAge) {emptyAge.textContent = '—';}
        return;
      }
      const seconds = Math.max(0, Math.round((Date.now() - Date.parse(lastPublishedAt)) / 1000));
      const ageEl = $('#telemetry-age');
      if (ageEl) {ageEl.textContent = `${seconds}s`;}
      if (seconds < 5) {el.textContent = '刚刚更新';}
      else if (seconds < 60) {el.textContent = `更新于 ${seconds} 秒前`;}
      else if (seconds < 3600) {el.textContent = `更新于 ${Math.floor(seconds / 60)} 分钟前`;}
      else {el.textContent = `更新于 ${Math.floor(seconds / 3600)} 小时前`;}
      el.title = fmtDateTime(lastPublishedAt);
    }, 1000);
  }

  /* ---------- data flow ---------- */

  async function fetchApi() {
    try {
      const res = await fetch(API, { cache: 'no-store' });
      if (res.ok) {return { state: 'live', data: await res.json() };}
      if (res.status === 503) {return { state: 'waiting' };}
      return { state: 'fallback' };
    } catch {
      return { state: 'unreachable' };
    }
  }

  async function loadStaticSnapshot() {
    try {
      const res = await fetch('data.json', { cache: 'no-store' });
      if (res.ok) {return await res.json();}
    } catch {
      // ignore
    }
    return null;
  }

  function applyData(data, source) {
    if (!data || !data.schemaVersion) {return;}
    lastPublishedAt = data.publishedAt || data.meta?.generatedAt || lastPublishedAt;
    if (data.snapshotId && data.snapshotId === lastRenderedId) {return;}
    lastRenderedId = data.snapshotId || null;
    current = data;
    renderAll(data, { animate: false });
    const telemetry = document.querySelector('.telemetry');
    if (telemetry) {
      telemetry.classList.remove('is-fresh');
      void telemetry.offsetWidth;
      telemetry.classList.add('is-fresh');
      setTimeout(() => telemetry.classList.remove('is-fresh'), 900);
    }
    if (source === 'live') {setConnection('live');}
  }

  function renderWaiting() {
    if (current) {return;}
    $('#equity-value').textContent = '—';
    $('#equity-delta').textContent = '等待第一份签名快照';
    $('#status-headline').textContent = '等待实时数据';
    $('#status-note').textContent = '认证后端已启动，本地系统尚未完成首次签名推送。';
    $('#kpis').innerHTML = '';
  }

  function connectStream() {
    if (eventSource || typeof EventSource === 'undefined') {return;}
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
        if (current) {setConnection('reconnecting');}
        else {setConnection('waiting');}
      });
    } catch {
      setConnection('reconnecting');
    }
  }

  function startPolling() {
    if (pollTimer) {return;}
    pollTimer = setInterval(async () => {
      const result = await fetchApi();
      if (result.state === 'live') {
        applyData(result.data, 'live');
        setConnection('live');
      } else if (result.state === 'waiting') {
        if (current) {setConnection('reconnecting');}
        else {setConnection('waiting');}
      } else if (current) {
        setConnection('reconnecting');
      }
    }, 10000);
  }

  function startWaitingLoop() {
    if (waitTimer) {return;}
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
    if (document.visibilityState !== 'visible' || !current) {return;}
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

  /* ---------- render ---------- */

  function renderAll(data, { animate = false } = {}) {
    const meta = data.meta || {};
    const lastRun = data.status?.lastRun || {};
    const execution = lastRun.execution || {};
    const scheduler = data.status?.scheduler || {};
    const strategyRules = data.strategy?.rules || data.rules || [];
    const alpha = data.alpha || deriveAlpha(data.market);
    const sources = (meta.sources || []).map((s) => ({
      key: s.key,
      label: s.label || s.name || s.key || '—',
      asOf: s.asOf
    }));
    const account = data.account || {};
    const positions = data.positions || [];
    const fills = data.fills || [];
    const reconciliation = data.reconciliation || {};
    const performanceData = data.performance || {};
    const activity = data.activity || {};
    const research = data.research || null;
    const ledgerSource = sources.find((s) => s.key === 'ledger');
    const pnlSource = sources.find((s) => s.key === 'pnl');
    const recLabel = reconciliation.status === 'blocked'
      ? 'BLOCKED'
      : reconciliation.status === 'clear'
        ? 'CLEAR'
        : reconciliation.status === 'pending'
          ? 'PENDING'
          : 'N/A';
    const recSub = reconciliation.status === 'blocked'
      ? (reconciliation.reason === 'cash_difference'
          ? '现金差异 · 新开仓暂停'
          : '持仓差异 · 新开仓暂停')
      : reconciliation.status === 'clear'
        ? '无未解释差异'
        : reconciliation.status === 'pending'
          ? '等待对账'
          : '无账本观测';

    const connCode = (CONNECTION[connection] || CONNECTION.snapshot).code;
    const telemetrySnapshot = $('#telemetry-snapshot');
    if (telemetrySnapshot) {telemetrySnapshot.textContent = data.snapshotId ? data.snapshotId.slice(0, 8) : '—';}
    const telemetrySse = $('#telemetry-sse');
    if (telemetrySse) {telemetrySse.textContent = connCode;}
    const telemetryRun = $('#telemetry-run');
    if (telemetryRun) {telemetryRun.textContent = `${String(lastRun.mode || 'RUN').toUpperCase()}-${String(lastRun.status || 'UNKNOWN').toUpperCase()}`;}
    const telemetryRecon = $('#telemetry-recon');
    if (telemetryRecon) {telemetryRecon.textContent = recLabel;}
    const pipeLedger = $('#pipe-ledger');
    if (pipeLedger) {pipeLedger.textContent = `${fmtClock(ledgerSource?.asOf)} CST`;}
    const pipeProjection = $('#pipe-projection');
    if (pipeProjection) {pipeProjection.textContent = `${fmtClock(meta.generatedAt)} CST`;}
    const pipePush = $('#pipe-push');
    if (pipePush) {pipePush.textContent = `${fmtClock(data.publishedAt)} CST`;}
    const pipeApi = $('#pipe-api');
    if (pipeApi) {pipeApi.textContent = connCode;}

    const snapTime = $('#snap-time');
    if (snapTime) {snapTime.textContent = fmtDateTime(meta.generatedAt);}
    const mastheadDate = $('#masthead-date');
    if (mastheadDate) {mastheadDate.textContent = fmtDateTime(meta.generatedAt);}
    const mode = meta.mode === 'live' ? '实盘' : meta.mode === 'paper' ? '模拟盘' : '只读';
    $('#mode-label').textContent = mode;

    const st = statusMeta(lastRun.status);
    const tickerStatus = $('#ticker-status');
    const runCode = `${String(lastRun.mode || 'RUN').toUpperCase()}-${String(lastRun.status || 'UNKNOWN').toUpperCase()}`;
    tickerStatus.className = `ticker-status${lastRun.ok ? ' is-ok' : ''}`;
    tickerStatus.innerHTML = `<i class="dot ${lastRun.ok ? 'ok' : ''}"></i> RUN / ${esc(runCode)}`;
    tickerStatus.title = `${modeLabel(lastRun.mode)} · ${fmtDateTime(lastRun.completedAt)}`;

    /* equity */
    const equity = data.status?.equity;
    const baseline = data.status?.baseline;
    const delta = equity != null && baseline != null ? equity - baseline : null;
    const deltaPct = delta != null && baseline ? delta / baseline : null;
    const eqEl = $('#equity-value');
    eqEl.setAttribute('aria-label', fmtMoney(equity));

    if (equity == null) {
      eqEl.textContent = '—';
    } else if (reduced || !animate) {
      const intPart = Math.floor(equity);
      const cents = Math.round((equity - intPart) * 100).toString().padStart(2, '0');
      eqEl.innerHTML = `$${intPart.toLocaleString('en-US')}<span class="cents">.${cents}</span>`;
    } else {
      const intPart = Math.floor(equity);
      const cents = Math.round((equity - intPart) * 100).toString().padStart(2, '0');
      const start = performance.now();
      const duration = 1100;
      const step = (now) => {
        const t = Math.min(1, (now - start) / duration);
        const eased = 1 - Math.pow(1 - t, 3);
        const value = Math.round(equity * eased);
        const c = t >= 1 ? cents : '00';
        eqEl.innerHTML = `$${value.toLocaleString('en-US')}<span class="cents">.${c}</span>`;
        if (t < 1) {requestAnimationFrame(step);}
      };
      requestAnimationFrame(step);
    }

    $('#equity-asof').textContent = '更新于 ' + fmtDateTime(data.status?.equityAsOf);
    $('#equity-delta').innerHTML =
      `<span class="${delta < 0 ? 'neg' : 'pos'}">${fmtSignedMoney(delta)}</span>` +
      `<span class="${deltaPct < 0 ? 'neg' : 'pos'}">${fmtPct(deltaPct, 2, true)}</span>` +
      `<span class="dim">vs 初始基准 ${fmtMoney(baseline, 0)} · ${fmtShortDate(data.status?.baselineAsOf)}</span>`;

    renderEquityChart($('#equity-chart'), data.equityHistory || [], baseline, data.status?.baselineAsOf, animate);

    /* status */
    const headline = `${String(lastRun.mode || 'RUN').toUpperCase()} / ${String(execution.outcome || lastRun.status || 'UNKNOWN').toUpperCase()}`;
    $('#status-headline').textContent = headline;
    $('#run-pill').textContent = `RUN / ${String(lastRun.status || 'UNKNOWN').toUpperCase()}`;
    $('#run-pill').className = 'pill ' + st.cls;

    const noteBits = [];
    if (execution.blockReason) {noteBits.push(blockLabel(execution.blockReason));}
    if (lastRun.research) {noteBits.push('研究任务' + researchLabel(lastRun.research));}
    noteBits.push('持仓维护与行情记账继续运行');
    $('#status-note').textContent = noteBits.join('；') + '。';

    const statusRows = [
      ['周期', `${modeLabel(lastRun.mode)} · ${fmtDateTime(lastRun.completedAt)}`],
      ['耗时', fmtDuration(lastRun.durationMs)],
      ['研究', researchLabel(lastRun.research)],
      ['下单', execution.placementEnabled ? '已启用' : '未启用'],
      ['资金对账', reconciliation.status === 'blocked' ? `待处理 · ${recSub.replace(' · 新开仓暂停', '')}` : recLabel],
      ['最近成交', fills[0] ? `${fills[0].instrument} ${fills[0].side === 'buy' ? '买' : '卖'} ${fmtNum(fills[0].quantity)} @ ${fmtMoney(fills[0].price)}` : '—'],
      ['阻塞', blockLabel(execution.blockReason)],
      ['最近触发', `日间 ${scheduler.lastFired?.day || '—'} · 夜间 ${scheduler.lastFired?.night || '—'}`],
      ['最近成功', scheduler.lastSucceeded?.day || '—'],
      ['调度状态', `日间 ${statusMeta(scheduler.lastStatus?.day).label} · 夜间 ${statusMeta(scheduler.lastStatus?.night).label}`]
    ];
    $('#status-list').innerHTML = statusRows.map(([k, v]) => {
      const bad = (k === '下单' && v === '未启用') ||
        (k === '资金对账' && String(v).startsWith('待处理'));
      return `<div><dt>${esc(k)}</dt><dd class="${bad ? 'bad' : ''}">${esc(v)}</dd></div>`;
    }).join('');

    /* kpis */
    const kpis = [
      {
        label: '累计收益',
        value: fmtPct(performanceData.totalReturnPct, 2, true),
        cls: (performanceData.totalReturnPct || 0) > 0 ? 'pos' : ((performanceData.totalReturnPct || 0) < 0 ? 'neg' : ''),
        sub: `${fmtSignedMoney(performanceData.totalPnl)} · 最大回撤 ${fmtPct(performanceData.maxDrawdownPct, 2)}`
      },
      {
        label: '当前持仓',
        value: fmtNum(positions.length || (lastRun.positions || []).length),
        cls: '',
        sub: `现金 ${fmtMoney(account.cash, 0)} · 敞口 ${fmtMoney(account.grossExposure, 0)}`
      },
      {
        label: '近 7 日成交',
        value: fmtNum(activity.fills7d),
        cls: '',
        sub: `${activity.placements7d ?? 0} 笔下单 · ${activity.intents7d ?? 0} 意向`
      },
      {
        label: '资金对账',
        value: recLabel,
        cls: reconciliation.status === 'blocked' ? 'neg' : reconciliation.status === 'clear' ? 'pos' : '',
        sub: recSub
      }
    ];
    $('#kpis').innerHTML = kpis.map((k) => `
      <article class="kpi">
        <div class="kpi-label">${esc(k.label)}</div>
        <div class="kpi-value ${k.cls}">${esc(k.value)}</div>
        <div class="kpi-sub">${esc(k.sub)}</div>
      </article>`).join('');

    /* delivery */
    const deliverySource = sources.find((s) => s.key === 'activity');
    const activeRuleCount = strategyRules.filter((r) => r.state === 'active').length;
    const testedRules = strategyRules.filter((r) => (r.sampleSize ?? 0) > 0);
    const testedPnl = testedRules.reduce((sum, r) => sum + (r.realizedPnl ?? 0), 0);
    $('#delivery-asof').textContent = '更新于 ' + fmtDateTime(deliverySource?.asOf);
    const delivery = [
      {
        label: '周期运行',
        value: fmtNum(activity.runsTotal),
        sub: `${activity.runs7d ?? 0} 个 / 7天 · ${activity.success7d ?? 0} 成功`
      },
      {
        label: '真实下单',
        value: fmtNum(activity.placements7d),
        sub: `${activity.intents7d ?? 0} 意向 · ${activity.refused7d ?? 0} 拒绝`
      },
      {
        label: '策略证据',
        value: `${activeRuleCount} / ${strategyRules.length}`,
        sub: `${testedRules.length} 条有样本 · ${fmtSignedMoney(testedPnl)}`
      },
      {
        label: '回测闸门',
        value: research
          ? research.activation === 'benchmark_ahead'
            ? '基准领先'
            : research.activation === 'selection_likely_noise'
              ? '疑似噪声'
              : '规则领先'
          : '—',
        sub: research ? `${research.ruleId} · PBO ${fmtPct(research.pbo, 1)}` : '暂无记录'
      }
    ];
    $('#delivery-grid').innerHTML = delivery.map((item) => `
      <div class="delivery-item">
        <div class="delivery-label">${esc(item.label)}</div>
        <div class="delivery-value">${esc(item.value)}</div>
        <div class="delivery-sub">${esc(item.sub)}</div>
      </div>`).join('');

    /* research */
    const researchPanel = $('#research-panel');
    if (research) {
      researchPanel.hidden = false;
      $('#research-asof').textContent = '记录 ' + fmtDateTime(research.recordedAt);
      const ruleState = strategyRules.find((r) => r.ruleId === research.ruleId)?.state;
      const cells = [
        ['规则', research.ruleId, research.ruleTrialId || ''],
        ['窗口', `${research.fromDate || '—'} — ${research.toDate || '—'}`, `${research.instruments ?? '—'} 个标的 · ${research.trials ?? '—'} 组试验`],
        ['规则 CAGR', fmtPct(research.rule?.cagr, 2), `最大回撤 ${fmtPct(research.rule?.maxDrawdown, 2)}`],
        ['SPY 基准', fmtPct(research.benchmark?.cagr, 2), `最大回撤 ${fmtPct(research.benchmark?.maxDrawdown, 2)}`],
        ['过拟合概率', fmtPct(research.pbo, 1), research.selectionLikelyNoise ? '判定为噪声' : '未判定为噪声'],
        ['结论', research.activation === 'benchmark_ahead' ? '基准领先' : research.activation === 'selection_likely_noise' ? '疑似噪声' : '规则领先', ruleState === 'retired' ? '规则已退役' : '规则仍在册']
      ];
      $('#research-grid').innerHTML = cells.map(([label, value, note]) => `
        <div class="research-cell">
          <div class="research-label">${esc(label)}</div>
          <div class="research-value">${esc(value)}</div>
          <div class="research-note">${esc(note)}</div>
        </div>`).join('');
      $('#research-foot').textContent = research.activation === 'benchmark_ahead'
        ? '规则跑输同市场 SPY 基准，未获得激活依据；回测记录只作证据，不构成收益预测。'
        : '回测记录只作策略激活/退役证据，不构成收益预测。';
    } else {
      researchPanel.hidden = true;
    }

    /* positions */
    if (positions.length > 0) {
      $('#positions-asof').textContent = `账本 ${fmtShortDate(ledgerSource?.asOf)}`;
      $('#positions-table tbody').innerHTML = positions.map((p) => {
        const marketValue = p.marketValue ?? (p.markPrice != null ? p.markPrice * p.quantity : null);
        const unrealized = p.averageCost != null && p.markPrice != null
          ? (p.markPrice - p.averageCost) * p.quantity
          : null;
        return `<tr>
          <td><span class="sym">${esc(p.instrument)}</span></td>
          <td class="${p.side === 'short' ? 'neg' : 'pos'}">${p.side === 'short' ? '空' : '多'}</td>
          <td><span class="sub">${esc(roleLabel(p))}</span></td>
          <td class="num">${fmtNum(p.quantity)}</td>
          <td class="num">${p.averageCost != null ? fmtMoney(p.averageCost) : '—'}</td>
          <td class="num">${p.markPrice != null ? fmtMoney(p.markPrice) : '—'}</td>
          <td class="num">${marketValue != null ? fmtMoney(marketValue, 0) : '—'}</td>
          <td class="num ${unrealized > 0 ? 'pos' : unrealized < 0 ? 'neg' : ''}">${unrealized != null ? fmtSignedMoney(unrealized) : '—'}</td>
        </tr>`;
      }).join('');
      $('#positions-foot').textContent =
        `当前持仓来自券商对账账本（${fmtDateTime(ledgerSource?.asOf)}），共 ${positions.length} 个标的。`;
    } else {
      $('#positions-asof').textContent = `历史账本 ${fmtShortDate(pnlSource?.asOf)}`;
      $('#positions-table tbody').innerHTML = (data.pnl?.rows || []).map((r) => {
        const long = (r.netQty || 0) >= 0;
        return `<tr>
          <td><span class="sym">${esc(r.instrument)}</span></td>
          <td class="${long ? 'pos' : 'neg'}">${long ? '多' : '空'}</td>
          <td class="dim">—</td>
          <td class="num">${fmtNum(Math.abs(r.netQty))}</td>
          <td class="num">—</td>
          <td class="num">—</td>
          <td class="num">${fmtMoney(Math.abs(r.netCash || 0), 0)}</td>
          <td class="num">—</td>
        </tr>`;
      }).join('');
      $('#positions-foot').textContent = '当前数据源为历史账本快照；实时持仓等待券商对账。';
    }

    /* fills */
    $('#fills-asof').textContent = fills[0] ? '最新 ' + fmtDateTime(fills[0].filledAt) : '—';
    $('#fills-table tbody').innerHTML = fills.length
      ? fills.map((f) => `<tr>
          <td>${fmtDateTime(f.filledAt)}</td>
          <td><span class="sym">${esc(f.instrument)}</span></td>
          <td class="${f.side === 'buy' ? 'pos' : 'neg'}">${f.side === 'buy' ? '买' : '卖'}</td>
          <td class="num">${fmtNum(f.quantity)}</td>
          <td class="num">${fmtMoney(f.price)}</td>
          <td class="num">${fmtMoney(f.notional, 0)}</td>
        </tr>`).join('')
      : '<tr><td colspan="6" class="dim">暂无成交</td></tr>';

    /* exposure */
    const roles = data.roles || {};
    const fam = (roles.families || [])[0] || {};
    const byRole = roles.summary?.byRole || {};
    const total = roles.summary?.count || 0;
    $('#roles-asof').textContent = '更新于 ' + fmtDateTime(roles.asOf);
    $('#exposure-net').textContent = fam.net != null ? fmtPct(fam.net, 2) : '—';

    const segment = (n, cls) => total
      ? `<span class="${cls}" style="width:${(n / total * 100).toFixed(2)}%"></span>`
      : '';
    const roleBar = $('#role-bar');
    roleBar.innerHTML =
      segment(byRole.trend_long || 0, 'r-trend') +
      segment(byRole.watch || 0, 'r-watch') +
      segment(byRole.unmanaged || 0, 'r-unmanaged');

    let roleKey = document.querySelector('.role-key');
    if (!roleKey) {
      roleKey = document.createElement('div');
      roleKey.className = 'role-key';
      roleBar.insertAdjacentElement('afterend', roleKey);
    }
    roleKey.innerHTML = `
      <span><i style="background:var(--lime)"></i>趋势多头 ${byRole.trend_long || 0}</span>
      <span><i style="background:var(--amber)"></i>观察 ${byRole.watch || 0}</span>
      <span><i style="background:var(--ink-faint)"></i>未管理 ${byRole.unmanaged || 0}</span>`;

    const roleStats = [
      ['目标仓位', fmtNum(total)],
      ['趋势多头', String(byRole.trend_long || 0)],
      ['观察', String(byRole.watch || 0)],
      ['未管理', String(byRole.unmanaged || 0)],
      ['年化波动', fam.annualisedVol != null ? fmtPct(fam.annualisedVol, 2) : '—'],
      ['市场 Beta', fam.betaToMarket != null ? Number(fam.betaToMarket).toFixed(3) : '—']
    ];
    $('#roles-list').innerHTML = roleStats.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('');

    /* hedge */
    const hedge = roles.hedge || null;
    $('#hedge-asof').textContent = '更新于 ' + fmtDateTime(roles.asOf);
    if (hedge) {
      $('#hedge-headline').textContent = hedge.active ? '对冲已启用' : '对冲未触发';
      const hedgeStats = [
        ['对冲标的', hedge.instrument || '—'],
        ['目标权重', hedge.targetWeight != null ? fmtPct(hedge.targetWeight, 2) : '—'],
        ['净 Beta（对冲前）', hedge.netBetaBefore != null ? Number(hedge.netBetaBefore).toFixed(3) : '—'],
        ['净 Beta（对冲后）', hedge.netBetaAfter != null ? Number(hedge.netBetaAfter).toFixed(3) : '—']
      ];
      $('#hedge-list').innerHTML = hedgeStats.map(([k, v]) =>
        `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('');
      $('#hedge-reason').textContent = hedge.reason || '';
    } else {
      $('#hedge-headline').textContent = '暂无对冲评估';
      $('#hedge-list').innerHTML = '';
      $('#hedge-reason').textContent = '最近一个周期未计算大盘对冲状态。';
    }

    /* second opinion */
    const secondOpinion = roles.secondOpinion || [];
    $('#second-opinion-asof').textContent = '更新于 ' + fmtDateTime(roles.asOf);
    $('#second-opinion-list').innerHTML = secondOpinion.length
      ? secondOpinion.map((row) => `
        <li>
          <div>
            <div class="rule-name">${esc(row.instrument || '—')}</div>
            <div class="rule-meta">${esc(row.reason || '—')}</div>
          </div>
          <div class="rule-right">
            <span class="tag retired">${esc(verdictLabel(row.verdict))}</span>
            <div class="rule-meta">方向 <b>${row.side === 'buy' ? '买' : row.side === 'sell' ? '卖' : '—'}</b></div>
          </div>
        </li>`).join('')
      : '<li class="dim">最近一个周期没有记录到未获采信的分歧。</li>';

    /* runs */
    $('#runs-table tbody').innerHTML = (data.runs || []).slice().toReversed().map((r) => {
      const s = statusMeta(r.status);
      return `<tr>
        <td><span class="sym">${esc(r.etDate || '—')}</span><br><span class="sub">${fmtDateTime(r.firedAt)}</span></td>
        <td>${modeLabel(r.mode)}</td>
        <td><span class="pill ${s.cls}">${esc(s.label)}</span></td>
        <td>${esc(outcomeLabel(r.outcome))}</td>
        <td class="num">${r.reportedPlacements ?? '—'} / ${r.tradeIntentCount ?? '—'}<br><span class="sub">拒 ${r.refusalCount ?? 0}</span></td>
        <td><span class="sub">${esc(blockLabel(r.blockReason))}</span></td>
      </tr>`;
    }).join('');

    /* strategy */
    const strategyAsOf = sources.find((s) => s.label.includes('策略'))?.asOf;
    $('#strategy-asof').textContent = '更新于 ' + fmtShortDate(strategyAsOf);
    $('#strategy-rules').innerHTML = strategyRules.map((r) => `
      <li>
        <div>
          <div class="rule-name">${esc(r.ruleId)}</div>
          <div class="rule-meta">${esc(formLabel(r.form))} · 样本 <b>${r.sampleSize ?? 0}</b> · 证据 <b>${esc(r.evidenceStrength || '—')}</b></div>
        </div>
        <div class="rule-right">
          <span class="tag ${r.state === 'active' ? 'active' : 'retired'}">${r.state === 'active' ? '活跃' : '退役'}</span>
          <div class="rule-meta">权重 <b>${r.weightMultiplier != null ? '×' + Number(r.weightMultiplier).toFixed(2) : '—'}</b></div>
          <div class="rule-meta">PnL <b>${fmtSignedMoney(r.realizedPnl)}</b></div>
        </div>
      </li>`).join('');

    /* alpha */
    $('#alpha-asof').textContent = '公开信号 · ' + fmtShortDate(alpha.asOf);
    $('#alpha-table tbody').innerHTML = (alpha.signals || []).map((s) => {
      const trend = s.trend === 'up' ? '上行' : s.trend === 'down' ? '下行' : '走平';
      const trendCls = s.trend === 'up' ? 'trend-up' : s.trend === 'down' ? 'trend-down' : 'trend-flat';
      return `<tr>
        <td><span class="sym">${esc(s.instrument)}</span></td>
        <td><span class="${trendCls}">${trend}</span></td>
        <td class="num ${s.return12m > 0 ? 'pos' : s.return12m < 0 ? 'neg' : ''}">${fmtPct(s.return12m, 1, true)}</td>
        <td class="num">${fmtPct(s.annualizedVolatility, 1)}</td>
        <td class="num">${fmtPct(s.ma200DistancePct, 1, true)}</td>
        <td>${esc(regimeLabel(s.regime))}</td>
      </tr>`;
    }).join('');
    $('#alpha-foot').textContent = `${alpha.note || '公开市场观察，不构成交易建议'}${alpha.status === 'observation' ? ' · 当前为观察期：策略样本不足，Alpha 信号不作交易依据。' : ''}`;

    /* market */
    $('#market-asof').textContent = '收盘数据 · ' + fmtShortDate(data.market?.asOf);
    const marketRows = data.market?.rows || [];
    const maxAbs = Math.max(0.3, ...marketRows.map((m) => Math.abs(m.return12m || 0)));
    $('#market-table tbody').innerHTML = marketRows.map((m) => {
      const r12 = m.return12m;
      const bar = r12 == null ? '' : (() => {
        const width = (Math.abs(r12) / maxAbs * 50).toFixed(1);
        return `<span class="ret-bar"><i class="${r12 >= 0 ? 'up' : 'down'}" style="width:${width}%"></i></span>`;
      })();
      return `<tr class="${m.return12m == null ? 'dim' : ''}">
        <td><span class="sym">${esc(m.instrument)}</span></td>
        <td class="num">${m.lastClose == null ? '—' : Number(m.lastClose).toFixed(2)}</td>
        <td class="num">${m.lastDate ? fmtShortDate(m.lastDate) : '—'}</td>
        <td class="num ${m.return1m > 0 ? 'pos' : m.return1m < 0 ? 'neg' : ''}">${fmtPct(m.return1m, 1, true)}</td>
        <td class="num ${m.return3m > 0 ? 'pos' : m.return3m < 0 ? 'neg' : ''}">${fmtPct(m.return3m, 1, true)}</td>
        <td class="num">
          <span class="ret-cell">${bar}<span class="ret-val ${m.return12m > 0 ? 'pos' : m.return12m < 0 ? 'neg' : 'dim'}">${fmtPct(m.return12m, 1, true)}</span></span>
        </td>
        <td class="num">${fmtPct(m.annualizedVolatility, 1)}</td>
        <td>${esc(regimeLabel(m.regime))}</td>
      </tr>`;
    }).join('');

    /* sources */
    $('#source-list').innerHTML = sources.map((s) =>
      `<div>${esc(s.label)} · ${fmtDateTime(s.asOf)}</div>`).join('');
  }

  function deriveAlpha(market) {
    const rows = market?.rows || [];
    return {
      status: 'observation',
      asOf: market?.asOf,
      note: '公开市场观察，不构成交易建议',
      signals: rows.map((m) => {
        let trend = 'flat';
        if (m.ma200DistancePct != null && m.ma200DistancePct > 0.02) {trend = 'up';}
        if (m.ma200DistancePct != null && m.ma200DistancePct < -0.02) {trend = 'down';}
        return {
          instrument: m.instrument,
          trend,
          return12m: m.return12m,
          annualizedVolatility: m.annualizedVolatility,
          regime: m.regime,
          ma200DistancePct: m.ma200DistancePct
        };
      })
    };
  }

  /* ---------- chart ---------- */

  function renderEquityChart(el, history, baselineValue, baselineAsOf, _animate) {
    if (!el) {return;}
    const points = [];
    if (baselineValue != null && baselineAsOf) {
      points.push({ at: baselineAsOf, value: baselineValue, anchor: true });
    }
    (history || []).forEach((h) => points.push({ at: h.at || h.date, value: h.equity, anchor: false }));
    points.sort((a, b) => new Date(a.at) - new Date(b.at));
    if (points.length === 0) {
      el.textContent = '暂无权益数据';
      return;
    }

    const width = Math.max(el.clientWidth || 640, 320);
    const height = 190;
    const margin = { l: 50, r: 46, t: 18, b: 24 };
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
    const padding = Math.max((rawMax - rawMin) * 0.35, 900);
    const yMin = rawMin - padding;
    const yMax = rawMax + padding;
    const y = (v) => margin.t + (1 - (v - yMin) / (yMax - yMin)) * innerHeight;

    let grid = '';
    for (let i = 0; i <= 3; i += 1) {
      const v = yMin + ((yMax - yMin) * i) / 3;
      const gy = y(v);
      grid += `<line x1="${margin.l}" y1="${gy}" x2="${width - margin.r}" y2="${gy}" stroke="rgba(23,21,15,0.10)" stroke-width="1"/>`;
      grid += `<text x="${margin.l - 8}" y="${gy + 3}" text-anchor="end" fill="#7c7668" font-family="ui-monospace, Menlo, monospace" font-size="9">${compactMoney(v)}</text>`;
    }

    const dx = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(times[i]).toFixed(2)},${y(p.value).toFixed(2)}`).join(' ');

    const baseY = baselineValue != null && baselineValue >= yMin && baselineValue <= yMax
      ? y(baselineValue)
      : null;
    const baselineLine = baseY != null
      ? `<line x1="${margin.l}" y1="${baseY}" x2="${width - margin.r}" y2="${baseY}" stroke="#a89e8b" stroke-width="1" stroke-dasharray="3 4"/>`
      : '';

    const dots = points.map((p, i) => {
      const cx = x(times[i]);
      const cy = y(p.value);
      const isLast = i === points.length - 1;
      if (p.anchor) {
        return `<circle cx="${cx}" cy="${cy}" r="2.5" fill="none" stroke="#a89e8b" stroke-width="1.2"/>`;
      }
      return `<circle cx="${cx}" cy="${cy}" r="${isLast ? 3.6 : 2.6}" fill="${isLast ? '#2f5a43' : '#f3efe4'}" stroke="${isLast ? '#2f5a43' : '#48443a'}" stroke-width="1.4"/>`;
    }).join('');

    const labels = points.map((p, i) => {
      const cx = x(times[i]);
      const anchor = i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle';
      return `<text x="${cx}" y="${height - 6}" text-anchor="${anchor}" fill="#7c7668" font-family="ui-monospace, Menlo, monospace" font-size="9">${fmtShortDate(p.at)}</text>`;
    }).join('');

    const last = points[points.length - 1];
    const lastX = x(times[times.length - 1]);
    const lastY = y(last.value);
    const valueTag = `<text x="${lastX}" y="${lastY - 10}" text-anchor="end" fill="#17150f" font-family="ui-monospace, Menlo, monospace" font-size="10">${compactMoney(last.value)}</text>`;
    const pathStyle = 'stroke-dashoffset:0';

    el.innerHTML = `
      <svg viewBox="0 0 ${width} ${height}" width="100%" height="100%" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
        ${grid}
        ${baselineLine}
        <path style="${pathStyle}" d="${dx}" fill="none" stroke="#2f5a43" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>
        ${dots}
        ${valueTag}
        ${labels}
      </svg>`;
  }

  function compactMoney(v) {
    if (v >= 1000000) {return '$' + (v / 1000000).toFixed(2) + 'M';}
    if (v >= 1000) {return '$' + (v / 1000).toFixed(1) + 'K';}
    return '$' + Math.round(v);
  }

  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!current) {return;}
      renderEquityChart(
        $('#equity-chart'),
        current.equityHistory || [],
        current.status?.baseline,
        current.status?.baselineAsOf,
        false
      );
    }, 160);
  });

  void bootstrap();
})();
