// No-root helpers for scripts/server-installer.js.
//
// Shared seedboxes (Feral Hosting first) give no root, sudo or apt. The
// installer used to keep PVTKRRX alive only through a systemd service, so on
// those boxes it finished with nothing running. These helpers give it a
// user-mode path instead: a keep-alive script started by cron every 5 minutes
// (the way Feral's own wiki keeps user apps alive), plus Feral's per-user nginx
// to expose it over HTTPS at https://<user>.<host>/pvtkrrx/.
//
// Everything that touches the system takes injectable deps so the smoke test
// can drive it against a temp HOME without running crontab, nginx or sudo.

const fs = require('fs')
const os = require('os')
const path = require('path')
const net = require('node:net')
const { spawnSync } = require('child_process')

const FERAL_HOST_SUFFIX = '.feralhosting.com'
const FERAL_APP_NAME = 'pvtkrrx'
const FERAL_BASE_PATH = `/${FERAL_APP_NAME}`
const KEEPALIVE_SCRIPT_NAME = 'pvtkrrx-keepalive.sh'
const KEEPALIVE_SCREEN_NAME = 'pvtkrrx'
const FERAL_PORT_MIN = 20000
const FERAL_PORT_MAX = 39999

function defaultCommandExists(command) {
  const probe = process.platform === 'win32'
    ? spawnSync('where', [command], { stdio: 'ignore' })
    : spawnSync('which', [command], { stdio: 'ignore' })
  return probe.status === 0
}

// ─── Privilege ────────────────────────────────────────────────────

// Returns one of:
//   'root'           running as uid 0
//   'sudo'           sudo works without a password (sudo -n true passed)
//   'sudo-password'  sudo exists but wants a password, so we cannot tell yet
//                    whether this account is allowed to use it
//   'none'           no sudo binary, or not on a platform with root at all
function detectPrivilege(deps = {}) {
  const platform = deps.platform || process.platform
  if (platform === 'win32') return 'none'
  const getuid = deps.getuid || (typeof process.getuid === 'function' ? () => process.getuid() : null)
  if (getuid && getuid() === 0) return 'root'
  const commandExists = deps.commandExists || defaultCommandExists
  if (!commandExists('sudo')) return 'none'
  const probe = deps.sudoProbe
    ? deps.sudoProbe()
    : spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore', timeout: 5000 })
  if (probe && probe.status === 0) return 'sudo'
  return 'sudo-password'
}

// Decide whether the installer may use root-only steps (system packages,
// systemd, Caddy). Feral never allows it, whatever sudo says.
function resolveRootAllowed(privilege, options = {}) {
  if (options.feral) return false
  if (privilege === 'root' || privilege === 'sudo') return true
  if (privilege === 'sudo-password') {
    // Interactive runs ask the user; non-interactive runs keep the old
    // behaviour (try sudo) unless told otherwise.
    if (typeof options.userSaysSudoWorks === 'boolean') return options.userSaysSudoWorks
    return true
  }
  return false
}

// ─── Feral detection ──────────────────────────────────────────────

function defaultFqdn() {
  try {
    const result = spawnSync('hostname', ['-f'], { encoding: 'utf8', timeout: 3000 })
    const text = String(result.stdout || '').trim()
    if (result.status === 0 && text) return text
  } catch (_) {}
  return os.hostname()
}

function feralNginxDir(home) {
  return path.join(home, '.nginx', 'conf.d', '000-default-server.d')
}

function detectFeral(deps = {}) {
  const home = deps.home || os.homedir()
  const existsSync = deps.existsSync || fs.existsSync
  const fqdn = String((deps.fqdn ? deps.fqdn() : defaultFqdn()) || '').trim().toLowerCase().replace(/\.$/, '')
  const user = String(deps.user || process.env.USER || os.userInfo().username || '').trim()
  const hostMatches = fqdn.endsWith(FERAL_HOST_SUFFIX)
  const nginxDir = feralNginxDir(home)
  const nginxPresent = existsSync(nginxDir)
  const isFeral = hostMatches || (nginxPresent && existsSync(path.join(home, '.nginx', 'nginx.conf')))
  if (!isFeral) {
    return { isFeral: false, user, host: fqdn, nginxDir, nginxPresent, publicBaseUrl: '' }
  }
  // Feral's own scripts use `hostname -f`. If that only gave a short name,
  // assume the standard Feral domain; the installer lets the user correct it.
  const host = hostMatches || fqdn.includes('.') ? fqdn : `${fqdn}${FERAL_HOST_SUFFIX}`
  return {
    isFeral: true,
    user,
    host,
    nginxDir,
    nginxPresent,
    publicBaseUrl: user && host ? `https://${user}.${host}${FERAL_BASE_PATH}` : ''
  }
}

