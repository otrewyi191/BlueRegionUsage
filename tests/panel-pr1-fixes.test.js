const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const PANEL = path.join(ROOT, 'panel');

const fmtSrc = fs.readFileSync(path.join(PANEL, 'js/format.js'), 'utf8');
const cacheSrc = fs.readFileSync(path.join(PANEL, 'js/cache.js'), 'utf8');
const cfgSrc = fs.readFileSync(path.join(PANEL, 'js/config.js'), 'utf8');
const chartsSrc = fs.readFileSync(path.join(PANEL, 'js/charts.js'), 'utf8');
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
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children) {
            if (matchesSelector(c, sel)) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      closest(sel) {
        let cur = this;
        while (cur && cur.nodeType === 1) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      contains(target) {
        let cur = target;
        while (cur) { if (cur === this) return true; cur = cur.parentNode; }
        return false;
      },
      addEventListener(evt, fn) { (this._listeners[evt] = this._listeners[evt] || []).push(fn); },
      dispatchEvent(evt) {
        evt = evt || {};
        evt.target = evt.target || this;
        evt.preventDefault = evt.preventDefault || (() => {});
        evt.stopPropagation = evt.stopPropagation || (() => {});
        (this._listeners[evt.type] || []).forEach((fn) => fn.call(this, evt));
      },
      click() { this.dispatchEvent({ type: 'click', target: this }); },
      focus() { doc.activeElement = this; },
      blur() { if (doc.activeElement === this) doc.activeElement = doc.body; },
      select() {},
      matches() { return false; },
      getBoundingClientRect() { return { top: 20, left: 10, right: 250, bottom: 44, width: 240, height: 24 }; }
    };
    el.classList = createClassList(el);
    Object.defineProperty(el, 'className', {
      get() { return el.classList._sync(); },
      set(v) { el._attrs.class = String(v || ''); el.classList = createClassList(el); }
    });
    Object.defineProperty(el, 'textContent', {
      get() {
        if (el.children.length) return el.children.map((c) => c.textContent).join('');
        return el._text;
      },
      set(v) { el._text = String(v == null ? '' : v); el.children = []; }
    });
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._innerHTML || ''; },
      set(v) {
        const raw = String(v == null ? '' : v);
        el._innerHTML = raw;
        el.children = [];
        el._text = raw.replace(/<[^>]+>/g, '');
      }
    });
    return el;
  }

  const documentElement = makeElement('html', { 'data-theme': 'light' });
  const body = makeElement('body');
  const doc = {
    readyState: 'complete',
    documentElement,
    body,
    activeElement: body,
    createElement: (tag) => makeElement(tag),
    createDocumentFragment: () => ({ nodeType: 11, children: [], appendChild(c) { this.children.push(c); return c; } }),
    getElementById(id) {
      let found = null;
      const walk = (n) => {
        for (const c of n.children) {
          if (c.id === id) { found = c; return; }
          walk(c);
          if (found) return;
        }
      };
      walk(body);
      return found;
    },
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener(evt, fn) { (listeners[evt] = listeners[evt] || []).push(fn); },
    dispatchEvent(evt) { (listeners[evt.type] || []).forEach((fn) => fn.call(doc, evt)); }
  };

  const tagRe = /<(\/?)([a-z0-9-]+)([^>]*)>/gi;
  const voidTags = new Set(['meta', 'link', 'input', 'br', 'hr', 'img']);
  const stack = [body];
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    const [, closing, rawTag, attrStr] = m;
    const tag = rawTag.toLowerCase();
    if (tag === 'script' || tag === 'head' || tag === 'html' || tag === 'body' || tag === '!doctype') continue;
    if (closing) {
      while (stack.length > 1 && stack[stack.length - 1].tagName !== tag.toUpperCase()) stack.pop();
      if (stack.length > 1) stack.pop();
      continue;
    }
    const attrs = {};
    attrStr.replace(/([a-z0-9_-]+)(?:\s*=\s*"([^"]*)")?/gi, (_, k, v) => {
      attrs[k] = v !== undefined ? v : '';
      return '';
    });
    const el = makeElement(tag, attrs);
    stack[stack.length - 1].appendChild(el);
    if (!voidTags.has(tag) && !attrStr.trim().endsWith('/')) stack.push(el);
  }
  return doc;
}

