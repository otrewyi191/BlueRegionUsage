const assert = require('node:assert/strict');
const test = require('node:test');

global.window = { BRU: {} };
require('../panel/js/credit-history.js');
const history = window.BRU.creditHistory;
const days = ['2026-11-01', '2026-11-02'];
const at = Date.parse('2026-11-02T05:00:00Z');
function day(date, req, cached, rsp) {
  return { date, req_tokens: req, cached_tokens: cached, rsp_tokens: rsp };
}

test('allocates each category independently and preserves the window total', () => {
  const ledger = {};
  history.record(ledger, [{
    credit: 9, credit_breakdown: { input: 4, cached: 2, output: 3 },
    daily: [day(days[0], 140, 100, 5), day(days[1], 60, 0, 10)],
  }], days, at, false);
  assert.equal(ledger[days[0]].daily.used, 4.6);
  assert.equal(ledger[days[1]].daily.used, 4.4);
  assert.equal(ledger[days[0]].daily.allocated, true);
  assert.equal(ledger[days[0]].daily.closed, true);
  assert.equal(ledger[days[1]].daily.closed, false);
});

test('prefers day-level credit, keeps missing prices separate and leaves unknown days blank', () => {
  const ledger = {};
  history.record(ledger, [{
    credit_breakdown: { input: 8, cached: 0, output: 0 },
    daily: [{ ...day(days[0], 1, 0, 0), credit: 3 }, { ...day(days[1], 1, 0, 0), credit: null }],
  }, { daily: [day(days[0], 3, 0, 0), day(days[1], 5, 0, 0)] }], days, at, false);
  assert.equal(ledger[days[0]].daily.used, 3);
  assert.equal(ledger[days[0]].daily.missing, 1);
  assert.equal(ledger[days[0]].daily.allocated, false);
  assert.equal(ledger[days[1]].daily.used, null);
  assert.equal(ledger[days[1]].daily.missing, 2);
});

test('preserves day-to-date samples, replacing their displayed value with a completed estimate', () => {
  const ledger = {};
  history.record(ledger, [{ credit: 12.5 }], [days[0]], at - history.DAY, true);
  assert.equal(history.display(ledger[days[0]]).closed, false);
  history.record(ledger, [{ daily: [day(days[0], 1, 0, 0), day(days[1], 0, 0, 0)], credit: 18 }], days, at, false);
  assert.equal(history.display(ledger[days[0]]).used, 18);
  assert.equal(ledger[days[0]].sample.used, 12.5);
  assert.equal(ledger[days[0]].sample.at, at - history.DAY);
  assert.equal(ledger[days[1]].daily.used, 0);
});

test('missing component counts produce gaps and empty responses record actual zeros', () => {
  const ledger = {};
  history.record(ledger, [{ daily: [day(days[0], 1, 0, 0)], credit: 20 }], days, at, false);
  assert.equal(ledger[days[0]].daily.used, null);
  assert.equal(ledger[days[1]].daily.used, null);
  history.record(ledger, [], [days[1]], at, true);
  assert.equal(ledger[days[1]].sample.used, 0);
});

test('account namespaces isolate keys and use UTC+8 across month boundaries', async () => {
  const config = { gatewayBaseUrl: 'https://test.invalid', apiKey: 'private-example-key' };
  const key = await history.storeKey(config);
  assert.match(key, /\.[\da-f]{64}$/);
  assert.notEqual(key, await history.storeKey({ ...config, apiKey: 'other' }));
  assert.equal(key, await history.storeKey({ ...config, gatewayBaseUrl: config.gatewayBaseUrl + '/' }));
  assert.equal(history.dateAt(Date.parse('2026-10-31T16:00:00Z')), days[0]);
  assert.deepEqual(history.range('2026-10-31', '2026-11-02'), ['2026-10-31', ...days]);
});

test('daily-credit covers previous months and preserves explicit nulls ahead of allocations', () => {
  const ledger = {};
  history.record(ledger, [{ daily: [day(days[0], 1, 0, 0), day(days[1], 4, 0, 0)], credit: 20,
    credit_breakdown: { input: 20, cached: 0, output: 0 } }], days, at, false);
  history.recordReported(ledger, [{date: '2026-10-31', credit: 7}, {date: days[0], credit: null},
    {date: days[1], credit: 19}], at);
  assert.equal(history.display(ledger['2026-10-31']).used, 7);
  assert.equal(history.display(ledger[days[0]]).used, null);
  assert.equal(history.display(ledger[days[1]]).used, 19);
  history.record(ledger, [{credit: 20}], [days[1]], at + 120000, true);
  assert.equal(history.display(ledger[days[1]]).used, 20);
});
