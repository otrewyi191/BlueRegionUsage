import { assert, test } from 'orca/testing'
import {
  creditFromRows,
  creditOn,
  formatReport,
  quotaRows,
  rowCredit,
  toLimit,
  worstQuota,
  type ByModelRow,
  type ModelCatalogEntry,
  type SnapshotPayload,
} from './format'
import { errorPayload, okPayload, unconfiguredPayload } from './fixtures'

function row(partial: Partial<ByModelRow> & { model: string }): ByModelRow {
  return {
    req_tokens: 0,
    rsp_tokens: 0,
    cached_tokens: 0,
    total_tokens: 0,
    request_count: 0,
    share: null,
    ...partial,
  }
}

function catalog(entries: ModelCatalogEntry[]): Map<string, ModelCatalogEntry> {
  return new Map(entries.map((e) => [e.id, e]))
}

test('prefers server-side row credit and never falls back when credit is explicitly null', () => {
  const cat = catalog([{ id: 'm1', credit: 10, creditHistory: [] }])
  const priced = row({ model: 'm1', total_tokens: 1_000_000, credit: 2.5 })
  assert.equal(rowCredit(priced, cat), 2.5)
  assert.equal(creditFromRows([priced], cat), 2.5)

  const unpriced = row({ model: 'm1', total_tokens: 1_000_000, credit: null })
  assert.equal(rowCredit(unpriced, cat), null)
  assert.equal(creditFromRows([unpriced], cat), null)

  const mixed = [priced, unpriced]
  assert.equal(creditFromRows(mixed, cat), 2.5)
})

test('falls back to catalog coefficients for old backends (daily segments + current coefficient)', () => {
  const cat = catalog([
    {
      id: 'm1',
      credit: 4,
      creditHistory: [
        { from: '2026-08-01', credit: 2 },
        { from: '2026-09-01', credit: 4 },
      ],
    },
  ])
  assert.equal(creditOn(cat.get('m1')!, '2026-08-15'), 2)
  assert.equal(creditOn(cat.get('m1')!, '2026-09-15'), 4)
  assert.equal(creditOn(cat.get('m1')!, null), 4)

  const segmented = row({
    model: 'm1',
    total_tokens: 2_000_000,
    daily: [
      { date: '2026-08-15', req_tokens: 0, rsp_tokens: 0, total_tokens: 1_000_000 },
      { date: '2026-09-15', req_tokens: 0, rsp_tokens: 0, total_tokens: 1_000_000 },
    ],
  })
  assert.equal(rowCredit(segmented, cat), 6)
  assert.equal(creditFromRows([segmented], cat), 6)

  const flat = row({ model: 'm1', total_tokens: 1_000_000 })
  assert.equal(rowCredit(flat, cat), 4)
  assert.equal(creditFromRows([flat], null), null)
})

test('empty rows count as zero credit when the request succeeded; failed requests are null', () => {
  assert.equal(creditFromRows([], null, true), 0)
  assert.equal(creditFromRows([], null, false), null)
})

test('computes quota percentages, tones and the worst window', () => {
  const rows = quotaRows(
    { today: 80, week: 100, month: 50 },
    { daily: 100, weekly: 100, monthly: 100 },
  )
  assert.deepEqual(
    rows.map((r) => [r.window, r.tone, Math.round(r.pct as number)]),
    [
      ['today', 'warning', 80],
      ['week', 'danger', 100],
      ['month', 'success', 50],
    ],
  )
  assert.equal(worstQuota(rows)?.window, 'week')

  const unlimited = quotaRows({ today: 3, week: null, month: 0 }, { daily: null, weekly: 10, monthly: null })
  assert.deepEqual(
    unlimited.map((r) => r.pct),
    [null, null, null],
  )
  assert.equal(worstQuota(unlimited), null)
  assert.equal(toLimit(0), null)
  assert.equal(toLimit(150), 150)
  assert.equal(toLimit(''), null)
})

test('formatReport renders KPI, quota bars and models for each status', () => {
  const report = formatReport(okPayload())
  assert.match(report, /蓝区火山 API 用量 · 今日/)
  assert.match(report, /总 Tokens：1\.2M/)
  assert.match(report, /今日\s+12\.50 \/ 100/)
  assert.match(report, /本周\s+60\.00 \/ 100/)
  const over = formatReport(okPayload({ credits: { today: 120, week: 60, month: 110 } }))
  assert.match(over, /今日\s+120\.00 \/ 100.*已超限/)
  assert.match(over, /MiniMax-M4/)
  assert.match(over, /本月用量：15\.4M tokens/)
  assert.match(over, /缓存命中率 70\.0%/)

  assert.match(formatReport(unconfiguredPayload()), /未配置/)
  assert.match(formatReport(errorPayload()), /查询失败（http）/)
})

test('formatReport keeps working when credit is missing', () => {
  const payload: SnapshotPayload = okPayload({
    credits: { today: null, week: null, month: null },
    limits: { daily: null, weekly: null, monthly: null },
  })
  const report = formatReport(payload)
  assert.match(report, /今日\s+--/)
  assert.match(report, /未设限额|--/)
})
