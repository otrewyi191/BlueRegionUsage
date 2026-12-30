# Credit 限额与月度 pacing 进度条 设计文档

## 1. 背景与目标

现有 BlueRegion Usage 面板以「估算 Credit 用量」为核心指标，但没有限额观念。本次迭代新增两个诉求：

1. 为每日 / 每周 / 每月 Credit 用量配置**独立限额**（`dailyCreditLimit` / `weeklyCreditLimit` / `monthlyCreditLimit`）。
2. 在「Credit 用量（估算）」卡片上，按当前分页（今日 / 本周 / 本月）展示**离对应限额还差多少**：未超绿色、超出红色。
3. 新增一条**横置进度条**，以「月限额」为满格刻度：实心 = 已用占月限额比例，竖线 = 匀速基准（按匀速今天应花到的位置），并按当前日均速度给出**月底用量预估**；高出基准的一段橙色、预计超限橙色提示、已超月限额橙色闪烁。

## 2. 现状分析（代码逻辑）

### 2.1 面板架构

`panel/` 是零构建静态页：`index.html` + 原生 JS。无打包、无框架，各 JS 以 IIFE 挂载到全局 `window.BRU.*`：

- `js/config.js`：配置读取 / 校验 / localStorage 覆盖（优先级 localStorage > `config.js` → `DEFAULTS`）。
- `js/api.js`：`fetch` 封装 + 业务接口（`summary` / `daily` / `hourly` / `byModel` / `byProvider` / `performance` / `models`）。
- `js/app.js`：视图切换、取数编排（`fetchAll` / `loadAll`）、KPI 与图表渲染。
- `js/format.js`：数字 / 百分比 / Credit 格式化（`F.credit`）。
- `js/charts.js`：ECharts 封装。

### 2.2 Credit 计算链路

- Credit 为**服务端计量值**：`by-model` 每行携带 `credit`（窗口用量），由 ops 函数逐日分段计算（每日 未命中×目录价input + 命中×目录价cached + 输出×目录价output × 厂商折扣，÷ 1e6 求和，目录价与折扣各自按当日生效值分段）；目录价为公开的 `CATALOG_PRICES`（代码内置），厂商折扣为 git-ignored 的 `discount.json`（商务敏感），折扣/折后单价不出服务端，面板只接收算好的数值；厂商归属取 VMP provider label。同一行的 `daily[]` 逐日明细还携带该日 `credit`（该日无生效价目/折扣为 `null`，旧后端无该字段），供趋势图叠加每日 Credit 折线。
- 面板 `modelCreditUsage(r)`（`app.js`）三级回退：行级 `credit` 直读 → 旧后端（行无 credit 但有 `daily` 明细）Σ 逐日 total_tokens × 当日生效系数（系数来自 `/v1/models` 的 `credit` / `credit_history`，即 `state.creditMap` / `state.creditHistMap`）→ 窗口总量 × 当前系数 → 均无返回 `null`（展示 `--`）。
- 「Credit 用量」卡片 `#kpi-credit` 由 `renderCreditKpi(list)` 渲染，列表为当前分页窗口的 `by-model` 数据。

### 2.3 分页（今日 / 本周 / 本月）

- `state.period` 驱动，切换后 `loadAll()` 重新取数。
- `periodParams(key)` 计算 `window`（`today`/`week`/`month`）与 `days`/`hours`。
- `summary(window)` 返回窗口合计 + 环比 `compare`；`by-model(window)` 返回当前窗口按模型拆分。

### 2.4 配置体系

- `panel/config.example.js` → `window.APP_CONFIG`，字段：`gatewayBaseUrl`、`apiKey`、`trendDays`、`theme`、`numberStyle`。
- `panel/js/config.js` 的 `DEFAULTS` / `keys` / `validate` / `load` 决定字段生效与校验；设置抽屉可编辑并写入 localStorage（`saveLocal`）。

关键点：**月视图数据与 Credit 系数在非「本月」分页时并不在当前取数结果中**，月度进度条需要额外取一次本月窗口的 `by-model`。

## 3. 需求拆解

