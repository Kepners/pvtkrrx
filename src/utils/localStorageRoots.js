const fs = require('fs')
const path = require('path')
const { redactSensitiveText } = require('./logRedaction')

function normalizeTorrentPath(relPath) {
  return String(relPath || '').replace(/[\\/]+/g, '/').replace(/^\/+/, '')
}

function sanitizeStorageRoot(value) {
  let input = String(value || '').trim()
  if (!input) return ''
  input = input.replace(/^['"]+|['"]+$/g, '')
  try {
    input = path.normalize(input)
  } catch (err) {
    console.warn('[storage] Path normalization failed:', redactSensitiveText(err.message))
  }

  while (input.length > 3 && /[\\/]$/.test(input)) {
    input = input.slice(0, -1)
  }
  return input
}

function normalizeLocalStorageRoots(value) {
  const list = Array.isArray(value)
    ? value
    : String(value || '')
        .split(/\r?\n/g)
        .map(entry => entry.trim())

  const out = []
  const seen = new Set()
  for (const entry of list) {
    const root = sanitizeStorageRoot(entry)
    if (!root) continue
    const key = root.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(root)
  }
  return out
}

function pushUniqueCandidate(candidates, seen, candidate) {
  const value = String(candidate || '').trim()
  if (!value) return
  const normalized = path.normalize(value)
  const key = normalized.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  candidates.push(normalized)
}

function buildLocalFileCandidates(torrent, relPath, additionalStorageRoots = []) {
  const normalized = normalizeTorrentPath(relPath)
  const normalizedFsPath = normalized ? normalized.split('/').join(path.sep) : ''
  const candidates = []
  const seen = new Set()
  const info = torrent && typeof torrent === 'object' ? torrent : {}

  if (info.save_path && normalizedFsPath) {
    pushUniqueCandidate(candidates, seen, path.join(info.save_path, normalizedFsPath))
  }
  if (info.download_path && normalizedFsPath) {
    pushUniqueCandidate(candidates, seen, path.join(info.download_path, normalizedFsPath))
  }

  const contentPath = String(info.content_path || '').trim()
  const contentBaseName = contentPath ? path.basename(contentPath) : ''
  if (contentPath) {
    pushUniqueCandidate(candidates, seen, contentPath)
    try {
      if (fs.existsSync(contentPath) && fs.statSync(contentPath).isDirectory() && normalizedFsPath) {
        pushUniqueCandidate(candidates, seen, path.join(contentPath, normalizedFsPath))
      }
    } catch (err) {
      console.warn('[storage] Content path check failed:', redactSensitiveText(err.message))
    }
    if (normalized && contentPath.toLowerCase().endsWith(`\\${normalized.toLowerCase().replace(/\//g, '\\')}`)) {
      pushUniqueCandidate(candidates, seen, contentPath)
    }
  }

  for (const root of normalizeLocalStorageRoots(additionalStorageRoots)) {
    if (normalizedFsPath) {
      pushUniqueCandidate(candidates, seen, path.join(root, normalizedFsPath))
      pushUniqueCandidate(candidates, seen, path.join(root, path.basename(normalizedFsPath)))
    }
    if (contentBaseName && normalizedFsPath) {
      pushUniqueCandidate(candidates, seen, path.join(root, contentBaseName, normalizedFsPath))
    } else if (contentBaseName) {
      pushUniqueCandidate(candidates, seen, path.join(root, contentBaseName))
    }
  }

  return candidates
}

// qBittorrent's "Append .!qB extension to incomplete files" option keeps a
// downloading file on disk as `<name>.!qB`, while its API (content_path and
// torrents/files) still reports `<name>`. qBittorrent renames the file when
// the download finishes. Without this fallback a part-downloaded title cannot
// be found, so playback waits for the whole download instead of starting
// early. Real names are always tried first, so nothing changes when the
// option is off.
const QBIT_INCOMPLETE_SUFFIX = '.!qB'

function stripQbitIncompleteSuffix(filePath) {
  return String(filePath || '').replace(/\.!qB$/i, '')
}

function candidateExists(candidate) {
  try {
    return Boolean(candidate) && fs.existsSync(candidate)
  } catch (err) {
    console.warn('[storage] File existence check failed:', redactSensitiveText(err.message))
    return false
  }
}

function isDirectory(candidate) {
  try {
    return fs.statSync(candidate).isDirectory()
  } catch (_) {
    return false
  }
}

function findIncompleteCandidate(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue
    const incomplete = `${candidate}${QBIT_INCOMPLETE_SUFFIX}`
    if (candidateExists(incomplete)) return incomplete
  }
  return ''
}

function findFirstExistingCandidate(candidates) {
  let found = ''
  for (const candidate of candidates) {
    if (candidateExists(candidate)) {
      found = candidate
      break
    }
  }
  // A real file always wins. A ".!qB" file is used only when no real file
  // was found, or when the only match is a folder (a season pack's own
  // folder exists while its episodes are still downloading as ".!qB").
  if (found && !isDirectory(found)) return found
  return findIncompleteCandidate(candidates) || found
}

function findExistingLocalFilePath(torrent, relPath, additionalStorageRoots = []) {
  const candidates = buildLocalFileCandidates(torrent, relPath, additionalStorageRoots)
  return findFirstExistingCandidate(candidates) || candidates[0] || ''
}

function hasAccessibleLocalFile(torrent, relPath, additionalStorageRoots = []) {
  const candidates = buildLocalFileCandidates(torrent, relPath, additionalStorageRoots)
  return Boolean(findFirstExistingCandidate(candidates))
}

module.exports = {
  normalizeTorrentPath,
  normalizeLocalStorageRoots,
  buildLocalFileCandidates,
  findExistingLocalFilePath,
  hasAccessibleLocalFile,
  stripQbitIncompleteSuffix,
  QBIT_INCOMPLETE_SUFFIX
}
