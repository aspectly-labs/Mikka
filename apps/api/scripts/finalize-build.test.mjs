import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { compileTracing, finalizeBuild } from './finalize-build.mjs'
import { capturePosterBinary, POSTER_BINARY_ARCHIVE, POSTER_BINARY_MANIFEST,
  POSTER_BINARY_RESOURCE, POSTER_LICENSE_FILES, POSTER_RUNTIME_DIRECTORY } from '../../../lib/captures/poster-binary.mjs'

const exec = promisify(execFile)

// Packages production E2B assets, compiles tracing, and extracts the real ffmpeg archive.
test('Node bundles ship production E2B scripts, preserve ffmpeg licenses and extract verified ffmpeg once', { timeout: 120_000 }, async t => {
  const root = process.cwd(), cache = join(root, 'node_modules/.cache')
  await mkdir(cache, { recursive: true })
  const directory = await mkdtemp(join(cache, 'mikka-runtime-resources-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const hash = bytes => createHash('sha256').update(bytes).digest('hex')
  const original = await readFile(join(root, POSTER_BINARY_RESOURCE))
  const licenses = await Promise.all(POSTER_LICENSE_FILES.map(async name => ({
    path: `${POSTER_RUNTIME_DIRECTORY}/${name}`,
    source: await readFile(join(root, dirname(POSTER_BINARY_RESOURCE), name)),
  })))
  assert.equal(await capturePosterBinary(), join(root, POSTER_BINARY_RESOURCE), 'development keeps the pinned native executable')
  await t.test('node-server', async () => {
    const preset = 'node-server'
    const packaged = join(directory, preset)
    const server = join(packaged, 'server')
    await mkdir(server, { recursive: true })
    await writeFile(join(server, 'index.mjs'), 'export default null\n')
    await writeFile(join(server, 'docker-entry.mjs'), 'export const createDockerRuntime = () => {}\n')

    // Exercise the final production bytes and the production resolver, not a
    // fake executable or a source-path assertion. A lost mode bit must fail.
    const evidence = await finalizeBuild({ root, output: packaged, preset,
      revision: process.env.MIKKA_TEST_DEPLOYMENT_SHA || 'a'.repeat(40) })
    const { resources } = JSON.parse(await readFile(join(packaged, 'mikka-build.json'), 'utf8'))
    const listed = resources.map(({ path }) => path).filter(path => path.startsWith('scripts/e2b/'))
    const shipped = await readdir(join(packaged, 'scripts/e2b'))
    assert.deepEqual(listed.sort(), shipped.map(name => `scripts/e2b/${name}`).sort())
    for (const name of ['terminal-gateway.py', 'subagent-cdp.mjs', 'screen-capture.sh']) assert.ok(shipped.includes(name), name)
    assert.deepEqual(shipped.filter(name => /\.test\.[^.]+$/.test(name)), [])

    assert.equal(evidence.tracingSha256, hash(await compileTracing(root, evidence.revision)), 'packaged telemetry uses the recorded artifact revision')
    for (const { path, source } of licenses) {
      assert.deepEqual(evidence.resources.find(item => item.path === path), { path, bytes: source.length, sha256: hash(source) })
      assert.deepEqual(await readFile(join(packaged, path)), source)
    }
    const archive = await readFile(join(packaged, POSTER_BINARY_ARCHIVE))
    const manifest = JSON.parse(await readFile(join(packaged, POSTER_BINARY_MANIFEST), 'utf8'))
    assert.deepEqual(manifest, evidence.posterBinary)
    assert.equal(manifest.bytes, original.length); assert.equal(manifest.sha256, hash(original))
    assert.equal(manifest.gzipBytes, archive.length); assert.equal(manifest.gzipSha256, hash(archive))
    assert.ok(archive.length < original.length)
    for (const path of [POSTER_BINARY_ARCHIVE, POSTER_BINARY_MANIFEST]) {
      const bytes = await readFile(join(packaged, path))
      assert.deepEqual(evidence.resources.find(resource => resource.path === path), { path, bytes: bytes.length, sha256: hash(bytes) })
    }
    assert.ok(!evidence.resources.some(resource => resource.path.startsWith('node_modules/')))
    await assert.rejects(lstat(join(packaged, POSTER_BINARY_RESOURCE)), error => error.code === 'ENOENT')
    await assert.rejects(lstat(join(packaged, 'node_modules')), error => error.code === 'ENOENT')
    assert.equal(hash(await readFile(join(root, POSTER_BINARY_RESOURCE))), hash(original))
    const temporaryRoot = join(directory, `${preset}-temporary`)
    await mkdir(temporaryRoot)
    const { stdout: paths } = await exec(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict'
      const { capturePosterBinary } = await import(process.argv[1])
      const first = capturePosterBinary()
      const concurrent = Array.from({ length: 8 }, () => capturePosterBinary())
      for (const promise of concurrent) assert.equal(promise, first, 'concurrent requests share one pending extraction')
      console.log(JSON.stringify(await Promise.all([first, ...concurrent])))
    `, import.meta.resolve('../../../lib/captures/poster-binary.mjs')], {
      cwd: packaged, env: { TMPDIR: temporaryRoot, TEMP: temporaryRoot, TMP: temporaryRoot }, timeout: 30_000,
    })
    const resolved = JSON.parse(paths)
    assert.equal(new Set(resolved).size, 1); assert.equal((await readdir(temporaryRoot)).length, 1)
    assert.equal(hash(await readFile(resolved[0])), hash(original))
    assert.equal((await lstat(dirname(resolved[0]))).mode & 0o777, 0o700)
    assert.equal((await lstat(resolved[0])).mode & 0o777, 0o500)
    const { stdout, stderr } = await exec(resolved[0], ['-version'],
      { cwd: packaged, timeout: 15_000, maxBuffer: 64 * 1024 })
    assert.match(stdout, /^ffmpeg version /)
    assert.equal(stderr, '')
    t.diagnostic(JSON.stringify({ preset, ffmpegBytes: original.length, packagedBytes: archive.length }))

  })
})
