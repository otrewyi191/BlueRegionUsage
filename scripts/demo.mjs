// Local-only preview using the upstream mock implementation. No real keys or network calls.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.mjs';

const env = { ...process.env, VEFAAS_OPS_MOCK: '1', OPS_CONSUMER_HEADER: 'X-Forward-Consumer' };
delete env.API_KEY;
const child = spawn(process.platform === 'win32' ? 'python' : 'python3', ['-u', '-c', [
  'import contextlib, sys',
  'with contextlib.redirect_stdout(sys.stderr):',
  '    from vefaas_ops import ThreadingHTTPServer, Handler, MOCK_MODE',
  'assert MOCK_MODE',
  'server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)',
  'print(server.server_port)',
  'server.serve_forever()'
].join('\n')], { env, cwd: fileURLToPath(new URL('../functions/ops/', import.meta.url)),
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
process.on('exit', () => child.kill());
child.on('exit', code => {
  // Cleanup intentionally signals Python. Preserve the result of the Node checks.
  if (!child.killed) process.exit(code || 1);
});
const lines = createInterface({ input: child.stdout });
const [port] = await once(lines, 'line');
if (!/^\d+$/.test(port)) throw new Error('Could not start mock gateway');
const app = createApp({
  demo: true, apiKey: 'no-credentials-in-demo',
  request(url, { signal }) {
    return fetch('http://127.0.0.1:' + port + url.pathname + url.search,
      { signal, redirect: 'error', headers: { 'X-Forward-Consumer': 'api-key-demo0001' } });
  }
});
const check = process.argv.includes('--check');
app.listen(check ? 0 : 18787, '127.0.0.1');
await once(app, 'listening');
const base = 'http://127.0.0.1:' + app.address().port;
console.log('Demo only: ' + base + '/');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.close(() => process.exit(0)));
if (check) {
  try {
    const html = await (await fetch(base)).text();
    assert.match(html, /演示模式/);
    for (const [, path] of html.matchAll(/<(?:script|link) [^>]*?(?:src|href)="([^"]+)"/g)) {
      const url = new URL(path, base);
      assert.equal(url.origin, base);
      const response = await fetch(url);
      assert.equal(response.status, 200, path);
      assert.ok((await response.text()).length > 0);
    }
    for (const path of ['models', 'usage/summary?window=today', 'usage/summary?window=week',
      'usage/summary?window=month', 'usage/by-model?window=today', 'usage/by-provider?window=week',
      'usage/performance?hours=24&group_by=model', 'usage/daily?days=14', 'usage/daily-credit?days=14',
      'usage/hourly', 'usage/hourly-credit']) {
      const response = await fetch(base + '/v1/' + path);
      assert.equal(response.status, 200, path);
      const payload = await response.json();
      assert.equal(payload.mock, true, path);
      assert.ok(path.startsWith('usage/summary') ? Number.isFinite(payload.data.total_tokens) :
        Array.isArray(payload.data), path);
      console.log('OK', path);
    }
  } finally {
    app.close();
    child.kill();
  }
}
