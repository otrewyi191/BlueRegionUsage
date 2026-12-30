const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");

function isoDaysAgo(days) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - days);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 生效日期分级测试用：覆盖 7 / 30 / 90 天边界与刚超过 90 天
const CATALOG_DATES = {
  tier1: isoDaysAgo(7),
  tier2: isoDaysAgo(30),
  tier3: isoDaysAgo(90),
  tier4: isoDaysAgo(91),
  tier5: isoDaysAgo(250)
};

function createClassList(el) {
  const set = new Set();
  if (el._attrs && typeof el._attrs.class === "string") {
    el._attrs.class.split(/\s+/).filter(Boolean).forEach((c) => set.add(c));
  }
  return {
    add(...tokens) {
      tokens.forEach((t) => t && set.add(t));
    },
    remove(...tokens) {
      tokens.forEach((t) => set.delete(t));
    },
    toggle(token, force) {
      if (force === true) { set.add(token); return true; }
      if (force === false) { set.delete(token); return false; }
      if (set.has(token)) { set.delete(token); return false; }
      set.add(token);
      return true;
    },
    contains(token) {
      return set.has(token);
    },
    _sync() {
      return Array.from(set).join(" ");
    }
  };
}

function matchesSimple(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  sel = sel.trim();
  if (sel === ":hover") return !!el._hover;
  if (sel.startsWith("#")) return el.id === sel.slice(1);
  if (sel.startsWith(".")) return el.classList.contains(sel.slice(1));
  const attrMatch = sel.match(/^([a-z0-9*]+)?\[([^\]]+)\]$/i);
  if (attrMatch) {
    const [, tag, expr] = attrMatch;
    if (tag && tag !== "*" && el.tagName !== tag.toUpperCase()) return false;
    const eq = expr.indexOf("=");
    if (eq < 0) return el.hasAttribute(expr);
    const key = expr.slice(0, eq).trim();
    const val = expr.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    return el.getAttribute(key) === val;
  }
  const tagClassMatch = sel.match(/^([a-z0-9]+)\.([a-z0-9_-]+)$/i);
  if (tagClassMatch) {
    return el.tagName === tagClassMatch[1].toUpperCase() && el.classList.contains(tagClassMatch[2]);
  }
  return el.tagName === sel.toUpperCase();
}

