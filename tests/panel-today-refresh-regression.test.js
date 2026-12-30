const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const PANEL = path.join(ROOT, 'panel');

const apiSrc = fs.readFileSync(path.join(PANEL, 'js/api.js'), 'utf8');
const fmtSrc = fs.readFileSync(path.join(PANEL, 'js/format.js'), 'utf8');
const cacheSrc = fs.readFileSync(path.join(PANEL, 'js/cache.js'), 'utf8');
const cfgSrc = fs.readFileSync(path.join(PANEL, 'js/config.js'), 'utf8');
const histSrc = fs.readFileSync(path.join(PANEL, 'js/credit-history.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(PANEL, 'js/app.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(PANEL, 'index.html'), 'utf8');

function createClassList(el) {
  const set = new Set();
  if (el._attrs && typeof el._attrs.class === 'string') {
    el._attrs.class.split(/\s+/).filter(Boolean).forEach((c) => set.add(c));
  }
  return {
    add(...tokens) { tokens.forEach((t) => t && set.add(t)); },
    remove(...tokens) { tokens.forEach((t) => set.delete(t)); },
    toggle(token, force) {
      if (force === true) { set.add(token); return true; }
      if (force === false) { set.delete(token); return false; }
      if (set.has(token)) { set.delete(token); return false; }
      set.add(token);
      return true;
    },
    contains(token) { return set.has(token); },
    _sync() { return Array.from(set).join(' '); }
  };
}

function matchesSimple(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  sel = sel.trim();
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
  const attrMatch = sel.match(/^([a-z0-9*]+)?\[([^\]]+)\]$/i);
  if (attrMatch) {
    const [, tag, expr] = attrMatch;
    if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
    const eq = expr.indexOf('=');
    if (eq < 0) return el.hasAttribute(expr);
    const key = expr.slice(0, eq).trim();
    const val = expr.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    return el.getAttribute(key) === val;
  }
  const tagClassMatch = sel.match(/^([a-z0-9]+)\.([a-z0-9_-]+)$/i);
  if (tagClassMatch) {
    return el.tagName === tagClassMatch[1].toUpperCase() && el.classList.contains(tagClassMatch[2]);
  }
  return el.tagName === sel.toUpperCase();
}

function matchesSelector(el, selector) {
  return selector.split(',').some((part) => {
    const tokens = part.trim().split(/\s+/);
    if (!tokens.length) return false;
    let cur = el;
    if (!matchesSimple(cur, tokens[tokens.length - 1])) return false;
    for (let i = tokens.length - 2; i >= 0; i--) {
      cur = cur.parentNode;
      while (cur && !matchesSimple(cur, tokens[i])) cur = cur.parentNode;
      if (!cur) return false;
    }
    return true;
  });
}

