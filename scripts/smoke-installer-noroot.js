// Smoke: `npm run server:setup` on a box with no root (Feral Hosting first).
// Drives the pure helpers against a temp HOME. Never runs crontab, nginx or sudo.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { spawnSync } = require('node:child_process')

// SMOKE_INSTALLER_PATH lets this run against an older installer to prove the
// checks fail without the fix.
const installerPath = process.env.SMOKE_INSTALLER_PATH
  ? path.resolve(process.env.SMOKE_INSTALLER_PATH)
  : path.join(__dirname, 'server-installer.js')
const installer = require(installerPath)
const noRoot = require('./installer-noroot')

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`PASS ${name}`)
  } catch (error) {
    results.push({ name, ok: false })
    console.log(`FAIL ${name}`)
    console.log(`  ${String(error && error.message || error).split('\n').join('\n  ')}`)
  }
}

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pvtkrrx-noroot-'))
}

async function run() {
  const appDir = '/media/sdk1/alice/pvtkrrx'
  const nodePath = '/media/sdk1/alice/.nvm/versions/node/v22.11.0/bin/node'
  const scriptPath = '/media/sdk1/alice/pvtkrrx/data/pvtkrrx/pvtkrrx-keepalive.sh'

  await check('crontab merge adds the line once and keeps every other line', () => {
    const existing = [
      '# Feral apps',
      "*/5 * * * * bash -c '[[ $(pgrep -f qbittorrent-nox) ]] || screen -dmS qbit qbittorrent-nox'",
      'MAILTO=""',
      ''
    ].join('\n')
    const first = noRoot.mergeCrontab(existing, scriptPath)
    assert.equal(first.changed, true)
    const lines = first.text.trimEnd().split('\n')
    assert.deepEqual(lines.slice(0, 3), existing.trimEnd().split('\n'))
    assert.equal(lines[3], noRoot.buildCronLine(scriptPath))
    assert.match(lines[3], /^\*\/5 \* \* \* \* /)
    const second = noRoot.mergeCrontab(first.text, scriptPath)
    assert.equal(second.changed, false)
    assert.equal(second.text, first.text)
    const fromEmpty = noRoot.mergeCrontab('', scriptPath)
    assert.equal(fromEmpty.text, `${noRoot.buildCronLine(scriptPath)}\n`)
    // A commented-out copy does not count as installed.
    const commented = noRoot.mergeCrontab(`# ${noRoot.buildCronLine(scriptPath)}\n`, scriptPath)
    assert.equal(commented.changed, true)
    const removed = noRoot.removeFromCrontab(first.text, scriptPath)
    assert.equal(removed.changed, true)
    assert.equal(removed.text, existing)
  })

  await check('keep-alive script only ever matches this app path', () => {
    const body = noRoot.buildKeepaliveScript({ appDir, nodePath, scriptPath, logPath: `${appDir}/data/pvtkrrx/pvtkrrx.log` })
    const match = noRoot.buildProcessMatch(nodePath, `${appDir}/index.js`)
    assert.ok(body.includes(`MATCH='${match}'`), 'script must embed the anchored match')
    const re = new RegExp(match)
    assert.ok(re.test(`${nodePath} ${appDir}/index.js`))
    assert.ok(!re.test(`${nodePath} /media/sdk1/alice/other-app/index.js`), 'must not match another app')
    assert.ok(!re.test(`${nodePath} /media/sdk1/alice/pvtkrrx-old/index.js`), 'must not match a second checkout')
    assert.ok(!re.test(`${nodePath} ${appDir}/index.jsx`))
    assert.ok(!re.test(`SCREEN -dmS pvtkrrx /bin/bash -c cd '${appDir}' && exec '${nodePath}' '${appDir}/index.js'`), 'must not match the screen wrapper')
    assert.ok(!re.test(`${nodePath.replace('.', 'X')} ${appDir}/index.js`), 'dots in paths must be literal')
    assert.match(body, /screen -dmS "\$SCREEN_NAME"/)
    assert.match(body, /nohup /)
    assert.match(body, /restart\) restart_app/)
    assert.match(body, /stop\) stop_app/)
    assert.ok(!/sudo/.test(body), 'keep-alive script must never call sudo')
    const bash = spawnSync('bash', ['-n'], { input: body, encoding: 'utf8' })
    if (!bash.error) assert.equal(bash.status, 0, `bash -n failed: ${bash.stderr}`)
  })

  await check('Feral nginx conf strips the /pvtkrrx prefix and disables buffering', () => {
    const conf = noRoot.buildFeralNginxConf(23456)
    assert.match(conf, /location \/pvtkrrx\/ \{/)
    assert.match(conf, /proxy_pass http:\/\/127\.0\.0\.1:23456\/;/)
    for (const line of [
      'proxy_set_header Host $host;',
      'proxy_set_header X-Forwarded-Host $host;',
      'proxy_set_header X-Forwarded-Proto https;',
      'proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
      'proxy_http_version 1.1;',
      'proxy_buffering off;',
      'proxy_request_buffering off;',
      'proxy_read_timeout 3600s;'
    ]) assert.ok(conf.includes(line), `missing: ${line}`)
  })

  await check('Feral nginx conf is never overwritten without asking', () => {
    const home = tempHome()
    const created = noRoot.planFeralNginxConf(home, 23456)
    assert.equal(created.action, 'create')
    let reloads = 0
    const reloadNginx = () => { reloads += 1; return { ok: true, output: '' } }
    noRoot.applyFeralNginxConf(created, home, { reloadNginx })
    assert.equal(fs.readFileSync(created.path, 'utf8'), noRoot.buildFeralNginxConf(23456))
    assert.equal(noRoot.planFeralNginxConf(home, 23456).action, 'unchanged')
    fs.writeFileSync(created.path, '# my own pvtkrrx route\n')
    const conflict = noRoot.planFeralNginxConf(home, 23456)
    assert.equal(conflict.action, 'conflict')
    noRoot.applyFeralNginxConf(conflict, home, { reloadNginx })
    assert.equal(fs.readFileSync(created.path, 'utf8'), '# my own pvtkrrx route\n', 'conflict must keep the user file')
    assert.equal(reloads, 2)
  })

  await check('Feral is detected by hostname or by the per-user nginx folder', () => {
    const plain = tempHome()
    const notFeral = noRoot.detectFeral({ home: plain, fqdn: () => 'vps1.example.com', user: 'alice' })
    assert.equal(notFeral.isFeral, false)
    const byHost = noRoot.detectFeral({ home: plain, fqdn: () => 'sparrow.feralhosting.com', user: 'alice' })
    assert.equal(byHost.isFeral, true)
    assert.equal(byHost.publicBaseUrl, 'https://alice.sparrow.feralhosting.com/pvtkrrx')
    const feralHome = tempHome()
    fs.mkdirSync(path.join(feralHome, '.nginx', 'conf.d', '000-default-server.d'), { recursive: true })
    fs.writeFileSync(path.join(feralHome, '.nginx', 'nginx.conf'), '')
    const byNginx = noRoot.detectFeral({ home: feralHome, fqdn: () => 'sparrow', user: 'alice' })
    assert.equal(byNginx.isFeral, true)
    assert.equal(byNginx.host, 'sparrow.feralhosting.com')
    assert.equal(byNginx.publicBaseUrl, 'https://alice.sparrow.feralhosting.com/pvtkrrx')
  })

  await check('Feral qBittorrent is pre-filled from its own config port', () => {
    const home = tempHome()
    assert.equal(noRoot.feralQbitDefaultUrl(home), '')
    const confDir = path.join(home, '.config', 'qBittorrent')
    fs.mkdirSync(confDir, { recursive: true })
    fs.writeFileSync(path.join(confDir, 'qBittorrent.conf'), '[Preferences]\nWebUI\\Port=9001\nWebUI\\Address=127.0.0.1\n')
    assert.equal(noRoot.feralQbitDefaultUrl(home), 'http://127.0.0.1:9001')
    fs.writeFileSync(path.join(confDir, 'qBittorrent.conf'), '[Preferences]\nWebUI\\Port=12345\n')
    assert.equal(noRoot.feralQbitDefaultUrl(home), 'http://127.0.0.1:12345')
  })

  await check('privilege detection and the install plan never plan a root step without root', () => {
    assert.equal(noRoot.detectPrivilege({ platform: 'linux', getuid: () => 0 }), 'root')
    assert.equal(noRoot.detectPrivilege({ platform: 'linux', getuid: () => 1000, commandExists: () => false }), 'none')
    assert.equal(noRoot.detectPrivilege({ platform: 'linux', getuid: () => 1000, commandExists: () => true, sudoProbe: () => ({ status: 0 }) }), 'sudo')
    assert.equal(noRoot.detectPrivilege({ platform: 'linux', getuid: () => 1000, commandExists: () => true, sudoProbe: () => ({ status: 1 }) }), 'sudo-password')

    for (const scenario of [
      { privilege: 'none', feral: false },
      { privilege: 'sudo-password', feral: false, userSaysSudoWorks: false },
      { privilege: 'sudo', feral: true },
      { privilege: 'sudo-password', feral: true }
    ]) {
      const plan = installer.resolveInstallerPlan({ platform: 'linux', providersMissing: true, ...scenario })
      assert.equal(plan.rootAllowed, false, JSON.stringify(scenario))
      assert.equal(plan.bootstrap, false, `bootstrap planned for ${JSON.stringify(scenario)}`)
      assert.equal(plan.systemd, false)
      assert.equal(plan.caddy, false)
      assert.equal(plan.keepalive, true)
      assert.equal(plan.feralNginx, scenario.feral)
    }
    // Normal VPS behaviour is unchanged.
    for (const privilege of ['root', 'sudo', 'sudo-password']) {
      const plan = installer.resolveInstallerPlan({ platform: 'linux', providersMissing: true, privilege, feral: false })
      assert.equal(plan.rootAllowed, true)
      assert.equal(plan.bootstrap, true)
      assert.equal(plan.systemd, true)
      assert.equal(plan.keepalive, false)
    }
    assert.equal(installer.resolveHttpsModeForPrivilege('domain', false), 'proxy')
    assert.equal(installer.resolveHttpsModeForPrivilege('freedns', false), 'proxy')
    assert.equal(installer.resolveHttpsModeForPrivilege('skip', false), 'skip')
    assert.equal(installer.resolveHttpsModeForPrivilege('domain', true), 'domain')
  })

  await check('no root command runs once setup knows there is no root', () => {
    const calls = []
    const original = installer.rootAccess.execFileSync
    installer.rootAccess.execFileSync = (...args) => { calls.push(args) }
    try {
      installer.setRootAccessAllowed(false)
      assert.throws(() => installer.runAsRoot('systemctl', ['daemon-reload']), /no root access/i)
      assert.throws(() => installer.runAsRoot('install', ['-m', '0644', 'a', '/etc/systemd/system/x']), /no root access/i)
      assert.equal(calls.length, 0, 'execFileSync must not be reached')
    } finally {
      installer.setRootAccessAllowed(true)
      installer.rootAccess.execFileSync = original
    }
  })

  await check('Feral URLs keep the /pvtkrrx base everywhere they are printed or saved', () => {
    const base = 'https://alice.sparrow.feralhosting.com/pvtkrrx'
    assert.equal(installer.deriveDisplayOrigin(base, 23456, 'proxy'), base)
    assert.equal(installer.deriveDisplayOrigin('https://seedbox.example.com', 7000, 'domain'), 'https://seedbox.example.com')
    assert.equal(
      installer.buildServerAdminBootstrapUrl(base, 'tok'),
      `${base}/configure#serverPassword=tok&serverAdminToken=tok`
    )
    assert.equal(installer.resolveInstallPlaybackBaseUrl('', base, 'proxy'), base)
    assert.deepEqual(installer.buildProxyEnvUpdates('proxy', base, {}), {
      PVTKRRX_BASE_PATH: '/pvtkrrx',
      PVTKRRX_TRUST_PROXY: 'true',
      PVTKRRX_LISTEN_HOST: '127.0.0.1'
    })
    assert.deepEqual(installer.buildProxyEnvUpdates('domain', 'https://x.example.com', {}), {})
    assert.deepEqual(installer.buildProxyEnvUpdates('domain', 'https://x.example.com', { PVTKRRX_BASE_PATH: '/pvtkrrx' }), { PVTKRRX_BASE_PATH: '' })
    assert.equal(
      installer.ensureOriginListed('http://localhost:23456', base),
      'https://alice.sparrow.feralhosting.com, http://localhost:23456'
    )
    assert.equal(installer.normalizeSelfHostHttpsMode('feral'), 'proxy')
  })

  await check('free port picker stays in the shared-server range and skips busy ports', async () => {
    const busy = new Set([20000, 20001])
    let i = 0
    const seq = [0, 0.00005, 0.5]
    const port = await noRoot.pickFreePort({
      random: () => seq[i++ % seq.length],
      canBind: async (p) => !busy.has(p)
    })
    assert.ok(port >= noRoot.FERAL_PORT_MIN && port <= noRoot.FERAL_PORT_MAX)
    assert.ok(!busy.has(port))
    const real = await noRoot.pickFreePort()
    assert.ok(real >= 20000 && real <= 39999)
  })

  await check('keep-alive install is idempotent, starts the app and reports PASS', async () => {
    const home = tempHome()
    const runtimeDir = path.join(home, 'pvtkrrx', 'data', 'pvtkrrx')
    const server = http.createServer((req, res) => {
      if (req.url !== '/manifest.json') { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'com.kepners.pvtkrrx.bootstrap', name: 'PVTKRR' }))
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    let crontab = 'MAILTO=""\n'
    let writes = 0
    const scriptCalls = []
    const deps = {
      readCrontab: () => crontab,
      writeCrontab: (text) => { writes += 1; crontab = text },
      runScript: (p, arg) => { scriptCalls.push(arg); return { status: 0, output: 'PVTKRRX started.' } }
    }
    try {
      const first = await noRoot.installUserKeepalive({ appDir: path.join(home, 'pvtkrrx'), runtimeDir, nodePath, port, restart: true, timeoutMs: 5000, intervalMs: 100 }, deps)
      assert.equal(first.running, true)
      assert.equal(first.cronAdded, true)
      assert.ok(fs.existsSync(first.scriptPath))
      const second = await noRoot.installUserKeepalive({ appDir: path.join(home, 'pvtkrrx'), runtimeDir, nodePath, port, timeoutMs: 5000, intervalMs: 100 }, deps)
      assert.equal(second.cronAdded, false)
      assert.equal(writes, 1, 'crontab must only be written once')
      assert.equal(crontab.split('\n').filter((l) => l.includes(first.scriptPath)).length, 1)
      assert.ok(crontab.startsWith('MAILTO=""\n'))
      assert.deepEqual(scriptCalls, ['restart', 'start'])
    } finally {
      server.close()
    }
    const down = await noRoot.installUserKeepalive({ appDir: path.join(home, 'pvtkrrx'), runtimeDir, nodePath, port: 1, timeoutMs: 600, intervalMs: 100 }, {
      ...deps,
      readCrontab: () => { throw new Error('crontab is not available') }
    })
    assert.equal(down.running, false, 'a dead port must report FAIL, not PASS')
    assert.equal(down.cronOk, false)

    // Another user's app on the same port must not count as PVTKRRX running.
    const other = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>someone else</h1>') })
    await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve))
    try {
      const wrong = await noRoot.installUserKeepalive({ appDir: path.join(home, 'pvtkrrx'), runtimeDir, nodePath, port: other.address().port, timeoutMs: 600, intervalMs: 100 }, deps)
      assert.equal(wrong.running, false, 'a different app answering must report FAIL')
      assert.match(wrong.probe.error, /not PVTKRRX|not a PVTKRRX/)
    } finally {
      other.close()
    }
  })

  const failed = results.filter((r) => !r.ok)
  console.log('')
  console.log(`${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length) {
    console.error('Smoke installer no-root failed')
    process.exit(1)
  }
  console.log('Smoke installer no-root passed')
}

run().catch((error) => {
  console.error('Smoke installer no-root crashed')
  console.error(error)
  process.exit(1)
})
