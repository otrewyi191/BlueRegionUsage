import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createApp, DEFAULT_GATEWAY, UPSTREAM_TIMEOUT_MS } from '../server.mjs';

const secret = 'unit-test-key-not-valid';
async function start(t, request, options = {}) {
  const app = createApp({ apiKey: secret, request, ...options });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  return (path, options) => fetch('http://127.0.0.1:' + app.address().port + path, options);
}

test('startup requires a key and a fixed HTTPS target', () => {
  for (const apiKey of [undefined, '', ' ', 'Bearer key', 'bad\nheader'])
    assert.throws(() => createApp({ apiKey }), /API_KEY/);
  for (const baseUrl of ['http://example.org', 'https://a:b@example.org', 'https://example.org?x=1', 'data:text/plain,x'])
    assert.throws(() => createApp({ apiKey: secret, baseUrl }), /GATEWAY_BASE_URL/);
});

test('public files contain no key, private files are never served', async t => {
  const get = await start(t, () => { throw Error('unexpected request'); });
  for (const path of ['/', '/config.js', '/healthz', '/js/config.js', '/echarts.min.js']) {
    const response = await get(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);
    const body = await response.text();
    assert.ok(!body.includes(secret));
    if (path === '/') assert.doesNotMatch(body, /<script[^>]+https:|演示模式/);
    if (path === '/config.js') assert.equal(body.trim(), 'window.BRU_SERVER = true;');
  }
  for (const path of ['/.env', '/.git/config', '/server.mjs', '/panel/config.js', '/js/../.env', '/config.example.js'])
    assert.equal((await get(path)).status, 404, path);
});

test('only usage queries reach the gateway, with server credentials and no client headers', async t => {
  const calls = [];
  const get = await start(t, (url, options) => {
    calls.push({ url: url.href, options });
    return Response.json({ data: { total_tokens: 17 } });
  });
  const path = '/v1/usage/summary?window=week&fresh=1';
  const response = await get(path, { headers: { Authorization: 'Bearer wrong', 'X-Forward-Consumer': 'forged', Cookie: 'c=bad' } });
  assert.equal((await response.json()).data.total_tokens, 17);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, DEFAULT_GATEWAY + path);
  assert.equal(calls[0].options.redirect, 'error');
  assert.deepEqual(calls[0].options.headers, { Authorization: 'Bearer ' + secret, Accept: 'application/json' });
  for (const invalid of ['/v1/usage/daily?days=32', '/v1/usage/hourly?hours=73', '/v1/usage/performance?hours=745',
    '/v1/usage/summary?window=week&window=month', '/v1/models?consumer=a', '/v1/models?toString=b',
    '/v1/usage/summary?url=https://example.org', '/v1/usage/by-model?window=bad']) {
    assert.equal((await get(invalid)).status, 400);
  }
  assert.equal((await get('/v1/chat/completions')).status, 404);
  assert.equal((await get(path, { method: 'POST' })).status, 405);
  assert.equal((await get(path, { headers: { Origin: 'https://example.org' } })).status, 403);
  assert.equal(calls.length, 1);
});

test('gateway error bodies and reflected keys are not forwarded', async t => {
  const replies = [
    () => Response.json({ error: { message: secret } }, { status: 401 }),
    () => Response.json({ data: [], consumer: secret }),
    () => new Response('<html>HTML</html>'),
    () => { throw Error(secret); },
    () => new Response(secret, { status: 429, headers: { 'Retry-After': '2' } })
  ];
  const get = await start(t, () => replies.shift()());
  for (const status of [401, 502, 502, 502, 429]) {
    const response = await get('/v1/models');
    assert.equal(response.status, status);
    if (status === 429) assert.equal(response.headers.get('retry-after'), '2');
    assert.ok(!(await response.text()).includes(secret));
  }
});

test('a /v1 gateway prefix is normalized and health reports the proxy deadline', async t => {
  let target;
  const get = await start(t, url => {
    target = url.href;
    return Response.json({ data: { total_tokens: 13 } });
  }, { baseUrl: DEFAULT_GATEWAY + '/v1/' });
  const health = await (await get('/healthz')).json();
  assert.equal(health.upstreamTimeoutMs, 35000);
  assert.equal((await get('/v1/usage/summary?window=today')).status, 200);
  assert.equal(target, DEFAULT_GATEWAY + '/v1/usage/summary?window=today');
});