function createDomEnv(html) {
  const listeners = {};
  function makeElement(tagName, attrs = {}) {
    const el = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      id: attrs.id || '',
      _attrs: Object.assign({}, attrs),
      _listeners: {},
      children: [],
      parentNode: null,
      style: { setProperty(k, v) { this[k] = v; } },
      value: attrs.value || '',
      type: attrs.type || '',
      disabled: false,
      title: attrs.title || '',
      tabIndex: 0,
      scrollTop: 0,
      clientWidth: 320,
      offsetHeight: 56,
      isContentEditable: false,
      _text: '',
      classList: null,
      setAttribute(k, v) {
        this._attrs[k] = String(v);
        if (k === 'id') this.id = String(v);
        if (k === 'class') this.classList = createClassList(this);
      },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k); },
      removeAttribute(k) { delete this._attrs[k]; if (k === 'title') this.title = ''; },
      appendChild(child) {
        if (!child) return child;
        if (child.nodeType === 11) { child.children.slice().forEach((c) => this.appendChild(c)); return child; }
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) { this.children.splice(idx, 1); child.parentNode = null; }
        return child;
      },
      replaceChildren(...nodes) {
        this.children = [];
        this._text = '';
        nodes.forEach((n) => this.appendChild(n));
      },
      add(opt) { this.appendChild(opt); },
      addEventListener(type, fn) { this._listeners[type] = this._listeners[type] || []; this._listeners[type].push(fn); },
      removeEventListener(type, fn) {
        if (this._listeners[type]) this._listeners[type] = this._listeners[type].filter((f) => f !== fn);
      },
      dispatchEvent(evt) {
        evt.target = evt.target || this;
        evt.currentTarget = this;
        if (!evt.preventDefault) evt.preventDefault = () => {};
        if (!evt.stopPropagation) evt.stopPropagation = () => { evt._stopped = true; };
        for (const fn of (this._listeners[evt.type] || [])) fn.call(this, evt);
        if (!evt._stopped && evt.bubbles !== false && this.parentNode) this.parentNode.dispatchEvent(evt);
      },
      click() { this.dispatchEvent({ type: 'click', target: this }); },
      focus() { doc.activeElement = this; },
      blur() {},
      contains(other) {
        let cur = other;
        while (cur) { if (cur === this) return true; cur = cur.parentNode; }
        return false;
      },
      matches(sel) { return matchesSelector(this, sel); },
      closest(sel) {
        let cur = this;
        while (cur && cur.nodeType === 1) { if (matchesSelector(cur, sel)) return cur; cur = cur.parentNode; }
        return null;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        (function walk(n) { for (const ch of (n.children || [])) { if (matchesSelector(ch, sel)) out.push(ch); walk(ch); } })(this);
        return out;
      },
      getBoundingClientRect() { return { left: 10, right: 200, top: 20, bottom: 50, width: 190, height: 30 }; }
    };
    Object.defineProperty(el, 'className', {
      get() { return el.classList._sync(); },
      set(v) { el._attrs.class = v; el.classList = createClassList(el); }
    });
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._innerHTML || ''; },
      // 面板部分渲染用 innerHTML 拼「值 + 徽标」（如 Credit 卡的「估」与限额后缀）；
      // 此处不解析 DOM，只把去标签后的文本同步到 _text，保证 textContent 断言可读
      set(v) { el._innerHTML = String(v); el.children = []; el._text = String(v).replace(/<[^>]*>/g, ''); }
    });
    Object.defineProperty(el, 'textContent', {
      get() { return !el.children.length ? el._text : el._text + el.children.map((c) => c.textContent).join(''); },
      set(v) { el.children = []; el._text = String(v == null ? '' : v); }
    });
    el.classList = createClassList(el);
    return el;
  }

  const root = makeElement('html', { 'data-theme': 'light' });
  const body = makeElement('body');
  root.appendChild(body);
  const doc = {
    nodeType: 9,
    documentElement: root,
    body,
    activeElement: body,
    readyState: 'complete',
    children: [root],
    createElement: (tag) => makeElement(tag),
    createDocumentFragment: () => ({ nodeType: 11, children: [], appendChild(ch) { this.children.push(ch); return ch; } }),
    getElementById(id) {
      return (function walk(n) {
        for (const ch of (n.children || [])) { if (ch.id === id) return ch; const h = walk(ch); if (h) return h; }
        return null;
      })(root);
    },
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    addEventListener(type, fn) { listeners[type] = listeners[type] || []; listeners[type].push(fn); },
    dispatchEvent(evt) { (listeners[evt.type] || []).forEach((fn) => fn.call(doc, evt)); }
  };

  const stack = [body];
  const voidTags = new Set(['meta', 'link', 'input', 'br', 'hr']);
  const tagRe = /<\/?([a-zA-Z0-9]+)([^>]*)>/g;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    const raw = m[0];
    const tag = m[1].toLowerCase();
    const attrStr = m[2] || '';
    if (['!doctype', 'html', 'head', 'body', 'script', 'title', 'svg', 'defs', 'lineargradient', 'stop', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'kbd'].includes(tag)) continue;
    if (raw.startsWith('</')) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === tag.toUpperCase()) { stack.length = i; break; }
      }
      continue;
    }
    const attrs = {};
    const aRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
    let am;
    while ((am = aRe.exec(attrStr)) !== null) if (am[1]) attrs[am[1]] = am[2] === undefined ? '' : am[2];
    const el = makeElement(tag, attrs);
    stack[stack.length - 1].appendChild(el);
    if (!voidTags.has(tag) && !raw.endsWith('/>')) stack.push(el);
  }
  return doc;
}

