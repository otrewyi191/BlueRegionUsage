/**
 * BlueRegionUsage × Orca 插件 · worker 入口（trusted-worker）
 * - 面板请求：bru.snapshot（拉取用量快照）/ bru.saveConfig（保存个人配置）
 * - 后台循环：按 refreshMinutes 刷新状态栏、推送已打开面板、检查日/周/月限额并弹通知（同级 30 分钟节流）
 * - 命令：usage（命令面板 / 点击状态栏 → 返回纯文本用量报告）
 * - 状态栏：蓝区 <今日 Credit> [ / 日限额 ] C
 */
import type { OrcaWorkerApi } from 'orca/worker'
import {
  creditText,
  formatReport,
  limitText,
  normalizeRefreshMinutes,
  quotaRows,
  WINDOW_LABEL,
  worstQuota,
  type QuotaRow,
  type SnapshotPayload,
} from './format'
import { loadSnapshot, resetSnapshotCache, saveConfig } from './shared'

const STATUS_ID = 'usage'
const ALERT_STORAGE_KEY = 'alert'
const ALERT_THROTTLE_MS = 30 * 60 * 1000
const COMMAND_USAGE = 'usage'

interface AlertState {
  level: 'near' | 'over'
  at: number
}

let timer: ReturnType<typeof setInterval> | undefined
let active = false
let savingConfig = false
let inflight: Promise<SnapshotPayload> | null = null
let pendingNotify = false
let pendingPost = false
const disposables: Array<{ dispose(): void }> = []

function levelRank(level: string | undefined): number {
  return level === 'over' ? 2 : level === 'near' ? 1 : 0
}

async function updateStatusBar(orca: OrcaWorkerApi, payload: SnapshotPayload): Promise<void> {
  try {
    if (payload.status === 'unconfigured') {
      await orca.host.call('statusBar.update', {
        id: STATUS_ID,
        text: '蓝区用量未配置',
        tone: 'neutral',
        tooltip: 'BlueRegion Usage：未配置 API Key（点击查看配置说明）',
        visible: true,
      })
      return
    }
    if (payload.status === 'error' || !payload.credits) {
      const msg = payload.error?.message || '未知错误'
      await orca.host.call('statusBar.update', {
        id: STATUS_ID,
        text: '蓝区用量获取失败',
        tone: 'warning',
        tooltip: `BlueRegion Usage：${msg}（点击重试查看报告）`,
        visible: true,
      })
      return
    }
    const credits = payload.credits
    const limits = payload.limits
    const rows = quotaRows(credits, limits)
    const worst = worstQuota(rows)
    const dailyLimit = limits ? limits.daily : null
    const todayText = creditText(credits.today)
    const text = `蓝区 ${todayText}${dailyLimit !== null ? ' / ' + limitText(dailyLimit) : ''} C`
    const tone: 'neutral' | 'success' | 'warning' | 'danger' = !worst
      ? 'neutral'
      : worst.pct !== null && worst.pct >= 100
        ? 'danger'
        : worst.pct !== null && worst.pct >= 80
          ? 'warning'
          : 'success'
    const summary = rows
      .map((r) => `${WINDOW_LABEL[r.window]} ${creditText(r.credit)}${r.limit !== null ? ' / ' + limitText(r.limit) : ''}`)
      .join(' · ')
    await orca.host.call('statusBar.update', {
      id: STATUS_ID,
      text,
      tone,
      tooltip: `BlueRegion Usage（Credit）：${summary}（点击查看报告）`,
      visible: true,
    })
  } catch {
    /* 状态栏更新失败不影响快照返回 */
  }
}

function alertBody(worst: QuotaRow): { title: string; body: string; level: 'near' | 'over' } {
  const pct = worst.pct as number
  const over = pct >= 100
  const label = WINDOW_LABEL[worst.window]
  return {
    title: over ? '蓝区火山用量告警' : '蓝区火山用量提醒',
    body: over
      ? `${label} Credit ${creditText(worst.credit)} 已超${label}限额 ${creditText(worst.limit)}（${pct.toFixed(0)}%）`
      : `${label} Credit ${creditText(worst.credit)} / ${label}限额 ${creditText(worst.limit)}（${pct.toFixed(0)}%）`,
    level: over ? 'over' : 'near',
  }
}

