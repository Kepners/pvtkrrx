// Shared-seedbox guard regressions (Feral and similar).
//
// On a shared box other customers can reach this box's 127.0.0.1 ports
// directly, and a reverse proxy makes every internet request arrive from
// loopback too. These checks pin the rules that stop either of them getting
// the owner's rights or the owner's saved config:
//   1. On a self-host server, /local/ is locked like /selfhost/.
//   2. In sub-path mode, or "proxy" front-door mode even at a root URL,
//      loopback is never "the owner" by network position.
//   3. Without either, a plain self-host server behaves as before.
//   4. The installer refuses a web-address path it cannot serve, writes the
//      keep-alive so it only sees this user's processes, and keeps .env owner-only.
//   5. No hourly background sports searches unless the owner asks.
//   6. On old Linux, sharp is never loaded (it would crash the whole app).
//   7. Setup prints real file paths but still hides secrets.
//   8. On Feral only, PVTKRRX also listens on 10.0.0.1, where Feral's web server can reach it.
'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

process.env.ENCRYPTION_SECRET = 'shared-host-smoke-secret-1234567890123456789'
process.env.AUTH_TOKEN_SECRET = 'shared-host-auth-secret-1234567890123456789'
process.env.PVTKRRX_SELF_HOST_MODE = 'true'
delete process.env.PVTKRRX_HOSTED_RELAY
delete process.env.PVTKRRX_BASE_PATH
delete process.env.PVTKRRX_SELF_HOST_HTTPS_MODE
process.env.PVTKRRX_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pvtkrrx-sharedhost-'))

const shared = require('../src/lib/shared')
const installer = require('../scripts/server-installer')
const noRoot = require('../scripts/installer-noroot')

function fakeReq({ ip = '127.0.0.1', config = 'local', headers = {} } = {}) {
  return {
    params: { config },
    headers,
    socket: { remoteAddress: ip },
    connection: { remoteAddress: ip },
    get(name) { return headers[String(name).toLowerCase()] }
  }
}

function runWithConfig(req) {
  return new Promise(resolve => {
    const res = {
      statusCode: 200,
      setHeader() {},
      status(code) { this.statusCode = code; return this },
      json(body) { resolve({ status: this.statusCode, body }) },
      send(body) { resolve({ status: this.statusCode, body }) }
    }
    Promise.resolve(shared.withConfig(req, res, () => resolve({ status: 200, next: true })))
      .catch(error => resolve({ status: 500, error }))
  })
}

function adminToken() {
  const file = path.join(process.env.PVTKRRX_RUNTIME_DIR, 'server-admin-token')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : ''
}