function matchesSelector(el, selector) {
  return selector.split(",").some((part) => {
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

function createDomEnv(htmlPath) {
  const listeners = {};
  const selectionState = {
    anchorNode: null,
    isCollapsed: true,
    ranges: []
  };

  function makeElement(tagName, attrs = {}) {
    const el = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      id: attrs.id || "",
      _attrs: Object.assign({}, attrs),
      _listeners: {},
      children: [],
      parentNode: null,
      style: {
        setProperty(k, v) { this[k] = v; }
      },
      value: attrs.value || "",
      type: attrs.type || "",
      disabled: false,
      title: attrs.title || "",
      tabIndex: 0,
      scrollTop: 0,
      clientWidth: 320,
      offsetHeight: 56,
      isContentEditable: false,
      _hover: false,
      _text: "",
      classList: null,
      setAttribute(k, v) {
        this._attrs[k] = String(v);
        if (k === "id") this.id = String(v);
        if (k === "class") this.classList = createClassList(this);
        if (k === "contenteditable") {
          this.isContentEditable = v === "" || v === "true";
        }
      },
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null;
      },
      hasAttribute(k) {
        return Object.prototype.hasOwnProperty.call(this._attrs, k);
      },
      removeAttribute(k) {
        delete this._attrs[k];
        if (k === "title") this.title = "";
      },
      appendChild(child) {
        if (!child) return child;
        if (child.nodeType === 11) {
          child.children.slice().forEach((c) => this.appendChild(c));
          return child;
        }
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) {
          this.children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      },
      addEventListener(type, fn) {
        this._listeners[type] = this._listeners[type] || [];
        this._listeners[type].push(fn);
      },
      removeEventListener(type, fn) {
        const list = this._listeners[type];
        if (!list) return;
        this._listeners[type] = list.filter((f) => f !== fn);
      },
      dispatchEvent(evt) {
        evt.target = evt.target || this;
        evt.currentTarget = this;
        if (!evt.preventDefault) evt.preventDefault = () => { evt.defaultPrevented = true; };
        if (!evt.stopPropagation) evt.stopPropagation = () => { evt._stopped = true; };
        const list = this._listeners[evt.type] || [];
        for (const fn of list) fn.call(this, evt);
        if (!evt._stopped && evt.bubbles !== false && this.parentNode) {
          this.parentNode.dispatchEvent(evt);
        }
      },
      click() {
        this.dispatchEvent({ type: "click", target: this });
      },
      focus() {
        doc.activeElement = this;
        this.dispatchEvent({ type: "focus", target: this, bubbles: false });
      },
      blur() {
        if (doc.activeElement === this) doc.activeElement = doc.body;
        this.dispatchEvent({ type: "blur", target: this, bubbles: false });
      },
      select() {
        this._selected = true;
      },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      matches(sel) {
        return matchesSelector(this, sel);
      },
      closest(sel) {
        let cur = this;
        while (cur && cur.nodeType === 1) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        function walk(node) {
          for (const ch of node.children) {
            if (matchesSelector(ch, sel)) out.push(ch);
            walk(ch);
          }
        }
        walk(this);
        return out;
      },
      getBoundingClientRect() {
        return { left: 10, right: 200, top: 20, bottom: 50, width: 190, height: 30 };
      }
    };
    Object.defineProperty(el, "className", {
      get() { return el.classList._sync(); },
      set(v) {
        el._attrs.class = v;
        el.classList = createClassList(el);
      }
    });
    Object.defineProperty(el, "innerHTML", {
      get() { return el._innerHTML || ""; },
      set(v) {
        el._innerHTML = String(v);
        el.children = [];
        el._text = "";
      }
    });
    Object.defineProperty(el, "textContent", {
      get() {
        if (!el.children.length) return el._text;
        return el._text + el.children.map((c) => c.textContent).join("");
      },
      set(v) {
        el.children = [];
        el._text = String(v == null ? "" : v);
      }
    });
    el.classList = createClassList(el);
    return el;
  }

  const root = makeElement("html", { "data-theme": "light" });
  const body = makeElement("body");
  root.appendChild(body);

  const doc = {
    nodeType: 9,
    documentElement: root,
    body,
    activeElement: body,
    readyState: "complete",
    children: [root],
    createElement(tag) {
      return makeElement(tag);
    },
    createDocumentFragment() {
      return {
        nodeType: 11,
        children: [],
        appendChild(ch) {
          this.children.push(ch);
          return ch;
        }
      };
    },
    createRange() {
      return {
        selectNodeContents(n) { this._node = n; }
      };
    },
    getElementById(id) {
      function walk(node) {
        for (const ch of node.children) {
          if (ch.id === id) return ch;
          const hit = walk(ch);
          if (hit) return hit;
        }
        return null;
      }
      return walk(root);
    },
    querySelector(sel) {
      return root.querySelector(sel);
    },
    querySelectorAll(sel) {
      return root.querySelectorAll(sel);
    },
    addEventListener(type, fn, capture) {
      listeners[type] = listeners[type] || [];
      listeners[type].push({ fn, capture: !!capture });
    },
    dispatchEvent(evt) {
      evt.target = evt.target || body;
      if (!evt.preventDefault) evt.preventDefault = () => { evt.defaultPrevented = true; };
      if (!evt.stopPropagation) evt.stopPropagation = () => { evt._stopped = true; };
      for (const item of listeners[evt.type] || []) {
        item.fn.call(doc, evt);
      }
    },
    execCommand() {
      return true;
    }
  };

  // Parse actual elements and hierarchy minimally needed from panel/index.html
  const html = fs.readFileSync(htmlPath, "utf8");
  const stack = [body];
  const voidTags = new Set(["meta", "link", "input", "br", "hr"]);
  const tagRe = /<\/?([a-zA-Z0-9]+)([^>]*)>/g;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    const raw = m[0];
    const tag = m[1].toLowerCase();
    const attrStr = m[2] || "";
    if (["!doctype", "html", "head", "body", "script", "title", "svg", "defs", "lineargradient", "stop", "path", "circle", "rect", "line", "polyline", "polygon", "kbd"].includes(tag)) {
      continue;
    }
    if (raw.startsWith("</")) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const attrs = {};
    const aRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
    let am;
    while ((am = aRe.exec(attrStr)) !== null) {
      if (am[1]) attrs[am[1]] = am[2] === undefined ? "" : am[2];
    }
    const el = makeElement(tag, attrs);
    stack[stack.length - 1].appendChild(el);
    if (!voidTags.has(tag) && !raw.endsWith("/>")) {
      stack.push(el);
    }
  }

  return { doc, selectionState, listeners };
}

