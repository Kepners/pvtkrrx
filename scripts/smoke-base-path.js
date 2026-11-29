'use strict'

// Smoke: self-host server behind a prefix-STRIPPING reverse proxy at a sub-path
// (PVTKRRX_BASE_PATH), e.g. Feral Hosting:
//   location /pvtkrrx/ { proxy_pass http://127.0.0.1:PORT/; }
// The app is requested at its ROOT (the proxy strips /pvtkrrx) from a loopback
// socket, with nginx-style X-Forwarded-Host / X-Forwarded-Proto headers.
// Every URL the app emits must carry /pvtkrrx; with the variable unset the
// outputs must be exactly today's.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { spawnSync } = require('node:child_process')

process.env.ENCRYPTION_SECRET = process.env.ENCRYPTION_SECRET || 'basepath-smoke-secret-12345678901234567890'
process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || 'basepath-auth-secret-12345678901234567890'
process.env.PVTKRRX_SELF_HOST_MODE = 'true'
delete process.env.PVTKRRX_HOSTED_RELAY
delete process.env.PVTKRRX_PUBLIC_BASE_URL
delete process.env.PVTKRRX_PLAYBACK_BASE_URL
delete process.env.PVTKRRX_BASE_PATH
process.env.PVTKRRX_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pvtkrrx-basepath-'))

const ROOT = path.join(__dirname, '..')
const PUBLIC_HOST = 'alice.argus.feralhosting.com'
const BASE = '/pvtkrrx'
const PUBLIC_BASE = `https://${PUBLIC_HOST}${BASE}`

