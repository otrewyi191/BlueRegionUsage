import type { KpiData, ModelUsageRow, PeriodUsage, SnapshotPayload } from './format'

const BASE_URL = 'https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com'
const FETCHED = Date.parse('2026-12-17T04:05:00Z')

const TODAY_KPI: KpiData = {
  totalTokens: 1234567,
  inputTokens: 1000000,
  cachedTokens: 600000,
  outputTokens: 234567,
  requestCount: 42,
  cacheHitRate: 0.6,
  uncachedInputTokens: 400000,
}

const TODAY_MODELS: ModelUsageRow[] = [
  { model: 'MiniMax-M4', totalTokens: 1000000, share: 0.81, credit: 10.2 },
  { model: 'deepseek-v4.1-flash', totalTokens: 234567, share: 0.19, credit: 2.3 },
]

const WEEK_KPI: KpiData = {
  totalTokens: 5400000,
  inputTokens: 4000000,
  cachedTokens: 2000000,
  outputTokens: 1400000,
  requestCount: 80,
  cacheHitRate: 0.5,
  uncachedInputTokens: 2000000,
}

const MONTH_KPI: KpiData = {
  totalTokens: 15400000,
  inputTokens: 9000000,
  cachedTokens: 6000000,
  outputTokens: 6400000,
  requestCount: 300,
  cacheHitRate: 0.7,
  uncachedInputTokens: 3000000,
}

export function okPayload(overrides: Partial<SnapshotPayload> = {}): SnapshotPayload {
  const kpi = overrides.kpi !== undefined ? overrides.kpi : TODAY_KPI
  const models = overrides.models !== undefined ? overrides.models : TODAY_MODELS
  const periods: Record<'today' | 'week' | 'month', PeriodUsage> = overrides.periods || {
    today: { kpi: kpi ?? null, models: models || [], fetchedAt: FETCHED },
    week: {
      kpi: WEEK_KPI,
      fetchedAt: FETCHED - 10 * 60_000,
      models: [{ model: 'MiniMax-M4', totalTokens: 5400000, share: 1, credit: 60 }],
    },
    month: {
      kpi: MONTH_KPI,
      fetchedAt: FETCHED - 20 * 60_000,
      models: [
        { model: 'MiniMax-M4', totalTokens: 14000000, share: 0.91, credit: 100 },
        { model: 'glm-5.3', totalTokens: 1400000, share: 0.09, credit: 10 },
      ],
    },
  }
  const base: SnapshotPayload = {
    status: 'ok',
    fetchedAt: FETCHED,
    consumer: 'api-key-demo',
    kpi,
    credits: { today: 12.5, week: 60, month: 110 },
    limits: { daily: 100, weekly: 100, monthly: 200 },
    models,
    periods,
    config: {
      baseUrl: BASE_URL,
      keyMasked: 'api-key-dem••••mo',
      keySource: 'orca-secret',
      hasKey: true,
      refreshMinutes: 10,
    },
  }
  return { ...base, ...overrides, periods: overrides.periods || periods }
}

export function stalePayload(): SnapshotPayload {
  return okPayload({
    notice: '部分窗口刷新失败（本月），当前显示上次成功缓存的用量数据',
    periods: {
      today: { kpi: TODAY_KPI, models: TODAY_MODELS, fetchedAt: FETCHED, stale: true, error: 'vmp http 429' },
      week: {
        kpi: WEEK_KPI,
        fetchedAt: FETCHED - 10 * 60_000,
        models: [{ model: 'MiniMax-M4', totalTokens: 5400000, share: 1, credit: 60 }],
      },
      month: {
        kpi: MONTH_KPI,
        fetchedAt: FETCHED - 20 * 60_000,
        stale: true,
        error: 'vmp http 429',
        models: [
          { model: 'MiniMax-M4', totalTokens: 14000000, share: 0.91, credit: 100 },
          { model: 'glm-5.3', totalTokens: 1400000, share: 0.09, credit: 10 },
        ],
      },
    },
  })
}

export function emptyCachePayload(): SnapshotPayload {
  return {
    status: 'ok',
    needsRefresh: true,
    config: {
      baseUrl: BASE_URL,
      keyMasked: 'api-key-dem••••mo',
      keySource: 'orca-secret',
      hasKey: true,
      refreshMinutes: 10,
    },
    limits: { daily: 100, weekly: 100, monthly: 200 },
    credits: { today: null, week: null, month: null },
    periods: {
      today: { kpi: null, models: [], error: '暂无缓存数据，刷新后获取' },
      week: { kpi: null, models: [], error: '暂无缓存数据，刷新后获取' },
      month: { kpi: null, models: [], error: '暂无缓存数据，刷新后获取' },
    },
  }
}

export function unconfiguredPayload(): SnapshotPayload {
  return {
    status: 'unconfigured',
    config: { baseUrl: BASE_URL, keyMasked: '', keySource: 'none', hasKey: false, refreshMinutes: 10 },
    limits: { daily: 150, weekly: null, monthly: 1000 },
    missing: ['BRU_API_KEY'],
  }
}

export function errorPayload(): SnapshotPayload {
  return {
    status: 'error',
    config: {
      baseUrl: BASE_URL,
      keyMasked: 'api-key-dem••••mo',
      keySource: 'env',
      hasKey: true,
      refreshMinutes: 10,
    },
    limits: { daily: null, weekly: null, monthly: null },
    error: { code: 'http', message: '网关返回错误（HTTP 500）' },
  }
}
