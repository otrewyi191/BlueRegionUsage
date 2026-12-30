# BlueRegion Usage · Docker 版

[Docker Hub](https://hub.docker.com/r/otrewyi191/blue-region-usage) · [自动构建](https://github.com/otrewyi191/BlueRegionUsage/actions/workflows/docker.yml) · [上游项目](https://gitcode.com/solcao/BlueRegionUsage)

这个版本在 [solcao/BlueRegionUsage 的 4546dc23 快照](https://gitcode.com/solcao/BlueRegionUsage/commit/4546dc2307ff04f61d846da17f0ef93968ebc358) 上增加了只读查询服务。容器只需要一个环境变量 `API_KEY`。用量按北京时间的今日、本周、本月统计。Credit 是估算值，最终消耗以网关账单为准。

## 直接运行镜像

在终端里安全设置 `API_KEY`，然后运行下方命令。请使用该 BlueRegion 网关签发的个人 Key，值中不加 `Bearer`。不要把真实 Key 写进命令历史、仓库或 GitHub Actions。

**PowerShell 7**

```powershell
$env:API_KEY = Read-Host 'BlueRegion API Key' -MaskInput
```

**Bash**

```bash
read -rsp 'BlueRegion API Key: ' API_KEY && export API_KEY
```

**启动容器**

```sh
docker run -d --name blue-region-usage --restart unless-stopped --read-only --cap-drop ALL -p 127.0.0.1:8787:8787 -e API_KEY otrewyi191/blue-region-usage:latest
```

打开 [本机看板](http://127.0.0.1:8787/)。容器创建后可清除终端里的环境变量。Docker 管理员仍能查看容器环境。换 Key 或升级镜像时先拉取所需版本，再用新环境重新创建容器。需要固定版本时可使用 `sha-<完整提交 SHA>`。

## 从源码运行

- Windows 安装 Node.js 24 或更新版本后，双击 `Start.cmd`。优先使用环境变量或项目根目录的 `.env`。未配置时按提示输入 Key，输入不回显且不会写入文件。启动时只检查今日汇总，其他周期请在看板切换。关窗即停止服务。
- 其他平台在已设置 `API_KEY` 的终端运行 `node server.mjs`。也可在项目根目录复制 `.env.example` 为 `.env`，填写后执行 `node --env-file=.env server.mjs`。本地文件以明文保存，注意限制访问。
- 已安装 Docker Compose 时，在项目根目录执行 `docker compose up -d --build`。它读取当前环境或 `.env`，默认只发布本机端口。执行 `docker compose down` 可停止。
- 不用真实 Key 体验面板时，安装 Python 3 和 Node.js 后运行 `node scripts/demo.mjs`，打开 [演示地址](http://127.0.0.1:18787/)。演示数据来自上游模拟服务。

### 网关与访问边界

默认目标为上游插件的 `https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com`。请求只会发到启动时指定的网关。可选的 `GATEWAY_BASE_URL` 必须是可信的 HTTPS 地址，且支持 BlueRegion 的 `/v1/usage/*` 协议。普通 OpenAI 兼容地址未必支持。请勿向不可信网关发送 Key。

浏览器仅访问本站，由服务端为 9 个只读接口附加鉴权头。服务不记录请求体和密钥，不跟随重定向。用量快照保留在服务进程和页面内存中，偏好和限额保存在浏览器。镜像内置 [Apache ECharts 5.5.0](https://github.com/apache/echarts/tree/5.5.0)，相关许可和声明在 `vendor/`。

**看板没有独立登录。能访问它的人可以查看个人用量和模型目录。** 保留回环绑定。如需远程访问，请先在反向代理上配置 HTTPS 和身份验证，并把访问域名（不带协议和端口）传入 `PUBLIC_HOST`，保留原始 Host。域名校验不代替身份验证。容器内监听 8787，Compose 的 `PORT` 只改变宿主机端口。

- `GET /healthz` 仅检查服务是否运行，不向网关发请求。服务端版的 `upstreamTimeoutMs` 为 35000，浏览器等待 40 秒。若看到旧值或缺少该字段，请更新并重启正在运行的进程或容器。
- 网关地址可带或不带 `/v1`。若收到 504，提示文字会区分连接超时、本地代理等待超时和上游网关返回 504。后者需要等待上游恢复，请避免连续刷新。双击 `Start.cmd` 后，即使用量查询失败也请保持窗口开启，否则浏览器无法继续连接本机服务。
- `GET /v1/usage/summary?window=today` 用于核实真实访问。401 时检查 Key，403 时检查网关限制，429 时稍后重试。

### 上游返回 502、503 或 504 时

看板按批次加载，每批最多同时发起两项用量查询。服务会合并相同的在途请求，普通查询可以复用 90 秒内的成功结果。点击刷新会为支持的接口传递 `fresh=1`。健康检查中的 `cacheSeconds` 应为 90。

上游暂时失败时，服务可返回北京时间当日、同一查询最近 30 分钟内的成功记录。看板标明失败状态和缓存时间，接口返回 `warning: "data_stale"` 和 `proxy_cache`。重启将清空服务缓存。首次查询没有历史数据时，汇总可按同周期模型或供应商明细合计，不显示环比。今日的长趋势查询遇到 502 或 503 会改查近 7 天并标注范围。仍无法获取的图表会提示失败，缺失用量不会计作零。

趋势或分时接口失败时，看板会检查同周期模型的逐日明细和 Credit 接口的 Token 分组。能还原每日输入输出时按模型合计，仅有分组时只画分组 Token 总量。两种情况下都不补造请求数。

## 自动测试和镜像发布

推送到 `main` 后，[工作流](.github/workflows/docker.yml) 运行前后端测试、模拟网关联调和容器启动测试。通过后发布 Linux amd64 和 arm64 镜像，并更新 `latest` 和提交标签。拉取请求只运行测试。可在 Actions 手动重跑。自动发布不会替换已运行的容器。

发布账号为 `otrewyi191`，仓库 Actions Secret `DOCKERHUB_TOKEN` 需要 Docker Hub 的读写令牌。构建和发布都不使用 LLM Key。自行派生时请同步修改工作流中的仓库判断、账号和镜像名。

---

# 上游说明 · 独立 HTML 和插件

以下保留原项目的独立使用方式。直接打开 HTML 会使用原版浏览器端凭据配置，与上面的服务端模式分开。

面向 LLM API 网关最终用户的**轻量级个人运营小系统**：用户只需持有自己的 API Key，即可查询个人 Token 用量、趋势、模型分布等数据，并通过一个零构建的静态 HTML 面板可视化呈现。

整套方案**不新增任何基础设施**——复用 API 网关 + 函数服务 + 监控数据链路即可跑通。另有 [opencode 用量追踪插件](opencode-plugin/) 与 [Orca 插件](orca-plugin/) 可把用量查询带进编码现场，[DSH 插件](dsh-plugin/) 可把看板挂进 DeepSeek Harness 的左侧栏。

## 快速开始

1. 下载或克隆本仓库；
2. **双击打开 [`panel/index.html`](panel/index.html)——这就是看板入口**，纯静态页面，无需构建、无需启动任何服务；
3. 首次打开会进入引导视图，填入你的**网关地址**（`gatewayBaseUrl`）和**个人 API Key**，勾选「记住配置」即进入看板；
   - 也可以预先复制 `panel/config.example.js` 为 `panel/config.js` 并填写同样两项，之后双击 `index.html` 直达看板；
   - `panel/config.js` 含你的私有凭证，已被 `.gitignore` 忽略，请勿提交或截图分享。

> 提示：通过 `http://` 打开页面时 API Key 会以明文随请求传输，建议使用 `file://` 直接双击或 `https://` 托管访问。

## 为什么做这个项目

OpenAI、Anthropic 等大厂的用量查询均要求管理级 Key（Admin Key），普通推理 Key 无法查询自己的用量。"**用自己的 API Key 查自己的用量**"是 OpenRouter、LiteLLM、new-api 等网关验证过的标杆能力，也是个人开发者最朴素的需求。本项目把这套能力以最小成本落地，并开源给生态伙伴共同完善。

## 总体架构

```
用户浏览器（静态 HTML 面板，config.js 配置自己的 API Key）
   │  Authorization: Bearer <用户自己的 API Key>
   ▼
API 网关（独立路由，key-auth 认证 + 限流，鉴权通过后注入消费者 ID）
   ▼  仅携带消费者 ID，用户凭证不离开网关鉴权层
函数服务 Webserver 函数
   ▼  Prometheus HTTP API（Instant Query，平台内部服务间授权，无需凭证）
托管 Prometheus（网关访问日志聚合后的用量指标）
```

- **身份即凭证，凭证止于网关**：网关 key-auth 校验通过后，将消费者 ID 注入请求传给函数；函数仅以消费者 ID 作为指标查询的 consumer 过滤值，用户天然只能查到自己的数据。用户 API Key 全程不进入函数服务——对函数而言，这只是一次普通的网关调用。
- **全链路零凭证流转**：函数查询监控数据源走云平台内部服务间授权（VeFaaS ↔ VMP），无需配置、传递任何访问凭证，也没有凭证可能泄露。
- 当前实现基于火山引擎（VeFaaS 函数服务 + APIG 网关 + VMP 托管 Prometheus），思路可平移到任意"网关 + 函数 + Prometheus 兼容数据源"的组合。

## 目录结构

```text
functions/
├── ops/             # /v1/usage/* 个人用量查询 API（summary / daily / daily-credit / hourly / hourly-credit / by-model / by-provider / performance）
│   ├── vefaas_ops.py
│   ├── discount.example.json   # 厂商折扣模板（复制为 discount.json 随部署包注入，严禁提交）
│   └── run.sh
└── models/          # /v1/models 模型目录函数（与具体目录耦合，gitignore，需自建；可选，缺失时面板自动降级）
panel/               # 零构建静态可视化面板（原生 JS + ECharts CDN）
├── index.html       # ★ 看板入口：双击打开即用（引导视图 + 面板视图）
├── config.js        # 用户私有配置（gitignore，由 config.example.js 复制而来）
├── config.example.js
├── css/  js/
opencode-plugin/     # OpenCode 编辑器用量追踪插件（命令 / 工具 / TUI 侧栏）
dsh-plugin/          # DSH 插件（bundle）：把 panel/ 挂进 DeepSeek Harness 左侧栏，看板代码不复制
orca-plugin/         # Orca 用量追踪插件（右侧栏面板 / 状态栏 / 限额通知 / 命令）
docs/                # 设计文档（Credit 计量与限额等）
deploy/              # 部署辅助脚本
```

## 面板功能

- 今日 / 本周 / 本月（UTC+8 日历对齐）三周期切换，KPI 环比徽章（较昨日 / 上周 / 上月）
- Credit 用量：服务端按日分段计量——Σ 逐日[（未命中×输入价 + 命中×缓存价 + 输出×输出价）× 厂商折扣]，单价单位 Credit/百万 tokens，跨价格变更自动分段；随 by-model 行级下发，价目缺失时自动降级（旧后端系数回退或 `--`）
- Credit 统计口径可切换（「设置 → Credit 统计口径」或 `config.js` 的 `creditBasis`）：
  - **成本价**（默认 `server`）：上面的服务端计量口径（token 类型 × 当日目录价 × 厂商折扣），随用量接口下发；
  - **网关系数**（`gateway`）：Σ 逐日（Tokens × 当日生效的网关 Credit 系数）÷ 百万，系数取自网关 `/v1/models`（每次刷新同步，`credit_history` 按生效日分段）；同一模型各厂商系数不同，用量按「**厂商 × 模型**」归属到目录路由（如 火山 × glm-5.4 → `volcengine/glm-5.4`），归属来自 `by-model.data[*].routes` / `daily-credit` `groups` 的厂商拆分
  - 两种口径并存：卡片副行并列另一口径的合计；厂商拆分缺失（旧后端）时按当前窗口主力厂商推测并在界面标「厂商归属为近似」，不静默套路由
- 输入 Tokens 按 OpenAI 规范拆分：缓存未命中 / 缓存命中 / 输出分别展示
- Credit 限额提醒：可配置每日 / 每周 / 每月限额（config.js 或页面内「配置限额」），Credit 卡显示离限额差额（未超绿 / 超出红）；「本月 Credit 消耗速度」卡片以满格 = 月限额的进度条 + 匀速基准竖线（月限额 ÷ 当月天数 × 第几天）对比实际消耗，并给出按当前日均速度外推的月底用量预估，预估超限橙色、已超月限额橙色闪烁（设计见 docs/credit-quota-design.md）
- 每日 Credit 历史：用配置的每日限额对照最近用量，或按月份回看已保存在本浏览器的记录。优先显示网关逐日计量；旧网关的分摊估算、缺价的模型、当天最后一次采样及时间都在图中标出。历史按网关和账号隔离。
- 每日趋势、今日分时、模型分布、供应商分布图表，密集标签自动抽稀防重叠；每日趋势图叠加**与横轴同范围的逐日 Credit 折线**（`/v1/usage/daily-credit`，含跨月日期；右侧独立副轴，tooltip 显示两位小数），今日分时图叠加**逐时 Credit 折线**（`/v1/usage/hourly-credit`，同一组小时桶）
- 模型明细表：Tokens / Credit 两组四列对齐展示（输入未命中 / 缓存命中 / 输出 / 合计，分组底色区分），列排序 + CSV 导出（同结构，模型名称列之后紧跟模型 ID 列）；网关系数口径下没有成本分项，表格只显示 Credit 合计列（表头标明口径，CSV 保留成本分项并标注列名）
- 可用模型侧栏：贴页面最左侧、可展开 / 收起到侧边的三列纵向列表（模型 / Credit 系数 / 生效日期，默认按价格从低到高），展收侧栏时**中间内容位置与宽度保持不变**（不跟随跳动、图表不重排）；排序直接点列头（三态循环，三列互斥；生效日期列首次点击默认倒序：不排序 → 倒序 → 正序，模型 / Credit 系数列为不排序 → 正序 → 倒序）；**模型列头右侧紧挨着本地模糊搜索框**（按模型名 / ID / 归属方过滤，纯前端不发请求，支持空格分词与子序列匹配，Esc 或 ✕ 清空）；生效日期单独成列（当前生效系数区间起点，缺失显示 `--`，按日期排序时缺失值恒排末尾），并按距今时长分四级：**7 日内深绿加粗带淡绿底、7–30 天深绿带淡绿底、30–90 天深绿无底、超过 90 天灰色无底**；系数色阶青绿 = 便宜 → 橙红 = 贵；排序与展开状态记入 localStorage
- Credit 数据质量提示：有用量但拿不到计量数据（目录价/折扣/旧系数均缺失）的模型、本月用量取数失败，都会在 Credit 卡 / 进度条上明示，不再静默少算或显示成 0（见 docs/credit-quota-design.md 7.1）
- Credit 系数本地覆盖（网关系数口径）：用量按厂商精确归属到 `'厂商/模型'` 路由取系数；规范不匹配或旧后端无厂商拆分时，可在 `config.js` 的 `creditOverrides` 里按 `模型 ID → 路由 ID / 系数` 指定（如 `'glm-5.3': 'volcengine/glm-5.3'`），未命中系数或归属不了的用量计入告警并列候选路由
- 刷新：手动按钮 / 快捷键 R（服务端 15s 冷却）；页头刷新按钮右侧的下拉可选「仅手动刷新 / 每 30 分钟 / 每 1 小时 / 每 4 小时」（默认仅手动，页面在后台时暂停；档位刻意放疏，避免频繁请求触发网关限流）
- 浅色 / 深色 / 跟随系统主题，纯静态零构建

## 配套 /v1/models 端点（需自建）

面板除 `/v1/usage/*` 外还调用网关上现有的 `GET /v1/models`（OpenAI 兼容模型列表），用于连通性检测与模型目录展示。本项目使用的定制版与具体模型目录耦合，未包含在本仓库。如需完整体验，请自建返回如下形状的端点：

```json
{
  "object": "list",
  "consumer": "api-key-xxxxxxxx",
  "data": [
    {"id": "your-model", "name": "你的模型", "object": "model", "created": 1700000000, "owned_by": "you",
     "credit": 1.23,
     "credit_history": [{"from": "2026-08-01", "credit": 1.23}]}
  ]
}
```

- `consumer`：回显当前消费者 ID（网关在 key-auth 通过后注入身份头，函数回显即可）；
- `name`（可选）：模型展示名，面板「可用模型」栏**与明细表 / 模型分布图**统一显示它（缺失时回退 `id`）；明细表悬停仍可看真实 `id`，同名冲突（同一模型被不同厂商前缀拆成多行）时补 `（厂商）` 消歧；
- `object` / `created` / `owned_by`（可选）：OpenAI 兼容字段，展示在模型详情浮层里（`created` 为秒级时间戳，面板格式化为本地时间）；
- `credit` / `credit_history`（可选）：模型计量系数及其版本历史（区间语义 `[from, 下一条 from)`）。仅旧版计量链路回退用——新版 Credit 由 `/v1/usage/by-model` 行级 `credit` 字段直接下发，系数不再参与新面板计算。面板会把其**生效日期**（`credit_history` 中最后一条 `from <= 今天` 的记录）单独展示为一列并支持点列头排序。
- **其他自定义字段也会显示**：除上述字段外，接口返回的其他字段会在详情浮层「接口返回的其他字段」中整段按 JSON 输出（缩进 2 空格的结构化文本，等宽显示），标题右侧带「复制」按钮可一键复制整段；缩进后超过 60 行时回退成单行 JSON，单个字段序列化后超 400 字符的不展示。

**鼠标悬停在「可用模型」任意一行上即弹出详情浮层**（整行只有一个悬浮交互，名称区/系数区都算），展示该模型 /v1/models 返回的全部字段、当前系数与生效日、系数版本历史（当前区间高亮）；浮层可移入继续阅读与滚动，移出自动收起，Esc 亦可关闭。浮层内选中文字后浮层保持显示（可移开鼠标去复制，悬停其他行也不会重绘），选区清除且鼠标已移出后再收起。行内元素不再挂原生 `title` 提示，避免与浮层叠加成两套提示。

缺少 `consumer` / `credit` 字段时面板自动降级（用量查询不受影响，连通徽标降级为 `--`）。

## Credit 计量与价目

`/v1/usage/by-model` 每行携带服务端算好的 `credit`（窗口 Credit 用量，目录外/无折扣的模型为 `null`），`daily[]` 逐日明细还携带当日 `credit`（该日无生效价目/折扣为 `null`，旧后端无该字段）；`/v1/usage/daily-credit?days=N` 与 `/v1/usage/hourly-credit?hours=N` 分别提供与 `daily` / `hourly` 同范围的逐日、逐时 Credit（面板趋势/分时图主路径，旧后端缺失时回退/隐藏）。折后价 = **目录价 × 厂商折扣**，两段分离：

- **目录价（公开）**：按模型维度（与厂商无关，不同厂商同目录模型同价），内置于 `vefaas_ops.py` 的 `CATALOG_PRICES`，结构 `{"<目录模型>": [{"from": "YYYY-MM-DD", "input": x, "cached": y, "output": z}, ...]}`，生效日升序、区间语义 `[from, 下一条 from)`，单位 Credit / 百万 tokens（折扣前）；属公开信息，直接在代码中维护；
- **厂商折扣（商务敏感）**：按 `厂商 × 目录模型` 维度维护在 `discount.json`（唯一日常维护对象），结构 `{"<厂商>": {"<目录模型>": [{"from": "YYYY-MM-DD", "factor": 系数}, ...]}}`；厂商键为 VMP provider label（中文名），归属查询时从 VMP 天然获得；部署时复制 [`discount.example.json`](functions/ops/discount.example.json) 为 `functions/ops/discount.json` 并随函数部署包注入，该文件已被 `.gitignore` 锚定忽略，**严禁提交**；
- 模型 label 与目录键对应：精确命中，或 `厂商/` 前缀 + 目录键结尾（如 `volcengine/deepseek-v4.1-flash` → `deepseek-v4.1-flash`）；
- 折扣/折后单价不出服务端，面板只接收算好的 `credit` 数值；折扣表缺失或某模型无条目时对应行 `credit` 为 `null`（显示 `--`，不会静默按原价计量），其余功能不受影响。

### 网关系数口径（`creditBasis: 'gateway'`）的支撑字段

- `/v1/models` 的 `credit` / `credit_history` 是网关系数口径的**唯一系数来源**：面板每次刷新都重新拉取目录，按模型路由的 `credit_history`（`[from, 下一条 from)`）逐日取当日生效系数，故网关侧更新系数 / 新增模型后，面板下一次刷新即生效（无需发版）。
- `by-model` 每行新增 `routes`: `[{provider, req_tokens, rsp_tokens, cached_tokens, total_tokens, daily:[{date, req_tokens, rsp_tokens, cached_tokens, total_tokens}]}]`，是同一批 `sum by (model, provider)` 查询的**逐厂商逐日拆分**（Tokens 合计与行级一致），面板据此把用量精确归属到「厂商/模型」路由。`credit`（成本价）也改为按同一份 `routes` 逐厂商计量——同一模型多厂商时不再整体套用流量最大厂商的折扣。
- `daily-credit` / `hourly-credit` 每个时间桶新增 `groups`: `[{model, provider, tokens}]`（该桶的厂商×模型 Tokens 拆分），面板据此在网关系数口径下画逐日 / 逐时 Credit 折线（折线、KPI、明细、限额进度条同一口径）。
- 旧后端没有 `routes` / `groups` 时：网关系数口径只能按窗口主力厂商（`by-provider` 最大项）推测归属（多路由模型标为近似），逐日 / 逐时折线回退到 `/v1/usage/by-model` 的 `daily`（本月 1 日至今）。

## opencode 用量追踪插件

[opencode-plugin/](opencode-plugin/) 是配套的 OpenCode 编辑器插件，把用量查询带进编码现场：

- `/usage`、`/usage week`、`/usage month` 命令与 `bru_usage` 工具，回答内嵌 TUI 用量卡片（Tokens / Credit 限额进度）
- TUI 侧栏常驻区块 + 定时快照，Credit 达限额时主动播报提醒（快照 diff 去重，不重复刷屏）
- Credit 优先直读服务端新口径，旧后端自动回退目录系数估算（与面板同源三级降级逻辑）

安装与配置见 [opencode-plugin/README.md](opencode-plugin/README.md)。

## DSH 插件

[dsh-plugin/](dsh-plugin/) 是配套的 DeepSeek Harness（DSH）插件（bundle），把同一个看板挂进 DSH 的 Web GUI：

- 左侧栏新增**用量看板**入口，主列渲染隔离在 Shadow DOM 里的完整看板（引导、设置抽屉、周期切换、KPI、图表、明细表与 CSV 导出全部保留）；
- **看板代码只有一份**：插件构建时直接读取 `panel/` 的 HTML/CSS/JS，只做 Shadow DOM 挂载所需的改编（选择器改写、height 实测、按插件语境替换几句文案），不存在第二份看板源码；
- **DSH 独有小红点提示**：每次进入用量看板会只读检查当前代码仓是否有新版本；有更新时**设置**按钮出现小红点，点开设置只提示新版本并把红点移到**重新编译并更新看板**按钮，不会自动编译；点该按钮才重新编译并由 DSH Client HMR 热更新；
- DSH 桌面端每次启动都换随机回环端口，`localStorage` 的 origin 不稳定，因此插件把网关地址与 API Key 持久化到 `$DSH_HOME/plugin-data/blue-region-usage.config.json` 并在面板打开时读回；
- 主题「自动」跟随 DSH 当前主题；看板样式不会影响 DSH，DSH 主题也不会打乱看板。

> **安装前必须先构建**：客户端产物 `dsh-plugin/build/client.js` 不入库（`.gitignore` 忽略 `dsh-plugin/build/`），
> 先在仓库里执行 `cd dsh-plugin && node build.js`（**没装 Node 也可**，用 DSH 自带运行时，命令见插件 README），
> 再到 DSH 插件页安装/启用。不构建直接安装会显示已装但**左侧栏没有「用量看板」入口**。重新克隆或清理过工作区后要重新构建。
> 安装并启用后，看板源码的日常更新不用再手动构建：重新进入用量看板，若有新版本会看到设置按钮上的小红点，
> 点开设置后按提示点**重新编译并更新看板**即可热更新（Host 半区 `index.js` 的改动仍需重启 DSH；
> 从旧版本升级到该功能也需先重启一次）。

安装、构建与排错见 [dsh-plugin/README.md](dsh-plugin/README.md)。

## Orca 用量追踪插件

[orca-plugin/](orca-plugin/) 是配套的 [Orca](https://orca.dev) 插件（`trusted-worker`，位于本仓库 `orca-plugin/` 子目录），把用量查询带进 Orca 工作流：

- **右侧栏面板**：**今日 / 本周 / 本月**用量切换（KPI：总 Tokens / 输入未命中 / 缓存命中 / 输出 / 请求数 / 缓存命中率，及模型用量明细）、日 / 周 / 月三档 Credit 限额进度条，面板内可填写 API Key 与限额
- **状态栏**：常驻显示 `蓝区 <今日 Credit> [ / 日限额 ] C`，按三档限额最高占比变色
- **命令面板**：`BlueRegion Usage：查询用量报告` 输出完整文本报告（含本月用量；点击状态栏同样触发）
- **限额通知**：任一档达 80% 弹提醒、100% 弹告警（同级 30 分钟节流）
- **本地持久缓存**：面板打开 / worker 启动只读上次快照、不访问网关；首次使用 / 换 Key 才自动拉取一次；底部显示最后刷新时间
- **省流容错**：KPI 由 `by-model` 行汇总（不调用 `summary`）；模型目录缓存 30 分钟，三窗口按顺序拉取且周 / 月分别至少缓存 15 / 30 分钟；上游 VMP 429 不重试并回退上次缓存
- 个人 Key 存 Orca 加密密钥，限额 / 网关 / 刷新间隔走 Orca 插件设置；与 opencode 插件共用 `~/.config/bru-usage/config.json` 与环境变量

安装、配置、权限与开发测试说明见 [orca-plugin/README.md](orca-plugin/README.md)。

## Roadmap

- [x] `/v1/usage/*` 个人用量查询函数（已实现并上线运行，内置 mock 模式可无依赖本地开发）
- [x] `panel/` 零构建静态可视化面板（已实现，与 usage API 联调通过）
- [x] opencode 用量追踪插件（已合并，Credit 新/旧口径双适配）
- [x] `dsh-plugin/` DSH 插件（复用 `panel/`，只做宿主适配，不复制看板代码）
- [x] orca 用量追踪插件（右侧栏面板 / 状态栏 / 限额通知，见 `orca-plugin/`）
- [ ] `/v1/quota`、`/v1/announcements` 等更多个人运营接口
- [ ] 其他网关 / 函数平台 / Prometheus 兼容数据源的适配

## 部署前提

1. 支持 Webserver 模式的函数服务（本示例使用火山引擎 VeFaaS）：函数以 `python3 vefaas_*.py` 启动，监听 `VEFAAS_PORT` 环境变量指定的端口；
2. API 网关：为函数配置路由转发，用量类接口需绑定 key-auth 类认证插件与限流插件；
3. Prometheus 兼容数据源：存有带 `consumer` 标签的用量指标（本方案指标由网关访问日志经日志服务定时 SQL 聚合写入）；函数到数据源采用云平台内部服务间授权（如火山 VeFaaS ↔ VMP），无需配置访问凭证。

函数默认将同一时间点的多指标合并为单条 PromQL，并对 VMP 查询做进程内限速、429 退避与短期原始结果复用，避免一次面板刷新放大成数百次查询。每次 VMP 查询还有总截止时间（默认 7.5s），超过后快速失败并回退最近缓存，避免慢查询把函数拖到 30s 超时。端点缓存默认开启 stale-while-revalidate（过期但仍在 stale 窗口内时立即返回旧数据并后台单飞刷新）和有界准入（饱和时快速返回 503/旧缓存），避免并发继续堆积。若工作区的查询限流更严格，可通过 `VMP_MAX_QPS`、`VMP_MAX_CONCURRENCY`、`VMP_MAX_ATTEMPTS`、`VMP_CALL_DEADLINE_SEC`、`VMP_QUERY_WAIT_SEC`、`VEFAAS_OPS_MAX_INFLIGHT`、`VEFAAS_OPS_SWR` 与 `VMP_QUERY_CACHE_TTL` 调整。

## 安全约定

- 本仓库**不包含、也不接受**任何真实凭证（API Key、AK/SK、域名、实例 ID）。方案本身运行时也不依赖任何凭证配置：用户凭证止于网关鉴权层，函数到数据源走平台内部服务间授权。
- `panel/config.js`（用户私有配置）已在 `.gitignore` 中忽略，请勿强制提交。
- 提交前建议运行 `gitleaks` 等工具自查。

## 贡献者致谢

感谢以下社区贡献者（按 PR 合入时间序）：

- **zhangquanhui_k** —— Credit 限额提醒与月消耗 pacing 进度条（日 / 周 / 月限额配置、日均分摊累计进度对比，PR #1）
- **leewang** —— 本月 Credit 消耗速度进度条重设计（满格 = 月限额 + 匀速基准线 + 月底用量外推，PR #3）
- **喵小决** —— opencode 用量追踪插件（`/usage` 命令、`bru_usage` 工具、TUI 侧栏与限额播报，PR #2）
- **ozvale（吴志文）** —— 可用模型侧栏改造与展示增强（贴左可收起的列表 + 列头三态排序，PR #7；模型名称展示、系数生效日、列头本地模糊搜索、整行悬浮详情、主体区名称统一与展收不位移，PR #9；生效日期独立成列、按距今时长分级着色、排序首次点击默认倒序与自适应列宽，PR #32）

## 参与贡献

欢迎生态伙伴一起完善：更多个人运营接口、面板体验优化、其他网关/函数平台的适配。请通过 Issue 交流想法、PR 提交代码。

## License

[Apache-2.0](LICENSE)