| # | 需求 | 触发维度 | 展示位置 |
|---|------|----------|----------|
| 1 | 三类限额配置 | config.js / localStorage | `config.example.js` + 首次登录页 + 进度条卡片「配置限额」菜单 + 设置抽屉 |
| 2 | 剩余额度提示（差额 + 绿/红）与 `/限额` 小字 | 跟随分页 | Credit KPI 卡片子行 |
| 3 | 月 pacing 进度条（百分比 + 淡黄/橙色闪烁） | 恒为「本月」 | 独立卡片 |

## 4. 方案设计

### 4.1 配置扩展

- `config.example.js` / `DEFAULTS` / `load` 的 `keys` 增加三个字段，均**可选、独立**：

```js
dailyCreditLimit   // number|null 每日 Credit 限额
weeklyCreditLimit  // number|null 每周 Credit 限额
monthlyCreditLimit // number|null 每月 Credit 限额
```

- `validate` 增加校验：为空（`''` / `null` / `undefined`）表示未配置；否则必须是非负数字。
- **首次登录（onboarding）**新增三个 number 输入框，随 `gatewayBaseUrl`/`apiKey` 一起写入 `cfg` 并（确认后）`saveLocal`。
- **进度条卡片**内新增「配置限额」小按钮，展开三段内联输入，保存时经 `applyLimits` 只更新限额字段（合并已有 localStorage，不覆盖 `gatewayBaseUrl`/`apiKey`）。
- 设置抽屉新增三个 number 输入框，`drawerCollect` 收集并 `saveLocal`；`state.cfg` 统一以 `toNum()` 归一化（非法/空 → `null`）。
- `config.example.js` 示例默认 `null`（纯模板，避免用户未配置时被示例值误限）。
- 语义约定：**留空 = 不启用该维度限额**（卡片显示 `--` 且不显示差额/进度）。

### 4.2 Credit 卡片剩余额度子行（需求 2）

- `#kpi-credit` 下方新增 `#kpi-credit-remain` 子行。
- 计算：`limit = periodLimit()`（按 `state.period` 取对应字段）；`used = creditStats(list).sum`（当前分页窗口 Credit 用量）。
- 文案与配色：

| 状态 | 文案 | class | 颜色 |
|------|------|-------|------|
| 未超（`used < limit`） | `离{每日|每周|每月}限额还差 {diff}` | `kpi-remain-ok` | 绿 `#2ea043` |
| 恰达（`used == limit`） | `离…还差 0.00` | `kpi-remain-ok` | 绿 |
| 超限（`used > limit`） | `已超出…限额 {diff}` | `kpi-remain-over` | 红 `var(--danger)` |
| 未配限额 / 无系数 | 空 | `kpi-remain` | — |

- 与现有 `KPI_IDS`/`setKpiState` 生命周期一致：loading/error 时清空子行。
- 用量数值右侧附加小字 `/限额`（如 `82.59 /500`），限额用紧凑格式（整数不带小数，如 `500` 而非 `500.00`）；今日/本周/本月各自取对应限额。

### 4.3 本月 Credit 消耗速度（需求 3，独立于分页）

- 新增卡片 `#card-quota`，位于 KPI 网格之后、图表网格之前，恒展示「本月」维度。
- 口径（已与需求方确认）：

```
匀速基准 = monthlyCreditLimit ÷ 本月实际天数 × now.getDate()   // 今天按匀速应该花到哪
已用占比 = 本月实际 Credit 用量 ÷ monthlyCreditLimit           // 进度条实心宽度
月底预估 = 本月实际用量 ÷ 当月第几天 × 本月实际天数
预估占比 = 月底预估 ÷ monthlyCreditLimit × 100%
```

