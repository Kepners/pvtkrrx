const crypto = require('node:crypto')

const VIDEO_EXTENSIONS = [ '.mkv', '.mp4', '.avi', '.mov', '.wmv', '.ts', '.m4v' ]
const RAR_EXT_RE = /\.(?:rar|r\d{2,3}|part\d{1,3}\.rar)$/i
const SAMPLE_HINT_RE = /(^|[\\/._ -])(sample|trailer)([\\/._ -]|$)/i
const LEGACY_AVI_TITLE_RE = /(?:^|[ ._\-[\]()])(?:xvid|divx)(?:$|[ ._\-[\]()])|\.avi(?:$|[ ._\-[\]()])/i

function parseTorrentFileName(contentDisposition, fallback = 'download.torrent') {
  const text = String(contentDisposition || '')
  const utf8Match = text.match(/filename\*=UTF-8''([^;]+)/i)
  if (utf8Match && utf8Match[1]) {
    try {
      const decoded = decodeURIComponent(utf8Match[1]).trim()
      if (decoded) return decoded
    } catch (_) {}
  }
  const plainMatch = text.match(/filename="?([^\";]+)"?/i)
  if (plainMatch && plainMatch[1]) {
    const value = String(plainMatch[1]).trim()
    if (value) return value
  }
  return fallback
}

async function fetchTorrentPayload(link, options = {}) {
  const target = String(link || '').trim()
  if (!target) throw new Error('Empty tracker link')

  const timeoutMs = Math.max(1000, Number(options.timeoutMs || 10000))
  const response = await fetch(target, {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Accept: 'application/x-bittorrent, application/octet-stream, */*'
    }
  })

  if (!response.ok) {
    const err = new Error(`tracker download HTTP ${response.status}`)
    err.status = Number(response.status || 0)
    if (err.status === 429) {
      err.code = 'TRACKER_RATE_LIMITED'
      const retryAfter = Number.parseInt(String(response.headers?.get?.('retry-after') || ''), 10)
      if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfterSeconds = retryAfter
    }
    throw err
  }

  const bytes = new Uint8Array(await response.arrayBuffer())
  if (!bytes.length) throw new Error('tracker download returned empty payload')

  const fileName = parseTorrentFileName(
    response.headers.get('content-disposition'),
    'download.torrent'
  )

  return { bytes, fileName }
}

// One play press used to download the same private-tracker .torrent up to three
// times (Real-Debrid attempt, Premiumize attempt, qBit add), and Stremio retries
// a failed play about six times — roughly 18 downloads in 15 seconds, which is
// exactly what gets a private tracker to answer 429. This shares one download
// per link for a short window, and remembers a 429 for a cooldown so retries do
// not keep hammering the tracker. In memory only; keyed by a hash of the link so
// the passkey in the URL is never held as a map key.
const PAYLOAD_CACHE_TTL_MS = 10 * 60 * 1000
const PAYLOAD_CACHE_MAX_ENTRIES = 16
const PAYLOAD_CACHE_MAX_BYTES = 4 * 1024 * 1024
const RATE_LIMIT_COOLDOWN_DEFAULT_MS = 60 * 1000
const RATE_LIMIT_COOLDOWN_MAX_MS = 10 * 60 * 1000
const payloadCache = new Map()

function payloadCacheKey(link) {
  return crypto.createHash('sha256').update(String(link || '').trim()).digest('hex')
}

function prunePayloadCache(now = Date.now()) {
  for (const [key, entry] of payloadCache.entries()) {
    if (!entry || (entry.expiresAt && entry.expiresAt <= now)) payloadCache.delete(key)
  }
  while (payloadCache.size > PAYLOAD_CACHE_MAX_ENTRIES) {
    payloadCache.delete(payloadCache.keys().next().value)
  }
}

function rateLimitedError(entry) {
  const err = new Error('tracker download HTTP 429')
  err.status = 429
  err.code = 'TRACKER_RATE_LIMITED'
  err.cached = true
  err.retryAfterSeconds = Math.max(1, Math.ceil((entry.expiresAt - Date.now()) / 1000))
  return err
}

