/**
 * Host half of the BlueRegion usage bundle.
 *
 * The browser panel owns the dashboard, but the Desktop web GUI serves each
 * launch from an OS-assigned loopback port, so browser storage is not stable
 * across restarts. This half keeps the panel's configuration (gateway URL,
 * API key, limits, display preferences) in the DSH profile directory and reads
 * it back for the page. The route is same-origin, requires a per-activation
 * token injected only into the owner's page, and stores only known fields.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROUTE_PATH = '/blue-region-usage/config'
const REBUILD_PATH = '/blue-region-usage/rebuild'
const TOKEN_GLOBAL = '__DSH_BRU_TOKEN__'
const MAX_BODY_BYTES = 64 * 1024
const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
const BUILD_SCRIPT = join(PACKAGE_DIR, 'build.js')

let rebuildInFlight = null
let buildImportSeq = 0
let buildModule = null
let buildModuleStamp = ''

/** Required Host service: the web carrier that serves the page this bundle decorates. */
export const inject = ['webServer']

/** Keys the panel may persist; anything else in a request is dropped. */
const CONFIG_KEYS = [
  'gatewayBaseUrl', 'apiKey', 'trendDays', 'theme', 'numberStyle',
  'dailyCreditLimit', 'weeklyCreditLimit', 'monthlyCreditLimit',
]

/**
 * @returns {string} absolute config file path under the DSH home.
 */
function configPath() {
  // The Host process does not receive DSH_PROFILE_DIR/DSH_HOME from the
  // Desktop launcher, so resolve the home the same way the rest of DSH does:
  // configured DSH_HOME, then the user's ~/.dsh.
  const home = (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
  return join(home, 'plugin-data', 'blue-region-usage.config.json')
}

/**
 * Keep only known, type-correct panel fields.
 * @param {unknown} raw - candidate configuration.
 * @returns {object | null} normalized configuration, or null when the value is not an object.
 */
function cleanConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = {}
  for (const key of CONFIG_KEYS) {
    const value = raw[key]
    if (value === undefined) continue
    if (key === 'gatewayBaseUrl' || key === 'apiKey') {
      if (typeof value === 'string' && value.trim() !== '') {
        out[key] = value.slice(0, key === 'apiKey' ? 4096 : 2048)
      }
    } else if (key === 'theme' || key === 'numberStyle') {
      if (typeof value === 'string') out[key] = value.slice(0, 32)
    } else if (key === 'trendDays') {
      if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
    } else if (value === null || value === '') {
      // Empty and null both mean "no limit"; a null is stored so a later
      // merge can clear an earlier value instead of leaving it absent.
      out[key] = null
    } else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      out[key] = value
    }
  }
  return out
}

/**
 * Read the stored configuration.
 * @param {string} path - config file path.
 * @returns {Promise<object | null>} stored configuration or null.
 */
async function readConfig(path) {
  try {
    const text = await readFile(path, 'utf8')
    return cleanConfig(JSON.parse(text))
  } catch {
    return null
  }
}

/**
 * Replace the stored configuration atomically.
 * @param {string} path - config file path.
 * @param {object} config - normalized configuration.
 * @returns {Promise<void>}
 */
async function writeConfig(path, config) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(temporary, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, path)
}

/**
 * @param {import('node:http').ServerResponse} response - route response.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON body.
 */
function sendJson(response, status, body) {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.setHeader('x-content-type-options', 'nosniff')
  response.end(JSON.stringify(body))
}

/**
 * Compare the per-activation request token.
 * @param {import('node:http').IncomingMessage} request - route request.
 * @param {string} token - expected token.
 * @returns {boolean} whether the request carries the expected token.
 */
function authorizedByToken(request, token) {
  const header = request.headers['x-bru-token']
  if (typeof header !== 'string') return false
  const provided = Buffer.from(header)
  const expected = Buffer.from(token)
  return provided.length === expected.length && timingSafeEqual(provided, expected)
}