const flush = () => new Promise((r) => setTimeout(r, 30));

function createAppHarness(options = {}) {
  const doc = createDomEnv(htmlSrc);
  const storage = new Map(Object.entries(options.storage || {}));
  const chartCalls = [];
  const apiCalls = [];
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

  const storageApi = options.throwingStorage ? {
    getItem() { throw new Error('SecurityError: blocked'); },
    setItem() { throw new Error('SecurityError: blocked'); },
    removeItem() { throw new Error('SecurityError: blocked'); }
  } : {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k)
  };

  let nextApi = options.apiHandlers || {};

  const win = {
    document: doc,
    location: { protocol: 'https:', hostname: 'panel.example.com' },
    isSecureContext: true,
    innerWidth: 1440,
    innerHeight: 900,
    APP_CONFIG: options.appConfig !== undefined ? options.appConfig : {
      gatewayBaseUrl: 'https://gw.example.com',
      apiKey: 'api-key-test1234',
      trendDays: 7,
      theme: 'light',
      numberStyle: 'wan',
      dailyCreditLimit: 50,
      monthlyCreditLimit: 500
    },
    localStorage: storageApi,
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
    getComputedStyle: () => ({ lineHeight: '16px', getPropertyValue: () => '' }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    addEventListener() {},
    confirm: () => true,
    echarts: { init: () => ({ setOption() {}, resize() {}, dispose() {}, isDisposed: () => false, getDom: () => null }) },
    BRU: {}
  };

  const sb = vm.createContext(Object.assign(win, {
    window: win,
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    JSON,
    Map,
    Set,
    Promise,
    Error,
    RegExp,
    URL,
    setTimeout: (fn, ms, ...a) => {
      const t = setTimeout(fn, ms, ...a);
      if (t && typeof t.unref === 'function') t.unref();
      return t;
    },
    clearTimeout,
    // 自动刷新定时器在测试里只占位，避免真实计时器让进程挂住
    setInterval: () => 0,
    clearInterval: () => {}
  }));
  sb.window = sb;

  vm.runInContext(fmtSrc, sb);
  vm.runInContext(cacheSrc, sb);
  vm.runInContext(cfgSrc, sb);
  vm.runInContext(chartsSrc, sb);
  vm.runInContext(histSrc, sb);

  // Wrap charts.trendOption so tests inspect trend limit line updates without losing real option builder
  const realTrendOption = sb.BRU.charts.trendOption;
  sb.BRU.charts.trendOption = (rows, fmt, creditByDate, opts) => {
    const out = realTrendOption(rows, fmt, creditByDate, opts);
    chartCalls.push({ fn: 'trendOption', limit: opts ? opts.limit : null, hasLimitSeries: out.series.some((s) => s.name === '当前日限额') });
    return out;
  };
  sb.BRU.charts.setOption = () => {};

  sb.BRU.api = {
    testConnection: () => Promise.resolve({ ok: true, restricted: false, consumer: 'api-key-test1234', models: [], modelIds: [] }),
    summary: (_c, w, o) => {
      apiCalls.push(['summary', w, !!(o && o.fresh)]);
      if (nextApi.summary) return nextApi.summary(w, o);
      return Promise.resolve({
        consumer: 'api-key-test1234', as_of: 2000,
        data: { req_tokens: 15000000, rsp_tokens: 5000000, cached_tokens: 5000000, cache_hit_rate: 0.3333, request_count: 100 },
        compare: { window: 'yesterday', req_tokens: 0, rsp_tokens: 0, cached_tokens: 0, request_count: 0 }
      });
    },
    byModel: (_c, w, o) => {
      apiCalls.push(['byModel', w, !!(o && o.fresh)]);
      if (nextApi.byModel) return nextApi.byModel(w, o);
      return Promise.resolve({
        as_of: 2000,
        data: [{ model: 'deepseek-v4-pro', provider: '火山', req_tokens: 15000000, rsp_tokens: 5000000, cached_tokens: 5000000, total_tokens: 20000000, request_count: 100, share: 1, credit: 4.5, daily: [{ date: today, total_tokens: 20000000, credit: 4.5 }] }]
      });
    },
    byProvider: (_c, w, o) => {
      apiCalls.push(['byProvider', w, !!(o && o.fresh)]);
      if (nextApi.byProvider) return nextApi.byProvider(w, o);
      return Promise.resolve({ data: [{ provider: '火山', total_tokens: 20000000, request_count: 100, share: 1 }] });
    },
    performance: () => Promise.resolve({ data: [{ model: 'deepseek-v4-pro', ttft_avg_ms: 420, samples_min: 10 }] }),
    daily: (_c, d, o) => {
      apiCalls.push(['daily', d, !!(o && o.fresh)]);
      if (nextApi.daily) return nextApi.daily(d, o);
      return Promise.resolve({ data: [{ date: today, req_tokens: 15000000, rsp_tokens: 5000000, cached_tokens: 5000000, request_count: 100, complete: false }] });
    },
    dailyCredit: (_c, d, o) => {
      apiCalls.push(['dailyCredit', d, !!(o && o.fresh)]);
      if (nextApi.dailyCredit) return nextApi.dailyCredit(d, o);
      return Promise.resolve({ data: [{ date: today, credit: 4.5 }] });
    },
    hourly: (_c, o) => {
      apiCalls.push(['hourly', !!(o && o.fresh)]);
      if (nextApi.hourly) return nextApi.hourly(o);
      return Promise.resolve({ data: [{ ts: 1700000000, req_tokens: 15000000, rsp_tokens: 5000000, cached_tokens: 5000000, request_count: 100, complete: false }] });
    },
    hourlyCredit: (_c, o) => {
      apiCalls.push(['hourlyCredit', !!(o && o.fresh)]);
      if (nextApi.hourlyCredit) return nextApi.hourlyCredit(o);
      return Promise.resolve({ data: [{ ts: 1700000000, credit: 4.5 }] });
    }
  };

  vm.runInContext(appSrc, sb);
  return {
    doc, sb, storage, chartCalls, apiCalls, today,
    setHandlers(h) { nextApi = h || {}; }
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

(async () => {
  // 1. config.js validation localized Chinese labels & load() explicit cleared limit override
  {
    const sb = vm.createContext({
      window: {
        APP_CONFIG: { dailyCreditLimit: 99, weeklyCreditLimit: 200, monthlyCreditLimit: 800 },
        localStorage: {
          _d: { 'blueregion-usage.config.v1': JSON.stringify({ dailyCreditLimit: null, weeklyCreditLimit: '', monthlyCreditLimit: 0 }) },
          getItem(k) { return k in this._d ? this._d[k] : null; },
          setItem(k, v) { this._d[k] = String(v); },
          removeItem(k) { delete this._d[k]; }
        }
      },
      URL
    });
    sb.window.window = sb.window;
    vm.runInContext(cfgSrc, sb);

    const bad = sb.window.BRU.config.validate({
      gatewayBaseUrl: 'https://gw.example.com',
      apiKey: 'api-key-test',
      trendDays: 0,
      dailyCreditLimit: -5,
      weeklyCreditLimit: -1,
      monthlyCreditLimit: -2
    });
    assert.strictEqual(bad.ok, false);
    assert(bad.errors.includes('趋势天数（trendDays）必须在 1-15 之间'));
    assert(bad.errors.includes('每日 Credit 限额必须是非负数字'));
    assert(bad.errors.includes('每周 Credit 限额必须是非负数字'));
    assert(bad.errors.includes('每月 Credit 限额必须是非负数字'));

    const loaded = sb.window.BRU.config.load();
    assert.strictEqual(loaded.dailyCreditLimit, null, 'explicit null in localStorage must override APP_CONFIG limit');
    assert.strictEqual(loaded.weeklyCreditLimit, null, 'explicit empty string in localStorage must override APP_CONFIG limit');
    assert.strictEqual(loaded.monthlyCreditLimit, 0, 'explicit 0 limit must be preserved');
  }

  // 2. charts.js modelBarOption sets splitNumber and hideOverlap to prevent X-axis tick overlap
  {
    const sb = vm.createContext({
      window: {},
      document: { documentElement: { getAttribute: () => 'light' } },
      addEventListener() {},
      setTimeout,
      clearTimeout
    });
    sb.window = sb;
    vm.runInContext(fmtSrc, sb);
    vm.runInContext(chartsSrc, sb);
    const opt = sb.BRU.charts.modelBarOption(
      [{ model: 'm1', total_tokens: 800000000, req_tokens: 790000000, cached_tokens: 700000000, rsp_tokens: 10000000, request_count: 10 }],
      { abbrev: (v) => sb.BRU.format.abbrev(v, 'wan'), fullNumber: sb.BRU.format.fullNumber },
      520
    );
    assert.strictEqual(opt.xAxis.splitNumber, 4);
    assert.strictEqual(opt.xAxis.axisLabel.hideOverlap, true);
  }

  // 3. Per-section cache preload & period switch isolation + #card-hourly loading skeleton
  {
    const env = createAppHarness();
    await flush();
    assert.strictEqual(env.doc.getElementById('kpi-total-tokens').textContent, '2000.0 万');

    // Switch to 'week' while week cache is completely absent (month:byModel still cached later) -> must show skeletons, NOT stale today values
    const weekSumDef = deferred();
    const weekBmDef = deferred();
    env.setHandlers({
      byModel: (w) => w === 'week' ? weekBmDef.promise : Promise.resolve({
        as_of: 2100,
        data: [{ model: 'm-month', provider: '火山', req_tokens: 30000000, rsp_tokens: 10000000, cached_tokens: 0, total_tokens: 40000000, request_count: 200, share: 1, credit: 99.5, daily: [{ date: env.today, total_tokens: 40000000, credit: 99.5 }] }]
      }),
      summary: (w) => w === 'week' ? weekSumDef.promise : Promise.resolve({
        consumer: 'api-key-test1234', as_of: 2100,
        data: { req_tokens: 30000000, rsp_tokens: 10000000, cached_tokens: 0, cache_hit_rate: 0, request_count: 200 },
        compare: { window: 'prev_week', req_tokens: 0, rsp_tokens: 0, cached_tokens: 0, request_count: 0 }
      })
    });

    env.doc.querySelector('#period-seg button[data-period="week"]').click();
    assert.strictEqual(env.doc.getElementById('kpi-requests').textContent, '…', 'summary KPIs must enter loading on cache-miss period switch');
    assert.strictEqual(env.doc.getElementById('kpi-credit').textContent, '…', 'Credit KPI must enter loading on cache-miss period switch');
    assert.strictEqual(env.doc.getElementById('last-updated').textContent, '--', 'last-updated must clear on uncached switch');
    assert(env.doc.querySelector('#card-trend .card-state').classList.contains('state-loading'));
    assert(env.doc.querySelector('#card-model .card-state').classList.contains('state-loading'));
    assert(env.doc.querySelector('#card-table .card-state').classList.contains('state-loading'));
    assert(env.doc.querySelector('#card-provider .card-state').classList.contains('state-loading'));

    weekSumDef.resolve({
      consumer: 'api-key-test1234', as_of: 2200,
      data: { req_tokens: 20000000, rsp_tokens: 5000000, cached_tokens: 0, cache_hit_rate: 0, request_count: 150 },
      compare: { window: 'prev_week', req_tokens: 0, rsp_tokens: 0, cached_tokens: 0, request_count: 0 }
    });
    weekBmDef.resolve({
      as_of: 2200,
      data: [{ model: 'm-week', provider: '火山', req_tokens: 20000000, rsp_tokens: 5000000, cached_tokens: 0, total_tokens: 25000000, request_count: 150, share: 1, credit: 25.5, daily: [{ date: env.today, total_tokens: 25000000, credit: 25.5 }] }]
    });
    await flush();

    // Switch to 'month' when ONLY month:byModel exists in cache (month:summary missing) -> summary KPIs show '…', Credit & Table render month
    const monthSumDef = deferred();
    env.setHandlers({
      summary: (w) => w === 'month' ? monthSumDef.promise : Promise.resolve({
        consumer: 'api-key-test1234', as_of: 2300,
        data: { req_tokens: 1, rsp_tokens: 1, cached_tokens: 0, cache_hit_rate: 0, request_count: 1 }, compare: {}
      })
    });
    env.doc.querySelector('#period-seg button[data-period="month"]').click();
    assert.strictEqual(env.doc.getElementById('kpi-total-tokens').textContent, '…', 'uncached month summary must NOT keep week tokens');
    assert.strictEqual(env.doc.getElementById('kpi-credit').textContent, '99.50/500', 'cached month:byModel can render Credit KPI immediately');
    assert(env.doc.querySelector('#card-trend .card-state').classList.contains('state-loading'));
    assert(env.doc.querySelector('#card-table .card-state').classList.contains('state-ready'));

    monthSumDef.resolve({
      consumer: 'api-key-test1234', as_of: 2300,
      data: { req_tokens: 30000000, rsp_tokens: 10000000, cached_tokens: 0, cache_hit_rate: 0, request_count: 200 },
      compare: { window: 'prev_month', req_tokens: 0, rsp_tokens: 0, cached_tokens: 0, request_count: 0 }
    });
    await flush();

    // Cold today hourly cache + cached summary must set #card-hourly to state-loading (regression fix for inverted !preloaded)
    const snapKey = 'blueregion-usage.snapshot.v1';
    const rawSnap = JSON.parse(env.storage.get(snapKey));
    delete rawSnap.usage['today:hourly'];
    delete rawSnap.usage['today:byModel'];
    env.storage.set(snapKey, JSON.stringify(rawSnap));
    const hourlyDef = deferred();
    env.setHandlers({ hourly: () => hourlyDef.promise });
    env.doc.querySelector('#period-seg button[data-period="today"]').click();
    assert(env.doc.querySelector('#card-hourly .card-state').classList.contains('state-loading'), '#card-hourly must show loading skeleton when hourly cache misses');
    assert.strictEqual(env.doc.getElementById('kpi-credit').textContent, '…', 'missing today:byModel must put Credit KPI in loading even if today:summary cached');
    hourlyDef.resolve({ data: [{ ts: 1700000000, req_tokens: 15000000, rsp_tokens: 5000000, cached_tokens: 5000000, request_count: 100 }] });
    await flush();
  }

  // 4. Quota limit validation, Esc clears error, save syncs trend chart immediately & persists cleared limit
  {
    const env = createAppHarness();
    await flush();
    env.chartCalls.length = 0;

    env.doc.getElementById('btn-quota-config').click();
    env.doc.getElementById('q-daily-limit').value = '-5';
    env.doc.getElementById('q-save').click();
    assert(!env.doc.getElementById('q-msg').classList.contains('hidden'));
    assert.strictEqual(env.doc.getElementById('q-msg').textContent, '每日 Credit 限额必须是非负数字');

    env.doc.dispatchEvent({ type: 'keydown', key: 'Escape', keyCode: 27 });
    assert(env.doc.getElementById('quota-form').classList.contains('hidden'));
    assert(env.doc.getElementById('q-msg').classList.contains('hidden'), 'Esc closing quota form should clear validation error');

    env.doc.getElementById('btn-quota-config').click();
    env.doc.getElementById('q-daily-limit').value = '10';
    env.doc.getElementById('q-weekly-limit').value = '50';
    env.doc.getElementById('q-monthly-limit').value = '200';
    env.doc.getElementById('q-save').click();
    assert.strictEqual(env.chartCalls.length > 0, true, 'applyLimits must trigger trend chart redraw');
    assert.strictEqual(env.chartCalls[env.chartCalls.length - 1].limit, 10);
    assert.strictEqual(env.chartCalls[env.chartCalls.length - 1].hasLimitSeries, true);

    env.doc.getElementById('btn-quota-config').click();
    env.doc.getElementById('q-daily-limit').value = '';
    env.doc.getElementById('q-weekly-limit').value = '';
    env.doc.getElementById('q-monthly-limit').value = '';
    env.doc.getElementById('q-save').click();
    assert.strictEqual(env.chartCalls[env.chartCalls.length - 1].limit, null);
    assert.strictEqual(env.chartCalls[env.chartCalls.length - 1].hasLimitSeries, false);
    const savedCfg = JSON.parse(env.storage.get('blueregion-usage.config.v1'));
    assert.strictEqual(savedCfg.dailyCreditLimit, null);
  }

  // 5. Settings drawer: numberStyle round-trip immediately updates KPI cards, URL trailing slash stripped, set-clear reloads config.js & falls back when absent
  {
    const env = createAppHarness();
    await flush();
    env.doc.getElementById('btn-settings').click();
    env.doc.getElementById('set-url').value = 'https://gw.example.com///';
    env.doc.getElementById('set-numstyle').value = 'intl';
    env.doc.getElementById('set-save').click();
    assert.strictEqual(env.doc.getElementById('kpi-total-tokens').textContent, '20.0M');
    const saved1 = JSON.parse(env.storage.get('blueregion-usage.config.v1'));
    assert.strictEqual(saved1.gatewayBaseUrl, 'https://gw.example.com');

    env.doc.getElementById('btn-settings').click();
    env.doc.getElementById('set-numstyle').value = 'wan';
    env.doc.getElementById('set-save').click();
    assert.strictEqual(env.doc.getElementById('kpi-total-tokens').textContent, '2000.0 万', 'restoring wan numberStyle must update KPI cards immediately');
    await flush();

    // Test set-clear restores APP_CONFIG immediately
    env.doc.getElementById('btn-settings').click();
    env.doc.getElementById('set-clear').click();
    assert.strictEqual(env.storage.has('blueregion-usage.config.v1'), false);
    assert.strictEqual(env.doc.documentElement.getAttribute('data-theme'), 'light');
    await new Promise((r) => setTimeout(r, 650)); // allow set-save 600ms timer to flush cleanly

    // Test set-clear when APP_CONFIG has no valid credentials switches to onboarding
    const noAppCfgEnv = createAppHarness({
      appConfig: {},
      storage: {
        'blueregion-usage.config.v1': JSON.stringify({ gatewayBaseUrl: 'https://gw.example.com', apiKey: 'api-key-test1234', theme: 'light', numberStyle: 'wan' })
      }
    });
    await flush();
    noAppCfgEnv.doc.getElementById('btn-settings').click();
    noAppCfgEnv.doc.getElementById('set-clear').click();
    assert(!noAppCfgEnv.doc.getElementById('view-onboarding').classList.contains('hidden'));
    assert(noAppCfgEnv.doc.getElementById('view-panel').classList.contains('hidden'));
    assert.strictEqual(noAppCfgEnv.doc.getElementById('onboard-error').textContent, '已清除浏览器中保存的配置，请重新配置网关地址与 API Key');
  }

  // 6. Header theme switcher persists to localStorage and survives reload
  {
    const env = createAppHarness();
    await flush();
    env.doc.getElementById('theme-dark').click();
    assert.strictEqual(env.doc.documentElement.getAttribute('data-theme'), 'dark');
    const persisted = JSON.parse(env.storage.get('blueregion-usage.config.v1'));
    assert.strictEqual(persisted.theme, 'dark');

    const envReloaded = createAppHarness({ storage: Object.fromEntries(env.storage.entries()) });
    await flush();
    assert.strictEqual(envReloaded.doc.documentElement.getAttribute('data-theme'), 'dark');
    assert(envReloaded.doc.getElementById('theme-dark').classList.contains('active'));
  }

  // 7. Throwing localStorage must not crash init()
  {
    const env = createAppHarness({ throwingStorage: true });
    await flush();
    assert.strictEqual(env.doc.getElementById('kpi-total-tokens').textContent, '2000.0 万');
  }

  // 8. Manual refresh error clears '刷新中…', catch restores prior timestamp, isSummaryRegressed accepts fresh downgrade & no hardcoded '60 秒缓存' copy
  {
    const env = createAppHarness();
    await flush();
    assert.strictEqual(env.doc.getElementById('last-updated').textContent.startsWith('更新于 '), true);

    // Case A: manual refresh where summary fails & no summary snap exists
    env.storage.delete('blueregion-usage.snapshot.v1');
    env.setHandlers({
      summary: () => Promise.reject({ status: 404, code: 'http', message: 'not found' })
    });
    env.doc.getElementById('btn-refresh').click();
    await flush();
    assert.notStrictEqual(env.doc.getElementById('last-updated').textContent, '刷新中…', 'summary failure must not stay stuck at 刷新中…');
    assert.strictEqual(env.doc.getElementById('last-updated').textContent, '--');

    // Case B: manual refresh where async orchestration throws into loadAll().catch() restores prior timestamp
    const crashEnv = createAppHarness();
    await flush();
    const initialUpdated = crashEnv.doc.getElementById('last-updated').textContent;
    assert(initialUpdated.startsWith('更新于 '));
    crashEnv.sb.BRU.api.summary = () => Promise.resolve({ consumer: 'api-key-test1234', as_of: 2500 }); // missing data throws inside applyFirst -> enters .catch
    crashEnv.doc.getElementById('btn-refresh').click();
    await flush();
    assert.strictEqual(crashEnv.doc.getElementById('last-updated').textContent, initialUpdated, '.catch must restore previous timestamp from 刷新中…');

    // Case C: manual refresh (fresh=1) accepts genuine non-stale downward summary revision with newer as_of, rejects older/stale
    const revEnv = createAppHarness();
    await flush();
    assert.strictEqual(revEnv.doc.getElementById('kpi-requests').textContent, '100');
    revEnv.sb.BRU.api.summary = () => Promise.resolve({
      consumer: 'api-key-test1234', as_of: 3000,
      data: { req_tokens: 12000000, rsp_tokens: 3000000, cached_tokens: 5000000, cache_hit_rate: 0.4167, request_count: 85 },
      compare: { window: 'yesterday', req_tokens: 0, rsp_tokens: 0, cached_tokens: 0, request_count: 0 }
    });
    revEnv.doc.getElementById('btn-refresh').click();
    await flush();
    assert.strictEqual(revEnv.doc.getElementById('kpi-requests').textContent, '85', 'manual fresh refresh with newer non-stale as_of should accept downward correction');

    // Case D: first.summary failure without cache clears state.cache.kpi so later set-save numberStyle change does not revive '--' KPIs
    env.doc.getElementById('btn-settings').click();
    env.doc.getElementById('set-numstyle').value = 'intl';
    env.doc.getElementById('set-save').click();
    assert.strictEqual(env.doc.getElementById('kpi-total-tokens').textContent, '--', 'errored KPI must not revive stale numbers on settings save');
    await new Promise((r) => setTimeout(r, 650));

    // Case E: clicking set-save then set-clear within 600ms when APP_CONFIG is empty cancels the 600ms timer without crashing
    const raceEnv = createAppHarness({
      appConfig: {},
      storage: {
        'blueregion-usage.config.v1': JSON.stringify({ gatewayBaseUrl: 'https://gw.example.com', apiKey: 'api-key-test1234', theme: 'light', numberStyle: 'wan' })
      }
    });
    await flush();
    raceEnv.doc.getElementById('btn-settings').click();
    raceEnv.doc.getElementById('set-numstyle').value = 'intl';
    raceEnv.doc.getElementById('set-save').click();
    raceEnv.doc.getElementById('set-clear').click();
    assert(!raceEnv.doc.getElementById('view-onboarding').classList.contains('hidden'));
    const callsAfterClear = raceEnv.apiCalls.length;
    await new Promise((r) => setTimeout(r, 650));
    assert(!raceEnv.doc.getElementById('view-onboarding').classList.contains('hidden'), 'cancelled save timer must not revive panel or crash');
    assert.strictEqual(raceEnv.apiCalls.length, callsAfterClear, 'cancelled save timer must not fire loadAll after set-clear');

    // Case F: switching apiKey in set-save resets old account memory caches immediately
    const switchEnv = createAppHarness();
    await flush();
    assert.strictEqual(switchEnv.doc.getElementById('kpi-total-tokens').textContent, '2000.0 万');
    switchEnv.doc.getElementById('btn-settings').click();
    switchEnv.doc.getElementById('set-key').value = 'api-key-other9999';
    switchEnv.doc.getElementById('set-numstyle').value = 'intl';
    switchEnv.doc.getElementById('set-save').click();
    assert.notStrictEqual(switchEnv.doc.getElementById('kpi-total-tokens').textContent, '20.0M', 'switching apiKey must reset old account KPI cache instead of re-rendering it');
    await new Promise((r) => setTimeout(r, 650));
    await flush();

    assert.strictEqual(appSrc.includes('60 秒缓存'), false, 'stale notice must not hardcode 60s cache duration');
  }

  console.log('PR1 frontend bugfix tests passed (all 8 test groups + hardening cases ok)');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