function readQbitWebUiPort(configPath, readFileSync = fs.readFileSync) {
  try {
    const text = readFileSync(configPath, 'utf8')
    const match = String(text).match(/WebUI\\Port=(\d+)/)
    const port = match ? Number.parseInt(match[1], 10) : 0
    return port >= 1 && port <= 65535 ? port : 0
  } catch (_) {
    return 0
  }
}

// Feral runs qBittorrent's WebUI on 127.0.0.1:<port from its config>, usually 9001.
function feralQbitDefaultUrl(home, deps = {}) {
  const existsSync = deps.existsSync || fs.existsSync
  const configPath = path.join(home, '.config', 'qBittorrent', 'qBittorrent.conf')
  if (!existsSync(configPath)) return ''
  const port = readQbitWebUiPort(configPath, deps.readFileSync) || 9001
  return `http://127.0.0.1:${port}`
}

// ─── Ports ────────────────────────────────────────────────────────

function defaultCanBind(port) {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    server.once('error', () => resolve(false))
    // Same bind as index.js (all interfaces), so a pass here means PVTKRRX can bind too.
    server.listen(port, () => {
      server.close(() => resolve(true))
    })
  })
}

async function pickFreePort(options = {}) {
  const min = options.min || FERAL_PORT_MIN
  const max = options.max || FERAL_PORT_MAX
  const canBind = options.canBind || defaultCanBind
  const random = options.random || Math.random
  const avoid = new Set((options.avoid || []).map(Number))
  const attempts = options.attempts || 40
  for (let i = 0; i < attempts; i += 1) {
    const port = min + Math.floor(random() * (max - min + 1))
    if (avoid.has(port)) continue
    if (await canBind(port)) return port
  }
  return 0
}

// ─── Crontab ──────────────────────────────────────────────────────

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function buildCronLine(scriptPath) {
  return `*/5 * * * * /bin/bash ${shellQuote(scriptPath)} >/dev/null 2>&1`
}

function cronLineMentions(line, scriptPath) {
  const trimmed = String(line || '').trim()
  if (!trimmed || trimmed.startsWith('#')) return false
  return trimmed.includes(scriptPath)
}

// Adds the keep-alive line once. Every other line is kept exactly as it was.
function mergeCrontab(existingText, scriptPath) {
  const text = String(existingText || '')
  const lines = text.split(/\r?\n/)
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  if (lines.some((line) => cronLineMentions(line, scriptPath))) {
    return { text: lines.length ? `${lines.join('\n')}\n` : '', changed: false }
  }
  lines.push(buildCronLine(scriptPath))
  return { text: `${lines.join('\n')}\n`, changed: true }
}

function removeFromCrontab(existingText, scriptPath) {
  const lines = String(existingText || '').split(/\r?\n/)
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const kept = lines.filter((line) => !cronLineMentions(line, scriptPath))
  return {
    text: kept.length ? `${kept.join('\n')}\n` : '',
    changed: kept.length !== lines.length
  }
}

function defaultReadCrontab() {
  const result = spawnSync('crontab', ['-l'], { encoding: 'utf8' })
  if (result.error) throw new Error(`crontab is not available: ${result.error.message}`)
  if (result.status === 0) return String(result.stdout || '')
  // "no crontab for <user>" is a normal empty state.
  if (/no crontab/i.test(String(result.stderr || ''))) return ''
  throw new Error(`crontab -l failed: ${String(result.stderr || '').trim() || `exit ${result.status}`}`)
}

