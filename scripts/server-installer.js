const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const net = require('node:net')
const { execFileSync, spawnSync } = require('child_process')
const readline = require('node:readline/promises')
const { stdin: input, stdout: output } = require('node:process')

// Setup has to show the owner where the log, keep-alive script and config
// live, so it keeps file paths visible. Secrets are still hidden. This runs
// before the app's code loads, which would otherwise hide every path.
require('../src/utils/logRedaction').installConsoleRedaction(console, { keepPaths: true })
const { loadSecureJsonFile, saveSecureJsonFile } = require('../src/utils/secureJsonFile')
const { ensureServerAdminToken } = require('../src/utils/serverAdminToken')
const { normalizeBasePath } = require('../src/utils/basePath')
const { discoverProwlarrConfig, discoverQbitConfig, ensureProwlarrQbitDownloadClient } = require('../src/utils/provision')
const { installSystemdService } = require('./install-systemd-service')
const noRoot = require('./installer-noroot')

const SELFHOST_BOOTSTRAP_ACTIVE_ENV = 'PVTKRRX_SELFHOST_BOOTSTRAP_ACTIVE'

function parseDotEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {}
  const out = {}
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf('=')
    if (idx === -1) continue
    const key = line.slice(0, idx).trim()
    let value = line.slice(idx + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

function formatEnvValue(value) {
  const text = String(value ?? '')
  if (/[\s#"'`]/.test(text)) {
    return JSON.stringify(text)
  }
  return text
}

function updateDotEnvFile(filePath, updates) {
  const existingLines = fs.existsSync(filePath)
    ? fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
    : []
  const pending = new Map(
    Object.entries(updates).map(([key, value]) => [String(key), String(value ?? '')])
  )

  const nextLines = existingLines.map((line) => {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/)
    if (!match) return line
    const key = match[1]
    if (!pending.has(key)) return line
    const value = pending.get(key)
    pending.delete(key)
    return `${key}=${formatEnvValue(value)}`
  })

  for (const [key, value] of pending.entries()) {
    nextLines.push(`${key}=${formatEnvValue(value)}`)
  }

  const body = `${nextLines.filter((line, index, arr) => index < arr.length - 1 || line !== '').join('\n')}\n`
  // .env holds the admin token and the key that decrypts saved credentials.
  // Owner-only, because seedboxes are shared with other customers.
  fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o600 })
  if (process.platform !== 'win32') {
    try { fs.chmodSync(filePath, 0o600) } catch (_) {}
  }
}

function randomSecret(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url')
}

function normalizeBaseUrl(input) {
  return String(input || '').trim().replace(/\/+$/, '')
}

function isTryCloudflareUrl(input) {
  return /^https:\/\/[a-z0-9-]+\.trycloudflare\.com(?:\/|$)/i.test(normalizeBaseUrl(input))
}

function resolveSelfHostHttpsMode(existingHttpsMode, existingPublicBaseUrl) {
  const mode = normalizeSelfHostHttpsMode(existingHttpsMode || '')
  const publicBaseUrl = normalizeBaseUrl(existingPublicBaseUrl || '')
  const canReusePublicBaseUrl = Boolean(publicBaseUrl) && !isTryCloudflareUrl(publicBaseUrl)

  if (mode === 'skip') return 'skip'
  if (mode === 'proxy') return 'proxy'
  if (mode === 'freedns') return 'freedns'
  if (mode === 'domain') return canReusePublicBaseUrl ? 'domain' : 'freedns'
  if (isTryCloudflareUrl(publicBaseUrl)) return 'freedns'
  return canReusePublicBaseUrl ? 'domain' : 'freedns'
}

function normalizePortNumber(input, fallback = 0) {
  const parsed = Number.parseInt(String(input || '').trim(), 10)
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 65535) return parsed
  return Number.isFinite(fallback) && fallback >= 1 && fallback <= 65535 ? fallback : 0
}

function normalizeSelfHostHttpsMode(input) {
  const text = String(input || '').trim().toLowerCase()
  if (!text) return ''
  if (['freedns', 'free-dns', 'afraid', 'afraid.org'].includes(text)) return 'freedns'
  if (['cloudflare', 'cloudflare-tunnel', 'tunnel', 'cf'].includes(text)) return 'freedns'
  if (['domain', 'custom-domain', 'own-domain', 'custom', 'https-domain'].includes(text)) return 'domain'
  if (['proxy', 'reverse-proxy', 'existing-proxy', 'nginx', 'feral'].includes(text)) return 'proxy'
  if (['skip', 'later', 'manual', 'none', 'off'].includes(text)) return 'skip'
  return ''
}

// 'proxy' = a reverse proxy that already exists on this box (Feral's per-user
// nginx, or one the user runs). Setup records the public URL but installs no
// Caddy and needs no root. Unlike 'domain', the URL may carry a path prefix.
function httpsModeHasPublicUrl(mode) {
  return mode === 'domain' || mode === 'freedns' || mode === 'proxy'
}

function httpsModeInstallsCaddy(mode) {
  return mode === 'domain' || mode === 'freedns'
}

// Without root there is no Caddy, so domain/freedns collapse to 'proxy'.
function resolveHttpsModeForPrivilege(mode, rootAllowed) {
  if (rootAllowed) return mode
  return httpsModeInstallsCaddy(mode) ? 'proxy' : mode
}

function normalizeBaseWithPath(input) {
  try {
    const parsed = parseHttpUrl(input, { allowEmpty: true, allowLoopbackHttp: true })
    if (!parsed) return ''
    return normalizeBaseUrl(`${parsed.origin}${parsed.pathname}`)
  } catch (_) {
    return ''
  }
}

function basePathFromUrl(input) {
  const base = normalizeBaseWithPath(input)
  if (!base) return ''
  const pathname = new URL(base).pathname.replace(/\/+$/, '')
  return pathname === '/' ? '' : pathname
}

function describeSelfHostHttpsMode(mode) {
  switch (normalizeSelfHostHttpsMode(mode)) {
    case 'freedns':
      return 'FreeDNS + local Caddy'
    case 'domain':
      return 'custom domain + local Caddy'
    case 'proxy':
      return 'existing reverse proxy (no Caddy, no root)'
    case 'skip':
      return 'skip for now'
    default:
      return 'unknown'
  }
}

function parseHttpUrl(input, options = {}) {
  const {
    allowEmpty = false,
    requireHttps = false,
    allowLoopbackHttp = false
  } = options
  const text = normalizeBaseUrl(input)
  if (!text) {
    if (allowEmpty) return null
    throw new Error('Value is required')
  }

  let parsed
  try {
    parsed = new URL(text)
  } catch (_) {
    throw new Error('Enter a valid URL')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('URL must start with http:// or https://')
  }

  const hostname = String(parsed.hostname || '').trim().toLowerCase()
  if (
    requireHttps &&
    parsed.protocol !== 'https:' &&
    !(allowLoopbackHttp && hostname === '127.0.0.1')
  ) {
    throw new Error('This value must use https://')
  }

  return parsed
}

function normalizeOrigin(input) {
  try {
    const parsed = parseHttpUrl(input, { allowEmpty: true, allowLoopbackHttp: true })
    return parsed ? normalizeBaseUrl(parsed.origin) : ''
  } catch (_) {
    return ''
  }
}

function normalizeOriginList(input, fallback = '') {
  const collect = (value) => String(value || '')
    .split(',')
    .map((part) => {
      try {
        return normalizeOrigin(part)
      } catch (_) {
        return ''
      }
    })
    .filter(Boolean)

  const items = collect(input)
  if (items.length > 0) return [...new Set(items)].join(', ')

  const fallbackItems = collect(fallback)
  return [...new Set(fallbackItems)].join(', ')
}

function buildDefaultAllowedOrigins(publicBaseUrl, httpPort, httpsPort, existingValue = '') {
  const preferred = normalizeOriginList(existingValue)
  if (preferred) return preferred

  const next = []
  const publicOrigin = normalizeOrigin(publicBaseUrl)
  if (publicOrigin) next.push(publicOrigin)
  next.push(`http://localhost:${httpPort}`)
  next.push(`http://127.0.0.1:${httpPort}`)
  next.push(`https://localhost:${httpsPort}`)
  next.push(`https://127.0.0.1:${httpsPort}`)
  return [...new Set(next)].join(', ')
}

function buildLoopbackHttpUrl(port, fallback = 'http://127.0.0.1:8080') {
  const normalizedPort = normalizePortNumber(port, 0)
  if (normalizedPort > 0) {
    return `http://127.0.0.1:${normalizedPort}`
  }
  return String(fallback || '').trim() || 'http://127.0.0.1:8080'
}

async function promptValue(rl, label, defaultValue = '', options = {}) {
  const suffix = defaultValue ? ` [${defaultValue}]` : ''
  const raw = await rl.question(`${label}${suffix}: `)
  const text = String(raw || '').trim()
  if (!text) return String(defaultValue || '').trim()
  if (options.allowEmpty === true && text === '-') return ''
  return text
}

async function promptRetainedSecret(rl, label, existingValue = '') {
  const existing = String(existingValue || '').trim()
  const suffix = existing ? ' [saved, Enter keeps, "-" clears]' : ''
  const raw = await rl.question(`${label}${suffix}: `)
  const text = String(raw || '').trim()
  if (!text) return existing
  if (text === '-') return ''
  return text
}

async function promptBoolean(rl, label, defaultValue = true) {
  const suffix = defaultValue ? ' [Y/n]' : ' [y/N]'
  const raw = await rl.question(`${label}${suffix}: `)
  const text = String(raw || '').trim().toLowerCase()
  if (!text) return defaultValue
  if (['y', 'yes', 'true', '1'].includes(text)) return true
  if (['n', 'no', 'false', '0'].includes(text)) return false
  return defaultValue
}

