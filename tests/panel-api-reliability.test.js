const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const panelDir = path.join(root, 'panel');
const html = fs.readFileSync(path.join(panelDir, 'index.html'), 'utf8');
const apiSrc = fs.readFileSync(path.join(panelDir, 'js/api.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(panelDir, 'js/app.js'), 'utf8');

function loadApi(fetchImpl) {
  const ctx = {
    window: {},
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Promise,
    Number,
    Object,
    Array,
    String,
    JSON,
    isFinite,
    fetch: fetchImpl
  };
  ctx.window = ctx;
  vm.runInNewContext(apiSrc, ctx);
  return ctx.BRU.api;
}

const cfg = { gatewayBaseUrl: 'https://example.invalid', apiKey: 'sk-test' };

(async () => {
  // 1. Align with #14: keep 10s timeout & no duplicate concurrency queue / retry loop in api.js
  let api = loadApi(async () => ({ ok: true, status: 200, text: async () => '{}' }));
  assert.strictEqual(api.TIMEOUT_MS, 10000);
  assert.strictEqual(api.MAX_CONCURRENT, undefined);

  // 2. HTTP 429 normalizes to 'rate_limit' with Retry-After clamped to [500, 5000]ms
  api = loadApi(async () => ({
    ok: false,
    status: 429,
    headers: { get: (k) => (k === 'Retry-After' ? '2' : null) },
    text: async () => ''
  }));
  await assert.rejects(() => api.summary(cfg, 'today'), (err) => {
    assert.strictEqual(err.status, 429);
    assert.strictEqual(err.code, 'rate_limit');
    assert.strictEqual(err.retryAfterMs, 2000);
    return true;
  });

  // 503 with large Retry-After clamps to 5000ms
  api = loadApi(async () => ({
    ok: false,
    status: 503,
    headers: { get: (k) => (k === 'Retry-After' ? '120' : null) },
    text: async () => ''
  }));
  await assert.rejects(() => api.summary(cfg, 'today'), (err) => {
    assert.strictEqual(err.status, 503);
    assert.strictEqual(err.code, 'http');
    assert.strictEqual(err.retryAfterMs, 5000);
    return true;
  });

  // 3. APIG top-level { error_code, error_message } parsing
  api = loadApi(async () => ({
    ok: false,
    status: 500,
    headers: { get: () => null },
    text: async () => JSON.stringify({ error_code: 'function_dial_timeout', error_message: 'dial timeout' })
  }));
  await assert.rejects(() => api.summary(cfg, 'today'), (err) => {
    assert.strictEqual(err.status, 500);
    assert.strictEqual(err.code, 'http');
    assert.strictEqual(err.errorCode, 'function_dial_timeout');
    assert.ok(err.message.includes('function_dial_timeout'));
    return true;
  });

  api = loadApi(async () => ({
    ok: false,
    status: 502,
    headers: { get: () => null },
    text: async () => JSON.stringify({ error_code: 'APIG.0201', error_message: 'backend error' })
  }));
  await assert.rejects(() => api.summary(cfg, 'today'), (err) => {
    assert.strictEqual(err.status, 502);
    assert.strictEqual(err.errorCode, 'APIG.0201');
    assert.strictEqual(err.message, 'backend error（APIG.0201）');
    return true;
  });

  // 4. Preserve 2dba6ae single network-jitter retry + probeCached + REJECTED_MESSAGE
  let netCalls = 0;
  let probeCalls = 0;
  api = loadApi(async (_url, init) => {
    if (init && init.mode === 'no-cors') { probeCalls++; return {}; }
    netCalls++;
    throw new TypeError('Failed to fetch');
  });
  await assert.rejects(() => api.summary(cfg, 'today'), (err) => {
    assert.strictEqual(err.code, 'network');
    assert.ok(err.message.includes('网关可达'));
    return true;
  });
  assert.strictEqual(netCalls, 2);
  assert.strictEqual(probeCalls, 1);

  // 5. Preserve 2dba6ae read-reset bad_response without triggering CORS probe
  let probedOnReadReset = false;
  api = loadApi(async (_url, init) => {
    if (init && init.mode === 'no-cors') { probedOnReadReset = true; return {}; }
    return {
      ok: true,
      status: 200,
      text: async () => { throw new Error('ECONNRESET'); }
    };
  });
  await assert.rejects(() => api.summary(cfg, 'today'), (err) => {
    assert.strictEqual(err.code, 'bad_response');
    assert.ok(err.message.includes('连接被重置'));
    return true;
  });
  assert.strictEqual(probedOnReadReset, false);

  // 6. Verify app.js preserves #14 + 706b693 (p.hours), DOM IDs, and Retry-After/rate_limit + loadSeq + retryNow
  const ids = new Set();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) ids.add(m[1]);
  const missing = [];
  for (const m of appSrc.matchAll(/\$\(\s*'([^']+)'\s*\)/g)) {
    if (!ids.has(m[1])) missing.push(m[1]);
  }
  assert.strictEqual(missing.length, 0, 'Missing DOM IDs: ' + missing.join(', '));
  assert.ok(appSrc.includes("API.performance(cfg, p.hours, 'model')"), '706b693 p.hours must be preserved');
  assert.ok(!appSrc.includes('state.hours'), 'stale state.hours must not appear');
  assert.ok(appSrc.includes("e.code === 'rate_limit'"), 'isTransientFailure should handle rate_limit');
  assert.ok(appSrc.includes('state.loadSeq'), 'loadSeq cancellation should be present');
  assert.ok(appSrc.includes('function retryNow('), 'retryNow should be present');
  assert.ok(appSrc.includes("notice-retry-btn"), 'actionable retry button should be present');

  // 7. showHeaderNotice constructs DOM safely (no innerHTML injection)
  const start = appSrc.indexOf('function showHeaderNotice(');
  const end = appSrc.indexOf('function hideHeaderNotice(');
  assert.ok(start > 0 && end > start);
  const el = {
    children: [],
    className: '',
    attrs: { title: 'stale-title' },
    classList: {
      tokens: new Set(['hidden']),
      remove(c) { this.tokens.delete(c); },
      add(c) { this.tokens.add(c); }
    },
    set innerHTML(v) { if (v === '') this.children = []; else throw new Error('must not inject innerHTML'); },
    appendChild(node) { this.children.push(node); },
    removeAttribute(k) { delete this.attrs[k]; }
  };
  const docSandbox = {
    document: {
      getElementById: (id) => (id === 'header-notice' ? el : null),
      createElement: (tag) => ({
        tagName: tag.toUpperCase(),
        className: '',
        textContent: '',
        type: '',
        listeners: {},
        addEventListener(ev, fn) { this.listeners[ev] = fn; }
      })
    }
  };
  let clicked = false;
  vm.runInNewContext(`
    function $(id) { return document.getElementById(id); }
    function show(x) { if (x) x.classList.remove('hidden'); }
    ${appSrc.slice(start, end)}
    showHeaderNotice('<img src=x>', 'warn', { onRetry: function () { __clicked(); } });
  `, Object.assign(docSandbox, { __clicked: () => { clicked = true; } }));
  assert.strictEqual(el.attrs.title, undefined);
  assert.strictEqual(el.children.length, 2);
  assert.strictEqual(el.children[0].textContent, '<img src=x>');
  assert.strictEqual(el.children[1].textContent, '立即重试');
  el.children[1].listeners.click();
  assert.strictEqual(clicked, true);

  // 8. Verify isTransientFailure + fetchAll Retry-After & isCancelled cancellation
  const fStart = appSrc.indexOf('function isTransientFailure(');
  const fEnd = appSrc.indexOf('function extractTtft(');
  assert.ok(fStart > 0 && fEnd > fStart);
  const fCalls = [];
  let cancelled = false;
  const fCtx = {
    Promise, Object, Array, Number, Math, isFinite, setTimeout, clearTimeout,
    console: { info: () => {}, warn: () => {} },
    allSettled: (arr) => Promise.allSettled(arr),
    periodParams: () => ({ window: 'today', days: null, hours: 24 }),
    state: { period: 'today' },
    API: {
      summary: () => { fCalls.push('summary'); return fCalls.filter((x) => x === 'summary').length === 1 ? Promise.reject({ status: 429, code: 'rate_limit', retryAfterMs: 500 }) : Promise.resolve({ data: {} }); },
      byModel: () => { fCalls.push('byModel'); return Promise.resolve({ data: [] }); },
      byProvider: () => { fCalls.push('byProvider'); return Promise.resolve({ data: [] }); },
      performance: () => { fCalls.push('perf'); return Promise.resolve({ data: [] }); },
      daily: () => { fCalls.push('daily'); return Promise.resolve({ data: [] }); },
      dailyCredit: () => { fCalls.push('dailyCredit'); return Promise.resolve({ data: [] }); },
      hourly: () => { fCalls.push('hourly'); return Promise.resolve({ data: [] }); },
      hourlyCredit: () => { fCalls.push('hourlyCredit'); return Promise.resolve({ data: [] }); }
    }
  };
  vm.runInNewContext(`${appSrc.slice(fStart, fEnd)} this.__TEST_FA = { isTransientFailure, fetchAll };`, fCtx);
  assert.strictEqual(fCtx.__TEST_FA.isTransientFailure({ status: 'rejected', reason: { code: 'rate_limit', status: 429 } }), true);
  assert.strictEqual(fCtx.__TEST_FA.isTransientFailure({ status: 'rejected', reason: { code: 'unauthorized', status: 401 } }), false);
  const resOk = await fCtx.__TEST_FA.fetchAll(cfg, () => cancelled);
  assert.strictEqual(resOk.summary.status, 'fulfilled');
  assert.strictEqual(fCalls.filter((x) => x === 'summary').length, 2);

  // Cancelled after first wave stops second wave
  fCalls.length = 0;
  cancelled = false;
  fCtx.API.byProvider = () => { cancelled = true; return Promise.resolve({ data: [] }); };
  const resCan = await fCtx.__TEST_FA.fetchAll(cfg, () => cancelled);
  assert.strictEqual(resCan.daily, undefined);

  console.log('PR #15 reliability tests passed (8/8)');
})().catch((err) => { console.error(err); process.exit(1); });