function defaultWriteCrontab(text) {
  const result = spawnSync('crontab', ['-'], { input: text, encoding: 'utf8' })
  if (result.error) throw new Error(`crontab is not available: ${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`crontab - failed: ${String(result.stderr || '').trim() || `exit ${result.status}`}`)
  }
}

function ensureCronEntry(scriptPath, deps = {}) {
  const readCrontab = deps.readCrontab || defaultReadCrontab
  const writeCrontab = deps.writeCrontab || defaultWriteCrontab
  const current = readCrontab()
  const merged = mergeCrontab(current, scriptPath)
  if (merged.changed) writeCrontab(merged.text)
  return { changed: merged.changed, line: buildCronLine(scriptPath) }
}

// ─── Keep-alive script ────────────────────────────────────────────

function escapeEre(value) {
  return String(value).replace(/[.[\]{}()*+?^$|\\]/g, '\\$&')
}

// Regex for `pgrep -f`, anchored to the start of the command line so it only
// ever matches `<node> <this app>/index.js` — not the screen wrapper, not a
// second PVTKRRX checkout in another folder, not any other app.
function buildProcessMatch(nodePath, entryPath) {
  return `^${escapeEre(nodePath)} ${escapeEre(entryPath)}( |$)`
}

function buildKeepaliveScript(options = {}) {
  const appDir = path.posix.normalize(String(options.appDir || '').replace(/\\/g, '/'))
  const nodePath = String(options.nodePath || 'node').replace(/\\/g, '/')
  const scriptPath = String(options.scriptPath || '').replace(/\\/g, '/')
  const logPath = String(options.logPath || '').replace(/\\/g, '/')
  const screenName = String(options.screenName || KEEPALIVE_SCREEN_NAME)
  const entryPath = `${appDir.replace(/\/+$/, '')}/index.js`
  const match = buildProcessMatch(nodePath, entryPath)
  const innerStart = `cd ${shellQuote(appDir)} && exec ${shellQuote(nodePath)} ${shellQuote(entryPath)} >> ${shellQuote(logPath)} 2>&1`
  const nodeDir = path.posix.dirname(nodePath)

  return `#!/usr/bin/env bash
# PVTKRRX keep-alive. Written by \`npm run server:setup\`; safe to re-run.
# Cron runs this every 5 minutes and starts PVTKRRX only if it is not running.
#   ${scriptPath}          start if not running
#   ${scriptPath} status   say whether it is running
#   ${scriptPath} restart  restart it (setup does this so new settings apply)
#   ${scriptPath} stop     stop PVTKRRX and remove the cron line (stays stopped)
set -u
umask 077
export PATH=${shellQuote(nodeDir)}:/usr/local/bin:/usr/bin:/bin:\${PATH:-}

APP_DIR=${shellQuote(appDir)}
SELF=${shellQuote(scriptPath)}
SCREEN_NAME=${shellQuote(screenName)}
MATCH=${shellQuote(match)}

is_running() {
  pgrep -u "$(id -u)" -f -- "$MATCH" >/dev/null 2>&1
}

start_app() {
  if is_running; then
    echo "PVTKRRX is already running."
    return 0
  fi
  cd "$APP_DIR" || { echo "PVTKRRX folder is missing: $APP_DIR" >&2; return 1; }
  if command -v screen >/dev/null 2>&1; then
    screen -dmS "$SCREEN_NAME" /bin/bash -c ${shellQuote(innerStart)}
  else
    nohup /bin/bash -c ${shellQuote(innerStart)} >/dev/null 2>&1 < /dev/null &
  fi
  echo "PVTKRRX started."
}

restart_app() {
  pkill -u "$(id -u)" -f -- "$MATCH" 2>/dev/null || true
  for _ in $(seq 1 30); do
    is_running || break
    sleep 1
  done
  start_app
}

stop_app() {
  current="$(crontab -l 2>/dev/null || true)"
  printf '%s\\n' "$current" | grep -vF -- "$SELF" | grep -v '^$' | crontab - 2>/dev/null || true
  pkill -u "$(id -u)" -f -- "$MATCH" 2>/dev/null || true
  echo "PVTKRRX stopped, and cron will no longer restart it. Run setup again to turn it back on."
}

case "\${1:-start}" in
  start) start_app ;;
  restart) restart_app ;;
  stop) stop_app ;;
  status)
    if is_running; then echo "PVTKRRX is running."; else echo "PVTKRRX is not running."; exit 1; fi
    ;;
  *) echo "Usage: $SELF [start|status|restart|stop]" >&2; exit 2 ;;
