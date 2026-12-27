import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import yaml from 'js-yaml'
import { gzipSync } from 'node:zlib'
import { installCiFfmpegTools } from './install-ffmpeg-tools.mjs'
import { downloadCaptureAsset } from '@mikka/daemon/install-capture-tools'
import { readFileSync } from 'node:fs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
function fixture(id = 'fixture-v1') {
  const downloads = new Map(), assets = {}
  for (const [index, name] of ['ffmpeg', 'ffprobe', 'LICENSE', 'README'].entries()) {
    const bytes = index < 2
      ? Buffer.from(`#!/bin/sh\necho "${name} version 9.9-test static"\n`)
      : Buffer.from(`${name} fixture`)
    const compressed = index < 2 ? gzipSync(bytes) : bytes, assetId = index + 1
    assets[name] = { assetId, gzip: index < 2, downloadBytes: compressed.length, downloadSha256: hash(compressed), bytes: bytes.length, sha256: hash(bytes) }
    downloads.set(assetId, compressed)
  }
  return { toolchain: { id, version: '9.9-test', assets }, compressed: downloads }
}

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ci-ffmpeg-tools-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('CI FFmpeg installation uses the daemon verified toolchain and exposes only that directory on PATH', async t => {
  const directory = await workspace(t), pathFile = join(directory, 'github-path'), { toolchain, compressed } = fixture()
  const calls = []
  const downloadAsset = async (asset, options) => { calls.push({ assetId: asset.assetId, token: options?.token }); return compressed.get(asset.assetId) }
  const receipt = await installCiFfmpegTools({
    root: join(directory, 'tools'), pathFile, toolchain, downloadAsset,
    env: { RUNNER_TEMP: directory, FFMPEG_GITHUB_TOKEN: 'fixture-token' },
  })
  assert.equal(receipt.cached, false)
  assert.equal(await readFile(pathFile, 'utf8'), `${receipt.directory}\n`)
  assert.deepEqual(calls.map(call => call.token), ['fixture-token', 'fixture-token', 'fixture-token', 'fixture-token'])
  const again = await installCiFfmpegTools({
    root: join(directory, 'tools'), pathFile, toolchain,
    fetchAsset: () => { throw new Error('verified cache must not download again') },
    env: { RUNNER_TEMP: directory }, downloadAsset,
  })
  assert.equal(again.cached, true)
})

test('capture asset download sends only the explicit API token credential', async t => {
  const original = globalThis.fetch, bytes = Buffer.from('asset-bytes'), calls = []
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), headers: options.headers })
    return new Response(bytes, { status: 200 })
  }
  t.after(() => { globalThis.fetch = original })
  const asset = { assetId: 42, downloadBytes: bytes.length }
  assert.deepEqual(await downloadCaptureAsset(asset, { token: 'fixture-token' }), bytes)
  assert.equal(calls[0].headers.authorization, 'Bearer fixture-token')
  assert.equal(calls[0].headers.accept, 'application/octet-stream')
  await downloadCaptureAsset(asset)
  assert.equal(calls[1].headers.authorization, undefined)
})

test('pull-request FFmpeg lanes use the pinned installer instead of apt ffmpeg', () => {
  const ui = yaml.load(readFileSync('.github/workflows/ui-policy.yml', 'utf8'))
  for (const jobName of ['ui-policy-full', 'ui-policy-integrations', 'daemon-checks']) {
    const steps = ui.jobs[jobName].steps.filter(step => step.name?.includes('Ensure FFmpeg'))
    assert.ok(steps.length, jobName)
    for (const step of steps) {
      assert.match(step.run, /node scripts\/ci\/install-ffmpeg-tools\.mjs/, `${jobName}: ${step.name}`)
      assert.doesNotMatch(step.run, /apt-get[^\n]*install[^\n]*ffmpeg/, `${jobName}: ${step.name}`)
      assert.equal(step.env?.FFMPEG_GITHUB_TOKEN, '${{ github.token }}', `${jobName}: ${step.name}`)
    }
  }
  for (const file of ['.github/workflows/publish-daemon.yml', '.github/workflows/local-device-node22.yml']) {
    const workflow = yaml.load(readFileSync(file, 'utf8'))
    const text = JSON.stringify(workflow)
    assert.match(text, /install-ffmpeg-tools\.mjs/, file)
    assert.doesNotMatch(text, /apt-get[^"']*install[^"']*ffmpeg/, file)
  }
})
