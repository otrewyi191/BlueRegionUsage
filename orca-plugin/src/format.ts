/**
 * BlueRegionUsage × Orca 插件：纯函数共享层（无 Node / Orca 依赖）
 * 面板（src/panel.tsx）、worker（src/shared.ts / src/worker.ts）与测试共用。
 * - 数据形状（与 functions/ops/vefaas_ops.py 及 panel/js 对齐）
 * - Credit 计量：优先服务端行级 credit，旧后端回退模型目录系数
 * - 限额进度、格式化与文本报告
 */

export type UsageWindow = 'today' | 'week' | 'month'
export const USAGE_WINDOWS: readonly UsageWindow[] = ['today', 'week', 'month']

export const WINDOW_LABEL: Record<UsageWindow, string> = {
  today: '今日',
  week: '本周',
  month: '本月',
}

export type KeySource = 'orca-secret' | 'env' | 'user-file' | 'opencode-config' | 'none'

export interface UsageLimits {
  daily: number | null
  weekly: number | null
  monthly: number | null
}

export const LIMIT_KEY: Record<UsageWindow, keyof UsageLimits> = {
  today: 'daily',
  week: 'weekly',
  month: 'monthly',
}

export interface CreditMap {
  today: number | null
  week: number | null
  month: number | null
}

export interface SummaryData {
  req_tokens: number
  rsp_tokens: number
  total_tokens: number
  cached_tokens: number
  cache_hit_rate: number | null
  request_count: number
}

export interface ByModelRow {
  model: string
  req_tokens: number
  rsp_tokens: number
  cached_tokens: number
  total_tokens: number
  request_count: number
  share: number | null
  /** 服务端按新口径算好的窗口 Credit；旧后端无此字段 */
  credit?: number | null
  daily?: Array<{ date: string; req_tokens: number; rsp_tokens: number; total_tokens: number; credit?: number | null }>
}

export interface CreditHistoryEntry {
  from: string
  credit: number
}

export interface ModelCatalogEntry {
  id: string
  credit: number | null
  creditHistory: CreditHistoryEntry[]
}

export interface ModelUsageRow {
  model: string
  totalTokens: number
  share: number | null
  credit: number | null
}

export interface PanelConfigInfo {
  baseUrl: string
  keyMasked: string
  keySource: KeySource
  hasKey: boolean
  refreshMinutes: number
}

export interface KpiData {
  totalTokens: number
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  requestCount: number
  cacheHitRate: number | null
  uncachedInputTokens: number
}

export interface PeriodUsage {
  /** null 表示该窗口查询失败且暂无缓存（今日失败会导致整个快照 status=error；本周 / 本月仅该窗口降级） */
  kpi: KpiData | null
  models: ModelUsageRow[]
  /** 该窗口数据实际拉取时间（缓存命中时早于快照 fetchedAt） */
  fetchedAt?: number
  /** true 表示本次刷新失败，当前展示的是上次成功的缓存数据 */
  stale?: boolean
  error?: string
}

export interface SnapshotPayload {
  status: 'ok' | 'unconfigured' | 'error'
  /** 最后一次成功刷新用量数据的时间（各窗口 fetchedAt 的最大值，缓存数据的真实时间） */
  fetchedAt?: number
  consumer?: string
  /** 今日 KPI（保留顶层字段，供状态栏 / 文本报告使用；完整三窗口见 periods） */
  kpi?: KpiData
  credits?: CreditMap
  limits?: UsageLimits
  /** 今日模型明细（完整三窗口见 periods） */
  models?: ModelUsageRow[]
  /** 今日 / 本周 / 本月三个窗口的 KPI 与模型明细（KPI 由 by-model 行汇总） */
  periods?: Record<UsageWindow, PeriodUsage>
  /** 部分窗口刷新失败、使用了缓存数据时的提示文案 */
  notice?: string
  /** cacheOnly 且本地没有任何缓存（首次使用 / 换 Key 后）时为 true，面板据此触发一次首次拉取 */
  needsRefresh?: boolean
  config: PanelConfigInfo
  missing?: string[]
  error?: { code: string; message: string }
}

export type QuotaTone = 'success' | 'warning' | 'danger' | 'neutral'

export interface QuotaRow {
  window: UsageWindow
  credit: number | null
  limit: number | null
  pct: number | null
  tone: QuotaTone
}

// ---- 限额 ----

/** 0 / 负数 / 空值视为未设置（不限额） */
export function toLimit(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : null
}

export function normalizeRefreshMinutes(v: unknown): number {
  const n = Number(v)
  if (!Number.isFinite(n) || n < 1) return 10
  return Math.max(1, Math.min(120, Math.round(n)))
}

// ---- Credit 计量 ----

