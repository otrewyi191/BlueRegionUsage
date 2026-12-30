/**
 * BlueRegionUsage × Orca 插件：worker 侧共享逻辑
 * 配置解析（Orca 加密密钥 / 环境变量 / 用户配置文件 / opencode provider）/ 网关 fetch / Credit 汇总 / 保存配置。
 * 面板不直接引用本文件（避免把 node:* 打进面板运行环境）。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  creditFromRows,
  maskKey,
  normalizeRefreshMinutes,
  rowCredit,
  toLimit,
  type ByModelRow,
  type CreditHistoryEntry,
  type CreditMap,
  type KpiData,
  type KeySource,
  type ModelCatalogEntry,
  type ModelUsageRow,
  type PanelConfigInfo,
  type PeriodUsage,
  type SnapshotPayload,
  type UsageLimits,
  type UsageWindow,
  USAGE_WINDOWS,
  WINDOW_LABEL,
} from './format'
import type { SaveConfigInput, SaveConfigResult } from './protocol'

export interface BruConfig {
  baseUrl: string
  apiKey: string
  keySource: KeySource
  limits: UsageLimits
  refreshMinutes: number
}

export interface ResolvedConfig {
  ok: boolean
  config: BruConfig
  missing: string[]
}

export class BruError extends Error {
  code: string
  status: number | null
  constructor(code: string, message: string, status: number | null = null) {
    super(message)
    this.code = code
    this.status = status
  }
}

const TIMEOUT_MS = 10_000
const RETRY_DELAY_MS = 300

/** 蓝区火山网关（唯一部署了 usage ops API 的网关，内置为默认 baseUrl；设置/env 可覆盖用于 mock 联调） */
export const DEFAULT_GATEWAY_BASE_URL = 'https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com'