async function promptDebridConfig(rl, existingConfig = {}) {
  console.log('')
  console.log('Debrid downloader')
  console.log('Cached debrid hits and debrid transfers are listed before qBittorrent/local fallback.')

  const existingProviders = Array.isArray(existingConfig?.debrid?.providers)
    ? existingConfig.debrid.providers
    : []
  const providerDefs = [
    ['pm', 'Premiumize'],
    ['rd', 'Real-Debrid'],
    ['ad', 'AllDebrid']
  ]
  const providers = []

  for (const [type, label] of providerDefs) {
    const existing = existingProviders.find(p => String(p?.type || '').toLowerCase() === type) || null
    const defaultEnabled = Boolean(existing?.enabled || String(existing?.apiKey || '').trim())
    const enabled = await promptBoolean(rl, `Enable ${label} downloader`, defaultEnabled)
    const apiKey = enabled
      ? await promptRetainedSecret(rl, `${label} API key`, existing?.apiKey || '')
      : ''
    if (enabled || apiKey) providers.push({ type, apiKey, enabled })
  }

  const pmEnabled = providers.some(p => p.type === 'pm' && p.enabled && p.apiKey)
  const existingSources = Array.isArray(existingConfig?.cacheSearch?.sources)
    ? existingConfig.cacheSearch.sources.filter(s => String(s?.type || '').toLowerCase() !== 'pm')
    : []

  return {
    debrid: {
      providers,
      preferOrder: ['pm', 'rd', 'ad'],
      preferDebridOverSeedbox: true
    },
    cacheSearch: {
      sources: pmEnabled
        ? [...existingSources, { type: 'pm', apiKey: '', enabled: true }]
        : existingSources,
      preferOrder: ['pm', 'putio']
    }
  }
}

async function promptHttpUrl(rl, label, defaultValue = '', options = {}) {
  while (true) {
    const value = await promptValue(rl, label, defaultValue, {
      allowEmpty: options.allowEmpty === true
    })
    try {
      const parsed = parseHttpUrl(value, options)
      return parsed ? normalizeBaseUrl(parsed.toString()) : ''
    } catch (error) {
      console.log(error.message)
    }
  }
}

function sanitizeHttpUrlDefault(value, fallback = '', options = {}) {
  try {
    const parsed = parseHttpUrl(value, {
      ...options,
      allowEmpty: true
    })
    return parsed ? normalizeBaseUrl(parsed.toString()) : String(fallback || '').trim()
  } catch (_) {
    return String(fallback || '').trim()
  }
}

async function promptInteger(rl, label, defaultValue, options = {}) {
  const min = Number.isFinite(options.min) ? options.min : 1
  const max = Number.isFinite(options.max) ? options.max : Number.MAX_SAFE_INTEGER
  while (true) {
    const raw = await promptValue(rl, label, String(defaultValue || ''))
    const value = Number.parseInt(String(raw || '').trim(), 10)
    if (!Number.isFinite(value) || value < min || value > max) {
      console.log(`Enter a whole number between ${min} and ${max}.`)
      continue
    }
    return value
  }
}

function commandExists(command) {
  const probe = process.platform === 'win32'
    ? spawnSync('where', [command], { stdio: 'ignore' })
    : spawnSync('which', [command], { stdio: 'ignore' })
  return probe.status === 0
}

function resolveCommandPath(command) {
  const probe = process.platform === 'win32'
    ? spawnSync('where', [command], { encoding: 'utf8' })
    : spawnSync('which', [command], { encoding: 'utf8' })
  if (probe.status !== 0) return ''
  return String(probe.stdout || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean) || ''
}

// Once setup knows this account has no root (Feral and other shared
// seedboxes), every root-only step must refuse instead of calling sudo.
const rootAccess = {
  allowed: true,
  execFileSync: (...args) => execFileSync(...args)
}

function setRootAccessAllowed(allowed) {
  rootAccess.allowed = allowed !== false
}

function runAsRoot(command, args, options = {}) {
  if (!rootAccess.allowed) {
    throw new Error(`Skipped ${command}: this account has no root access, so setup will not try sudo.`)
  }
  const execOptions = {
    stdio: options.stdio || 'inherit',
    cwd: options.cwd || process.cwd()
  }

  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    rootAccess.execFileSync(command, args, execOptions)
    return
  }

  if (!commandExists('sudo')) {
    throw new Error(`Root access is required to run ${command}. Re-run this command with sudo.`)
  }

  rootAccess.execFileSync('sudo', [command, ...args], execOptions)
}

function normalizeArchForCaddy() {
  switch (process.arch) {
    case 'x64':
      return 'amd64'
    case 'arm64':
      return 'arm64'
    default:
      throw new Error(`Unsupported architecture for Caddy: ${process.arch}`)
  }
}

/*
function _legacyInstallCloudflaredBinary(repoRoot) {
  const existingBinary = resolveCommandPath('cloudflared')
  if (existingBinary) {
    return existingBinary
  }

  if (!commandExists('curl')) {
    throw new Error('curl is required to install cloudflared')
  }

  const arch = normalizeArchForCloudflared()
  const downloadUrl = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`
  const targetPath = '/usr/local/bin/cloudflared'

  console.log('Downloading cloudflared...')
  runAsRoot('mkdir', ['-p', '/usr/local/bin'], { cwd: repoRoot })
  runAsRoot('curl', ['-fsSL', downloadUrl, '-o', targetPath], { cwd: repoRoot })
  runAsRoot('chmod', ['0755', targetPath], { cwd: repoRoot })
  console.log('✓ cloudflared installed')

  return targetPath
}

async function _legacyEnsureCloudflaredTunnel(repoRoot, httpPort, existingPublicBaseUrl) {
  const configuredBase = normalizeBaseUrl(existingPublicBaseUrl || '')
  if (process.platform !== 'linux') {
    return {
      installed: false,
      publicBaseUrl: configuredBase,
      serviceName: '',
      unitPath: '',
      binaryPath: resolveCommandPath('cloudflared') || ''
    }
  }

  const binaryPath = _legacyInstallCloudflaredBinary(repoRoot)
  if (configuredBase && !isTryCloudflareUrl(configuredBase)) {
    return {
      installed: true,
      publicBaseUrl: configuredBase,
      serviceName: '',
      unitPath: '',
      binaryPath
    }
  }

  const serviceName = 'pvtkrrx-tunnel'
  const unitPath = `/etc/systemd/system/${serviceName}.service`
  const unitBody = `[Unit]
Description=PVTKRRX Cloudflare Tunnel
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${binaryPath} tunnel --url http://localhost:${httpPort} --no-autoupdate
Restart=always
RestartSec=10
KillSignal=SIGINT
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
`

  const tempPath = path.join(os.tmpdir(), `${serviceName}.service`)
  fs.writeFileSync(tempPath, unitBody, 'utf8')
  const restartStartedAt = new Date().toISOString()
  try {
    runAsRoot('install', ['-m', '0644', tempPath, unitPath], { cwd: repoRoot })
    runAsRoot('systemctl', ['daemon-reload'], { cwd: repoRoot })
    runAsRoot('systemctl', ['enable', `${serviceName}.service`], { cwd: repoRoot })
    runAsRoot('systemctl', ['restart', `${serviceName}.service`], { cwd: repoRoot })
  } finally {
    try {
      fs.unlinkSync(tempPath)
    } catch (_) {}
  }

  console.log('Waiting for Cloudflare Tunnel URL...')
  let publicBaseUrl = ''
  for (let attempts = 0; attempts < 45; attempts += 1) {
    publicBaseUrl = readCloudflaredTunnelUrl(serviceName, restartStartedAt)
    if (publicBaseUrl) break
    await sleep(1000)
  }

  if (!publicBaseUrl) {
    throw new Error('Cloudflare Tunnel started, but the public URL was not found in the service logs')
  }

  console.log(`✓ Tunnel URL: ${publicBaseUrl}`)
  return {
    installed: true,
    publicBaseUrl,
    serviceName,
    unitPath,
    binaryPath
  }
}

*/

function isSystemdUnitActive(unitName) {
  if (process.platform !== 'linux' || !commandExists('systemctl')) return false
  const result = spawnSync('systemctl', ['is-active', '--quiet', unitName], { stdio: 'ignore' })
  return result.status === 0
}

function systemdUnitExists(unitName) {
  if (process.platform !== 'linux' || !commandExists('systemctl')) return false
  const result = spawnSync('systemctl', ['cat', unitName], { stdio: 'ignore' })
  return result.status === 0
}

function disableLegacyCloudflareTunnel(repoRoot) {
  const serviceName = 'pvtkrrx-tunnel.service'
  if (!systemdUnitExists(serviceName)) {
    return {
      disabled: false,
      message: ''
    }
  }

  try {
    runAsRoot('systemctl', ['disable', '--now', serviceName], { cwd: repoRoot })
    return {
      disabled: true,
      message: `Disabled legacy Cloudflare tunnel service: ${serviceName}`
    }
  } catch (error) {
    return {
      disabled: false,
      message: `Could not disable legacy Cloudflare tunnel service ${serviceName}: ${error.message}`
    }
  }
}

async function isLocalPortActive(port) {
  const candidate = normalizePortNumber(port, 0)
  if (!candidate) return false

  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: candidate })
    let settled = false

    const finish = (value) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }

    socket.setTimeout(500)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

async function resolveLatestCaddyTarballUrl() {
  const arch = normalizeArchForCaddy()
  const response = await fetch('https://api.github.com/repos/caddyserver/caddy/releases/latest', {
    headers: {
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'pvtkrrx-selfhost-installer'
    }
  })

  if (!response.ok) {
    throw new Error(`Could not query the latest Caddy release (${response.status})`)
  }

  const payload = await response.json()
  const asset = Array.isArray(payload?.assets)
    ? payload.assets.find((entry) => typeof entry?.name === 'string' && entry.name.endsWith(`linux_${arch}.tar.gz`))
    : null

  if (!asset?.browser_download_url) {
    throw new Error(`Could not find a Linux ${arch} Caddy tarball in the latest release`)
  }

  return asset.browser_download_url
}

