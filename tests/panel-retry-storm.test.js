const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const appSrc = fs.readFileSync(path.join(root, 'panel', 'js', 'app.js'), 'utf8');
const start = appSrc.indexOf('function isTransientFailure(');
const end = appSrc.indexOf('function extractTtft(');
assert.ok(start > 0 && end > start, 'expected retry orchestration functions');

function makeContext(summaryImpl) {
  const counts = { summary: 0 };
  const api = {
    summary: () => { counts.summary++; return summaryImpl(counts.summary); },
    byModel: () => Promise.resolve({ data: [] }),
    byProvider: () => Promise.resolve({ data: [] }),
    performance: () => Promise.resolve({ data: [] }),
    daily: () => Promise.resolve({ data: [] }),
    dailyCredit: () => Promise.resolve({ data: [] }),
    hourly: () => Promise.resolve({ data: [] }),
    hourlyCredit: () => Promise.resolve({ data: [] })
  };
  const ctx = {
    Promise, Object, Array, Number, Math, isFinite, setTimeout, clearTimeout,
    console: { info: () => {}, warn: () => {} },
    allSettled: (arr) => Promise.allSettled(arr),
    periodParams: () => ({ window: 'today', days: null, hours: 24 }),
    state: { period: 'today' },
    API: api
  };
  vm.runInNewContext(
    `${appSrc.slice(start, end)} this.__TEST = { isTransientFailure, fetchAll };`,
    ctx
  );
  return { ctx, counts };
}

(async () => {
  const { ctx } = makeContext(() => Promise.resolve({ data: {} }));
  const transient = ctx.__TEST.isTransientFailure;
  const rejected = (reason) => ({ status: 'rejected', reason });

  // 超时/504/函数超时: 后端可能仍在执行, 禁止自动重试
  assert.strictEqual(transient(rejected({ code: 'timeout' })), false);
  assert.strictEqual(transient(rejected({ status: 504, code: 'http' })), false);
  assert.strictEqual(transient(rejected({
    status: 504, code: 'http', errorCode: 'function_invoke_timeout'
  })), false);
  assert.strictEqual(transient(rejected({
    status: 502, code: 'http', message: 'vmp 单飞等待超时'
  })), false);
  assert.strictEqual(transient(rejected({
    status: 502, code: 'http', message: 'vmp http 429'
  })), false, 'server-side VMP retries are already exhausted; do not retry in browser');

  // 限流/普通 5xx/网络抖动仍保留一次自动重试
  assert.strictEqual(transient(rejected({ status: 429, code: 'rate_limit' })), true);
  assert.strictEqual(transient(rejected({ status: 502, code: 'http' })), true);
  assert.strictEqual(transient(rejected({ status: 503, code: 'http' })), true);
  assert.strictEqual(transient(rejected({ code: 'network' })), true);
  assert.strictEqual(transient(rejected({ status: 401, code: 'unauthorized' })), false);

  // 首批有成功请求时, 旧逻辑会重试 timeout; 新逻辑必须保持只发一次
  let run = makeContext(() => Promise.reject({ code: 'timeout' }));
  await run.ctx.__TEST.fetchAll({ gatewayBaseUrl: 'https://x', apiKey: 'k' }, () => false);
  assert.strictEqual(run.counts.summary, 1, 'timeout must not be retried');

  run = makeContext(() => Promise.reject({
    status: 504, code: 'http', errorCode: 'function_invoke_timeout', retryAfterMs: 500
  }));
  await run.ctx.__TEST.fetchAll({ gatewayBaseUrl: 'https://x', apiKey: 'k' }, () => false);
  assert.strictEqual(run.counts.summary, 1, 'function_invoke_timeout must not be retried');

  // 普通 502 仍按原设计重试一次
  run = makeContext((n) => n === 1
    ? Promise.reject({ status: 502, code: 'http', retryAfterMs: 500 })
    : Promise.resolve({ data: {} }));
  await run.ctx.__TEST.fetchAll({ gatewayBaseUrl: 'https://x', apiKey: 'k' }, () => false);
  assert.strictEqual(run.counts.summary, 2, 'ordinary transient 5xx should retry once');

  console.log('panel retry-storm tests passed');
})().catch((err) => { console.error(err); process.exit(1); });
