// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
import { afterEach, assert, beforeEach, mountWorker, mockHost, test, type TestWorker } from 'orca/testing'
import * as main from './worker'

const ENV_KEYS = [
  'XDG_CONFIG_HOME',
  'HOME',
  'BRU_API_KEY',
  'BRU_BASE_URL',
  'BRU_GATEWAY_BASE_URL',
  'BRU_DAILY_CREDIT_LIMIT',
  'BRU_WEEKLY_CREDIT_LIMIT',
  'BRU_MONTHLY_CREDIT_LIMIT',
  'BRU_REFRESH_MINUTES',
] as const

let savedEnv: Record<string, string | undefined> = {}
let savedFetch: typeof fetch
let workers: TestWorker[] = []

async function startWorker(host: ReturnType<typeof mockHost>): Promise<TestWorker> {
  const worker = await mountWorker(main, { host })
  workers.push(worker)
  return worker
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const ROWS: Record<string, Record<string, number>> = {
  today: { req_tokens: 1000, rsp_tokens: 200, cached_tokens: 600, total_tokens: 1200, request_count: 4 },
  week: { req_tokens: 5000, rsp_tokens: 1000, cached_tokens: 2500, total_tokens: 6000, request_count: 20 },
  month: { req_tokens: 20000, rsp_tokens: 4000, cached_tokens: 12000, total_tokens: 24000, request_count: 80 },
}

interface MockGatewayOptions {
  credits?: Record<string, number>
  failAllStatus?: number
  failMessage?: string
  byModelFail?: Record<string, { status: number; body: any }>
  transientTodayFailures?: number
}

/** Mock gateway: models catalog + by-model windows (KPI derived from these rows). */
function mockGateway(opts: MockGatewayOptions = {}) {
  const calls: string[] = []
  const credits = opts.credits || { today: 12.5, week: 60, month: 110 }
  const byModelFail = opts.byModelFail || {}
  let todayFailures = opts.transientTodayFailures || 0
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input))
    calls.push(url.pathname + url.search)
    if (opts.failAllStatus) {
      return json({ error: { message: opts.failMessage || 'gateway exploded' } }, opts.failAllStatus)
    }
    if (url.pathname === '/v1/models') {
      return json({
        object: 'list',
        consumer: 'api-key-test',
        data: [{ id: 'm1', credit: 10, credit_history: [{ from: '2026-01-01', credit: 1.5 }] }],
      })
    }
    if (url.pathname === '/v1/usage/by-model') {
      const w = url.searchParams.get('window') || 'today'
      if (w === 'today' && todayFailures > 0) {
        todayFailures -= 1
        return json({ error: { message: 'transient gateway error' } }, 500)
      }
      const failure = byModelFail[w]
      if (failure) return json(failure.body, failure.status)
      return json({
        object: 'list',
        window: w,
        data: [{ model: 'm1', ...ROWS[w], share: 1, credit: credits[w] ?? 0 }],
      })
    }
    return json({ error: { message: 'not found' } }, 404)
  }) as typeof fetch
  return { calls, byModelFail }
}

function countPath(gw: { calls: string[] }, needle: string): number {
  return gw.calls.filter((c) => c.includes(needle)).length
}

/** Orca 的 worker 返回值 / panel 请求输入必须是严格 JSON：递归拒绝 undefined、NaN、函数等 */
function assertStrictJson(value: unknown, path = 'value'): void {
  if (value === undefined) throw new Error(`non-JSON undefined at ${path}`)
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`non-JSON number at ${path}`)
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertStrictJson(v, `${path}[${i}]`))
    return
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) throw new Error(`non-JSON undefined at ${path}.${k}`)
      assertStrictJson(v, `${path}.${k}`)
    }
    return
  }
  throw new Error(`non-JSON ${typeof value} at ${path}`)
}

