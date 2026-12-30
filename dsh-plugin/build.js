/**
 * 从工作区的共享看板源码生成 build/client.js。
 *
 * 看板只有一份源码：仓库根目录的 `panel/`（双击 `index.html` 即可独立使用）。
 * 本插件不复制它，构建时直接读取 `../panel`，只做 shadow DOM 挂载所必需的改编：
 *
 *   1. 取出页面 body 的内容并去掉 <script> 标签；
 *   2. 把页面级样式选择器改写成 shadow root 宿主选择器，并把 100vh 换成实测面板高度；
 *   3. 把只属于插件的少量界面文案替换成 DSH 语境（独立页面仍是浏览器语境）；
 *   4. 把三份产物填进 `src/client.template.js`。
 *
 * 产物写入 `build/client.js`（构建目录不入库，见仓库根 .gitignore）；
 * 插件运行时加载的就是它，路径由 package.json 的 `exports["./client"]` 指定。
 *
 * 用法：node build.js
 * 也供 Host 半区（index.js）动态导入：buildPanel() 返回本次构建结果，
 * 内容未变化时不会改写 client.js，避免 DSH 误判为一次代码更新而重载面板。
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const panelDir = join(root, '..', 'panel')
const outDir = join(root, 'build')
const outFile = join(outDir, 'client.js')

/**
 * 读取共享看板里的文件。
 * @param {string} path - 相对 `panel/` 的路径。
 * @returns {string} 文件内容。
 */
function read(path) {
  try {
    return readFileSync(join(panelDir, path), 'utf8')
  } catch (error) {
    throw new Error(`读不到共享看板源码 ${join(panelDir, path)}：请从仓库内构建（dsh-plugin/ 依赖 ../panel）`, { cause: error })
  }
}

// ---- 只属于插件的界面文案 ----
// 同一份看板既要能双击独立打开（浏览器语境），又要在插件里说 DSH 语境的话，
// 差别只有这几句；一旦共享看板改了这些原文，构建会直接失败并指出是哪一条，
// 避免插件里悄悄留着过时的说法。
const TEXT_REPLACEMENTS = [
  {
    // 插件里页面固定由 DSH 自己的回环 http 地址提供，提示语改成建议用 https 访问 DSH
    find: '建议改用 https:// 或 file:// 打开',
    replace: '建议改用 https:// 访问 DSH',
    expected: 1,
  },
  {
    // 插件不带 panel/config.js，配置由引导表单和「设置」抽屉写入 DSH 配置目录
    find: '<p class="onboard-tip">也可直接编辑 config.js 后刷新本页</p>',
    replace: '<p class="onboard-tip">配置保存在当前设备（DSH 配置目录），可在面板内「设置」中修改</p>',
    expected: 1,
  },
  {
    // 「自动」在插件里跟随 DSH 主题，而不是操作系统的配色（见宿主主题桥）
    find: '跟随系统',
    replace: '跟随 DSH 主题',
    expected: 2,
  },
  {
    // 保存动作写进 DSH 配置目录，不只是浏览器 localStorage
    find: '>保存到浏览器</button>',
    replace: '>保存到本设备</button>',
    expected: 1,
  },
  {
    find: '<p class="drawer-tip">保存到浏览器后优先级高于 config.js；config.js 含 API Key，请勿提交 git 或截图分享。</p>',
    replace: '<p class="drawer-tip">配置保存在当前设备（DSH 配置目录），请勿在共享电脑上保存 API Key。</p>',
    expected: 1,
  },
]

