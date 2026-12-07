// Regression gate for the 2026-12-07 "Fjord played The Social Reckoning" bug.
//
// Live log: the user picked a film whose private-tracker .torrent download got
// HTTP 429. Real-Debrid and Premiumize both failed, the debrid row handed the
// exact release to qBit, the qBit add failed on the same 429, and the playback
// loop then dropped the known hash and guessed "the newest torrent from the same
// tracker" against an EMPTY pre-add snapshot — so it redirected Stremio to a
// different, already-finished film.
//
// This drives the real app: known hash + tracker 429 + a different finished
// torrent from the same tracker already in qBit. Old code: 302 to the other
// film, and the tracker is fetched 3 times per play press. New code: an honest
// 503 that names the rate limit, and one tracker fetch shared across debrid
// providers, the qBit add, and Stremio's retries.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvtkrrx-wrong-film-smoke-'))
process.env.ENCRYPTION_SECRET = process.env.ENCRYPTION_SECRET || 'local-smoke-secret-12345678901234567890'
process.env.PVTKRRX_RUNTIME_DIR = runtimeDir
process.env.STREAM_WAIT_TIMEOUT_MS = '150'
process.env.STREAM_WAIT_INTERVAL_MS = '10'
delete process.env.PVTKRRX_HOSTED_RELAY

const { encrypt } = require('../src/utils/crypto')
const { encodePlaybackStateToken, encodeDebridPlaybackToken, DEBRID_PROTOCOL_TORRENT } = require('../src/utils/opaqueState')
const { QBitClient } = require('../src/clients/qbittorrent')
const { pickLikelyNewTorrent } = require('../src/lib/shared')
const app = require('../index')

const QBIT_METHODS = ['torrents', 'torrentsByHashes', 'files', 'properties', 'pieceStates', 'add', 'addTorrentFile',
  'request', 'resume', 'topPriority', 'setFilePriority', 'toggleSequentialDownload', 'toggleFirstLastPiecePrio']
const ORIGINALS = { fetch: global.fetch }
for (const name of QBIT_METHODS) ORIGINALS[name] = QBitClient.prototype[name]
function restoreMocks() {
  for (const name of QBIT_METHODS) QBitClient.prototype[name] = ORIGINALS[name]
  global.fetch = ORIGINALS.fetch
}

function request(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: reqPath }, (res) => {
      const chunks = []
      res.on('data', chunk => chunks.push(Buffer.from(chunk)))
      res.on('end', () => resolve({
        status: Number(res.statusCode || 0),
        headers: res.headers || {},
        text: Buffer.concat(chunks).toString('utf8')
      }))
    })
    req.on('error', reject)
    req.end()
  })
}

function bencode(value) {
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(`${value.length}:`), value])
  if (typeof value === 'string') return bencode(Buffer.from(value, 'utf8'))
  if (typeof value === 'number') return Buffer.from(`i${value}e`)
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')])
  const keys = Object.keys(value).sort()
  return Buffer.concat([Buffer.from('d'), ...keys.flatMap(key => [bencode(key), bencode(value[key])]), Buffer.from('e')])
}

function torrentFetchResponse(bytes) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => String(name).toLowerCase() === 'content-disposition' ? 'attachment; filename="x.torrent"' : null },
    async arrayBuffer() {
      const buffer = Buffer.from(bytes)
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
    }
  }
}

function statusResponse(status) {
  return {
    ok: false,
    status,
    headers: { get: () => null },
    async json() { return { error: 'smoke', status: 'error' } },
    async text() { return 'smoke' },
    async arrayBuffer() { return new ArrayBuffer(0) }
  }
}

