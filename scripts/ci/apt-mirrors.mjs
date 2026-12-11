import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

// Ubuntu's registered HTTPS archive mirror has independent DNS. Ubuntu's own
// DNS outage on 2026-11-11 also affected archive/security, so removing only
// Azure is insufficient. Keep it only behind the official mirrors: a Node or
// curl probe cannot faithfully reproduce apt's transport/address selection, so
// a healthy probe must never promote a volunteer mirror ahead of Ubuntu's own
// archive. Keep mirror+file and the original Signed-By keyring: the mirror
// transports the same Ubuntu-signed indexes and hashed packages.
// https://status.canonical.com/ (DNS incident, 2026-11-11 14:26 UTC)
// https://github.com/actions/runner-images/issues/15296
// https://launchpad.net/ubuntu/+mirror/mirror.umd.edu-archive
export const ubuntuHttpsMirror = 'https://mirror.umd.edu/ubuntu/'

export function prepareMirrorList(source) {
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const azure = line => /^https?:\/\/azure\.archive\.ubuntu\.com\/ubuntu\/?(?:\s|$)/.test(line.trim())
  const official = line => /^https:\/\/(?:archive|security)\.ubuntu\.com\/ubuntu\/?(?:\s|$)/.test(line.trim())
  if (!lines.some(official)) {
    if (lines.some(azure)) throw Error('ci_apt_official_fallback_missing')
    return source
  }
  const independent = line => /^https:\/\/mirror\.umd\.edu\/ubuntu\/?(?:\s|$)/.test(line.trim())
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const keep = lines.filter(line => !azure(line) && !independent(line)).join('')
  const separator = keep && !keep.endsWith('\n') ? newline : ''
  return keep + separator + ubuntuHttpsMirror + '\tpriority:99' + newline
}

export const aptTransportTimeoutConfig = 'Acquire::Retries "3";\nAcquire::http::Timeout "10";\nAcquire::https::Timeout "10";\n'

export async function prepareAptMirrors(file = '/etc/apt/apt-mirrors.txt', timeoutFile = file === '/etc/apt/apt-mirrors.txt' ? '/etc/apt/apt.conf.d/99mikka-ci-timeouts' : null) {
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
  // The incident fallback must stay behind Ubuntu's official mirrors. Making
  // it priority 1 lets one bad volunteer path consume bounded timeouts once per
  // apt index, including inside Playwright's internal apt invocation.
  const next = prepareMirrorList(source)
  if (next !== source) await writeFile(file, next)
  return { changed: next !== source, reason: next !== source ? 'independent_https_mirror_fallback' : 'already_prepared' }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify({ event: 'ci_apt_mirrors', ...await prepareAptMirrors() }))
