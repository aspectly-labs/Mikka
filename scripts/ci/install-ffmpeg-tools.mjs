// Installs the exact daemon-owned FFmpeg/ffprobe pair for CI without apt or
// system PATH mutation. The daemon installer owns transport, hash and mode
// verification; this entry only selects an ephemeral root and exposes the
// verified directory to later GitHub Actions steps.
import { execFile } from 'node:child_process'
import { appendFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { CAPTURE_TOOLCHAIN } from '@mikka/daemon/capture-video'
import { downloadCaptureAsset, installCaptureTools } from '@mikka/daemon/install-capture-tools'

const execute = promisify(execFile)
const fail = code => { throw new Error(code) }

export async function installCiFfmpegTools({ env = process.env, root, toolchain = CAPTURE_TOOLCHAIN,
  fetchAsset, downloadAsset = downloadCaptureAsset, pathFile = env.GITHUB_PATH } = {}) {
  if (process.platform !== 'linux' || process.arch !== 'x64') fail('ci_ffmpeg_tools_platform_unsupported')
  const installationRoot = root ?? join(env.RUNNER_TEMP ?? '.cache/ci', 'mikka-capture-tools')
  await mkdir(installationRoot, { recursive: true, mode: 0o755 })
  const transport = fetchAsset ?? (asset => downloadAsset(asset, { token: env.FFMPEG_GITHUB_TOKEN || undefined }))
  const receipt = await installCaptureTools({ root: installationRoot, toolchain, fetchAsset: transport })
  for (const binary of ['ffmpeg', 'ffprobe']) {
    const { stdout } = await execute(join(receipt.directory, binary), ['-version'], { timeout: 10_000, maxBuffer: 64 * 1024 })
    if (!stdout.startsWith(`${binary} version ${toolchain.version} `)) fail('ci_ffmpeg_tools_version_mismatch')
  }
  if (pathFile) await appendFile(pathFile, `${receipt.directory}\n`)
  return receipt
}

if (process.argv[1] && basename(process.argv[1]) === 'install-ffmpeg-tools.mjs' && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const receipt = await installCiFfmpegTools()
    process.stdout.write(`mikka-ci-ffmpeg-tools-ready ${receipt.id}\n`)
  } catch (error) {
    process.stderr.write((/^(?:ci|capture_tools)_[a-z_]+$/.test(error.message) ? error.message : 'ci_ffmpeg_tools_install_failed') + '\n')
    process.exitCode = 1
  }
}