beforeEach(() => {
  savedEnv = {}
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  savedFetch = globalThis.fetch
  // Isolate user/opencode config lookup from the real machine.
  process.env.XDG_CONFIG_HOME = `C:/Users/TripleZ/AppData/Local/Temp/opencode/bru-plugin-test-${Date.now()}-${Math.random()}`
  for (const key of ENV_KEYS) {
    if (key !== 'XDG_CONFIG_HOME') delete process.env[key]
  }
})

afterEach(async () => {
  for (const w of workers.splice(0)) {
    try {
      await w.deactivate()
    } catch {
      /* ignore */
    }
  }
  globalThis.fetch = savedFetch
  for (const key of ENV_KEYS) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test('derives three-window KPIs from by-model rows, caches windows and updates the status bar', async () => {
  const gw = mockGateway()
  const host = mockHost({
    secrets: { apiKey: 'BRU_TEST_KEY_0001' },
    settings: { dailyCreditLimit: 100, weeklyCreditLimit: 100, monthlyCreditLimit: 200, refreshMinutes: 5 },
  })
  const worker = await startWorker(host)
  const snap = await worker.request('bru.snapshot', { force: false })
  assertStrictJson(snap)
  assert.equal(snap.status, 'ok')
  assert.equal(snap.consumer, 'api-key-test')
  assert.equal(snap.kpi?.totalTokens, 1200)
  assert.equal(snap.kpi?.uncachedInputTokens, 400)
  assert.equal(snap.kpi?.cacheHitRate, 0.6)
  assert.equal(snap.kpi?.requestCount, 4)
  assert.deepEqual(snap.credits, { today: 12.5, week: 60, month: 110 })
  assert.deepEqual(snap.limits, { daily: 100, weekly: 100, monthly: 200 })
  assert.equal(snap.models?.[0].model, 'm1')
  assert.equal(snap.models?.[0].credit, 12.5)
  assert.equal(snap.periods?.today.kpi?.totalTokens, 1200)
  assert.equal(snap.periods?.week.kpi?.totalTokens, 6000)
  assert.equal(snap.periods?.week.kpi?.requestCount, 20)
  assert.equal(snap.periods?.week.kpi?.cacheHitRate, 0.5)
  assert.equal(snap.periods?.month.kpi?.totalTokens, 24000)
  assert.equal(snap.periods?.month.kpi?.requestCount, 80)
  assert.equal(snap.periods?.month.kpi?.uncachedInputTokens, 8000)
  assert.equal(snap.periods?.month.models[0].totalTokens, 24000)
  assert.equal(snap.periods?.month.models[0].credit, 110)
  assert.equal(typeof snap.periods?.today.fetchedAt, 'number')
  assert.equal(snap.config.keySource, 'orca-secret')
  assert.equal(snap.config.keyMasked, 'BRU_TEST_KE••••01')

  // Never calls /v1/usage/summary (each summary call fans out to 8 VMP queries)
  assert.equal(countPath(gw, '/v1/usage/summary'), 0)
  assert.equal(countPath(gw, '/v1/models'), 1)
  assert.equal(countPath(gw, '/v1/usage/by-model?window=today'), 1)
  assert.equal(countPath(gw, '/v1/usage/by-model?window=week'), 1)
  assert.equal(countPath(gw, '/v1/usage/by-model?window=month'), 1)

  const updates = host.callsOf('statusBar.update')
  assert.ok(updates.length >= 1)
  const last = updates[updates.length - 1] as any
  assert.equal(last.id, 'usage')
  assert.equal(last.text, '蓝区 12.50 / 100 C')
  assert.equal(last.tone, 'success')
  assert.match(last.tooltip, /今日 12\.50 \/ 100/)

  // Within TTL: no new gateway requests at all
  const before = gw.calls.length
  const cached = await worker.request('bru.snapshot', { force: false })
  assert.equal(cached.status, 'ok')
  assert.equal(gw.calls.length, before)

  // Manual refresh (force) refreshes today only; week / month stay cached within their TTL
  const forced = await worker.request('bru.snapshot', { force: true })
  assert.equal(forced.status, 'ok')
  assert.equal(countPath(gw, '/v1/usage/by-model?window=today'), 2)
  assert.equal(countPath(gw, '/v1/usage/by-model?window=week'), 1)
  assert.equal(countPath(gw, '/v1/usage/by-model?window=month'), 1)

  assert.deepEqual(worker.posts, [])
  assert.deepEqual(worker.refusals, [])
  assert.deepEqual(host.refusals, [])
})

test('saveConfig stores key in secrets, limits in settings, clears with 0 and posts updates', async () => {
  const gw = mockGateway()
  const host = mockHost({
    secrets: { apiKey: 'BRU_TEST_KEY_0001' },
    settings: { dailyCreditLimit: 100 },
  })
  const worker = await startWorker(host)
  const initial = await worker.request('bru.snapshot', { force: false })
  assert.equal(initial.status, 'ok')
  assert.equal(countPath(gw, '/v1/usage/by-model?window=today'), 1)

  const res = await worker.request('bru.saveConfig', {
    apiKey: 'BRU_TEST_KEY_0002',
    dailyCreditLimit: 0,
    weeklyCreditLimit: 250,
  })
  assert.equal(res.ok, true)
  assertStrictJson(res)
  assert.match(res.message, /API Key 已保存/)
  const data = host.data()
  assert.equal(data.secrets.apiKey, 'BRU_TEST_KEY_0002')
  assert.equal(data.settings.dailyCreditLimit, 0)
  assert.equal(data.settings.weeklyCreditLimit, 250)

  // Key changed -> cache key changed -> full refetch (one initial + one after save)
  assert.equal(countPath(gw, '/v1/usage/by-model?window=today'), 2)
  assert.equal(countPath(gw, '/v1/usage/by-model?window=month'), 2)
  const updates = worker.posts.filter((p) => p.event === 'bru.updated')
  assert.ok(updates.length >= 1)
  const payload = updates[updates.length - 1].payload as any
  assertStrictJson(payload)
  assert.equal(payload.status, 'ok')
  assert.deepEqual(payload.limits, { daily: null, weekly: 250, monthly: null })
  assert.equal(payload.config.keySource, 'orca-secret')
})

test('reports unconfigured without an API key and hides quota alerts', async () => {
  const host = mockHost({})
  const worker = await startWorker(host)
  const snap = await worker.request('bru.snapshot', { force: false })
  assertStrictJson(snap)
  assert.equal(snap.status, 'unconfigured')
  assert.deepEqual(snap.missing, ['BRU_API_KEY'])
  assert.equal(snap.config.keySource, 'none')
  assert.equal(snap.config.hasKey, false)
  const updates = host.callsOf('statusBar.update')
  const last = updates[updates.length - 1] as any
  assert.equal(last.text, '蓝区用量未配置')
  assert.equal(last.visible, true)
  assert.equal(host.callsOf('notifications.show').length, 0)

  const report = await worker.command('usage')
  assert.equal(typeof report, 'string')
  assert.match(report as string, /未配置/)
})

test('surfaces gateway errors as status=error, retries once and stops on today failure', async () => {
  const gw = mockGateway({ failAllStatus: 500, failMessage: 'gateway exploded' })
  const host = mockHost({ secrets: { apiKey: 'BRU_TEST_KEY_0001' } })
  const worker = await startWorker(host)
  const snap = await worker.request('bru.snapshot', { force: false })
  assertStrictJson(snap)
  assert.equal(snap.status, 'error')
  assert.equal(snap.error?.code, 'http')
  assert.match(snap.error?.message || '', /gateway exploded/)
  // One retry for transient 5xx, and no week/month requests after today failed without cache
  assert.equal(countPath(gw, '/v1/usage/by-model?window=today'), 2)
  assert.equal(countPath(gw, '/v1/usage/by-model?window=week'), 0)
  assert.equal(countPath(gw, '/v1/usage/by-model?window=month'), 0)
  const updates = host.callsOf('statusBar.update')
  const last = updates[updates.length - 1] as any
  assert.equal(last.text, '蓝区用量获取失败')
  assert.equal(last.tone, 'warning')
})

test('retries once on transient 500 and still succeeds', async () => {
  const gw = mockGateway({ transientTodayFailures: 1 })
  const host = mockHost({ secrets: { apiKey: 'BRU_TEST_KEY_0001' } })
  const worker = await startWorker(host)
  const snap = await worker.request('bru.snapshot', { force: false })
  assert.equal(snap.status, 'ok')
  assert.equal(countPath(gw, '/v1/usage/by-model?window=today'), 2)
  assert.equal(snap.periods?.month.kpi?.totalTokens, 24000)
})

test('degrades a failed month by-model fetch without failing the whole snapshot', async () => {
  const gw = mockGateway({
    byModelFail: { month: { status: 500, body: { error: { message: 'month down' } } } },
  })
  const host = mockHost({ secrets: { apiKey: 'BRU_TEST_KEY_0001' } })
  const worker = await startWorker(host)
  const snap = await worker.request('bru.snapshot', { force: false })
  assert.equal(snap.status, 'ok')
  assert.equal(snap.periods?.today.kpi?.totalTokens, 1200)
  assert.equal(snap.periods?.week.kpi?.totalTokens, 6000)
  assert.equal(snap.periods?.month.kpi, null)
  assert.match(snap.periods?.month.error || '', /month down/)
  assert.equal(snap.credits?.today, 12.5)
  assert.equal(snap.credits?.week, 60)
  assert.equal(snap.credits?.month, null)
  assert.match(snap.notice || '', /本月/)
  assert.equal(countPath(gw, '/v1/usage/by-model?window=month'), 2) // 5xx retried once
  assert.deepEqual(worker.refusals, [])
  assert.deepEqual(host.refusals, [])
})

test('on VMP 429 serves stale cache for today and does not retry the request', async () => {
  const gw = mockGateway()
  const host = mockHost({ secrets: { apiKey: 'BRU_TEST_KEY_0001' } })
  const worker = await startWorker(host)
  const first = await worker.request('bru.snapshot', { force: false })
  assert.equal(first.status, 'ok')
  assert.equal(countPath(gw, '/v1/usage/by-model?window=today'), 1)

  gw.byModelFail.today = {
    status: 502,
    body: { error: { message: 'vmp http 429', type: 'upstream_error', code: 'vmp_unavailable' } },
  }
  const second = await worker.request('bru.snapshot', { force: true })
  assertStrictJson(second)
  assert.equal(second.status, 'ok')
  assert.equal(countPath(gw, '/v1/usage/by-model?window=today'), 2) // no retry on 429
  assert.equal(second.periods?.today.stale, true)
  assert.equal(second.periods?.today.error, 'vmp http 429')
  assert.equal(second.periods?.today.kpi?.totalTokens, 1200)
  assert.equal(second.credits?.today, 12.5)
  assert.equal(second.periods?.week.stale, undefined)
  assert.match(second.notice || '', /今日/)
  assert.match(second.notice || '', /缓存/)
})

test('on week VMP 429 stops before month, skips retry and keeps day data', async () => {
  const gw = mockGateway({
    byModelFail: {
      week: {
        status: 502,
        body: { error: { message: 'vmp http 429', type: 'upstream_error', code: 'vmp_unavailable' } },
      },
    },
  })
  const host = mockHost({ secrets: { apiKey: 'BRU_TEST_KEY_0001' } })
  const worker = await startWorker(host)
  const snap = await worker.request('bru.snapshot', { force: false })
  assertStrictJson(snap)
  assert.equal(snap.status, 'ok')
  assert.equal(snap.periods?.today.kpi?.totalTokens, 1200)
  assert.equal(snap.periods?.week.kpi, null)
  assert.equal(snap.periods?.week.error, 'vmp http 429')
  assert.equal(snap.periods?.month.kpi, null)
  assert.match(snap.periods?.month.error || '', /上游限流/)
  assert.equal(countPath(gw, '/v1/usage/by-model?window=week'), 1) // no retry on 429
  assert.equal(countPath(gw, '/v1/usage/by-model?window=month'), 0) // skipped to avoid piling on
  assert.equal(snap.credits?.today, 12.5)
  assert.equal(snap.credits?.week, null)
  assert.equal(snap.credits?.month, null)
  assert.match(snap.notice || '', /本周/)
})

test('ok snapshot stays strict JSON when catalog / consumer is unavailable', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input))
    if (url.pathname === '/v1/models') return json({ error: { message: 'models down' } }, 500)
    if (url.pathname === '/v1/usage/by-model') return json({ object: 'list', data: [] })
    return json({})
  }) as typeof fetch
  try {
    const host = mockHost({ secrets: { apiKey: 'BRU_TEST_KEY_0001' } })
    const worker = await startWorker(host)
    const snap = await worker.request('bru.snapshot', { force: false })
    assertStrictJson(snap)
    assert.equal(snap.status, 'ok')
    assert.equal('consumer' in snap, false)
    assert.equal('notice' in snap, false)
    assert.equal(snap.credits?.today, 0)
    assert.equal(snap.periods?.today.models.length, 0)
  } finally {
    globalThis.fetch = original
  }
})