async function fetchTorrentPayloadShared(link, options = {}) {
  const target = String(link || '').trim()
  if (!target) throw new Error('Empty tracker link')
  const key = payloadCacheKey(target)
  const now = Date.now()
  prunePayloadCache(now)

  const cached = payloadCache.get(key)
  if (cached) {
    if (cached.rateLimited) throw rateLimitedError(cached)
    if (cached.payload) return cached.payload
    if (cached.promise) return cached.promise
  }

  const entry = { expiresAt: 0, promise: null, payload: null, rateLimited: false }
  entry.promise = (async () => {
    try {
      const payload = await fetchTorrentPayload(target, options)
      entry.promise = null
      // Only keep something that starts like a bencoded torrent: a 200 login page
      // must not be replayed for ten minutes.
      if (payload.bytes.length <= PAYLOAD_CACHE_MAX_BYTES && payload.bytes[0] === 0x64) {
        entry.payload = payload
        entry.expiresAt = Date.now() + PAYLOAD_CACHE_TTL_MS
      } else {
        payloadCache.delete(key)
      }
      return payload
    } catch (err) {
      entry.promise = null
      if (Number(err?.status) === 429) {
        const requested = Number(err.retryAfterSeconds || 0) * 1000
        const cooldown = Math.min(RATE_LIMIT_COOLDOWN_MAX_MS, Math.max(RATE_LIMIT_COOLDOWN_DEFAULT_MS, requested))
        entry.rateLimited = true
        entry.expiresAt = Date.now() + cooldown
        err.retryAfterSeconds = Math.ceil(cooldown / 1000)
      } else {
        payloadCache.delete(key)
      }
      throw err
    }
  })()
  payloadCache.set(key, entry)
  return entry.promise
}

function clearTorrentPayloadCache() {
  payloadCache.clear()
}

function isTrackerRateLimitError(err) {
  return Number(err?.status) === 429 || err?.code === 'TRACKER_RATE_LIMITED'
}

function decodeTorrentText(value) {
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8')
  if (typeof value === 'string') return value
  return ''
}

function parseBencodeValue(buffer, startIndex = 0) {
  const token = buffer[startIndex]
  if (token === 0x69) {
    const end = buffer.indexOf(0x65, startIndex + 1)
    if (end === -1) throw new Error('Invalid bencode integer')
    const value = Number.parseInt(buffer.subarray(startIndex + 1, end).toString('ascii'), 10)
    if (!Number.isFinite(value)) throw new Error('Invalid bencode integer value')
    return { value, nextIndex: end + 1 }
  }

  if (token === 0x6c) {
    const value = []
    let index = startIndex + 1
    while (buffer[index] !== 0x65) {
      if (index >= buffer.length) throw new Error('Invalid bencode list')
      const parsed = parseBencodeValue(buffer, index)
      value.push(parsed.value)
      index = parsed.nextIndex
    }
    return { value, nextIndex: index + 1 }
  }

  if (token === 0x64) {
    const value = {}
    let index = startIndex + 1
    while (buffer[index] !== 0x65) {
      if (index >= buffer.length) throw new Error('Invalid bencode dictionary')
      const keyParsed = parseBencodeValue(buffer, index)
      const key = decodeTorrentText(keyParsed.value)
      const nextParsed = parseBencodeValue(buffer, keyParsed.nextIndex)
      value[key] = nextParsed.value
      index = nextParsed.nextIndex
    }
    return { value, nextIndex: index + 1 }
  }

  if (token >= 0x30 && token <= 0x39) {
    const colon = buffer.indexOf(0x3a, startIndex)
    if (colon === -1) throw new Error('Invalid bencode string')
    const length = Number.parseInt(buffer.subarray(startIndex, colon).toString('ascii'), 10)
    if (!Number.isFinite(length) || length < 0) throw new Error('Invalid bencode string length')
    const valueStart = colon + 1
    const valueEnd = valueStart + length
    if (valueEnd > buffer.length) throw new Error('Invalid bencode string bounds')
    return { value: buffer.subarray(valueStart, valueEnd), nextIndex: valueEnd }
  }

  throw new Error(`Unsupported bencode token at ${startIndex}`)
}

function parseBencode(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  const parsed = parseBencodeValue(buffer, 0)
  return parsed.value
}

function extractRawTorrentInfo(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || [])
  if (!buffer.length || buffer[0] !== 0x64) return Buffer.alloc(0)

  let index = 1
  while (index < buffer.length && buffer[index] !== 0x65) {
    const keyParsed = parseBencodeValue(buffer, index)
    const key = decodeTorrentText(keyParsed.value)
    const valueStart = keyParsed.nextIndex
    const valueParsed = parseBencodeValue(buffer, valueStart)
    if (key === 'info') {
      return Buffer.from(buffer.subarray(valueStart, valueParsed.nextIndex))
    }
    index = valueParsed.nextIndex
  }

  return Buffer.alloc(0)
}

function computeTorrentInfoHash(bytes) {
  const rawInfo = extractRawTorrentInfo(bytes)
  if (!rawInfo.length) return ''
  return crypto.createHash('sha1').update(rawInfo).digest('hex')
}

function normalizeTorrentPathSegments(value) {
  if (Array.isArray(value)) {
    return value.map(segment => decodeTorrentText(segment).trim()).filter(Boolean)
  }

  const single = decodeTorrentText(value).trim()
  return single ? [single] : []
}

