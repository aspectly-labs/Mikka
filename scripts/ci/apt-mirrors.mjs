import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

// Ubuntu's registered HTTPS archive mirror has independent DNS. Ubuntu's own
// DNS outage on 2026-11-11 also affected archive/security, so removing only
// Azure is insufficient. Keep mirror+file and the original Signed-By keyring:
// the mirror transports the same Ubuntu-signed indexes and hashed packages.
// https://status.canonical.com/ (DNS incident, 2026-11-11 14:26 UTC)
// https://github.com/actions/runner-images/issues/15296
// https://launchpad.net/ubuntu/+mirror/mirror.umd.edu-archive
export const ubuntuHttpsMirror = 'https://mirror.umd.edu/ubuntu/'

export function prepareMirrorList(source, { preferIndependent = true } = {}) {
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const azure = line => /^https?:\/\/azure\.archive\.ubuntu\.com\/ubuntu\/?(?:\s|$)/.test(line.trim())
  const official = line => /^https:\/\/(?:archive|security)\.ubuntu\.com\/ubuntu\/?(?:\s|$)/.test(line.trim())
  if (!lines.some(official)) {
    if (lines.some(azure)) throw Error('ci_apt_official_fallback_missing')
    return source
  }
  const preferred = line => /^https:\/\/mirror\.umd\.edu\/ubuntu\/?(?:\s|$)/.test(line.trim())
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const keep = lines.filter(line => !azure(line) && !preferred(line))
  return (preferIndependent ? ubuntuHttpsMirror + '\tpriority:1' + newline : '') + keep.join('')
}

export async function probeUbuntuHttpsMirror({ fetchImpl = fetch, timeoutMs = 2_500 } = {}) {
  try {
    const response = await fetchImpl(new URL('dists/noble/InRelease', ubuntuHttpsMirror), {
      headers: { 'user-agent': 'Mikka-ci-apt-mirror-probe' }, signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return false
    // Read the signed index body, not just its headers: a mirror that accepts
    // the request and then stalls must not become apt's priority mirror.
    return (await response.arrayBuffer()).byteLength > 0
  } catch {
    return false
  }
}

export const aptTransportTimeoutConfig = 'Acquire::Retries "3";\nAcquire::http::Timeout "10";\nAcquire::https::Timeout "10";\n'

export async function prepareAptMirrors(file = '/etc/apt/apt-mirrors.txt', timeoutFile = file === '/etc/apt/apt-mirrors.txt' ? '/etc/apt/apt.conf.d/99mikka-ci-timeouts' : null,
  { probeMirror = probeUbuntuHttpsMirror } = {}) {
  if (timeoutFile) {
    // Playwright and other helpers invoke apt internally, so per-command
    // options cannot reach every installation. Bound HTTPS stalls globally
    // for the lifetime of this ephemeral CI runner and keep Ubuntu's fallback
    // mirror useful instead of letting one priority mirror consume the job.
    const current = await readFile(timeoutFile, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null
      throw Error('ci_apt_timeout_read_failed', { cause: error })
    })
    if (current !== aptTransportTimeoutConfig) await writeFile(timeoutFile, aptTransportTimeoutConfig)
  }
  let source
  try { source = await readFile(file, 'utf8') }
  catch (cause) {
    if (cause.code === 'ENOENT') return { changed: false, reason: 'mirror_list_absent' }
    throw Error('ci_apt_mirror_read_failed', { cause })
  }
  // Probe once instead of letting apt rediscover a blackholed mirror for
  // every index. Playwright invokes apt internally, so a dead priority mirror
  // otherwise multiplies even bounded transport timeouts across the job.
  const preferIndependent = await probeMirror()
  const next = prepareMirrorList(source, { preferIndependent })
  if (next !== source) await writeFile(file, next)
  const reason = !preferIndependent ? 'independent_https_mirror_unhealthy'
    : next !== source ? 'independent_https_mirror_preferred' : 'already_prepared'
  return { changed: next !== source, reason }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify({ event: 'ci_apt_mirrors', ...await prepareAptMirrors() }))