function pick(...vals: unknown[]): unknown {
  for (const v of vals) {
    if (v !== undefined && v !== null && v !== '') return v
  }
  return undefined
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---- 用户级配置文件（与 opencode 插件共用 ~/.config/bru-usage/config.json） ----

export function configHome(): string {
  const env = process.env
  if (env.XDG_CONFIG_HOME) return env.XDG_CONFIG_HOME
  if (env.HOME) return join(env.HOME, '.config')
  return join(homedir(), '.config')
}

export function bruUserConfigPath(): string {
  return join(configHome(), 'bru-usage', 'config.json')
}

/** 读取用户配置（不存在 / 损坏时返回空对象，不抛错） */
export function readUserBruConfig(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(bruUserConfigPath(), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** 合并写入用户配置（undefined 字段忽略；文件权限 0600），返回写入路径 */
export function writeUserBruConfig(patch: Record<string, unknown>): string {
  const p = bruUserConfigPath()
  const next: Record<string, unknown> = { ...readUserBruConfig(), ...patch }
  for (const k of Object.keys(next)) {
    if (next[k] === undefined) delete next[k]
  }
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  return p
}

// ---- 从 opencode 配置识别身份（兼容已配置 opencode 插件的用户 / 共用 provider key） ----

/** 宽松解析 opencode.json / .jsonc（JSON 失败时剔除注释） */
function parseConfigFile(p: string): any | null {
  try {
    const txt = readFileSync(p, 'utf8')
    try {
      return JSON.parse(txt)
    } catch {
      let out = ''
      let inStr = false
      let esc = false
      for (let i = 0; i < txt.length; i++) {
        const c = txt[i]
        if (inStr) {
          out += c
          if (esc) esc = false
          else if (c === '\\') esc = true
          else if (c === '"') inStr = false
          continue
        }
        if (c === '"') {
          inStr = true
          out += c
          continue
        }
        if (c === '/' && txt[i + 1] === '/') {
          while (i < txt.length && txt[i] !== '\n') i++
          out += '\n'
          continue
        }
        if (c === '/' && txt[i + 1] === '*') {
          i += 2
          while (i < txt.length && !(txt[i] === '*' && txt[i + 1] === '/')) i++
          i++
          continue
        }
        out += c
      }
      return JSON.parse(out)
    }
  } catch {
    return null
  }
}

function urlHost(u: string): string {
  try {
    return new URL(u).host
  } catch {
    return ''
  }
}

function safeCwd(): string {
  try {
    return process.cwd()
  } catch {
    return ''
  }
}

export function providerIdentityFor(gatewayBase: string): { apiKey: string; provider: string } | null {
  const gw = gatewayBase.replace(/\/+$/, '')
  const gwHost = urlHost(gw)
  if (!gw || !gwHost) return null
  const candidates: string[] = []
  let dir = safeCwd()
  for (let i = 0; i < 8 && dir; i++) {
    candidates.push(
      join(dir, 'opencode.json'),
      join(dir, 'opencode.jsonc'),
      join(dir, '.opencode', 'opencode.json'),
      join(dir, '.opencode', 'opencode.jsonc'),
    )
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const cfgHome = join(configHome(), 'opencode')
  candidates.push(join(cfgHome, 'opencode.json'), join(cfgHome, 'opencode.jsonc'))
  for (const p of candidates) {
    const cfg = parseConfigFile(p)
    const providers = cfg && typeof cfg === 'object' ? cfg.provider : null
    if (!providers || typeof providers !== 'object') continue
    for (const [name, pv] of Object.entries<any>(providers)) {
      const baseURL = String(pv?.options?.baseURL || '').replace(/\/+$/, '')
      const apiKey = pv?.options?.apiKey
      if (!baseURL || typeof apiKey !== 'string' || !apiKey) continue
      if (urlHost(baseURL) === gwHost || baseURL.startsWith(gw)) {
        return { apiKey, provider: name }
      }
    }
  }
  return null
}

/**
 * 解析插件配置。优先级（高 → 低）：
 *   apiKey  ：Orca 加密密钥 > 环境变量 BRU_API_KEY > ~/.config/bru-usage/config.json > opencode.json 网关同源 provider
 *   限额    ：Orca 插件设置 > 环境变量 BRU_*_CREDIT_LIMIT > 用户配置文件
 *   baseUrl ：Orca 插件设置 > BRU_BASE_URL / BRU_GATEWAY_BASE_URL > 内置蓝区火山网关
 *   刷新间隔：Orca 插件设置 refreshMinutes（默认 10，范围 1-120）
 */
export async function resolveConfig(orca: OrcaWorkerApi): Promise<ResolvedConfig> {
  const env = process.env
  let rawSettings: Record<string, any> = {}
  try {
    rawSettings = (await orca.settings.get()) || {}
  } catch {
    rawSettings = {}
  }
  const user = readUserBruConfig()
  const baseUrl = String(
    pick(rawSettings.baseUrl, env.BRU_BASE_URL, env.BRU_GATEWAY_BASE_URL, DEFAULT_GATEWAY_BASE_URL) || '',
  ).replace(/\/+$/, '')

  let secret: string | null = null
  try {
    secret = await orca.secrets.get('apiKey')
  } catch {
    secret = null
  }

  let apiKey = ''
  let keySource: KeySource = 'none'
  if (typeof secret === 'string' && secret.trim()) {
    apiKey = secret.trim()
    keySource = 'orca-secret'
  } else if (typeof env.BRU_API_KEY === 'string' && env.BRU_API_KEY.trim()) {
    apiKey = env.BRU_API_KEY.trim()
    keySource = 'env'
  } else if (typeof user.apiKey === 'string' && user.apiKey.trim()) {
    apiKey = user.apiKey.trim()
    keySource = 'user-file'
  } else {
    const fromProvider = providerIdentityFor(baseUrl)
    if (fromProvider) {
      apiKey = fromProvider.apiKey.trim()
      keySource = 'opencode-config'
    }
  }

  const limits: UsageLimits = {
    daily: toLimit(pick(rawSettings.dailyCreditLimit, env.BRU_DAILY_CREDIT_LIMIT, user.dailyCreditLimit)),
    weekly: toLimit(pick(rawSettings.weeklyCreditLimit, env.BRU_WEEKLY_CREDIT_LIMIT, user.weeklyCreditLimit)),
    monthly: toLimit(pick(rawSettings.monthlyCreditLimit, env.BRU_MONTHLY_CREDIT_LIMIT, user.monthlyCreditLimit)),
  }
  const refreshMinutes = normalizeRefreshMinutes(
    pick(rawSettings.refreshMinutes, env.BRU_REFRESH_MINUTES, 10),
  )

  const missing: string[] = []
  if (!baseUrl) missing.push('BRU_BASE_URL')
  if (!apiKey) missing.push('BRU_API_KEY')
  return {
    ok: missing.length === 0,
    config: { baseUrl, apiKey, keySource, limits, refreshMinutes },
    missing,
  }
}

export function configInfo(config: BruConfig): PanelConfigInfo {
  return {
    baseUrl: config.baseUrl,
    keyMasked: maskKey(config.apiKey),
    keySource: config.keySource,
    hasKey: Boolean(config.apiKey),
    refreshMinutes: config.refreshMinutes,
  }
}

// ---- 网关请求 ----

function normalizeError(err: unknown, status: number | null, timeoutMs: number = TIMEOUT_MS): BruError {
  if (err instanceof Error && err.name === 'AbortError') {
    return new BruError('timeout', `请求超时（${Math.round(timeoutMs / 1000)} 秒未响应）`)
  }
  if (status === 401) return new BruError('unauthorized', 'API Key 无效或已过期（401）')
  if (status === 403) return new BruError('forbidden', '网关拒绝访问（403）', status)
  if (typeof status === 'number') return new BruError('http', `网关返回错误（HTTP ${status}）`, status)
  return new BruError('network', '网络失败：地址不可达')
}

/** GET 网关接口：Bearer 鉴权 + 可配置超时（默认 10s）+ 5xx/网络瞬抖重试一次 + 错误归一化 */
export async function apiGet(
  cfg: BruConfig,
  path: string,
  params?: Record<string, string | number>,
  timeoutMs: number = TIMEOUT_MS,
): Promise<any> {
  let url: URL
  try {
    url = new URL(cfg.baseUrl + path)
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v))
      }
    }
  } catch (e: any) {
    throw new BruError('bad_url', '网关地址非法：' + (e?.message || e))
  }

  let lastErr: BruError | null = null
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      let resp: Response
      try {
        resp = await fetch(url.toString(), {
          method: 'GET',
          headers: { Authorization: 'Bearer ' + cfg.apiKey },
          signal: ctrl.signal,
        })
      } catch (err) {
        const ne = normalizeError(err, null, timeoutMs)
        if (attempt === 0 && !(ne.code === 'timeout' && timeoutMs > TIMEOUT_MS)) {
          lastErr = ne
          clearTimeout(timer)
          await delay(RETRY_DELAY_MS)
          continue
        }
        throw ne
      }
      const text = await resp.text().catch(() => '')
      let body: any = null
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        /* 非 JSON */
      }
      if (!resp.ok) {
        // 上游 VMP 429（网关包装成 502 vmp_unavailable）：立即重试只会加重限流，直接返回可读错误
        const upstream = body?.error
        const upstreamMsg = String(upstream?.message || '')
        const rateLimited =
          resp.status === 429 ||
          upstreamMsg.includes('429') ||
          upstream?.code === 'vmp_unavailable' ||
          upstream?.type === 'rate_limit_error'
        const err = rateLimited
          ? new BruError('rate_limited', upstreamMsg || '上游限流（429）', resp.status)
          : normalizeError(null, resp.status, timeoutMs)
        if (upstream?.message) err.message = upstreamMsg
        if (resp.status >= 500 && !rateLimited && attempt === 0) {
          lastErr = err
          clearTimeout(timer)
          await delay(RETRY_DELAY_MS)
          continue
        }
        throw err
      }
      if (body === null || typeof body !== 'object') {
        throw new BruError('bad_response', '响应不是合法 JSON', resp.status)
      }
      return body
    } catch (err) {
      if (err instanceof BruError) throw err
      const ne = normalizeError(err, null, timeoutMs)
      if (attempt === 0 && !(ne.code === 'timeout' && timeoutMs > TIMEOUT_MS)) {
        lastErr = ne
        await delay(RETRY_DELAY_MS)
        continue
      }
      throw ne
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastErr ?? new BruError('network', '网络失败：地址不可达')
}

