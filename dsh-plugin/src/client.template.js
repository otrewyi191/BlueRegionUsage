/* global window, document, ResizeObserver, MutationObserver, requestAnimationFrame, setTimeout, clearTimeout, console */
/**
 * Browser half of the BlueRegion usage bundle.
 *
 * The shared BlueRegion Usage dashboard (repository `panel/`) is reused
 * verbatim: `build.js` reads those sources and embeds their markup,
 * stylesheet, and scripts into this module. The panel runs inside a shadow
 * root attached to the DSH main column so its global CSS cannot leak into the
 * host application, and its `document` lookups are redirected to that shadow
 * root. The panel element is created once and re-attached when the user
 * navigates back to it, so its timer, caches, and charts survive conversation
 * navigation.
 *
 * The section is also the DSH bridge for the panel: it reads and writes the
 * panel configuration through the Host route registered by `index.js`, so a
 * saved gateway and API key survive the Desktop web GUI's per-launch port.
 */
window.__ModuleLoader__.load({
  id: '@local/blue-region-usage',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'blue-region-usage'
    const LOCALE_NS = 'blueRegionUsage'
    const CONFIG_PATH = '/blue-region-usage/config'
    const REBUILD_PATH = '/blue-region-usage/rebuild'
    const CONFIG_STORAGE_KEY = 'blueregion-usage.config.v1'
    const REBUILD_INTENT_KEY = 'blueregion-usage.dsh.rebuild-settings'
    const PANEL_HTML = __PANEL_HTML_JSON__
    const PANEL_CSS = __PANEL_CSS_JSON__
    // DSH-only: the shared panel's fixed Settings drawer must start below the
    // host frame's title bar. The variables live on <html> in DSH and inherit
    // into the shadow root; on a plain page they are absent and resolve to 0.
    const DSH_PANEL_CSS = [
      ':host { --bru-dsh-frame-top: var(--dsh-frame-chrome-top, var(--dsh-frame-top-clearance, 0px)); }',
      '.drawer-mask { top: var(--bru-dsh-frame-top, 0px); }',
      '.drawer { top: var(--bru-dsh-frame-top, 0px); }',
      '#btn-settings, #dsh-rebuild-client { position: relative; }',
      '.dsh-update-dot { position:absolute; top:-3px; right:-3px; width:9px; height:9px; border-radius:50%; background:var(--danger, #e5484d); box-shadow:0 0 0 2px var(--card-bg, #fff); pointer-events:none; }',
    ].join('\n')
    const ECHARTS_SOURCES = [
      'https://cdn.jsdelivr.net/npm/echarts@5.5.0/dist/echarts.min.js',
      'https://unpkg.com/echarts@5.5.0/dist/echarts.min.js',
    ]
    const ECHARTS_TIMEOUT_MS = 7000
    const CONFIG_TIMEOUT_MS = 2500
    const REBUILD_TIMEOUT_MS = 30000
    const REBUILD_INTENT_TTL_MS = 30000
    const REBUILD_STATUS_TIMEOUT_MS = 5000

    /** One live panel: host element, shadow root, and the lazy start state. */
    let panel = null
    let echartsLoading = null
    let rebuildInFlight = null
    /** Set while the new panel programmatically re-opens Settings after a rebuild. */
    let suppressSettingsRebuild = false
    /** Last configuration known to be stored in the profile; partial saves merge into it. */
    let persistedConfig = null
    /** Translate function bound in apply; the panel is created after activation. */
    let translate = text => text

    /**
     * Run the original panel scripts with their `document` bound to a scoped
     * view of the shadow root, so all getElementById/querySelector calls stay
     * inside the panel.
     * @param {Document} document - scoped document-like object.
     */
    function runPanelScripts(document) {
/* __PANEL_SCRIPTS__ */
    }

    /**
     * Build a document-like facade over the panel's shadow root.
     * @param {ShadowRoot} shadow - panel shadow root.
     * @param {HTMLElement} host - shadow host (stands in for documentElement).
     * @param {HTMLElement} mount - content wrapper (stands in for body).
     * @returns {object} document-like facade.
     */
    function createScopedDocument(shadow, host, mount) {
      const real = window.document
      const query = selector => shadow.querySelector(selector)
      return {
        getElementById: id => (shadow.getElementById ? shadow.getElementById(id) : query('#' + id)),
        querySelector: query,
        querySelectorAll: selector => shadow.querySelectorAll(selector),
        createElement: tagName => real.createElement(tagName),
        createElementNS: (namespace, qualifiedName) => real.createElementNS(namespace, qualifiedName),
        get documentElement() { return host },
        get body() { return mount },
        get activeElement() { return shadow.activeElement || host },
        get readyState() { return 'complete' },
        addEventListener: (type, listener, options) => { host.addEventListener(type, listener, options) },
        removeEventListener: (type, listener, options) => { host.removeEventListener(type, listener, options) },
      }
    }

    /** @returns {string | null} the per-activation Host route token, when present. */
    function hostToken() {
      const token = window.__DSH_BRU_TOKEN__
      return typeof token === 'string' && token.length > 0 ? token : null
    }

    /**
     * Read the panel configuration this browser stored for the current origin.
     * @returns {object | null} stored configuration, if any.
     */
    function readBrowserConfig() {
      try {
        const raw = window.localStorage.getItem(CONFIG_STORAGE_KEY)
        const parsed = raw ? JSON.parse(raw) : null
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
      } catch {
        return null
      }
    }

    /**
     * Read the configuration persisted in the DSH profile.
     * @returns {Promise<object | null>} persisted configuration, or null.
     */
    function loadPersistedConfig() {
      const token = hostToken()
      const headers = token === null ? {} : { 'x-bru-token': token }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), CONFIG_TIMEOUT_MS)
      return fetch(CONFIG_PATH, {
        headers,
        cache: 'no-store',
        signal: controller.signal,
      })
        .then(response => (response.ok ? response.json() : null))
        .then(body => (body !== null && typeof body === 'object' && body.config !== null
          && typeof body.config === 'object' && !Array.isArray(body.config)) ? body.config : null)
        .catch(() => null)
        .finally(() => { clearTimeout(timer) })
    }

    /**
     * Persist, or clear with null, the panel configuration in the DSH profile.
     * The panel sometimes saves only the quota fields (its limits form), so a
     * non-null save merges into the last known configuration instead of
     * replacing the gateway URL and API key.
     * @param {object | null} config - configuration to store.
     */
    function savePersistedConfig(config) {
      const token = hostToken()
      const headers = { 'content-type': 'application/json' }
      if (token !== null) headers['x-bru-token'] = token
      if (config === null) {
        persistedConfig = null
        return fetch(CONFIG_PATH, {
          method: 'POST',
          headers,
          body: JSON.stringify({ config: null }),
          cache: 'no-store',
        }).then(response => response.ok).catch(() => false)
      }
      const merged = Object.assign({}, persistedConfig || {}, config)
      persistedConfig = merged
      return fetch(CONFIG_PATH, {
        method: 'POST',
        headers,
        body: JSON.stringify({ config: merged }),
        cache: 'no-store',
      }).then(response => response.ok).catch(() => false)
    }

    /** Read a fresh "re-open Settings after the rebuilt bundle mounts" intent. */
    function readRebuildIntent() {
      try {
        const raw = window.sessionStorage.getItem(REBUILD_INTENT_KEY)
        if (!raw) return null
        const intent = JSON.parse(raw)
        if (intent === null || typeof intent !== 'object' || typeof intent.at !== 'number'
          || Date.now() - intent.at > REBUILD_INTENT_TTL_MS) {
          window.sessionStorage.removeItem(REBUILD_INTENT_KEY)
          return null
        }
        return intent
      } catch {
        return null
      }
    }

    /**
     * Remember that a successful rebuild should re-open Settings in the new
     * bundle. The explicit rebuild button also carries a draft of the drawer's
     * unsaved fields so a hot swap cannot silently discard them.
     * @param {object | null} draft - field values keyed by control id.
     */
    function writeRebuildIntent(draft) {
      try {
        window.sessionStorage.setItem(REBUILD_INTENT_KEY, JSON.stringify({ at: Date.now(), draft: draft || null }))
      } catch { /* private mode or a restricted page: the rebuild still works */ }
    }

    /** Forget a pending re-open intent after an unchanged build or a failure. */
    function clearRebuildIntent() {
      try { window.sessionStorage.removeItem(REBUILD_INTENT_KEY) } catch { /* ignore */ }
    }

    /** Consume the pending re-open intent, if it is still fresh. */
    function takeRebuildIntent() {
      const intent = readRebuildIntent()
      if (intent !== null) clearRebuildIntent()
      return intent
    }

    /** Snapshot unsaved Settings form fields before an explicit rebuild. */
    function captureSettingsDraft(scopedDocument) {
      const drawer = scopedDocument.getElementById('drawer')
      if (!drawer) return null
      const draft = {}
      const fields = drawer.querySelectorAll('input[id], select[id], textarea[id]')
      for (const field of fields) draft[field.id] = field.value
      return Object.keys(draft).length > 0 ? draft : null
    }

    /** Put unsaved Settings edits back after the rebuilt panel re-opens its drawer. */
    function restoreSettingsDraft(scopedDocument, draft) {
      if (draft === null || typeof draft !== 'object' || Array.isArray(draft)) return
      for (const [id, value] of Object.entries(draft)) {
        if (typeof value !== 'string') continue
        const field = scopedDocument.getElementById(id)
        if (field && 'value' in field) field.value = value
      }
    }

    /**
     * Ask the Host half to rebuild build/client.js from the linked repository.
     * DSH's Client HMR watches that artifact and swaps the running panel when
     * its stat changes; an unchanged artifact leaves the page untouched.
     * @returns {Promise<object>} the Host build result.
     */
    function requestClientRebuild() {
      if (rebuildInFlight !== null) return rebuildInFlight
      const token = hostToken()
      const headers = { 'content-type': 'application/json' }
      if (token !== null) headers['x-bru-token'] = token
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), REBUILD_TIMEOUT_MS)
      const task = fetch(REBUILD_PATH, {
        method: 'POST',
        headers,
        body: '{}',
        cache: 'no-store',
        signal: controller.signal,
      })
        .then(async response => {
          let body = null
          try { body = await response.json() } catch { /* a non-JSON error page */ }
          if (!response.ok || body === null || body.ok !== true) {
            if (response.status === 404) {
              throw new Error('DSH 宿主还没有提供重新编译路由，请重启 DSH 后再试')
            }
            if (response.status === 401) {
              throw new Error('页面令牌无效，请刷新 DSH 页面后再试')
            }
            const detail = body !== null && typeof body.error === 'string' ? body.error : 'HTTP ' + response.status
            throw new Error(detail)
          }
          return body
        })
        .finally(() => { clearTimeout(timer) })
      rebuildInFlight = task
      const settle = () => { if (rebuildInFlight === task) rebuildInFlight = null }
      task.then(settle, settle)
      return task
    }

    /**
     * Ask the Host whether the current checkout would produce a newer
     * client.js. This is a read-only GET: it never writes the artifact and
     * never triggers HMR, so it is safe to poll for the Settings red dot.
     * @returns {Promise<object>} update status.
     */
    function requestClientStatus() {
      const token = hostToken()
      const headers = token === null ? {} : { 'x-bru-token': token }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), REBUILD_STATUS_TIMEOUT_MS)
      return fetch(REBUILD_PATH, {
        headers,
        cache: 'no-store',
        signal: controller.signal,
      })
        .then(async response => {
          let body = null
          try { body = await response.json() } catch { /* a non-JSON error page */ }
          if (!response.ok || body === null || body.ok !== true) {
            if (response.status === 404) {
              throw new Error('DSH 宿主还没有提供更新检查路由，请重启 DSH 后再试')
            }
            if (response.status === 401) {
              throw new Error('页面令牌无效，请刷新 DSH 页面后再试')
            }
            const detail = body !== null && typeof body.error === 'string' ? body.error : 'HTTP ' + response.status
            throw new Error(detail)
          }
          return body
        })
        .finally(() => { clearTimeout(timer) })
    }

    /** Show a status line inside the Settings drawer (DSH-only controls). */
    function setRebuildMessage(state, text, tone) {
      const message = state.rebuild && state.rebuild.message
      if (!message) return
      message.textContent = text
      message.className = 'drawer-message'
        + (tone === 'ok' ? ' msg-ok' : tone === 'error' ? ' msg-error' : '')
        + (text ? '' : ' hidden')
    }

    /** Disable the explicit rebuild button while one request is running. */
    function setRebuildBusy(state, busy) {
      if (!state.rebuild) return
      state.rebuild.busy = busy
      if (state.rebuild.button) state.rebuild.button.disabled = busy
    }

    /**
     * Run one rebuild for the current panel. Only the explicit drawer button
     * calls this: opening Settings merely checks for a new version and shows
     * the red dot. A successful changed build sets the re-open intent before
     * DSH swaps the module, so the rebuilt panel comes back with Settings open.
     */
    function runClientRebuild(state, scopedDocument) {
      const controls = state.rebuild
      if (!controls || controls.busy) return
      setRebuildBusy(state, true)
      writeRebuildIntent(captureSettingsDraft(scopedDocument))
      setRebuildMessage(state, '正在按当前代码仓重新编译 client.js…', '')
      requestClientRebuild().then(result => {
        if (panel !== state) return
        if (result.changed) {
          controls.stale = false
          syncUpdateIndicator(state)
          setRebuildMessage(state, '已重新编译 client.js，正在更新看板…', 'ok')
          controls.reloadTimer = setTimeout(() => {
            controls.reloadTimer = null
            if (panel !== state) return
            setRebuildBusy(state, false)
            clearRebuildIntent()
            setRebuildMessage(state, 'client.js 已更新；看板尚未自动刷新时请手动刷新页面。', 'ok')
            refreshUpdateStatus(state)
          }, 10000)
          return
        }
        controls.stale = false
        syncUpdateIndicator(state)
        clearRebuildIntent()
        setRebuildBusy(state, false)
        setRebuildMessage(state, '看板已是最新版本，无需重新编译。', 'ok')
      }).catch(error => {
        if (panel !== state) return
        clearRebuildIntent()
        setRebuildBusy(state, false)
        const reason = error && error.name === 'AbortError'
          ? '请求超时（30 秒）'
          : (error && error.message ? error.message : String(error))
        setRebuildMessage(state, '重新编译失败：' + reason, 'error')
        refreshUpdateStatus(state)
      })
    }

    /**
     * Draw the stale indicator on the Settings button while the drawer is
     * closed, and on the explicit rebuild button while Settings is open.
     */
    function syncUpdateIndicator(state) {
      const controls = state.rebuild
      if (!controls) return
      const open = controls.drawer !== null && !controls.drawer.classList.contains('hidden')
      const stale = controls.stale === true
      if (controls.settingsDot) controls.settingsDot.classList.toggle('hidden', !(stale && !open))
      if (controls.rebuildDot) controls.rebuildDot.classList.toggle('hidden', !(stale && open))
    }

    /** Show (or clear) the in-drawer explanation for the red-dot state. */
    function showUpdatePrompt(state) {
      const controls = state.rebuild
      if (!controls) return
      if (controls.stale) {
        const detail = controls.checkError
          ? '检测到看板源码有更新，但预检查失败：' + controls.checkError
          : '检测到看板源码有新版本，点击下方「重新编译并更新看板」更新。'
        setRebuildMessage(state, detail, controls.checkError ? 'error' : '')
      } else {
        setRebuildMessage(state, '', '')
      }
    }

    /**
     * Read-only version check used by the red dot and by opening Settings.
     * Never calls the rebuild endpoint, so a newer checkout is only reported,
     * not written or hot-swapped.
     * @param {object} state - panel state.
     * @returns {Promise<object | null>} status, when still current.
     */
    function refreshUpdateStatus(state) {
      const controls = state.rebuild
      if (!controls || panel !== state) return Promise.resolve(null)
      if (controls.checkPromise !== null) return controls.checkPromise
      const task = requestClientStatus().then(status => {
        if (panel !== state || !state.rebuild) return status
        const current = state.rebuild
        current.stale = status.stale === true
        current.checkError = typeof status.error === 'string' ? status.error : null
        syncUpdateIndicator(state)
        const wanted = current.feedbackWanted === true
        current.feedbackWanted = false
        if (wanted && !current.busy) showUpdatePrompt(state)
        return status
      }).catch(error => {
        if (panel !== state || !state.rebuild) return null
        const current = state.rebuild
        const wanted = current.feedbackWanted === true
        current.feedbackWanted = false
        if (wanted && !current.busy) {
          const reason = error && error.name === 'AbortError'
            ? '请求超时（5 秒）'
            : (error && error.message ? error.message : String(error))
          setRebuildMessage(state, '检查更新失败：' + reason, 'error')
        }
        return null
      }).finally(() => {
        if (state.rebuild && state.rebuild.checkPromise === task) state.rebuild.checkPromise = null
      })
      controls.checkPromise = task
      return task
    }

    /**
     * Add the DSH-only rebuild status line and retry button to the shared
     * panel's Settings drawer. The shared panel files stay untouched.
     */
    function installRebuildControls(state, scopedDocument) {
      const real = window.document
      const actions = scopedDocument.querySelector('.drawer-actions')
      const message = real.createElement('div')
      message.id = 'dsh-rebuild-message'
      message.className = 'drawer-message hidden'
      message.setAttribute('role', 'status')
      message.setAttribute('aria-live', 'polite')
      message.style.whiteSpace = 'pre-wrap'
      // Put progress and failure feedback directly below the drawer title so
      // it is visible without scrolling in short windows.
      const head = scopedDocument.querySelector('.drawer-head')
      if (head && head.parentNode) head.parentNode.insertBefore(message, head.nextSibling)
      else if (actions && actions.parentNode) actions.parentNode.insertBefore(message, actions)

      const button = real.createElement('button')
      button.id = 'dsh-rebuild-client'
      button.type = 'button'
      button.className = 'btn'
      button.textContent = '重新编译并更新看板'
      button.title = '按当前代码仓的 panel/ 和客户端模板重新生成 client.js，并自动刷新看板'
      const clear = scopedDocument.getElementById('set-clear')
      if (actions && clear && clear.parentNode === actions) actions.insertBefore(button, clear)
      else if (actions) actions.appendChild(button)
      const settings = scopedDocument.getElementById('btn-settings')
      const drawer = scopedDocument.getElementById('drawer')
      const settingsDot = real.createElement('span')
      settingsDot.className = 'dsh-update-dot hidden'
      settingsDot.setAttribute('aria-hidden', 'true')
      if (settings) settings.appendChild(settingsDot)
      const rebuildDot = real.createElement('span')
      rebuildDot.className = 'dsh-update-dot hidden'
      rebuildDot.setAttribute('aria-hidden', 'true')
      button.appendChild(rebuildDot)

      state.rebuild = {
        button,
        message,
        busy: false,
        reloadTimer: null,
        stale: false,
        checkError: null,
        checkPromise: null,
        feedbackWanted: false,
        drawerObserver: null,
        settingsDot,
        rebuildDot,
        drawer,
      }

      if (settings) {
        // The panel's own listener opens the drawer first. Opening Settings only
        // shows the result of the entry-time check and moves the dot to the
        // rebuild button; it neither checks again nor rebuilds automatically.
        settings.addEventListener('click', () => {
          if (suppressSettingsRebuild) return
          setTimeout(() => {
            if (panel !== state) return
            syncUpdateIndicator(state)
            if (state.rebuild.stale) showUpdatePrompt(state)
            else if (state.rebuild.checkPromise !== null) state.rebuild.feedbackWanted = true
            else setRebuildMessage(state, '', '')
          }, 0)
        })
      }
      button.addEventListener('click', () => { runClientRebuild(state, scopedDocument) })

      if (drawer && typeof MutationObserver === 'function') {
        state.rebuild.drawerObserver = new MutationObserver(() => syncUpdateIndicator(state))
        state.rebuild.drawerObserver.observe(drawer, { attributes: true, attributeFilter: ['class'] })
      }
      refreshUpdateStatus(state)
    }

    /** After DSH swaps in a rebuilt bundle, re-open Settings where the user left it. */
    function reopenSettingsAfterRebuild(state, scopedDocument) {
      const intent = takeRebuildIntent()
      if (intent === null) return
      const settings = scopedDocument.getElementById('btn-settings')
      if (!settings) return
      suppressSettingsRebuild = true
      try { settings.click() } finally { suppressSettingsRebuild = false }
      restoreSettingsDraft(scopedDocument, intent.draft)
      setRebuildMessage(state, '已按最新源码重新编译并更新看板。', 'ok')
      syncUpdateIndicator(state)
    }

    /**
     * Load ECharts from the same CDN pair the original page used, once per
     * page; a hung source is abandoned after a timeout so the panel never
     * waits forever for charts.
     * @returns {Promise<boolean>} whether ECharts became available.
     */
    function ensureECharts() {
      if (window.echarts) return Promise.resolve(true)
      if (echartsLoading) return echartsLoading
      echartsLoading = new Promise(resolve => {
        const load = (index) => {
          if (window.echarts) { resolve(true); return }
          if (index >= ECHARTS_SOURCES.length) { resolve(false); return }
          const script = document.createElement('script')
          let settled = false
          const abandon = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            script.onload = null
            script.onerror = null
            if (script.parentNode) script.parentNode.removeChild(script)
            load(index + 1)
          }
          const timer = setTimeout(abandon, ECHARTS_TIMEOUT_MS)
          script.async = true
          script.src = ECHARTS_SOURCES[index]
          script.onload = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(window.echarts !== undefined)
          }
          script.onerror = abandon
          document.head.appendChild(script)
        }
        load(0)
      })
      echartsLoading.then(available => { if (!available) echartsLoading = null })
      return echartsLoading
    }

    /**
     * Create the panel shell, load its persisted configuration and scripts,
     * and start ECharts in parallel so charts never gate the data views.
     * @returns {object} panel state.
     */
    function createPanel() {
      const host = document.createElement('div')
      host.setAttribute('data-bru-panel', '')
      host.style.cssText = 'position:relative;display:block;flex:1 1 auto;width:100%;min-width:0;height:100%;min-height:0;overflow:auto;'
      const initialDark = window.document.body.hasAttribute('data-ds-dark-theme')
        || (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches)
      host.setAttribute('data-theme', initialDark ? 'dark' : 'light')
      const shadow = host.attachShadow({ mode: 'open' })
      const style = document.createElement('style')
      style.textContent = PANEL_CSS + '\n' + DSH_PANEL_CSS
      shadow.appendChild(style)
      const mount = document.createElement('div')
      mount.setAttribute('data-bru-content', '')
      mount.setAttribute('lang', 'zh-CN')
      mount.innerHTML = PANEL_HTML
      shadow.appendChild(mount)

      const loading = document.createElement('div')
      loading.setAttribute('data-bru-loading', '')
      loading.textContent = translate('loading')
      loading.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font:14px -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#6b7280;background:var(--bg,#f5f6f8);z-index:20;'
      shadow.appendChild(loading)

      const state = {
        host,
        shadow,
        mount,
        loading,
        ready: false,
        observer: null,
        onAttach: null,
        rebuild: null,
      }
      const scopedDocument = createScopedDocument(shadow, host, mount)
      let measureFrame = null
      const measure = () => {
        measureFrame = null
        host.style.setProperty('--bru-panel-height', host.clientHeight + 'px')
        if (state.ready && window.BRU && window.BRU.charts) {
          window.BRU.charts.resizeAll()
        }
      }
      const scheduleMeasure = () => {
        if (measureFrame !== null) return
        measureFrame = requestAnimationFrame(measure)
      }
      state.onAttach = () => {
        scheduleMeasure()
        // Entering the dashboard from DSH is the update-check point. This is a
        // read-only check for the red dot; it never rebuilds client.js.
        if (state.rebuild) refreshUpdateStatus(state)
      }
      state.observer = new ResizeObserver(scheduleMeasure)
      state.observer.observe(host)

      // Charts load in parallel; the dashboard and onboarding do not wait for them.
      const echartsReady = ensureECharts()

      state.start = loadPersistedConfig().then(persisted => {
        if (panel !== state) return
        const browserConfig = readBrowserConfig()
        // Keep the host page's own config.js baseline (empty for this bundle)
        // so clearing persisted config can restore it instead of resurrecting
        // the profile snapshot held in memory.
        window.__BRU_DSH_BASE_CONFIG__ = Object.assign({}, window.APP_CONFIG || {})
        // A browser copy may be partial (the quota form saves only limits), so
        // overlay it on the durable profile copy rather than replacing it.
        const merged = Object.assign({}, persisted || {}, browserConfig || {})
        persistedConfig = Object.keys(merged).length > 0 ? merged : null
        if (persistedConfig !== null) {
          window.APP_CONFIG = Object.assign({}, window.__BRU_DSH_BASE_CONFIG__, persistedConfig)
        }
        if (browserConfig !== null && browserConfig.gatewayBaseUrl && browserConfig.apiKey) {
          // Migrate or refresh the durable copy when the browser holds a complete one.
          savePersistedConfig(browserConfig)
        }
        window.__BRU_PERSIST__ = (config) => {
          const pending = savePersistedConfig(config)
          window.__BRU_PERSIST_PENDING__ = pending
          return pending
        }
        try {
          runPanelScripts(scopedDocument)
          installRebuildControls(state, scopedDocument)
        } catch (error) {
          console.error('[blue-region-usage] panel failed to start', error)
          const failure = document.createElement('div')
          failure.textContent = translate('runFailed') + (error && error.message ? error.message : String(error))
          failure.style.cssText = 'padding:24px;color:#e5484d;font:14px -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;'
          shadow.appendChild(failure)
        }
        state.ready = true
        if (loading.parentNode) loading.parentNode.removeChild(loading)
        scheduleMeasure()
        if (state.rebuild) reopenSettingsAfterRebuild(state, scopedDocument)
        echartsReady.then(available => {
          if (panel !== state) return
          if (available && window.BRU && window.BRU.panel) {
            window.BRU.panel.rerenderCharts()
            return
          }
          if (!available && !window.echarts) {
            const banner = document.createElement('div')
            banner.className = 'insecure-banner'
            banner.textContent = translate('chartsUnavailable')
            mount.insertBefore(banner, mount.firstChild)
            const error = scopedDocument.getElementById('onboard-error')
            if (error) {
              error.textContent = translate('chartsUnavailable')
              error.classList.remove('hidden')
            }
          }
        })
      })
      return state
    }

    /** @returns {object} the singleton panel state, creating it on first use. */
    function getPanel() {
      if (panel === null) panel = createPanel()
      return panel
    }

    /** Destroy the panel element when this plugin is unloaded. */
    function destroyPanel() {
      const adopted = panel
      panel = null
      persistedConfig = null
      delete window.__BRU_PERSIST__
      delete window.__BRU_PERSIST_PENDING__
      delete window.__BRU_DSH_THEME__
      delete window.__BRU_DSH_BASE_CONFIG__
      delete window.APP_CONFIG
      if (!adopted) return
      if (adopted.observer) adopted.observer.disconnect()
      if (adopted.rebuild) {
        if (adopted.rebuild.reloadTimer) clearTimeout(adopted.rebuild.reloadTimer)
        if (adopted.rebuild.drawerObserver) adopted.rebuild.drawerObserver.disconnect()
      }
      try {
        if (window.BRU && window.BRU.panel && typeof window.BRU.panel.dispose === 'function') {
          window.BRU.panel.dispose()
        }
        if (window.BRU && window.BRU.charts) window.BRU.charts.disposeAll()
      } catch (error) {
        console.error('[blue-region-usage] chart disposal failed', error)
      }
      if (adopted.host.parentNode) adopted.host.parentNode.removeChild(adopted.host)
    }

    /** The left-sidebar entry glyph; the sidebar owns the button, label, and tooltip. */
    function UsagePanelIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 36 36',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { display: 'block' },
      },
      h('rect', { x: 7, y: 20, width: 5, height: 9, rx: 1.5, fill: '#4c9aff' }),
      h('rect', { x: 15.5, y: 14, width: 5, height: 15, rx: 1.5, fill: '#36cfc9' }),
      h('rect', { x: 24, y: 7, width: 5, height: 22, rx: 1.5, fill: '#f7b500' }))
    }

    /** Main-column page hosting the original panel. */
    function UsagePanelPage() {
      const ref = React.useRef(null)
      React.useEffect(() => {
        const state = getPanel()
        const box = ref.current
        if (!box) return undefined
        box.appendChild(state.host)
        state.onAttach()
        return () => {
          if (state.host.parentNode === box) box.removeChild(state.host)
        }
      }, [])
      const darwin = window.document.documentElement.dataset.platform === 'darwin'
      return h('div', {
        ref,
        'data-bru-slot': '',
        style: {
          flex: '1 1 auto',
          display: 'flex',
          flexDirection: 'column',
          boxSizing: 'border-box',
          minWidth: 0,
          minHeight: 0,
          width: '100%',
          // Entry pages clear the macOS window strip; the padding sits outside
          // the panel's scroll container so its sticky header stays below it.
          paddingTop: darwin ? 'var(--dsh-frame-top-clearance, 48px)' : undefined,
        },
      })
    }

    return {
      inject: ['slots', 'locale', 'theme'],
      apply(ctx) {
        const dictionaries = {
          zh: {
            panel: '用量看板',
            loading: '正在加载用量面板…',
            runFailed: '用量面板加载失败：',
            chartsUnavailable: '图表库 ECharts 加载失败（CDN 不可达或被拦截）：图表暂不可用，其余数据仍可查看。',
          },
          en: {
            panel: 'Usage dashboard',
            loading: 'Loading the usage panel…',
            runFailed: 'The usage panel failed to start: ',
            chartsUnavailable: 'The chart library (ECharts) could not load from its CDN: charts are unavailable, but the data views still work.',
          },
        }
        ctx.effect(() => ctx.locale.register(LOCALE_NS, dictionaries), 'blue-region-usage: dictionaries')
        translate = ctx.locale.bind(LOCALE_NS)
        const t = translate

        // "Auto" in the panel follows the DSH theme, so the panel is not an
        // island when the user overrides the OS colour scheme in DSH.
        let dshTheme = 'light'
        try {
          const snapshot = ctx.theme.getTheme()
          const scheme = snapshot && snapshot.active ? snapshot.active.colorScheme : null
          if (scheme === 'dark' || scheme === 'light') dshTheme = scheme
        } catch { /* keep the light default */ }
        window.__BRU_DSH_THEME__ = dshTheme
        ctx.effect(() => ctx.on('theme/change', snapshot => {
          const scheme = snapshot && snapshot.active ? snapshot.active.colorScheme : null
          if (scheme !== 'dark' && scheme !== 'light') return
          window.__BRU_DSH_THEME__ = scheme
          if (window.BRU && window.BRU.panel) window.BRU.panel.retheme()
        }), 'blue-region-usage: DSH theme bridge')

        ctx.effect(() => () => { destroyPanel() }, 'blue-region-usage: panel lifetime')
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 10,
          label: () => t('panel'),
          locale: LOCALE_NS,
        }, UsagePanelIcon))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: LOCALE_NS,
        }, UsagePanelPage))

        // A Client HMR swap removes this plugin's main-slot occupant, so DSH
        // falls back to the conversation. If this activation follows a rebuild
        // the user started from Settings, return to the dashboard; its new
        // panel consumes the same intent and re-opens the Settings drawer.
        ctx.effect(() => {
          if (readRebuildIntent() === null) return undefined
          const timer = setTimeout(() => {
            try {
              const layout = ctx.get('layout')
              if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(PANEL_ID)
            } catch (error) {
              console.error('[blue-region-usage] failed to restore dashboard after rebuild', error)
            }
          }, 0)
          return () => clearTimeout(timer)
        }, 'blue-region-usage: restore dashboard after rebuild')
      },
    }
  },
})
