// Windows one-click entry point. Run in a private terminal, never paste a key into chat.
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { createApp, DEFAULT_GATEWAY } from '../server.mjs';

if (existsSync('.env')) process.loadEnvFile('.env');
const baseUrl = process.env.GATEWAY_BASE_URL || DEFAULT_GATEWAY;
console.log('BlueRegion Usage   |   ' + new URL(baseUrl).origin);
let key = process.env.API_KEY;
if (!key) {
  if (!process.stdin.isTTY) throw new Error('Set API_KEY in an interactive terminal');
  const prompt = createInterface({
    input: process.stdin, terminal: true, historySize: 0,
    output: new Writable({ write(_chunk, _encoding, done) { done(); } })
  });
  process.stdout.write('Paste your API key (hidden, memory only), then press Enter: ');
  try { key = await prompt.question(''); }
  finally { prompt.close(); process.stdout.write('\n'); }
}
const port = Number(process.env.PORT || 8787);
const app = createApp({ apiKey: key, baseUrl });
key = undefined;
app.listen(port, '127.0.0.1');
await once(app, 'listening');
const root = 'http://127.0.0.1:' + app.address().port;
console.log('Dashboard: ' + root + '/   (Ctrl+C to stop)');
// Share the first request with the dashboard. Other periods load only on demand.
try {
  const period = 'today';
  const started = Date.now();
  const res = await fetch(root + '/v1/usage/summary?window=' + period);
  const payload = await res.json();
  console.log(period + ' HTTP ' + res.status + ' in ' + (Date.now() - started) + ' ms');
  if (!res.ok || payload.mock || !Number.isFinite(payload.data?.total_tokens)) {
    console.error(!res.ok ? payload.error?.message : 'No live usage data.');
    console.log('Dashboard still running. Keep this window open and retry in the browser.');
  } else {
    const { total_tokens, request_count, req_tokens, rsp_tokens, cached_tokens } = payload.data;
    console.log(period, { total_tokens, request_count, req_tokens, rsp_tokens, cached_tokens });
  }
} catch {
  console.error('Startup check failed. Dashboard still running. Retry in the browser.');
}