async function installCaddyBinary(repoRoot) {
  const existingBinary = resolveCommandPath('caddy')
  if (existingBinary) {
    return existingBinary
  }

  if (!commandExists('tar')) {
    throw new Error('tar is required to install Caddy')
  }

  const downloadUrl = await resolveLatestCaddyTarballUrl()
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvtkrrx-caddy-'))
  const tarballPath = path.join(tempDir, 'caddy.tar.gz')
  const extractedPath = path.join(tempDir, 'caddy')
  const targetPath = '/usr/local/bin/caddy'

  try {
    console.log('Downloading Caddy...')
    const response = await fetch(downloadUrl, {
      headers: {
        'User-Agent': 'pvtkrrx-selfhost-installer'
      }
    })
    if (!response.ok) {
      throw new Error(`Could not download Caddy (${response.status})`)
    }

    const buffer = Buffer.from(await response.arrayBuffer())
    fs.writeFileSync(tarballPath, buffer)
    execFileSync('tar', ['-xzf', tarballPath, '-C', tempDir], { stdio: 'ignore' })
    runAsRoot('mkdir', ['-p', '/usr/local/bin'], { cwd: repoRoot })
    runAsRoot('install', ['-m', '0755', extractedPath, targetPath], { cwd: repoRoot })
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }

  console.log('✓ Caddy installed')
  return targetPath
}

function buildSelfHostCaddyConfig(hostname, upstreamPort) {
  return `${hostname} {
    encode zstd gzip
    reverse_proxy 127.0.0.1:${upstreamPort}
}
`
}

function buildSelfHostCaddyService(binaryPath, configPath) {
  return `[Unit]
Description=PVTKRRX self-host Caddy reverse proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=notify
ExecStart=${binaryPath} run --environ --config ${configPath}
ExecReload=${binaryPath} reload --config ${configPath} --force
Restart=always
RestartSec=5
TimeoutStopSec=20
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
`
}

async function ensureSelfHostCaddy(repoRoot, publicBaseUrl, httpPort) {
  const origin = normalizeOrigin(publicBaseUrl)
  if (process.platform !== 'linux' || !origin) {
    return {
      configured: false,
      skipped: true,
      message: ''
    }
  }

  const hostname = new URL(origin).hostname
  const serviceName = 'pvtkrrx-caddy.service'
  const serviceIsActive = isSystemdUnitActive(serviceName)
  const portsBusy = await isLocalPortActive(80) || await isLocalPortActive(443)
  if (portsBusy && !serviceIsActive) {
    return {
      configured: false,
      skipped: true,
      message: 'Ports 80/443 are already in use. Add this hostname to your existing reverse proxy instead of starting a dedicated local Caddy service.'
    }
  }

  const binaryPath = await installCaddyBinary(repoRoot)
  const configDir = '/etc/pvtkrrx/caddy'
  const configPath = path.join(configDir, 'Caddyfile')
  const unitPath = '/etc/systemd/system/pvtkrrx-caddy.service'
  const tempConfigPath = path.join(os.tmpdir(), 'pvtkrrx-selfhost.Caddyfile')
  const tempUnitPath = path.join(os.tmpdir(), 'pvtkrrx-caddy.service')
  fs.writeFileSync(tempConfigPath, buildSelfHostCaddyConfig(hostname, httpPort), 'utf8')
  fs.writeFileSync(tempUnitPath, buildSelfHostCaddyService(binaryPath, configPath), 'utf8')

  try {
    runAsRoot('mkdir', ['-p', configDir], { cwd: repoRoot })
    runAsRoot(binaryPath, ['validate', '--config', tempConfigPath], { cwd: repoRoot })
    runAsRoot('install', ['-m', '0644', tempConfigPath, configPath], { cwd: repoRoot })
    runAsRoot('install', ['-m', '0644', tempUnitPath, unitPath], { cwd: repoRoot })
    runAsRoot('systemctl', ['daemon-reload'], { cwd: repoRoot })
    runAsRoot('systemctl', ['enable', 'pvtkrrx-caddy.service'], { cwd: repoRoot })
    runAsRoot('systemctl', ['restart', 'pvtkrrx-caddy.service'], { cwd: repoRoot })
  } finally {
    try {
      fs.unlinkSync(tempConfigPath)
    } catch (_) {}
    try {
      fs.unlinkSync(tempUnitPath)
    } catch (_) {}
  }

  return {
    configured: true,
    skipped: false,
    serviceName: 'pvtkrrx-caddy.service',
    configPath,
    hostname
  }
}

async function updateFreeDnsRecord(updateUrl) {
  const normalized = sanitizeHttpUrlDefault(updateUrl, '', {
    allowEmpty: true
  })
  if (!normalized) {
    return {
      updated: false,
      message: ''
    }
  }

  console.log('Updating FreeDNS record...')
  const response = await fetch(normalized, {
    headers: {
      'User-Agent': 'pvtkrrx-selfhost-installer'
    }
  })
  const body = String(await response.text()).trim()
  if (!response.ok) {
    throw new Error(`FreeDNS update failed (${response.status})`)
  }

  if (body) {
    console.log(`✓ FreeDNS response: ${body.split(/\r?\n/, 1)[0]}`)
  } else {
    console.log('✓ FreeDNS update accepted')
  }

  return {
    updated: true,
    message: body
  }
}

function lookupUserGroup(user) {
  const username = String(user || '').trim()
  if (!username) throw new Error('Service user is required')
  const uid = execFileSync('id', ['-u', username], { encoding: 'utf8' }).trim()
  const gid = execFileSync('id', ['-gn', username], { encoding: 'utf8' }).trim()
  return {
    user: username,
    uid: Number.parseInt(uid, 10),
    group: gid
  }
}

function ensureOwnership(targetPath, user, repoRoot) {
  if (process.platform !== 'linux' || !targetPath || !user) return
  if (!fs.existsSync(targetPath)) fs.mkdirSync(targetPath, { recursive: true })
  const owner = lookupUserGroup(user)
  runAsRoot('chown', ['-R', `${owner.user}:${owner.group}`, targetPath], { cwd: repoRoot })
}

function loadExistingServerConfig(runtimeDir, secret) {
  const configPath = path.join(runtimeDir, 'local-config.json')
  try {
    return loadSecureJsonFile(configPath, {
      defaultValue: null,
      secret
    })
  } catch (_) {
    return null
  }
}

function runFullBootstrap(repoRoot) {
  if (String(process.env[SELFHOST_BOOTSTRAP_ACTIVE_ENV] || '').trim() === '1') {
    throw new Error('Self-host bootstrap is already running; refusing to re-enter install-selfhost.sh from inside the active bootstrap chain.')
  }
  const scriptPath = path.join(repoRoot, 'scripts', 'install-selfhost.sh')
  const result = spawnSync('bash', [scriptPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      [SELFHOST_BOOTSTRAP_ACTIVE_ENV]: '1'
    },
    stdio: 'inherit'
  })
  if (result.error) throw result.error
  if (Number(result.status || 0) !== 0) {
    throw new Error(`Self-host bootstrap exited with code ${Number(result.status || 1)}`)
  }
}

function defaultServiceUser() {
  return String(
    process.env.PVTKRRX_SERVICE_USER ||
    process.env.SUDO_USER ||
    process.env.USER ||
    os.userInfo().username
  ).trim()
}

function defaultServiceName() {
  return String(
    process.env.PVTKRRX_SYSTEMD_SERVICE_NAME ||
    'pvtkrrx'
  ).trim() || 'pvtkrrx'
}

function resolveExistingSelfHostPassword(runtimeDir, env = process.env) {
  const state = ensureServerAdminToken(runtimeDir, {
    env,
    createIfMissing: false
  })
  return String(state?.token || '').trim()
}

function deriveDisplayOrigin(publicBaseUrl, port, httpsMode = '') {
  // Behind an existing proxy the public URL can carry a prefix (/pvtkrrx on
  // Feral); every printed link must keep it.
  const publicBase = httpsMode === 'proxy'
    ? normalizeBaseWithPath(publicBaseUrl)
    : normalizeOrigin(publicBaseUrl)
  if (publicBase) return publicBase
  return `http://localhost:${port}`
}

function buildServerAdminBootstrapUrl(displayOrigin, token) {
  const origin = normalizeBaseWithPath(displayOrigin)
  const adminToken = String(token || '').trim()
  if (!origin || !adminToken) return ''
  return `${origin}/configure#serverPassword=${encodeURIComponent(adminToken)}&serverAdminToken=${encodeURIComponent(adminToken)}`
}

function writeInstallerSummaryLine(line) {
  fs.writeSync(1, `${String(line || '')}\n`)
}

function printWorkingUrlSummary(displayOrigin, bootstrapUrl, publicBaseUrl) {
  const hasPublicOrigin = Boolean(normalizeOrigin(publicBaseUrl))
  writeInstallerSummaryLine(hasPublicOrigin ? 'Working public URLs:' : 'Working local URLs:')
  writeInstallerSummaryLine(`PVTKRRX URL: ${displayOrigin}`)
  writeInstallerSummaryLine(`Configure URL: ${displayOrigin}/configure`)
  if (bootstrapUrl) {
    writeInstallerSummaryLine(`Bootstrap URL: ${bootstrapUrl}`)
  }
  writeInstallerSummaryLine(`Self-host manifest URL: ${displayOrigin}/selfhost/manifest.json?mode=hosted`)
}

function describePlaybackOrigin(displayOrigin, publicBaseUrl, playbackBaseUrl) {
  const publicOrigin = normalizeOrigin(publicBaseUrl)
  const playbackOrigin = normalizeOrigin(playbackBaseUrl)
  if (!playbackOrigin) {
    return publicOrigin ? `Playback origin: ${publicOrigin}` : ''
  }
  if (playbackOrigin === publicOrigin || playbackOrigin === normalizeOrigin(displayOrigin)) {
    return `Playback origin: ${playbackOrigin}`
  }
  return `Playback origin: ${playbackOrigin} (control/install origin stays ${publicOrigin || displayOrigin})`
}

function resolveInstallPlaybackBaseUrl(existingPlaybackBaseUrl, publicBaseUrl, selfHostHttpsMode) {
  if (selfHostHttpsMode === 'proxy') {
    return normalizeBaseWithPath(existingPlaybackBaseUrl) || normalizeBaseWithPath(publicBaseUrl)
  }
  const playbackOrigin = normalizeOrigin(existingPlaybackBaseUrl)
  if (playbackOrigin) return playbackOrigin

  const publicOrigin = normalizeOrigin(publicBaseUrl)
  if ((selfHostHttpsMode === 'domain' || selfHostHttpsMode === 'freedns') && publicOrigin) {
    return publicOrigin
  }

  return ''
}