- 关键性质：`已用 ÷ 匀速基准 = 月底预估 ÷ 月限额`，因此进度条位置也可读作「按当前速度月底会用掉月限额的百分之多少」；`已用 > 匀速基准` 等价于「按当前速度月底会超限额」。两者同源，故不再单独展示「已消费日均累计值的 xx%」这类无参照的百分比。
- 主句（`#quota-meta`）：`按当前日均速度，月底预计用 3,075.43 Credit，占月限额 61.5%`；预计超限时改为 `…将超月限额 1,200.00（124.0%）` 并着橙色。
- 副行（`#quota-note`）：`已用 X Credit（月限额的 Y%）· 匀速基准 Z Credit（第 15/31 天）· 比匀速基准少/多 W`，未超绿、超出橙。
- 轨道（`.quota-track`）：满格 = 月限额，两端刻度为 `0` / `月限额 X`；实心（`#quota-fill`）宽度 = 已用占月限额比例；基准竖线（`#quota-marker`）位于 `第几天 ÷ 当月天数`，悬停显示基准金额。
- 渲染：

| 状态 | 表现 |
|------|------|
| `已用 ≤ 匀速基准`（月底预估不超限） | 实心纯青色；主句灰色、备注绿色 |
| `已用 > 匀速基准`（月底预估超限，尚未超月限额） | 基准线前青色、其后橙色（分界与竖线重合，橙色段即「高出匀速基准的部分」）；主句与备注橙色 |
| `已用 > 月限额` | 实心整体橙色闪烁（CSS 动画）；主句与备注橙色 |
| 未配月限额 | 显示提示条 +「尚未配置每月 Credit 限额」，隐藏刻度与竖线，进度条清空 |
| 有调用但无 Credit 系数 | 显示「模型目录未返回 Credit 系数」，隐藏刻度与竖线，进度条清空 |

- 轨道底色中性灰（`--quota-track-bg`）、实心青色（`--quota-fill`，同供应商分布第 2 名）、超额橙色（`--quota-over`）、基准竖线灰（`--quota-pace`），均通过 CSS 变量适配深浅主题。
- 进度条最大宽度封顶 100%（实际百分比记在主句与备注中）。

### 4.4 取数编排（月度数据）

- `fetchAll` 由数组索引改为**命名对象**，便于扩展、消除索引漂移。
- 非「本月」分页时**额外**并发拉取 `byModel(month)`，作为 `byModelMonth`；「本月」分页时直接复用 `byModel`（即窗口 = `month`）。
- `loadAll` 将结果写入 `state.cache.byModelMonth`，再调用 `renderQuotaBar(...)`。

```text
fetchAll(cfg)
 ├─ summary(window)           // 当前分页 KPI + 环比
 ├─ byModel(window)           // 当前分页 Credit + 明细
 ├─ byProvider(window)
 ├─ performance(hours)
 ├─ daily(days)
 ├─ hourly()                  // 仅今日
 └─ byModel('month')          // 仅当 period !== 'month'，供进度条
```

### 4.5 竞态处理

`Credit` 系数来自 `/v1/models`（`refreshConnBadge` 异步），与 `by-model` 并行返回，存在先于系数落库的竞态。方案：`setModelCatalog` 完成后，若已有缓存的 `byModel` / `byModelMonth`，则**补渲染** `renderCreditKpi` / `renderQuotaBar` / 趋势图 Credit 折线。

### 4.6 每日 Credit 折线（本次新增）

> 完整设计（契约、降级、边界、验收）见 [daily-credit-trend.md](daily-credit-trend.md)；本节仅保留与限额/pacing 卡相关的摘要。

- **展示**：并入「每日用量趋势」图，在 tokens 堆叠柱 + 请求数折线之外增加一条 Credit 折线，使用右侧第三个独立副轴（品红，与请求数金色区分），tooltip 按 `F.credit` 显示两位小数；图例可滚动，窄屏不挤压绘图区。今日分时图同样叠加逐时 Credit 折线（`/v1/usage/hourly-credit`），规则一致。
- **口径**：与趋势横轴**同日期范围**（今日 14 天 / 本周 / 本月，含跨月日期）。主路径请求 `/v1/usage/daily-credit?days=N`；旧后端无此端点时回退已拉取的 `byModelMonth`（本月 1 日至今），逐模型 `daily[].credit` 按日期累加。无流量日为 `0.0`（与 token 0 对齐，折线连续）；有流量但无可计价分组的日期为 `null`（断点）。
- **降级**：
  1. `daily-credit` 成功 → 按 `date -> credit` 直接画线（服务端按 model+provider 当日价目/折扣计量）；
  2. 端点 404/失败 → 回退本月 `byModelMonth` 的 `daily[].credit`；
  3. `daily[].credit` 为 `null` → 服务端明确该日无价目/折扣，断线且不回退旧系数；
  4. 字段缺省但行级 `credit` 为数字（旧缓存）→ 按当日 tokens 占比分摊窗口总量，保证每日合计与 KPI 一致；
  5. 行级 `credit` 也缺省（旧后端）→ 当日总 Tokens × 当日生效系数 ÷ 百万（与 `modelCreditUsage` 回退同口径）。
