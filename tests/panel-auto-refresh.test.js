/**
 * 自动刷新专项回归：
 *  - config.js：档位校验只接受 0（关闭）/ 120（高）/ 480（低），默认关闭
 *  - app.js：下拉只显示 关闭 / 高 / 低（不写固定时间）；setupAutoRefresh 触发、后台与在途跳过、旧档位归一
 *  - 错峰：实际间隔 = 档位基准 ± 账号末两位推出的偏移（倒数第二位奇数加、偶数减，倒数第一位是分钟数），
 *    再叠 0~60 秒随机抖动（只往后拖不提前）；回前台补刷带 0~90s 随机延迟
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const APP_SRC = fs.readFileSync(path.join(ROOT, 'panel/js/app.js'), 'utf8');
const CFG_SRC = fs.readFileSync(path.join(ROOT, 'panel/js/config.js'), 'utf8');

const HIGH = 120;   // 高档基准（分钟）
const LOW = 480;    // 低档基准（分钟）
const JITTER_MS = 60 * 1000;

function makeSandbox() {
  const box = {
    console, Object, Array, Number, String, JSON, Math, isFinite, URL,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: { hidden: false, createElement: () => ({ value: '', textContent: '' }) }
  };
  box.window = box;
  box.autoTimer = null;   // app.js 顶部的模块级变量，切片外的声明由沙箱补
  box.lastLoadAt = 0;
  vm.createContext(box);
  vm.runInContext(CFG_SRC, box);
  box.C = box.BRU.config;
  return box;
}

function fakeSelect() {
  const options = [];
  return {
    options,
    innerHTML: '',
    value: '',
    disabled: false,
    title: '',
    appendChild(opt) { options.push(opt); }
  };
}

function slice(startMarker, endMarker) {
  const s = APP_SRC.indexOf(startMarker);
  const e = APP_SRC.indexOf(endMarker);
  assert.ok(s > 0 && e > s, '切片标记未命中：' + startMarker);
  return APP_SRC.slice(s, e);
}

function inRange(ms, baseMin) {
  return ms >= baseMin * 60000 && ms <= baseMin * 60000 + JITTER_MS;
}

// ---------- 配置：档位校验与默认值 ----------
{
  const box = makeSandbox();
  const base = { gatewayBaseUrl: 'https://gw.example.com', apiKey: 'sk-aaaa' };
  assert.strictEqual(box.BRU.config.validate(Object.assign({ autoRefresh: HIGH }, base)).ok, true, '120 分钟（高）合法');
  assert.strictEqual(box.BRU.config.validate(Object.assign({ autoRefresh: LOW }, base)).ok, true, '480 分钟（低）合法');
  assert.strictEqual(box.BRU.config.validate(Object.assign({ autoRefresh: 60 }, base)).ok, false, '旧 60 分钟档已下线');
  assert.strictEqual(box.BRU.config.validate(Object.assign({ autoRefresh: 240 }, base)).ok, false, '旧 240 分钟档已下线');
  assert.strictEqual(box.BRU.config.validate(Object.assign({ autoRefresh: 30 }, base)).ok, false, '30 分钟应被拒绝');
  assert.strictEqual(box.BRU.config.validate(Object.assign({ autoRefresh: 45 }, base)).ok, false, '45 分钟应被拒绝');
  assert.strictEqual(box.BRU.config.load().autoRefresh, 0, '未配置时默认关闭（仅手动刷新）');
}

// ---------- 定时器：档位换算 / 触发 / 后台与在途跳过 / 旧档位归一 ----------
{
  const box = makeSandbox();
  const sel = fakeSelect();
  let timerFn = null;
  let timerMs = 0;
  let loads = 0;
  box.$ = (id) => (id === 'header-auto-refresh' ? sel : null);
  box.setTimeout = (fn, ms) => { timerFn = fn; timerMs = ms; return 7; };
  box.clearTimeout = () => { timerFn = null; };
  box.state = { cfg: { autoRefresh: LOW }, inFlight: false, period: 'today', consumer: '' };
  box.loadAll = () => { loads++; };
  vm.runInContext(slice('// ---------- 自动刷新', '/** 离线优先'), box);

  vm.runInContext('setupAutoRefresh()', box);
  assert.deepStrictEqual(sel.options.map((o) => o.value), ['0', String(HIGH), String(LOW)], '下拉只有关闭 / 高 / 低两档');
  assert.deepStrictEqual(sel.options.map((o) => o.textContent), ['关闭', '高', '低'], '下拉不写固定时间');
  assert.strictEqual(sel.value, String(LOW), '选中当前配置的档位');
  assert.ok(inRange(timerMs, LOW), '无账号偏移时：间隔 = 档位 + 0~60 秒抖动');

  timerFn();
  assert.strictEqual(loads, 1, '到点触发一次取数');

  box.document.hidden = true;
  timerFn();
  assert.strictEqual(loads, 1, '页面在后台时跳过');

  box.document.hidden = false;
  box.state.inFlight = true;
  timerFn();
  assert.strictEqual(loads, 1, '上一轮取数未完成时跳过');

  box.state.inFlight = false;
  // 存量旧档位按不小于原值的最近一档归一：30 / 60 → 高，240 → 低
  [[30, HIGH], [60, HIGH], [240, LOW]].forEach(([old, now]) => {
    box.state.cfg.autoRefresh = old;
    vm.runInContext('setupAutoRefresh()', box);
    assert.strictEqual(sel.value, String(now), '旧档位 ' + old + ' 分钟归一为 ' + now);
    assert.ok(inRange(timerMs, now), '归一后定时器按 ' + now + ' 分钟（含抖动）');
  });

  box.state.cfg.autoRefresh = 0;
  vm.runInContext('setupAutoRefresh()', box);
  assert.strictEqual(timerFn, null, '关闭时不建定时器');
  assert.strictEqual(sel.value, '0', '下拉回到「关闭」');
}

// ---------- 错峰偏移：按账号末两位数字错开各客户端 ----------
{
  const cases = [
    // [consumer, 期望偏移分钟, 说明]
    ['api-key-111111', 1, '末两位 11：符号位 1 奇数=加，数值 1'],
    ['api-key-123456', 6, '末两位 56：符号位 5 奇数=加，数值 6'],
    ['api-key-123424', -4, '末两位 24：符号位 2 偶数=减，数值 4'],
    ['api-key-123450', 0, '末两位 50：数值 0 → 不偏移'],
    ['api-key-abcd', 0, '末两位不是数字 → 不偏移'],
    ['', 0, '无账号 → 不偏移'],
  ];
  cases.forEach(([consumer, offset, why]) => {
    const box = makeSandbox();
    let timerMs = 0;
    box.$ = () => null;
    box.setTimeout = (fn, ms) => { timerMs = ms; return 7; };
    box.clearTimeout = () => {};
    box.state = { cfg: { autoRefresh: HIGH }, inFlight: false, consumer };
    box.loadAll = () => {};
    vm.runInContext(slice('// ---------- 自动刷新', '/** 离线优先'), box);

    vm.runInContext('setupAutoRefresh()', box);
    assert.ok(inRange(timerMs, HIGH + offset),
      'consumer=' + consumer + ' 应为 ' + (HIGH + offset) + ' 分钟（' + why + '），实际 ' + timerMs);
  });

  // 低档同样叠加偏移
  const box = makeSandbox();
  let timerMs = 0;
  box.$ = () => null;
  box.setTimeout = (fn, ms) => { timerMs = ms; return 7; };
  box.clearTimeout = () => {};
  box.state = { cfg: { autoRefresh: LOW }, inFlight: false, consumer: 'api-key-111111' };
  box.loadAll = () => {};
  vm.runInContext(slice('// ---------- 自动刷新', '/** 离线优先'), box);
  vm.runInContext('setupAutoRefresh()', box);
  assert.ok(inRange(timerMs, LOW + 1), '低档 480 + 1 分钟偏移');
}

// ---------- 抖动：同一档位多次排程落在不同间隔，且永不短于基准 ----------
{
  const box = makeSandbox();
  const seen = [];
  box.$ = () => null;
  box.setTimeout = (fn, ms) => { seen.push(ms); return 7; };
  box.clearTimeout = () => {};
  box.state = { cfg: { autoRefresh: HIGH }, inFlight: false, consumer: '' };
  box.loadAll = () => {};
  vm.runInContext(slice('// ---------- 自动刷新', '/** 离线优先'), box);

  for (let i = 0; i < 40; i++) vm.runInContext('setupAutoRefresh()', box);
  assert.strictEqual(seen.length, 40);
  assert.ok(seen.every((ms) => inRange(ms, HIGH)), '全部落在 [档位, 档位 + 60 秒]');
  assert.ok(new Set(seen).size > 20, '多次排程应取到不同间隔（避免同偏移的客户端落在同一秒）');
}

// ---------- setAutoRefresh：落配置并重建定时器 ----------
{
  const box = makeSandbox();
  const store = new Map();
  box.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  };
  box.state = {
    cfg: { gatewayBaseUrl: 'https://gw.example.com', apiKey: 'sk-aaaa', autoRefresh: 0 },
    inFlight: false, consumer: ''
  };
  let timerMs = 0;
  box.$ = () => null;
  box.setTimeout = (fn, ms) => { timerMs = ms; return 7; };
  box.clearTimeout = () => {};
  box.lastLoadAt = 0;
  vm.runInContext(slice('// ---------- 自动刷新', '/** 离线优先'), box);

  vm.runInContext('setAutoRefresh(' + LOW + ')', box);
  assert.strictEqual(box.state.cfg.autoRefresh, LOW, '切到低档后配置生效');
  assert.strictEqual(box.C.readLocal().autoRefresh, LOW, '档位写入 localStorage');
  assert.ok(inRange(timerMs, LOW), '定时器按新档位重建（含抖动）');

  vm.runInContext('setAutoRefresh(0)', box);
  assert.strictEqual(box.C.readLocal().autoRefresh, 0, '关闭后写入 0（不会回退到 config.js 默认）');
}

// ---------- 回前台补刷：超过间隔才拉，随机延迟后发；后台与在途跳过 ----------
{
  const box = makeSandbox();
  let handler = null;
  let pending = null;
  box.document.addEventListener = (type, fn) => { if (type === 'visibilitychange') handler = fn; };
  box.setTimeout = (fn, ms) => { pending = { fn, ms }; return 7; };
  box.clearTimeout = () => { pending = null; };
  box.state = { cfg: { autoRefresh: HIGH }, inFlight: false, consumer: '' };
  box.lastLoadAt = 0;
  let loads = 0;
  box.loadAll = () => { loads++; };
  box.$ = () => null;
  vm.runInContext(slice('// ---------- 自动刷新', '/** 离线优先'), box);

  vm.runInContext('bindAutoRefreshVisibility()', box);
  assert.strictEqual(typeof handler, 'function', '注册了 visibilitychange 监听');

  box.lastLoadAt = Date.now() - 10 * 60000;
  handler();
  assert.strictEqual(pending, null, '未超过间隔不排补刷');

  box.lastLoadAt = Date.now() - (HIGH + 1) * 60000;
  handler();
  assert.ok(pending, '超过间隔排一次延迟补刷');
  assert.ok(pending.ms >= 0 && pending.ms <= 90 * 1000, '补刷延迟落在 0~90 秒（摊开多人同时切回前台）');
  assert.strictEqual(loads, 0, '补刷不是立即发，延迟未到前不发请求');
  pending.fn();
  assert.strictEqual(loads, 1, '延迟到点后补一次');

  // 延迟期间切回后台：取消补刷
  box.lastLoadAt = Date.now() - (HIGH + 1) * 60000;
  handler();
  assert.ok(pending, '再次排补刷');
  box.document.hidden = true;
  handler();
  assert.strictEqual(pending, null, '切回后台取消挂起的补刷');

  // 延迟到点时页面已在后台 / 取数在途：丢弃
  box.document.hidden = false;
  box.lastLoadAt = Date.now() - (HIGH + 1) * 60000;
  handler();
  box.document.hidden = true;
  const staleFn = pending.fn;
  pending = null;   // 模拟定时器到点：回调执行后句柄即失效
  staleFn();
  assert.strictEqual(loads, 1, '延迟到点时页面已回后台则不补刷');

  box.document.hidden = false;
  box.state.inFlight = true;
  handler();
  assert.strictEqual(pending, null, '取数在途时不排补刷');

  box.state.inFlight = false;
  box.state.cfg.autoRefresh = 0;
  handler();
  assert.strictEqual(pending, null, '仅手动刷新模式下不补刷');
}

console.log('panel-auto-refresh.test.js: all assertions passed');