// ---- 网关数据 → 面板快照 ----

export interface ModelCatalogResult {
  models: Map<string, ModelCatalogEntry>
  consumer: string
}

export async function fetchModelCatalog(cfg: BruConfig): Promise<ModelCatalogResult> {
  const out = new Map<string, ModelCatalogEntry>()
  const data = await apiGet(cfg, '/v1/models')
  for (const m of Array.isArray(data?.data) ? data.data : []) {
    if (!m || typeof m.id !== 'string') continue
    const hist: CreditHistoryEntry[] = []
    if (Array.isArray(m.credit_history)) {
      for (const e of m.credit_history) {
        if (e && typeof e.from === 'string' && typeof e.credit === 'number') {
          hist.push({ from: e.from, credit: e.credit })
        }
      }
      hist.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
    }
    out.set(m.id, {
      id: m.id,
      credit: typeof m.credit === 'number' ? m.credit : null,
      creditHistory: hist,
    })
  }
  return { models: out, consumer: typeof data?.consumer === 'string' ? data.consumer : '' }
}

function rowsOf(resp: any): ByModelRow[] {
  return Array.isArray(resp?.data) ? resp.data : []
}

/** 由 by-model 行汇总窗口 KPI（避免调用 /v1/usage/summary，每次 summary 内部要打 8 条 VMP 查询） */
function kpiFromRows(rows: ByModelRow[]): KpiData {
  let req = 0
  let rsp = 0
  let cached = 0
  let total = 0
  let count = 0
  for (const r of rows) {
    req += Number(r.req_tokens) || 0
    rsp += Number(r.rsp_tokens) || 0
    cached += Number(r.cached_tokens) || 0
    total += Number(r.total_tokens) || 0
    count += Number(r.request_count) || 0
  }
  if (!total) total = req + rsp
  return {
    totalTokens: total,
    inputTokens: req,
    cachedTokens: cached,
    outputTokens: rsp,
    requestCount: count,
    cacheHitRate: req > 0 ? cached / req : null,
    uncachedInputTokens: Math.max(req - cached, 0),
  }
}

