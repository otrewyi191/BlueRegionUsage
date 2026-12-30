/**
 * BlueRegionUsage × Orca 插件 · 右侧栏面板（components / TSX，无构建）
 * 展示蓝区火山网关个人用量：今日 KPI、日/周/月 Credit 限额进度、模型用量明细与配置表单。
 * 数据来自 worker（plugin.request('bru.snapshot')），后台刷新通过 bru.updated 事件推送。
 */
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  Heading,
  IconButton,
  Input,
  KeyValue,
  plugin,
  Progress,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext,
} from 'orca'
import {
  abbrev,
  creditText,
  hitRate,
  keySourceLabel,
  limitText,
  quotaRows,
  WINDOW_LABEL,
  type KpiData,
  type ModelUsageRow,
  type PeriodUsage,
  type SnapshotPayload,
  type UsageWindow,
} from './format'

const EMPTY_CONFIG: SnapshotPayload['config'] = {
  baseUrl: '',
  keyMasked: '',
  keySource: 'none',
  hasKey: false,
  refreshMinutes: 10,
}

const snap = atom<SnapshotPayload | null>(null)
const initialLoading = atom(true)
const period = atom<UsageWindow>('today')
const busy = atom(false)
const configOpen = atom(false)
const formInit = atom(false)
const keyInput = atom('')
const dailyInput = atom('')
const weeklyInput = atom('')
const monthlyInput = atom('')
const saving = atom(false)
const saveMsg = atom<{ tone: 'success' | 'danger'; text: string } | null>(null)

function initForm(payload: SnapshotPayload): void {
  if (read(formInit)) return
  const lim = payload.limits
  set(dailyInput, lim && lim.daily !== null ? String(lim.daily) : '')
  set(weeklyInput, lim && lim.weekly !== null ? String(lim.weekly) : '')
  set(monthlyInput, lim && lim.monthly !== null ? String(lim.monthly) : '')
  set(formInit, true)
}

async function loadFromCache(autoFetch: boolean): Promise<void> {
  try {
    const res = await plugin.request('bru.snapshot', { cacheOnly: true }, { timeoutMs: 30000 })
    set(snap, res)
    initForm(res)
    if (res.status === 'ok' && res.needsRefresh && autoFetch) {
      // 首次使用 / 换 Key 后本地没有任何缓存：只在这种情况下自动拉取一次
      await load(true)
      return
    }
  } catch (e: any) {
    set(snap, {
      status: 'error',
      config: EMPTY_CONFIG,
      error: { code: String(e?.code || 'error'), message: String(e?.message || e) },
    })
  } finally {
    set(initialLoading, false)
  }
}

async function load(force: boolean): Promise<void> {
  set(busy, true)
  try {
    const res = await plugin.request('bru.snapshot', { force, cacheOnly: false }, { timeoutMs: 90000 })
    set(snap, res)
    initForm(res)
  } catch (e: any) {
    set(snap, {
      status: 'error',
      config: EMPTY_CONFIG,
      error: { code: String(e?.code || 'error'), message: String(e?.message || e) },
    })
  } finally {
    set(initialLoading, false)
    set(busy, false)
  }
}

function parseLimit(raw: string): number | null {
  const t = raw.trim()
  if (!t) return 0
  const n = Number(t)
  if (!Number.isFinite(n) || n < 0) return null
  return n
}

async function saveForm(): Promise<void> {
  set(saveMsg, null)
  const key = read(keyInput).trim()
  const current = read(snap)
  if (!key && !(current && current.config.hasKey)) {
    set(saveMsg, { tone: 'danger', text: '请填写 API Key' })
    return
  }
  const d = parseLimit(read(dailyInput))
  const w = parseLimit(read(weeklyInput))
  const m = parseLimit(read(monthlyInput))
  if (d === null || w === null || m === null) {
    set(saveMsg, { tone: 'danger', text: 'Credit 限额须为不小于 0 的数字（留空或 0 表示不限额）' })
    return
  }
  set(saving, true)
  try {
    // 注意：Orca 的 plugin.request 校验 JSON 输入，不能携带 undefined 属性（空 Key 时不要传 apiKey）
    const input: {
      apiKey?: string
      dailyCreditLimit: number
      weeklyCreditLimit: number
      monthlyCreditLimit: number
    } = {
      dailyCreditLimit: d,
      weeklyCreditLimit: w,
      monthlyCreditLimit: m,
    }
    if (key) input.apiKey = key
    const res = await plugin.request('bru.saveConfig', input)
    set(saveMsg, { tone: res.ok ? 'success' : 'danger', text: res.message })
    if (res.ok) {
      set(keyInput, '')
      await loadFromCache(false)
    }
  } catch (e: any) {
    set(saveMsg, { tone: 'danger', text: '保存失败：' + (e?.message || String(e)) })
  } finally {
    set(saving, false)
  }
}

/** 运行一次：订阅 worker 推送 + 首次拉取快照 */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('bru.updated', (payload) => {
      set(snap, payload)
      initForm(payload)
    }),
  )
  void loadFromCache(true)
}