/** 某天生效的目录系数：历史中最后一条 from <= 当天；无历史回退当前系数（对齐 panel creditOn） */
export function creditOn(entry: ModelCatalogEntry, dateStr: string | null): number | null {
  const hist = entry.creditHistory
  if (hist && hist.length && dateStr) {
    const sorted = hist
    let v: number | null = null
    for (const e of sorted) {
      if (e.from <= dateStr) v = e.credit
      else break
    }
    return v
  }
  return entry.credit
}

/** 旧后端单模型 Credit 估算：有 daily 按日分段，否则总量 × 当前系数（对齐 panel modelCreditUsage） */
export function modelCreditUsage(row: ByModelRow, catalog: Map<string, ModelCatalogEntry>): number | null {
  let sum = 0
  let has = false
  if (row.daily && row.daily.length) {
    for (const d of row.daily) {
      const entry = catalog.get(row.model)
      const c = entry ? creditOn(entry, d.date) : null
      if (c !== null) {
        has = true
        sum += ((d.total_tokens || 0) * c) / 1e6
      }
    }
    if (has) return sum
    return null
  }
  const entry = catalog.get(row.model)
  const c = entry ? creditOn(entry, null) : null
  return c !== null ? ((row.total_tokens || 0) * c) / 1e6 : null
}

/** 单行 Credit：新后端行级 credit 直读（null 即无价目/折扣，不回退）；旧后端回退目录系数 */
export function rowCredit(row: ByModelRow, catalog: Map<string, ModelCatalogEntry> | null): number | null {
  if (Object.prototype.hasOwnProperty.call(row, 'credit')) {
    return typeof row.credit === 'number' && Number.isFinite(row.credit) ? row.credit : null
  }
  if (!catalog) return null
  return modelCreditUsage(row, catalog)
}

/**
 * 窗口 Credit 汇总。
 * 新后端（任意行带 credit 字段，含 null）只累加数值型 credit，无一行有值则为 null；
 * 旧后端（无 credit 字段）回退目录系数（daily 分段 / 总量 × 当前系数）。
 * ok=false 表示 by-model 请求失败，返回 null（显示 --）。
 */
export function creditFromRows(
  rows: ByModelRow[],
  catalog: Map<string, ModelCatalogEntry> | null,
  ok = true,
): number | null {
  if (!ok) return null
  if (!rows.length) return 0
  const hasField = rows.some((r) => Object.prototype.hasOwnProperty.call(r, 'credit'))
  if (hasField) {
    let sum = 0
    let has = false
    for (const r of rows) {
      if (typeof r.credit === 'number' && Number.isFinite(r.credit)) {
        has = true
        sum += r.credit
      }
    }
    return has ? sum : null
  }
  if (!catalog) return null
  let sum = 0
  let has = false
  for (const r of rows) {
    const v = modelCreditUsage(r, catalog)
    if (v !== null) {
      has = true
      sum += v
    }
  }
  return has ? sum : null
}

// ---- 限额进度 ----

export function quotaRows(credits: CreditMap | undefined, limits: UsageLimits | undefined): QuotaRow[] {
  return USAGE_WINDOWS.map((window) => {
    const credit = credits ? credits[window] : null
    const limit = limits ? limits[LIMIT_KEY[window]] : null
    const pct = credit !== null && limit !== null && limit > 0 ? (credit / limit) * 100 : null
    const tone: QuotaTone = pct === null ? 'neutral' : pct >= 100 ? 'danger' : pct >= 80 ? 'warning' : 'success'
    return { window, credit, limit, pct, tone }
  })
}

/** 三档限额中百分比最高的一档（无任何有效限额时返回 null） */
export function worstQuota(rows: QuotaRow[]): QuotaRow | null {
  let worst: QuotaRow | null = null
  for (const r of rows) {
    if (r.pct === null) continue
    if (!worst || (r.pct as number) > (worst.pct as number)) worst = r
  }
  return worst
}

// ---- 格式化（对齐 panel/js/format.js 与 opencode-plugin） ----