test('proxy deadline, upstream 504 and DNS errors have distinct sanitized messages', async t => {
  const replies = [
    signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
    () => new Response(secret, { status: 504 }),
    () => { throw new Error(secret, { cause: { code: 'ENOTFOUND' } }); },
    () => { throw new Error(secret, { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }); }
  ];
  const get = await start(t, (_, { signal }) => replies.shift()(signal), { timeoutMs: 70 });
  for (const [status, pattern] of [[504, /本地代理/], [504, /上游网关返回/], [502, /DNS/], [504, /连接上游网关超时/]]) {
    const response = await get('/v1/usage/summary?window=today');
    assert.equal(response.status, status);
    const msg = (await response.json()).error.message;
    assert.match(msg, pattern);
    assert.ok(!msg.includes(secret));
  }
});

test('server mode ignores stale browser credentials and keeps snapshots in memory', async () => {
  const storage = new Map();
  const localStorage = {
    getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k)
  };
  const old = { gatewayBaseUrl: 'https://example.org', apiKey: 'old', theme: 'dark' };
  storage.set('blueregion-usage.preferences.v1', JSON.stringify(old));
  const window = { BRU_SERVER: true, localStorage, location: { origin: 'http://localhost:8787' } };
  const calls = [];
  const context = vm.createContext({ window, URL, AbortController, setTimeout, clearTimeout,
    fetch: (url, opts) => { calls.push({ url, opts }); return Promise.resolve(Response.json({ data: [] })); } });
  for (const name of ['config', 'api', 'cache'])
    vm.runInContext(readFileSync(new URL('../panel/js/' + name + '.js', import.meta.url), 'utf8'), context);
  const { config, api, cache } = window.BRU;
  assert.ok(api.TIMEOUT_MS > UPSTREAM_TIMEOUT_MS);
  const cfg = config.load();
  assert.equal(cfg.gatewayBaseUrl, window.location.origin);
  assert.equal(cfg.apiKey, '');
  assert.equal(cfg.theme, 'dark');
  assert.ok(config.validate(cfg).ok);
  config.saveLocal(old);
  cache.saveConsumer(cfg.gatewayBaseUrl, 'demo-user');
  assert.equal(cache.readConsumer(cfg.gatewayBaseUrl), 'demo-user');
  assert.equal(storage.size, 1);
  assert.deepEqual(JSON.parse([...storage.values()][0]), { theme: 'dark' });
  await api.models(old);
  assert.equal(calls[0].url, window.location.origin + '/v1/models');
  assert.equal(calls[0].opts.headers.Authorization, undefined);
});

test('simultaneous requests share a lookup, different windows and refresh are isolated', async t => {
  let calls = 0;
  let time = Date.parse('2026-04-02T04:00:00Z');
  const get = await start(t, async () => {
    const n = ++calls;
    await new Promise(resolve => setTimeout(resolve, 25));
    return Response.json({ data: { n } });
  }, { now: () => time });
  const path = '/v1/usage/summary?window=today';
  const read = async p => (await (await get(p)).json()).data.n;
  assert.deepEqual(await Promise.all([read(path), read(path), read(path)]), [1, 1, 1]);
  assert.equal(await read(path), 1);
  assert.equal(await read('/v1/usage/summary?window=month'), 2);
  assert.equal(await read(path + '&fresh=1'), 3);
  assert.equal(await read(path), 3);
  time += 90001;
  assert.equal(await read(path), 4);
});

test('5xx fallback has the original timestamp, never crosses a day or hides auth failure', async t => {
  let time = Date.parse('2026-04-02T04:00:00Z');
  let status;
  const get = await start(t, () => status === 200
    ? Response.json({ data: [{ n: 17 }] }) : new Response(secret, { status }), { now: () => time });
  const path = '/v1/usage/daily?days=14';
  const fill = async () => {
    status = 200;
    assert.equal((await get(path + '&fresh=1')).status, 200);
    return time;
  };
  const at = await fill();
  for (status of [502, 503, 504]) {
    time += 95000;
    const body = await (await get(path)).json();
    assert.deepEqual(body.proxy_cache, { saved_at: at, failed_status: status });
    assert.equal(body.warning, 'data_stale');
    assert.equal(body.data[0].n, 17);
    assert.equal((await get('/v1/usage/daily?days=7')).status, status);
  }
  time = at + 1800000;
  assert.equal((await get(path)).status, 504);
  for (const auth of [401, 403]) {
    await fill();
    status = auth;
    assert.equal((await get(path + '&fresh=1')).status, auth);
    status = 502;
    assert.equal((await get(path)).status, 502);
  }
  time = Date.parse('2026-04-02T15:59:59Z');
  await fill();
  time += 2000;
  status = 503;
  assert.equal((await get(path)).status, 503);
});