esac
`
}

function writeKeepaliveScript(options = {}, deps = {}) {
  const writeFileSync = deps.writeFileSync || fs.writeFileSync
  const mkdirSync = deps.mkdirSync || fs.mkdirSync
  const chmodSync = deps.chmodSync || fs.chmodSync
  const runtimeDir = String(options.runtimeDir || '').trim()
  mkdirSync(runtimeDir, { recursive: true })
  try { chmodSync(runtimeDir, 0o700) } catch (_) {}
  const scriptPath = path.join(runtimeDir, KEEPALIVE_SCRIPT_NAME)
  const logPath = path.join(runtimeDir, 'pvtkrrx.log')
  const body = buildKeepaliveScript({
    appDir: options.appDir,
    nodePath: options.nodePath,
    scriptPath,
    logPath
  })
  writeFileSync(scriptPath, body, { encoding: 'utf8', mode: 0o700 })
  try { chmodSync(scriptPath, 0o700) } catch (_) {}
  return { scriptPath, logPath }
}

function defaultRunScript(scriptPath, arg) {
  const result = spawnSync('/bin/bash', [scriptPath, arg], { encoding: 'utf8', timeout: 45000 })
  return {
    status: result.status,
    output: `${result.stdout || ''}${result.stderr || ''}`.trim(),
    error: result.error || null
  }
}

async function waitForHttp(url, options = {}) {
  const timeoutMs = options.timeoutMs || 30000
  const intervalMs = options.intervalMs || 1000
  const fetchImpl = options.fetch || fetch
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      const response = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
      const verdict = options.accept ? await options.accept(response) : response.status < 500
      if (verdict === true) {
        return { ok: true, status: response.status }
      }
      lastError = typeof verdict === 'string' ? verdict : `HTTP ${response.status}`
    } catch (error) {
      lastError = error?.cause?.code || error?.message || String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return { ok: false, error: lastError || 'no answer' }
}

// Writes the keep-alive script, adds the cron line once, starts PVTKRRX now
// and waits for it to answer on loopback.
async function installUserKeepalive(options = {}, deps = {}) {
  const written = writeKeepaliveScript(options, deps)
  const result = { ...written, cronAdded: false, cronError: '', started: false, startOutput: '', running: false, probe: null }
  try {
    const cron = ensureCronEntry(written.scriptPath, deps)
    result.cronAdded = cron.changed
    result.cronLine = cron.line
    result.cronOk = true
  } catch (error) {
    result.cronOk = false
    result.cronError = error.message
  }
  const runScript = deps.runScript || defaultRunScript
  const start = runScript(written.scriptPath, options.restart ? 'restart' : 'start')
  result.started = !start.error && start.status === 0
  result.startOutput = start.error ? start.error.message : start.output
  // Ask for the manifest, not just "/": on a shared box another user's app
  // could already sit on this port, and that must not count as a PASS.
  result.probe = await waitForHttp(`http://127.0.0.1:${options.port}/manifest.json`, {
    timeoutMs: options.timeoutMs || 30000,
    intervalMs: options.intervalMs,
    fetch: deps.fetch,
    accept: isPvtkrrxManifestResponse
  })
  result.running = Boolean(result.probe.ok)
  return result
}

// ─── Feral nginx ──────────────────────────────────────────────────

// Feral's web server runs in each customer's own network space and cannot see
// the 127.0.0.1 of the SSH account. It reaches apps started from the account,
// like Feral's own qBittorrent, at 10.0.0.1: an address on the server's
// internal loopback that the internet cannot reach.
const FERAL_ACCOUNT_HOST = '10.0.0.1'