async function main() {
  // 3. Baseline: plain self-host server, loopback is still the owner.
  assert.equal(shared.isSameHostRequest(fakeReq()), true, 'plain self-host: loopback stays owner')
  assert.equal((await runWithConfig(fakeReq({ config: 'local' }))).status, 200, 'plain self-host: owner on loopback can use /local/')

  // 1. /local/ from the internet is locked like /selfhost/.
  const remoteLocal = await runWithConfig(fakeReq({ ip: '203.0.113.9', config: 'local' }))
  assert.equal(remoteLocal.status, 403, '/local/ from a remote IP must be refused on a self-host server')
  const remoteSelfhost = await runWithConfig(fakeReq({ ip: '203.0.113.9', config: 'selfhost' }))
  assert.equal(remoteSelfhost.status, 403, '/selfhost/ from a remote IP stays refused')
  const token = adminToken()
  assert.ok(token, 'self-host admin token file exists')
  const remoteWithToken = await runWithConfig(fakeReq({ ip: '203.0.113.9', config: 'local', headers: { 'x-pvtkrrx-admin-token': token } }))
  assert.equal(remoteWithToken.status, 200, 'the owner with the admin token can still use /local/')

  // 2a. Sub-path mode: a co-tenant on loopback with no proxy headers is not the owner.
  process.env.PVTKRRX_BASE_PATH = '/pvtkrrx'
  assert.equal(shared.isSameHostRequest(fakeReq()), false, 'sub-path mode: bare loopback is not the owner')
  assert.equal((await runWithConfig(fakeReq({ config: 'local' }))).status, 403, 'sub-path mode: co-tenant on loopback cannot use /local/')
  delete process.env.PVTKRRX_BASE_PATH

  // 2b. Proxy front-door at a ROOT URL (no base path): still never the owner.
  process.env.PVTKRRX_SELF_HOST_HTTPS_MODE = 'proxy'
  assert.equal(shared.isSameHostRequest(fakeReq({ headers: { 'x-forwarded-for': '8.8.8.8' } })), false, 'proxy mode at root: proxied request is not the owner')
  assert.equal(shared.isSameHostRequest(fakeReq()), false, 'proxy mode at root: bare loopback is not the owner')
  delete process.env.PVTKRRX_SELF_HOST_HTTPS_MODE
  assert.equal(shared.isSameHostRequest(fakeReq()), true, 'back to plain mode: loopback is owner again')

  // 4a. Installer refuses an unservable path, and builds nginx from the same path.
  assert.throws(
    () => installer.buildProxyEnvUpdates('proxy', 'https://alice.argus.feralhosting.com/my%20app', {}),
    /can only use letters/,
    'installer must refuse a path the app would silently ignore'
  )
  const custom = noRoot.planFeralNginxConf(fs.mkdtempSync(path.join(os.tmpdir(), 'pvtkrrx-home-')), 23456, {}, '/stremio')
  assert.match(custom.body, /location \/stremio\/ \{/, 'nginx route follows the chosen path')

  // 4b. Keep-alive only sees this user's processes, and creates files owner-only.
  const script = noRoot.buildKeepaliveScript({ appDir: '/home/alice/apps/pvtkrrx', nodePath: '/home/alice/.local/node/bin/node', scriptPath: '/home/alice/k.sh', logPath: '/home/alice/p.log' })
  assert.match(script, /umask 077/, 'keep-alive sets umask 077')
  assert.match(script, /pgrep -u "\$\(id -u\)" -f/, 'keep-alive pgrep is limited to this user')
  assert.doesNotMatch(script, /pkill -f/, 'every pkill is limited to this user')

  // 4c. .env is written owner-only (POSIX only; Windows has no mode bits).
  if (process.platform !== 'win32') {
    const envFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pvtkrrx-env-')), '.env')
    installer.updateDotEnvFile(envFile, { PVTKRRX_SELF_HOST_PASSWORD: 'x' })
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600, '.env must be 0600')
  }

  // 5. No background sports searches against the owner's trackers unless asked.
  const { scheduleSportsCatalogPrewarm } = require('../src/utils/sportsCatalogPrewarm')
  const prowlarrConfig = { jackettUrl: 'http://127.0.0.1:9696', jackettApiKey: 'smoke-key' }
  const quietLogger = { log() {}, warn() {}, error() {} }
  delete process.env.PVTKRRX_SPORTS_PREWARM
  // Same arguments the boot and config-save paths used to pass on a self-host server.
  const defaultRun = await scheduleSportsCatalogPrewarm(prowlarrConfig, quietLogger, 'smoke-boot', { defaultEnabled: true })
  assert.equal(defaultRun?.skipped, true, 'self-host server must not run hourly sports searches by default')
  const indexSource = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8')
  assert.doesNotMatch(indexSource, /scheduleSportsCatalogPrewarm\([^)]*defaultEnabled/, 'no caller may switch sports prewarm on by default')
  process.env.PVTKRRX_SPORTS_PREWARM = 'true'
  const optedIn = await scheduleSportsCatalogPrewarm(prowlarrConfig, quietLogger, 'smoke-boot', { delayMs: 3600000, intervalMs: 0 })
  assert.equal(optedIn?.scheduled, true, 'owner can still switch sports prewarm on')
  delete process.env.PVTKRRX_SPORTS_PREWARM

  // 6. Old Linux (Feral runs glibc 2.24): sharp must not be loaded, because it
  //    segfaults the whole app with an empty log. PVTKRRX runs without posters.
  const sharpLoader = require('../src/utils/sharpLoader')
  assert.match(sharpLoader.sharpBlockedReason('2.24'), /glibc 2\.24/, 'glibc 2.24 must block sharp')
  assert.match(sharpLoader.sharpBlockedReason('2.9'), /glibc 2\.9/, 'version compare is numeric, not text')
  assert.equal(sharpLoader.sharpBlockedReason('2.26'), '', 'glibc 2.26 can load sharp')
  assert.equal(sharpLoader.sharpBlockedReason('2.31'), '', 'newer glibc can load sharp')
  assert.equal(sharpLoader.sharpBlockedReason(''), '', 'non-Linux or musl is left to sharp itself')
  const artworkSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'handlers', 'sportsArtworkProxy.js'), 'utf8')
  assert.doesNotMatch(artworkSource, /require\(['"]sharp['"]\)/, 'sharp is only ever loaded through sharpLoader')

  // 7. Setup shows real file paths (the log, the keep-alive script) and still
  //    hides secrets, even after the app's own code has loaded.
  const { spawnSync } = require('node:child_process')
  const probe = spawnSync(process.execPath, ['-e', [
    "require('./scripts/server-installer')",
    "require('./src/lib/shared')",
    "console.log('Log: /media/sdk1/home/bob/apps/pvtkrrx/data/pvtkrrx/pvtkrrx.log')",
    "console.log('Prowlarr: http://seedbox.example.com:9696/api?apikey=s3cretkey')"
  ].join(';')], { cwd: path.join(__dirname, '..'), encoding: 'utf8', env: { ...process.env } })
  assert.equal(probe.status, 0, `setup console probe failed: ${probe.stderr}`)
  assert.match(probe.stdout, /Log: \/media\/sdk1\/home\/bob\/apps\/pvtkrrx\/data\/pvtkrrx\/pvtkrrx\.log/, 'setup must print the real log path')
  assert.doesNotMatch(probe.stdout, /s3cretkey/, 'setup must still hide secrets')

  // 8. Feral's web server cannot see the account's 127.0.0.1 and reaches
  //    account apps at 10.0.0.1. On Feral only, PVTKRRX also listens there and
  //    the nginx route points there. Nothing changes on any other server.
  const feralLoopback = () => ({ lo: [{ address: '127.0.0.1' }, { address: '10.0.0.1' }] })
  const plainLoopback = () => ({ lo: [{ address: '127.0.0.1' }] })
  assert.deepEqual(installer.buildFeralEnvUpdates(true, {}, { networkInterfaces: feralLoopback }), { PVTKRRX_EXTRA_LISTEN_HOST: '10.0.0.1' }, 'Feral: listen on 10.0.0.1 too')
  assert.deepEqual(installer.buildFeralEnvUpdates(false, {}), {}, 'non-Feral server: no new setting at all')
  assert.deepEqual(installer.buildFeralEnvUpdates(false, { PVTKRRX_EXTRA_LISTEN_HOST: '10.0.0.1' }), { PVTKRRX_EXTRA_LISTEN_HOST: '' }, 'moved off Feral: stale setting cleared')
  assert.equal(noRoot.feralUpstreamHost({ networkInterfaces: plainLoopback }), '', 'no 10.0.0.1 on this server: no extra address')
  assert.match(noRoot.buildFeralNginxConf(35014, '/pvtkrrx', noRoot.feralUpstreamHost({ networkInterfaces: feralLoopback })), /proxy_pass http:\/\/10\.0\.0\.1:35014\/;/, 'Feral nginx route points at 10.0.0.1')
  assert.match(noRoot.buildFeralNginxConf(35014, '/pvtkrrx'), /proxy_pass http:\/\/127\.0\.0\.1:35014\/;/, 'without 10.0.0.1 the route stays on 127.0.0.1')
  assert.match(indexSource, /PVTKRRX_EXTRA_LISTEN_HOST/, 'the app opens the extra listener only when the setting is present')

  console.log('Smoke shared-host guard passed')
}

main().then(() => process.exit(0)).catch(error => {
  console.error(error)
  process.exit(1)
})