function request(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body)
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
        ...headers
      }
    }, (res) => {
      const chunks = []
      res.on('data', chunk => chunks.push(Buffer.from(chunk)))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = text ? JSON.parse(text) : null } catch (_) { json = null }
        resolve({ status: Number(res.statusCode || 0), headers: res.headers || {}, text, json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

// What nginx sends after stripping the prefix (Host = $proxy_host).
function proxyHeaders(port, extra = {}) {
  return {
    Host: `127.0.0.1:${port}`,
    'X-Forwarded-Host': PUBLIC_HOST,
    'X-Forwarded-Proto': 'https',
    'X-Forwarded-For': '198.51.100.7',
    ...extra
  }
}

function readCsrf(setCookieHeader) {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader.join('; ') : String(setCookieHeader || '')
  const match = raw.match(/pvtkrrx_csrf=([^;]+)/)
  assert.ok(match, 'configure response should set CSRF cookie')
  return { cookie: `pvtkrrx_csrf=${match[1]}`, token: decodeURIComponent(match[1]) }
}

// Every absolute URL in a JSON payload that points at the proxy host must be
// under the base path.
function collectUrls(value, out = []) {
  if (typeof value === 'string') {
    const matches = value.match(/(?:https?|stremio):\/\/[^\s"'<>]+/g)
    if (matches) out.push(...matches)
  } else if (Array.isArray(value)) {
    value.forEach(item => collectUrls(item, out))
  } else if (value && typeof value === 'object') {
    Object.values(value).forEach(item => collectUrls(item, out))
  }
  return out
}

function assertProxyUrlsPrefixed(label, payload) {
  const urls = collectUrls(payload).filter(url => url.includes(PUBLIC_HOST))
  for (const url of urls) {
    assert.ok(url.includes(`${PUBLIC_HOST}${BASE}/`), `${label}: URL lost the base path: ${url}`)
  }
  return urls
}

// Pull one top-level `function name(...) {...}` out of page script by brace
// matching, so the real client code is exercised, not a copy of it.
function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `configure.html should define ${name}()`)
  const open = source.indexOf('{', start)
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error(`could not extract ${name}()`)
}

function runShim(html) {
  const match = html.match(/<script>(\(function\(\)\{var b=[^<]*)<\/script>/)
  assert.ok(match, 'served HTML should carry the base-path fetch shim')
  const calls = []
  const sandbox = { window: { fetch: (input) => { calls.push(input); return Promise.resolve(null) } } }
  vm.runInNewContext(match[1], sandbox)
  return { window: sandbox.window, calls }
}

function sameHostFetchTargets(html) {
  const out = new Set()
  const re = /fetch\(\s*(['"`])(\/[^'"`$]*)/g
  let m
  while ((m = re.exec(html))) out.add(m[2])
  return [...out]
}

function unprefixedAttrs(html) {
  const attrs = (html.match(/\b(?:href|src|action|poster)=["']\/(?!\/)[^"']*/gi) || [])
    .filter(attr => !attr.includes(`="${BASE}/`) && !attr.includes(`='${BASE}/`))
  const cssUrls = (html.match(/\burl\(["']?\/(?!\/)[^)]*\)/gi) || [])
    .filter(css => !/^url\(["']?\/pvtkrrx\//i.test(css))
  return [...attrs, ...cssUrls]
}

async function bootApp() {
  delete require.cache[require.resolve('../src/lib/shared')]
  delete require.cache[require.resolve('../index')]
  const shared = require('../src/lib/shared')
  const app = require('../index')
  const server = http.createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { shared, server, port: server.address().port }
}

async function run() {
  const { shared, server, port } = await bootApp()
  const adminToken = String(fs.readFileSync(path.join(process.env.PVTKRRX_RUNTIME_DIR, 'server-admin-token'), 'utf8') || '').trim()
  assert.ok(adminToken, 'self-host mode should create a self-host password file')
  const template = fs.readFileSync(path.join(ROOT, 'public', 'configure.html'), 'utf8')
  const debrid = require('../src/handlers/playbackDebrid')

  try {
    // ── 1. Base path UNSET: today's outputs, unchanged ───────────────────────
    delete process.env.PVTKRRX_BASE_PATH
    const plainAppConfig = await request(port, 'GET', '/app-config.json', null, proxyHeaders(port))
    assert.equal(plainAppConfig.status, 200)
    assert.equal(plainAppConfig.json?.publicBaseUrl, `https://127.0.0.1:${port}`, 'unset: public base stays Host-derived exactly as before')
    assert.equal('basePath' in (plainAppConfig.json || {}), false, 'unset: app-config shape unchanged')

    const plainConfigure = await request(port, 'GET', '/configure', null, { Host: `127.0.0.1:${port}` })
    assert.equal(plainConfigure.status, 200)
    const plainBootstrap = JSON.stringify({
      selfHostServerMode: true,
      serverConfigAlias: 'selfhost',
      serverConfigConfigured: false,
      publicBaseUrl: `http://127.0.0.1:${port}`,
      stremioLinkingAvailable: true,
      desktopLocalOnly: false
    }).replace(/</g, '\\u003c')
    const expectedPlainHtml = template
      .replace('</head>', `<script>window.__PVTKRRX_RUNTIME_BOOTSTRAP__=${plainBootstrap};</script></head>`)
      .replace('<body>', '<body class="runtime-config-pending selfhost-seedbox-only">')
    assert.equal(plainConfigure.text, expectedPlainHtml, 'unset: configure HTML is the template plus the existing bootstrap only')

    const plainManifest = await request(port, 'GET', '/manifest.json', null, { Host: `127.0.0.1:${port}` })
    assert.equal(plainManifest.json?.logo, `http://127.0.0.1:${port}/logo.png`, 'unset: bootstrap logo unchanged')

    const plainReq = { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': PUBLIC_HOST }, protocol: 'http', get: () => `127.0.0.1:${port}` }
    assert.equal(shared.getPublicBaseUrl(plainReq), `https://127.0.0.1:${port}`, 'unset: getPublicBaseUrl unchanged')
    assert.equal(shared.getPlaybackBaseUrl(plainReq), `https://${PUBLIC_HOST}`, 'unset: getPlaybackBaseUrl unchanged')
    assert.equal(
      debrid._qbitFallbackPath({ params: { config: 'selfhost' } }, {
        qbitFallback: { token: 'tok', configDigest: require('node:crypto').createHash('sha256').update('selfhost').digest('hex') }
      }),
      '/selfhost/playback/tok',
      'unset: debrid->qBit fallback redirect path unchanged'
    )
    const plainHealth = await request(port, 'GET', '/health', null, { Host: `127.0.0.1:${port}`, Accept: 'text/html' })
    // res.sendFile refuses any path containing a dot-folder (e.g. a .claude
    // worktree), so this byte check only runs from a normal checkout.
    if (ROOT.split(path.sep).some(seg => seg.startsWith('.') && seg.length > 1)) {
      console.log('[smoke:base-path] note: repo path has a dot-folder; skipping unset sendFile byte check')
    } else {
      assert.equal(plainHealth.text, fs.readFileSync(path.join(ROOT, 'public', 'health.html'), 'utf8'), 'unset: health page served as-is')
    }

    // ── 2. Base path SET (env read per request; normalisation) ───────────────
    process.env.PVTKRRX_BASE_PATH = 'pvtkrrx/'
    assert.equal(shared.getBasePath(), BASE, 'base path normalises to a leading slash, no trailing slash')
    process.env.PVTKRRX_BASE_PATH = '/'
    assert.equal(shared.getBasePath(), '', '"/" means no prefix')
    process.env.PVTKRRX_BASE_PATH = '/pv"tk'
    assert.equal(shared.getBasePath(), '', 'unsafe characters are refused, not injected')
    process.env.PVTKRRX_BASE_PATH = BASE

    const appConfig = await request(port, 'GET', '/app-config.json', null, proxyHeaders(port))
    assert.equal(appConfig.json?.publicBaseUrl, PUBLIC_BASE, 'public base = forwarded host + base path')
    assert.equal(appConfig.json?.basePath, BASE)

    // configure page
    const configureRes = await request(port, 'GET', '/configure', null, proxyHeaders(port))
    assert.equal(configureRes.status, 200)
    const html = configureRes.text
    assert.match(html, /<meta name="pvtkrrx-base-path" content="\/pvtkrrx">/)
    assert.match(html, /__PVTKRRX_RUNTIME_BOOTSTRAP__=\{[^<]*"publicBaseUrl":"https:\/\/alice\.argus\.feralhosting\.com\/pvtkrrx"/)
    assert.deepEqual(unprefixedAttrs(html), [], 'configure: every same-origin href/src carries the base path')
    assert.match(html, /src="\/pvtkrrx\/provider-presets\.js"/)
    assert.match(html, /src="\/pvtkrrx\/route-parity\.js"/)

    const shim = runShim(html)
    const targets = sameHostFetchTargets(html)
    assert.ok(targets.length >= 15, `configure should contain its API fetch calls (found ${targets.length})`)
    for (const target of targets) {
      shim.window.fetch(target)
    }
    for (const sent of shim.calls) {
      assert.ok(sent.startsWith(`${BASE}/`), `configure fetch target not prefixed at runtime: ${sent}`)
    }
    shim.window.fetch('https://api.example.com/x')
    shim.window.fetch('//cdn.example.com/x')
    shim.window.fetch(`${BASE}/already`)
    assert.deepEqual(shim.calls.slice(-3), ['https://api.example.com/x', '//cdn.example.com/x', `${BASE}/already`], 'shim leaves foreign/already-prefixed URLs alone')
    assert.equal(shim.window.pvtkrrxAppPath('/runbooks#other'), `${BASE}/runbooks#other`)

    // Real client functions from the page, run against a sub-path location.
    const appScriptStart = html.lastIndexOf('<script>')
    const pageScript = html.slice(appScriptStart)
    const clientCode = [
      'getConfigTokenFromPath', 'getCurrentAppOrigin', 'resolveSelfHostedInstallBase', 'appPath'
    ].map(name => extractFunction(pageScript, name)).join('\n')
    const clientSandbox = {
      URL,
      window: {
        __PVTKRRX_BASE_PATH__: BASE,
        pvtkrrxAppPath: shim.window.pvtkrrxAppPath,
        location: { href: `${PUBLIC_BASE}/SOMETOKEN/configure`, pathname: `${BASE}/SOMETOKEN/configure` }
      },
      serverRuntime: { publicBaseUrl: PUBLIC_BASE }
    }
    vm.runInNewContext(`${clientCode}\nthis.out = { token: getConfigTokenFromPath(), base: resolveSelfHostedInstallBase(), runbook: appPath('/runbooks#x') }`, clientSandbox)
    assert.equal(clientSandbox.out.token, 'SOMETOKEN', 'client: token-from-path survives the base path')
    assert.equal(clientSandbox.out.base.ok, true)
    assert.equal(clientSandbox.out.base.baseUrl, PUBLIC_BASE, 'client: install base carries the base path')
    assert.equal(clientSandbox.out.runbook, `${BASE}/runbooks#x`)
    clientSandbox.window = {
      __PVTKRRX_BASE_PATH__: '',
      location: { href: 'https://seedbox.example.com/SOMETOKEN/configure', pathname: '/SOMETOKEN/configure' }
    }
    clientSandbox.serverRuntime = { publicBaseUrl: 'https://seedbox.example.com' }
    vm.runInNewContext(`${clientCode}\nthis.out = { token: getConfigTokenFromPath(), base: resolveSelfHostedInstallBase(), runbook: appPath('/runbooks#x') }`, clientSandbox)
    assert.equal(clientSandbox.out.token, 'SOMETOKEN', 'client unset: token-from-path unchanged')
    assert.equal(clientSandbox.out.base.baseUrl, 'https://seedbox.example.com', 'client unset: install base unchanged')
    assert.equal(clientSandbox.out.base.origin, 'https://seedbox.example.com')
    assert.equal(clientSandbox.out.runbook, '/runbooks#x')

    // Other pages the server serves to a browser.
    const health = await request(port, 'GET', '/health', null, proxyHeaders(port, { Accept: 'text/html' }))
    assert.equal(health.status, 200)
    assert.deepEqual(unprefixedAttrs(health.text), [], 'health: every same-origin href/src carries the base path')
    assert.match(health.text, /pvtkrrx-base-path/)
    const home = await request(port, 'GET', '/', null, proxyHeaders(port, { Accept: 'text/html' }))
    assert.equal(home.status, 200)
    assert.deepEqual(unprefixedAttrs(home.text), [], 'home: every same-origin href/src carries the base path')
    for (const page of ['/runbooks', '/sports', '/faq']) {
      const pageRes = await request(port, 'GET', page, null, proxyHeaders(port, { Accept: 'text/html' }))
      assert.equal(pageRes.status, 200, `${page} should serve`)
      assert.deepEqual(unprefixedAttrs(pageRes.text), [], `${page}: every same-origin href/src carries the base path`)
    }

    // Bootstrap manifest.
    const bootstrap = await request(port, 'GET', '/manifest.json', null, proxyHeaders(port))
    assert.equal(bootstrap.status, 200)
    assert.equal(bootstrap.json?.logo, `${PUBLIC_BASE}/logo.png`)
    assertProxyUrlsPrefixed('bootstrap manifest', bootstrap.json)

    // A request through the proxy is NOT "same host" just because nginx sits
    // on loopback: saving needs the self-host password.
    const csrf = readCsrf(configureRes.headers['set-cookie'])
    const serverConfigBody = {
      jackettUrl: 'http://127.0.0.1:9696',
      jackettApiKey: 'seedbox-key',
      qbitUrl: 'http://127.0.0.1:8080',
      qbitUsername: 'demo',
      qbitPassword: 'secret',
      provider: 'custom',
      fileServerUrl: '',
      fileServerAuth: '',
      maxResults: 50,
      lanPairEnabled: false,
      lanPairRequired: false
    }
    const anonSave = await request(port, 'POST', '/server-config', serverConfigBody, proxyHeaders(port, {
      Cookie: csrf.cookie, 'X-PVTKRRX-CSRF': csrf.token
    }))
    assert.equal(anonSave.status, 401, 'proxied anonymous request must not get same-host admin rights')
    const save = await request(port, 'POST', '/server-config', serverConfigBody, proxyHeaders(port, {
      Cookie: csrf.cookie, 'X-PVTKRRX-CSRF': csrf.token, 'X-PVTKRRX-Admin-Token': adminToken
    }))
    assert.equal(save.status, 200, `save with self-host password should work through the proxy (${save.text})`)

    const anonAlias = await request(port, 'GET', '/selfhost/manifest.json?mode=hosted', null, proxyHeaders(port))
    assert.equal(anonAlias.status, 403, 'proxied anonymous request must not use the owner-only /selfhost alias')
    const routeManifest = await request(port, 'GET', '/selfhost/manifest.json?mode=hosted', null, proxyHeaders(port, {
      'X-PVTKRRX-Admin-Token': adminToken
    }))
    assert.equal(routeManifest.status, 200, `route manifest (${routeManifest.text.slice(0, 200)})`)
    const routeUrls = assertProxyUrlsPrefixed('route manifest', routeManifest.json)
    console.log(`[smoke:base-path] route manifest proxy-host URLs checked: ${routeUrls.length}`)

    // Install / configure links from a Stremio link session, and its redirect.
    const linkSession = await request(port, 'POST', '/auth/stremio/link-session', {
      configAlias: 'selfhost', installMode: 'hosted', installTarget: 'seedbox'
    }, proxyHeaders(port, { Cookie: csrf.cookie, 'X-PVTKRRX-CSRF': csrf.token, 'X-PVTKRRX-Admin-Token': adminToken }))
    assert.equal(linkSession.status, 200, `link session (${linkSession.text})`)
    assert.ok(String(linkSession.json?.install?.addonUrl || '').startsWith(`${PUBLIC_BASE}/selfhost/manifest.json?`), `install addonUrl: ${linkSession.json?.install?.addonUrl}`)
    assert.ok(String(linkSession.json?.install?.stremioUrl || '').startsWith(`stremio://${PUBLIC_HOST}${BASE}/selfhost/manifest.json?`), `install stremioUrl: ${linkSession.json?.install?.stremioUrl}`)
    assert.ok(String(linkSession.json?.configureUrl || '').startsWith(`${PUBLIC_BASE}/selfhost/configure`), `configureUrl: ${linkSession.json?.configureUrl}`)
    assert.ok(String(linkSession.json?.browserLinkUrl || '').startsWith(`${PUBLIC_BASE}/auth/stremio/link/`))
    assertProxyUrlsPrefixed('link session', linkSession.json)

    const linkRedirect = await request(port, 'GET', `/auth/stremio/link/${encodeURIComponent(linkSession.json.sessionToken)}`, null, proxyHeaders(port))
    assert.equal(linkRedirect.status, 302)
    assert.ok(String(linkRedirect.headers.location || '').startsWith(`${PUBLIC_BASE}/selfhost/configure`), `redirect lost prefix: ${linkRedirect.headers.location}`)

    // Stream / file / playback URL bases.
    const proxiedReq = {
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': PUBLIC_HOST },
      protocol: 'http',
      get: () => `127.0.0.1:${port}`
    }
    const playbackBase = shared.getPlaybackBaseUrl(proxiedReq)
    assert.equal(playbackBase, PUBLIC_BASE, 'playback/file base carries the base path')
    assert.equal(shared.getPublicBaseUrl(proxiedReq), PUBLIC_BASE)
    const { buildPlaybackFileUrl } = require('../src/utils/fileServing')
    const fileUrl = buildPlaybackFileUrl({}, 'selfhost', playbackBase, 'a'.repeat(40), { hash: 'a'.repeat(40), save_path: '/data', content_path: '/data/x.mkv', name: 'x' }, 'x.mkv', {})
    assert.ok(String(fileUrl || '').startsWith(`${PUBLIC_BASE}/selfhost/file/`), `file URL: ${fileUrl}`)
    assert.equal(
      debrid._qbitFallbackPath({ params: { config: 'selfhost' } }, {
        qbitFallback: { token: 'tok', configDigest: require('node:crypto').createHash('sha256').update('selfhost').digest('hex') }
      }),
      `${BASE}/selfhost/playback/tok`,
      'debrid->qBit fallback redirect carries the base path'
    )

    // Configured dedicated public base: prefix applied; brand host: never.
    process.env.PVTKRRX_PUBLIC_BASE_URL = `https://${PUBLIC_HOST}`
    assert.equal(shared.getPublicBaseUrl(proxiedReq), PUBLIC_BASE, 'configured own-host base gets the base path')
    process.env.PVTKRRX_PUBLIC_BASE_URL = 'https://www.pvtkrrx.cc'
    process.env.PVTKRRX_PLAYBACK_BASE_URL = 'https://www.pvtkrrx.cc'
    assert.equal(shared.getPublicBaseUrl(proxiedReq), 'https://www.pvtkrrx.cc', 'Canonical Hostname Lock: brand base stays exactly www.pvtkrrx.cc')
    assert.equal(shared.getPlaybackBaseUrl(proxiedReq), PUBLIC_BASE, 'brand-pinned playback still resolves to this box under its sub-path')
    delete process.env.PVTKRRX_PUBLIC_BASE_URL
    delete process.env.PVTKRRX_PLAYBACK_BASE_URL
  } finally {
    delete process.env.PVTKRRX_BASE_PATH
    await new Promise(resolve => server.close(resolve))
  }

  // ── 3. Hosted relay runtime ignores PVTKRRX_BASE_PATH entirely ────────────
  const hostedProbe = spawnSync(process.execPath, ['-e', `
    const shared = require(${JSON.stringify(path.join(ROOT, 'src', 'lib', 'shared'))})
    const req = { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'www.pvtkrrx.cc' }, protocol: 'http', get: () => 'www.pvtkrrx.cc' }
    process.stdout.write(JSON.stringify({ base: shared.getBasePath(), pub: shared.getPublicBaseUrl(req), play: shared.getPlaybackBaseUrl(req) }))
    process.exit(0)
  `], {
    env: {
      ...process.env,
      PVTKRRX_SELF_HOST_MODE: '',
      PVTKRRX_HOSTED_RELAY: 'true',
      PVTKRRX_BASE_PATH: BASE,
      PVTKRRX_PUBLIC_BASE_URL: 'https://www.pvtkrrx.cc',
      PVTKRRX_PLAYBACK_BASE_URL: 'https://www.pvtkrrx.cc',
      PVTKRRX_RUNTIME_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'pvtkrrx-basepath-hosted-'))
    },
    encoding: 'utf8',
    timeout: 60000
  })
  assert.equal(hostedProbe.status, 0, `hosted probe failed: ${hostedProbe.stderr}`)
  const hosted = JSON.parse(String(hostedProbe.stdout || '').trim().split('\n').pop())
  assert.deepEqual(hosted, { base: '', pub: 'https://www.pvtkrrx.cc', play: 'https://www.pvtkrrx.cc' }, 'hosted relay is unaffected by PVTKRRX_BASE_PATH')

  console.log('Smoke base-path passed')
}

run().then(() => process.exit(0)).catch((error) => {
  console.error('Smoke base-path failed')
  console.error(error)
  process.exit(1)
})
