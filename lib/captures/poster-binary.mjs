import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

export const POSTER_BINARY_RESOURCE = 'node_modules/ffmpeg-static/ffmpeg'
export const POSTER_RUNTIME_DIRECTORY = 'lib/captures/runtime'
export const POSTER_BINARY_ARCHIVE = `${POSTER_RUNTIME_DIRECTORY}/ffmpeg.gz`
export const POSTER_BINARY_MANIFEST = `${POSTER_RUNTIME_DIRECTORY}/ffmpeg.manifest.json`
/** @type {readonly string[]} */
export const POSTER_LICENSE_FILES = ['ffmpeg.README', 'ffmpeg.LICENSE', 'LICENSE', 'README.md']
export const POSTER_BINARY_MAX_BYTES = 128 * 1024 * 1024

const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const validSize = value => Number.isSafeInteger(value) && value > 0 && value <= POSTER_BINARY_MAX_BYTES

const root = process.cwd()
const temporaryRoot = tmpdir()
let pending

/** One extraction per process, shared by concurrent requests. The build owns
 * both paths and hashes; neither a request nor PATH can select an executable.
 * @returns {Promise<string>} */
export function capturePosterBinary() {
  pending ??= prepare().catch(error => { pending = undefined; throw error })
  return pending
}

function checkedStream(remaining, sha256) {
  const hash = createHash('sha256')
  const stream = new Transform({ transform(chunk, _encoding, done) {
    remaining -= chunk.length
    if (remaining < 0) return done(new Error('capturePosterBinarySizeExceeded'))
    hash.update(chunk)
    done(null, chunk)
  } })
  return { stream, verified: () => remaining === 0 && hash.digest('hex') === sha256 }
}

async function prepare() {
  let encoded
  try { encoded = await readFile(join(root, POSTER_BINARY_MANIFEST), 'utf8') }
  catch (error) {
    // Development uses the same pinned package's native executable directly.
    if (error.code === 'ENOENT') return join(root, `${POSTER_BINARY_RESOURCE}${process.platform === 'win32' ? '.exe' : ''}`)
    throw error
  }
  const manifest = JSON.parse(encoded)
  if (!manifest || manifest.version !== 1 || !validSize(manifest.bytes) || !validSize(manifest.gzipBytes)
    || !validHash(manifest.sha256) || !validHash(manifest.gzipSha256)) throw new Error('capturePosterBinaryManifestInvalid')
  const directory = await mkdtemp(join(temporaryRoot, 'mikka-ffmpeg-'))
  try {
    const binary = join(directory, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
    const compressed = checkedStream(manifest.gzipBytes, manifest.gzipSha256)
    const expanded = checkedStream(manifest.bytes, manifest.sha256)
    await pipeline(createReadStream(join(root, POSTER_BINARY_ARCHIVE)), compressed.stream, createGunzip(), expanded.stream,
      createWriteStream(binary, { flags: 'wx', mode: 0o600 }))
    if (!compressed.verified() || !expanded.verified())
      throw new Error('capturePosterBinaryChecksumMismatch')
    // Nothing executes before the exact build bytes are verified. mkdtemp's
    // private directory and this mode keep other users out of the executable.
    await chmod(binary, 0o500)
    return binary
  } catch (error) {
    try { await rm(directory, { recursive: true, force: true }) }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'capturePosterBinaryCleanupFailed') }
    throw error
  }
}
