// A piece a slow peer half-started is left to that slow peer by qBittorrent's
// engine (libtorrent's whole-piece rule), so the player waits until ~100%.
// PVTKRRX briefly caps the torrent's download so every peer finishes it, then
// puts the old limit back. These checks pin when it acts, what limit it uses,
// that the old limit always comes back, and the crash-leftover repair.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')

const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvtkrrx-stuck-'))
process.env.PVTKRRX_RUNTIME_DIR = runtimeDir
const stateFile = path.join(runtimeDir, 'stuck-piece-pulses.json')

const {
  checkStuckNeededPiece,
  restoreLeftoverPulse,
  pulseLimitFor,
  resetStuckPieceStateForTests
} = require('../src/utils/stuckPiece')
const { QBitClient } = require('../src/clients/qbittorrent')

const PIECE = 4 * 1024 * 1024
const HASH = 'a'.repeat(40)
const PULSE_LIMIT = Math.floor(PIECE * 0.75 / 20)

function fakeQbit({ states, dlLimit = 0, failRestore = false }) {
  const q = {
    states: states.slice(),
    dlLimit,
    calls: [],
    failRestore,
    async properties () { return { piece_size: PIECE } },
    async pieceStates () { return q.states.slice() },
    async torrentsByHashes () { return [{ hash: HASH, dl_limit: q.dlLimit }] },
    async setDownloadLimit (hash, limit) {
      if (q.failRestore && q.calls.length >= 1) throw new Error('qBit down')
      q.calls.push({ hash, limit })
      q.dlLimit = limit
      return 'Ok.'
    }
  }
  return q
}

function clockOpts(extra = {}) {
  const clock = { t: 1_000_000 }
  const ticks = []
  const opts = {
    now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; for (const fn of ticks) fn() },
    stuckMs: 8000,
    pulseMaxMs: 60000,
    cooldownMs: 15000,
    pollMs: 2000,
    checkIntervalMs: 1500,
    ...extra
  }
  return { clock, ticks, opts }
}

// piece map: 0,1 done; 2 half-started; 3..9 not started; 10 pieces total
const baseStates = () => [2, 2, 1, 0, 0, 0, 0, 0, 0, 0]