function listTorrentPayloadTrackers(bytes) {
  const root = parseBencode(bytes)
  const trackers = []

  function addTracker(value) {
    const tracker = decodeTorrentText(value).trim()
    if (!tracker) return
    if (!/^(?:https?|udp):\/\//i.test(tracker)) return
    trackers.push(tracker)
  }

  addTracker(root?.announce)

  const announceList = root?.['announce-list']
  if (Array.isArray(announceList)) {
    for (const tier of announceList) {
      if (Array.isArray(tier)) {
        tier.forEach(addTracker)
      } else {
        addTracker(tier)
      }
    }
  }

  return Array.from(new Set(trackers))
}

function listTorrentPayloadFiles(bytes) {
  const root = parseBencode(bytes)
  const info = root?.info
  if (!info || typeof info !== 'object') return []

  if (Array.isArray(info.files)) {
    return info.files.map((file, index) => {
      const pathSegments = normalizeTorrentPathSegments(file['path.utf-8'] || file.path)
      const joinedPath = pathSegments.join('/')
      return {
        index,
        path: joinedPath,
        name: pathSegments[pathSegments.length - 1] || '',
        size: Math.max(0, Number(file.length || 0))
      }
    }).filter(file => file.name)
  }

  const singleName = decodeTorrentText(info['name.utf-8'] || info.name).trim()
  if (!singleName) return []
  return [{
    index: 0,
    path: singleName,
    name: singleName,
    size: Math.max(0, Number(info.length || 0))
  }]
}

function isPrivateTorrentPayload(bytes) {
  try {
    const root = parseBencode(bytes)
    return Number(root?.info?.private || 0) === 1
  } catch (_) {
    return false
  }
}

function isVideoFileName(name) {
  const value = String(name || '').toLowerCase()
  return VIDEO_EXTENSIONS.some(ext => value.endsWith(ext))
}

function isLegacyAviVideoName(name) {
  const value = String(name || '').toLowerCase()
  return value.endsWith('.avi') || LEGACY_AVI_TITLE_RE.test(value)
}

function isArchiveFileName(name) {
  return RAR_EXT_RE.test(String(name || '').toLowerCase())
}

function isSampleVideoName(name) {
  return SAMPLE_HINT_RE.test(String(name || ''))
}

function inspectTorrentPayload(bytes) {
  const files = listTorrentPayloadFiles(bytes)
  const archiveFiles = files.filter(file => isArchiveFileName(file.name))
  const videoFiles = files.filter(file => isVideoFileName(file.name))
  const directVideoFiles = videoFiles.filter(file => !isSampleVideoName(file.name))
  const legacyAviVideoFiles = directVideoFiles.filter(file => isLegacyAviVideoName(file.name))
  const supportedDirectVideoFiles = directVideoFiles.filter(file => !isLegacyAviVideoName(file.name))
  const infoHash = computeTorrentInfoHash(bytes)
  const trackers = listTorrentPayloadTrackers(bytes)
  const selectedVideoFile = supportedDirectVideoFiles
    .slice()
    .sort((a, b) => Math.max(0, Number(b?.size || 0)) - Math.max(0, Number(a?.size || 0)))[0] || null

  return {
    infoHash,
    trackers,
    private: isPrivateTorrentPayload(bytes),
    selectedVideoFileIdx: Number.isFinite(Number(selectedVideoFile?.index)) ? Number(selectedVideoFile.index) : 0,
    selectedVideoFileName: String(selectedVideoFile?.name || ''),
    files,
    archiveFiles,
    videoFiles,
    directVideoFiles,
    legacyAviVideoFiles,
    supportedDirectVideoFiles,
    legacyAviOnly: directVideoFiles.length > 0 && supportedDirectVideoFiles.length === 0,
    packedOnly: archiveFiles.length > 0 && directVideoFiles.length === 0
  }
}

/**
 * Validates that the bytes represent a real bencoded torrent with an info dict and at least one file.
 * Reuses the existing inspectTorrentPayload parser.
 * Throws a non-leaking error if the payload is HTML, 403 page, random bytes, or otherwise invalid.
 * Used by the /playback/debrid handler before any provider.addTorrentFile call.
 */
function validateTorrentPayload(bytes) {
  if (!bytes || bytes.length === 0) {
    throw new Error('tracker download did not return a valid torrent')
  }
  try {
    const inspected = inspectTorrentPayload(bytes)
    if (!inspected || !inspected.infoHash || !inspected.files || inspected.files.length === 0) {
      throw new Error('tracker download did not return a valid torrent')
    }
    return true
  } catch (err) {
    // Never leak the raw bytes or the original tracker URL (caller must not log src)
    throw new Error('tracker download did not return a valid torrent')
  }
}

module.exports = {
  parseTorrentFileName,
  fetchTorrentPayload,
  fetchTorrentPayloadShared,
  clearTorrentPayloadCache,
  isTrackerRateLimitError,
  listTorrentPayloadFiles,
  listTorrentPayloadTrackers,
  computeTorrentInfoHash,
  inspectTorrentPayload,
  validateTorrentPayload
}