function createHarness() {
  const { doc, selectionState, listeners: docListeners } = createDomEnv(path.join(ROOT, "panel/index.html"));
  const storage = new Map();
  const clipboardWrites = [];
  const winListeners = {};
  const callLog = [];

  const mockWindow = {
    document: doc,
    location: { protocol: "https:", hostname: "panel.example.com" },
    isSecureContext: true,
    innerWidth: 1440,
    innerHeight: 900,
    APP_CONFIG: {
      gatewayBaseUrl: "https://gw.example.com",
      apiKey: "test-key-12345678",
      trendDays: 7,
      theme: "light",
      numberStyle: "intl",
      monthlyCreditLimit: 100
    },
    localStorage: {
      getItem(k) { return storage.has(k) ? storage.get(k) : null; },
      setItem(k, v) { storage.set(k, String(v)); },
      removeItem(k) { storage.delete(k); }
    },
    matchMedia() {
      return { matches: false, addEventListener() {} };
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    getComputedStyle() {
      return { lineHeight: "16px" };
    },
    getSelection() {
      return {
        isCollapsed: selectionState.isCollapsed,
        anchorNode: selectionState.anchorNode,
        removeAllRanges() { selectionState.ranges = []; selectionState.isCollapsed = true; selectionState.anchorNode = null; },
        addRange(r) { selectionState.ranges.push(r); selectionState.isCollapsed = false; selectionState.anchorNode = r._node; }
      };
    },
    requestAnimationFrame(cb) { return setTimeout(cb, 0); },
    // 自动刷新定时器在测试里只占位，避免真实计时器让进程挂住
    setInterval() { return 0; },
    clearInterval() {},
    addEventListener(type, fn, capture) {
      winListeners[type] = winListeners[type] || [];
      winListeners[type].push({ fn, capture: !!capture });
    },
    dispatchEvent(evt) {
      for (const item of winListeners[evt.type] || []) item.fn.call(mockWindow, evt);
    },
    echarts: {},
    BRU: {}
  };

  let failSummaryOnce = false;
  let forceTransientRetry = false;
  let perfFailCount = 0;

  const mockCatalog = {
    consumer: "consumer-abc-999",
    models: [
      {
        id: "doubao-pro-32k",
        name: "Doubao Pro 32K",
        ownedBy: "bytedance",
        object: "model",
        contextWindow: 32768,
        maxOutputTokens: 8192,
        inputModalities: ["text"],
        outputModalities: ["text"],
        effort: { supportedLevels: ["low", "high"], defaultLevel: "high" },
        supportedProtocols: ["openai"],
        credit: 1.5,
        creditHistory: [{ from: CATALOG_DATES.tier2, credit: 1.5 }],
        extras: { vendor_tier: "flagship", region: "cn-blue" }
      },
      {
        id: "deepseek-v4",
        name: "DeepSeek V4",
        ownedBy: "deepseek",
        object: "model",
        credit: 0.8,
        creditHistory: [{ from: CATALOG_DATES.tier1, credit: 0.8 }],
        extras: { experimental: true }
      },
      {
        id: "no-date-model",
        name: "No Date Model",
        ownedBy: "test",
        object: "model",
        credit: 1.0,
        creditHistory: [],
        extras: {}
      },
      {
        id: "quarter-model",
        name: "Quarter Model",
        ownedBy: "test",
        object: "model",
        credit: 2.2,
        creditHistory: [{ from: CATALOG_DATES.tier3, credit: 2.2 }],
        extras: {}
      },
      {
        id: "half-year-model",
        name: "Half-Year Model",
        ownedBy: "test",
        object: "model",
        credit: 2.6,
        creditHistory: [{ from: CATALOG_DATES.tier4, credit: 2.6 }],
        extras: {}
      },
      {
        id: "old-model",
        name: "Old Model",
        ownedBy: "test",
        object: "model",
        credit: 3.2,
        creditHistory: [{ from: CATALOG_DATES.tier5, credit: 3.2 }],
        extras: {}
      },
      {
        id: "invalid-date-model",
        name: "Invalid Date Model",
        ownedBy: "test",
        object: "model",
        credit: 3.5,
        creditHistory: [{ from: "2026-02-30", credit: 3.5 }],  // 格式合法但日历非法：不应参与天数分级
        extras: {}
      }
    ],
    modelIds: ["doubao-pro-32k", "deepseek-v4", "no-date-model", "quarter-model", "half-year-model", "old-model", "invalid-date-model"]
  };

  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;

  mockWindow.BRU.charts = {
    _calls: [],
    isDark() { return doc.documentElement.getAttribute("data-theme") === "dark"; },
    disposeAll() { this._calls.push("disposeAll"); },
    resizeAll() { this._calls.push("resizeAll"); },
    trendOption(rows, fmt, creditByDate) { this._calls.push(["trendOption", rows.length, creditByDate]); return { series: [] }; },
    hourlyOption(rows, fmt, creditByTs) { this._calls.push(["hourlyOption", rows.length, creditByTs]); return { series: [] }; },
    modelBarOption(list) { this._calls.push(["modelBarOption", list.length]); return { series: [] }; },
    providerDonutOption(list) { this._calls.push(["providerDonutOption", list.length]); return { series: [] }; },
    setOption(name, el, opt) { this._calls.push(["setOption", name, !!opt]); }
  };

  mockWindow.BRU.api = {
    testConnection() {
      callLog.push("testConnection");
      return Promise.resolve({ ok: true, restricted: false, ...mockCatalog });
    },
    summary(cfg, win) {
      callLog.push(`summary:${win}`);
      if (failSummaryOnce) {
        return Promise.reject(Object.assign(new Error("Gateway timeout"), { status: 502 }));
      }
      return Promise.resolve({
        consumer: mockCatalog.consumer,
        as_of: new Date().toISOString(),
        data: {
          req_tokens: 1500,
          cached_tokens: 500,
          rsp_tokens: 500,
          total_tokens: 2000,
          request_count: 10,
          cache_hit_rate: 500 / 1500
        },
        compare: { window: "yesterday", req_tokens_delta: 0.1, total_tokens_delta: 0.1, cached_tokens_delta: 0.1, rsp_tokens_delta: 0.1, request_count_delta: 0.1, cache_hit_rate_delta: 0.05 }
      });
    },
    daily(cfg, days) {
      callLog.push(`daily:${days}`);
      return Promise.resolve({ data: [{ date: todayStr, req_tokens: 1500, cached_tokens: 500, rsp_tokens: 500, request_count: 10, complete: false }] });
    },
    dailyCredit(cfg, days) {
      callLog.push(`dailyCredit:${days}`);
      return Promise.resolve({ data: [{ date: todayStr, credit: 3.25 }] });
    },
    hourly() {
      callLog.push("hourly");
      return Promise.resolve({ data: [{ ts: todayStr + " 10:00", req_tokens: 1500, cached_tokens: 500, rsp_tokens: 500, request_count: 10, complete: false }] });
    },
    hourlyCredit() {
      callLog.push("hourlyCredit");
      return Promise.resolve({ data: [{ ts: todayStr + " 10:00", credit: 3.25 }] });
    },
    byModel(cfg, win) {
      callLog.push(`byModel:${win}`);
      return Promise.resolve({
        data: [
          {
            model: "doubao-pro-32k",
            request_count: 6,
            req_tokens: 1000,
            cached_tokens: 400,
            rsp_tokens: 400,
            total_tokens: 1400,
            credit: 2.1,
            credit_breakdown: { input: 1.0, cached: 0.3, output: 0.8 },
            share: 0.7
          },
          {
            model: "deepseek-v4",
            request_count: 4,
            req_tokens: 500,
            cached_tokens: 100,
            rsp_tokens: 100,
            total_tokens: 600,
            credit: 0.9,
            credit_breakdown: { input: 0.5, cached: 0.1, output: 0.3 },
            share: 0.3
          }
        ]
      });
    },
    byProvider(cfg, win) {
      callLog.push(`byProvider:${win}`);
      return Promise.resolve({ data: [{ provider: "bytedance", total_tokens: 2000, request_count: 10, share: 1 }] });
    },
    performance(cfg, hours, groupBy) {
      callLog.push(`performance:${hours}:${groupBy}`);
      if (forceTransientRetry && perfFailCount === 0) {
        perfFailCount++;
        return Promise.reject(Object.assign(new Error("Cold start"), { status: 502 }));
      }
      return Promise.resolve({ data: [{ model: "doubao-pro-32k", ttft_avg_ms: 420, samples_min: 10 }] });
    }
  };

  mockWindow.window = mockWindow;
  mockWindow.self = mockWindow;
  mockWindow.document = doc;
  mockWindow.navigator = {
    clipboard: {
      writeText(text) {
        clipboardWrites.push(text);
        return Promise.resolve();
      }
    }
  };
  mockWindow.console = console;
  mockWindow.setTimeout = setTimeout;
  mockWindow.clearTimeout = clearTimeout;
  mockWindow.Promise = Promise;
  mockWindow.Date = Date;
  mockWindow.Math = Math;
  mockWindow.Number = Number;
  mockWindow.String = String;
  mockWindow.Object = Object;
  mockWindow.Array = Array;
  mockWindow.JSON = JSON;
  mockWindow.RegExp = RegExp;
  mockWindow.Error = Error;
  mockWindow.encodeURIComponent = encodeURIComponent;
  mockWindow.Blob = class { constructor(parts) { this.parts = parts; } };
  mockWindow.URL = class extends URL {
    static createObjectURL() { return "blob:mock"; }
    static revokeObjectURL() {}
  };

  const ctx = vm.createContext(mockWindow);
  for (const rel of ["panel/js/format.js", "panel/js/config.js", "panel/js/cache.js", "panel/js/app.js"]) {
    const code = fs.readFileSync(path.join(ROOT, rel), "utf8");
    vm.runInContext(code, ctx, { filename: rel });
  }

  return {
    doc,
    mockWindow,
    selectionState,
    storage,
    clipboardWrites,
    callLog,
    setFailSummaryOnce(v) { failSummaryOnce = v; },
    setForceTransientRetry(v) { forceTransientRetry = v; perfFailCount = 0; }
  };
}

const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));

