'use strict'

// Finish a half-started piece the player is waiting on.
//
// WHY (proven 2026-12-06 on qBittorrent 4.6.3 / libtorrent 2.0.10):
// libtorrent's whole-piece rule. A peer whose download rate times
// whole_pieces_threshold (20 s by default) is at least one piece "prefers whole
// pieces" (libtorrent src/request_blocks.cpp ~L116-138). For that peer, a
// half-started piece where ANOTHER peer still has requests out only goes on a
// backup list (src/piece_picker.cpp add_blocks_downloading ~L2775), and backups
// are only used when no whole piece is left. In a film there is always a whole
// piece left, so a piece a slow peer started stays with that slow peer until the
// very end of the download. The player waits on that piece - which is why films
// only started at ~100% even with "download in order" on. Maximum-priority
// pieces (the file's first/last pieces under "first and last piece priority")
// are picked first but through the same add_blocks call (piece_picker.cpp
// pick_pieces ~L2132-2145), so a half-started TAIL piece - which players read
// before playing an MKV - gets stuck the same way and is handled the same way.
//
// qBittorrent exposes neither whole_pieces_threshold nor piece deadlines. The
// lever it does expose is a per-torrent download cap: under a cap of
// piece_size * 0.75 / 20 every peer is below the whole-piece line, so sequential
// order makes ALL of them fill the needed piece first. Live on Contabo: a piece
// stuck for 10+ minutes (221 of 256 blocks missing) filled ~20 s after the
// rates decayed and the unbroken start jumped from 8 MB to 2168 MB. The cap is
// removed (the previous limit restored) the moment the piece is done.

const fs = require('fs')
const path = require('path')
const { resolveRuntimeDir } = require('./runtimeDir')

function envMs(name, fallback) {
  const value = parseInt(process.env[name] || '', 10)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

const STREAM_STUCK_PIECE_MS = envMs('STREAM_STUCK_PIECE_MS', 8000)
const STREAM_STUCK_PULSE_MAX_MS = envMs('STREAM_STUCK_PULSE_MAX_MS', 60000)
const STREAM_STUCK_COOLDOWN_MS = envMs('STREAM_STUCK_COOLDOWN_MS', 15000)
const STREAM_STUCK_POLL_MS = envMs('STREAM_STUCK_POLL_MS', 2000)
const STREAM_STUCK_CHECK_INTERVAL_MS = envMs('STREAM_STUCK_CHECK_INTERVAL_MS', 1500)
const WHOLE_PIECES_THRESHOLD_SECONDS = 20
const MIN_PULSE_LIMIT = 8192
const LEFTOVER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const STATE_FILE_NAME = 'stuck-piece-pulses.json'

const watches = new Map()
const pulses = new Map()
const cooldownUntil = new Map()
const pieceSizes = new Map()
let leftovers = null

function pulseLimitFor(pieceSize) {
  return Math.max(MIN_PULSE_LIMIT, Math.floor((Number(pieceSize) || 0) * 0.75 / WHOLE_PIECES_THRESHOLD_SECONDS))
}

function stateFilePath() {
  return path.join(resolveRuntimeDir(), STATE_FILE_NAME)
}

function loadLeftovers() {
  if (leftovers) return leftovers
  leftovers = {}
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFilePath(), 'utf8'))
    if (parsed && typeof parsed === 'object') leftovers = parsed
  } catch (_) {}
  return leftovers
}

function saveLeftovers() {
  try {
    const file = stateFilePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(leftovers || {}))
    fs.renameSync(tmp, file)
  } catch (err) {
    console.warn('[unstick] could not save pulse state:', err.message)
  }
}

function normalizeLimit(value) {
  const limit = Number(value)
  return Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0
}

function kb(bytes) {
  return `${Math.round(bytes / 1024)} KB/s`
}

async function readTorrentLimit(qbit, hash) {
  const list = await qbit.torrentsByHashes(hash, 'all')
  const torrent = Array.isArray(list) && list.length ? list[0] : null
  return torrent ? { found: true, limit: normalizeLimit(torrent.dl_limit) } : { found: false, limit: 0 }
}