// What this box allows. Pure, so the smoke test can prove no root step is
// planned when there is no root.
function resolveInstallerPlan(options = {}) {
  const isLinux = (options.platform || process.platform) === 'linux'
  const feral = Boolean(options.feral)
  const rootAllowed = isLinux && noRoot.resolveRootAllowed(options.privilege, {
    feral,
    userSaysSudoWorks: options.userSaysSudoWorks
  })
  const userMode = isLinux && !rootAllowed
  return {
    rootAllowed,
    userMode,
    bootstrap: Boolean(options.providersMissing) && rootAllowed,
    systemd: rootAllowed,
    caddy: rootAllowed,
    keepalive: userMode,
    feralNginx: userMode && feral
  }
}

// Env keys for running behind an existing (prefix-stripping) proxy.
function buildProxyEnvUpdates(httpsMode, publicBaseUrl, existingEnv = {}) {
  if (httpsMode === 'proxy') {
    const basePath = basePathFromUrl(publicBaseUrl)
    if (basePath && !normalizeBasePath(basePath)) {
      throw new Error(`The web address path "${basePath}" can only use letters, numbers, dots, dashes and underscores, for example /pvtkrrx. Run setup again with a plain path.`)
    }
    return {
      PVTKRRX_BASE_PATH: basePath,
      PVTKRRX_TRUST_PROXY: 'true',
      // Only the local proxy should reach PVTKRRX; never the open internet.
      PVTKRRX_LISTEN_HOST: '127.0.0.1'
    }
  }
  // Leaving proxy mode: clear a stale prefix/bind rather than keep them.
  const cleared = {}
  if (Object.prototype.hasOwnProperty.call(existingEnv, 'PVTKRRX_BASE_PATH')) cleared.PVTKRRX_BASE_PATH = ''
  if (Object.prototype.hasOwnProperty.call(existingEnv, 'PVTKRRX_LISTEN_HOST')) cleared.PVTKRRX_LISTEN_HOST = ''
  return cleared
}

// Feral only: PVTKRRX also listens where Feral's web server can reach it
// (10.0.0.1). Other servers never get this key, so nothing changes for them.
function buildFeralEnvUpdates(isFeral, existingEnv = {}, deps = {}) {
  if (isFeral) return { PVTKRRX_EXTRA_LISTEN_HOST: noRoot.feralUpstreamHost(deps) }
  if (Object.prototype.hasOwnProperty.call(existingEnv, 'PVTKRRX_EXTRA_LISTEN_HOST')) {
    return { PVTKRRX_EXTRA_LISTEN_HOST: '' }
  }
  return {}
}

function ensureOriginListed(originList, publicBaseUrl) {
  const origin = normalizeOrigin(publicBaseUrl)
  if (!origin) return originList
  const items = String(originList || '').split(',').map((part) => part.trim()).filter(Boolean)
  if (items.includes(origin)) return originList
  return [origin, ...items].join(', ')
}

function describeNoRootReason(feral, privilege) {
  if (feral?.isFeral) return 'Feral Hosting detected (no root on Feral)'
  if (privilege === 'none') return 'no sudo on this account'
  return 'you said this account cannot use sudo'
}

// Start PVTKRRX as this user (cron keep-alive) and, on Feral, expose it
// through the per-user nginx. Returns what happened for the summary.
async function startUserModeRuntime(options = {}) {
  const {
    repoRoot,
    runtimeDir,
    nodePath,
    httpPort,
    publicBaseUrl,
    feral,
    exposeOnFeral,
    confirmNginxOverwrite
  } = options
  const result = { keepalive: null, nginx: null, publicProbe: null }

  console.log('')
  console.log('Starting PVTKRRX as your own user (no root needed)...')
  result.keepalive = await noRoot.installUserKeepalive({
    appDir: repoRoot,
    runtimeDir,
    nodePath,
    port: httpPort,
    restart: true
  })
  const ka = result.keepalive
  if (ka.cronOk) {
    console.log(ka.cronAdded
      ? `✓ Cron will check every 5 minutes and restart PVTKRRX if it stops (${ka.scriptPath})`
      : '✓ Cron keep-alive line was already there; left your crontab as it was')
  } else {
    console.log(`⚠ Could not add the cron keep-alive line: ${ka.cronError}`)
    console.log(`  PVTKRRX will not restart by itself. Add this line with \`crontab -e\`: ${noRoot.buildCronLine(ka.scriptPath)}`)
  }
  if (ka.running) {
    console.log(`PASS: PVTKRRX answers on http://127.0.0.1:${httpPort}/`)
  } else {
    console.log(`FAIL: PVTKRRX did not answer on http://127.0.0.1:${httpPort}/ within 30 seconds (${ka.probe?.error || 'no answer'})`)
    if (ka.startOutput) console.log(`  Start output: ${ka.startOutput}`)
    console.log(`  Log: ${ka.logPath}`)
  }

  if (feral?.isFeral && exposeOnFeral) {
    const home = os.homedir()
    // The nginx route must use the same path the app was told it lives under.
    const feralBasePath = basePathFromUrl(publicBaseUrl) || noRoot.FERAL_BASE_PATH
    let plan = noRoot.planFeralNginxConf(home, httpPort, {}, feralBasePath, noRoot.feralUpstreamHost())
    if (plan.action === 'conflict') {
      const overwrite = typeof confirmNginxOverwrite === 'function'
        ? await confirmNginxOverwrite(plan)
        : false
      if (overwrite) {
        plan = { ...plan, action: 'overwrite' }
      } else {
        console.log(`• Kept your existing ${plan.path} (it differs from what setup would write). Check it points at port ${httpPort}.`)
      }
    }
    if (plan.action !== 'conflict') {
      result.nginx = noRoot.applyFeralNginxConf(plan, home)
      if (result.nginx.ok) {
        console.log(`✓ Feral web server route ${plan.action === 'unchanged' ? 'already in place' : 'written'}: ${plan.path}`)
      } else {
        console.log(`⚠ Wrote ${plan.path}, but reloading Feral's nginx failed: ${result.nginx.output || 'unknown error'}`)
        console.log('  Try: /usr/sbin/nginx -s reload -c ~/.nginx/nginx.conf')
      }
    } else {
      result.nginx = { ok: false, output: 'existing pvtkrrx.conf kept' }
    }
    if (ka.running && publicBaseUrl) {
      const publicManifest = `${publicBaseUrl}/manifest.json`
      result.publicProbe = await noRoot.waitForHttp(publicManifest, {
        timeoutMs: 20000,
        accept: noRoot.isPvtkrrxManifestResponse
      })
      console.log(result.publicProbe.ok
        ? `PASS: ${publicManifest} answers over HTTPS`
        : `FAIL: ${publicManifest} did not answer (${result.publicProbe.error}). PVTKRRX runs, but the web address is not working yet.`)
    }
  }
  return result
}

function printNotRunningFallback(repoRoot, userResult, plan = {}) {
  console.log('')
  if (userResult?.keepalive) {
    console.log('PVTKRRX IS NOT RUNNING YET. Setup tried to start it, but it did not answer.')
    console.log(`Look at the log: ${userResult.keepalive.logPath}`)
    console.log(`Try again:       ${userResult.keepalive.scriptPath} restart`)
    if (userResult.keepalive.cronOk) {
      console.log('Cron will keep trying every 5 minutes.')
    }
    return
  }
  console.log('PVTKRRX IS NOT RUNNING YET. No system service was installed, so nothing was started.')
  console.log(`Start it yourself:  cd "${repoRoot}" && npm start`)
  console.log('It stops when you log out unless you keep it running (for example with screen, tmux or a cron restart script).')
  if (process.platform === 'linux') {
    console.log(plan.userMode
      ? 'Run setup again and answer yes to "keep it running with cron" to have setup do this for you.'
      : 'Auto-boot: run `npm run server:install-service` later if you have sudo and want systemd startup.')
  }
}

function printUserModeSummary(userResult, options = {}) {
  const ka = userResult?.keepalive
  if (!ka) return false
  if (!ka.running) return false
  console.log('')
  console.log('PVTKRRX IS RUNNING.')
  if (ka.cronOk) {
    console.log('Cron checks every 5 minutes and starts it again if it stops (including after a server reboot).')
  } else {
    console.log('It will NOT restart by itself until the cron line above is added.')
  }
  console.log(`Check it:  ${ka.scriptPath} status`)
  console.log(`Stop it:   ${ka.scriptPath} stop   (also removes the cron line, so it stays stopped)`)
  console.log(`Log file:  ${ka.logPath}`)
  if (options.feral?.isFeral && userResult.publicProbe && !userResult.publicProbe.ok) {
    console.log('The web address above is not answering yet. Re-run setup, or check ~/.nginx/conf.d/000-default-server.d/pvtkrrx.conf.')
  }
  return true
}

