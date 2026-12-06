'use strict'

// sharp's prebuilt Linux binary (@img/sharp-linux-x64, config.glibc) needs
// glibc 2.26 or newer. On older Linux, such as Feral seedboxes on glibc 2.24,
// just loading it segfaults the whole process before PVTKRRX prints a word.
// So check the version first. When it is too old, PVTKRRX runs without sports
// poster images instead of not running at all.
const SHARP_MIN_GLIBC = '2.26'

function compareVersions(a, b) {
  const left = String(a).split('.').map((part) => Number.parseInt(part, 10) || 0)
  const right = String(b).split('.').map((part) => Number.parseInt(part, 10) || 0)
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0)
    if (diff !== 0) return diff
  }
  return 0
}

function runtimeGlibcVersion() {
  if (process.platform !== 'linux') return ''
  try {
    return String(process.report.getReport().header.glibcVersionRuntime || '')
  } catch (_) {
    return ''
  }
}

// Returns a reason string when sharp must not be loaded here, else ''.
function sharpBlockedReason(glibcVersion = runtimeGlibcVersion()) {
  if (!glibcVersion) return ''
  if (compareVersions(glibcVersion, SHARP_MIN_GLIBC) >= 0) return ''
  return `this server's Linux has glibc ${glibcVersion}, and the image library needs ${SHARP_MIN_GLIBC} or newer`
}

function unavailableSharp(reason) {
  const fail = () => {
    throw new Error(`Sports poster images are off: ${reason}`)
  }
  fail.unavailable = true
  fail.concurrency = () => 0
  fail.cache = () => ({})
  return fail
}

function loadSharp(logger = console) {
  const reason = sharpBlockedReason()
  if (!reason) return require('sharp')
  logger.warn(`[boot] Sports poster images are off: ${reason}. Everything else works.`)
  return unavailableSharp(reason)
}

module.exports = { loadSharp, sharpBlockedReason, SHARP_MIN_GLIBC, _test: { compareVersions } }
