# DSH 插件合并回归报告

- 日期：2026-12-23
- 分支：`main-1202`
- 合并提交：`11424e0`（Merge remote-tracking branch 'remote/main' into main-1202）
- 合入的远程提交：`remote/main` `55845b6`
- 被检视提交：`dd80300b` feat(dsh-plugin): 增加deepseek-harness插件
- 验证环境：Windows；Chrome 158.0.8127.108（headless）；Node v24.22.3（DSH 自带运行时）；Python 3.12.14（DSH 自带运行时）

## 结论

**通过。** 独立页面（`file://`）的引导、设置抽屉、保存、清除、主题切换行为保持不变；
DSH 插件的主题跟随、面板高度、暗色可读性以及配置保存 / 清除链路均正常。

说明：本次没有使用真实网关或真实 API Key，API 响应使用测试桩；
DSH 部分是在 Chrome 中加载实际构建产物 `dsh-plugin/build/client.js`，
接入模拟的 DSH 主题服务、槽位和 `/blue-region-usage/config` 路由进行验证，
没有操作用户正在使用的 DSH 桌面窗口。因此 DSH 结论覆盖主题桥、高度测量、
暗色 CSS、持久化 / 清除逻辑，不包含对真实 DSH 桌面窗口的视觉走查。

## 1. 冲突处理与兼容性

- [README.md](../README.md)：保留远程新增的 Orca 插件说明，同时保留 DSH 插件说明。
- [panel/js/app.js](../panel/js/app.js)：以远程新实现为基础合并，保留 DSH 适配：
  - 缓存字段取并集，保留远程新增的 `kpi` / `kpiPeriod` 与 DSH 的 `modelPeriod` / `providerPeriod`；
  - 手动刷新采用远程的 15 秒冷却、可打断旧批次实现；
  - 保存 / 清除同时兼容远程的“恢复 `config.js` / 默认配置”流程与 DSH 的 `__BRU_PERSIST__`；
  - 升级公告保留远程的 `try/catch` 存储保护与 DSH 的当前 origin 判定；
  - 周期按钮的 `aria-pressed` 状态在 `selectPeriod` 中同步更新。
- DSH 专属行为（回环 http 安全提示豁免、升级公告显示条件、401 预填、CORS 文案等）
  只在 `window.__BRU_PERSIST__` 存在时启用；独立页面走原有分支。
- 修复合并中发现的问题：DSH 清除配置后，`window.APP_CONFIG` 仍持有启动时的宿主快照，
  `C.load()` 会把刚删掉的 API Key 读回来。现在 [client.template.js](../dsh-plugin/src/client.template.js)
  保存原始基线 `__BRU_DSH_BASE_CONFIG__`，清除成功后恢复该基线，面板回到引导页；
  重新填写并保存可正常重建宿主配置。
- [panel/js/config.js](../panel/js/config.js)：保留远程新逻辑，同时保留
  `saveLocal` → `__BRU_PERSIST__(cfg)` 与 `clearLocal` → `__BRU_PERSIST__(null)` 的 DSH 镜像。

## 2. 检视意见逐项确认

### 2.1 API Key 落盘说明

[dsh-plugin/README.md](../dsh-plugin/README.md) 已新增「API Key 落盘与清除」章节，包含：

- 具体路径：`%USERPROFILE%\.dsh\plugin-data\blue-region-usage.config.json`，
  以及非空 `DSH_HOME`、Linux / macOS 下的路径；
- 文件为 UTF-8 JSON，API Key 为**明文**，没有加密、哈希或混淆；
- 浏览器 `localStorage` 的 `blueregion-usage.config.v1` 键也有明文镜像；
- 文件权限：POSIX 写临时文件时使用 `mode 0o600` 后原子重命名；
  Windows 上 Node 的 `mode` 不转为 NTFS ACL，文件继承 `plugin-data` 目录权限
  （典型为当前用户、`SYSTEM`、`Administrators` 可读），插件没有额外收紧 ACL 或加密；
- 清除方式：
  - 面板「设置 → 清除」：`C.clearLocal()` 删除当前 origin 的 localStorage，并调用
    `__BRU_PERSIST__(null)` → `POST /blue-region-usage/config` `{"config":null}`
    → Host `rm(path, { force: true })` 删除配置文件；
  - Windows PowerShell / POSIX 手动删除文件的命令；
  - 卸载插件不会删除配置文件与 localStorage，需先清除或手动删除；
  - 换机时旧机器 / 拷贝的 profile / `DSH_HOME` 的清理；
  - 共享电脑上 DSH 随机端口产生的旧 origin localStorage 副本不会被当前页面的清除按钮删除，
    需按站点清除所有端口或清理浏览器配置目录。

文档描述已与 [dsh-plugin/index.js](../dsh-plugin/index.js) 的 `writeConfig`（`mode: 0o600`、原子重命名）、
`rm(path, { force: true })` 及 [panel/js/config.js](../panel/js/config.js) 的实现核对。

### 2.2 面板更新必须重新构建

[dsh-plugin/README.md](../dsh-plugin/README.md) 的「构建与更新」章节已明确：