async function run() {
  const repoRoot = path.resolve(__dirname, '..')
  const envPath = path.join(repoRoot, '.env')
  const envFromFile = parseDotEnvFile(envPath)
  const defaultRuntimeDir = String(
    envFromFile.PVTKRRX_RUNTIME_DIR ||
    process.env.PVTKRRX_RUNTIME_DIR ||
    path.join(repoRoot, 'data', 'pvtkrrx')
  ).trim()
  const mergedEnv = {
    ...envFromFile,
    ...process.env,
    PVTKRRX_RUNTIME_DIR: defaultRuntimeDir
  }
  const existingSecret = String(mergedEnv.ENCRYPTION_SECRET || '').trim()
  const existingAuthSecret = String(mergedEnv.AUTH_TOKEN_SECRET || '').trim()
  const existingSelfHostPassword = resolveExistingSelfHostPassword(defaultRuntimeDir, mergedEnv)
  const existingPort = Number.parseInt(String(mergedEnv.PORT || '7000').trim(), 10) || 7000
  const existingHttpsPort = Number.parseInt(String(mergedEnv.HTTPS_PORT || '7001').trim(), 10) || 7001
  const existingPublicBaseUrl = normalizeBaseUrl(mergedEnv.PVTKRRX_PUBLIC_BASE_URL || '')
  const existingPlaybackBaseUrl = normalizeBaseUrl(mergedEnv.PVTKRRX_PLAYBACK_BASE_URL || '')
  const existingFreeDnsUpdateUrl = sanitizeHttpUrlDefault(mergedEnv.PVTKRRX_FREEDNS_UPDATE_URL || '', '', {
    allowEmpty: true
  })
  const existingHttpsMode = normalizeSelfHostHttpsMode(mergedEnv.PVTKRRX_SELF_HOST_HTTPS_MODE || '')
  const existingConfig = loadExistingServerConfig(defaultRuntimeDir, existingSecret)
  const bundledNodePath = String(process.env.PVTKRRX_NODE_PATH || process.execPath).trim() || process.execPath

  const rl = readline.createInterface({ input, output })
  try {
    console.log('PVTKRRX server installer')
    console.log('This installer writes a stable self-host config, a self-host password, and optional systemd service.')
    console.log('Press Enter to keep an existing/default value. Use "-" to clear an optional field.')
    console.log('')

    const feral = noRoot.detectFeral()
    const privilege = noRoot.detectPrivilege()
    let userSaysSudoWorks
    if (process.platform === 'linux' && !feral.isFeral && privilege === 'sudo-password') {
      userSaysSudoWorks = await promptBoolean(
        rl,
        'Can this account use sudo (admin rights)? Answer no on shared seedboxes such as Feral, Whatbox or Ultra',
        true
      )
    }

    const prowlarr = await discoverProwlarrConfig({ useHints: false })
    const qbit = await discoverQbitConfig({ useHints: false })
    const envQbitPort = normalizePortNumber(mergedEnv.PVTKRRX_QBIT_WEBUI_PORT || '', 0)
    const preferredQbitUrl = buildLoopbackHttpUrl(
      envQbitPort || normalizePortNumber(qbit.port || '', 0) || 8080
    )
    const missingProviders = !prowlarr.installed || !prowlarr.apiKey || !qbit.installed
    const plan = resolveInstallerPlan({
      platform: process.platform,
      privilege,
      feral: feral.isFeral,
      userSaysSudoWorks,
      providersMissing: missingProviders
    })
    setRootAccessAllowed(!plan.userMode)
    if (plan.bootstrap) {
      console.log('Prowlarr and/or qBittorrent are missing. Running the full bootstrap now so they are installed automatically.')
      console.log('')
      rl.close()
      runFullBootstrap(repoRoot)
      return
    }
    if (plan.userMode) {
      console.log(`No root access here: ${describeNoRootReason(feral, privilege)}.`)
      console.log('Setup will run PVTKRRX as your own user and keep it running with cron. Nothing needs sudo.')
      if (missingProviders) {
        console.log('Prowlarr and/or qBittorrent were not found. Setup cannot install them without root,')
        console.log('so enter their addresses below (or leave them empty and fill them in on the configure page later).')
      }
      console.log('')
    }

    const userModeDefaultPort = plan.userMode && !String(mergedEnv.PORT || '').trim()
      ? await noRoot.pickFreePort()
      : 0
    const userModeDefaultHttpsPort = plan.userMode && !String(mergedEnv.HTTPS_PORT || '').trim()
      ? await noRoot.pickFreePort({ avoid: [userModeDefaultPort] })
      : 0

    const encryptionSecret = await promptValue(
      rl,
      'ENCRYPTION_SECRET',
      existingSecret || randomSecret()
    )
    const authTokenSecret = await promptValue(
      rl,
      'AUTH_TOKEN_SECRET',
      existingAuthSecret || randomSecret()
    )
    const selfHostPassword = await promptValue(
      rl,
      'Self-host config password',
      existingSelfHostPassword || randomSecret()
    )
    if (userModeDefaultPort) {
      console.log('Shared server: picked a free high port so PVTKRRX does not clash with other users.')
    }
    const httpPort = await promptInteger(rl, 'HTTP port', userModeDefaultPort || existingPort, { min: 1, max: 65535 })
    const httpsPort = await promptInteger(rl, 'HTTPS port', userModeDefaultHttpsPort || existingHttpsPort, { min: 1, max: 65535 })
    const runtimeDir = await promptValue(rl, 'Runtime directory', defaultRuntimeDir)
    const safeExistingPublicBaseUrl = sanitizeHttpUrlDefault(existingPublicBaseUrl, '', {
      requireHttps: true
    })
    let defaultHttpsMode = resolveSelfHostHttpsMode(existingHttpsMode, safeExistingPublicBaseUrl)
    if (feral.isFeral && existingHttpsMode !== 'skip') defaultHttpsMode = 'proxy'
    defaultHttpsMode = resolveHttpsModeForPrivilege(defaultHttpsMode, plan.rootAllowed)
    if (plan.userMode) {
      console.log('HTTPS front door: "proxy" means a web server on this box already forwards to PVTKRRX')
      console.log(feral.isFeral
        ? `  (on Feral, setup can set that up for you at ${feral.publicBaseUrl}/).`
        : '  (setup cannot install Caddy without root).')
    }
    let selfHostHttpsMode = normalizeSelfHostHttpsMode(
      await promptValue(
        rl,
        plan.rootAllowed ? 'HTTPS front door mode (freedns/domain/proxy/skip)' : 'HTTPS front door mode (proxy/skip)',
        defaultHttpsMode
      )
    )
    if (!selfHostHttpsMode) selfHostHttpsMode = defaultHttpsMode
    const privilegeMode = resolveHttpsModeForPrivilege(selfHostHttpsMode, plan.rootAllowed)
    if (privilegeMode !== selfHostHttpsMode) {
      console.log(`"${selfHostHttpsMode}" needs root to install Caddy. Using "proxy" instead: point your own web server at PVTKRRX.`)
      selfHostHttpsMode = privilegeMode
    }

    let publicBaseUrl = httpsModeHasPublicUrl(selfHostHttpsMode) && !isTryCloudflareUrl(safeExistingPublicBaseUrl)
      ? safeExistingPublicBaseUrl
      : ''
    let freeDnsUpdateUrl = existingFreeDnsUpdateUrl
    if (httpsModeHasPublicUrl(selfHostHttpsMode)) {
      const publicUrlDefault = selfHostHttpsMode === 'proxy'
        ? (safeExistingPublicBaseUrl || feral.publicBaseUrl)
        : safeExistingPublicBaseUrl
      publicBaseUrl = await promptHttpUrl(
        rl,
        selfHostHttpsMode === 'proxy'
          ? 'Public HTTPS URL your web server serves PVTKRRX at'
          : 'Public HTTPS URL for Stremio install links',
        publicUrlDefault,
        {
          allowEmpty: false,
          requireHttps: true
        }
      )
      if (selfHostHttpsMode === 'freedns') {
        freeDnsUpdateUrl = await promptHttpUrl(
          rl,
          'FreeDNS update URL (optional)',
          existingFreeDnsUpdateUrl,
          {
            allowEmpty: true
          }
        )
      } else {
        freeDnsUpdateUrl = ''
      }
    } else {
      publicBaseUrl = ''
      freeDnsUpdateUrl = ''
    }
    const defaultPlaybackBaseUrl = resolveInstallPlaybackBaseUrl(
      existingPlaybackBaseUrl,
      publicBaseUrl,
      selfHostHttpsMode
    )
    let playbackBaseUrl = defaultPlaybackBaseUrl
    if (httpsModeHasPublicUrl(selfHostHttpsMode)) {
      playbackBaseUrl = await promptHttpUrl(
        rl,
        'Playback HTTPS URL for built-in /file and /playback (optional; leave blank to use the main host)',
        defaultPlaybackBaseUrl || publicBaseUrl,
        {
          allowEmpty: true,
          requireHttps: true
        }
      )
      if (!playbackBaseUrl) playbackBaseUrl = publicBaseUrl
    }

    let defaultAllowedWebOrigins = buildDefaultAllowedOrigins(
      publicBaseUrl,
      httpPort,
      httpsPort,
      String(mergedEnv.PVTKRRX_ALLOWED_WEB_ORIGINS || '').trim()
    )
    if (selfHostHttpsMode === 'proxy') {
      defaultAllowedWebOrigins = ensureOriginListed(defaultAllowedWebOrigins, publicBaseUrl)
    }
    const allowedWebOrigins = normalizeOriginList(
      await promptValue(
        rl,
        'Allowed browser origins (comma separated, optional)',
        defaultAllowedWebOrigins,
        { allowEmpty: true }
      ),
      defaultAllowedWebOrigins
    )
    const debridSetup = await promptDebridConfig(rl, existingConfig || {})

    const prowlarrDetectedHere = Boolean(prowlarr.installed)
    const qbitDetectedHere = Boolean(qbit.installed)
    if (prowlarrDetectedHere) {
      console.log('Prowlarr detected on this host. The suggested URL points to this server (loopback).')
    } else {
      console.log('Prowlarr was NOT detected on this host.')
      console.log('  Enter the URL PVTKRRX can reach (e.g. http://seedbox.example.com:9696)')
      console.log('  Only enter http://127.0.0.1:9696 if Prowlarr really runs on this same server.')
    }
    const jackettUrlDefault = prowlarrDetectedHere
      ? sanitizeHttpUrlDefault(prowlarr.url || existingConfig?.jackettUrl || '', 'http://localhost:9696')
      : sanitizeHttpUrlDefault(existingConfig?.jackettUrl || '', '', { allowEmpty: true })
    const jackettUrl = await promptHttpUrl(
      rl,
      'Prowlarr URL',
      jackettUrlDefault,
      { allowEmpty: !prowlarrDetectedHere && !jackettUrlDefault }
    )
    const jackettApiKey = await promptValue(
      rl,
      'Prowlarr API key',
      String(prowlarr.apiKey || existingConfig?.jackettApiKey || '').trim(),
      { allowEmpty: true }
    )
    if (qbitDetectedHere) {
      console.log('qBittorrent detected on this host. The suggested URL points to this server (loopback).')
    } else {
      console.log('qBittorrent was NOT detected on this host.')
      console.log('  Enter the URL PVTKRRX can reach (e.g. http://seedbox.example.com:8080)')
      console.log('  Only enter http://127.0.0.1:<port> if qBittorrent really runs on this same server.')
    }
    const feralQbitUrl = feral.isFeral ? noRoot.feralQbitDefaultUrl(os.homedir()) : ''
    const qbitUrlDefault = qbitDetectedHere
      ? sanitizeHttpUrlDefault(preferredQbitUrl || existingConfig?.qbitUrl || '', preferredQbitUrl)
      : sanitizeHttpUrlDefault(existingConfig?.qbitUrl || feralQbitUrl || '', '', { allowEmpty: true })
    const qbitUrl = await promptHttpUrl(
      rl,
      'qBittorrent URL',
      qbitUrlDefault,
      { allowEmpty: !qbitDetectedHere && !qbitUrlDefault }
    )
    const qbitUsername = await promptValue(
      rl,
      'qBittorrent username',
      String(qbit.username || existingConfig?.qbitUsername || '').trim(),
      { allowEmpty: true }
    )
    const qbitPassword = await promptValue(
      rl,
      'qBittorrent password',
      String(existingConfig?.qbitPassword || '').trim(),
      { allowEmpty: true }
    )
    const fileServerUrl = await promptHttpUrl(
      rl,
      'File Server URL (optional)',
      sanitizeHttpUrlDefault(existingConfig?.fileServerUrl, '', { allowEmpty: true }),
      { allowEmpty: true }
    )
    const fileServerAuth = await promptValue(
      rl,
      'File Server Authorization header (optional)',
      String(existingConfig?.fileServerAuth || '').trim(),
      { allowEmpty: true }
    )
    const maxResults = await promptInteger(
      rl,
      'Max results per search',
      String(existingConfig?.maxResults || 50).trim(),
      { min: 10, max: 200 }
    )
    const autoDeleteWatched = await promptBoolean(
      rl,
      'Auto-delete watched torrents/files',
      existingConfig?.autoDeleteWatched !== false
    )
    const watchedDeleteGraceSeconds = await promptInteger(
      rl,
      'Delete grace period seconds',
      String(existingConfig?.watchedDeleteGraceSeconds ?? 300).trim(),
      { min: 0, max: 86400 * 30 }
    )

    let installService = false
    let serviceName = defaultServiceName()
    let serviceUser = defaultServiceUser()
    let startUserMode = false
    let exposeOnFeral = false
    if (plan.keepalive) {
      startUserMode = await promptBoolean(rl, 'Start PVTKRRX now and keep it running with cron (no root needed)', true)
      if (startUserMode && plan.feralNginx && selfHostHttpsMode === 'proxy' && publicBaseUrl) {
        exposeOnFeral = await promptBoolean(rl, `Make PVTKRRX reachable at ${publicBaseUrl}/ through your Feral web server`, true)
      }
    } else if (plan.systemd) {
      installService = await promptBoolean(rl, 'Install/start systemd service for auto-boot', true)
      if (installService) {
        serviceName = await promptValue(rl, 'systemd service name', serviceName)
        serviceUser = await promptValue(rl, 'systemd service user', serviceUser)
      }
    }

    const proxyEnvUpdates = buildProxyEnvUpdates(selfHostHttpsMode, publicBaseUrl, mergedEnv)
    updateDotEnvFile(envPath, {
      ENCRYPTION_SECRET: encryptionSecret,
      AUTH_TOKEN_SECRET: authTokenSecret,
      PVTKRRX_SELF_HOST_PASSWORD: selfHostPassword,
      PVTKRRX_SERVER_ADMIN_TOKEN: selfHostPassword,
      PVTKRRX_SELF_HOST_MODE: 'true',
      PVTKRRX_SELF_HOST_HTTPS_MODE: selfHostHttpsMode,
      PVTKRRX_RUNTIME_DIR: runtimeDir,
      PVTKRRX_PUBLIC_BASE_URL: publicBaseUrl,
      PVTKRRX_FREEDNS_UPDATE_URL: freeDnsUpdateUrl,
      PVTKRRX_PLAYBACK_BASE_URL: playbackBaseUrl,
      PVTKRRX_ALLOWED_WEB_ORIGINS: allowedWebOrigins,
      PORT: String(httpPort),
      HTTPS_PORT: String(httpsPort),
      ...proxyEnvUpdates,
      ...buildFeralEnvUpdates(feral.isFeral, mergedEnv)
    })
    Object.assign(process.env, proxyEnvUpdates)

    process.env.ENCRYPTION_SECRET = encryptionSecret
    process.env.AUTH_TOKEN_SECRET = authTokenSecret
    process.env.PVTKRRX_SELF_HOST_PASSWORD = selfHostPassword
    process.env.PVTKRRX_SERVER_ADMIN_TOKEN = selfHostPassword
    process.env.PVTKRRX_SELF_HOST_MODE = 'true'
    process.env.PVTKRRX_SELF_HOST_HTTPS_MODE = selfHostHttpsMode
    process.env.PVTKRRX_RUNTIME_DIR = runtimeDir
    process.env.PVTKRRX_PUBLIC_BASE_URL = publicBaseUrl
    process.env.PVTKRRX_FREEDNS_UPDATE_URL = freeDnsUpdateUrl
    process.env.PVTKRRX_PLAYBACK_BASE_URL = playbackBaseUrl
    process.env.PVTKRRX_ALLOWED_WEB_ORIGINS = allowedWebOrigins
    process.env.PORT = String(httpPort)
    process.env.HTTPS_PORT = String(httpsPort)

    if (selfHostHttpsMode === 'freedns') {
      await updateFreeDnsRecord(freeDnsUpdateUrl)
    }
    if (plan.caddy && httpsModeInstallsCaddy(selfHostHttpsMode)) {
      const legacyTunnelResult = disableLegacyCloudflareTunnel(repoRoot)
      if (legacyTunnelResult?.message) {
        console.log(legacyTunnelResult.message)
      }
      const caddyResult = await ensureSelfHostCaddy(repoRoot, publicBaseUrl, httpPort)
      if (caddyResult?.message) {
        console.log(caddyResult.message)
      } else if (caddyResult?.configured) {
        console.log(`✓ Local Caddy route ready for ${caddyResult.hostname}`)
      }
    }

    const { normalizeAddonConfig } = require('../src/lib/shared')

    const nextConfig = normalizeAddonConfig({
      ...(existingConfig && typeof existingConfig === 'object' ? existingConfig : {}),
      jackettUrl,
      jackettApiKey,
      qbitUrl,
      qbitUsername,
      qbitPassword,
      provider: String(existingConfig?.provider || 'custom').trim() || 'custom',
      fileServerUrl,
      fileServerAuth,
      debrid: debridSetup.debrid,
      cacheSearch: debridSetup.cacheSearch,
      maxResults,
      autoDeleteWatched,
      watchedDeleteGraceSeconds,
      lanPairEnabled: false,
      lanPairRequired: false
    }, {
      includeLocalSecrets: true
    })

    const localConfigPath = path.join(runtimeDir, 'local-config.json')
    saveSecureJsonFile(localConfigPath, nextConfig, { secret: encryptionSecret })
    const adminState = ensureServerAdminToken(runtimeDir, {
      env: process.env,
      createIfMissing: true
    })

    const prowlarrSync = await ensureProwlarrQbitDownloadClient({
      prowlarrUrl: jackettUrl,
      prowlarrApiKey: jackettApiKey,
      qbitUrl,
      qbitUsername,
      qbitPassword,
      queueingEnabled: Boolean(qbit.queueingEnabled)
    })
    if (prowlarrSync.ok) {
      console.log(`✓ Prowlarr qBittorrent download client ${prowlarrSync.action}`)
    } else if (prowlarrSync.message) {
      console.warn(`⚠ Prowlarr qBittorrent download client: ${prowlarrSync.message}`)
    }

    // Sports artwork is served by the SportsMeta service
    // (https://sportsmeta.pvtkrrx.cc). PVTKRRX no longer pre-seeds or refreshes
    // a local TheSportsDB image cache during install.

    let serviceResult = null
    if (installService) {
      ensureOwnership(runtimeDir, serviceUser, repoRoot)
      try {
        serviceResult = installSystemdService({
          repoRoot,
          nodePath: bundledNodePath,
          serviceName,
          user: serviceUser
        })
      } catch (error) {
        console.warn(`systemd install skipped: ${error.message}`)
      }
    }

    let userModeResult = null
    if (startUserMode) {
      userModeResult = await startUserModeRuntime({
        repoRoot,
        runtimeDir,
        nodePath: bundledNodePath,
        httpPort,
        publicBaseUrl,
        feral,
        exposeOnFeral,
        confirmNginxOverwrite: (nginxPlan) => {
          console.log(`${nginxPlan.path} already exists and is different from what setup would write.`)
          return promptBoolean(rl, 'Replace it with the PVTKRRX version', false)
        }
      })
    }

    const displayOrigin = deriveDisplayOrigin(publicBaseUrl, httpPort, selfHostHttpsMode)
    const configureBootstrapUrl = buildServerAdminBootstrapUrl(displayOrigin, adminState.token)
    console.log('')
    console.log('PVTKRRX server setup finished')
    console.log(`App directory: ${repoRoot}`)
    console.log(`Runtime directory: ${runtimeDir}`)
    console.log(`HTTPS mode: ${describeSelfHostHttpsMode(selfHostHttpsMode)}`)
    console.log(`Saved config: ${localConfigPath}`)
    console.log(`Self-host password file: ${adminState.path || path.join(runtimeDir, 'server-admin-token')}`)
    printWorkingUrlSummary(displayOrigin, configureBootstrapUrl, publicBaseUrl)
    const playbackOriginLine = describePlaybackOrigin(displayOrigin, publicBaseUrl, playbackBaseUrl)
    if (playbackOriginLine) console.log(playbackOriginLine)
    if (publicBaseUrl) {
      console.log(`Allowed web origins: ${allowedWebOrigins || '(none)'}`)
    } else {
      console.log('Remote Stremio installs need a real HTTPS origin. Add one later by setting PVTKRRX_PUBLIC_BASE_URL in .env and restarting the service.')
    }
    console.log(`HTTP port: ${httpPort}`)
    console.log(`HTTPS port: ${httpsPort}`)
    console.log(`Node binary: ${bundledNodePath}`)
    if (serviceResult) {
      console.log(`systemd service: ${serviceResult.serviceName}.service`)
      console.log(`Service unit: ${serviceResult.unitPath}`)
      console.log(`Service user: ${serviceResult.user}`)
    } else if (!printUserModeSummary(userModeResult, { feral })) {
      printNotRunningFallback(repoRoot, userModeResult, plan)
    }
  } finally {
    rl.close()
  }
}