test('panel limits parallel usage queries and labels shorter trends and derived totals', async () => {
  const src = readFileSync(new URL('../panel/js/app.js', import.meta.url), 'utf8');
  const row = { req_tokens: 100, rsp_tokens: 20, cached_tokens: 80, request_count: 5 };
  const days = [];
  let active = 0, peak = 0, summaryCalls = 0;
  function query(value, status) {
    peak = Math.max(peak, ++active);
    return new Promise((resolve, reject) => setTimeout(() => {
      active--;
      if (status) reject({ status });
      else resolve(value);
    }, 5));
  }
  const ok = () => query({ data: [] });
  const ctx = vm.createContext({
    window: { BRU_SERVER: true }, state: { period: 'today' },
    setTimeout: fn => setTimeout(fn, 1), allSettled: jobs => Promise.allSettled(jobs),
    periodParams: () => ({ window: 'today', hours: 17 }),
    API: {
      summary: () => { summaryCalls++; return query(null, 502); },
      byModel: (_, window) => query({ window, as_of: 4500, data: [row, row] }),
      daily: (_, n) => { days.push(n); return query({ data: [] }, n === 14 ? 503 : 0); },
      byProvider: ok, hourly: ok, performance: ok, dailyCredit: ok, hourlyCredit: ok
    }
  });
  vm.runInContext(src.slice(src.indexOf('function isTransientFailure('), src.indexOf('function extractTtft(')), ctx);
  const events = [];
  const result = await ctx.fetchAll({}, () => false, () => events.push('core'), {
    onItem: name => events.push(name)
  });
  assert.equal(peak, 2);
  assert.equal(summaryCalls, 1);
  assert.equal(result.summary.value.data.total_tokens, 240);
  assert.equal(result.summary.value.data.request_count, 10);
  assert.equal(result.summary.value.data.cache_hit_rate, 0.8);
  assert.equal(result.summary.value.compare, null);
  assert.match(result.summary.value.fallbackNote, /502/);
  assert.deepEqual(days, [14, 7]);
  assert.match(result.daily.value.fallbackNote, /503.*7 天/);
  assert.ok(events.indexOf('hourly') >= 0 && events.indexOf('hourly') < events.indexOf('core'));
  for (const [status, window, data] of [[401, 'today', [row]], [503, 'month', [row]], [502, 'today', [{}]]]) {
    const out = { summary: { reason: { status } }, byModel: { value: { window, data, as_of: 4500 } } };
    ctx.recoverSummary(out, 'today');
    assert.equal(out.summary.reason.status, status);
  }
});

test('derived charts show only reported metrics and leave absent buckets blank', () => {
  const src = readFileSync(new URL('../panel/js/app.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({ window: { addEventListener() {} }, document: { documentElement: { getAttribute: () => 'light' } } });
  vm.runInContext(src.slice(src.indexOf('function recoverSeries('), src.indexOf('function fetchAll(')), ctx);
  vm.runInContext(readFileSync(new URL('../panel/js/charts.js', import.meta.url), 'utf8'), ctx);
  const charts = ctx.window.BRU.charts;
  const fmt = { abbrev: String, shortDate: String, hourLabel: String, fullNumber: String };
  const day = { date: '2026-01-01', req_tokens: 120, rsp_tokens: 3, cached_tokens: 40 };
  const models = { data: [{ daily: [day] }, { daily: [day] }] };
  const error = { status: 503 };
  assert.equal(ctx.recoverSeries('daily', error, models, null, 14), null);
  const trend = ctx.recoverSeries('daily', error, models, null, 1);
  assert.equal(trend.data[0].req_tokens, 240);
  assert.equal(trend.data[0].rsp_tokens, 6);
  const chart = charts.trendOption(trend.data, fmt);
  assert.equal(chart.series.length, 3);
  assert.ok(!chart.legend.data.includes('请求数'));
  const credit = { data: [{ ts: 0, groups: [] }, { ts: 3600, groups: [{ tokens: 5 }, { tokens: 12 }] }] };
  const result = ctx.recoverSeries('hourly', error, null, credit);
  const hourly = charts.hourlyOption(result.data, fmt, { 3600: 1.3 });
  assert.deepEqual(Array.from(hourly.series[0].data), [null, 17]);
  assert.deepEqual(Array.from(hourly.legend.data), ['分组 Tokens', 'Credit']);
  assert.equal(ctx.recoverSeries('hourly', { status: 403 }, null, credit), null);
  credit.data[1].groups[0].tokens = null;
  assert.equal(ctx.recoverSeries('hourly', error, null, credit), null);
});
