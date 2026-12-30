const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const panelDir = path.join(root, 'panel');
const html = fs.readFileSync(path.join(panelDir, 'index.html'), 'utf8');
const apiSrc = fs.readFileSync(path.join(panelDir, 'js/api.js'), 'utf8');
const fmtSrc = fs.readFileSync(path.join(panelDir, 'js/format.js'), 'utf8');
const cacheSrc = fs.readFileSync(path.join(panelDir, 'js/cache.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(panelDir, 'js/app.js'), 'utf8');

(async () => {
  // 1. Structural checks: zero missing DOM IDs & zero client-side data synthesis functions
  const ids = new Set();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) ids.add(m[1]);
  const missing = [];
  for (const m of appSrc.matchAll(/\$\(\s*'([^']+)'\s*\)/g)) {
    if (!ids.has(m[1])) missing.push(m[1]);
  }
  assert.strictEqual(missing.length, 0, 'Missing DOM IDs: ' + missing.join(', '));
  for (const forbidden of ['reconcileMonthWithSubset', 'reconcileSummaryWithSubset', 'reconcileByModelWithSubset', '_reconcile']) {
    assert.ok(!appSrc.includes(forbidden), 'Path A app.js must not synthesize values: ' + forbidden);
  }

  // 2. api.js appends fresh=1 only when opts.fresh is truthy
  const requestedUrls = [];
  const apiCtx = {
    window: {},
    URL, AbortController, setTimeout, clearTimeout, Date, Math, Promise, Number, Object, Array, String, JSON, isFinite,
    fetch: async (url) => {
      requestedUrls.push(url);
      return { ok: true, status: 200, text: async () => '{"data":[]}' };
    }
  };
  apiCtx.window = apiCtx;
  vm.runInNewContext(apiSrc, apiCtx);
  const api = apiCtx.BRU.api;
  const cfg = { gatewayBaseUrl: 'https://example.invalid', apiKey: 'sk-test' };

  await api.summary(cfg, 'week');
  await api.summary(cfg, 'week', { fresh: true });
  await api.daily(cfg, 7, { fresh: true });
  await api.byModel(cfg, 'month', { fresh: true });
  await api.byProvider(cfg, 'month');
  await api.dailyCredit(cfg, 7, { fresh: true });
  assert.strictEqual(requestedUrls[0], 'https://example.invalid/v1/usage/summary?window=week');
  assert.strictEqual(requestedUrls[1], 'https://example.invalid/v1/usage/summary?window=week&fresh=1');
  assert.strictEqual(requestedUrls[2], 'https://example.invalid/v1/usage/daily?days=7&fresh=1');
  assert.strictEqual(requestedUrls[3], 'https://example.invalid/v1/usage/by-model?window=month&fresh=1');
  assert.strictEqual(requestedUrls[4], 'https://example.invalid/v1/usage/by-provider?window=month');
  assert.strictEqual(requestedUrls[5], 'https://example.invalid/v1/usage/daily-credit?days=7&fresh=1');

  // 3. Detection & thin fresh re-fetch helpers
  const store = new Map();
  const renderedKpis = [];
  const renderedTables = [];
  const notices = [];
  let hiddenCount = 0;

  const sandbox = {
    window: {},
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    },
    Date, Math, Array, Object, String, Number, JSON, Promise, isFinite
  };
  sandbox.window = sandbox;
  vm.runInNewContext(fmtSrc, sandbox);
  vm.runInNewContext(cacheSrc, sandbox);

  const start = appSrc.indexOf('function readLatestMonthByModel(');
  const end = appSrc.indexOf('/**\n   * 本月 Credit 消耗速度');
  assert.ok(start > 0 && end > start, 'Could not locate consistency helper block in app.js');

  const thu = new Date(2026, 11, 10, 15, 0, 0); // Thu Dec 10 2026 (Mon=Dec 7)
  const dec2 = new Date(2026, 11, 2, 10, 0, 0); // Wed Dec 2 2026 (Mon=Nov 30, cross-month week)

  const helperCtx = {
    F: sandbox.BRU.format,
    CACHE: sandbox.BRU.cache,
    API: api,
    COMPARE_LABELS: { yesterday: '较昨日', prev_week: '较上周', prev_month: '较上月' },
    Date, Math, Array, Object, String, Number, JSON, Promise, isFinite,
    allSettled: (arr) => Promise.allSettled(arr),
    periodParams: (k) => (k === 'week' ? { window: 'week', days: 4, hours: 88 } : { window: k, days: 10, hours: 200 }),
    state: { period: 'week', loadSeq: 1, cache: { model: null, byModelMonth: null, trend: null }, tableRows: [] },
    $: () => ({ textContent: '' }),
    extractTtft: () => 120,
    setKpiState: () => {},
    renderKpis: (k) => renderedKpis.push(k),
    renderTrendChart: () => {},
    renderModelChart: () => {},
    renderTable: (l) => renderedTables.push(l),
    renderCreditKpi: () => {},
    rerenderTrendWithCredit: () => {},
    renderQuotaBar: () => {},
    showHeaderNotice: (msg, kind) => notices.push({ msg, kind }),
    hideHeaderNotice: () => { hiddenCount++; }
  };
  vm.runInNewContext(`
    ${appSrc.slice(start, end)}
    this.__T = {
      isWeekWithinCurrentMonth, readSameDaySnap, subsetPeriodsFor,
      isSummaryBehindSubsets, isByModelBehindSubsets, isMonthBehindCurrent, refreshStalePeriodsOnce
    };
  `, helperCtx);
  const T = helperCtx.__T;

  // Same-month vs cross-month week detection
  assert.strictEqual(T.isWeekWithinCurrentMonth(thu), true);
  assert.strictEqual(T.isWeekWithinCurrentMonth(dec2), false);
  assert.deepEqual(T.subsetPeriodsFor('week', dec2), ['today']);
  assert.deepEqual(T.subsetPeriodsFor('month', dec2), ['today']);
  assert.deepEqual(T.subsetPeriodsFor('month', thu), ['week', 'today']);

  // readSameDaySnap rejects yesterday's today cache, accepts today's cache
  const origNow = Date.now;
  sandbox.Date.now = () => new Date(2026, 11, 9, 23, 0, 0).getTime();
  sandbox.BRU.cache.saveUsage(cfg.gatewayBaseUrl, 'today', 'summary', { date: '2026-12-09', data: { req_tokens: 99999, rsp_tokens: 0, request_count: 99 } });
  sandbox.Date.now = () => thu.getTime();
  assert.strictEqual(T.readSameDaySnap(cfg.gatewayBaseUrl, 'today', 'summary', thu), null);

  // Even stale yesterday cache does NOT trigger false positives for today's week/month
  assert.strictEqual(T.isSummaryBehindSubsets({ req_tokens: 100, rsp_tokens: 0, request_count: 1 }, 'week', cfg.gatewayBaseUrl, thu), false);

  // Today's summary/byModel > week -> detected accurately
  sandbox.BRU.cache.saveUsage(cfg.gatewayBaseUrl, 'today', 'summary', { date: '2026-12-10', data: { req_tokens: 500, rsp_tokens: 100, cached_tokens: 0, request_count: 5 } });
  sandbox.BRU.cache.saveUsage(cfg.gatewayBaseUrl, 'today', 'byModel', { data: [{ model: 'm1', total_tokens: 600 }] });
  assert.strictEqual(T.isSummaryBehindSubsets({ req_tokens: 200, rsp_tokens: 50, request_count: 2 }, 'week', cfg.gatewayBaseUrl, thu), true);
  assert.strictEqual(T.isSummaryBehindSubsets({ req_tokens: 700, rsp_tokens: 100, request_count: 6 }, 'week', cfg.gatewayBaseUrl, thu), false);
  assert.strictEqual(T.isByModelBehindSubsets([{ model: 'm1', total_tokens: 400 }], 'week', cfg.gatewayBaseUrl, thu), true);
  assert.strictEqual(T.isMonthBehindCurrent([{ model: 'm1', total_tokens: 500 }], [{ model: 'm1', total_tokens: 700 }], 'week', cfg.gatewayBaseUrl, thu), true);

  // refreshStalePeriodsOnce saves genuine fresh backend responses when fresh succeeds (no info notice)
  requestedUrls.length = 0;
  helperCtx.API = {
    summary: (c, w, o) => { requestedUrls.push(['summary', w, !!(o && o.fresh)]); return Promise.resolve({ as_of: 1000, data: { req_tokens: 800, rsp_tokens: 100, cached_tokens: 0, cache_hit_rate: 0, request_count: 8 } }); },
    daily: (c, d, o) => { requestedUrls.push(['daily', d, !!(o && o.fresh)]); return Promise.resolve({ data: [] }); },
    dailyCredit: (c, d, o) => { requestedUrls.push(['dailyCredit', d, !!(o && o.fresh)]); return Promise.resolve({ data: [] }); },
    byModel: (c, w, o) => { requestedUrls.push(['byModel', w, !!(o && o.fresh)]); return Promise.resolve({ data: [{ model: 'm1', total_tokens: w === 'month' ? 2000 : 900, req_tokens: 800, rsp_tokens: 100, cached_tokens: 0, request_count: 8, share: 1 }] }); }
  };
  await T.refreshStalePeriodsOnce(cfg, 'week', { summary: true, byModel: true, month: true, perfData: null }, 1);
  assert.ok(requestedUrls.every((x) => x[2] === true));
  // Credit 折线与 daily 同范围一起重拉，避免趋势图 Credit 线停在旧缓存
  assert.ok(requestedUrls.some((x) => x[0] === 'dailyCredit' && x[2] === true));
  assert.strictEqual(renderedKpis[0].totalTokens, 900);
  assert.strictEqual(notices.length, 0);
  assert.ok(hiddenCount >= 1);

  // Note: restore sandbox.Date.now before test process checks real wall clock if test dates are fixed to today
  sandbox.Date.now = () => new Date().getTime();
  // Save today's snapshot using actual Date.now so refreshStalePeriodsOnce's internal `new Date()` sees stillBehind when backend stays stale
  const realToday = sandbox.BRU.format.todayStr(new Date());
  sandbox.BRU.cache.saveUsage(cfg.gatewayBaseUrl, 'today', 'summary', { date: realToday, data: { req_tokens: 1500, rsp_tokens: 0, cached_tokens: 0, request_count: 20 } });
  helperCtx.API = {
    summary: () => Promise.resolve({ as_of: 1000, data: { req_tokens: 500, rsp_tokens: 0, cached_tokens: 0, cache_hit_rate: 0, request_count: 3 } }),
    daily: () => Promise.resolve({ data: [] }),
    dailyCredit: () => Promise.resolve({ data: [] })
  };
  await T.refreshStalePeriodsOnce(cfg, 'week', { summary: true, byModel: false, month: false, perfData: null }, 1);
  assert.strictEqual(notices.length, 1);
  assert.strictEqual(notices[0].kind, 'info');
  // Must keep genuine backend 500 rather than synthesizing 1500
  assert.strictEqual(renderedKpis[1].totalTokens, 500);

  sandbox.Date.now = origNow;
  console.log('PR #16 consistency tests passed (all checks ok)');
})().catch((err) => { console.error(err); process.exit(1); });