(async function main() {
  const h = createHarness();
  await flush(50);

  // 1. First-screen two-batch fetch order + monthly cache unification regression
  const firstBatchEnd = Math.max(
    h.callLog.indexOf("summary:today"),
    h.callLog.indexOf("byModel:today"),
    h.callLog.indexOf("byProvider:today")
  );
  const perfIdx = h.callLog.indexOf("performance:24:model");
  assert(firstBatchEnd >= 0 && perfIdx > firstBatchEnd, `Expected staggered two-batch fetch, got: ${h.callLog.join(",")}`);
  assert(h.callLog.includes("byModel:month"), "Expected initial load to fetch month byModel for quota bar");

  const snapRaw = JSON.parse(h.storage.get("blueregion-usage.snapshot.v1"));
  assert(snapRaw && snapRaw.usage && snapRaw.usage["month:byModel"], "Expected unified month:byModel cache key");
  assert(!snapRaw.usage["month:byModelMonth"], "Did not expect legacy month:byModelMonth write");

  // 2. Table enhancements: sticky col-model, count badge, search filter, share bar, tfoot totals, Esc clear
  const tbody = h.doc.getElementById("model-tbody");
  const tfoot = h.doc.getElementById("model-tfoot");
  const badge = h.doc.getElementById("table-count");
  assert.strictEqual(tbody.children.length, 2, "Expected 2 model rows");
  assert.strictEqual(badge.textContent, "2 个模型");
  assert(tbody.children[0].children[0].classList.contains("col-model"), "Expected col-model sticky class on first td");
  assert(tbody.children[0].children[5].classList.contains("col-total"), "Expected col-total on total tokens td");
  assert(tbody.children[0].children[8].classList.contains("col-total"), "Expected col-total on total credit td");
  const barFill = tbody.children[0].querySelector(".share-bar-fill");
  assert(barFill && barFill.style.width === "70.0%", `Expected 70.0% share bar width, got ${barFill && barFill.style.width}`);
  assert.strictEqual(tfoot.children.length, 1, "Expected 1 tfoot total row");
  assert.strictEqual(tfoot.children[0].children[0].textContent, "合计（2 项）");
  assert.strictEqual(tfoot.children[0].children[1].textContent, "10");

  const tableSearch = h.doc.getElementById("table-search");
  tableSearch.value = "deepseek";
  tableSearch.dispatchEvent({ type: "input" });
  assert.strictEqual(tbody.children.length, 1);
  assert.strictEqual(badge.textContent, "筛选 1 / 2");
  assert.strictEqual(tfoot.children[0].children[0].textContent, "合计（筛选 1 项）");

  tableSearch.value = "no-such-model";
  tableSearch.dispatchEvent({ type: "input" });
  assert.strictEqual(tbody.children.length, 1);
  assert(tbody.children[0].children[0].classList.contains("table-empty"), "Expected empty filtered message row");
  assert.strictEqual(tfoot.children.length, 0);

  tableSearch.focus();
  let stopped = false;
  tableSearch.dispatchEvent({
    type: "keydown",
    key: "Escape",
    keyCode: 27,
    stopPropagation() { stopped = true; this._stopped = true; }
  });
  assert(stopped, "Esc inside #table-search should stopPropagation");
  assert.strictEqual(tableSearch.value, "", "Esc inside #table-search should clear query");
  assert.strictEqual(tbody.children.length, 2, "Esc should restore full table rows");
  assert.strictEqual(badge.textContent, "2 个模型");

  // 2b. Catalog rail: effective start date is its own sortable column (three-state, exclusive)
  const catalogBox = h.doc.getElementById("catalog-grid");
  const catalogList = h.doc.getElementById("catalog-list");
  const catItems = () => catalogBox.querySelectorAll(".cat-item");
  const catNames = () => catItems().map((el) => el.querySelector(".cat-id").textContent);
  const dateHead = catalogList.querySelector('.catalog-list-head [data-cat-sort="date"]');
  assert.strictEqual(catalogList.querySelectorAll(".catalog-list-head .cat-col").length, 3, "Expected 3 sortable catalog columns");
  assert(dateHead && /^生效日期/.test(dateHead.getAttribute("aria-label") || ""), "Expected 生效日期 column header");
  assert.deepStrictEqual(catNames(), ["DeepSeek V4", "No Date Model", "Doubao Pro 32K", "Quarter Model", "Half-Year Model", "Old Model", "Invalid Date Model"], "Default catalog sort should stay credit ascending");
  catItems().forEach((el) => {
    assert.strictEqual(el.children.length, 3, "Expected model / credit / date cells in each catalog row");
    assert(el.querySelector(".cat-date"), "Expected dedicated .cat-date cell");
  });
  const firstCatalogCredit = catItems()[0].querySelector(".cat-credit");
  assert.strictEqual(firstCatalogCredit.textContent, "0.80", "Credit column must not inline the effective date in parentheses");
  assert.strictEqual(firstCatalogCredit.querySelector(".cat-credit-from"), null, "Old inline effective date element should be removed");

  // 生效日期按距今天数分四级：7日内深绿加粗+淡绿底 / 7-30天深绿+淡绿底 / 30-90天深绿无底 / >90天灰色无底
  const expectedDateCells = [
    ["DeepSeek V4", CATALOG_DATES.tier1, "cat-date-age-1"],
    ["No Date Model", "--", "is-missing"],
    ["Doubao Pro 32K", CATALOG_DATES.tier2, "cat-date-age-2"],
    ["Quarter Model", CATALOG_DATES.tier3, "cat-date-age-3"],
    ["Half-Year Model", CATALOG_DATES.tier4, "cat-date-age-4"],
    ["Old Model", CATALOG_DATES.tier5, "cat-date-age-4"],
    ["Invalid Date Model", "2026-02-30", null]  // 日历非法：不应有 cat-date-age-* 分级 class
  ];
  expectedDateCells.forEach(([name, text, cls], i) => {
    assert.strictEqual(catItems()[i].querySelector(".cat-id").textContent, name);
    const cell = catItems()[i].querySelector(".cat-date");
    assert.strictEqual(cell.textContent, text);
    if (cls !== null) assert(cell.classList.contains(cls), `Expected ${name} date cell to have class ${cls}, got ${cell.className}`);
    const ageClasses = cell.className.split(/\s+/).filter((c) => /^cat-date-age-\d$/.test(c));
    assert.strictEqual(ageClasses.length, cls === null || cls === "is-missing" ? 0 : 1,
      "Expected exactly one age class for dated rows, none for missing/invalid calendar dates");
    assert.strictEqual(cell.style["--age-t"], undefined, "Gradient variable should no longer be written");
    assert.strictEqual(cell.style["--age-pill"], undefined, "Pill variable should no longer be written");
  });
  const dateTiers = new Set(expectedDateCells.filter(([, , cls]) => cls && cls !== "is-missing").map(([, , cls]) => cls));
  assert.deepStrictEqual(Array.from(dateTiers).sort(), ["cat-date-age-1", "cat-date-age-2", "cat-date-age-3", "cat-date-age-4"]);

  assert(dateHead.title.indexOf("当前：不排序，点击切为倒序") === 0, "Date header title should advertise descending as the first click");

  dateHead.click(); // credit-asc → date-desc（日期列首次点击默认倒序，最新在前）
  assert.strictEqual(h.storage.get("blueregion-usage.catalog-sort.v1"), "date-desc");
  assert.strictEqual(dateHead.getAttribute("aria-pressed"), "true");
  assert.deepStrictEqual(catNames(), ["DeepSeek V4", "Doubao Pro 32K", "Quarter Model", "Half-Year Model", "Old Model", "Invalid Date Model", "No Date Model"], "First date click should sort descending (latest first) with missing dates last");
  assert.strictEqual(dateHead.querySelector(".cat-sort-dir").textContent, "↓");
  assert(dateHead.title.indexOf("当前：倒序，点击切为正序") === 0);

  dateHead.click(); // date-desc → date-asc
  assert.strictEqual(h.storage.get("blueregion-usage.catalog-sort.v1"), "date-asc");
  assert.deepStrictEqual(catNames(), ["Invalid Date Model", "Old Model", "Half-Year Model", "Quarter Model", "Doubao Pro 32K", "DeepSeek V4", "No Date Model"], "Second date click should sort ascending with missing dates last");
  assert.strictEqual(dateHead.querySelector(".cat-sort-dir").textContent, "↑");
  assert(dateHead.title.indexOf("当前：正序，点击切为不排序") === 0);

  dateHead.click(); // date-asc → none
  assert.strictEqual(h.storage.get("blueregion-usage.catalog-sort.v1"), "none");
  assert.strictEqual(dateHead.getAttribute("aria-pressed"), "false");
  assert.deepStrictEqual(catNames(), ["Doubao Pro 32K", "DeepSeek V4", "No Date Model", "Quarter Model", "Half-Year Model", "Old Model", "Invalid Date Model"], "No sort should preserve catalog order");
  assert.strictEqual(dateHead.querySelector(".cat-sort-dir").textContent, "↕");
  assert(dateHead.title.indexOf("当前：不排序，点击切为倒序") === 0);

  // restore default credit sort for the follow-up cases
  catalogList.querySelector('.catalog-list-head [data-cat-sort="credit"]').click();
  assert.strictEqual(h.storage.get("blueregion-usage.catalog-sort.v1"), "credit-asc");
  assert.deepStrictEqual(catNames(), ["DeepSeek V4", "No Date Model", "Doubao Pro 32K", "Quarter Model", "Half-Year Model", "Old Model", "Invalid Date Model"]);

  // 3. Consumer badge click copy + Toast
  h.doc.getElementById("header-conn").click();
  await flush(10);
  assert.strictEqual(h.clipboardWrites[h.clipboardWrites.length - 1], "consumer-abc-999");
  const toast = h.doc.getElementById("toast");
  assert(!toast.classList.contains("hidden") && toast.textContent.includes("consumer-abc-999"), "Expected toast on consumer copy");

  // 4. Model detail popover: fixed specs + inline ID copy + extras JSON & .mdl-copy + drag-selection regression
  const doubaoCatItem = h.doc.getElementById("catalog-grid").querySelectorAll(".cat-item").find((el) => {
    const lbl = el.querySelector(".cat-id");
    return lbl && lbl.textContent.includes("Doubao Pro 32K");
  });
  assert(doubaoCatItem, "Expected Doubao Pro 32K catalog item rendered");
  const catLabel = doubaoCatItem.querySelector(".cat-id");
  catLabel.focus();
  const catTip = h.doc.querySelector(".cat-tip");
  assert(catTip && !catTip.classList.contains("hidden"), "Expected .cat-tip to open on focus");
  assert(catTip.textContent.includes("32,768"), "Expected contextWindow spec rendered in popover");
  assert(catTip.textContent.includes("openai"), "Expected supportedProtocols spec rendered in popover");

  const idCopyBtn = catTip.querySelector(".mdl-id-copy");
  assert(idCopyBtn, "Expected inline model ID copy button");
  idCopyBtn.click();
  await flush(10);
  assert.strictEqual(h.clipboardWrites[h.clipboardWrites.length - 1], "doubao-pro-32k");
  assert(toast.textContent.includes("doubao-pro-32k"), "Expected toast on model ID copy");

  const extrasPre = catTip.querySelector(".mdl-extras-json");
  const extrasCopyBtn = catTip.querySelectorAll(".mdl-copy").find((b) => !b.classList.contains("mdl-id-copy"));
  assert(extrasPre && extrasPre.textContent.includes('"vendor_tier"'), "Expected extras JSON pre rendered");
  assert(extrasCopyBtn, "Expected #19 .mdl-copy button on extras section");
  extrasCopyBtn.click();
  await flush(10);
  assert(h.clipboardWrites[h.clipboardWrites.length - 1].includes('"cn-blue"'), "Original mdlCopyButton must copy extras JSON");
  assert.strictEqual(extrasCopyBtn.textContent, "已复制", "mdlCopyButton feedback preserved");

  // Drag selection & scroll inside .cat-tip keeps popover open; mouseup outside unpinned hides it
  catTip.dispatchEvent({ type: "mousedown", target: extrasPre });
  h.mockWindow.dispatchEvent({ type: "scroll", target: catTip });
  assert(!catTip.classList.contains("hidden"), "Internal scroll inside .cat-tip must NOT hide it");
  doubaoCatItem.dispatchEvent({ type: "mouseleave" });
  await flush(160);
  assert(!catTip.classList.contains("hidden"), "Dragging/selecting inside .cat-tip must NOT hide it on mouseleave");
  h.doc.dispatchEvent({ type: "mouseup", target: h.doc.body });
  assert(catTip.classList.contains("hidden"), "mouseup outside when selection collapsed must hide .cat-tip");

  // 5. Keyboard shortcuts + focus guards
  h.callLog.length = 0;
  tableSearch.focus();
  h.doc.dispatchEvent({ type: "keydown", key: "2", target: tableSearch });
  h.doc.dispatchEvent({ type: "keydown", key: "r", target: tableSearch });
  assert.strictEqual(h.callLog.length, 0, "Shortcuts must NOT fire when #table-search is focused");

  const catSearch = h.doc.getElementById("cat-search");
  catSearch.focus();
  h.doc.dispatchEvent({ type: "keydown", key: "3", target: catSearch });
  h.doc.dispatchEvent({ type: "keydown", key: "/", target: catSearch });
  assert.strictEqual(h.callLog.length, 0, "Shortcuts must NOT fire when #cat-search is focused");

  const fakeTa = h.doc.createElement("textarea");
  h.doc.body.appendChild(fakeTa);
  fakeTa.focus();
  h.doc.dispatchEvent({ type: "keydown", key: "2", target: fakeTa });
  assert.strictEqual(h.callLog.length, 0, "Shortcuts must NOT fire on textarea");

  const editableDiv = h.doc.createElement("div");
  editableDiv.setAttribute("contenteditable", "true");
  h.doc.body.appendChild(editableDiv);
  editableDiv.focus();
  h.doc.dispatchEvent({ type: "keydown", key: "2", target: editableDiv });
  assert.strictEqual(h.callLog.length, 0, "Shortcuts must NOT fire on contentEditable");

  h.doc.body.focus();
  h.doc.dispatchEvent({ type: "keydown", key: "2", isComposing: true, target: h.doc.body });
  assert.strictEqual(h.callLog.length, 0, "Shortcuts must NOT fire during IME composition");

  // Global shortcuts fire when unfocused on body
  h.doc.dispatchEvent({ type: "keydown", key: "2", target: h.doc.body });
  await flush(40);
  assert(h.callLog.includes("summary:week"), "Key 2 should switch to week period");

  // Collapsing catalog rail, then pressing / should re-open rail and focus #cat-search
  const rail = h.doc.getElementById("card-catalog");
  rail.classList.add("collapsed");
  const slashEvt = { type: "keydown", key: "/", target: h.doc.body, preventDefault() { this.defaultPrevented = true; } };
  h.doc.dispatchEvent(slashEvt);
  assert(slashEvt.defaultPrevented, "Slash shortcut should call preventDefault");
  assert(!rail.classList.contains("collapsed"), "Slash shortcut should expand collapsed catalog rail");
  assert.strictEqual(h.doc.activeElement, catSearch, "Slash shortcut should focus #cat-search");

  // 6. Failure banner regression + transient retry regression
  h.doc.body.focus();
  h.callLog.length = 0;
  h.setFailSummaryOnce(true);
  h.setForceTransientRetry(true);
  h.doc.dispatchEvent({ type: "keydown", key: "1", target: h.doc.body });
  await flush(2300);
  assert.strictEqual(h.callLog.filter((c) => c === "performance:24:model").length, 2, "Transient 502 on perf should retry once after 1s");
  const notice = h.doc.getElementById("header-notice");
  assert(!notice.classList.contains("hidden") && notice.textContent.includes("部分数据加载失败"), "Header notice should display partial failure warning");
  assert(notice.title.includes("用量指标：Gateway timeout"), "Header notice title should include failed module detail");
  h.setFailSummaryOnce(false);

  console.log("PR A enhancements & regressions tests passed (6/6 groups ok)");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