test('cache-only snapshot asks the panel to refresh once when no local cache exists', async () => {
  const gw = mockGateway()
  const host = mockHost({ secrets: { apiKey: 'BRU_TEST_KEY_0001' } })
  const worker = await startWorker(host)
  const snap = await worker.request('bru.snapshot', { cacheOnly: true })
  assertStrictJson(snap)
  assert.equal(snap.status, 'ok')
  assert.equal(snap.needsRefresh, true)
  assert.equal('fetchedAt' in snap, false)
  assert.equal(gw.calls.length, 0)
})

test('persists the last snapshot and serves it cache-only after a worker restart', async () => {
  const gw = mockGateway()
  const host = mockHost({ secrets: { apiKey: 'BRU_TEST_KEY_0001' } })
  const firstWorker = await startWorker(host)
  const first = await firstWorker.request('bru.snapshot', { force: false })
  assert.equal(first.status, 'ok')
  const storage = host.data().storage
  assert.ok(storage.snapshotCache)
  await firstWorker.deactivate()

  const gw2 = mockGateway()
  const host2 = mockHost({
    secrets: { apiKey: 'BRU_TEST_KEY_0001' },
    storage: JSON.parse(JSON.stringify(storage)),
  })
  const secondWorker = await startWorker(host2)
  const cached = await secondWorker.request('bru.snapshot', { cacheOnly: true })
  assertStrictJson(cached)
  assert.equal(cached.status, 'ok')
  assert.equal(cached.needsRefresh, undefined)
  assert.equal(cached.kpi?.totalTokens, 1200)
  assert.deepEqual(cached.credits, first.credits)
  assert.equal(cached.fetchedAt, first.fetchedAt)
  assert.equal(gw2.calls.length, 0)
})

test('notifies once when a quota is exceeded and the command returns a report', async () => {
  mockGateway({ credits: { today: 12.5, week: 60, month: 110 } })
  const host = mockHost({
    secrets: { apiKey: 'BRU_TEST_KEY_0001' },
    settings: { dailyCreditLimit: 10, weeklyCreditLimit: 500, monthlyCreditLimit: 1000 },
  })
  const worker = await startWorker(host)
  const snap = await worker.request('bru.snapshot', { force: true })
  assert.equal(snap.status, 'ok')

  const notes = host.callsOf('notifications.show')
  assert.equal(notes.length, 1)
  const params = notes[0] as any
  assert.equal(params.title, '蓝区火山用量告警')
  assert.match(params.body, /今日 Credit 12\.50 已超今日限额 10\.00（125%）/)
  const alert = host.data().storage.alert as any
  assert.equal(alert.level, 'over')

  const report = await worker.command('usage')
  assert.equal(typeof report, 'string')
  assert.match(report as string, /蓝区火山 API 用量/)
  assert.match(report as string, /Credit 限额/)
  assert.match(report as string, /已超限/)
  assert.match(report as string, /本月用量：24K tokens/)
  assert.equal(host.callsOf('notifications.show').length, 1)
})