// A pulse whose process died before it could restore the limit leaves the
// torrent capped. Called on the next prime of that torrent: put the old limit
// back, but only if the cap is still exactly ours (someone may have changed it).
async function restoreLeftoverPulse(qbit, hash) {
  const key = String(hash || '').toLowerCase()
  if (!key || pulses.has(key)) return false
  const records = loadLeftovers()
  const record = records[key]
  if (!record) return false
  if (Date.now() - Number(record.startedAt || 0) > LEFTOVER_MAX_AGE_MS) {
    delete records[key]
    saveLeftovers()
    return false
  }
  try {
    const current = await readTorrentLimit(qbit, key)
    if (current.found && current.limit === normalizeLimit(record.limit)) {
      await qbit.setDownloadLimit(key, normalizeLimit(record.original))
      console.log(`[unstick] ${key.slice(0, 8)} restored the download limit left over from an interrupted pulse`)
    }
    delete records[key]
    saveLeftovers()
    return true
  } catch (_) {
    return false
  }
}

async function runPulse(qbit, key, piece, pieceSize, stalledMs, options) {
  const sleep = options.sleep
  const pollMs = options.pollMs
  const maxMs = options.pulseMaxMs
  const limit = pulseLimitFor(pieceSize)
  const startedAt = options.now()
  let original = 0
  try {
    const current = await readTorrentLimit(qbit, key)
    if (!current.found) return { outcome: 'torrent-gone' }
    original = current.limit
  } catch (err) {
    return { outcome: 'error', error: err.message }
  }
  // The user's own cap already keeps every peer under the whole-piece line.
  if (original > 0 && original <= limit) return { outcome: 'skip-user-limit', limit, original }

  const records = loadLeftovers()
  records[key] = { original, limit, startedAt: Date.now() }
  saveLeftovers()

  let done = false
  let released = false
  let restored = false
  try {
    await qbit.setDownloadLimit(key, limit)
    console.log(
      `[unstick] ${key.slice(0, 8)} piece ${piece} stuck ${Math.round(stalledMs / 1000)}s while later pieces finish ` +
      `- capping this download at ${kb(limit)} so every peer helps finish it`
    )
    // Lift the cap as soon as every peer's measured rate is under the
    // whole-piece line (one more poll for their picks to land). Holding it
    // until the piece finished starved delivery: in the Docker proof the piece
    // stayed stuck for the whole 60 s cap and then finished ~3 s after the
    // cap lifted - peers below the line pick the needed piece's open blocks,
    // and as the cap lifts their queues grow faster than their averaged rate,
    // so they take the rest of it too.
    const line = Math.floor((Number(pieceSize) || 0) / WHOLE_PIECES_THRESHOLD_SECONDS)
    let underLinePolls = 0
    while (options.now() - startedAt < maxMs) {
      await sleep(pollMs)
      let states = null
      try {
        states = await qbit.pieceStates(key)
      } catch (_) {
        break
      }
      if (!Array.isArray(states)) break
      if (Number(states[piece]) === 2) {
        done = true
        break
      }
      if (typeof qbit.torrentPeers === 'function') {
        try {
          const peers = Object.values((await qbit.torrentPeers(key))?.peers || {})
          const allUnder = peers.every(p => Number(p?.dl_speed || 0) < line)
          underLinePolls = allUnder ? underLinePolls + 1 : 0
          if (underLinePolls >= 2) { released = true; break }
        } catch (_) {}
      }
    }
  } catch (err) {
    console.warn(`[unstick] ${key.slice(0, 8)} pulse failed: ${err.message}`)
  } finally {
    try {
      await qbit.setDownloadLimit(key, original)
      restored = true
    } catch (err) {
      console.warn(`[unstick] ${key.slice(0, 8)} could not restore the download limit yet: ${err.message}`)
    }
    if (restored) {
      delete records[key]
      saveLeftovers()
    }
    console.log(
      `[unstick] ${key.slice(0, 8)} piece ${piece} ${done ? 'finished' : released ? 'not done yet, every peer now under the line' : 'still missing'} after ` +
      `${Math.round((options.now() - startedAt) / 1000)}s - download limit ${restored ? 'restored' : 'NOT restored (will retry on next play)'}`
    )
  }
  return { outcome: done ? 'finished' : released ? 'released' : 'timeout', limit, original, restored }
}