const flush = (ms = 25) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // 1. api.js passes fresh=1 for hourly & hourlyCredit when opts.fresh is true
  const apiUrls = [];
  const apiCtx = {
    window: {}, URL, AbortController, setTimeout, clearTimeout, Date, Math, Promise, Number, Object, Array, String, JSON, isFinite,
    fetch: async (url) => { apiUrls.push(url); return { ok: true, status: 200, text: async () => '{"data":[]}' }; }
  };
  apiCtx.window = apiCtx;
  vm.runInNewContext(apiSrc, apiCtx);
  const api = apiCtx.BRU.api;
  const cfg = { gatewayBaseUrl: 'https://gw.example.com', apiKey: 'sk-test-today' };

  await api.hourly(cfg);
  await api.hourly(cfg, { fresh: true });
  await api.hourlyCredit(cfg);
  await api.hourlyCredit(cfg, { fresh: true });
  assert.strictEqual(apiUrls[0], 'https://gw.example.com/v1/usage/hourly');
  assert.strictEqual(apiUrls[1], 'https://gw.example.com/v1/usage/hourly?fresh=1');
  assert.strictEqual(apiUrls[2], 'https://gw.example.com/v1/usage/hourly-credit');
  assert.strictEqual(apiUrls[3], 'https://gw.example.com/v1/usage/hourly-credit?fresh=1');
  assert.strictEqual(api.TIMEOUT_MS, 10000);

  // fresh=1 uses 15s timeout while normal requests use 10s
  const seenTimeouts = [];
  const abortCtx = {
    window: {}, URL, AbortController, clearTimeout, Date, Math, Promise, Number, Object, Array, String, JSON, isFinite,
    setTimeout(fn, ms) { seenTimeouts.push(ms); if (ms >= 10000) fn(); return 1; },
    fetch: (_u, init) => new Promise((_res, rej) => {
      if (init && init.signal && init.signal.aborted) {
        const err = new Error('Aborted'); err.name = 'AbortError'; rej(err);
      } else {
        const err = new Error('Aborted'); err.name = 'AbortError'; rej(err);
      }
    })
  };
  abortCtx.window = abortCtx;
  vm.runInNewContext(apiSrc, abortCtx);
  await assert.rejects(() => abortCtx.BRU.api.summary(cfg, 'today'), (e) => e.code === 'timeout' && e.message.includes('10 秒'));
  await assert.rejects(() => abortCtx.BRU.api.summary(cfg, 'today', { fresh: true }), (e) => e.code === 'timeout' && e.message.includes('15 秒'));
  assert.ok(seenTimeouts.includes(10000) && seenTimeouts.includes(15000));

  // 2. Helper-level regression & cross-endpoint stale detection
  const store = new Map();
  const notices = [];
  let hideCount = 0;
  const kpiRendered = [];
  const creditRendered = [];
  const helperSandbox = {
    window: {},
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    },
    Date, Math, Array, Object, String, Number, JSON, Promise, isFinite
  };
  helperSandbox.window = helperSandbox;
  vm.runInNewContext(fmtSrc, helperSandbox);
  vm.runInNewContext(cacheSrc, helperSandbox);

  const blockStart = appSrc.indexOf('function readLatestMonthByModel(');
  const blockEnd = appSrc.indexOf('/**\n   * 本月 Credit 消耗速度');
  assert.ok(blockStart > 0 && blockEnd > blockStart);

  const freshCalls = [];
  let mockFreshBmResp = { as_of: 2000, data: [{ model: 'm1', total_tokens: 221039103, credit: 0.972542 }] };
  const helperCtx = {
    F: helperSandbox.BRU.format,
    CACHE: helperSandbox.BRU.cache,
    API: {
      summary: (c, w, o) => { freshCalls.push(['summary', w, !!(o && o.fresh)]); return Promise.resolve({ as_of: 2000, data: { req_tokens: 2000, rsp_tokens: 200, cached_tokens: 0, cache_hit_rate: 0, request_count: 10 } }); },
      daily: (c, d, o) => { freshCalls.push(['daily', d, !!(o && o.fresh)]); return Promise.resolve({ data: [] }); },
      dailyCredit: (c, d, o) => { freshCalls.push(['dailyCredit', d, !!(o && o.fresh)]); return Promise.resolve({ data: [] }); },
      byModel: (c, w, o) => { freshCalls.push(['byModel', w, !!(o && o.fresh)]); return Promise.resolve(mockFreshBmResp); }
    },
    COMPARE_LABELS: { yesterday: '较昨日' },
    Date, Math, Array, Object, String, Number, JSON, Promise, isFinite,
    allSettled: (arr) => Promise.allSettled(arr),
    periodParams: (k) => ({ window: k, days: k === 'today' ? null : 7, hours: 24 }),
    state: { period: 'today', loadSeq: 1, cache: { model: null, byModelMonth: null, trend: null }, tableRows: [] },
    $: () => ({ textContent: '' }),
    extractTtft: () => 100,
    setKpiState: () => {},
    renderKpis: (k) => kpiRendered.push(k),
    renderTrendChart: () => {},
    renderModelChart: () => {},
    renderTable: () => {},
    renderCreditKpi: (l) => creditRendered.push(l),
    rerenderTrendWithCredit: () => {},
    renderQuotaBar: () => {},
    showHeaderNotice: (msg, kind) => notices.push({ msg, kind }),
    hideHeaderNotice: () => { hideCount++; }
  };
  vm.runInNewContext(`
    ${appSrc.slice(blockStart, blockEnd)}
    this.__T = {
      sumServerCredit, isSummaryRegressed, isByModelRegressed, isDailyCreditRegressed,
      sumHourlyCredit, isHourlyCreditRegressed,
      todaySliceFromMonth, isTodayByModelBehindOthers, refreshStalePeriodsOnce, readSameDaySnap
    };
  `, helperCtx);
  const T = helperCtx.__T;

  const prevBmSnap = { at: Date.now(), data: { as_of: 1500, data: [{ model: 'm1', cached_tokens: 200000000, total_tokens: 221039103, credit: 0.972542 }] } };
  assert.strictEqual(T.isByModelRegressed({ data: [{ model: 'm1', total_tokens: 217713640, credit: 0.960198 }] }, prevBmSnap), true);
  assert.strictEqual(T.isByModelRegressed({ as_of: 1400, data: [{ model: 'm1', total_tokens: 221039103, credit: 0.972542 }] }, prevBmSnap), true);
  assert.strictEqual(T.isByModelRegressed({ warning: 'data_stale', data: [{ model: 'm1', total_tokens: 221039103, credit: 0.972542 }] }, prevBmSnap), true);
  assert.strictEqual(T.isByModelRegressed({ data: [{ model: 'm1', cached_tokens: 200000000, total_tokens: 221039103, credit: 0.95 }] }, prevBmSnap), true);
  // req_cached_tokens catch-up (higher cached_tokens, same total_tokens, lower credit) fixes fake uncached spike
  assert.strictEqual(T.isByModelRegressed({ data: [{ model: 'm1', cached_tokens: 219000000, total_tokens: 221039103, credit: 0.88 }] }, prevBmSnap), false);
  assert.strictEqual(T.isByModelRegressed({ as_of: 1600, data: [{ model: 'm1', total_tokens: 221039103, credit: 0.972542 }] }, prevBmSnap), false);
  assert.strictEqual(T.isByModelRegressed({ data: [{ model: 'm1', total_tokens: 225000000, credit: 0.99 }] }, prevBmSnap), false);
  // Old backend with null server credits does not false-trigger server credit regression
  assert.strictEqual(T.isByModelRegressed({ data: [{ model: 'm1', total_tokens: 221039103 }] }, { data: { data: [{ model: 'm1', total_tokens: 221039103 }] } }), false);
  assert.strictEqual(T.isByModelRegressed({ data: [{ model: 'm1', total_tokens: 100, credit: 0.01 }] }, null), false);

  const prevSumSnap = { at: Date.now(), data: { consumer: 'api-key-111111', as_of: 1500, data: { req_tokens: 1000, rsp_tokens: 200, request_count: 10 } } };
  assert.strictEqual(T.isSummaryRegressed({ consumer: 'api-key-111111', data: { req_tokens: 900, rsp_tokens: 200, request_count: 10 } }, prevSumSnap), true);
  assert.strictEqual(T.isSummaryRegressed({ consumer: 'api-key-111111', data: { req_tokens: 1000, rsp_tokens: 200, request_count: 9 } }, prevSumSnap), true);
  assert.strictEqual(T.isSummaryRegressed({ consumer: 'api-key-111111', warning: 'data_stale', data: { req_tokens: 1000, rsp_tokens: 200, request_count: 10 } }, prevSumSnap), true);
  assert.strictEqual(T.isSummaryRegressed({ consumer: 'api-key-222222', data: { req_tokens: 10, rsp_tokens: 0, request_count: 1 } }, prevSumSnap), false);

  const today = helperSandbox.BRU.format.todayStr(new Date());
  // isDailyCreditRegressed: missing today row, null today credit, smaller credit, and data_stale
  const prevDcSnap = { at: Date.now(), data: { data: [{ date: '2026-01-01', credit: 2.0 }, { date: today, credit: 0.99 }] } };
  assert.strictEqual(T.isDailyCreditRegressed({ data: [{ date: '2026-01-01', credit: 2.0 }] }, prevDcSnap, today), true);
  assert.strictEqual(T.isDailyCreditRegressed({ data: [{ date: '2026-01-01', credit: 2.0 }, { date: today, credit: null }] }, prevDcSnap, today), true);
  assert.strictEqual(T.isDailyCreditRegressed({ data: [{ date: today, credit: 0.95 }] }, prevDcSnap, today), true);
  assert.strictEqual(T.isDailyCreditRegressed({ warning: 'data_stale', data: [{ date: today, credit: 0.99 }] }, prevDcSnap, today), true);
  assert.strictEqual(T.isDailyCreditRegressed({ data: [{ date: today, credit: 0.99 }] }, prevDcSnap, today), false);
  assert.strictEqual(T.isDailyCreditRegressed({ data: [{ date: today, credit: 1.05 }] }, prevDcSnap, today), false);
  assert.strictEqual(T.isDailyCreditRegressed({ data: [{ date: today, credit: 0.5 }] }, { at: Date.now(), data: { data: [{ date: today, credit: null }] } }, today), false);

  // isHourlyCreditRegressed: non-STALE smaller sum, empty/all-null degradation, data_stale, equal/larger
  const prevHcSnap = { at: Date.now(), data: { data: [{ ts: 1, credit: 0.5 }, { ts: 2, credit: 0.472542 }] } };
  assert.strictEqual(T.isHourlyCreditRegressed({ data: [{ ts: 1, credit: 0.5 }, { ts: 2, credit: 0.3 }] }, prevHcSnap), true);
  assert.strictEqual(T.isHourlyCreditRegressed({ data: [] }, prevHcSnap), true);
  assert.strictEqual(T.isHourlyCreditRegressed({ data: [{ ts: 1, credit: null }] }, prevHcSnap), true);
  assert.strictEqual(T.isHourlyCreditRegressed({ warning: 'data_stale', data: [{ ts: 1, credit: 0.5 }, { ts: 2, credit: 0.472542 }] }, prevHcSnap), true);
  assert.strictEqual(T.isHourlyCreditRegressed({ data: [{ ts: 1, credit: 0.5 }, { ts: 2, credit: 0.472542 }] }, prevHcSnap), false);
  assert.strictEqual(T.isHourlyCreditRegressed({ data: [{ ts: 1, credit: 0.6 }, { ts: 2, credit: 0.472542 }] }, prevHcSnap), false);

  const oldList = [{ model: 'm1', total_tokens: 217713640, credit: 0.960198 }];
  assert.strictEqual(T.isTodayByModelBehindOthers(oldList, { req_tokens: 220000000, rsp_tokens: 1039103 }, null, null, null, today), true);
  assert.strictEqual(T.isTodayByModelBehindOthers(oldList, null, [{ model: 'm1', daily: [{ date: today, total_tokens: 221039103, credit: 0.972542 }] }], null, null, today), true);
  assert.strictEqual(T.isTodayByModelBehindOthers(oldList, null, null, [{ date: today, credit: 0.972542 }], null, today), true);
  assert.strictEqual(T.isTodayByModelBehindOthers(oldList, null, null, null, [{ ts: 1, credit: 0.5 }, { ts: 2, credit: 0.472542 }], today), true);
  assert.strictEqual(T.isTodayByModelBehindOthers(oldList, { req_tokens: 217000000, rsp_tokens: 713640 }, null, [{ date: today, credit: 0.960198 }], null, today), false);

  // refreshStalePeriodsOnce for today rejects regressed response and preserves existing snap
  helperSandbox.BRU.cache.saveUsage(cfg.gatewayBaseUrl, 'today', 'byModel', { as_of: 1500, data: [{ model: 'm1', total_tokens: 221039103, credit: 0.972542 }] });
  mockFreshBmResp = { as_of: 1400, data: [{ model: 'm1', total_tokens: 217713640, credit: 0.960198 }] };
  await T.refreshStalePeriodsOnce(cfg, 'today', { summary: false, byModel: true, month: false }, 1);
  assert.strictEqual(helperSandbox.BRU.cache.readUsage(cfg.gatewayBaseUrl, 'today', 'byModel').data.data[0].total_tokens, 221039103);
  assert.strictEqual(notices.length, 1);
  assert.strictEqual(notices[0].kind, 'info');

  // 3. Full DOM integration harness with manualRefresh + Wave 1/3 regression recovery + creditHistory protection
  const doc = createDomEnv(htmlSrc);
  const storage = new Map();
  const calls = [];
  let scenario = 'initial_high';

  const mockWindow = {
    document: doc,
    location: { protocol: 'https:', hostname: 'panel.example.com' },
    isSecureContext: true,
    innerWidth: 1440,
    innerHeight: 900,
    APP_CONFIG: { gatewayBaseUrl: cfg.gatewayBaseUrl, apiKey: cfg.apiKey, trendDays: 7, theme: 'light', numberStyle: 'intl', monthlyCreditLimit: 100 },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    TextEncoder,
    crypto: {
      subtle: {
        async digest(_alg, bytes) {
          const h = crypto.createHash('sha256').update(Buffer.from(bytes)).digest();
          return h.buffer.slice(h.byteOffset, h.byteOffset + h.byteLength);
        }
      }
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ lineHeight: '16px' }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    // 自动刷新定时器在测试里只占位，避免真实计时器让进程挂住
    setInterval: () => 0,
    clearInterval: () => {},
    addEventListener() {},
    echarts: {},
    BRU: {}
  };
  mockWindow.BRU.charts = {
    isDark: () => false,
    disposeAll() {},
    resizeAll() {},
    trendOption: () => ({}),
    hourlyOption: () => ({}),
    modelBarOption: () => ({}),
    providerDonutOption: () => ({}),
    creditHistoryOption: (dates, ledger) => { mockWindow.__lastLedger = { dates, ledger: JSON.parse(JSON.stringify(ledger)) }; return {}; },
    init: () => ({ setOption: () => {} }),
    setOption() {}
  };
  mockWindow.BRU.api = {
    testConnection: () => Promise.resolve({ ok: true, restricted: false, consumer: 'api-key-test01', models: [], modelIds: [] }),
    summary: (_c, w, o) => {
      calls.push(['summary', w, !!(o && o.fresh)]);
      if (scenario === 'manual_stale' && o && o.fresh) {
        return Promise.resolve({ consumer: 'api-key-test01', as_of: 1700, warning: 'data_stale', data: { req_tokens: 200000000, cached_tokens: 199000000, rsp_tokens: 200000, cache_hit_rate: 0.99, request_count: 300 }, compare: { window: 'yesterday', req_tokens: 0, rsp_tokens: 0, cached_tokens: 0, request_count: 0 } });
      }
      return Promise.resolve({ consumer: 'api-key-test01', as_of: 1800, data: { req_tokens: 220801130, cached_tokens: 220076160, rsp_tokens: 237973, cache_hit_rate: 0.9967, request_count: 319 }, compare: { window: 'yesterday', req_tokens: 0, rsp_tokens: 0, cached_tokens: 0, request_count: 0 } });
    },
    byModel: (_c, w, o) => {
      calls.push(['byModel', w, !!(o && o.fresh)]);
      const isFresh = !!(o && o.fresh);
      if (w === 'today') {
        if (scenario === 'initial_high' || (scenario === 'regressed_then_fresh' && isFresh) || (scenario === 'cold_late_mismatch' && isFresh)) {
          const val = scenario === 'regressed_then_fresh' ? { tok: 225000000, cred: 0.99 } : { tok: 221039103, cred: 0.972542 };
          return Promise.resolve({ as_of: 1800, data: [{ model: 'deepseek-v4.1-flash', req_tokens: val.tok, rsp_tokens: 0, cached_tokens: 0, total_tokens: val.tok, request_count: 319, share: 1, credit: val.cred, credit_breakdown: { input: 0.1, cached: 0.7, output: 0.17 }, daily: [{ date: today, req_tokens: val.tok, rsp_tokens: 0, cached_tokens: 0, total_tokens: val.tok, credit: val.cred }] }] });
        }
        if (scenario === 'regressed_then_fresh' || scenario === 'cold_late_mismatch' || (scenario === 'manual_stale' && isFresh)) {
          return Promise.resolve({ as_of: scenario === 'manual_stale' ? 1700 : 1600, warning: scenario === 'manual_stale' ? 'data_stale' : undefined, data: [{ model: 'deepseek-v4.1-flash', req_tokens: 217713640, rsp_tokens: 0, cached_tokens: 0, total_tokens: 217713640, request_count: 310, share: 1, credit: 0.960198, credit_breakdown: { input: 0.1, cached: 0.7, output: 0.16 }, daily: [{ date: today, req_tokens: 217713640, rsp_tokens: 0, cached_tokens: 0, total_tokens: 217713640, credit: 0.960198 }] }] });
        }
      }
      if (w === 'month') {
        return Promise.resolve({ as_of: 1800, data: [{ model: 'deepseek-v4.1-flash', req_tokens: 221039103, rsp_tokens: 0, cached_tokens: 0, total_tokens: 221039103, request_count: 319, share: 1, credit: 0.972542, daily: [{ date: today, req_tokens: 221039103, rsp_tokens: 0, cached_tokens: 0, total_tokens: 221039103, credit: 0.972542 }] }] });
      }
      return Promise.resolve({ data: [] });
    },
    byProvider: (_c, w, o) => { calls.push(['byProvider', w, !!(o && o.fresh)]); return Promise.resolve({ data: [{ provider: '火山', total_tokens: 221039103, request_count: 319, share: 1 }] }); },
    performance: () => Promise.resolve({ data: [] }),
    daily: (_c, d, o) => { calls.push(['daily', d, !!(o && o.fresh)]); return Promise.resolve({ data: [{ date: today, req_tokens: 221039103, rsp_tokens: 0, cached_tokens: 0, request_count: 319 }] }); },
    dailyCredit: (_c, d, o) => {
      calls.push(['dailyCredit', d, !!(o && o.fresh)]);
      if (scenario === 'manual_stale' && o && o.fresh) {
        return Promise.resolve({ warning: 'data_stale', data: [{ date: today, credit: 0.95 }] });
      }
      if (scenario === 'daily_null_after_fresh') {
        return Promise.resolve({ data: [{ date: today, credit: null }] });
      }
      return Promise.resolve({ data: [{ date: today, credit: scenario === 'regressed_then_fresh' ? 0.99 : 0.972542 }] });
    },
    hourly: (_c, o) => { calls.push(['hourly', !!(o && o.fresh)]); return Promise.resolve({ data: [] }); },
    hourlyCredit: (_c, o) => {
      calls.push(['hourlyCredit', !!(o && o.fresh)]);
      if (scenario === 'manual_stale' && o && o.fresh) {
        // Non-STALE regressed hourlyCredit sum (0.40 < 0.972542) must also be rejected
        return Promise.resolve({ data: [{ ts: 1000, credit: 0.40 }] });
      }
      return Promise.resolve({ data: [{ ts: 1000, credit: 0.50 }, { ts: 2000, credit: 0.472542 }] });
    }
  };

  const unrefTimeout = (fn, ms) => { const t = setTimeout(fn, ms); if (t && t.unref) t.unref(); return t; };
  Object.assign(mockWindow, {
    window: null, self: null, console, setTimeout: unrefTimeout, clearTimeout, Promise, Date, Math, Number, String, Object, Array, JSON, RegExp, Error, isFinite, Set, Map,
    URL, encodeURIComponent, Option: function (text, value) { return { text, value, children: [] }; }
  });
  mockWindow.window = mockWindow;
  mockWindow.self = mockWindow;
  const ctx = vm.createContext(mockWindow);
  for (const rel of ['panel/js/format.js', 'panel/js/config.js', 'panel/js/cache.js', 'panel/js/credit-history.js', 'panel/js/app.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel });
  }
  await flush(80);
  // Scenario 1: Initial load does NOT send fresh=1 and renders 0.97 Credit
  assert.strictEqual(doc.getElementById('kpi-credit').textContent, '0.97');
  assert.ok(calls.some((c) => c[0] === 'byModel' && c[1] === 'today' && c[2] === false));
  assert.ok(calls.every((c) => c[c.length - 1] === false));

  // Scenario 2: Switching to week -> returns to today where Wave 1 gets stale 0.9602 -> keeps 0.97 and auto-recovers 0.99 via fresh=1!
  calls.length = 0;
  scenario = 'regressed_then_fresh';
  doc.querySelector('#period-seg button[data-period="week"]').click();
  await flush(50);
  doc.querySelector('#period-seg button[data-period="today"]').click();
  await flush(80);
  assert.ok(calls.some((c) => c[0] === 'byModel' && c[1] === 'today' && c[2] === true), 'Regressed today response must trigger fresh=1 re-fetch');
  assert.strictEqual(doc.getElementById('kpi-credit').textContent, '0.99');

  // Scenario 3: Manual refresh sends fresh=1 + shows 刷新中(15s) -> 刷新(15s); STALE & non-STALE hourlyCredit regression are both rejected
  calls.length = 0;
  scenario = 'manual_stale';
  const refreshBtn = doc.getElementById('btn-refresh');
  refreshBtn.click();
  assert.strictEqual(refreshBtn.disabled, true);
  assert.strictEqual(refreshBtn.textContent, '刷新中(15s)', 'Manual refresh must immediately indicate in-flight with 15s cooldown');
  await flush(80);
  assert.strictEqual(refreshBtn.textContent, '刷新(15s)', 'After Wave 1 settles, button must switch to 15s cooldown');
  assert.ok(calls.some((c) => c[0] === 'summary' && c[1] === 'today' && c[2] === true));
  assert.ok(calls.some((c) => c[0] === 'byModel' && c[1] === 'today' && c[2] === true));
  assert.ok(calls.some((c) => c[0] === 'hourly' && c[1] === true));
  assert.ok(calls.some((c) => c[0] === 'hourlyCredit' && c[1] === true));
  assert.ok(calls.some((c) => c[0] === 'byModel' && c[1] === 'month' && c[2] === false), 'Manual refresh on today should not force month unless lagging');
  assert.strictEqual(doc.getElementById('kpi-credit').textContent, '0.99', 'Manual refresh returning regressed STALE data must NOT lower today Credit');
  const snapAfter = JSON.parse(storage.get('blueregion-usage.snapshot.v1'));
  assert.strictEqual(snapAfter.usage['today:byModel'].data.data[0].credit, 0.99, 'localStorage must retain fresher 0.99 snapshot');
  assert.strictEqual(snapAfter.usage['today:hourlyCredit'].data.data.reduce((s, h) => s + h.credit, 0).toFixed(6), '0.972542', 'Non-STALE regressed hourlyCredit must not overwrite cached sum');
  const histKey = Object.keys(Object.fromEntries(storage.entries())).find((k) => k.startsWith('blueregion-usage.credit-history.v1.'));
  const ledger = JSON.parse(storage.get(histKey));
  assert.ok(ledger[today].report.used >= 0.99 - 1e-6, 'creditHistory report must not be downgraded to stale 0.95');
  assert.ok(!doc.getElementById('header-notice').classList.contains('hidden'));
  assert.ok(doc.getElementById('header-notice').textContent.includes('已保留同日较新数据'));

  // Scenario 3b: Switching period while dailyCredit returns credit=null for today must NOT overwrite dailyCredit cache or creditHistory
  scenario = 'daily_null_after_fresh';
  doc.querySelector('#period-seg button[data-period="week"]').click();
  await flush(50);
  scenario = 'regressed_then_fresh';
  doc.querySelector('#period-seg button[data-period="today"]').click();
  await flush(80);
  const snapAfterNull = JSON.parse(storage.get('blueregion-usage.snapshot.v1'));
  assert.strictEqual(snapAfterNull.usage['today:dailyCredit'].data.data[0].credit, 0.99, 'dailyCredit null today row must not overwrite fresher 0.99 snap');
  const ledgerAfterNull = JSON.parse(storage.get(histKey));
  assert.ok(ledgerAfterNull[today].report.used >= 0.99 - 1e-6, 'dailyCredit null today row must not downgrade creditHistory');

  // Scenario 4: Cold start (empty storage) where Wave 1 gets 0.9602 but late-wave month today slice gets 0.972542 -> auto-recovers 0.972542!
  storage.clear();
  const doc2 = createDomEnv(htmlSrc);
  const calls2 = [];
  scenario = 'cold_late_mismatch';
  const mockWin2 = Object.assign({}, mockWindow, {
    document: doc2,
    BRU: {
      charts: mockWindow.BRU.charts,
      api: Object.assign({}, mockWindow.BRU.api, {
        summary: (_c, w, o) => {
          calls2.push(['summary', w, !!(o && o.fresh)]);
          return Promise.resolve({ consumer: 'api-key-test01', as_of: 1800, data: { req_tokens: 217713640, cached_tokens: 0, rsp_tokens: 0, cache_hit_rate: 0, request_count: 310 } });
        },
        byModel: (c, w, o) => { calls2.push(['byModel', w, !!(o && o.fresh)]); return mockWindow.BRU.api.byModel(c, w, o); }
      })
    }
  });
  mockWin2.window = mockWin2;
  mockWin2.self = mockWin2;
  const ctx2 = vm.createContext(mockWin2);
  for (const rel of ['panel/js/format.js', 'panel/js/config.js', 'panel/js/cache.js', 'panel/js/credit-history.js', 'panel/js/app.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx2, { filename: rel });
  }
  await flush(80);
  assert.ok(calls2.some((c) => c[0] === 'byModel' && c[1] === 'today' && c[2] === true), 'Late wave mismatch with month today slice must trigger fresh=1 recovery');
  assert.strictEqual(doc2.getElementById('kpi-credit').textContent, '0.97');

  // Scenario 5: Clicking Refresh while Wave 2 (daily) is still in flight interrupts old load and updates #kpi-credit as soon as Wave 1 finishes
  storage.clear();
  const doc3 = createDomEnv(htmlSrc);
  const calls3 = [];
  let resolveSlowDaily = null;
  let dailyReqCount = 0;
  const mockWin3 = Object.assign({}, mockWindow, {
    document: doc3,
    BRU: {
      charts: mockWindow.BRU.charts,
      api: Object.assign({}, mockWindow.BRU.api, {
        summary: (_c, w, o) => {
          calls3.push(['summary', w, !!(o && o.fresh)]);
          const fresh = !!(o && o.fresh);
          return Promise.resolve({ consumer: 'api-key-test01', as_of: fresh ? 2000 : 1800, data: { req_tokens: fresh ? 300000000 : 221039103, cached_tokens: 0, rsp_tokens: 0, cache_hit_rate: 0, request_count: fresh ? 400 : 319 } });
        },
        byModel: (_c, w, o) => {
          calls3.push(['byModel', w, !!(o && o.fresh)]);
          if (w === 'today') {
            const fresh = !!(o && o.fresh);
            const tok = fresh ? 300000000 : 221039103;
            const cred = fresh ? 1.25 : 0.972542;
            return Promise.resolve({ as_of: fresh ? 2000 : 1800, data: [{ model: 'deepseek-v4.1-flash', req_tokens: tok, rsp_tokens: 0, cached_tokens: 0, total_tokens: tok, request_count: 400, share: 1, credit: cred, daily: [{ date: today, req_tokens: tok, rsp_tokens: 0, cached_tokens: 0, total_tokens: tok, credit: cred }] }] });
          }
          return mockWindow.BRU.api.byModel(_c, w, o);
        },
        daily: (_c, d, o) => {
          calls3.push(['daily', d, !!(o && o.fresh)]);
          dailyReqCount++;
          return new Promise((res) => {
            resolveSlowDaily = () => res({ data: [{ date: today, req_tokens: 300000000, rsp_tokens: 0, cached_tokens: 0, request_count: 400 }] });
          });
        }
      })
    }
  });
  mockWin3.window = mockWin3;
  mockWin3.self = mockWin3;
  const ctx3 = vm.createContext(mockWin3);
  for (const rel of ['panel/js/format.js', 'panel/js/config.js', 'panel/js/cache.js', 'panel/js/credit-history.js', 'panel/js/app.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx3, { filename: rel });
  }
  await flush(30);
  // Wave 1 settled (0.97) while initial Wave 2 daily is still pending (state.inFlight === true)
  assert.strictEqual(doc3.getElementById('kpi-credit').textContent, '0.97');
  assert.strictEqual(dailyReqCount, 1);

  const btn3 = doc3.getElementById('btn-refresh');
  btn3.click();
  assert.strictEqual(btn3.disabled, true);
  assert.strictEqual(btn3.textContent, '刷新中(15s)');
  await flush(30);
  // Even BEFORE slow daily?fresh=1 finishes (dailyReqCount === 2 still pending), #kpi-credit & button already updated!
  assert.ok(calls3.some((c) => c[0] === 'byModel' && c[1] === 'today' && c[2] === true), 'Manual refresh during in-flight Wave 2 must NOT be swallowed');
  assert.strictEqual(doc3.getElementById('kpi-credit').textContent, '1.25', 'Wave-1 onFirst must immediately update Today Credit without waiting for slow daily/hourly');
  assert.strictEqual(btn3.textContent, '刷新(15s)', 'Refresh button must drop 刷新中 prefix as soon as Wave 1 completes');
  if (resolveSlowDaily) resolveSlowDaily();
  await flush(30);

  console.log('Today Credit refresh regression tests passed (5/5 scenarios ok)');
})().catch((err) => { console.error(err); process.exit(1); });