- **取数**：`daily-credit` 与 `daily` 并行、同 N；回退路径下 `byModelMonth` 在今日/本周分页本就为月进度条拉取。`loadAll` 中回退数据晚于 `daily` 到达，故设置 `state.cache.trendPeriod` 并在月数据/目录系数到达后仅补渲染当前周期，避免把上一周期缓存画回。

## 5. 文件改动清单

| 文件 | 改动 |
|------|------|
| `docs/credit-quota-design.md` | 本文档 |
| `panel/config.example.js` | 新增三个限额字段（默认 null）及注释 |
| `panel/js/config.js` | `DEFAULTS`/`keys`/`validate` 增加限额字段；导出 `readLocal` |
| `panel/index.html` | 首次登录页加限额输入；Credit 卡加子行；进度条卡片加「配置限额」按钮/提示/内联表单；抽屉加三个限额输入 |
| `panel/js/app.js` | `creditStats`/`toNum`/`compactCredit`/`periodLimit`/`renderCreditRemain`/`renderCreditWarn`/`setCreditUnavailable`/`applyCreditOverrides`/`autoResolveEntry`/`renderQuotaBar`/`applyLimits`/`initQuotaCard`/`numField`；`fetchAll` 命名化并追加 `byModelMonth`；`loadAll` 存储与渲染；`refreshConnBadge` 补渲染；`init`/`initOnboarding`/`openDrawer`/`drawerCollect` 集成限额 |
| `panel/css/style.css` | `.kpi-remain*`、`.kpi-credit-limit`、`.quota-*`（head/hint/form/track/fill）及 `quota-blink` 关键帧、配额色变量 |

## 6. 验收要点（供测试）

1. **配置**：首次登录页 / 进度条「配置限额」菜单 / 设置抽屉三处均可填三类限额并写入配置；留空某维度则该项不提示；`config.js` 填值亦生效。
2. **剩余额度**：切换今日/本周/本月，Credit 卡子行分别显示「离每日/每周/每月限额还差 X」，数值下附加 `/限额` 小字；构造用量超限（把限额调小）时变红显示「已超出…」。
3. **消耗速度卡**：无分页依赖，恒为月口径；满格 = 月限额、竖线 = 匀速基准；未超基准实心青色、高出基准段橙色、已超月限额橙色闪烁；主句为「按当前日均速度，月底预计用 X Credit，占月限额 Y%」（预计超限时改为「将超月限额 Z」并橙色）；刻度两端为 `0` / `月限额`。
4. **降级**：仅配月限额时不显示日/周差额；未配月限额时进度条卡片显示提示条与「配置限额」按钮；mock 模型缺 `credit` 时相应位置显示 `--` 或提示。
5. **回归**：原有 Credit KPI、趋势/分时/模型/供应商图、明细表、CSV 导出、主题切换均不受影响。

## 7. 边界与降级

- 限额为**估算口径**（与 Credit 用量同源），不改变后端任何接口，仅面板侧展示。
- 「月底预计」是**线性外推**：假设余下天数保持当前日均速度，会随每天的实际用量重新计算，不是承诺值。
- 进度条百分比基于「自然月均摊」，月末日数差异（28/29/30/31）会影响基准值，符合口径约定。
- 浏览器时区非 UTC+8 时，`getDate()` 取自本地；与现有「今日/本周/本月」前端口径保持一致（后端按 UTC+8 切分，前端信任本地时间）。