const CACHE_STORAGE_KEY = 'snapshotCache'
const CACHE_VERSION = 1

interface WindowCacheEntry {
  period: PeriodUsage
  credit: number | null
  fetchedAt: number
}

interface PersistedSnapshotCache {
  version: number
  /** sha256(baseUrl + '\n' + apiKey) 前 16 位，仅用于隔离不同网关 / Key 的本地缓存，不保存明文 Key */
  owner: string
  consumer?: string
  windows: Partial<Record<UsageWindow, WindowCacheEntry>>
}

interface SnapshotCache {
  owner: string
  consumer: string
  catalog: Map<string, ModelCatalogEntry> | null
  catalogAt: number
  windows: Partial<Record<UsageWindow, WindowCacheEntry>>
  storageLoaded: boolean
  storagePromise: Promise<void> | null
}

/**
 * 后端 by-model?window=month 内部会展开 天×3 条 VMP 查询（约 90+ 条），周约 26 条，今日约 8 条，
 * 所以周 / 月数据做较长缓存，避免每次刷新都把上百条查询打向 VMP。
 */
const CATALOG_TTL_MS = 30 * 60_000
const TODAY_TTL_MS = 60_000
const WEEK_TTL_FLOOR_MS = 15 * 60_000
const MONTH_TTL_FLOOR_MS = 30 * 60_000
const WINDOW_TIMEOUT_MS: Record<UsageWindow, number> = { today: 12_000, week: 20_000, month: 30_000 }

let snapshotCache: SnapshotCache | null = null

export function resetSnapshotCache(): void {
  snapshotCache = null
}

function ownerOf(baseUrl: string, apiKey: string): string {
  return createHash('sha256').update(baseUrl + '\n' + apiKey).digest('hex').slice(0, 16)
}

/** 构造严格 JSON 的 PeriodUsage（不携带 undefined 属性） */
function cleanPeriod(period: PeriodUsage): PeriodUsage {
  const out: PeriodUsage = { kpi: period.kpi, models: period.models }
  if (typeof period.fetchedAt === 'number') out.fetchedAt = period.fetchedAt
  if (period.stale) out.stale = true
  if (period.error) out.error = period.error
  return out
}

/** 最后一次成功刷新用量数据的时间 = 各窗口真实数据时间（fetchedAt）的最大值 */
function lastRefreshAtOf(periods: Partial<Record<UsageWindow, PeriodUsage>>): number | undefined {
  let max: number | undefined
  for (const w of USAGE_WINDOWS) {
    const p = periods[w]
    const t = p ? p.fetchedAt : undefined
    if (typeof t === 'number' && (max === undefined || t > max)) max = t
  }
  return max
}

function isWindowEntry(v: any): v is WindowCacheEntry {
  if (!v || typeof v !== 'object') return false
  const p = v.period
  if (!p || typeof p !== 'object') return false
  if (!(p.kpi === null || typeof p.kpi === 'object')) return false
  if (!Array.isArray(p.models)) return false
  if (typeof v.fetchedAt !== 'number') return false
  return v.credit === null || typeof v.credit === 'number'
}