const CSS_REPLACEMENTS = [
  [/:root\s*\{/g, ':host {'],
  [/\[data-theme="dark"\]\s*\{/g, ':host([data-theme="dark"]) {'],
  [/\nbody\s*\{/g, '\n:host {'],
]

/** Read and adapt the current panel HTML. Must run per check so a cached module still sees edits. */
function readPanelHtml() {
  // ---- 1. 页面 DOM：保留 body 内容，去掉所有 script 标签 ----
  const html = read('index.html')
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
  if (!bodyMatch) throw new Error('panel/index.html 没有 body 元素')
  let panelHtml = bodyMatch[1]
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .trim()
  for (const { find, replace, expected } of TEXT_REPLACEMENTS) {
    const hits = panelHtml.split(find).length - 1
    if (hits !== expected) {
      throw new Error(
        `面板文案已变化，找不到预期文本（期望 ${expected} 处，实际 ${hits} 处）：${JSON.stringify(find)}\n` +
        '请更新 dsh-plugin/build.js 里的 TEXT_REPLACEMENTS，或确认该项替换仍然必要。',
      )
    }
    panelHtml = panelHtml.split(find).join(replace)
  }
  return { html, panelHtml }
}

/** Read and adapt the current panel stylesheet into shadow-root selectors. */
function readPanelCss() {
  // ---- 3. 样式表：把页面级选择器映射到 shadow 宿主 ----
  let panelCss = read('css/style.css')
  for (const [pattern, replacement] of CSS_REPLACEMENTS) {
    if (!new RegExp(pattern.source, pattern.flags.replace('g', '')).test(panelCss)) {
      throw new Error('样式表中找不到预期选择器：' + pattern)
    }
    panelCss = panelCss.replace(new RegExp(pattern.source, pattern.flags), replacement)
  }
  if (/:root\s*\{/.test(panelCss) || /\nbody\s*\{/.test(panelCss)) {
    throw new Error('改写后仍残留页面级样式选择器')
  }
  // 面板是主列里的滚动容器，不是页面 body：撑满高度的表面按实测面板高度取值，而不是窗口高度。
  for (const [pattern, replacement] of [
    ['min-height: 100vh;', 'min-height: var(--bru-panel-height, 100vh);'],
    ['max-height: calc(100vh - var(--panel-header-h, 0px) - 32px);',
      'max-height: calc(var(--bru-panel-height, 100vh) - var(--panel-header-h, 0px) - 32px);'],
  ]) {
    if (!panelCss.includes(pattern)) throw new Error('样式表中找不到预期声明：' + pattern)
    panelCss = panelCss.replace(pattern, replacement)
  }
  return [
    '/* Shadow-DOM 宿主：原页面的 body 变成面板宿主。 */',
    ':host { display: block; height: 100%; min-height: 0; }',
    panelCss,
    '/* 原生控件与滚动条跟随面板主题，而不是宿主文档。 */',
    ':host { color-scheme: light; }',
    ':host([data-theme="dark"]) { color-scheme: dark; }',
  ].join('\n')
}

/**
 * 按 panel/index.html 的脚本顺序找出需要嵌入看板的本地脚本。
 * 根目录的 panel/config.js 是独立页面自己的可选配置，插件有意不打包它；
 * js/config.js 是看板的默认配置，仍会正常嵌入。这样看板以后新增 js 文件
 * 也会自动进入 client.js，不再依赖这里手工维护一份清单。
 * @param {string} html - panel/index.html 的内容。
 * @returns {string[]} 相对 panel/ 的脚本路径，按页面加载顺序排列。
 */
function panelScriptPaths(html) {
  const paths = []
  const tagPattern = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi
  for (const match of html.matchAll(tagPattern)) {
    const raw = match[1].trim()
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(raw)) continue
    const file = raw.split(/[?#]/, 1)[0].replace(/^\.\//, '')
    if (!file || file === 'config.js' || file.split('/').includes('..')) continue
    paths.push(file)
  }
  if (!paths.includes('js/app.js')) throw new Error('panel/index.html 找不到本地看板脚本 js/app.js')
  return paths
}

/**
 * 生成当前源码对应的 client.js 内容。
 * @returns {{ template: string, panelHtml: string, panelCss: string, embeddedScripts: string, scriptFiles: string[] }}
 */
function compilePanel() {
  const { html, panelHtml } = readPanelHtml()
  const panelCss = readPanelCss()
  // ---- 4. 脚本：合成一个函数，其 `document` 参数是作用域化的门面 ----
  const scriptFiles = panelScriptPaths(html)
  const scriptBodies = scriptFiles.map(file => {
    let source = read(file)
    if (file === 'js/charts.js') {
      const guard = '    if (!el) return null;\n'
      if (source.split(guard).length !== 2) throw new Error('charts.js 的 init 守卫找不到（或不止一处）')
      source = source.replace(guard, guard + '    // 公共 CDN 上的 ECharts 没到位时，面板仍然渲染数据区域。\n    if (!window.echarts) return null;\n')
    }
    return [file, source]
  })
  const embeddedScripts = scriptBodies
    .map(([file, source]) => '/* ---------- ' + file + ' ---------- */\n' + source)
    .join('\n')

  // ---- 5. 填进客户端模板 ----
  let template = readFileSync(join(root, 'src', 'client.template.js'), 'utf8')
  const insert = (source, marker, value) => {
    if (!source.includes(marker)) throw new Error('客户端模板缺少占位符：' + marker)
    return source.replace(marker, () => value)
  }
  template = insert(template, '__PANEL_HTML_JSON__', JSON.stringify(panelHtml))
  template = insert(template, '__PANEL_CSS_JSON__', JSON.stringify(panelCss))
  template = insert(template, '/* __PANEL_SCRIPTS__ */', embeddedScripts)

  if (template.includes('__PANEL_')) throw new Error('客户端模板里还有未替换的占位符')
  return { template, panelHtml, panelCss, embeddedScripts, scriptFiles }
}

/**
 * 重新编译 build/client.js。内容与现有产物相同时不改写文件，也不更新 mtime，
 * 这样 DSH 的 Client HMR 不会因为一次无变化的“检查”而重载面板。
 * 写入采用同目录临时文件 + rename，避免 HMR 轮询读到写了一半的脚本。
 * @param {{ write?: boolean }} [options] - pass `write: false` to check for a
 *   newer version without touching the artifact (used by the Settings red dot).
 * @returns {{ changed: boolean, written: boolean, bytes: number, panelDir: string, outFile: string, scriptFiles: string[], replacements: number, htmlLength: number, cssLength: number, scriptLength: number, durationMs: number }}
 */
export function buildPanel(options = {}) {
  const write = options.write !== false
  const startedAt = Date.now()
  const compiled = compilePanel()
  const existing = (() => {
    try {
      return readFileSync(outFile, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return null
      throw error
    }
  })()
  const changed = existing !== compiled.template
  if (changed && write) {
    mkdirSync(outDir, { recursive: true })
    const temporary = join(outDir, `.client.js.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
    try {
      writeFileSync(temporary, compiled.template)
      renameSync(temporary, outFile)
    } catch (error) {
      try { rmSync(temporary, { force: true }) } catch { /* best-effort cleanup */ }
      throw error
    }
  }
  return {
    changed,
    written: changed && write,
    bytes: changed && write ? statSync(outFile).size : Buffer.byteLength(compiled.template),
    panelDir,
    outFile,
    scriptFiles: compiled.scriptFiles,
    replacements: TEXT_REPLACEMENTS.length,
    htmlLength: compiled.panelHtml.length,
    cssLength: compiled.panelCss.length,
    scriptLength: compiled.embeddedScripts.length,
    durationMs: Date.now() - startedAt,
  }
}

/** 判断是否作为命令行脚本直接运行（被 index.js 导入时不自动执行）。 */
function isDirectRun() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
  }
}

if (isDirectRun()) {
  try {
    const result = buildPanel()
    console.log(result.changed
      ? 'build/client.js written: ' + result.bytes + ' bytes'
      : 'build/client.js up to date: ' + result.bytes + ' bytes (not rewritten)')
    console.log('源目录:', result.panelDir)
    console.log('面板标记:', result.htmlLength, '字符；样式:', result.cssLength, '字符；脚本:', result.scriptLength, '字符')
    console.log('已嵌入脚本:', result.scriptFiles.join(', '))
    console.log('已套用 DSH 文案替换:', result.replacements, '条')
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

export { outFile, panelDir }