### 7.1 Credit 数据质量：缺什么就明示什么，不许静默少算 / 假装是 0

Credit 是计量数据的派生值，数据链上任何一环缺失都会让数字变小或变假。面板的约定（新旧后端两种口径下都成立：新后端按日生效价目与折扣由服务端算好随行下发；旧后端由面板按目录系数逐日回退估算）：

| 情形 | 旧行为 | 现行为 |
|------|--------|--------|
| 有用量的模型拿不到计量数据（新后端价目/折扣缺失，或旧后端目录没给 `credit`） | 该模型被静默跳过，合计偏低且无提示 | Credit 卡显示告警「⚠ N 个模型缺 Credit 计量数据，用量未计入」（悬停列出模型与原因）；月进度条备注「另有 N 个模型缺计量数据」 |
| `/v1/models` 晚于 `by-model` 返回（竞态） | 明细表 Credit 列（及 CSV 导出）一直停在 `--`，与 Credit 卡对不上 | 目录到位后重算明细表各行 Credit（`refreshNameDependentViews` → `renderTable` 重算） |
| 当前周期 `by-model` 请求失败 | Credit 卡停在「…」 | 显示 `--` 并在 title 说明加载失败（有 403 缓存快照时按缓存展示） |
| 本月 `by-model` 请求失败 | 进度条显示「已用 0.00 Credit」 | 显示「本月用量获取失败，无法估算本月进度」；`byModelMonth` 用 `undefined`（未取回）/ `null`（失败且无缓存）/ `[]`（无调用）三态区分 |
| `credit_history` 的 `from` / `credit` 不是 `string` / `number` | 条目被丢弃 → 整月退回「总量 × 当前系数」的平铺算法（系数变更后整月偏差） | `from` 接受日期串 / 带时区时间串 / 秒级时间戳（按 UTC+8 取日），`credit` 接受数字串 |
| 用量日志的模型 ID 与目录 ID 形状不一致（裸 `glm-5.4` vs 路由 `zhipu/glm-5.4`），同名模型有多条供应商路由且系数不同 | 精确匹配失败，整块用量被当成缺系数 | 裸 ID 能唯一后缀匹配目录路由时自动沿用其系数；匹配到多条路由（系数不同无法自动定）或完全没登记时，明示告警并列出候选路由，可用 `config.js` 的 `creditOverrides` 指定：`{ 'glm-5.3': 'volcengine/glm-5.3' }`（数字 / 沿用另一条路由 / `{ credit, history }`）。「可用模型」侧栏带 `*` 的是本地覆盖。彻底解法在服务端：按 (provider, model) 双维度归属后用目录价×厂商折扣计量 |

面板仍然无法分辨「某天没调用」和「某天的数据不在了」（VMP 保留期 / 降采样）：后端按天补 0，两者形状相同。月视图早期天数异常为 0 时，请先确认 VMP 侧数据保留时长。

### 7.2 Credit 统计口径：成本价 vs 网关系数（2026-12-17）

网关 `/v1/models` 发布的 Credit 系数（`credit` / `credit_history`，按厂商路由区分、随调价更新）与后端「成本价」计量（token 类型 × 当日目录价 × 厂商折扣）是**两套不同的计价规则**，同一份用量下数值本就不同。面板提供 `creditBasis` 口径开关（默认 `server`；「设置 → Credit 统计口径」或 `config.js`）：

| 口径 | 公式 | 数据来源 |
|------|------|----------|
| `gateway` 网关系数 | Σ 逐日（Tokens × 当日生效的网关 Credit 系数）÷ 1,000,000；按「厂商 × 模型」路由取系数 | 系数：每次刷新拉 `/v1/models` 的 `credit_history`（`[from, 下一条 from)`，调价自动分段）；用量：`by-model.routes` / `daily-credit`、`hourly-credit` 的 `groups` 按（厂商, 模型）的 Tokens 拆分 |
| `server` 成本价 | Σ 逐日（未命中×输入价 + 命中×缓存价 + 输出×输出价）× 厂商折扣 | 后端 `CATALOG_PRICES` × `discount.json`，随 `by-model.credit` / `daily[].credit` / 逐日逐时接口下发 |

