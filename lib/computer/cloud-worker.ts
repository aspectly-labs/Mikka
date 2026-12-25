import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Sandbox } from 'e2b'
import type { Pool } from 'pg'
import { provisionCloudDevice } from './cloud-device'
import { claimWorkerLease, releaseWorkerLease, renewWorkerLease } from './worker-lease'
import { CloudWorkerError } from './worker-error'
import { CLOUD_WORKER_COMMAND } from './worker-command'
import { desktopGitHubConfig, installDesktopGitHub } from './desktop-github'
import { deviceIsOnline } from '../device-presence'
import { vercelPreviewProtectionBypass } from './preview-transport'
import { DEVICE_REGISTRATION_CHANNEL, subscribeShared } from '../db/listen'
import { sha256Hex, validateHttpsWorkerOrigin } from '@/lib/cloud-computer/machine-types'

type Actor = { userId: string; workspaceId: string }

/** Start or rotate the trusted worker on an existing machine. The database
 * lease serializes handoffs even when Postgres connections are pooled. */
export async function startCloudWorker(pool: Pool, actor: Actor, sandbox: Sandbox, server: string, sourceSha: string) {
  const url = validateHttpsWorkerOrigin(server, true)
  if (!url || !/^[a-f0-9]{40}$/.test(sourceSha)) throw new Error('Invalid cloud worker configuration')
  const protectionBypass = vercelPreviewProtectionBypass(url.toString())
  const leaseId = randomUUID()
  if (!await claimWorkerLease(pool, actor, sandbox.sandboxId, leaseId)) throw new Error('Cloud worker provisioning is busy or unavailable')
  const temporary = `/run/mikka-viewer/worker-${leaseId}.next`
  // git and gh on the desktop get the owner's own GitHub credential (decision 2026-11-02-1600).
  // A failure leaves them without it; the desktop itself still starts.
  const github = (deviceId: string) => installDesktopGitHub(sandbox, desktopGitHubConfig(url.toString(), deviceId, protectionBypass))
    .catch(() => console.warn('Desktop GitHub credential helper not installed', { sandboxId: sandbox.sandboxId }))
  try {
    const pinned = await sandbox.files.read('/opt/mikka/worker-source-sha', { user: 'root' })
    if (pinned.trim() !== sourceSha) throw new CloudWorkerError('worker_version_mismatch', sandbox.sandboxId)
    const existing = await pool.query(`SELECT d.id,d."sessionOpenedAt",d."sessionClosedAt" FROM cloud_machines m JOIN devices d ON d.id=m."deviceId"
      JOIN device_tokens t ON t."boundDeviceId"=d.id AND t."boundWorkspaceId"=m."workspaceId" AND t."userId"=m."ownerId"
      WHERE m."workspaceId"=$1 AND m."ownerId"=$2 AND m."sandboxId"=$3 AND d."ownerId"=$2 AND d.kind='cloud'
        AND t."revokedAt" IS NULL AND t."expiresAt">now()+interval '1 hour' LIMIT 1`, [actor.workspaceId, actor.userId, sandbox.sandboxId])
    if (existing.rowCount && deviceIsOnline(existing.rows[0])) { await github(existing.rows[0].id as string); return { deviceId: existing.rows[0].id as string } }
    // Hosted tasks run the CLI directly on the machine (no sandbox, no container).
    // Pulling the obsolete hosted image here added 32s to a cold start.
    if (!await renewWorkerLease(pool, actor, leaseId)) throw new Error('Cloud worker lease expired')
    const started = (await pool.query('SELECT clock_timestamp() AS now')).rows[0].now as Date
    const credential = await provisionCloudDevice(pool, actor, new Date(started.getTime() + 24 * 60 * 60_000), leaseId)
    const hash = sha256Hex(credential.token)
    // The staging directory is root-only; the handoff is the worker's own file and
    // no credential appears in a shell command, argument or environment.
    await sandbox.files.write(temporary, JSON.stringify({ deviceId: credential.deviceId, workspaceId: actor.workspaceId, credential: credential.token, server: url.toString(), ...(protectionBypass ? { protectionBypass } : {}) }), { user: 'root' })
    if (!await renewWorkerLease(pool, actor, leaseId)) throw new Error('Cloud worker lease expired')
    await github(credential.deviceId)
    await sandbox.commands.run(`install -d -o user -g user -m 0700 /home/user/.mikka && install -o user -g user -m 0600 ${temporary} /home/user/.mikka/bootstrap.next && mv /home/user/.mikka/bootstrap.next /home/user/.mikka/bootstrap.json && unlink ${temporary}`, { user: 'root', timeoutMs: 10_000 })
    // 4e3: the worker process gets no workspace secrets. Each task receives its explicit user
    // variable set in the claim response (taskEnv) and the hosted runner passes only that into the task container.
    await sandbox.commands.run(`{ ${CLOUD_WORKER_COMMAND}; } > /home/user/.mikka/worker-bootstrap.log 2>&1`, { user: 'user', background: true, timeoutMs: 0 })
    const deadline = Date.now() + 30_000
    // Subscribe before the first read so a heartbeat during that read is retained.
    const registration = await subscribeShared(pool, DEVICE_REGISTRATION_CHANNEL, [credential.deviceId])
      .catch(() => { console.warn('Cloud worker registration LISTEN unavailable; falling back to polling', { sandboxId: sandbox.sandboxId }); return null })
    try {
      let ready = false
      do {
        registration?.reset()
        ready = Boolean((await pool.query(`SELECT 1 FROM devices d JOIN device_tokens t ON t."boundDeviceId"=d.id
          WHERE d.id=$1 AND d."ownerId"=$2 AND d.kind='cloud' AND d."lastSeenAt">=$3
            AND t."tokenHash"=$4 AND t."revokedAt" IS NULL AND t."lastUsedAt">=$3`, [credential.deviceId, actor.userId, started, hash])).rowCount)
        if (ready) return { deviceId: credential.deviceId }
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        if (!registration || registration.lost) await new Promise(resolve => setTimeout(resolve, Math.min(500, remaining)))
        else await registration.next(remaining)
      } while (Date.now() < deadline)
    } finally { registration?.close() }
    throw new CloudWorkerError('worker_not_registered', sandbox.sandboxId)
  } finally {
    // A generation-specific path prevents a stale handoff deleting a newer one.
    await sandbox.commands.run(`if test -f ${temporary}; then unlink ${temporary}; fi`, { user: 'root', timeoutMs: 10_000 })
      .catch(() => console.warn('Cloud worker temporary handoff cleanup failed', { sandboxId: sandbox.sandboxId }))
    await releaseWorkerLease(pool, actor, leaseId)
  }
}
