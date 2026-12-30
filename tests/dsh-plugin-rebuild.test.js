const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');

/** Copy the real sources into an isolated repository so tests never touch the live build artifact. */
function createTempRepo() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bru-dsh-rebuild-'));
  fs.cpSync(path.join(ROOT, 'panel'), path.join(temp, 'panel'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'dsh-plugin'), path.join(temp, 'dsh-plugin'), {
    recursive: true,
    filter: (source) => {
      const relative = path.relative(path.join(ROOT, 'dsh-plugin'), source);
      return !(relative === 'build' || relative.startsWith(`build${path.sep}`)
        || relative === 'node_modules' || relative.startsWith(`node_modules${path.sep}`));
    },
  });
  return temp;
}

function createHostContext() {
  const routes = new Map();
  const injectListeners = [];
  const disposers = [];
  const webServer = {
    host: '127.0.0.1',
    register(route) {
      routes.set(route.path, route);
      return () => { routes.delete(route.path); };
    },
  };
  const ctx = {
    get(name) { return name === 'webServer' ? webServer : undefined; },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    on(event, listener) {
      if (event === 'webserver/index-inject') injectListeners.push(listener);
      return () => {};
    },
  };
  return {
    ctx,
    routes,
    disposers,
    ownerToken() {
      const table = [];
      for (const listener of injectListeners) listener(table, { principal: { kind: 'owner' } });
      const entry = table.find((item) => item.name === '__DSH_BRU_TOKEN__');
      return entry && entry.value;
    },
    nonOwnerTokens() {
      const table = [];
      for (const listener of injectListeners) listener(table, { principal: { kind: 'guest' } });
      return table;
    },
  };
}

function createResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(body) { this.body = body; },
    json() { return JSON.parse(this.body); },
  };
}

async function callRoute(route, { method = 'POST', token, headers = {}, peer } = {}) {
  const response = createResponse();
  const requestHeaders = { ...headers };
  if (token !== undefined) requestHeaders['x-bru-token'] = token;
  await route.handler({ method, headers: requestHeaders }, response, peer);
  return { status: response.statusCode, body: response.json(), headers: response.headers };
}