function timeOfDay(ms: number | undefined): string {
  if (!ms) return '--:--'
  const d = new Date(ms)
  const p = (x: number) => (x < 10 ? '0' : '') + x
  return p(d.getHours()) + ':' + p(d.getMinutes())
}

function dateTime(ms: number | undefined): string {
  if (!ms) return '尚未刷新'
  const d = new Date(ms)
  const p = (x: number) => (x < 10 ? '0' : '') + x
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function renderKpi(period: PeriodUsage, title: string): any {
  const k = period.kpi as KpiData
  const items = [
    { label: '总 Tokens', value: `${abbrev(k.totalTokens)}（${k.totalTokens.toLocaleString('en-US')}）` },
    { label: '输入（未命中）', value: abbrev(k.uncachedInputTokens) },
    { label: '缓存命中', value: abbrev(k.cachedTokens) },
    { label: '输出', value: abbrev(k.outputTokens) },
    { label: '请求数', value: String(k.requestCount) },
    { label: '缓存命中率', value: hitRate(k.cacheHitRate) },
  ]
  return (
    <Card title={title}>
      <Stack gap="sm">
        <KeyValue items={items} />
        {period.stale ? (
          <Text tone="warning" size="xs">
            {`上游限流或查询失败（${period.error || '未知原因'}），显示 ${timeOfDay(period.fetchedAt)} 缓存数据`}
          </Text>
        ) : null}
      </Stack>
    </Card>
  )
}

function periodOf(payload: SnapshotPayload, w: UsageWindow): PeriodUsage {
  const fromPeriods = payload.periods ? payload.periods[w] : undefined
  if (fromPeriods) return fromPeriods
  if (w === 'today') {
    return { kpi: payload.kpi ?? null, models: payload.models || [] }
  }
  return { kpi: null, models: [] }
}

function renderQuota(payload: SnapshotPayload): any {
  const rows = quotaRows(payload.credits, payload.limits)
  return (
    <Card title="Credit 限额">
      <Stack gap="md">
        {rows.map((r) => {
          const label = WINDOW_LABEL[r.window]
          const valueText =
            r.credit === null
              ? '--'
              : r.limit !== null
                ? `${creditText(r.credit)} / ${limitText(r.limit)}`
                : `${creditText(r.credit)}（未设限额）`
          const badgeTone = r.tone === 'danger' ? 'danger' : r.tone === 'warning' ? 'warning' : 'success'
          return (
            <Stack gap="xs">
              <Row justify="between" align="center">
                <Text size="sm" weight="medium">
                  {label}
                </Text>
                <Text size="sm" muted={r.credit === null}>
                  {valueText}
                </Text>
              </Row>
              {r.pct !== null ? (
                <Row gap="sm" align="center">
                  <Box grow>
                    <Progress
                      label={`${label} Credit 限额进度`}
                      labelHidden
                      value={Math.max(0, Math.min(100, r.pct))}
                    />
                  </Box>
                  <Badge tone={badgeTone}>{r.pct.toFixed(0)}%</Badge>
                </Row>
              ) : (
                <Text muted size="xs">
                  {r.credit === null ? '暂无 Credit 数据（旧后端或请求失败）' : '在下方配置或设置中填写限额'}
                </Text>
              )}
            </Stack>
          )
        })}
      </Stack>
    </Card>
  )
}

function renderModels(models: ModelUsageRow[], label: string): any {
  return (
    <Card title={`${label}模型用量`}>
      {models.length === 0 ? (
        <Text muted size="xs">
          {`${label}暂无模型用量`}
        </Text>
      ) : (
        <Stack gap="sm">
          {models.map((m) => (
            <Stack gap="none">
              <Row justify="between" align="center" gap="sm">
                <Text size="sm" truncate>
                  {m.model}
                </Text>
                <Badge tone="neutral">{m.share === null ? '--' : (m.share * 100).toFixed(0) + '%'}</Badge>
              </Row>
              <Text muted size="xs">
                {abbrev(m.totalTokens)} tokens
                {m.credit !== null ? ` · Credit ${creditText(m.credit)}` : ''}
              </Text>
            </Stack>
          ))}
        </Stack>
      )}
    </Card>
  )
}

function renderForm(payload: SnapshotPayload): any {
  const msg = read(saveMsg)
  const hasKey = payload.config.hasKey
  return (
    <Stack gap="sm">
      <Input
        label={hasKey ? 'API Key（留空保留现有）' : 'API Key（必填）'}
        type="password"
        value={read(keyInput)}
        placeholder="api-key-..."
        onChange={(v) => set(keyInput, v)}
      />
      <Input
        label="日 Credit 限额"
        value={read(dailyInput)}
        placeholder="0 或留空表示不限额"
        onChange={(v) => set(dailyInput, v)}
      />
      <Input
        label="周 Credit 限额"
        value={read(weeklyInput)}
        placeholder="0 或留空表示不限额"
        onChange={(v) => set(weeklyInput, v)}
      />
      <Input
        label="月 Credit 限额"
        value={read(monthlyInput)}
        placeholder="0 或留空表示不限额"
        onChange={(v) => set(monthlyInput, v)}
      />
      {msg ? <Callout tone={msg.tone}>{msg.text}</Callout> : null}
      <Row justify="between" align="center">
        <Text muted size="xs">
          上限 0 或留空表示不限额
        </Text>
        <Button icon="check" disabled={read(saving)} onPress={saveForm}>
          {read(saving) ? '保存中…' : '保存配置'}
        </Button>
      </Row>
    </Stack>
  )
}

function renderConfigInfo(payload: SnapshotPayload): any {
  const cfg = payload.config
  return (
    <Stack gap="xs">
      <Row justify="between" gap="sm">
        <Text muted size="xs">
          Key 来源
        </Text>
        <Text size="xs">{keySourceLabel(cfg.keySource)}</Text>
      </Row>
      <Row justify="between" gap="sm">
        <Text muted size="xs">
          Key
        </Text>
        <Text size="xs">{cfg.keyMasked || '未配置'}</Text>
      </Row>
      <Row justify="between" gap="sm">
        <Text muted size="xs">
          网关
        </Text>
        <Text size="xs" truncate>
          {cfg.baseUrl || '--'}
        </Text>
      </Row>
    </Stack>
  )
}

export default function Panel() {
  const payload = read(snap)
  const loading = read(initialLoading)
  const refreshing = read(busy)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>蓝区火山 token 用量</Heading>
        <IconButton
          icon="refresh"
          label="刷新用量"
          tooltip="刷新用量"
          variant="ghost"
          size="sm"
          disabled={loading || refreshing}
          onPress={() => load(true)}
        />
      </Row>

      {loading ? (
        <Stack gap="sm" align="center">
          <Spinner label="加载用量…" />
          <Text muted size="xs">
            首次拉取月度统计可能需要数秒
          </Text>
        </Stack>
      ) : !payload ? (
        <Callout tone="danger" title="加载失败">
          没有拿到用量快照，请点击右上角刷新。
        </Callout>
      ) : payload.status === 'unconfigured' ? (
        <Stack gap="md">
          <Callout tone="warning" title="未配置 API Key" icon="warning">
            填写蓝区火山网关的个人 API Key 即可开始统计。也可设置环境变量 BRU_API_KEY，或写入
            ~/.config/bru-usage/config.json（与 opencode 插件共用）。
          </Callout>
          {renderConfigInfo(payload)}
          {renderForm(payload)}
        </Stack>
      ) : payload.status === 'error' || !payload.kpi ? (
        <Stack gap="md">
          <Callout tone="danger" title="查询失败" icon="error">
            {payload.error ? `${payload.error.code}：${payload.error.message}` : '未知错误'}
          </Callout>
          <Text muted size="xs">
            偶发 500 / 超时通常来自网关瞬抖，重试即可；Key 无效请检查配置。
          </Text>
          <Row gap="sm">
            <Button icon="refresh" disabled={refreshing} onPress={() => load(true)}>
              {refreshing ? '重试中…' : '重试'}
            </Button>
          </Row>
          <Collapsible title="配置" description="API Key 与 Credit 限额">
            {renderConfigInfo(payload)}
            {renderForm(payload)}
          </Collapsible>
        </Stack>
      ) : (
        (() => {
          const w = read(period)
          const label = WINDOW_LABEL[w]
          const active = periodOf(payload, w)
          return (
            <Stack gap="md">
              {payload.consumer ? (
                <Text muted size="xs">
                  身份 {payload.consumer}
                </Text>
              ) : null}
              <Tabs label="统计窗口" value={w} onChange={(v) => set(period, v as UsageWindow)}>
                <Tab value="today" label="今日" />
                <Tab value="week" label="本周" />
                <Tab value="month" label="本月" />
              </Tabs>
              {payload.notice ? (
                <Callout tone="warning" icon="warning">
                  {payload.notice}
                </Callout>
              ) : null}
              {active.kpi ? (
                renderKpi(active, `${label}用量`)
              ) : (
                <Callout tone="warning" title={`${label}用量暂时获取失败`} icon="warning">
                  {active.error || '查询失败'}，稍后刷新重试；下方 Credit 仍可参考。
                </Callout>
              )}
              {renderQuota(payload)}
              {renderModels(active.models || [], label)}
              <Row justify="between" align="center" gap="sm">
                <Text muted size="xs">
                  {`最后刷新：${dateTime(payload.fetchedAt)}`}
                </Text>
                <Text muted size="xs">
                  每 {payload.config.refreshMinutes} 分钟后台刷新
                </Text>
              </Row>
              <Collapsible
                title="配置"
                description="API Key 与 Credit 限额"
                open={read(configOpen)}
                onChange={(open) => set(configOpen, open)}
              >
                {renderConfigInfo(payload)}
                {renderForm(payload)}
              </Collapsible>
            </Stack>
          )
        })()
      )}
    </Stack>
  )
}