// ─── Auto-detection ────────────────────────────────────────────────

function findProwlarrConfig() {
  const prowlarrDataDir = String(process.env.PVTKRRX_PROWLARR_DATA || '').trim()
  const candidates = [
    prowlarrDataDir ? path.join(prowlarrDataDir, 'config.xml') : null,
    '/var/lib/prowlarr/config.xml',
    path.join(os.homedir(), '.config', 'Prowlarr', 'config.xml'),
    '/opt/Prowlarr/config.xml'
  ].filter(Boolean)

  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

function parseProwlarrConfigXml(configPath) {
  const xml = fs.readFileSync(configPath, 'utf8')
  const apiKey = (xml.match(/<ApiKey>([^<]+)<\/ApiKey>/) || [])[1] || ''
  const port = (xml.match(/<Port>([^<]+)<\/Port>/) || [])[1] || '9696'
  return { apiKey: apiKey.trim(), port: Number.parseInt(port.trim(), 10) || 9696 }
}

function findQbitConfig() {
  const qbitUser = String(process.env.PVTKRRX_QBIT_USER || 'qbittorrent').trim()
  const candidates = [
    `/var/lib/${qbitUser}/.config/qBittorrent/qBittorrent.conf`,
    path.join(os.homedir(), '.config', 'qBittorrent', 'qBittorrent.conf'),
    `/home/${qbitUser}/.config/qBittorrent/qBittorrent.conf`
  ]

  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

function parseQbitConfig(configPath) {
  const ini = fs.readFileSync(configPath, 'utf8')
  const portMatch = ini.match(/WebUI\\Port=(\d+)/) || ini.match(/web_ui_port=(\d+)/i)
  const usernameMatch = ini.match(/WebUI\\Username=(.+)/)
  const savePathMatch = ini.match(/Session\\DefaultSavePath=(.+)/)
  const queueingEnabledMatch = ini.match(/(?:Session\\)?QueueingSystemEnabled=(true|false)/i)

  return {
    port: portMatch ? Number.parseInt(portMatch[1], 10) : null,
    username: usernameMatch ? usernameMatch[1].trim() : '',
    savePath: savePathMatch ? savePathMatch[1].trim() : '',
    queueingEnabled: queueingEnabledMatch ? queueingEnabledMatch[1].toLowerCase() === 'true' : false
  }
}

async function runAuto() {
  const repoRoot = path.resolve(__dirname, '..')
  const envPath = path.join(repoRoot, '.env')
  const envFromFile = parseDotEnvFile(envPath)
  const defaultRuntimeDir = String(
    envFromFile.PVTKRRX_RUNTIME_DIR ||
    process.env.PVTKRRX_RUNTIME_DIR ||
    path.join(repoRoot, 'data', 'pvtkrrx')
  ).trim()
  const mergedEnv = { ...envFromFile, ...process.env, PVTKRRX_RUNTIME_DIR: defaultRuntimeDir }
  const existingSecret = String(mergedEnv.ENCRYPTION_SECRET || '').trim()
  const existingAuthSecret = String(mergedEnv.AUTH_TOKEN_SECRET || '').trim()
  const existingSelfHostPassword = resolveExistingSelfHostPassword(defaultRuntimeDir, mergedEnv)
  const existingConfig = loadExistingServerConfig(defaultRuntimeDir, existingSecret)
  const bundledNodePath = String(process.env.PVTKRRX_NODE_PATH || process.execPath).trim() || process.execPath
  const feral = noRoot.detectFeral()
  const privilege = noRoot.detectPrivilege()
  // Non-interactive: a password-sudo account keeps the old behaviour (try sudo).
  const rootPlan = resolveInstallerPlan({ platform: process.platform, privilege, feral: feral.isFeral })
  setRootAccessAllowed(!rootPlan.userMode)
  const userModePort = rootPlan.userMode && !String(mergedEnv.PORT || '').trim()
    ? await noRoot.pickFreePort()
    : 0
  const userModeHttpsPort = rootPlan.userMode && !String(mergedEnv.HTTPS_PORT || '').trim()
    ? await noRoot.pickFreePort({ avoid: [userModePort] })
    : 0
  const httpPort = userModePort || Number.parseInt(String(mergedEnv.PORT || '7000').trim(), 10) || 7000
  const httpsPort = userModeHttpsPort || Number.parseInt(String(mergedEnv.HTTPS_PORT || '7001').trim(), 10) || 7001
  const existingPublicBaseUrl = sanitizeHttpUrlDefault(mergedEnv.PVTKRRX_PUBLIC_BASE_URL || '', '', {
    requireHttps: true
  })
  const existingPlaybackBaseUrl = sanitizeHttpUrlDefault(mergedEnv.PVTKRRX_PLAYBACK_BASE_URL || '', '', {
    requireHttps: true,
    allowEmpty: true
  })
  const existingFreeDnsUpdateUrl = sanitizeHttpUrlDefault(mergedEnv.PVTKRRX_FREEDNS_UPDATE_URL || '', '', {
    allowEmpty: true
  })
  const existingHttpsMode = normalizeSelfHostHttpsMode(mergedEnv.PVTKRRX_SELF_HOST_HTTPS_MODE || '')
  let selfHostHttpsMode = resolveSelfHostHttpsMode(existingHttpsMode, existingPublicBaseUrl)
  let publicBaseUrl = httpsModeHasPublicUrl(selfHostHttpsMode) && !isTryCloudflareUrl(existingPublicBaseUrl)
    ? existingPublicBaseUrl
    : ''
  if (rootPlan.userMode) {
    if (feral.isFeral && existingHttpsMode !== 'skip' && (!publicBaseUrl || !existingHttpsMode)) {
      selfHostHttpsMode = 'proxy'
      publicBaseUrl = publicBaseUrl || feral.publicBaseUrl
    } else {
      selfHostHttpsMode = resolveHttpsModeForPrivilege(selfHostHttpsMode, false)
      if (selfHostHttpsMode === 'proxy' && !publicBaseUrl) selfHostHttpsMode = 'skip'
    }
  }

  if (httpsModeHasPublicUrl(selfHostHttpsMode) && !publicBaseUrl) {
    throw new Error(`PVTKRRX_SELF_HOST_HTTPS_MODE=${selfHostHttpsMode} requires PVTKRRX_PUBLIC_BASE_URL to be set`)
  }

  if (selfHostHttpsMode === 'skip') {
    publicBaseUrl = ''
  }
  const playbackBaseUrl = resolveInstallPlaybackBaseUrl(
    existingPlaybackBaseUrl,
    publicBaseUrl,
    selfHostHttpsMode
  )

  console.log('PVTKRRX auto-configuration')
  console.log(`HTTPS mode: ${describeSelfHostHttpsMode(selfHostHttpsMode)}`)
  console.log('')

  const prowlarr = await discoverProwlarrConfig({ useHints: false })
  const qbit = await discoverQbitConfig({ useHints: false })
  const envQbitPort = normalizePortNumber(mergedEnv.PVTKRRX_QBIT_WEBUI_PORT || '', 0)
  const preferredQbitUrl = buildLoopbackHttpUrl(
    envQbitPort || normalizePortNumber(qbit.port || '', 0) || 8080
  )

  const prowlarrDetectedHere = Boolean(prowlarr.installed)
  const qbitDetectedHere = Boolean(qbit.installed)
  const existingJackettUrl = String(existingConfig?.jackettUrl || '').trim()
  const existingQbitUrl = String(existingConfig?.qbitUrl || '').trim()

  let jackettUrl = ''
  if (prowlarr.url) {
    jackettUrl = sanitizeHttpUrlDefault(prowlarr.url, '', { allowEmpty: true })
  } else if (existingJackettUrl) {
    jackettUrl = sanitizeHttpUrlDefault(existingJackettUrl, '', { allowEmpty: true })
  }
  let jackettApiKey = String(prowlarr.apiKey || existingConfig?.jackettApiKey || '').trim()
  let qbitUrl = ''
  if (qbitDetectedHere) {
    qbitUrl = sanitizeHttpUrlDefault(preferredQbitUrl || qbit.url || '', '', { allowEmpty: true })
  } else if (existingQbitUrl) {
    qbitUrl = sanitizeHttpUrlDefault(existingQbitUrl, '', { allowEmpty: true })
  }
  let qbitUsername = String(qbit.username || existingConfig?.qbitUsername || '').trim()
  let qbitPassword = String(existingConfig?.qbitPassword || '').trim()

  if (prowlarrDetectedHere) {
    console.log(`✓ Prowlarr detected on this host${prowlarr.configPath ? ` at ${prowlarr.configPath}` : ''}`)
    console.log(`  URL: ${jackettUrl || '(none)'}`)
    if (jackettApiKey) console.log(`  API key: ${jackettApiKey.slice(0, 8)}...`)
  } else if (existingJackettUrl) {
    console.log(`• Prowlarr not detected on this host. Keeping saved URL: ${existingJackettUrl}`)
    console.log('  If Prowlarr runs on a different seedbox or VPS, leave this saved URL in place.')
    console.log('  If you intended Prowlarr to be on this server, install it locally and re-run the installer.')
  } else {
    console.log('⚠ Prowlarr not detected on this host and no saved URL present.')
    console.log('  Leaving Prowlarr URL empty. Set it later in /configure:')
    console.log('    • http://127.0.0.1:9696 only if Prowlarr is on this same server')
    console.log('    • http://<seedbox-hostname>:<port> if Prowlarr runs elsewhere')
  }

  if (qbitDetectedHere) {
    console.log(`✓ qBittorrent detected on this host${qbit.configPath ? ` at ${qbit.configPath}` : ''}`)
    console.log(`  URL: ${qbitUrl || '(none)'}`)
    if (qbitUsername) console.log(`  Username: ${qbitUsername}`)
    if (qbit.savePath) console.log(`  Save path: ${qbit.savePath}`)
    if (qbit.localHostAuthDisabled) console.log('  Localhost auth: disabled')
  } else if (existingQbitUrl) {
    console.log(`• qBittorrent not detected on this host. Keeping saved URL: ${existingQbitUrl}`)
    console.log('  If qBittorrent runs on a different seedbox or VPS, leave this saved URL in place.')
  } else {
    console.log('⚠ qBittorrent not detected on this host and no saved URL present.')
    console.log('  Leaving qBittorrent URL empty. Set it later in /configure:')
    console.log('    • http://127.0.0.1:8080 only if qBittorrent is on this same server')
    console.log('    • http://<seedbox-hostname>:<port> if qBittorrent runs elsewhere')
  }

  // ── Secrets ──
  const encryptionSecret = existingSecret || randomSecret()
  const authTokenSecret = existingAuthSecret || randomSecret()
  const selfHostPassword = existingSelfHostPassword || randomSecret()

  // ── Write .env ──
  let allowedWebOrigins = buildDefaultAllowedOrigins(
    publicBaseUrl,
    httpPort,
    httpsPort,
    String(mergedEnv.PVTKRRX_ALLOWED_WEB_ORIGINS || '').trim()
  )
  if (selfHostHttpsMode === 'proxy') {
    allowedWebOrigins = ensureOriginListed(allowedWebOrigins, publicBaseUrl)
  }
  const proxyEnvUpdates = buildProxyEnvUpdates(selfHostHttpsMode, publicBaseUrl, mergedEnv)

  updateDotEnvFile(envPath, {
    ENCRYPTION_SECRET: encryptionSecret,
    AUTH_TOKEN_SECRET: authTokenSecret,
    PVTKRRX_SELF_HOST_PASSWORD: selfHostPassword,
    PVTKRRX_SERVER_ADMIN_TOKEN: selfHostPassword,
    PVTKRRX_SELF_HOST_MODE: 'true',
    PVTKRRX_SELF_HOST_HTTPS_MODE: selfHostHttpsMode,
    PVTKRRX_RUNTIME_DIR: defaultRuntimeDir,
    PVTKRRX_PUBLIC_BASE_URL: publicBaseUrl,
    PVTKRRX_FREEDNS_UPDATE_URL: existingFreeDnsUpdateUrl,
    PVTKRRX_PLAYBACK_BASE_URL: playbackBaseUrl,
    PVTKRRX_ALLOWED_WEB_ORIGINS: allowedWebOrigins,
    PORT: String(httpPort),
    HTTPS_PORT: String(httpsPort),
    ...proxyEnvUpdates,
    ...buildFeralEnvUpdates(feral.isFeral, mergedEnv)
  })
  Object.assign(process.env, proxyEnvUpdates)

  // ── Set process env for normalizeAddonConfig ──
  process.env.ENCRYPTION_SECRET = encryptionSecret
  process.env.AUTH_TOKEN_SECRET = authTokenSecret
  process.env.PVTKRRX_SELF_HOST_PASSWORD = selfHostPassword
  process.env.PVTKRRX_SERVER_ADMIN_TOKEN = selfHostPassword
  process.env.PVTKRRX_SELF_HOST_MODE = 'true'
  process.env.PVTKRRX_SELF_HOST_HTTPS_MODE = selfHostHttpsMode
  process.env.PVTKRRX_RUNTIME_DIR = defaultRuntimeDir
  process.env.PVTKRRX_PUBLIC_BASE_URL = publicBaseUrl
  process.env.PVTKRRX_FREEDNS_UPDATE_URL = existingFreeDnsUpdateUrl
  process.env.PVTKRRX_PLAYBACK_BASE_URL = playbackBaseUrl
  process.env.PVTKRRX_ALLOWED_WEB_ORIGINS = allowedWebOrigins
  process.env.PORT = String(httpPort)
  process.env.HTTPS_PORT = String(httpsPort)

  if (selfHostHttpsMode === 'freedns') {
    await updateFreeDnsRecord(existingFreeDnsUpdateUrl)
  }
  if (rootPlan.caddy && httpsModeInstallsCaddy(selfHostHttpsMode)) {
    const legacyTunnelResult = disableLegacyCloudflareTunnel(repoRoot)
    if (legacyTunnelResult?.message) {
      console.log(legacyTunnelResult.message)
    }
    const caddyResult = await ensureSelfHostCaddy(repoRoot, publicBaseUrl, httpPort)
    if (caddyResult?.message) {
      console.log(caddyResult.message)
    } else if (caddyResult?.configured) {
      console.log(`✓ Local Caddy route ready for ${caddyResult.hostname}`)
    }
  }

  // ── Write local config ──
  const { normalizeAddonConfig } = require('../src/lib/shared')

  const nextConfig = normalizeAddonConfig({
    ...(existingConfig && typeof existingConfig === 'object' ? existingConfig : {}),
    jackettUrl,
    jackettApiKey,
    qbitUrl,
    qbitUsername,
    qbitPassword,
    provider: String(existingConfig?.provider || 'custom').trim() || 'custom',
    fileServerUrl: sanitizeHttpUrlDefault(existingConfig?.fileServerUrl || '', '', { allowEmpty: true }),
    fileServerAuth: String(existingConfig?.fileServerAuth || '').trim(),
    maxResults: existingConfig?.maxResults || 50,
    autoDeleteWatched: existingConfig?.autoDeleteWatched !== false,
    watchedDeleteGraceSeconds: existingConfig?.watchedDeleteGraceSeconds ?? 300,
    lanPairEnabled: false,
    lanPairRequired: false
  }, { includeLocalSecrets: true })

  fs.mkdirSync(defaultRuntimeDir, { recursive: true })
  if (process.platform !== 'win32') {
    try { fs.chmodSync(defaultRuntimeDir, 0o700) } catch (_) {}
  }
  const localConfigPath = path.join(defaultRuntimeDir, 'local-config.json')
  saveSecureJsonFile(localConfigPath, nextConfig, { secret: encryptionSecret })
  const adminState = ensureServerAdminToken(defaultRuntimeDir, {
    env: process.env,
    createIfMissing: true
  })

  const prowlarrSync = await ensureProwlarrQbitDownloadClient({
    prowlarrUrl: jackettUrl,
    prowlarrApiKey: jackettApiKey,
    qbitUrl,
    qbitUsername,
    qbitPassword,
    queueingEnabled: Boolean(qbit.queueingEnabled)
  })
  if (!prowlarrSync.ok) {
    console.warn(`Prowlarr qBittorrent download client: ${prowlarrSync.message}`)
  } else {
    console.log(`✓ Prowlarr qBittorrent download client ${prowlarrSync.action}`)
  }

  console.log('')
  console.log(`✓ Config saved to ${localConfigPath}`)
  console.log(`✓ Self-host password: ${adminState.path ? fs.readFileSync(adminState.path, 'utf8').trim() : adminState.token}`)

  // Sports artwork is served by SportsMeta (https://sportsmeta.pvtkrrx.cc);
  // no local TheSportsDB cache is populated from this installer anymore.

  // ── systemd service ──
  let serviceResult = null
  let userModeResult = null
  if (rootPlan.keepalive) {
    userModeResult = await startUserModeRuntime({
      repoRoot,
      runtimeDir: defaultRuntimeDir,
      nodePath: bundledNodePath,
      httpPort,
      publicBaseUrl,
      feral,
      exposeOnFeral: rootPlan.feralNginx && selfHostHttpsMode === 'proxy' && Boolean(publicBaseUrl),
      // Non-interactive: never replace a pvtkrrx.conf the user changed.
      confirmNginxOverwrite: () => false
    })
  } else if (rootPlan.systemd) {
    const serviceName = defaultServiceName()
    const serviceUser = defaultServiceUser()
    ensureOwnership(defaultRuntimeDir, serviceUser, repoRoot)
    try {
      serviceResult = installSystemdService({
        repoRoot,
        nodePath: bundledNodePath,
        serviceName,
        user: serviceUser
      })
      console.log(`✓ systemd service: ${serviceResult.serviceName}.service (${serviceResult.unitPath})`)
    } catch (error) {
      console.warn(`⚠ systemd install skipped: ${error.message}`)
    }
  }

  const displayOrigin = deriveDisplayOrigin(publicBaseUrl, httpPort, selfHostHttpsMode)
  const configureBootstrapUrl = buildServerAdminBootstrapUrl(displayOrigin, adminState.token)
  console.log('')
  console.log('─── Summary ───')
  console.log(`HTTPS mode: ${describeSelfHostHttpsMode(selfHostHttpsMode)}`)
  console.log(`Prowlarr:    ${jackettUrl}`)
  console.log(`qBittorrent: ${qbitUrl}`)
  printWorkingUrlSummary(displayOrigin, configureBootstrapUrl, publicBaseUrl)
  const playbackOriginLine = describePlaybackOrigin(displayOrigin, publicBaseUrl, playbackBaseUrl)
  if (playbackOriginLine) console.log(playbackOriginLine)
  console.log(`HTTP port:   ${httpPort}`)
  console.log(`Node binary: ${bundledNodePath}`)
  if (rootPlan.keepalive && !printUserModeSummary(userModeResult, { feral })) {
    printNotRunningFallback(repoRoot, userModeResult, rootPlan)
  } else if (!rootPlan.keepalive && !serviceResult) {
    printNotRunningFallback(repoRoot, null, rootPlan)
  }
}

if (require.main === module) {
  const isAuto = process.argv.includes('--auto') || !process.stdin.isTTY || !process.stdout.isTTY
  const entry = isAuto ? runAuto : run
  entry().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
}

module.exports = {
  basePathFromUrl,
  buildFeralEnvUpdates,
  buildProxyEnvUpdates,
  ensureOriginListed,
  httpsModeHasPublicUrl,
  httpsModeInstallsCaddy,
  normalizeSelfHostHttpsMode,
  resolveHttpsModeForPrivilege,
  resolveInstallerPlan,
  rootAccess,
  runAsRoot,
  setRootAccessAllowed,
  buildServerAdminBootstrapUrl,
  buildDefaultAllowedOrigins,
  defaultServiceName,
  defaultServiceUser,
  deriveDisplayOrigin,
  isTryCloudflareUrl,
  printWorkingUrlSummary,
  runFullBootstrap,
  run,
  runAuto,
  normalizeOrigin,
  normalizeOriginList,
  resolveSelfHostHttpsMode,
  resolveInstallPlaybackBaseUrl,
  resolveExistingSelfHostPassword,
  parseDotEnvFile,
  parseHttpUrl,
  updateDotEnvFile,
  writeInstallerSummaryLine
}