/**
 * Admit a same-origin request from a loopback-bound page. This keeps the panel
 * working when the index token was not injected in time, while DNS rebinding
 * (Host not loopback) and cross-origin browser requests (Sec-Fetch-Site) stay
 * rejected; non-loopback deployments still require the token.
 * @param {import('node:http').IncomingMessage} request - route request.
 * @param {boolean} loopback - whether the server is bound to a loopback address.
 * @returns {boolean} whether the request is a trusted same-origin loopback request.
 */
function authorizedAsOwnerPage(request, loopback) {
  if (!loopback) return false
  const site = request.headers['sec-fetch-site']
  // Cross-site browser requests carry `cross-site`; same-site (another port)
  // and same-origin both need the exact origin, which the Host loopback check
  // pins. Absent means a non-browser client, admitted on loopback only.
  if (site !== undefined && site !== 'same-origin') return false
  const host = request.headers.host
  if (typeof host !== 'string') return false
  return /^(?:127(?:\.\d{1,3}){3}|localhost|\[::1\])(?::\d+)?$/.test(host)
}

/**
 * Read a bounded request body as UTF-8.
 * @param {import('node:http').IncomingMessage} request - route request.
 * @returns {Promise<string>} request text.
 */
async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Load build.js, refreshing the module only when build.js itself changes.
 * Status checks poll this path, so re-importing on every poll would leak a
 * module generation each time.
 * @returns {Promise<{ buildPanel: (options?: { write?: boolean }) => object }>} build module.
 */
async function loadBuildModule() {
  let stamp = 'missing'
  try {
    const stat = statSync(BUILD_SCRIPT)
    stamp = [stat.mtimeMs, stat.ctimeMs, stat.size].join(':')
  } catch { /* let import() report the missing script below */ }
  if (buildModule === null || stamp !== buildModuleStamp) {
    const moduleUrl = pathToFileURL(BUILD_SCRIPT).href
      + '?dsh-rebuild=' + Date.now() + '-' + (++buildImportSeq)
    const module = await import(moduleUrl)
    if (typeof module.buildPanel !== 'function') {
      throw new Error('dsh-plugin/build.js 没有导出 buildPanel()')
    }
    buildModule = module
    buildModuleStamp = stamp
  }
  return buildModule
}

/**
 * Rebuild `build/client.js` from the linked repository's current `panel/` sources.
 * Concurrent clicks share one build, and buildPanel() leaves the artifact
 * untouched when its content is already current.
 * @returns {Promise<{ ok: true, changed: boolean, written: boolean, bytes: number, durationMs: number, scriptFiles: string[] }>} build result.
 */
async function rebuildClient() {
  if (rebuildInFlight !== null) return rebuildInFlight
  const task = (async () => {
    const startedAt = Date.now()
    const module = await loadBuildModule()
    const result = module.buildPanel()
    return {
      ok: true,
      changed: result.changed === true,
      written: result.written === true,
      bytes: Number(result.bytes) || 0,
      durationMs: Date.now() - startedAt,
      scriptFiles: Array.isArray(result.scriptFiles) ? result.scriptFiles : [],
    }
  })()
  rebuildInFlight = task
  try {
    return await task
  } finally {
    if (rebuildInFlight === task) rebuildInFlight = null
  }
}

/**
 * Check whether the linked checkout would produce a newer client.js without
 * writing anything. A compile error is reported as a stale source so the UI
 * can still draw attention to the broken update and show its reason.
 * @returns {Promise<{ ok: true, stale: boolean, bytes: number, durationMs: number, scriptFiles?: string[], error?: string }>} update status.
 */
async function checkClientUpdate() {
  const startedAt = Date.now()
  try {
    const module = await loadBuildModule()
    const result = module.buildPanel({ write: false })
    return {
      ok: true,
      stale: result.changed === true,
      bytes: Number(result.bytes) || 0,
      durationMs: Date.now() - startedAt,
      scriptFiles: Array.isArray(result.scriptFiles) ? result.scriptFiles : [],
    }
  } catch (error) {
    return {
      ok: true,
      stale: true,
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - startedAt,
    }
  }
}