async function run() {
  // --- unit: the guesser never picks a torrent that was already in qBit ---
  const finished = { hash: '675ada3b' + 'a'.repeat(32), tracker: 'https://tracker.example/announce', added_on: 9 }
  const fresh = { hash: '1111aaaa' + 'b'.repeat(32), tracker: 'https://tracker.example/announce', added_on: 1 }
  assert.equal(pickLikelyNewTorrent([finished], null, 'tracker.example'), null,
    'without a pre-add snapshot nothing may be guessed')
  assert.equal(pickLikelyNewTorrent([finished], new Set([finished.hash]), 'tracker.example'), null,
    'a torrent already in the snapshot must never be picked as the new one')
  assert.equal(pickLikelyNewTorrent([finished, fresh], new Set([finished.hash]), 'tracker.example')?.hash, fresh.hash,
    'a genuinely new torrent is still found')

  // --- route: the live Fjord sequence ---
  const requestedHash = '2414f744' + 'c'.repeat(32)
  const otherHash = '675ada3b' + 'd'.repeat(32)
  const rateLimitedLink = 'https://tracker.example/download.php?id=fjord&passkey=secret'
  const otherFile = { name: 'The.Social.Reckoning.2026.1080p.mkv', size: 64, progress: 1, index: 0 }
  fs.writeFileSync(path.join(runtimeDir, otherFile.name), Buffer.alloc(64, 7))
  const otherTorrent = {
    hash: otherHash,
    name: 'The.Social.Reckoning.2026.1080p',
    progress: 1,
    state: 'uploading',
    tracker: 'https://tracker.example/announce.php?passkey=secret',
    added_on: 1_765_000_000,
    seq_dl: true,
    f_l_piece_prio: true,
    save_path: runtimeDir,
    download_path: runtimeDir,
    content_path: path.join(runtimeDir, otherFile.name)
  }
  const goodPayload = bencode({ info: { name: 'Reuse.Film.2026.1080p.mkv', length: 1234, 'piece length': 16384, pieces: 'x'.repeat(20) } })
  const reuseLink = 'https://tracker.example/download.php?id=reuse&passkey=secret'

  const trackerFetches = { [rateLimitedLink]: 0, [reuseLink]: 0 }
  const qbitAdds = []
  QBitClient.prototype.torrents = async () => [otherTorrent]
  QBitClient.prototype.torrentsByHashes = async (h) => String(h).toLowerCase() === otherHash ? [otherTorrent] : []
  QBitClient.prototype.files = async (h) => String(h).toLowerCase() === otherHash ? [otherFile] : []
  QBitClient.prototype.properties = async () => ({ piece_size: 16384 })
  QBitClient.prototype.pieceStates = async () => [2]
  QBitClient.prototype.add = async (link) => { qbitAdds.push(String(link)); return 'Ok.' }
  QBitClient.prototype.addTorrentFile = async () => { qbitAdds.push('file'); throw new Error('qBit add smoke failure') }
  QBitClient.prototype.request = async () => []
  for (const name of ['resume', 'topPriority', 'setFilePriority', 'toggleSequentialDownload', 'toggleFirstLastPiecePrio']) {
    QBitClient.prototype[name] = async () => 'Ok.'
  }
  global.fetch = async (url) => {
    const target = String(url || '')
    if (target === rateLimitedLink) {
      trackerFetches[rateLimitedLink] += 1
      return statusResponse(429)
    }
    if (target === reuseLink) {
      trackerFetches[reuseLink] += 1
      return torrentFetchResponse(goodPayload)
    }
    // Every debrid API call fails, like an account that cannot take this upload.
    return statusResponse(500)
  }

  const rawConfig = encrypt({
    qbitUrl: 'http://127.0.0.1:8080',
    qbitUsername: 'admin',
    qbitPassword: 'adminadmin',
    fileServerUrl: '',
    lanPairEnabled: false,
    lanPairRequired: false
  }, process.env.ENCRYPTION_SECRET)
  const configToken = encodeURIComponent(rawConfig)
  const configDigest = crypto.createHash('sha256').update(rawConfig).digest('hex')
  const providers = [{ type: 'rd', apiKey: 'rd-smoke' }, { type: 'pm', apiKey: 'pm-smoke' }]
  const qbitToken = encodePlaybackStateToken({ h: requestedHash, l: rateLimitedLink })
  const debridToken = encodeDebridPlaybackToken({
    protocol: DEBRID_PROTOCOL_TORRENT,
    src: rateLimitedLink,
    providers,
    name: 'Fjord.2026.1080p.mkv',
    qbitFallback: { token: qbitToken, configDigest }
  })

  const server = http.createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    // Stremio retries a failed play about six times in 15 seconds.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const debridResponse = await request(port, `/${configToken}/playback/debrid/${encodeURIComponent(debridToken)}`)
      assert.equal(debridResponse.status, 302, `attempt ${attempt}: every debrid provider failed, so the row hands the exact release to qBit`)
      const fallbackLocation = String(debridResponse.headers.location || '')
      assert.match(fallbackLocation, /\/playback\//)

      const playbackResponse = await request(port, fallbackLocation)
      assert.notEqual(playbackResponse.status, 302,
        `attempt ${attempt}: a refused tracker download must NEVER redirect to a different torrent already in qBit ` +
        `(got 302 -> ${playbackResponse.headers.location || ''})`)
      assert.equal(playbackResponse.status, 503, `attempt ${attempt}: a tracker 429 must answer a retryable 503`)
      assert.match(playbackResponse.text, /rate limited/i, 'the error must say the tracker rate-limited the download')
      assert.ok(Number(playbackResponse.headers['retry-after'] || 0) > 0, 'the 503 must carry Retry-After')
      assert.ok(!playbackResponse.text.includes('passkey'), 'the error must not leak the tracker passkey')
    }
    assert.equal(trackerFetches[rateLimitedLink], 1,
      `one 429 must cool the link down: RD, PM and qBit across 3 retries fetched the tracker ${trackerFetches[rateLimitedLink]} times`)
    assert.equal(qbitAdds.length, 0, 'nothing reaches qBit when the tracker never sent the .torrent')

    // Payload reuse on success: RD and PM both fail their upload, but the
    // tracker .torrent is downloaded once and shared.
    const reuseToken = encodeDebridPlaybackToken({
      protocol: DEBRID_PROTOCOL_TORRENT,
      src: reuseLink,
      providers,
      name: 'Reuse.Film.2026.1080p.mkv'
    })
    const reuseResponse = await request(port, `/playback/debrid/${encodeURIComponent(reuseToken)}`)
    assert.equal(reuseResponse.status, 502, 'both providers fail and there is no qBit fallback')
    assert.equal(trackerFetches[reuseLink], 1,
      `RD and PM must share one tracker download (fetched ${trackerFetches[reuseLink]} times)`)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

run().then(() => {
  restoreMocks()
  fs.rmSync(runtimeDir, { recursive: true, force: true })
  console.log('Smoke playback wrong-film guard passed')
}).catch((error) => {
  restoreMocks()
  fs.rmSync(runtimeDir, { recursive: true, force: true })
  console.error('Smoke playback wrong-film guard failed')
  console.error(error?.stack || error)
  process.exit(1)
})