async function maybeNotify(orca: OrcaWorkerApi, payload: SnapshotPayload): Promise<void> {
  if (payload.status !== 'ok' || !payload.credits) return
  const worst = worstQuota(quotaRows(payload.credits, payload.limits))
  if (!worst || worst.pct === null || worst.pct < 80) return
  const { title, body, level } = alertBody(worst)
  const now = Date.now()
  let prev: AlertState | null = null
  try {
    const raw = await orca.storage.get(ALERT_STORAGE_KEY)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>
      if ((obj.level === 'near' || obj.level === 'over') && typeof obj.at === 'number') {
        prev = { level: obj.level, at: obj.at }
      }
    }
  } catch {
    prev = null
  }
  if (prev && now - prev.at < ALERT_THROTTLE_MS && levelRank(level) <= levelRank(prev.level)) return
  try {
    await orca.host.call('notifications.show', { title, body })
    await orca.storage.set(ALERT_STORAGE_KEY, { level, at: now })
  } catch (e: any) {
    try {
      orca.log(`notifications.show failed: ${e?.message || e}`)
    } catch {
      /* ignore */
    }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  active = true
  disposables.length = 0
  resetSnapshotCache()

  disposables.push(
    orca.panels.handle('bru.snapshot', async (input) => {
      const force = Boolean(input && input.force)
      const cacheOnly = Boolean(input && input.cacheOnly)
      // 面板打开 / worker 启动只读本地缓存；手动刷新（force）与后台轮询才访问网关
      if (cacheOnly) return loadSnapshot(orca, { cacheOnly: true })
      return refreshAll(orca, { notify: force, post: false, force })
    }),
  )

  disposables.push(
    orca.panels.handle('bru.saveConfig', async (input) => {
      savingConfig = true
      let result
      try {
        result = await saveConfig(orca, input || {})
      } finally {
        savingConfig = false
      }
      if (result.ok) await refreshAll(orca, { notify: false, post: true, force: false })
      return result
    }),
  )

  disposables.push(
    orca.commands.register(COMMAND_USAGE, async () => {
      const payload = await refreshAll(orca, { notify: false, post: true, force: false })
      return formatReport(payload)
    }),
  )

  disposables.push(
    orca.settings.onDidChange(({ key }) => {
      if (!active || savingConfig) return
      if (key === 'refreshMinutes') {
        void reschedule(orca)
      } else if (
        key === 'baseUrl' ||
        key === 'dailyCreditLimit' ||
        key === 'weeklyCreditLimit' ||
        key === 'monthlyCreditLimit'
      ) {
        void refreshAll(orca, { notify: true, post: true, force: false })
      }
    }),
  )

  // 启动时只加载本地缓存并更新状态栏（不访问网关）；之后每 refreshMinutes 后台轮询
  void (async () => {
    try {
      const cached = await loadSnapshot(orca, { cacheOnly: true })
      if (active) await updateStatusBar(orca, cached)
    } catch {
      /* 缓存不可用时等首次面板请求或后台轮询 */
    }
  })()
  void reschedule(orca)
}

export function deactivate(): void {
  active = false
  savingConfig = false
  if (timer !== undefined) {
    clearInterval(timer)
    timer = undefined
  }
  for (const d of disposables.splice(0)) {
    try {
      d.dispose()
    } catch {
      /* ignore */
    }
  }
  inflight = null
  pendingNotify = false
  pendingPost = false
  resetSnapshotCache()
}

async function refreshMinutes(orca: OrcaWorkerApi): Promise<number> {
  try {
    const settings = await orca.settings.get()
    return normalizeRefreshMinutes(settings ? settings.refreshMinutes : undefined)
  } catch {
    return 10
  }
}

async function reschedule(orca: OrcaWorkerApi): Promise<void> {
  const minutes = await refreshMinutes(orca)
  if (!active) return
  if (timer !== undefined) clearInterval(timer)
  timer = setInterval(
    () => {
      if (active) void refreshAll(orca, { notify: true, post: true, force: false })
    },
    minutes * 60_000,
  )
}

function refreshAll(
  orca: OrcaWorkerApi,
  opts: { notify: boolean; post: boolean; force?: boolean },
): Promise<SnapshotPayload> {
  if (opts.notify) pendingNotify = true
  if (opts.post) pendingPost = true
  if (inflight) return inflight
  const force = Boolean(opts.force)
  const run: Promise<SnapshotPayload> = (async () => {
    const payload = await loadSnapshot(orca, { force })
    await updateStatusBar(orca, payload)
    if (pendingNotify) {
      pendingNotify = false
      await maybeNotify(orca, payload)
    }
    if (pendingPost && active) {
      pendingPost = false
      try {
        orca.panels.post('bru.updated', payload)
      } catch {
        /* 面板关闭时忽略 */
      }
    }
    return payload
  })().finally(() => {
    if (inflight === run) inflight = null
  })
  inflight = run
  return run
}
