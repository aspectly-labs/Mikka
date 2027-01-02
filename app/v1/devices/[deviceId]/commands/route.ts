import { withOwnedDeviceRoute } from '@/lib/device-authority-route'
import { RouteResponse } from '@/lib/server-runtime/server'
import { COMMANDS_DAEMON_LATEST_PARAM, COMMANDS_MAX_SKIP, COMMANDS_MAX_SKIP_DEVICE_COMMANDS, COMMANDS_SKIP_DEVICE_COMMANDS_PARAM, COMMANDS_SKIP_PARAM, ACTIVE_TURN_STEER_HEADER, FOREMAN_AUTOMATION_HEADER, FOREMAN_REFERENCES_HEADER, CODEX_GOAL_HEADER, MAILBOX_NOTICE_HEADER, RUN_CONTROL_COMMANDS_HEADER, THREAD_WORKTREES_HEADER } from '@mikka/protocol/device'
import { daemonVersions } from '@/lib/daemon-release'
import { actsAsLocalDevice, deviceMayHaveWork, deviceWork } from '@/lib/device-link'
import { noteLogOutcome, withRequestLog } from '@/lib/request-log'
import { MULTI_REPO_WORKSPACE_HEADER, WORKSPACE_REQUEST_HEADER } from '@mikka/protocol/coding-workspace'
import { WORKSPACE_DIFF_REQUEST_HEADER } from '@mikka/protocol/coding-workspace-review'
import { WORKSPACE_GIT_REQUEST_HEADER } from '@mikka/protocol/coding-workspace-git'
import { pendingWorkspaceReads } from '@/lib/coding-workspace/requests'
import { pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { z } from 'zod'
import { MCP_CHECK_HEADER } from '@mikka/protocol/mcp-check'


/**
 * `GET /v1/devices/:deviceId/commands`: messages people sent this device's
 * running agents, stops they asked for, and runs queued for it. The daemon
 * reads it when its device session signals work, and once after the session
 * opens (decision 2026-11-17-2215); it answers at once and never waits: there
 * is no long poll. A daemon that sends `daemonLatest` also gets the daemon
 * releases and its oldest pending device command (an update a person asked for).
 */
export const GET = withRequestLog('/v1/devices/[deviceId]/commands', withOwnedDeviceRoute(async (request, { caller, deviceId, device }) => {
  const search = new URL(request.url).searchParams
  const list = (name: string, max: number) => (search.get(name) ?? '').split(',').filter(Boolean).slice(0, max)
  const skip = list(COMMANDS_SKIP_PARAM, COMMANDS_MAX_SKIP)
  const knownRelease = search.get(COMMANDS_DAEMON_LATEST_PARAM)
  const threadWorktrees = request.headers.get(THREAD_WORKTREES_HEADER) === '1'
  // A device with scheduling off gets no work (as GET .../runs).
  const options = {
    ...(request.headers.get(ACTIVE_TURN_STEER_HEADER) === '1' ? { activeTurnSteer: true } : {}),
    ...(request.headers.get(RUN_CONTROL_COMMANDS_HEADER) === '1' ? { runControlCommands: true } : {}),
    ...(request.headers.get(CODEX_GOAL_HEADER) === '1' ? { goalTokenId: caller.tokenId } : {}),
    mailboxNotices: request.headers.get(MAILBOX_NOTICE_HEADER) === '1',
    inputTokenId: caller.tokenId,
    queued: device.enabled,
  }
  const checkOptions = {
    ...options,
    ...(threadWorktrees && device.enabled ? { threadWorktrees: true } : {}),
    ...(knownRelease ? { skipDeviceCommands: list(COMMANDS_SKIP_DEVICE_COMMANDS_PARAM, COMMANDS_MAX_SKIP_DEVICE_COMMANDS) } : {}),
  }
  // The cheap check also refuses a revoked credential; the full read hands over work.
  const check = await deviceMayHaveWork(deviceId, skip, checkOptions)
  const { commands, queuedRuns: queued } = check.work ? await deviceWork(deviceId, skip, options) : { commands: [], queuedRuns: [] }
  const workspaceRequests = request.headers.get(WORKSPACE_REQUEST_HEADER) === '1'
    ? await pendingWorkspaceReads(pool, workspacePool, caller, deviceId, list('skipWorkspaceRequests', 8).filter(id => z.uuid().safeParse(id).success),
      { diff: request.headers.get(WORKSPACE_DIFF_REQUEST_HEADER) === '1',
        git: request.headers.get(WORKSPACE_GIT_REQUEST_HEADER) === '1',
        multiRepo: request.headers.get(MULTI_REPO_WORKSPACE_HEADER) === '1' }) : []
  const releases = knownRelease ? await daemonVersions() : undefined
  let localIdentity: Promise<boolean> | null = null
  const isLocalDevice = () => (localIdentity ??= actsAsLocalDevice(caller, deviceId))
  // Decrypted MCP configuration goes only to the paired local device it was selected for,
  // never to another credential on the same account.
  const mcpChecks = request.headers.get(MCP_CHECK_HEADER) === '1' && await isLocalDevice()
    ? await (await import('@/lib/plugins/runtime')).mcpDeviceChecks.pending(caller.userId, deviceId) : []
  const foreman = check.foreman && device.enabled && await isLocalDevice()
    ? await (await import('@/lib/threads/device-relay')).readDeviceForemanCommand({
        ownerId: caller.userId, tokenId: caller.tokenId, deviceId,
      }, {
        references: request.headers.get(FOREMAN_REFERENCES_HEADER) === '1',
        automation: request.headers.get(FOREMAN_AUTOMATION_HEADER) === '1',
      })
    : null
  const threadCheckout = check.threadCheckout && device.enabled && threadWorktrees && await isLocalDevice()
    ? await (await import('@/lib/threads/thread-checkout')).readPendingThreadCheckout(pool, {
        ownerId: caller.userId, deviceId,
      })
    : null
  noteLogOutcome(foreman || threadCheckout || commands.length > 0 || queued.length > 0 || workspaceRequests.length > 0 || mcpChecks.length > 0 || check.deviceCommand !== null ? 'work' : 'empty')
  return RouteResponse.json({
    commands, foreman,
    ...(threadCheckout ? { threadCheckout } : {}),
    ...(workspaceRequests.length ? { workspaceRequests } : {}),
    ...(queued.length > 0 ? { queuedRuns: queued } : {}),
    ...(check.deviceCommand ? { deviceCommands: [check.deviceCommand] } : {}),
    ...(mcpChecks.length ? { mcpChecks } : {}),
    ...(releases ? { daemonVersions: releases } : {}),
  }, { headers: { 'Cache-Control': 'private, no-store' } })
}))