- 插件运行时加载的是 `build/client.js`，不是 `panel/` 源码；
- 面板更新后必须重新执行 `node build.js`，仅刷新页面不会生效；
- **「改面板文案要同步更新 build.js」**：`TEXT_REPLACEMENTS` 使用精确匹配 + `expected` 数量校验，
  改原文会导致构建失败；CSS 替换表同样依赖 `panel/css/style.css` 的选择器与声明。

实际构建结果：

```text
build/client.js written: 353103 bytes
已套用 DSH 文案替换: 5 条
```

`node --check dsh-plugin/src/client.template.js` 与 `node --check dsh-plugin/build/client.js` 均通过。
构建产物按 `.gitignore` 规则不入库。

### 2.3 合并前回归

#### 独立页面（Chrome，`file://` 打开 `panel/index.html`）

| 场景 | 验证内容 | 结果 |
| --- | --- | --- |
| 首次打开 | 进入引导视图；无 `config.js` / localStorage 时 URL、Key 为空 | 通过 |
| 引导 → 面板 | 测试连接成功后进入面板；确认保存后 localStorage 写入完整配置（含 Key） | 通过 |
| 设置抽屉 | 点击设置打开；URL / Key 从当前配置回填 | 通过 |
| 抽屉保存 | 规范化 URL 末尾斜杠；保存消息为「已保存到浏览器 localStorage」；数字风格写入；600ms 后抽屉自动关闭 | 通过 |
| 主题切换 | 深 / 浅色立即生效并写入 localStorage；刷新后恢复深色及按钮高亮 | 通过 |
| 自动主题 | 跟随系统 `prefers-color-scheme` 的浅色 / 深色变化 | 通过 |
| 清除 | 无 `config.js` 时清除后回到引导页；localStorage 键被删除；提示「已清除浏览器中保存的配置，请重新配置网关地址与 API Key」 | 通过 |

#### DSH 插件（Chrome 加载构建产物 + 模拟 DSH 宿主）

| 场景 | 验证内容 | 结果 |
| --- | --- | --- |
| 初始主题 | 面板配置为 `auto`，DSH 初始主题为 dark 时，宿主 `data-theme="dark"`，暗色 CSS 变量生效 | 通过 |
| 主题跟随 | DSH `theme/change` 在 dark / light 间切换，面板同步更新 | 通过 |
| 显式主题优先 | 面板手动选 light 后，DSH 切 dark 不覆盖；再选 auto 后跟随当前 DSH 主题 | 通过 |
| 面板高度 | 测试容器 720px 时，宿主实测 `clientHeight = 720`，`--bru-panel-height: 720px`（非 100vh） | 通过 |
| 暗色可读性 | KPI 标签 `rgb(148,163,184)` / 卡片背景 `rgb(17,24,39)`，对比度 **6.92:1**；标题对比度 **16.19:1** | 通过 |
| 保存 | 抽屉保存后 `POST /blue-region-usage/config` 合并写入宿主（保留 API Key / 网关）；消息「已保存到本设备（DSH 配置目录）」；localStorage 同步完整配置；抽屉随后关闭 | 通过 |
| 清除 | `POST {"config":null}` 后宿主配置为 null；localStorage 被删除；内存快照不复活旧 Key；面板回到引导页并显示重新配置提示 | 通过 |
| 清除后重新保存 | 引导页填写新 Key 并保存，宿主配置重建成功（新 Key + 网关），重新进入面板；auto 主题继续跟随 DSH dark | 通过 |

## 3. 自动化测试

### Node（DSH 自带 Node v24.22.3）

以下 7 个测试文件全部通过：

- `tests/credit-history.test.js`
- `tests/panel-api-reliability.test.js`
- `tests/panel-credit-basis.test.js`
- `tests/panel-period-consistency.test.js`
- `tests/panel-pr-a-enhancements.test.js`
- `tests/panel-pr1-fixes.test.js`
- `tests/panel-today-refresh-regression.test.js`

### Python（DSH 自带 Python 3.12.14）

`tests/test_ops_*.py` 共 36 项：

- 默认运行 35 项通过，1 项失败：
  `test_http_mock_cross_window_invalidation_and_fresh_bypass`
  的 mock server 在本机启动超过该用例写死的 10 秒等待，报
  `AssertionError: False is not true : Mock server did not become ready`。
- 单独诊断确认服务进程未退出，只是本机启动较慢；把该临时副本的等待时间放宽到 45 秒后，
  `test_ops_cache_consistency.py` 的 11 项全部通过（实际约 15 秒完成），其余 25 项此前已通过。
- 这是测试启动等待的环境因素，不是本次合并引入的功能失败。

### 其它检查

- `git diff --check` / `git diff --cached --check` 通过，无冲突标记或空白错误。
- `git merge-base --is-ancestor remote/main HEAD` 返回 0，远程 `main` 已完整合入。
- 合并提交后工作区干净；未推送到 `origin`。

## 4. 未覆盖项

- 未连接真实网关，未验证真实 `/v1/models`、`/v1/usage/*` 返回数据下的图表渲染与刷新时序；
  该部分由仓库原有 Node 回归测试与远程分支测试覆盖。
- 未在真实 DSH 桌面窗口中做视觉走查；DSH 结论来自实际 `build/client.js` 在 Chrome 中的运行结果。
- 临时测试脚本未纳入仓库；本报告记录的是本次实际执行结果与关键输出。