test('buildPanel embeds every local panel script, including credit-history, and skips root config.js', async () => {
  const temp = createTempRepo();
  try {
    const build = await import(pathToFileURL(path.join(temp, 'dsh-plugin', 'build.js')).href);
    const result = build.buildPanel();
    assert.equal(result.changed, true);
    assert.ok(result.scriptFiles.includes('js/config.js'));
    assert.ok(result.scriptFiles.includes('js/credit-history.js'), 'new panel scripts must be discovered automatically');
    assert.ok(result.scriptFiles.includes('js/app.js'));
    assert.equal(result.scriptFiles.includes('config.js'), false, 'the standalone page personal config must not ship');
    const artifact = fs.readFileSync(path.join(temp, 'dsh-plugin', 'build', 'client.js'), 'utf8');
    assert.match(artifact, /credit-history\.js/);
    assert.match(artifact, /window\.BRU\.creditHistory/);
    assert.match(artifact, /dsh-rebuild-client/);
    assert.match(artifact, /--bru-dsh-frame-top: var\(--dsh-frame-chrome-top/);
    const artifactPath = path.join(temp, 'dsh-plugin', 'build', 'client.js');
    const before = fs.statSync(artifactPath);
    const second = build.buildPanel();
    assert.equal(second.changed, false);
    assert.equal(second.written, false);
    assert.equal(second.bytes, result.bytes);
    assert.equal(fs.statSync(artifactPath).mtimeMs, before.mtimeMs, 'a no-op build must not touch the artifact mtime');

    // Checking a newer checkout must not write the artifact (this powers the red dot).
    const templatePath = path.join(temp, 'dsh-plugin', 'src', 'client.template.js');
    fs.appendFileSync(templatePath, '\n// newer source\n', 'utf8');
    const pending = build.buildPanel({ write: false });
    assert.equal(pending.changed, true);
    assert.equal(pending.written, false);
    assert.equal(fs.readFileSync(artifactPath, 'utf8'), artifact, 'write:false must leave the artifact byte-identical');
    assert.equal(fs.statSync(artifactPath).mtimeMs, before.mtimeMs, 'write:false must not touch mtime');
    const rebuilt = build.buildPanel();
    assert.equal(rebuilt.changed, true);
    assert.equal(rebuilt.written, true);
    assert.match(fs.readFileSync(artifactPath, 'utf8'), /newer source/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Host rebuild route is token-protected, rebuilds the linked checkout, and reports no-op builds', async () => {
  const temp = createTempRepo();
  try {
    const host = await import(pathToFileURL(path.join(temp, 'dsh-plugin', 'index.js')).href);
    const environment = createHostContext();
    host.apply(environment.ctx);
    const route = environment.routes.get('/blue-region-usage/rebuild');
    assert.ok(route, 'rebuild route must be registered');
    assert.ok(environment.ownerToken(), 'owner page must receive the route token');
    assert.equal(environment.nonOwnerTokens().length, 0, 'non-owner pages must not receive the route token');

    const wrongMethod = await callRoute(route, { method: 'PUT', token: environment.ownerToken() });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.allow, 'GET, POST');

    const noToken = await callRoute(route);
    assert.equal(noToken.status, 401);
    const noTokenGet = await callRoute(route, { method: 'GET' });
    assert.equal(noTokenGet.status, 401);
    const badToken = await callRoute(route, { token: 'not-the-token' });
    assert.equal(badToken.status, 401);

    const ownerPeer = { principal: { kind: 'owner' } };
    const guestPeer = { principal: { kind: 'guest' } };
    const guest = await callRoute(route, {
      peer: guestPeer,
      headers: { host: '127.0.0.1:63286', 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(guest.status, 401);

    const artifactPath = path.join(temp, 'dsh-plugin', 'build', 'client.js');
    // GET is the read-only update check: it reports a newer checkout but writes nothing.
    const pendingStatus = await callRoute(route, { method: 'GET', token: environment.ownerToken() });
    assert.equal(pendingStatus.status, 200);
    assert.equal(pendingStatus.body.ok, true);
    assert.equal(pendingStatus.body.stale, true);
    assert.equal(fs.existsSync(artifactPath), false, 'the update check must not create client.js');

    // A Host plugin reload rotates the injected token; the authenticated owner
    // Peer + loopback same-origin checks keep Settings usable without a reload.
    const first = await callRoute(route, {
      token: 'stale-token',
      peer: ownerPeer,
      headers: { host: '127.0.0.1:63286', 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.ok, true);
    assert.equal(first.body.changed, true);
    assert.equal(first.body.written, true);
    assert.ok(first.body.bytes > 100000);
    assert.ok(first.body.scriptFiles.includes('js/credit-history.js'));
    const built = fs.readFileSync(artifactPath, 'utf8');
    assert.match(built, /window\.BRU\.creditHistory/);

    const freshStatus = await callRoute(route, { method: 'GET', token: environment.ownerToken() });
    assert.equal(freshStatus.status, 200);
    assert.equal(freshStatus.body.ok, true);
    assert.equal(freshStatus.body.stale, false);

    const second = await callRoute(route, { token: environment.ownerToken() });
    assert.equal(second.status, 200);
    assert.equal(second.body.ok, true);
    assert.equal(second.body.changed, false);
    assert.equal(second.body.written, false);
    assert.equal(fs.readFileSync(artifactPath, 'utf8'), built);

    // A stale/partial artifact is reported by GET without being repaired, then POST replaces it.
    fs.writeFileSync(artifactPath, '/* stale artifact */', 'utf8');
    const staleStatus = await callRoute(route, { method: 'GET', token: environment.ownerToken() });
    assert.equal(staleStatus.status, 200);
    assert.equal(staleStatus.body.stale, true);
    assert.equal(fs.readFileSync(artifactPath, 'utf8'), '/* stale artifact */');
    const repaired = await callRoute(route, { token: environment.ownerToken() });
    assert.equal(repaired.status, 200);
    assert.equal(repaired.body.changed, true);
    assert.equal(repaired.body.written, true);
    assert.equal(fs.readFileSync(artifactPath, 'utf8'), built);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('concurrent rebuild requests share one build and a broken panel template returns a readable error', async () => {
  const temp = createTempRepo();
  try {
    const host = await import(pathToFileURL(path.join(temp, 'dsh-plugin', 'index.js')).href);
    const environment = createHostContext();
    host.apply(environment.ctx);
    const route = environment.routes.get('/blue-region-usage/rebuild');
    const token = environment.ownerToken();
    const [left, right] = await Promise.all([
      callRoute(route, { token }),
      callRoute(route, { token }),
    ]);
    assert.equal(left.status, 200);
    assert.equal(right.status, 200);
    assert.deepEqual(left.body, right.body);
    assert.equal(left.body.changed, true);
    assert.equal(left.body.written, true);

    const htmlPath = path.join(temp, 'panel', 'index.html');
    const original = fs.readFileSync(htmlPath, 'utf8');
    fs.writeFileSync(htmlPath, original.replace('建议改用 https:// 或 file:// 打开', '这句话已经改了'), 'utf8');
    const brokenStatus = await callRoute(route, { method: 'GET', token });
    assert.equal(brokenStatus.status, 200);
    assert.equal(brokenStatus.body.ok, true);
    assert.equal(brokenStatus.body.stale, true);
    assert.match(brokenStatus.body.error, /面板文案已变化/);
    const failed = await callRoute(route, { token });
    assert.equal(failed.status, 500);
    assert.equal(failed.body.ok, false);
    assert.match(failed.body.error, /面板文案已变化/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