async function hydrateCache(orca: OrcaWorkerApi, cache: SnapshotCache): Promise<void> {
  let saved: any
  try {
    saved = await orca.storage.get(CACHE_STORAGE_KEY)
  } catch {
    return
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return
  if (saved.version !== CACHE_VERSION || saved.owner !== cache.owner) {
    try {
      await orca.storage.delete(CACHE_STORAGE_KEY)
    } catch {
      /* ignore */
    }
    return
  }
  if (typeof saved.consumer === 'string' && saved.consumer) cache.consumer = saved.consumer
  const windows = saved.windows && typeof saved.windows === 'object' ? saved.windows : {}
  for (const w of USAGE_WINDOWS) {
    const entry = windows[w]
    if (!isWindowEntry(entry)) continue
    cache.windows[w] = {
      period: cleanPeriod(entry.period),
      credit: entry.credit,
      fetchedAt: entry.fetchedAt,
    }
  }
}

async function persistCache(orca: OrcaWorkerApi, cache: SnapshotCache): Promise<void> {
  const windows: Partial<Record<UsageWindow, WindowCacheEntry>> = {}
  for (const w of USAGE_WINDOWS) {
    const entry = cache.windows[w]
    if (!entry) continue
    windows[w] = {
      period: cleanPeriod(entry.period),
      credit: entry.credit,
      fetchedAt: entry.fetchedAt,
    }
  }
  const data: PersistedSnapshotCache = { version: CACHE_VERSION, owner: cache.owner, windows }
  if (cache.consumer) data.consumer = cache.consumer
  try {
    // JSON.parse(JSON.stringify(...)) 同时保证写入存储的值是严格 JSON（无 undefined）
    await orca.storage.set(CACHE_STORAGE_KEY, JSON.parse(JSON.stringify(data)))
  } catch {
    /* 本地缓存写失败不影响主流程 */
  }
}

/** 由本地 / 内存缓存组装快照（cacheOnly 路径，不触发任何网络请求） */
function buildCachedSnapshot(
  cache: SnapshotCache,
  cfg: BruConfig,
  info: PanelConfigInfo,
  stale?: Partial<Record<UsageWindow, { error: string }>>,
  notice?: string,
): SnapshotPayload {
  const periods = {} as Record<UsageWindow, PeriodUsage>
  const credits: CreditMap = { today: null, week: null, month: null }
  for (const w of USAGE_WINDOWS) {
    const entry = cache.windows[w]
    if (entry) {
      const p = cleanPeriod(entry.period)
      const staleInfo = stale ? stale[w] : undefined
      if (staleInfo) {
        p.stale = true
        p.error = staleInfo.error
      }
      periods[w] = p
      credits[w] = entry.credit
    } else {
      periods[w] = { kpi: null, models: [], error: '暂无缓存数据，刷新后获取' }
      credits[w] = null
    }
  }
  const today = periods.today
  const snapshot: SnapshotPayload = {
    status: 'ok',
    periods,
    credits,
    limits: cfg.limits,
    config: info,
  }
  if (today && today.kpi) {
    snapshot.kpi = today.kpi
    snapshot.models = today.models
  } else {
    snapshot.needsRefresh = true
  }
  const last = lastRefreshAtOf(periods)
  if (last !== undefined) snapshot.fetchedAt = last
  if (cache.consumer) snapshot.consumer = cache.consumer
  if (notice) snapshot.notice = notice
  return snapshot
}

function windowTtlMs(window: UsageWindow, refreshMinutes: number): number {
  const base = refreshMinutes * 60_000
  if (window === 'today') return Math.min(base, TODAY_TTL_MS)
  if (window === 'week') return Math.max(base, WEEK_TTL_FLOOR_MS)
  return Math.max(base, MONTH_TTL_FLOOR_MS)
}

function errorInfo(e: any): { code: string; message: string } {
  return { code: String(e?.code || 'error'), message: String(e?.message || e) }
}

function isRateLimitText(code: string, message: string): boolean {
  return code === 'rate_limited' || /429|rate.?limit/i.test(message)
}

function periodFromByModel(
  resp: any,
  catalog: Map<string, ModelCatalogEntry> | null,
  fetchedAt: number,
): { period: PeriodUsage; credit: number | null } {
  const rows = rowsOf(resp)
  const models: ModelUsageRow[] = rows
    .map((r) => ({
      model: r.model,
      totalTokens: Number(r.total_tokens) || 0,
      share: typeof r.share === 'number' ? r.share : null,
      credit: rowCredit(r, catalog),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens)
  return {
    period: { kpi: kpiFromRows(rows), models, fetchedAt },
    credit: creditFromRows(rows, catalog, true),
  }
}

/**
 * 解析配置 + 拉取用量快照。
 * 省流设计（规避上游 VMP 429）：
 *  - 不调用 /v1/usage/summary（每次内部 8 条 VMP 查询）；KPI 直接由 by-model 行汇总；
 *  - 目录 /v1/models 缓存 30 分钟（同时提供 consumer 身份）；
 *  - 今日 / 本周 / 本月三窗口按顺序逐个拉取，命中 TTL 直接用缓存：
 *    今日 TTL = min(refreshMinutes, 1 分钟)（手动刷新 force 忽略 TTL）；
 *    本周 TTL = max(refreshMinutes, 15 分钟)；本月 TTL = max(refreshMinutes, 30 分钟)；
 *  - 任一窗口 429 后本次刷新不再继续请求后续重窗口；
 *  - 刷新失败但已有上次成功缓存时，返回缓存数据并标记 stale + notice，不直接报错。
 */
export async function loadSnapshot(
  orca: OrcaWorkerApi,
  opts: { force?: boolean; cacheOnly?: boolean } = {},
): Promise<SnapshotPayload> {
  const resolved = await resolveConfig(orca)
  const info = configInfo(resolved.config)
  if (!resolved.ok) {
    return {
      status: 'unconfigured',
      config: info,
      limits: resolved.config.limits,
      missing: resolved.missing,
    }
  }
  const cfg = resolved.config
  const owner = ownerOf(cfg.baseUrl, cfg.apiKey)
  if (!snapshotCache || snapshotCache.owner !== owner) {
    snapshotCache = {
      owner,
      consumer: '',
      catalog: null,
      catalogAt: 0,
      windows: {},
      storageLoaded: false,
      storagePromise: null,
    }
  }
  const cache = snapshotCache
  if (!cache.storageLoaded) {
    if (!cache.storagePromise) cache.storagePromise = hydrateCache(orca, cache)
    await cache.storagePromise
    cache.storageLoaded = true
  }

  // 只读缓存：面板打开 / worker 启动时走这里，命中本地持久化缓存就不发任何网关请求
  if (opts.cacheOnly) {
    return buildCachedSnapshot(cache, cfg, info)
  }

  const now = Date.now()
  if (!cache.catalog || now - cache.catalogAt >= CATALOG_TTL_MS) {
    try {
      const cat = await fetchModelCatalog(cfg)
      cache.catalog = cat.models
      if (cat.consumer) cache.consumer = cat.consumer
      cache.catalogAt = now
    } catch {
      /* 目录失败沿用旧缓存；新后端行级 credit 不依赖目录 */
    }
  }

  const periods = {} as Record<UsageWindow, PeriodUsage>
  const credits: CreditMap = { today: null, week: null, month: null }
  const errors: Partial<Record<UsageWindow, { code: string; message: string }>> = {}
  const failedWindows: UsageWindow[] = []
  const staleWindows: UsageWindow[] = []
  let rateLimited = false
  let dirty = false

  for (const window of USAGE_WINDOWS) {
    const entry = cache.windows[window]
    const age = entry ? now - entry.fetchedAt : Infinity
    const ttl = windowTtlMs(window, cfg.refreshMinutes)
    const forceToday = window === 'today' && Boolean(opts.force)
    const needsFetch = !entry || age >= ttl || forceToday
    const skipForRateLimit = rateLimited && window !== 'today'

    if (needsFetch && !skipForRateLimit) {
      try {
        const resp = await apiGet(cfg, '/v1/usage/by-model', { window }, WINDOW_TIMEOUT_MS[window])
        const built = periodFromByModel(resp, cache.catalog, Date.now())
        const fetchedAt = built.period.fetchedAt as number
        cache.windows[window] = { period: built.period, credit: built.credit, fetchedAt }
        dirty = true
        periods[window] = built.period
        credits[window] = built.credit
      } catch (e: any) {
        const err = errorInfo(e)
        errors[window] = err
        failedWindows.push(window)
        if (isRateLimitText(err.code, err.message)) rateLimited = true
        if (entry) {
          const stalePeriod = cleanPeriod(entry.period)
          stalePeriod.stale = true
          stalePeriod.error = err.message
          periods[window] = stalePeriod
          credits[window] = entry.credit
          staleWindows.push(window)
        } else {
          periods[window] = { kpi: null, models: [], error: err.message }
          credits[window] = null
          // 今日无缓存且失败（401 / 网关故障等）：不再继续请求本周 / 本月，直接走整体错误态
          if (window === 'today') break
        }
      }
      continue
    }

    if (entry) {
      if (skipForRateLimit && needsFetch) {
        const stalePeriod = cleanPeriod(entry.period)
        stalePeriod.stale = true
        stalePeriod.error = '上游限流（429），沿用上次缓存'
        periods[window] = stalePeriod
        credits[window] = entry.credit
        failedWindows.push(window)
        staleWindows.push(window)
      } else {
        periods[window] = cleanPeriod(entry.period)
        credits[window] = entry.credit
      }
    } else if (skipForRateLimit) {
      periods[window] = { kpi: null, models: [], error: '上游限流（429），稍后刷新重试' }
      failedWindows.push(window)
    } else {
      periods[window] = { kpi: null, models: [], error: '暂无数据' }
    }
  }

  if (dirty) await persistCache(orca, cache)

  const today = periods.today || { kpi: null, models: [] }
  if (!today.kpi) {
    return {
      status: 'error',
      config: info,
      limits: cfg.limits,
      error: errors.today || { code: 'error', message: today.error || '今日用量加载失败' },
    }
  }
  const notice = failedWindows.length
    ? `部分窗口刷新失败（${failedWindows.map((w) => WINDOW_LABEL[w]).join('、')}）${staleWindows.length ? '，当前显示上次成功缓存的用量数据' : ''}`
    : ''
  // Orca 会校验 worker 返回值必须是严格 JSON：不能显式携带 undefined 属性（可选字段只在有值时写入）
  const snapshot: SnapshotPayload = {
    status: 'ok',
    kpi: today.kpi,
    models: today.models,
    periods,
    credits,
    limits: cfg.limits,
    config: info,
  }
  const last = lastRefreshAtOf(periods)
  if (last !== undefined) snapshot.fetchedAt = last
  if (cache.consumer) snapshot.consumer = cache.consumer
  if (notice) snapshot.notice = notice
  return snapshot
}

// ---- 保存个人配置 ----

function limitSettingValue(v: number | null | undefined): number | undefined {
  if (v === undefined) return undefined
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n
}

export async function saveConfig(orca: OrcaWorkerApi, input: SaveConfigInput): Promise<SaveConfigResult> {
  const notes: string[] = []
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  if (apiKey) {
    try {
      await orca.secrets.set('apiKey', apiKey)
      notes.push(`API Key 已保存（${maskKey(apiKey)}，Orca 加密密钥）`)
    } catch (e: any) {
      try {
        const p = writeUserBruConfig({ apiKey })
        notes.push(`Orca 密钥库不可用，API Key 已写入 ${p}（${maskKey(apiKey)}）`)
      } catch (e2: any) {
        return { ok: false, message: `保存 API Key 失败：${e2?.message || e2}` }
      }
    }
  }

  const limitUpdates: Array<[string, string, number | null | undefined]> = [
    ['dailyCreditLimit', '日限额', input.dailyCreditLimit],
    ['weeklyCreditLimit', '周限额', input.weeklyCreditLimit],
    ['monthlyCreditLimit', '月限额', input.monthlyCreditLimit],
  ]
  try {
    for (const [key, title, raw] of limitUpdates) {
      const value = limitSettingValue(raw)
      if (value === undefined) continue
      await orca.settings.set(key, value)
      notes.push(value > 0 ? `${title} ${value}` : `${title} 不限额`)
    }
    if (typeof input.baseUrl === 'string') {
      const cleaned = input.baseUrl.trim().replace(/\/+$/, '')
      await orca.settings.set('baseUrl', cleaned)
      notes.push(cleaned ? `网关 ${cleaned}` : '网关恢复内置默认')
    }
  } catch (e: any) {
    return { ok: false, message: `保存设置失败：${e?.message || e}` }
  }

  if (!notes.length) return { ok: true, message: '没有需要保存的改动' }
  const resolved = await resolveConfig(orca)
  const suffix = resolved.ok ? '' : `；仍缺少 ${resolved.missing.join('、')}`
  return { ok: true, message: `已保存：${notes.join('；')}${suffix}` }
}