- **实时性**：系数不在面板里硬编码——每次刷新都重新拉 `/v1/models`，网关侧更新系数、新增模型、调价（`credit_history`）在下一次刷新即生效；用量侧的新模型只要网关目录有系数（按 `厂商前缀/模型` 或裸模型 ID 匹配）就会自动计价。
- **归属规则**：`routeEntry(model, provider)` 依次匹配「`厂商前缀/模型` 精确路由」→ 目录里的裸模型条目（系数与厂商无关）→ 唯一后缀匹配；都找不到则该用量计入告警（不猜）。厂商名到前缀的映射见 `PROVIDER_PREFIX`（火山 volcengine / 智谱 zhipu / 百炼 dashscope / 腾讯 tencent / 百度 baidu / 月之暗面 moonshot）。
- **降级**：某 厂商×模型 在目录里没有自己的路由时，若该模型只有唯一可用路由则按它计入并标「近似」（悬停列出 `模型（厂商）→ 路由`）；旧后端 `by-model` 没有 `routes` 时，整行按 `by-provider` 主力厂商归属，多路由模型的归属标「近似」；完全没有厂商信息且多路由 → 计入告警列候选路由。趋势 / 分时 / 每日历史 / 限额进度条与 KPI 同口径（每日历史账本按口径分开存储：`.gateway` 后缀）。
- **明细表**：网关系数口径下没有成本分项，仅显示 Credit 合计列（表头「Credit（网关系数）」、单位 `Tokens × 系数`），CSV 仍导出成本分项并列名标注；成本价口径保持四列分项。
- **对照**：Credit 卡副行并列另一口径的合计（切口径只改主数字，不改变采集的数据）。

## 8. 修订记录

- 2026-12-17：新增 7.2 Credit 统计口径开关——`creditBasis` = `gateway`（网关系数：每次刷新同步 `/v1/models` 系数与 `credit_history` 调价历史，用量按 `by-model.routes` / `daily-credit·hourly-credit` 的 `groups` 逐（厂商, 模型）路由精确计价）或 `server`（成本价，原口径）。后端 `by-model` 新增 `routes` 逐厂商逐日拆分，`daily-credit` / `hourly-credit` 每桶新增 `groups`；服务端成本价计量也改为按 `routes` 逐厂商归属（修复同一模型多厂商时整模型套用最大流量厂商折扣的偏差）。

- 2026-11-28：新增 7.1「Credit 数据质量」约定并落地——缺计量数据的模型不再静默少算（Credit 卡告警子行 + 进度条备注）；裸模型 ID 自动唯一匹配目录路由，多路由歧义列出候选并支持 `creditOverrides` 本地指定；by-model 取数失败时 Credit 卡 / 月进度条明示，不再停在「…」或假显 0；`credit_history` 解析加固；`/v1/models` 晚于 by-model 返回时补算明细表。
- 2026-11-10：新增「每日 Credit 折线」——并入每日用量趋势图，口径为本月 1 日至今；后端 `by-model.daily[].credit` 下发服务端逐日分段结果，面板复用 `byModelMonth` 聚合，不新增请求。趋势窗口超出本月或当日无生效价目时断线，不补 0、不回退旧系数（仅旧后端/旧缓存才走系数回退）。
- 2026-10-15：进度条口径由「已用 ÷ 匀速基准（满格 = 当天应花到的额度）」改为「已用 ÷ 月限额（满格 = 月限额）+ 匀速基准竖线」，并新增「月底预估」主句。原因：原实现满格含义与「额度消耗条」的直觉不一致，轨道无刻度、无基准标记，备注里唯一一个百分比既不是额度消耗比例、也没有说明参照物，使用者无法判断它想表达什么。同时把轨道底色由蓝色（易与"已用"填色混淆、且与图表系列色重号）改为中性灰，并把闪烁告警收敛到「已超月限额」（原实现任何超前匀速都闪烁，月初极易误报）。