/**
 * Register the panel's configuration route and its page token.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 */
export function apply(ctx) {
  let path
  try {
    path = configPath()
  } catch (error) {
    console.warn('[blue-region-usage] cannot resolve a DSH home for panel configuration', error)
    return
  }
  const token = randomBytes(28).toString('base64url')
  const webServer = ctx.get('webServer')
  if (webServer === undefined) return
  const loopback = /^(?:127(?:\.\d{1,3}){3}|localhost|\[::1\]|::1)$/.test(webServer.host)

  ctx.effect(() => ctx.on('webserver/index-inject', (table, peer) => {
    // The configuration route returns the user's gateway API key; only the
    // local owner's page receives the token that unlocks it.
    if (peer?.principal?.kind === 'owner') {
      table.push({ kind: 'global', name: TOKEN_GLOBAL, value: token })
    }
  }), 'blue-region-usage: page token')

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: ROUTE_PATH,
    handler: async (request, response) => {
      const tokenOk = authorizedByToken(request, token)
      if (!tokenOk) {
        // A page whose index was rendered before this plugin activated has no
        // token. Admit only a read, and never ship the API key on that path;
        // every write stays token-only so a token-less client cannot replace
        // the gateway or delete the credential.
        if (request.method !== 'GET' || !authorizedAsOwnerPage(request, loopback)) {
          sendJson(response, 401, { error: 'invalid token' })
          return
        }
        const stored = await readConfig(path)
        let view = null
        if (stored !== null) {
          view = {}
          for (const [key, value] of Object.entries(stored)) {
            if (key !== 'apiKey') view[key] = value
          }
        }
        sendJson(response, 200, { config: view, tokenless: true })
        return
      }
      if (request.method === 'GET') {
        sendJson(response, 200, { config: await readConfig(path) })
        return
      }
      if (request.method !== 'POST') {
        response.setHeader('allow', 'GET, POST')
        sendJson(response, 405, { error: 'method not allowed' })
        return
      }
      let payload
      try {
        payload = JSON.parse(await readBody(request))
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === 'body too large'
        sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'body too large' : 'invalid JSON' })
        return
      }
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        sendJson(response, 400, { error: 'invalid body' })
        return
      }
      if (payload.config === null) {
        await rm(path, { force: true })
        sendJson(response, 200, { ok: true, config: null })
        return
      }
      const incoming = cleanConfig(payload.config)
      if (incoming === null) {
        sendJson(response, 400, { error: 'invalid config' })
        return
      }
      // Merge on the Host so a partial save (for example the quota form, which
      // sends only its three fields) cannot drop the gateway URL and API key.
      const previous = await readConfig(path)
      await writeConfig(path, Object.assign({}, previous || {}, incoming))
      sendJson(response, 200, { ok: true })
    },
  }), 'blue-region-usage: configuration route')

  ctx.effect(() => webServer.register({
    kind: 'exact',
    path: REBUILD_PATH,
    handler: async (request, response, peer) => {
      if (request.method !== 'GET' && request.method !== 'POST') {
        response.setHeader('allow', 'GET, POST')
        sendJson(response, 405, { error: 'method not allowed' })
        return
      }
      // GET only checks for a newer source version; POST is the local write.
      // Admit the owner's page either by its per-activation token or by the
      // Host's authenticated owner Peer plus the same-origin loopback checks.
      // The Peer path keeps the dot/check working after a Host plugin reload
      // rotates the injected token in an open page.
      const ownerPeer = peer?.principal?.kind === 'owner' && authorizedAsOwnerPage(request, loopback)
      if (!authorizedByToken(request, token) && !ownerPeer) {
        sendJson(response, 401, { error: 'invalid token' })
        return
      }
      if (request.method === 'GET') {
        sendJson(response, 200, await checkClientUpdate())
        return
      }
      try {
        sendJson(response, 200, await rebuildClient())
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn('[blue-region-usage] client rebuild failed:', message)
        sendJson(response, 500, { ok: false, error: message })
      }
    },
  }), 'blue-region-usage: client rebuild route')
}