/** 大数字缩写：<1k 千分位；>=1k x.xK；>=1M x.xM；>=1B x.xxB（整 .0 省略） */
export function abbrev(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '--'
  const v = Math.abs(Number(n))
  const neg = Number(n) < 0 ? '-' : ''
  if (v >= 1e9) return neg + (v / 1e9).toFixed(2).replace(/\.0$/, '') + 'B'
  if (v >= 1e6) return neg + (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M'
  if (v >= 1e3) return neg + (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'K'
  return neg + Number(n).toLocaleString('en-US')
}

/** Credit 用量：2 位小数千分位；0 < v < 0.01 显示 <0.01 */
export function creditText(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '--'
  const n = Number(v)
  if (n > 0 && n < 0.01) return '<0.01'
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** 限额数字：整数省略小数，非整数最多保留 2 位 */
export function limitText(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '--'
  const n = Number(v)
  return Number.isInteger(n) ? n.toLocaleString('en-US') : creditText(n)
}

/** 命中率：0-1 比例 → 1 位小数百分比 */
export function hitRate(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(Number(ratio))) return '--'
  return (Number(ratio) * 100).toFixed(1) + '%'
}

/** 文本进度条：█░，pct 为 0-100 */
export function bar(pct: number, width = 10): string {
  const p = Math.max(0, Math.min(100, pct))
  const filled = Math.round((p / 100) * width)
  return '█'.repeat(filled) + '░'.repeat(width - filled)
}

/** API Key 脱敏 */
export function maskKey(key: string): string {
  if (!key) return ''
  if (key.length <= 6) return key.charAt(0) + '••••'
  if (key.length <= 13) return key.slice(0, 4) + '••••' + key.slice(-2)
  return key.slice(0, 11) + '••••' + key.slice(-2)
}

export function keySourceLabel(source: KeySource): string {
  switch (source) {
    case 'orca-secret':
      return 'Orca 加密密钥'
    case 'env':
      return '环境变量 BRU_API_KEY'
    case 'user-file':
      return '~/.config/bru-usage/config.json'
    case 'opencode-config':
      return 'opencode provider 配置'
    default:
      return '未配置'
  }
}

/** 命令面板 / 状态栏点击时的纯文本用量报告 */
export function formatReport(snap: SnapshotPayload): string {
  if (snap.status === 'unconfigured') {
    return (
      '蓝区火山用量未配置：缺少 ' +
      (snap.missing && snap.missing.length ? snap.missing.join('、') : 'API Key') +
      '。\n' +
      '在 Orca 右侧栏打开「BlueRegion Usage」面板填写 API Key，或到 设置 → 插件 → BlueRegion Usage 配置。\n' +
      '也可设置环境变量 BRU_API_KEY，或写入 ~/.config/bru-usage/config.json（与 opencode 插件共用）。'
    )
  }
  if (snap.status === 'error' || !snap.kpi) {
    const err = snap.error || { code: 'error', message: '未知错误' }
    return `蓝区火山用量查询失败（${err.code}）：${err.message}\n可稍后重试；偶发 500 / 超时通常来自网关瞬抖。`
  }
  const k = snap.kpi
  const lines: string[] = []
  lines.push('蓝区火山 API 用量 · 今日')
  if (snap.consumer) lines.push(`身份：${snap.consumer}`)
  lines.push('')
  lines.push(`总 Tokens：${abbrev(k.totalTokens)}（${k.totalTokens.toLocaleString('en-US')}）`)
  lines.push(
    `输入未命中：${abbrev(k.uncachedInputTokens)} · 缓存命中：${abbrev(k.cachedTokens)} · 输出：${abbrev(k.outputTokens)}`,
  )
  lines.push(`请求数：${k.requestCount} · 缓存命中率：${hitRate(k.cacheHitRate)}`)
  if (snap.notice) {
    lines.push('')
    lines.push(`提示：${snap.notice}`)
  }
  lines.push('')
  lines.push('Credit 限额：')
  const qrows = quotaRows(snap.credits, snap.limits)
  for (const r of qrows) {
    const label = WINDOW_LABEL[r.window]
    if (r.credit === null) {
      lines.push(`  ${label}  --`)
    } else if (r.limit === null || r.pct === null) {
      lines.push(`  ${label}  ${creditText(r.credit)}（未设限额）`)
    } else {
      lines.push(
        `  ${label}  ${creditText(r.credit)} / ${limitText(r.limit)}  ${bar(r.pct, 12)} ${r.pct.toFixed(0)}%${
          r.pct >= 100 ? '  已超限' : ''
        }`,
      )
    }
  }
  const models = (snap.models || []).slice(0, 3)
  if (models.length) {
    lines.push('')
    lines.push('模型用量 Top3：')
    for (const m of models) {
      const share = m.share === null ? '--' : (m.share * 100).toFixed(0) + '%'
      const credit = m.credit === null ? '' : ` · Credit ${creditText(m.credit)}`
      lines.push(`  · ${m.model}  ${abbrev(m.totalTokens)} (${share})${credit}`)
    }
  }
  const month = snap.periods ? snap.periods.month : undefined
  if (month && month.kpi) {
    const k = month.kpi
    lines.push('')
    lines.push(
      `本月用量：${abbrev(k.totalTokens)} tokens（输入未命中 ${abbrev(k.uncachedInputTokens)} · 缓存命中 ${abbrev(k.cachedTokens)} · 输出 ${abbrev(k.outputTokens)}）· ${k.requestCount} 次请求 · 缓存命中率 ${hitRate(k.cacheHitRate)}${month.stale ? '（缓存数据）' : ''}`,
    )
  }
  if (snap.fetchedAt) {
    const d = new Date(snap.fetchedAt)
    const p = (x: number) => (x < 10 ? '0' : '') + x
    lines.push('')
    lines.push(`更新于 ${p(d.getHours())}:${p(d.getMinutes())}`)
  }
  return lines.join('\n')
}
