# BlueRegion Usage for Orca

[BlueRegionUsage](../) 的 [Orca](https://orca.dev) 插件：在 Orca 右侧栏常驻显示你在**蓝区火山网关**的个人 LLM API 用量 KPI，并通过状态栏、命令面板与限额通知把用量带进日常工作流。

> 网关 baseUrl 已内置（usage ops API 仅部署于蓝区火山网关），通常**只需要关心个人 API Key 与限额**；
> 插件设置 / 环境变量仍可覆盖 baseUrl（用于 mock 联调等场景）。

## 功能

- **右侧栏面板「BlueRegion Usage」**
  - **今日 / 本周 / 本月**三窗口切换：KPI（总 Tokens、输入未命中 / 缓存命中 / 输出拆分、请求数、缓存命中率）与模型用量明细随窗口切换，本月即月度用量；三窗口 KPI 均由 `by-model` 行汇总，不再调用 `/v1/usage/summary`
  - 单个窗口查询失败时仅该窗口降级；若已有上次成功数据则显示缓存并提示失败原因，不影响今日用量与其余窗口
  - 日 / 周 / 月三档 Credit 限额进度条（<80% 绿 / ≥80% 黄 / ≥100% 红）
  - **本地持久缓存**：面板打开 / worker 启动只读 Orca 插件 storage 中的上次快照，不访问网关；首次使用 / 更换 Key 后才自动拉取一次；底部显示「最后刷新：YYYY-MM-DD HH:MM:SS」（缓存数据的真实时间）
  - 手动刷新（右上角刷新按钮，强制刷新今日数据；周 / 月仍受缓存 TTL 保护）+ 后台按 `refreshMinutes` 自动刷新并推送到已打开面板
  - 未配置 / 加载中 / 查询失败（含重试）/ 旧后端降级（Credit 显示 `--`）均有独立展示态
  - 面板内直接填写 API Key 与三档限额并保存
- **状态栏**：`蓝区 <今日 Credit> [ / 日限额 ] C`，根据三档限额中最高占比变色（绿 / 黄 / 红），悬停显示今日 / 本周 / 本月明细
- **命令面板**：`BlueRegion Usage：查询用量报告`（点击状态栏也会触发），返回纯文本用量报告（今日 KPI、三档 Credit 文本进度条、模型 Top3、本月用量汇总）
- **限额通知**：任意一档达到 80% 弹提醒、达到 100% 弹告警；同级告警 30 分钟节流（状态记在插件 storage 中）
- **个人配置**：API Key 存入 Orca 加密密钥（`secrets:own`）；限额 / 网关 / 刷新间隔走插件设置（`settings:own`，可在 设置 → 插件 → BlueRegion Usage 中修改）
- **与 opencode 插件共用配置**：自动读取 `~/.config/bru-usage/config.json` 与环境变量，已配置过 opencode 插件的用户开箱即用

## 安装

插件位于本仓库 `orca-plugin/` 子目录，`orca-plugin.json` 在插件根目录。

**本地目录（开发 / 未发布前）**：

```sh
orca plugin install ./BlueRegionUsage/orca-plugin
# 需要授权代码与能力时会以 exit code 3 退出，并列出授权清单与带 --approve <fingerprint> 的完整命令；
# 确认授权清单（trusted-worker 执行 + settings:own / secrets:own / storage:own / notifications:show）后重新执行
```

或使用开发模式（保存文件自动重载）：

```sh
orca plugin dev load ./BlueRegionUsage/orca-plugin
```

**发布到 Orca 插件目录后**：仓库根目录或 `source.path = "orca-plugin"` 的 catalog 条目即可被 `orca plugin install <publisher.bru-usage>` 安装；`orca plugin release-entry ./orca-plugin --json` 可打印粘贴进 `orca-catalog.json` 的 releases 条目。

第一次加载后：

1. 打开右侧栏的 **BlueRegion Usage** 面板（活动栏 `gauge` 图标）；
2. 未配置时会直接显示配置表单：填入个人 API Key 与可选的三档 Credit 限额，点「保存配置」；
3. 状态栏出现 `蓝区 <今日 Credit> C`，之后每 `refreshMinutes` 分钟自动刷新。

> 卸载：`orca plugin uninstall <plugin-key>`（本地目录为 `local.bru-usage`）；开发目录用 `orca plugin dev unload ./BlueRegionUsage/orca-plugin`。

## 配置

### 个人 API Key 来源（优先级从高到低）

| 来源 | 说明 |
|---|---|
| ① Orca 加密密钥 `apiKey` | 面板表单保存时写入（`secrets:own`）；若系统无可用密钥库，自动回退写入 `~/.config/bru-usage/config.json` |
| ② 环境变量 `BRU_API_KEY` | 临时覆盖、脚本化启动 |
| ③ `~/.config/bru-usage/config.json` 的 `apiKey` | 与 opencode 插件共用的个人配置文件（权限 0600） |
| ④ opencode.json 的网关同源 provider | 从当前工作目录向上 8 级及全局 `~/.config/opencode/opencode.json(c)` 查找 `options.baseURL` 与网关同源的 provider，复用其 `options.apiKey` |

### 限额、网关与刷新间隔（优先级从高到低）

| 字段 | 顺序（高 → 低） | 默认 |
|---|---|---|
| 日 / 周 / 月 Credit 限额 | Orca 插件设置 `dailyCreditLimit` / `weeklyCreditLimit` / `monthlyCreditLimit` > 环境变量 `BRU_DAILY_CREDIT_LIMIT` / `BRU_WEEKLY_CREDIT_LIMIT` / `BRU_MONTHLY_CREDIT_LIMIT` > `~/.config/bru-usage/config.json` | 不限额 |
| `baseUrl` | Orca 插件设置 `baseUrl` > `BRU_BASE_URL` / `BRU_GATEWAY_BASE_URL` > 内置蓝区火山网关 | 内置火山网关 |
| `refreshMinutes` | Orca 插件设置 `refreshMinutes` | 10（范围 1–120） |

- 限额填 `0` 或留空表示不限额。
- **低请求负载（规避上游 VMP 429）**：网关 `by-model?window=month` 内部会展开「天 × 3 指标」的 VMP 查询（约 90+ 条），`week` 约 26 条，`today` 约 8 条，`summary` 每次也要 8 条。因此插件：
  - 不调用 `/v1/usage/summary`，KPI 直接由 `by-model` 行汇总；
  - **快照缓存写入插件 storage**（`storage:own`）：保存每个窗口的真实数据时间与 Credit，按 `sha256(baseUrl + apiKey)` 前 16 位隔离不同网关 / Key；worker 或 Orca 重启后打开面板仍可直接读取上次数据；面板打开本身不会触发刷新；
  - `/v1/models`（模型目录 + consumer 身份）缓存 30 分钟；
  - 今日 / 本周 / 本月**按顺序逐个拉取**而不是并发轰炸，并做窗口级缓存：今日 TTL = min(`refreshMinutes`, 1 分钟)、本周 = max(`refreshMinutes`, 15 分钟)、本月 = max(`refreshMinutes`, 30 分钟)；手动刷新只强制刷新今日；
  - 任一窗口收到上游 VMP 429 后，本次刷新不再继续请求后续窗口，且 429 不重试；
  - 刷新失败但已有上次成功数据时返回缓存数据并标记 `stale`（面板提示缓存时间与失败原因），不会直接整块报错。
- 网关偶发 `500` / 超时会被自动重试一次（间隔 300ms）；仍失败则今日无缓存时整块错误，周 / 月失败仅对应窗口降级或回退缓存。

## Credit 计费说明

与面板及 opencode 插件口径一致：

- **新后端优先**：`/v1/usage/by-model` 行内 `credit` 字段（服务端按日生效目录价 × 厂商折扣计量），`credit: null` 表示该模型无价目/折扣，不回退旧系数（显示 `--`）；
- **旧后端回退**：行内无 `credit` 字段时，按 `/v1/models` 的 `credit` 与 `credit_history` 逐日分段估算；
- 两种口径都取不到时该模型不计入；三窗口 `by-model` 全部失败时对应 Credit 显示 `--`，KPI 仍正常展示。

## 开发与测试

```sh
cd orca-plugin
orca plugin types .                 # 刷新 .orca/types 类型（已 gitignore）
npx --yes -p typescript tsc -p .    # 类型检查
orca plugin test . --json           # 运行 *.test.ts(x)（node:test + orca/testing）
orca plugin check . --json          # 校验 + 在 5 个场景渲染 components 面板（ok / unconfigured / error / degraded / dark）
orca plugin validate . --json       # 校验 manifest
orca plugin inspect . --json        # 查看贡献点、授权清单与内容哈希
orca plugin dev watch . --check --json  # 加载到 Orca 开发插件并流式输出日志 / 重载 / check
```

测试覆盖（27 个用例）：

- `src/format.test.ts`：Credit 新旧口径与边界（行级 `credit: null` 不回退、daily 分段、空数据、失败请求）、限额进度与颜色、文本报告（含本月用量）；
- `src/worker.test.ts`：worker 三窗口 KPI 由 `by-model` 行汇总（不调用 `summary`）/ 窗口缓存 TTL 与手动强制刷新 / **cacheOnly 只读缓存与无缓存 needsRefresh** / **快照持久化并在 worker 重启后 cache-only 恢复** / 状态栏更新 / 保存配置与 `0 = 不限额` / 未配置指引 / 网关错误与 5xx 重试一次 / 今日失败不再请求周月 / 本月失败降级 / VMP 429 不重试并回退缓存 / 本周 429 提前停止不请求本月 / 返回载荷严格 JSON（无 undefined，含无 consumer 场景）/ 限额通知与命令报告（全部基于 `orca/testing` 的 `mockHost` + mock fetch，不访问真实网关）；
- `src/panel.test.tsx`：面板渲染与今日 / 本月窗口切换、打开时只读缓存且无缓存才自动拉取一次、手动刷新参数（`force: true, cacheOnly: false`）、最后刷新时间展示、后台 `bru.updated` 推送、未配置表单保存与校验、保留现有 Key 时留空保存不再携带 `undefined`、错误重试、降级态、429 缓存提示。

无需真实网关即可联调本地 mock 函数服务：

```sh
cd .. && VEFAAS_OPS_MOCK=1 VEFAAS_PORT=8899 python3 functions/ops/vefaas_ops.py
# 在面板「配置」中把网关地址改为 http://127.0.0.1:8899 并填入任意 Key（或在 Orca 设置里改 baseUrl）
```

## 结构

```text
orca-plugin.json        manifest（manifestVersion 2 / trusted-worker / Orca >= 1.4.248）
src/panel.tsx           components 右侧栏面板（无构建，Orca 直接转译 TSX）
src/worker.ts           worker：面板请求、状态栏轮询、限额通知、usage 命令
src/shared.ts           worker 侧配置解析、网关请求、快照组装、保存配置
src/format.ts           纯函数共享层（数据形状、Credit 计量、限额进度、格式化、报告）
src/protocol.ts         面板 <-> worker 请求/事件协议声明（declare module 'orca'）
src/node-shims.d.ts     worker 用到的 node:* 最小环境声明（无 @types/node 依赖）
src/fixtures.ts         测试与 check 场景共用的快照夹具
src/*.test.ts(x)        orca plugin test 用例
src/panel.check.ts      orca plugin check 场景
```

## 授权与权限

插件以 `trusted-worker` 运行（Orca 在独立 Node 进程中执行 `src/worker.ts`，以当前用户权限访问本机），需要批准的 capability：

| capability | 用途 |
|---|---|
| `settings:own` | 读写插件自己的设置（网关、限额、刷新间隔） |
| `secrets:own` | 将个人 API Key 存在 Orca 加密密钥中 |
| `storage:own` | 记录限额通知节流状态与面板持久化 |
| `notifications:show` | 限额 80% / 100% 时弹系统通知 |

不需要 `workspace:*`、`agent:*`、`terminal:*` 等权限，也不会读写项目文件（除兼容读取 `~/.config/bru-usage/config.json` 与 opencode 配置、以及密钥库不可用时回退写入个人配置外）。

## License

Apache-2.0