// The address Feral's web server should use to reach PVTKRRX: 10.0.0.1 when
// this server has it, as on Feral, else ''.
function feralUpstreamHost(deps = {}) {
  const interfaces = (deps.networkInterfaces || os.networkInterfaces)() || {}
  const hasAccountHost = Object.values(interfaces).flat().some(
    (entry) => entry && entry.address === FERAL_ACCOUNT_HOST
  )
  return hasAccountHost ? FERAL_ACCOUNT_HOST : ''
}

function buildFeralNginxConf(port, basePath = FERAL_BASE_PATH, upstreamHost = '') {
  const prefix = `/${String(basePath || FERAL_BASE_PATH).replace(/^\/+|\/+$/g, '')}/`
  const host = upstreamHost || '127.0.0.1'
  return `# PVTKRRX — written by \`npm run server:setup\`.
# Strips ${prefix} before passing to PVTKRRX on ${host}:${port}.
location ${prefix} {
    proxy_pass http://${host}:${port}/;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 3600s;
}
`
}

// Returns { action: 'created' | 'unchanged' | 'conflict', path, existing }.
// Never overwrites a different existing file unless `overwrite` is true.
function planFeralNginxConf(home, port, deps = {}, basePath = FERAL_BASE_PATH, upstreamHost = '') {
  const existsSync = deps.existsSync || fs.existsSync
  const readFileSync = deps.readFileSync || fs.readFileSync
  const confPath = path.join(feralNginxDir(home), `${FERAL_APP_NAME}.conf`)
  const body = buildFeralNginxConf(port, basePath, upstreamHost)
  if (!existsSync(confPath)) return { action: 'create', path: confPath, body }
  const existing = String(readFileSync(confPath, 'utf8'))
  if (existing === body) return { action: 'unchanged', path: confPath, body }
  return { action: 'conflict', path: confPath, body, existing }
}

function defaultReloadNginx(home) {
  const result = spawnSync('/usr/sbin/nginx', ['-s', 'reload', '-c', path.join(home, '.nginx', 'nginx.conf')], {
    encoding: 'utf8',
    timeout: 15000
  })
  return {
    ok: !result.error && result.status === 0,
    output: result.error ? result.error.message : `${result.stdout || ''}${result.stderr || ''}`.trim()
  }
}

function applyFeralNginxConf(plan, home, deps = {}) {
  const writeFileSync = deps.writeFileSync || fs.writeFileSync
  const mkdirSync = deps.mkdirSync || fs.mkdirSync
  if (plan.action === 'create' || plan.action === 'overwrite') {
    mkdirSync(path.dirname(plan.path), { recursive: true })
    writeFileSync(plan.path, plan.body, 'utf8')
  }
  const reloadNginx = deps.reloadNginx || defaultReloadNginx
  return reloadNginx(home)
}

// true when the answer is a PVTKRRX manifest; otherwise a short reason.
async function isPvtkrrxManifestResponse(response) {
  if (response.status !== 200) return `HTTP ${response.status}`
  try {
    const body = await response.json()
    if (String(body?.id || '').startsWith('com.kepners.pvtkrrx')) return true
    return 'something else answered on this port (not PVTKRRX)'
  } catch (_) {
    return 'something else answered on this port (not a PVTKRRX manifest)'
  }
}

module.exports = {
  FERAL_APP_NAME,
  FERAL_BASE_PATH,
  FERAL_ACCOUNT_HOST,
  FERAL_PORT_MAX,
  FERAL_PORT_MIN,
  KEEPALIVE_SCRIPT_NAME,
  applyFeralNginxConf,
  buildCronLine,
  buildFeralNginxConf,
  buildKeepaliveScript,
  buildProcessMatch,
  detectFeral,
  detectPrivilege,
  ensureCronEntry,
  feralNginxDir,
  feralQbitDefaultUrl,
  feralUpstreamHost,
  installUserKeepalive,
  isPvtkrrxManifestResponse,
  mergeCrontab,
  pickFreePort,
  planFeralNginxConf,
  readQbitWebUiPort,
  removeFromCrontab,
  resolveRootAllowed,
  shellQuote,
  waitForHttp,
  writeKeepaliveScript
}