// Call whenever the player is waiting for `neededByteInTorrent`. Cheap and
// safe to call often: it reads the piece map at most every ~1.5 s per torrent
// and only acts when the first missing piece from that byte is half-started,
// has not finished for STREAM_STUCK_PIECE_MS, and other pieces kept finishing
// meanwhile (so the swarm is fast - the piece is just being left behind).
async function checkStuckNeededPiece(qbit, hash, neededByteInTorrent, options = {}) {
  const key = String(hash || '').toLowerCase()
  if (!key || !qbit || typeof qbit.setDownloadLimit !== 'function') return { action: 'none' }
  const opts = {
    now: options.now || Date.now,
    sleep: options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms))),
    stuckMs: options.stuckMs ?? STREAM_STUCK_PIECE_MS,
    pulseMaxMs: options.pulseMaxMs ?? STREAM_STUCK_PULSE_MAX_MS,
    cooldownMs: options.cooldownMs ?? STREAM_STUCK_COOLDOWN_MS,
    pollMs: options.pollMs ?? STREAM_STUCK_POLL_MS,
    checkIntervalMs: options.checkIntervalMs ?? STREAM_STUCK_CHECK_INTERVAL_MS
  }
  if (pulses.has(key)) return { action: 'pulse-active' }
  const now = opts.now()
  const watch = watches.get(key)
  if (watch && now - watch.checkedAt < opts.checkIntervalMs) return { action: 'throttled' }

  try {
    let pieceSize = Number(options.pieceSize || pieceSizes.get(key) || 0)
    if (!pieceSize) {
      const properties = await qbit.properties(key)
      pieceSize = Math.max(0, Number(properties?.piece_size || 0))
      if (pieceSize) pieceSizes.set(key, pieceSize)
    }
    let states = Array.isArray(options.pieceStates) ? options.pieceStates : null
    if (!states) states = await qbit.pieceStates(key)
    if (!pieceSize || !Array.isArray(states) || states.length === 0) return { action: 'none' }

    const firstPiece = Math.max(0, Math.floor(Math.max(0, Number(neededByteInTorrent) || 0) / pieceSize))
    const lastPiece = Number.isInteger(options.lastPieceIndex)
      ? Math.min(options.lastPieceIndex, states.length - 1)
      : states.length - 1
    let piece = -1
    for (let i = firstPiece; i <= lastPiece; i++) {
      if (Number(states[i]) !== 2) { piece = i; break }
    }
    if (piece < 0) {
      watches.delete(key)
      return { action: 'none' }
    }
    let doneCount = 0
    for (const value of states) if (Number(value) === 2) doneCount++

    if (!watch || watch.piece !== piece) {
      watches.set(key, { piece, since: now, doneAtStart: doneCount, checkedAt: now })
      return { action: 'watching', piece }
    }
    watch.checkedAt = now
    const stalledMs = now - watch.since
    // Only a HALF-STARTED piece is held back by the whole-piece rule.
    if (Number(states[piece]) !== 1) return { action: 'watching', piece }
    if (stalledMs < opts.stuckMs) return { action: 'watching', piece }
    // Nothing else finishing either = the swarm is just slow; a cap won't help.
    if (doneCount <= watch.doneAtStart) return { action: 'watching', piece }
    if (now < Number(cooldownUntil.get(key) || 0)) return { action: 'cooldown', piece }

    watches.delete(key)
    const pulse = runPulse(qbit, key, piece, pieceSize, stalledMs, opts)
      .catch(err => ({ outcome: 'error', error: err.message }))
      .finally(() => {
        pulses.delete(key)
        cooldownUntil.set(key, opts.now() + opts.cooldownMs)
      })
    pulses.set(key, pulse)
    return { action: 'pulse-started', piece, limit: pulseLimitFor(pieceSize), pulse }
  } catch (_) {
    return { action: 'none' }
  }
}

function resetStuckPieceStateForTests() {
  watches.clear()
  pulses.clear()
  cooldownUntil.clear()
  pieceSizes.clear()
  leftovers = null
}

module.exports = {
  checkStuckNeededPiece,
  restoreLeftoverPulse,
  pulseLimitFor,
  resetStuckPieceStateForTests,
  STREAM_STUCK_PIECE_MS,
  STREAM_STUCK_PULSE_MAX_MS
}
