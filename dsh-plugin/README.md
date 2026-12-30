# BlueRegion Usage · DSH 插件

把本仓库的用量看板（[`panel/`](../panel/)）接进 DeepSeek Harness（下称 DSH）的 Web GUI：
左侧栏多一个**用量看板**入口，点开就在主列里打开完整的看板 —— 引导配置、设置抽屉、
今日 / 本周 / 本月切换、KPI 卡片、Credit 限额与消耗速度、趋势 / 分时 / 模型 / 供应商图表、
可用模型侧栏、可排序明细表与 CSV 导出，全部照原样可用。

> 只想用看板、不用 DSH？直接双击 [`panel/index.html`](../panel/index.html) 即可，不需要装任何东西。

---

## 目录

- [它做了什么](#它做了什么)
- [一份看板，两种用法](#一份看板两种用法)
- [目录结构](#目录结构)
- [环境要求](#环境要求)
- [安装](#安装)
- [首次使用](#首次使用)
- [API Key 落盘与清除](#api-key-落盘与清除)
- [与独立页面的差异](#与独立页面的差异)
- [构建与更新](#构建与更新)
- [卸载](#卸载)
- [排错](#排错)
- [安全说明](#安全说明)
- [许可与致谢](#许可与致谢)

---

## 它做了什么

| 位置 | 表现 |
| --- | --- |
| 左侧栏面板列表 | 新增**用量看板**入口（图标 + 名称，随界面语言本地化） |
| 主列 | 打开该入口时渲染看板；切到会话再切回来，看板状态（计时器、缓存、图表）保留 |
| 插件页 | 该组合包有标题、描述、图标，可启停、可卸载 |

看板整体挂在一个 **shadow root** 里，因此它的样式不会泄漏到 DSH，DSH 的全局样式也不会打乱看板布局；
看板自己的浅色 / 深色 / 自动主题仍然独立生效，其中「自动」跟随的正是 DSH 当前主题。

## 一份看板，两种用法

看板的业务代码（HTML / CSS / 原生 JS、接口调用、图表、表格、限额计算）**只有一份**，
就在仓库根的 `panel/`。本插件不复制它：

```text
panel/                      ← 看板源码（唯一事实源，双击 index.html 可独立运行）
   │  build.js 读取（不复制、不改写业务逻辑）
   ▼
dsh-plugin/build/client.js  ← 构建产物（不入库）：把看板塞进 shadow root、接上 DSH 主题与配置持久化
```

- 改看板（样式、图表、文案、接口）→ 只改 `panel/`，然后重新进入 DSH 用量看板，按小红点提示点开设置，再点**重新编译并更新看板**；
- 改插件外壳（挂载位置、宿主路由、主题桥、构建时的文案替换）→ 只改 `dsh-plugin/`。

在 DSH 里不用再手动跑构建：每次从左侧栏进入**用量看板**时，插件会只读检查当前代码仓是否有新版本。
如果有，看板右上角**设置**按钮会出现小红点；点开设置**不会自动编译或更新**，只提示有新版本，并把
小红点移到设置抽屉里的**重新编译并更新看板**按钮上。点该按钮后才重新编译，源码有变化时由 DSH 的
Client HMR 热替换看板并自动回到设置抽屉；源码没变时不会重写产物，也不会触发重载。

构建时插件只对看板做三件必须做的事（见 [`build.js`](build.js) 顶部注释）：
取出页面 body、把页面级 CSS 选择器改写成 shadow 宿主选择器、把几句只属于插件语境的文案换掉。
文案替换是**精确匹配 + 数量校验**的：共享看板一旦改了这几句原文，构建会直接失败并告诉你改哪一条，
不会悄悄留下过时的说法。

> **改面板文案要同步更新 `build.js`**：`TEXT_REPLACEMENTS` 与面板文案强耦合，不是可选优化。
> 改 `panel/index.html` 里被替换的那几句原文时，必须同时更新 [`build.js`](build.js) 的 `find` / `replace` / `expected`；
> 否则 `node build.js` 会直接失败（这是有意设计，避免插件里残留过时文案）。

## 目录结构

```text
dsh-plugin/
├── package.json           # 包名、exports、DSH 组合包清单（dsh.bundle / dsh.client）
├── cordis.patch.yml       # 往 profile 里插入插件行 blue-region-usage
├── index.js               # Host 半区：配置读写路由 /blue-region-usage/config、重新编译路由 /blue-region-usage/rebuild
├── src/
│   └── client.template.js # 浏览器半区的模板（挂载 / 主题桥 / 配置持久化 / 侧栏图标）
├── build.js               # 由 ../panel 生成 build/client.js
├── build/
│   └── client.js          # 构建产物（git 忽略），插件运行时加载它，安装前必须先生成
├── locale/
│   ├── zh.json            # 插件页显示的标题与描述（中文）
│   └── en.json
├── icon.svg               # 插件页图标 / 侧栏图标
├── THIRD_PARTY_NOTICES.md
└── README.md              # 本文件
```

## 环境要求

- **DSH 桌面端**（带 Web GUI 与插件管理页）。插件页需要 Host 管理着 profile。
- 不需要单独安装 Node：`build.js` 只用 Node 标准库，DSH 桌面端自带运行时（命令见[安装](#安装)）。
- 网关地址与个人 API Key（火山引擎 AI 网关），且网关**允许浏览器跨域**（`Access-Control-Allow-Origin`）；
  看板是纯浏览器端取数，和独立页面是同一套架构。
- 能访问 ECharts 的公共 CDN（jsDelivr，失败回退 unpkg）。CDN 不可达时**图表区域不可用，其余数据照常显示**，
  面板顶部会出现一条提示。

## 安装

插件是一个 DSH **组合包（bundle）**，安装 = 把它加进当前 profile 并启用。

> ⚠️ **安装前必须先构建**：插件管理界面只负责「安装 + 启用」，**不会**替你执行构建；而客户端产物
> `build/client.js` 不入库（`.gitignore` 已忽略 `dsh-plugin/build/`）。跳过构建直接安装，插件会显示
> 已安装/已启用，但**左侧栏不会出现「用量看板」入口**，界面也不会给出明显报错。

### 第 0 步：在仓库里构建（必做）

构建脚本只用 Node 标准库，**不需要 `npm install`**。本机没装 Node 也没关系——DSH 桌面端自带 Node
运行时，直接用它跑即可。

```powershell
cd D:\Projects\BlueRegionUsage\dsh-plugin

# 情况 A：系统里装了 Node（node 在 PATH 中）
node build.js

# 情况 B：本机没有 Node —— 用 DSH 自带的运行时
#   路径按你机器上实际的 runtime 目录调整，通常就是下面这个
& "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" build.js
```

两种方式都要看到 `build/client.js written: <字节数> bytes`（内容已是最新时显示
`build/client.js up to date: <字节数> bytes (not rewritten)`）才算成功。每次重新克隆仓库、切换分支或用
`git clean` 清理过工作区之后，`build/` 都会消失，安装前重新跑一次即可；安装后看板源码更新可直接用下文
「小红点提示与手动重新编译」。

### 方式一：插件管理界面（推荐，桌面端）

前提：`dsh-plugin/build/client.js` 已按第 0 步生成。安装界面只写 profile 依赖与组合包条目。

1. 左侧栏打开**插件**页面；
2. 点页头的**添加插件**（右侧独立箭头是**选择添加插件方式**）；
3. 选**安装第三方插件**；
4. 在包名输入框里填**本目录的绝对路径**：

   ```text
   D:\Projects\BlueRegionUsage\dsh-plugin
   ```

   （把这段路径换成你机器上仓库的实际位置；该输入框同时接受 npm 包名、Git 地址、压缩包和本地绝对路径。）
5. 点**安装**，等对话框跑完；
6. 安装完成时点**立即启用**（没点的话，之后在该组合包页面上把开关打开）；
7. 刷新页面（或新开一个会话）。

> 安装成功后，profile 里会多出一条指向本目录的依赖（`"@local/blue-region-usage": "link:<本目录>"`），
> 组合包列表里也会多出 `@local/blue-region-usage`。这些由 DSH 自动写入，**不要手工改 profile**。
> 因为是 `link:` 指向本目录，**请不要移动或删除 `dsh-plugin/`**，否则插件会失效。

### 方式二：命令行

同样需要先完成第 0 步（`link:` 安装不会触发任何构建脚本）。

DSH Desktop 通常不在 PATH 里带 `dsh` 命令；如果你单独装了 CLI：

```powershell
# 直接指向本地目录（profile 以 link: 记录，改源码后刷新即可）
dsh plugin add "D:\Projects\BlueRegionUsage\dsh-plugin"

# 或者先打包再安装（会复制一份，之后改源码要重新打包安装）
cd D:\Projects\BlueRegionUsage\dsh-plugin
pnpm pack
dsh plugin add ./local-blue-region-usage-1.1.0.tgz
```

spec 的具体写法以 `dsh plugin --help` 为准；`--profile <名字>` 要放在 `plugin` 与 `add` 之间。
CLI 若只接受包名或 tarball，用上面第二种写法（`pnpm pack` 后再装）即可。

### 方式三：让当前会话的 Agent 安装

在 DSH 会话里直接说「把 `D:\Projects\BlueRegionUsage\dsh-plugin` 作为插件装上」，
Agent 会用插件管理能力安装这个本地目录并启用。这条路径和方式一效果相同。

### 安装后怎么确认

- 左侧栏出现**用量看板**入口，点开能看到看板（首次是引导表单）；
- **插件**页面里的 `@local/blue-region-usage` 有标题「BlueRegion 用量看板」、描述和图标；
- 展开该组合包能看到插件行 `blue-region-usage`，开关为开启。

## 首次使用

1. 左侧栏点**用量看板**；
2. 填**网关地址**与**API Key**，按需填每日 / 每周 / 每月 Credit 限额，点**测试连接**；
3. 连通后按提示保存配置；之后从面板内的**设置**抽屉随时修改。

**配置存在哪：**

- DSH 配置目录：`%USERPROFILE%\.dsh\plugin-data\blue-region-usage.config.json`
  （设置了 `DSH_HOME` 时是 `$DSH_HOME\plugin-data\blue-region-usage.config.json`）——这是主要副本，重启不丢；
- 浏览器 `localStorage`：同一份配置的镜像，键名以 `blueregion-usage.` 开头。

DSH 桌面端每次启动用的是操作系统分配的随机回环端口，`localStorage` 的 origin 会变，
所以插件把配置同时写进 DSH 配置目录，页面打开时再读回来 —— 这就是 Host 半区 `index.js`
里那条 `/blue-region-usage/config` 路由存在的理由。写入需要本次激活生成、只注入给你自己页面的令牌；
没有令牌的同源回环请求只能读非敏感字段（不含 API Key），且不能写入。

## API Key 落盘与清除

### 具体路径与内容

- **DSH 配置目录（主副本）**：`%USERPROFILE%\.dsh\plugin-data\blue-region-usage.config.json`
  - 设置了非空 `DSH_HOME` 时：`%DSH_HOME%\plugin-data\blue-region-usage.config.json`；
  - Linux / macOS：`${DSH_HOME:-$HOME/.dsh}/plugin-data/blue-region-usage.config.json`。
- 文件是 UTF-8 JSON，保存 `gatewayBaseUrl`、`apiKey`、`trendDays`、`theme`、`numberStyle`
  以及每日 / 每周 / 每月 Credit 限额。`saveLocal(cfg)` 在插件里会调用 `window.__BRU_PERSIST__(cfg)`，
  由 Host 半区把配置**合并**后原子写入上述文件；因此 API Key 也在里面。
- **明文**：API Key 以**明文 JSON** 落盘，没有加密、哈希或混淆；任何能读取该文件的账户 / 进程都能读到 Key。
- **浏览器 `localStorage`（镜像）**：同一份配置（同样含明文 API Key）还会写入浏览器
  `localStorage` 的 `blueregion-usage.config.v1` 键，只属于当前页面 origin。
  DSH 每次启动换随机回环端口，端口不同就是不同 origin，所以跨重启以 DSH 配置文件为准；
  `localStorage` 只是当前 origin 的镜像，旧 origin 的副本不会随端口变化自动消失。

### 文件权限

- **Linux / macOS**：Host 写文件时把临时文件创建为 `mode 0o600`（仅属主可读写），
  再原子重命名到目标路径；实际权限还受目录权限 / umask 影响，但插件不会主动放开给同机其他用户。
- **Windows**：Node.js 的 `mode` 不会把 `0o600` 转成「仅当前用户可读」的 NTFS 权限；
  文件继承 `%USERPROFILE%\.dsh\plugin-data` 目录的 ACL，典型为**当前用户、`SYSTEM`、`Administrators`**可读。
  插件没有额外收紧 ACL，也没有加密。共享 Windows 账户或有管理员权限的他人仍可能读到 Key。
- 浏览器 `localStorage` 的访问权限由浏览器配置目录保护；能读取该浏览器配置文件的人可能看到其中的明文。

### 如何清除

- **面板内「设置 → 清除」**：确认后 `C.clearLocal()` 会
  1. 从当前 origin 的 `localStorage` 删除 `blueregion-usage.config.v1`；
  2. 调用 `window.__BRU_PERSIST__(null)` → `POST /blue-region-usage/config` 发送 `{"config":null}`
     → Host 执行 `rm(path, { force: true })` 删除上述 DSH 配置文件。

  在 DSH 里清除成功后面板回到引导页（需要重新填写）；若 Host 路由不可用导致删除失败，
  面板会红字提示，此时文件可能仍在，请按下面的路径手动删除。
  注意：这一步只清**当前 origin** 的 `localStorage`，不会清掉 DSH 以前随机端口留下的旧 origin 副本。
- **手动删除配置文件（Windows PowerShell）**：

  ```powershell
  # 未设置 DSH_HOME（默认 ~/.dsh）
  Remove-Item "$env:USERPROFILE\.dsh\plugin-data\blue-region-usage.config.json" -Force -ErrorAction SilentlyContinue
  # 设置了 DSH_HOME
  Remove-Item "$env:DSH_HOME\plugin-data\blue-region-usage.config.json" -Force -ErrorAction SilentlyContinue
  ```

  Linux / macOS：

  ```sh
  rm -f "${DSH_HOME:-$HOME/.dsh}/plugin-data/blue-region-usage.config.json"
  ```

  手动删文件不会清浏览器 `localStorage`；反过来，只点面板清除也可能因删除失败或旧 origin 副本而留有残留，
  彻底清理时两者都要处理。
- **卸载插件**：插件页的「卸载」只移除 profile 依赖与组合包条目，**不会**删除
  `plugin-data` 下的配置文件和浏览器 `localStorage`。建议先「设置 → 清除」再卸载；
  已卸载或删除失败时，按上面的路径手动删文件，并在浏览器里清除站点数据。
- **换机**：旧机器按上面清（DSH 配置文件 + 浏览器 `localStorage` / 站点数据）；新机器默认没有这份配置，
  需要重新填写。若拷贝了整个用户目录、`DSH_HOME` 或浏览器 profile，旧配置会一并带过去，需先清理。
- **共享电脑**：不要在共享账户上保存 API Key；若已保存，离开前执行「设置 → 清除」，
  确认上述 JSON 文件不存在，再清理浏览器里 `127.0.0.1` / `localhost`（所有端口）以及独立页面（`file://`）的站点数据。
  DSH 随机端口留下的旧 origin 的 `localStorage` 不会被当前页面的「清除」按钮删掉，
  需在浏览器设置里按站点清除（覆盖所有端口），或清除整个浏览器配置目录。

## 与独立页面的差异

只有这几处不同，都是「在 DSH 里应该这样说 / 这样做」：

| 项目 | 独立页面 | DSH 插件 |
| --- | --- | --- |
| 配置保存在哪 | 浏览器 `localStorage`（或 `panel/config.js`） | DSH 配置目录，并镜像到 `localStorage`（不打包 `config.js`，避免凭证随插件分发） |
| 主题「自动」 | 跟随操作系统配色 | 跟随 DSH 当前主题（DSH 里改浅色 / 深色，看板同步） |
| 页面高度 | 浏览器视口 `100vh` | 实测面板高度，面板在主列内滚动，表头吸顶仍正确 |
| http:// 安全提示 | 提醒改用 `https://` 或 `file://` | 桌面端固定走回环 http，回环地址不再提示；非回环地址仍提示 |
| 提示文案 | 「保存到浏览器」「编辑 config.js」 | 「保存到本设备（DSH 配置目录）」 |

其余行为完全一致：同一套接口、同一套缓存、同样的 15 秒刷新冷却、同样的 CSV 导出。

合并前回归记录见 [docs/dsh-plugin-merge-regression.md](../docs/dsh-plugin-merge-regression.md)。

## 构建与更新

`build/client.js` 是构建产物，**不要手改**，也**不入库**（`.gitignore` 已忽略 `dsh-plugin/build/`）。
**插件运行时加载的是 `build/client.js`，不是 `panel/` 源码**；首次安装或清理过 `build/` 后需要先手动构建：

```powershell
cd D:\Projects\BlueRegionUsage\dsh-plugin
node build.js
```

> 没有把 `node` 放进 PATH？用 DSH 自带的运行时：
> `& "C:\Users\<你>\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" build.js`
> （路径按你机器上实际的 runtime 目录调整。）

构建成功会打印 `build/client.js written: <字节数> bytes` 和套用的文案替换条数；内容未变化时
不会改写文件（mtime 保持不变），并打印 `up to date ... (not rewritten)`，避免无意义的 HMR 重载。

### 小红点提示与手动重新编译（DSH 独有）

插件安装并启用后，不需要再为了看板源码改动去命令行执行 `build.js`：

1. 在 DSH 左侧栏点**用量看板**进入看板（每次进入都会检查一次）；
2. 如果当前代码仓有新版本，看板右上角**设置**按钮上会出现小红点；
3. 点开**设置**：不会自动编译，只会提示「检测到看板源码有新版本，点击下方「重新编译并更新看板」更新。」，
   同时把小红点移到设置抽屉内的**重新编译并更新看板**按钮上；
4. 确认要更新时，点**重新编译并更新看板**。

检查更新是只读的 `GET /blue-region-usage/rebuild`：Host 调 `buildPanel({ write: false })` 比较当前源码与
`build/client.js`，**不会写入产物、不会更新 mtime、不会触发 HMR**。点**重新编译并更新看板**才会发送
`POST /blue-region-usage/rebuild`，由 Host 读取当前代码仓的 `panel/`、`dsh-plugin/src/client.template.js`
和 `build.js`，按最新源码生成 `build/client.js`。

- **点重新编译且源码有变化**：产物通过同目录临时文件 + rename 原子替换；DSH 的 Client HMR 检测到产物变化后热替换
  看板，插件自动回到用量看板并重新打开设置抽屉，提示「已按最新源码重新编译并更新看板。」
- **点重新编译但源码没有变化**：`buildPanel()` 发现生成内容与现有 `client.js` 完全一致时直接跳过写入，
  不更新 mtime，因此不会触发 HMR；设置抽屉提示「看板已是最新版本，无需重新编译。」
- **检查或构建失败**：例如 `panel/index.html` 的文案变化没有同步更新 `build.js` 的 `TEXT_REPLACEMENTS`，
  检查更新时小红点仍会出现并提示预检查失败原因；点重新编译会显示构建失败原因，不会写入半成品；修好后可重试。
- **源码没有变化**：看板不会出现小红点；点开设置也不会显示更新提示。
- **只在进入看板时检查**：不轮询；如果停留在看板期间修改了源码，离开后重新从左侧栏进入用量看板即可触发检查。
- 点**重新编译并更新看板**时，会暂存尚未保存的设置字段并在热更新后的抽屉里恢复，
  不会因为重新编译而丢掉刚编辑的 API Key、限额或主题等草稿（正式保存仍需点**保存到本设备**）。
- 这个能力**只在 DSH 插件里**：`panel/` 的 HTML/CSS/JS 保持原样，独立页面不受影响。设置抽屉顶部被
  DSH 标题栏遮住的问题也只在插件注入的 Shadow DOM 样式中修正（抽屉与遮罩的 top 读取 DSH 的
  `--dsh-frame-chrome-top` / `--dsh-frame-top-clearance`），不修改 `panel/`。
- 重新编译只更新**客户端产物** `build/client.js`。如果改动的是 Host 半区 `index.js`、`package.json`
  或 `cordis.patch.yml`，仍需重启 DSH（或让插件管理重新组合/启用一次）；从旧版本升级到本功能后，
  也需要先重启一次 DSH，让新的 Host 更新检查/重新编译路由生效；之后看板更新只需按小红点提示操作。

安全边界：`GET` 只做只读版本检查，`POST` 才重新编译；两者都要求本次激活的页面令牌，或已由 DSH 认证的
owner Peer + 同源回环请求；不接受任何路径或命令参数，只运行插件自带的 `build.js`，因此不能借它执行任意命令。

> **改面板文案要同步更新 `build.js`**：`TEXT_REPLACEMENTS` 对共享看板文案做精确匹配 + 数量校验（`expected`）。
> 改了这些原文后如果不同步更新 `TEXT_REPLACEMENTS` 的 `find` / `replace` / `expected`，`node build.js` 会失败并指出找不到哪一条。
> 同理，`build.js` 的 CSS 替换表依赖 `panel/css/style.css` 的选择器和声明，改样式时也要同步更新。

不同改动的生效方式：

| 改了 | 怎么生效 |
| --- | --- |
| `panel/**`（看板，含文案） | 重新进入 DSH 用量看板，设置按钮出现小红点后点开设置，再点**重新编译并更新看板**；若改了文案/选择器，先同步更新 `build.js` 的 `TEXT_REPLACEMENTS` / CSS 替换表，否则会提示预检查/构建失败 |
| `dsh-plugin/src/client.template.js` | 重新进入 DSH 用量看板，按小红点提示点**重新编译并更新看板**；也可手动 `node build.js` |
| `dsh-plugin/build.js` | 下一次检查到版本差异后，点**重新编译并更新看板**按新的构建逻辑重新编译；也可手动 `node build.js` |
| `icon.svg`、`locale/*.json` | 不用构建；若宿主未刷新显示，刷新页面或重启 DSH |
| `dsh-plugin/index.js`（Host 半区） | 重启 DSH（刷新页面不够，Host 模块在启动时加载） |
| `dsh-plugin/package.json`、`cordis.patch.yml` | 重启 DSH；必要时在插件页重新启用 |

## 卸载

1. **插件**页面 → `@local/blue-region-usage` → **卸载**（确认后 profile 依赖与组合包条目一并移除）；
2. 想彻底清掉凭证：删掉 `%USERPROFILE%\.dsh\plugin-data\blue-region-usage.config.json`，
   并在浏览器里清除该站点的 `localStorage`（键名前缀 `blueregion-usage.`）。

## 排错

| 现象 | 处理 |
| --- | --- |
| `node build.js` 报「面板文案已变化，找不到预期文本」或「样式表中找不到预期选择器」 | 共享看板改了那几句文案 / 选择器。按报错里的原文更新 `dsh-plugin/build.js` 的 `TEXT_REPLACEMENTS` 或 CSS 替换表；确实不再需要时删掉对应条目 |
| `node build.js` 报「读不到共享看板源码」 | 构建必须在仓库内进行：`dsh-plugin/` 依赖同级目录 `../panel`。把 `dsh-plugin` 单独拷出去就跑不了构建，安装前请先在仓库内构建出 `build/client.js` |
| 插件页显示已安装/已启用，但左侧栏没有**用量看板** | 多半是没构建：确认 `dsh-plugin/build/client.js` 存在；不存在就在仓库内 `cd dsh-plugin; node build.js`，然后刷新页面（必要时完全退出并重启 DSH） |
| 左侧栏没有**用量看板**（已确认 `build/client.js` 存在） | 确认组合包与插件行都开着；刷新页面或新开会话；装/改过 `index.js` 后需要重启 DSH |
| 面板一直显示加载 | 打开浏览器开发者工具看 `[blue-region-usage]` 开头的报错；多半是 Host 半区未激活 |
| 图表空白，其余数据正常 | ECharts CDN 被拦或不可达；换网络或用能访问 jsDelivr / unpkg 的环境 |
| 连接测试报 CORS | 网关要为 DSH 页面的来源放行 `Access-Control-Allow-Origin` |
| 连接测试报 401 | API Key 无效或过期；在面板**设置**里重新填写 |
| 重启 DSH 后要重新填网关 | 说明配置没写进 DSH 配置目录（Host 半区未生效或目录不可写）；看该配置文件是否存在、是否可写 |

## 安全说明

- API Key 以**明文**保存在本机 DSH 配置目录（受你的用户账户权限保护）与浏览器 `localStorage` 中；
  共享电脑上不要勾选保存，或事后按上面的卸载步骤清除。
- 插件**不打包** `panel/config.js`，避免凭证随插件目录分发。
- `/blue-region-usage/config` 路由：读敏感字段必须带本次激活的页面令牌；无令牌时只允许同源回环 **GET**，
  且响应里剔除 API Key，写操作一律需要令牌。DSH 页面本身用 `http://` 回环地址时，API Key 明文只在
  本机回环接口上传输。
- 看板直接调用你填写的网关地址（`/v1/models`、`/v1/usage/*`），除该网关与 ECharts CDN 外没有其他外部请求。

## 许可与致谢

- 本插件与看板同属本仓库，随仓库根的 [`LICENSE`](../LICENSE)（Apache License 2.0）授权。
- 看板原始项目：<https://gitcode.com/solcao/BlueRegionUsage>，感谢上游作者与贡献者。
- 图表库 ECharts 从公共 CDN 加载，详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
