// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { emptyCachePayload, errorPayload, okPayload, stalePayload, unconfiguredPayload } from './fixtures'

let view: TestPanel | undefined
afterEach(() => {
  view?.unmount()
  view = undefined
})

test('renders KPI, quota progress, models and refreshes from the worker snapshot', async () => {
  let calls = 0
  const inputs: any[] = []
  const host = mockHost({
    requests: {
      'bru.snapshot': (input: any) => {
        calls += 1
        inputs.push(input)
        return okPayload()
      },
    },
  })
  view = await mount(panel, { host })

  assert.ok(view.find({ text: /蓝区火山 token 用量/ }))
  assert.ok(view.find({ text: /今日用量/ }))
  assert.ok(view.find({ text: /总 Tokens/ }))
  assert.ok(view.find({ text: /1\.2M/ }))
  assert.ok(view.find({ text: /12\.50 \/ 100/ }))
  assert.ok(view.find({ text: /60\.00 \/ 100/ }))
  assert.ok(view.find({ text: /110\.00 \/ 200/ }))
  assert.ok(view.find({ text: /MiniMax-M4/ }))
  assert.ok(view.find({ text: /deepseek-v4\.1-flash/ }))
  assert.equal(calls, 1)
  assert.deepEqual(inputs[0], { cacheOnly: true })

  await view.press({ label: '刷新用量' })
  assert.equal(calls, 2)
  assert.deepEqual(inputs[1], { force: true, cacheOnly: false })
  assert.ok(view.find({ text: /最后刷新：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/ }))

  // 切换到本月：KPI 与模型明细展示月度用量
  await view.select({ label: '统计窗口' }, 'month')
  assert.ok(view.find({ text: /本月用量/ }))
  assert.ok(view.find({ text: /15\.4M/ }))
  assert.ok(view.find({ text: /300/ }))
  assert.ok(view.find({ text: /本月模型用量/ }))
  assert.ok(view.find({ text: /glm-5\.3/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('updates when the worker posts bru.updated in the background', async () => {
  const host = mockHost({ requests: { 'bru.snapshot': okPayload() } })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: /MiniMax-M4/ }))

  await view.post(
    'bru.updated',
    okPayload({
      credits: { today: 105, week: 60, month: 110 },
      models: [{ model: 'glm-5.3-flash', totalTokens: 999999, share: 1, credit: 3.2 }],
    }),
  )
  assert.ok(view.find({ text: /glm-5\.3-flash/ }))
  assert.ok(view.find({ text: /105\.00 \/ 100/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('shows the config form when unconfigured and saves key + limits', async () => {
  let configured = false
  let saved: any = null
  const host = mockHost({
    requests: {
      'bru.snapshot': () => (configured ? okPayload() : unconfiguredPayload()),
      'bru.saveConfig': (input: any) => {
        saved = input
        configured = true
        return { ok: true, message: '已保存：API Key 已保存' }
      },
    },
  })
  view = await mount(panel, { host })

  assert.ok(view.find({ text: /未配置 API Key/ }))
  assert.ok(view.find({ label: 'API Key（必填）' }))

  await view.type({ label: 'API Key（必填）' }, 'BRU_TEST_KEY_PANEL')
  await view.type({ label: '日 Credit 限额' }, '150', { replace: true })
  await view.type({ label: '周 Credit 限额' }, '25')
  await view.press({ text: '保存配置' })

  assert.deepEqual(saved, {
    apiKey: 'BRU_TEST_KEY_PANEL',
    dailyCreditLimit: 150,
    weeklyCreditLimit: 25,
    monthlyCreditLimit: 1000,
  })
  assert.ok(view.find({ text: /今日用量/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('saves limits without sending an undefined apiKey when key is left blank', async () => {
  let saved: any = null
  const base = unconfiguredPayload()
  const configuredForm = {
    ...base,
    config: { ...base.config, hasKey: true, keyMasked: 'api-key-dem••••mo', keySource: 'orca-secret' as const },
  }
  const host = mockHost({
    requests: {
      'bru.snapshot': configuredForm,
      'bru.saveConfig': (input: any) => {
        saved = input
        return { ok: true, message: '已保存：日限额 150；周限额 500；月限额 1000' }
      },
    },
  })
  view = await mount(panel, { host })
  assert.ok(view.find({ label: 'API Key（留空保留现有）' }))
  await view.type({ label: '日 Credit 限额' }, '150', { replace: true })
  await view.type({ label: '周 Credit 限额' }, '500', { replace: true })
  await view.type({ label: '月 Credit 限额' }, '1000', { replace: true })
  await view.press({ text: '保存配置' })

  assert.deepEqual(saved, { dailyCreditLimit: 150, weeklyCreditLimit: 500, monthlyCreditLimit: 1000 })
  assert.equal('apiKey' in saved, false)
  assert.equal(
    Object.values(saved).some((v) => v === undefined),
    false,
  )
  assert.ok(view.find({ text: /已保存：日限额 150/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('loads cached data without network and auto-fetches only when no cache exists', async () => {
  const inputs: any[] = []
  let networkCalls = 0
  const host = mockHost({
    requests: {
      'bru.snapshot': (input: any) => {
        inputs.push(input)
        if (input && input.cacheOnly) return emptyCachePayload()
        networkCalls += 1
        return okPayload()
      },
    },
  })
  view = await mount(panel, { host })
  assert.equal(networkCalls, 1)
  assert.deepEqual(inputs, [{ cacheOnly: true }, { force: true, cacheOnly: false }])
  assert.ok(view.find({ text: /今日用量/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('rejects invalid limits before calling the worker', async () => {
  let saveCalls = 0
  const host = mockHost({
    requests: {
      'bru.snapshot': unconfiguredPayload(),
      'bru.saveConfig': () => {
        saveCalls += 1
        return { ok: true, message: 'should not be called' }
      },
    },
  })
  view = await mount(panel, { host })
  await view.type({ label: 'API Key（必填）' }, 'BRU_TEST_KEY_PANEL')
  await view.type({ label: '周 Credit 限额' }, '-5')
  await view.press({ text: '保存配置' })
  assert.equal(saveCalls, 0)
  assert.ok(view.find({ text: /Credit 限额须为不小于 0 的数字/ }))
  assert.deepEqual(view.errors, [])
})

test('shows an error state and retries', async () => {
  let calls = 0
  const host = mockHost({
    requests: {
      'bru.snapshot': () => {
        calls += 1
        return errorPayload()
      },
    },
  })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: /查询失败/ }))
  assert.ok(view.find({ text: /HTTP 500/ }))
  await view.press({ text: '重试' })
  assert.equal(calls, 2)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('renders degraded snapshots without credits or models', async () => {
  const host = mockHost({
    requests: {
      'bru.snapshot': okPayload({
        credits: { today: null, week: null, month: null },
        models: [],
      }),
    },
  })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: /今日用量/ }))
  assert.ok(view.find({ text: /今日暂无模型用量/ }))
  assert.ok(view.find({ text: /暂无 Credit 数据/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('shows cached stale notice when a window falls back to cache on 429', async () => {
  const host = mockHost({ requests: { 'bru.snapshot': stalePayload() } })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: /上次成功缓存的用量数据/ }))
  assert.ok(view.find({ text: /上游限流或查询失败（vmp http 429）/ }))
  assert.ok(view.find({ text: /缓存数据/ }))
  assert.ok(view.find({ text: /12\.50 \/ 100/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})
