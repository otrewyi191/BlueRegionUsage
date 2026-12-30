// `orca plugin check` renders the panel once per scenario on a fresh host with the worker.
// Snapshot requests are stubbed so check never touches the network or real config.
import { defineCheck } from 'orca/testing'
import { emptyCachePayload, errorPayload, okPayload, stalePayload, unconfiguredPayload } from './fixtures'

export default defineCheck({
  ok: { requests: { 'bru.snapshot': okPayload() } },
  empty: { requests: { 'bru.snapshot': emptyCachePayload() } },
  stale: { requests: { 'bru.snapshot': stalePayload() } },
  unconfigured: { requests: { 'bru.snapshot': unconfiguredPayload() } },
  error: { requests: { 'bru.snapshot': errorPayload() } },
  degraded: {
    requests: {
      'bru.snapshot': okPayload({
        credits: { today: null, week: null, month: null },
        models: [],
        periods: {
          today: { kpi: todayKpi(), models: [], fetchedAt: 0, stale: true, error: 'vmp http 429' },
          week: { kpi: null, models: [], fetchedAt: 0, error: 'vmp http 429' },
          month: { kpi: null, models: [], fetchedAt: 0, error: 'vmp http 429' },
        },
      }),
    },
  },
  dark: { theme: 'dark', requests: { 'bru.snapshot': okPayload() } },
})

function todayKpi() {
  return {
    totalTokens: 1234567,
    inputTokens: 1000000,
    cachedTokens: 600000,
    outputTokens: 234567,
    requestCount: 42,
    cacheHitRate: 0.6,
    uncachedInputTokens: 400000,
  }
}
