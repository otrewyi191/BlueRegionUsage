// BlueRegion Usage server edition. No credentials in static files or browser storage.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DEFAULT_GATEWAY = 'https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com';
// Let the upstream function report its own timeout before the proxy gives up.
export const UPSTREAM_TIMEOUT_MS = 35_000;
const period = { window: /^(today|week|month)$/, fresh: /^1$/ };
const daily = { days: /^(?:[1-9]|[12]\d|3[01])$/, fresh: /^1$/ };
const hourly = { hours: /^(?:[1-9]|[1-6]\d|7[0-2])$/, fresh: /^1$/ };
const routes = new Map([
  ['/v1/models', {}],
  ['/v1/usage/summary', period],
  ['/v1/usage/by-model', period],
  ['/v1/usage/by-provider', period],
  ['/v1/usage/daily', daily],
  ['/v1/usage/daily-credit', daily],
  ['/v1/usage/hourly', hourly],
  ['/v1/usage/hourly-credit', hourly],
  ['/v1/usage/performance', { hours: /^[1-9]\d{0,2}$/, group_by: /^(model|provider)$/ }]
]);

function validQuery(path, params) {
  const rules = routes.get(path);
  const seen = new Set();
  for (const [name, value] of params) {
    if (!Object.hasOwn(rules, name) || seen.has(name) || !rules[name].test(value)) return false;
    if (name === 'hours' && Number(value) > 744) return false;
    seen.add(name);
  }
  return true;
}

function gateway(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('Invalid GATEWAY_BASE_URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('GATEWAY_BASE_URL must be HTTPS with no credentials, query or fragment');
  return url.href.replace(/\/+$/, '').replace(/\/v1$/, '');
}

const asset = name => new URL('./' + name, import.meta.url);
function loadPanel(demo) {
  const files = new Map();
  files.set('/echarts.min.js', readFileSync(asset('vendor/echarts.min.js')));
  let html = readFileSync(asset('panel/index.html'), 'utf8');
  // Keep the original standalone/DSH bootstrap intact on disk.
  const head = html.indexOf('<!-- ECharts CDN');
  const end = html.indexOf('</head>');
  if (head < 0 || end <= head) throw new Error('Panel bootstrap changed');
  html = html.slice(0, head) + '<script src="/echarts.min.js"></script>\n' + html.slice(end);
  if (demo) html = html.replace('<body>', '<body><div class="insecure-banner">演示模式 · 以下为模拟数据，未连接真实网关</div>');
  files.set('/', html);
  files.set('/index.html', html);
  files.set('/config.js', 'window.BRU_SERVER = true;\n');
  for (const file of ['css/style.css', 'js/config.js', 'js/format.js', 'js/cache.js',
    'js/api.js', 'js/charts.js', 'js/credit-history.js', 'js/app.js']) {
    files.set('/' + file, readFileSync(asset('panel/' + file)));
  }
  const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
  return { files, csp };
}

function reply(res, status, data, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
  res.end(type === 'application/json' ? JSON.stringify(data) : data);
}

function fail(res, status, message) {
  reply(res, status, { error: { message } });
}

async function readPayload(response, key) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new Error('Oversized response');
    chunks.push(chunk);
  }
  // Reject any reflected credential (including JSON escapes) before returning data.
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'), (field, value) => {
    if (field.includes(key) || (typeof value === 'string' && value.includes(key)))
      throw new Error('Unsafe response');
    return value;
  });
  if (!payload || typeof payload !== 'object' || payload.data == null) throw new Error('Unexpected payload');
  return payload;
}

export function createApp({ apiKey, baseUrl = DEFAULT_GATEWAY, request = fetch, demo = false, publicHost = '',
  timeoutMs = UPSTREAM_TIMEOUT_MS }) {
  const key = apiKey?.trim();
  if (!key || !/^[!-~]+$/.test(key)) throw new Error('Set API_KEY to a non-empty key without the Bearer prefix');
  const base = gateway(baseUrl);
  const { files, csp } = loadPanel(demo);
  const allowed = new Set(['localhost', '127.0.0.1', '[::1]', publicHost.toLowerCase()].filter(Boolean));
  let active = 0;
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', csp);
    try {
      const host = (req.headers.host || '').toLowerCase();
      const origin = req.headers.origin;
      if (!allowed.has(host.replace(/:\d+$/, '')) ||
          (origin && origin !== 'http://' + host && origin !== 'https://' + host))
        return fail(res, 403, 'Forbidden');
      if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Read only');
      const path = req.url.split('?')[0];
      if (path === '/healthz') return reply(res, 200, { ok: true, demo, upstreamTimeoutMs: timeoutMs });
      if (files.has(path)) {
        const type = path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'text/html';
        return reply(res, 200, files.get(path), type);
      }
      if (!routes.has(path)) return fail(res, 404, 'Not found');
      if (req.method !== 'GET') return fail(res, 405, 'GET only');
      if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))
        return fail(res, 403, 'Forbidden');
      const { searchParams } = new URL(req.url, 'http://localhost');
      if (!validQuery(path, searchParams)) return fail(res, 400, 'Invalid parameters');
      if (active >= 24) return fail(res, 429, '查询繁忙，请稍后重试');
      const target = new URL(base + path);
      target.search = searchParams.toString();
      const signal = AbortSignal.timeout(timeoutMs);
      active++;
      try {
        const upstream = await request(target, {
          method: 'GET', redirect: 'error', signal,
          headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' }
        });
        if (!upstream.ok) {
          await upstream.body?.cancel();
          const retry = upstream.headers.get('retry-after');
          if (retry && /^\d{1,4}$/.test(retry)) res.setHeader('Retry-After', retry);
          const code = upstream.status >= 400 ? upstream.status : 502;
          const errors = { 401: '网关拒绝了服务端 API_KEY，请更新后重启', 403: '网关限制访问',
            404: '网关未提供该接口', 429: '网关限流，请稍后重试',
            504: '上游网关返回 504，用量服务未及时响应，请稍后刷新' };
          return fail(res, code, errors[code] || '网关请求失败 (' + code + ')');
        }
        reply(res, 200, await readPayload(upstream, key));
      } catch (err) {
        if (signal.aborted) return fail(res, 504, '本地代理等待上游响应超过 ' + timeoutMs / 1000 + ' 秒（504）');
        const code = err.cause?.code;
        if (code === 'ENOTFOUND' || code === 'EAI_AGAIN')
          return fail(res, 502, '服务端无法解析上游网关域名，请检查 DNS');
        if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT')
          return fail(res, 504, '服务端连接上游网关超时（504），请检查网络或代理');
        fail(res, 502, '网关连接失败或响应异常，请检查网关地址和网络');
      } finally { active--; }
    } catch {
      if (!res.headersSent) fail(res, 500, '服务异常');
      else res.destroy();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { API_KEY, GATEWAY_BASE_URL, PORT = '8787', HOST = '127.0.0.1', PUBLIC_HOST } = process.env;
  const app = createApp({ apiKey: API_KEY, baseUrl: GATEWAY_BASE_URL || DEFAULT_GATEWAY, publicHost: PUBLIC_HOST });
  app.listen(Number(PORT), HOST, () => console.log('BlueRegion Usage listening on ' + HOST + ':' + app.address().port));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.close());
}
