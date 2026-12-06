// qBittorrent's "Append .!qB extension to incomplete files" option keeps a
// downloading file on disk as "<name>.!qB" while its API reports "<name>".
// PVTKRRX must still find the part-downloaded file so playback can start
// early, must prefer the real name when it exists, and must never leak the
// suffix into content types, file-route links or catalog ids.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  findExistingLocalFilePath,
  hasAccessibleLocalFile,
  stripQbitIncompleteSuffix,
  QBIT_INCOMPLETE_SUFFIX
} = require('../src/utils/localStorageRoots')
const { resolveCurrentFilePath } = require('../src/utils/fileServing')
const { playbackContentTypeFor } = require('../src/utils/mediaLabels')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pvtkrrx-qbext-'))
try {
  assert.equal(QBIT_INCOMPLETE_SUFFIX, '.!qB')

  // 1. Single-file torrent still downloading: only "<name>.!qB" is on disk.
  const name = 'Test.Movie.2024.1080p.mkv'
  const realPath = path.join(root, name)
  const partPath = `${realPath}.!qB`
  fs.writeFileSync(partPath, 'partial')
  const torrent = { save_path: root, content_path: realPath, progress: 0.1 }
  assert.equal(findExistingLocalFilePath(torrent, name), partPath, 'part-downloaded .!qB file should be found')
  assert.equal(hasAccessibleLocalFile(torrent, name), true, 'part-downloaded .!qB file should count as on local disk')

  // 2. The real name always wins once it exists (option off, or download finished).
  fs.writeFileSync(realPath, 'complete')
  assert.equal(findExistingLocalFilePath(torrent, name), realPath, 'the real file name must win over .!qB')
  fs.unlinkSync(partPath)
  assert.equal(findExistingLocalFilePath(torrent, name), realPath, 'finished file found after rename')

  // 3. Nothing on disk: unchanged behaviour (first candidate, not accessible).
  fs.unlinkSync(realPath)
  assert.equal(findExistingLocalFilePath(torrent, name), path.normalize(path.join(root, name)))
  assert.equal(hasAccessibleLocalFile(torrent, name), false)

  // 4. Multi-file pack: the right episode's .!qB file is found, not another one.
  const pack = path.join(root, 'Show.S01.1080p')
  fs.mkdirSync(pack)
  fs.writeFileSync(path.join(pack, 'Show.S01E01.mkv.!qB'), 'e1')
  fs.writeFileSync(path.join(pack, 'Show.S01E02.mkv.!qB'), 'e2')
  const packTorrent = { save_path: root, content_path: pack, progress: 0.2 }
  assert.equal(
    findExistingLocalFilePath(packTorrent, 'Show.S01.1080p/Show.S01E02.mkv'),
    path.join(pack, 'Show.S01E02.mkv.!qB'),
    'season pack should resolve the requested episode'
  )

  // 5. The suffix never leaks into links, content types or names.
  assert.equal(stripQbitIncompleteSuffix(partPath), realPath)
  assert.equal(stripQbitIncompleteSuffix(realPath), realPath)
  assert.equal(
    resolveCurrentFilePath({}, name, { currentFilePath: partPath }),
    path.normalize(realPath),
    'file-route links must carry the finished name so they survive the rename'
  )
  assert.equal(playbackContentTypeFor(stripQbitIncompleteSuffix(partPath)), 'video/x-matroska')
  assert.equal(
    playbackContentTypeFor(stripQbitIncompleteSuffix('/d/Clip.ts.!qB')),
    'video/mp2t',
    'content type comes from the real extension'
  )

  // 6. A link hint carrying the suffix still picks the right file from qBit's list.
  const { findTorrentFileByPath } = require('../src/lib/shared')
  const qbitFiles = [
    { name: 'Show.S01.1080p/Show.S01E01.mkv', size: 10 },
    { name: 'Show.S01.1080p/Show.S01E02.mkv', size: 10 }
  ]
  assert.equal(
    findTorrentFileByPath(qbitFiles, path.join(pack, 'Show.S01E02.mkv.!qB'))?.name,
    'Show.S01.1080p/Show.S01E02.mkv',
    'a .!qB path hint should match the episode it belongs to'
  )

  console.log('smoke-qbit-incomplete-ext: PASS')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
