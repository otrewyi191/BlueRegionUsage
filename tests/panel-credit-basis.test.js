/**
 * 网关系数口径（creditBasis: 'gateway'）单测：
 *  - routeEntry 优先匹配「厂商前缀/模型」精确路由
 *  - gatewayRowStat 的 missing 按 (模型, 厂商) 合并，不把天数当模型数
 *  - seriesCredit 用 daily-credit/hourly-credit 的 groups 逐厂商取当日生效系数
 *  - 每日历史账本按口径隔离（gateway 账本不混入成本价账本）
 *  - dateOfTs 字符串分支统一按 UTC+8 取日
 *  - by-model 行带 provider 时展示名按实际供应商匹配目录；无 provider 回退旧规则；重名消歧不产生两行同名
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STORAGE_KEY = 'blueregion-usage.config.v1';

function makeElement(tag) {
  const classes = new Set();
  const el = {
    tagName: tag, children: [], _text: '', _html: '', className: '', title: '', value: '', disabled: false,
    style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' }, attrs: {}, listeners: {}, parentNode: null,
    clientWidth: 0, offsetWidth: 0, offsetHeight: 0,
    classList: {
      add(...c) { c.forEach((x) => classes.add(x)); },
      remove(...c) { c.forEach((x) => classes.delete(x)); },
      contains(c) { return classes.has(c); },
      toggle(c, force) {
        if (force === undefined) { if (classes.has(c)) { classes.delete(c); return false; } classes.add(c); return true; }
        if (force) classes.add(c); else classes.delete(c); return !!force;
      },
    },
    get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text + this._html.replace(/<[^>]+>/g, ''); },
    set textContent(v) { this._text = String(v); this._html = ''; this.children = []; },
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v); this._text = ''; this.children = []; },
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    removeAttribute(k) { delete this.attrs[k]; },
    hasAttribute(k) { return k in this.attrs; },
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
    click() { (this.listeners.click || []).forEach((fn) => fn.call(this, { target: this })); },
    querySelector(sel) { this._qs = this._qs || {}; if (!this._qs[sel]) this._qs[sel] = makeElement('div'); return this._qs[sel]; },
    querySelectorAll() { return []; },
    replaceChildren() {}, append() {}, prepend() {}, remove() {}, add() {}, focus() {}, blur() {},
    scrollIntoView() {}, contains() { return false; }, closest() { return null; }, insertBefore() {},
    getBoundingClientRect() { return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }; },
  };
  return el;
}

function makeDocument() {
  const byId = new Map();
  const periodBtns = ['today', 'week', 'month'].map((p) => { const b = makeElement('button'); b.setAttribute('data-period', p); return b; });
  return {
    readyState: 'complete',
    documentElement: makeElement('html'),
    body: makeElement('body'),
    createElement: (tag) => makeElement(tag),
    getElementById(id) { if (!byId.has(id)) { const e = makeElement('div'); e.id = id; byId.set(id, e); } return byId.get(id); },
    querySelector(sel) { return this.getElementById(sel.replace(/^#/, '')); },
    querySelectorAll(sel) { return sel === '#period-seg button' ? periodBtns : []; },
    addEventListener() {},
  };
}

function makeStorage(initial) {
  const m = new Map(Object.entries(initial || {}));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

function ledgerKey(cfg) {
  return 'blueregion-usage.credit-history.v1.' +
    crypto.createHash('sha256').update(cfg.gatewayBaseUrl + '\n' + cfg.apiKey).digest('hex');
}

const summaryBody = () => ({
  object: 'usage_summary', date: new Date().toISOString().slice(0, 10), timezone: 'Asia/Shanghai', consumer: 'api-key-test1234',
  data: { req_tokens: 1000, rsp_tokens: 100, total_tokens: 1100, cached_tokens: 0, cache_hit_rate: null, request_count: 10 },
  compare: { window: 'yesterday', req_tokens: 0, rsp_tokens: 0, cached_tokens: 0, request_count: 0 },
  as_of: Math.floor(Date.now() / 1000),
});
const listBody = (data) => ({ object: 'list', data });
const modelsBody = (models) => ({
  object: 'list', consumer: 'api-key-test1234',
  data: models.map((m) => ({ id: m.id, object: 'model', name: m.name, owned_by: m.ownedBy, credit: m.credit, credit_history: m.history || [] })),
});

async function run({ config = {}, models = [], byModel = [], dailyCredit = [], hourlyCredit = [], hourly = [], storageExtra = {} }) {
  const document = makeDocument();
  const chartOptions = [];
  const storage = makeStorage(Object.assign({}, storageExtra, {
    [STORAGE_KEY]: JSON.stringify(Object.assign({ gatewayBaseUrl: 'https://gw.example', apiKey: 'api-key-test1234', creditBasis: 'gateway' }, config)),
  }));
  let pending = 0;
  let fetchErr = null;
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const routes = {
    '/v1/models': { body: modelsBody(models) },
    '/v1/usage/summary': { body: summaryBody() },
    '/v1/usage/daily': { body: listBody([{ date: today, req_tokens: 1000, rsp_tokens: 100, cached_tokens: 0, request_count: 10, complete: false }]) },
    '/v1/usage/hourly': { body: listBody(hourly) },
    '/v1/usage/daily-credit': { body: listBody(dailyCredit) },
    '/v1/usage/hourly-credit': { body: listBody(hourlyCredit) },
    '/v1/usage/by-model': { body: Object.assign({ object: 'list' }, { data: byModel }) },
    '/v1/usage/by-provider': { body: listBody([{ provider: '火山', req_tokens: 1000, rsp_tokens: 100, cached_tokens: 0, total_tokens: 1100, request_count: 10, share: 1 }]) },
    '/v1/usage/performance': { body: listBody([]) },
  };
  const sandbox = {
    console, URL, AbortController, setTimeout, clearTimeout, crypto: globalThis.crypto, TextEncoder,
    // 自动刷新定时器在测试里只占位，避免真实计时器让进程挂住
    setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    Option: function (text, value) { return { text, value }; },
    ResizeObserver: function () { this.observe = () => {}; this.disconnect = () => {}; },
    document, location: { protocol: 'file:' }, localStorage: storage, confirm: () => false, addEventListener() {},
    echarts: { init: () => ({ setOption(o) { chartOptions.push(o); }, dispose() {}, resize() {}, isDisposed: () => false, getDom: () => makeElement('div') }) },
    fetch(url) {
      const u = new URL(url);
      const base = u.pathname;
      const entry = routes[base] || { body: listBody([]) };
      pending++;
      return new Promise((resolve) => {
        setTimeout(() => {
          pending--;
          resolve({ ok: true, status: 200, text: async () => JSON.stringify(entry.body) });
        }, 3);
      });
    },
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const f of ['js/config.js', 'js/format.js', 'js/cache.js', 'js/api.js', 'js/charts.js', 'js/credit-history.js', 'js/app.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'panel', f), 'utf8'), ctx, { filename: f });
  }
  while (pending > 0) await sleep(3);
  await sleep(80);
  while (pending > 0) await sleep(3);
  await sleep(30);
  const $ = (id) => document.getElementById(id);
  return { $, storage, chartOptions, today, fetchErr, document, window: sandbox };
}

function trendCreditValues(chartOptions) {
  const values = [];
  chartOptions.forEach((o) => (o.series || []).forEach((s) => { if (s.name === 'Credit') values.push(...(s.data || [])); }));
  return values;
}

(async () => {
  let passed = 0;
  async function scenario(name, fn) {
    try {
      await fn();
      passed++;
      console.log('ok - ' + name);
    } catch (e) {
      console.error('not ok - ' + name);
      throw e;
    }
  }

  await scenario('gateway basis: vendor-exact route coefficient, missing aggregated per (model, vendor)', async () => {
    const d = '2026-12-17';
    const row = {
      model: 'glm-5.4', req_tokens: 28000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 28000000, request_count: 2, share: 1,
      credit: 999, credit_breakdown: null,
      daily: [{ date: d, req_tokens: 28000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 28000000, credit: 999 }],
      routes: [
        { provider: '火山', total_tokens: 3000000, daily: [{ date: '2026-12-16', total_tokens: 1000000 }, { date: d, total_tokens: 2000000 }] },
        { provider: '百度', total_tokens: 25000000, daily: [{ date: '2026-12-16', total_tokens: 10000000 }, { date: d, total_tokens: 15000000 }] },
      ],
    };
    const h = await run({
      models: [{ id: 'volcengine/glm-5.4', credit: 1.25, history: [{ from: '2026-12-07', credit: 1.25 }] },
        { id: 'zhipu/glm-5.4', credit: 1.5, history: [{ from: '2026-12-07', credit: 1.5 }] }],
      byModel: [row],
    });
    assert.strictEqual(h.$('kpi-credit').textContent, '3.75'); // 3M x 1.25 / 1e6
    assert.strictEqual(h.$('kpi-credit-warn').textContent, '⚠ 1 个模型缺 Credit 计量数据，用量未计入');
    const title = h.$('kpi-credit-warn').title;
    assert((title.match(/百度/g) || []).length === 1, 'unresolved vendor should appear once, not once per day: ' + title);
    assert(title.includes('25.00M Tokens'), 'missing tokens should be summed across days: ' + title);
    const cells = h.$('model-tbody').children[0].children.map((c) => c.textContent);
    assert.strictEqual(cells[8], '3.75');
  });

  await scenario('gateway basis: daily-credit / hourly-credit groups use per-vendor effective coefficient (UTC+8 date)', async () => {
    // 日期取当天（趋势图横轴来自 /v1/usage/daily 的今日行），避免用例随真实日期失效
    const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const ts = new Date(Date.parse(d + 'T00:30:00+08:00')).toISOString(); // UTC+8 当天 00:30（字符串分支也要按 UTC+8 取日）
    const h = await run({
      models: [{ id: 'zhipu/glm-5.4', credit: 1.5, history: [{ from: '2020-01-01', credit: 1.75 }, { from: d, credit: 1.5 }] }],
      dailyCredit: [{ date: d, credit: 0, groups: [{ model: 'glm-5.4', provider: '智谱', tokens: 5000000 }] }],
      hourlyCredit: [{ ts, credit: 0, groups: [{ model: 'glm-5.4', provider: '智谱', tokens: 2000000 }] }],
      hourly: [{ ts, req_tokens: 2000000, rsp_tokens: 0, cached_tokens: 0, request_count: 1, complete: false }],
    });
    const vals = trendCreditValues(h.chartOptions);
    assert(vals.some((v) => v === 7.5), 'daily credit 5M x 1.5 = 7.5 expected in chart data, got ' + JSON.stringify(vals));
    assert(vals.some((v) => v === 3), 'hourly credit 2M x 1.5 = 3 expected in chart data, got ' + JSON.stringify(vals));
  });

  await scenario('gateway basis: daily history ledger is isolated from the cost-basis ledger', async () => {
    const cfg = { gatewayBaseUrl: 'https://gw.example', apiKey: 'api-key-test1234' };
    const baseKey = ledgerKey(cfg);
    const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const serverLedger = {};
    serverLedger['2026-12-16'] = { report: { used: 999, closed: true, at: 123 } };
    const h = await run({
      models: [{ id: 'glm-5.3-flash', credit: 0.5, history: [{ from: '2026-09-14', credit: 0.5 }] }],
      byModel: [{ model: 'glm-5.3-flash', req_tokens: 10000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 10000000, request_count: 1, share: 1,
        credit: 1, daily: [{ date: d, req_tokens: 10000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 10000000, credit: 1 }] }],
      storageExtra: { [baseKey]: JSON.stringify(serverLedger) },
    });
    const savedServer = JSON.parse(h.storage.getItem(baseKey));
    assert.strictEqual(savedServer['2026-12-16'].report.used, 999, 'server ledger must stay untouched');
    const gwLedger = JSON.parse(h.storage.getItem(baseKey + '.gateway') || '{}');
    assert(!JSON.stringify(gwLedger).includes('999'), 'gateway ledger must not contain cost-basis values: ' + JSON.stringify(gwLedger));
  });

  await scenario('by-model provider: 展示名按实际供应商归属目录，歧义不猜', async () => {
    const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const row = (model, provider, tokens) => ({
      model, provider, req_tokens: tokens, rsp_tokens: 0, cached_tokens: 0, total_tokens: tokens, request_count: 1, share: 1,
      credit: 1, daily: [{ date: d, req_tokens: tokens, rsp_tokens: 0, cached_tokens: 0, total_tokens: tokens, credit: 1 }],
    });
    const h = await run({
      models: [
        { id: 'volcengine/glm-5.4', name: 'GLM 火山', credit: 1.25, history: [{ from: '2020-01-01', credit: 1.25 }] },
        { id: 'zhipu/glm-5.4', name: 'GLM 智谱', credit: 1.5, history: [{ from: '2020-01-01', credit: 1.5 }] },
      ],
      byModel: [row('glm-5.4', '智谱', 3000000), row('volcengine/glm-5.4', '火山', 2000000), row('glm-5.4', null, 1000000)],
    });
    const dbg = h.window.__BRU_DEBUG_MODELS();
    assert.strictEqual(dbg.rows[0].matchedCatalogId, 'zhipu/glm-5.4', '实际供应商应优先于目录顺序');
    assert.strictEqual(dbg.rows[0].displayName, 'GLM 智谱');
    assert.strictEqual(dbg.rows[1].matchedCatalogId, 'volcengine/glm-5.4');
    // 无 provider 且目录里有多个厂商条目：不猜厂商，不匹配（否则会按目录顺序错挂到别家）
    assert.strictEqual(dbg.rows[2].matchedCatalogId, null, '歧义时不应匹配任何厂商条目');
    assert.strictEqual(dbg.rows[2].displayName, null);
    const names = h.$('model-tbody').children.map((tr) => tr.children[0].textContent).sort();
    assert.deepStrictEqual(names, ['GLM 智谱', 'GLM 火山', 'glm-5.4'].sort(),
      '歧义行显示原始 id，其余按实际供应商归属：' + JSON.stringify(names));
  });

  await scenario('by-model 无 provider: 目录里同名条目唯一时仍正常匹配', async () => {
    const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const h = await run({
      models: [{ id: 'volcengine/glm-5.4', name: 'GLM 火山', credit: 1.25, history: [{ from: '2020-01-01', credit: 1.25 }] }],
      byModel: [{ model: 'glm-5.4', provider: null, req_tokens: 1000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 1000000, request_count: 1, share: 1,
        credit: 1, daily: [{ date: d, req_tokens: 1000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 1000000, credit: 1 }] }],
    });
    const dbg = h.window.__BRU_DEBUG_MODELS();
    assert.strictEqual(dbg.rows[0].matchedCatalogId, 'volcengine/glm-5.4', '候选唯一时不算歧义');
    assert.strictEqual(dbg.rows[0].displayName, 'GLM 火山');
  });

  await scenario('by-model provider: label 自带厂商前缀时不被同厂商另一前缀的目录顺序带偏', async () => {
    const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const h = await run({
      models: [
        { id: 'bigmodel/glm-5.4', name: 'GLM 智谱 bigmodel', credit: 1.4, history: [{ from: '2020-01-01', credit: 1.4 }] },
        { id: 'zhipu/glm-5.4', name: 'GLM 智谱 zhipu', credit: 1.5, history: [{ from: '2020-01-01', credit: 1.5 }] },
      ],
      byModel: [{ model: 'zhipu/glm-5.4', provider: '智谱', req_tokens: 1000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 1000000, request_count: 1, share: 1,
        credit: 1, daily: [{ date: d, req_tokens: 1000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 1000000, credit: 1 }] }],
    });
    const dbg = h.window.__BRU_DEBUG_MODELS();
    assert.strictEqual(dbg.rows[0].matchedCatalogId, 'zhipu/glm-5.4', '精确 ID + provider 应优先于同厂商另一前缀');
    assert.strictEqual(dbg.rows[0].displayName, 'GLM 智谱 zhipu');
  });

  // ---------- 明细表厂商展开（多厂商模型默认折叠，展开后逐厂商列用量 / Credit / 占该模型比例） ----------

  const vendorRow = (provider, req, cached, rsp, count, credit, d) => ({
    provider, req_tokens: req, rsp_tokens: rsp, cached_tokens: cached,
    total_tokens: req + rsp, request_count: count, credit,
    credit_breakdown: credit === null ? null : { input: credit * 0.5, cached: credit * 0.2, output: credit * 0.3 },
    daily: [{ date: d, req_tokens: req, rsp_tokens: rsp, cached_tokens: cached, total_tokens: req + rsp }],
  });

  await scenario('vendor expand: 多厂商模型默认折叠，点击后渲染厂商子行（成本价口径）', async () => {
    const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const h = await run({
      config: { creditBasis: 'server' },
      byModel: [{
        model: 'glm-5.4', req_tokens: 300, rsp_tokens: 20, cached_tokens: 40, total_tokens: 320,
        request_count: 9, share: 1, credit: 0.9,
        credit_breakdown: { input: 0.45, cached: 0.18, output: 0.27 },
        daily: [{ date: d, req_tokens: 300, rsp_tokens: 20, cached_tokens: 40, total_tokens: 320, credit: 0.9 }],
        routes: [vendorRow('火山', 200, 20, 10, 6, 0.6, d), vendorRow('智谱', 100, 20, 10, 3, 0.3, d)],
      }],
    });
    const tbody = h.$('model-tbody');
    assert.strictEqual(tbody.children.length, 1, '默认折叠：只有父行');
    const toggle = tbody.children[0].children[0].children[0];
    assert.strictEqual(toggle.tagName, 'button', '多厂商模型首列应有展开按钮');
    assert.strictEqual(toggle.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(toggle.textContent, '', '箭头由 CSS ::before 绘制，按钮内不塞字符');
    assert.ok(/展开/.test(toggle.getAttribute('aria-label') || ''), '按钮需有可读标签');

    toggle.click();
    assert.strictEqual(tbody.children.length, 3, '展开后：父行 + 2 个厂商子行');
    assert.strictEqual(tbody.children[1].className.includes('vendor-row'), true);
    assert.strictEqual(tbody.children[2].className.includes('vendor-row'), true);
    const v1 = tbody.children[1].children.map((c) => c.textContent);
    assert.strictEqual(v1[0], '火山');
    assert.strictEqual(v1[1], '6', '厂商级请求数');
    assert.strictEqual(v1[2], '180', '输入未命中 = 200 - 20');
    assert.strictEqual(v1[3], '20');
    assert.strictEqual(v1[4], '10');
    assert.strictEqual(v1[5], '210', '厂商级 Tokens 合计 = req 200 + rsp 10');
    assert.strictEqual(v1[6], '10.0%', '厂商级缓存命中率 = 20/200');
    assert.strictEqual(v1[7], '65.6%', '占该模型 Tokens 比例 = 210/320');
    assert.strictEqual(v1[8], '0.60', '厂商级 Credit 合计');
    assert.strictEqual(v1[9], '66.7%', '占该模型 Credit 比例 = 0.6 / 0.9');
    const v2 = tbody.children[2].children.map((c) => c.textContent);
    assert.strictEqual(v2[0], '智谱');
    assert.strictEqual(v2[8], '0.30');
    assert.strictEqual(v2[9], '33.3%');

    // Credit 只给合计：后端即使带了 credit_breakdown 也不展示
    assert.strictEqual(tbody.children[1].children.length, 10, '子行 10 列：Credit 只有合计，没有分项列');
    const cellTitles = [].concat(tbody.children[0].children, tbody.children[1].children, tbody.children[2].children)
      .map((c) => c.title || '');
    assert.ok(!cellTitles.some((t) => /输入未命中\s*[\d.]|缓存命中\s*[\d.]|输出\s*[\d.]/.test(t)),
      '任何单元格说明都不得带 Credit 分项：' + JSON.stringify(cellTitles));

    toggle.click();
    assert.strictEqual(tbody.children.length, 1, '再次点击收起');
  });

  await scenario('vendor expand: 单厂商模型也展开（重复展示也要能看出是哪家厂商），合计行不重复计入子行', async () => {
    const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const h = await run({
      config: { creditBasis: 'server' },
      byModel: [{
        model: 'glm-5.2', req_tokens: 100, rsp_tokens: 0, cached_tokens: 0, total_tokens: 100,
        request_count: 4, share: 1, credit: 0.5,
        credit_breakdown: { input: 0.25, cached: 0.1, output: 0.15 },
        daily: [{ date: d, req_tokens: 100, rsp_tokens: 0, cached_tokens: 0, total_tokens: 100, credit: 0.5 }],
        routes: [vendorRow('火山', 100, 0, 0, 4, 0.5, d)],
      }],
    });
    const tbody = h.$('model-tbody');
    assert.strictEqual(tbody.children.length, 1, '默认折叠：只有父行');
    const nameTd = tbody.children[0].children[0];
    assert.strictEqual(nameTd.children[0].tagName, 'button', '单厂商也给展开箭头');
    assert.strictEqual(nameTd.children[1].className, 'vendor-parent-name');
    nameTd.children[0].click();
    assert.strictEqual(tbody.children.length, 2, '展开后：父行 + 1 个厂商子行');
    assert.strictEqual(tbody.children[1].children[0].textContent, '火山', '子行展示厂商名');
    assert.strictEqual(tbody.children[1].children[1].textContent, '4', '子行厂商级请求数');
    assert.strictEqual(h.$('model-tfoot').children[0].children[1].textContent, '4', '合计行请求数只算父行');
  });

  await scenario('vendor expand: 后端没有厂商拆分时不渲染箭头，悬停说明原因', async () => {
    const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const h = await run({
      config: { creditBasis: 'server' },
      byModel: [{
        model: 'glm-5.1', req_tokens: 100, rsp_tokens: 0, cached_tokens: 0, total_tokens: 100,
        request_count: 4, share: 1, credit: 0.5,
        daily: [{ date: d, req_tokens: 100, rsp_tokens: 0, cached_tokens: 0, total_tokens: 100, credit: 0.5 }],
      }],
    });
    const nameTd = h.$('model-tbody').children[0].children[0];
    assert.strictEqual(nameTd.children[0].tagName, 'span', '无厂商拆分不渲染展开按钮');
    assert.strictEqual(nameTd.children[0].className, 'vendor-indent');
    assert.ok(/后端未返回该模型的厂商拆分/.test(nameTd.title), '悬停说明为什么没有下钻：' + nameTd.title);
  });

  await scenario('vendor expand: 网关系数口径下子行 Credit 按该厂商路由逐日系数', async () => {
    const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const h = await run({
      models: [
        { id: 'volcengine/glm-5.4', credit: 1.25, history: [{ from: '2020-01-01', credit: 1.25 }] },
        { id: 'zhipu/glm-5.4', credit: 1.5, history: [{ from: '2020-01-01', credit: 1.5 }] },
      ],
      byModel: [{
        model: 'glm-5.4', req_tokens: 3000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 3000000,
        request_count: 2, share: 1, credit: 999, credit_breakdown: null,
        daily: [{ date: d, req_tokens: 3000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 3000000, credit: 999 }],
        routes: [
          { provider: '火山', req_tokens: 1000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 1000000, request_count: 1,
            daily: [{ date: d, req_tokens: 1000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 1000000 }] },
          { provider: '智谱', req_tokens: 2000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 2000000, request_count: 1,
            daily: [{ date: d, req_tokens: 2000000, rsp_tokens: 0, cached_tokens: 0, total_tokens: 2000000 }] },
        ],
      }],
    });
    const tbody = h.$('model-tbody');
    tbody.children[0].children[0].children[0].click();
    const v1 = tbody.children[1].children.map((c) => c.textContent);
    const v2 = tbody.children[2].children.map((c) => c.textContent);
    assert.strictEqual(v1[8], '1.25', '火山 1M × 1.25 / 1e6');
    assert.strictEqual(v2[8], '3.00', '智谱 2M × 1.5 / 1e6');
    assert.strictEqual(tbody.children[0].children[8].textContent, '4.25', '父行 = 子行之和');
  });

  await scenario('vendor expand: 缺厂商 label 的 route 显示为「未知厂商」', async () => {
    const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const h = await run({
      config: { creditBasis: 'server' },
      byModel: [{
        model: 'glm-5.4', req_tokens: 300, rsp_tokens: 0, cached_tokens: 0, total_tokens: 300,
        request_count: 5, share: 1, credit: 0.3,
        credit_breakdown: { input: 0.15, cached: 0.06, output: 0.09 },
        daily: [{ date: d, req_tokens: 300, rsp_tokens: 0, cached_tokens: 0, total_tokens: 300, credit: 0.3 }],
        routes: [vendorRow('火山', 200, 0, 0, 3, 0.2, d), vendorRow('', 100, 0, 0, 2, null, d)],
      }],
    });
    const tbody = h.$('model-tbody');
    tbody.children[0].children[0].children[0].click();
    assert.strictEqual(tbody.children[2].children[0].textContent, '未知厂商');
    assert.strictEqual(tbody.children[2].children[8].textContent, '--', '无价目/折扣的厂商 Credit 显示 --');
  });

  await scenario('vendor expand: 厂商请求数未采集时显示 --（字段缺失或为 0 都不写 0）', async () => {
    const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const route = (provider, tokens, count) => {
      const rt = {
        provider, req_tokens: tokens, rsp_tokens: 0, cached_tokens: 0, total_tokens: tokens,
        daily: [{ date: d, req_tokens: tokens, rsp_tokens: 0, cached_tokens: 0, total_tokens: tokens }],
      };
      if (count !== undefined) rt.request_count = count;   // 缺字段 = 旧后端未下发厂商级请求数
      return rt;
    };
    const h = await run({
      config: { creditBasis: 'server' },
      byModel: [{
        model: 'glm-5.4', req_tokens: 300, rsp_tokens: 0, cached_tokens: 0, total_tokens: 300,
        request_count: 5, share: 1, credit: 0.3,
        credit_breakdown: { input: 0.15, cached: 0.06, output: 0.09 },
        daily: [{ date: d, req_tokens: 300, rsp_tokens: 0, cached_tokens: 0, total_tokens: 300, credit: 0.3 }],
        routes: [route('火山', 200), route('智谱', 100, 0)],
      }],
    });
    const tbody = h.$('model-tbody');
    tbody.children[0].children[0].children[0].click();
    assert.strictEqual(tbody.children[1].children[1].textContent, '--', '后端未返回 request_count 时显示 --');
    assert.strictEqual(tbody.children[1].children[1].title, '该厂商请求数暂无采集');
    assert.strictEqual(tbody.children[2].children[1].textContent, '--', '有 token 用量但请求数为 0（未采到）同样显示 --');
  });

  console.log('credit-basis tests passed: ' + passed + '/' + passed);
})().catch((e) => { console.error(e); process.exit(1); });