async function main() {
  assert.equal(pulseLimitFor(PIECE), PULSE_LIMIT)
  assert.equal(pulseLimitFor(1024), 8192, 'tiny pieces still get a sane floor')

  // 1. Waiting briefly is not "stuck": no cap within STREAM_STUCK_PIECE_MS.
  resetStuckPieceStateForTests()
  {
    const q = fakeQbit({ states: baseStates() })
    const { clock, opts } = clockOpts()
    assert.equal((await checkStuckNeededPiece(q, HASH, 0, opts)).action, 'watching')
    clock.t += 5000
    q.states[3] = 2 // later pieces finish meanwhile
    assert.equal((await checkStuckNeededPiece(q, HASH, 0, opts)).action, 'watching')
    assert.equal(q.calls.length, 0, 'no cap before the stall threshold')
  }

  // 2. Healthy download: the needed piece keeps moving, so nothing happens.
  resetStuckPieceStateForTests()
  {
    const q = fakeQbit({ states: baseStates() })
    const { clock, opts } = clockOpts()
    await checkStuckNeededPiece(q, HASH, 0, opts)
    for (let piece = 2; piece < 9; piece++) {
      q.states[piece] = 2
      q.states[piece + 1] = 1
      clock.t += 9000
      const r = await checkStuckNeededPiece(q, HASH, 0, opts)
      assert.equal(r.action, 'watching', `moving frontier must not trigger (piece ${piece})`)
    }
    assert.equal(q.calls.length, 0)
  }

  // 3. A piece that is not started at all, or a swarm where nothing finishes,
  // is not the whole-piece rule: no cap.
  resetStuckPieceStateForTests()
  {
    const q = fakeQbit({ states: [2, 2, 0, 2, 0, 0, 0, 0, 0, 0] })
    const { clock, opts } = clockOpts()
    await checkStuckNeededPiece(q, HASH, 0, opts)
    clock.t += 9000
    q.states[4] = 2
    assert.equal((await checkStuckNeededPiece(q, HASH, 0, opts)).action, 'watching', 'not-started piece is left alone')
    resetStuckPieceStateForTests()
    const slow = fakeQbit({ states: baseStates() })
    await checkStuckNeededPiece(slow, HASH, 0, opts)
    clock.t += 20000
    assert.equal((await checkStuckNeededPiece(slow, HASH, 0, opts)).action, 'watching', 'slow swarm is left alone')
    assert.equal(q.calls.length + slow.calls.length, 0)
  }

  // 4. Stuck half-started piece while later pieces finish: cap, wait for the
  // piece, restore "no limit". One pulse at a time; cooldown afterwards.
  resetStuckPieceStateForTests()
  {
    const q = fakeQbit({ states: baseStates() })
    const { clock, ticks, opts } = clockOpts()
    await checkStuckNeededPiece(q, HASH, 0, opts)
    clock.t += 9000
    q.states[3] = 2
    q.states[4] = 2
    let polls = 0
    ticks.push(() => { polls += 1; if (polls === 3) q.states[2] = 2 })
    const r = await checkStuckNeededPiece(q, HASH, 0, opts)
    assert.equal(r.action, 'pulse-started')
    assert.equal(r.piece, 2)
    assert.equal(r.limit, PULSE_LIMIT)
    const during = await checkStuckNeededPiece(q, HASH, 0, opts)
    assert.equal(during.action, 'pulse-active', 'only one pulse per torrent at a time')
    const outcome = await r.pulse
    assert.equal(outcome.outcome, 'finished')
    assert.deepEqual(q.calls.map(c => c.limit), [PULSE_LIMIT, 0], 'cap then back to no limit')
    assert.equal(q.dlLimit, 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), {}, 'no leftover after a clean pulse')
    // piece 5 now half-started and stuck right away: cooldown holds the next pulse
    q.states[5] = 1
    clock.t += 1600
    await checkStuckNeededPiece(q, HASH, 5 * PIECE, opts)
    clock.t += 9000
    q.states[7] = 2
    assert.equal((await checkStuckNeededPiece(q, HASH, 5 * PIECE, opts)).action, 'cooldown')
    clock.t += 15000
    const again = await checkStuckNeededPiece(q, HASH, 5 * PIECE, opts)
    assert.equal(again.action, 'pulse-started', 'after the cooldown it may pulse again')
    q.states[5] = 2
    await again.pulse
  }

  // 5. The user's own limit is put back exactly.
  resetStuckPieceStateForTests()
  {
    const q = fakeQbit({ states: baseStates(), dlLimit: 5 * 1024 * 1024 })
    const { clock, ticks, opts } = clockOpts()
    await checkStuckNeededPiece(q, HASH, 0, opts)
    clock.t += 9000
    q.states[3] = 2
    ticks.push(() => { q.states[2] = 2 })
    const r = await checkStuckNeededPiece(q, HASH, 0, opts)
    await r.pulse
    assert.deepEqual(q.calls.map(c => c.limit), [PULSE_LIMIT, 5 * 1024 * 1024])
  }

  // 6. A user limit already under the line: leave it alone.
  resetStuckPieceStateForTests()
  {
    const q = fakeQbit({ states: baseStates(), dlLimit: 100000 })
    const { clock, opts } = clockOpts()
    await checkStuckNeededPiece(q, HASH, 0, opts)
    clock.t += 9000
    q.states[3] = 2
    const r = await checkStuckNeededPiece(q, HASH, 0, opts)
    assert.equal((await r.pulse).outcome, 'skip-user-limit')
    assert.equal(q.calls.length, 0, 'user limit untouched')
  }

  // 7. Piece never arrives: the cap is lifted at STREAM_STUCK_PULSE_MAX_MS anyway.
  resetStuckPieceStateForTests()
  {
    const q = fakeQbit({ states: baseStates() })
    const { clock, opts } = clockOpts()
    await checkStuckNeededPiece(q, HASH, 0, opts)
    clock.t += 9000
    q.states[3] = 2
    const r = await checkStuckNeededPiece(q, HASH, 0, opts)
    const outcome = await r.pulse
    assert.equal(outcome.outcome, 'timeout')
    assert.deepEqual(q.calls.map(c => c.limit), [PULSE_LIMIT, 0])
  }

  // 8. Crash / failed restore leaves a record; the next play restores it,
  // but only while the cap is still exactly ours.
  resetStuckPieceStateForTests()
  {
    const q = fakeQbit({ states: baseStates(), failRestore: true })
    const { clock, ticks, opts } = clockOpts()
    await checkStuckNeededPiece(q, HASH, 0, opts)
    clock.t += 9000
    q.states[3] = 2
    ticks.push(() => { q.states[2] = 2 })
    const r = await checkStuckNeededPiece(q, HASH, 0, opts)
    const outcome = await r.pulse
    assert.equal(outcome.restored, false)
    assert.equal(q.dlLimit, PULSE_LIMIT, 'cap still on after a failed restore')
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.equal(saved[HASH].limit, PULSE_LIMIT)
    assert.equal(saved[HASH].original, 0)

    // "process restart": fresh module state, record read back from disk
    resetStuckPieceStateForTests()
    q.failRestore = false
    q.calls = []
    assert.equal(await restoreLeftoverPulse(q, HASH), true)
    assert.deepEqual(q.calls.map(c => c.limit), [0], 'leftover cap removed on next play')
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), {})

    // user changed the limit meanwhile: forget the record, touch nothing
    fs.writeFileSync(stateFile, JSON.stringify({ [HASH]: { original: 0, limit: PULSE_LIMIT, startedAt: Date.now() } }))
    resetStuckPieceStateForTests()
    q.dlLimit = 2 * 1024 * 1024
    q.calls = []
    await restoreLeftoverPulse(q, HASH)
    assert.equal(q.calls.length, 0, 'a limit the user set is never overwritten')
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), {})
    assert.equal(await restoreLeftoverPulse(q, HASH), false, 'nothing to do without a record')
  }

  // 9. A tail request (players read an MKV's index at the end first). The tail
  // piece is top priority under first/last, half-started by a slow peer, and
  // left behind the same way: the needed byte is in the last piece, a missing
  // head does not matter, and the cap goes on for the tail piece.
  resetStuckPieceStateForTests()
  {
    const q = fakeQbit({ states: [0, 1, 2, 2, 0, 0, 0, 0, 0, 1] })
    const { clock, ticks, opts } = clockOpts()
    const tailByte = 9 * PIECE + 1234
    opts.lastPieceIndex = 9
    assert.equal((await checkStuckNeededPiece(q, HASH, tailByte, opts)).piece, 9, 'tail request watches the tail piece, not the head')
    clock.t += 9000
    q.states[4] = 2
    ticks.push(() => { q.states[9] = 2 })
    const r = await checkStuckNeededPiece(q, HASH, tailByte, opts)
    assert.equal(r.action, 'pulse-started')
    assert.equal(r.piece, 9)
    assert.equal((await r.pulse).outcome, 'finished')
    assert.deepEqual(q.calls.map(c => c.limit), [PULSE_LIMIT, 0])
  }

  // 10. Once every peer is under the whole-piece line, the cap is lifted early
  // (holding it starved delivery in the Docker proof) and the old limit restored.
  resetStuckPieceStateForTests()
  {
    const q = fakeQbit({ states: baseStates() })
    let rate = 500 * 1024
    q.torrentPeers = async () => ({ peers: { a: { dl_speed: rate }, b: { dl_speed: 2048 } } })
    const { clock, ticks, opts } = clockOpts()
    await checkStuckNeededPiece(q, HASH, 0, opts)
    clock.t += 9000
    q.states[3] = 2
    let polls = 0
    ticks.push(() => { polls += 1; if (polls === 2) rate = 100 * 1024 })
    const r = await checkStuckNeededPiece(q, HASH, 0, opts)
    const outcome = await r.pulse
    assert.equal(outcome.outcome, 'released')
    assert.equal(polls, 3, 'lifted on the 2nd poll with every peer under the line')
    assert.deepEqual(q.calls.map(c => c.limit), [PULSE_LIMIT, 0])
  }

  // 11. The real client sends the limit url-encoded (qBit 4.6.3 misread multipart).
  {
    let seen = null
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        seen = { url: req.url, type: req.headers['content-type'], body }
        res.end('Ok.')
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const client = new QBitClient(`http://127.0.0.1:${server.address().port}`, '', '')
    client.noAuth = true
    await client.setDownloadLimit(HASH, PULSE_LIMIT)
    server.close()
    assert.equal(seen.url, '/api/v2/torrents/setDownloadLimit')
    assert.equal(seen.type, 'application/x-www-form-urlencoded')
    assert.equal(seen.body, `hashes=${HASH}&limit=${PULSE_LIMIT}`)
  }

  console.log('PASS smoke:stuck-piece (11 groups)')
}

main()
  .catch((err) => {
    console.error('FAIL smoke:stuck-piece:', err)
    process.exitCode = 1
  })
  .finally(() => {
    try { fs.rmSync(runtimeDir, { recursive: true, force: true }) } catch (_) {}
  })
