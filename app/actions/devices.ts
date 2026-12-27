'use server'

import { withFreshSession } from '@/lib/fresh-session'
import type { ActionResult } from '@/lib/action-result'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { requireUser } from '@/lib/issue-access'
import { workspaceAction } from '@/lib/workspace-admin/action'
import {
  deleteDeviceRepository,
  listDeviceRepositories,
  patchDeviceRepository,
  readDevicePolicy,
  upsertDeviceRepository,
  writeDevicePolicy,
  type DevicePolicyActor,
} from '@/lib/settings/device-policy'
import type {
  DeleteDeviceRepositoryInput,
  DevicePolicyView,
  DeviceRepositoryItem,
  DeviceRepositoryListView,
  PatchDeviceRepositoryInput,
  UpdateDevicePolicyInput,
  UpsertDeviceRepositoryInput,
} from '@/lib/settings/device-policy-contract'

function withDevicePolicyActor<T>(work: (actor: DevicePolicyActor) => Promise<T>): Promise<ActionResult<T>> {
  return workspaceAction(async () => {
    const user = await requireUser()
    return work({
      userId: user.id,
      tokenWorkspaceId: user[tokenWorkspace],
      principal: user[enterprisePrincipal],
    })
  })
}

export async function getPolicy(deviceId: string, workspaceId?: string): Promise<ActionResult<DevicePolicyView>> {
  return withDevicePolicyActor(actor => readDevicePolicy(actor, deviceId, workspaceId))
}

async function updatePolicyBody(
  deviceId: string,
  input: UpdateDevicePolicyInput,
  workspaceId?: string,
): Promise<ActionResult<DevicePolicyView>> {
  return withDevicePolicyActor(actor => writeDevicePolicy(actor, deviceId, input, workspaceId))
}

export async function listRepositories(deviceId: string): Promise<ActionResult<DeviceRepositoryListView>> {
  return withDevicePolicyActor(actor => listDeviceRepositories(actor, deviceId))
}

async function upsertRepositoryBody(
  deviceId: string,
  input: UpsertDeviceRepositoryInput,
): Promise<ActionResult<DeviceRepositoryItem>> {
  return withDevicePolicyActor(actor => upsertDeviceRepository(actor, deviceId, input))
}

async function patchRepositoryBody(
  deviceId: string,
  input: PatchDeviceRepositoryInput,
): Promise<ActionResult<DeviceRepositoryItem>> {
  return withDevicePolicyActor(actor => patchDeviceRepository(actor, deviceId, input))
}

async function deleteRepositoryBody(
  deviceId: string,
  input: DeleteDeviceRepositoryInput,
): Promise<ActionResult<{ deleted: true; id: string; repoKey: string }>> {
  return withDevicePolicyActor(actor => deleteDeviceRepository(actor, deviceId, input))
}

export async function updatePolicy(...args: Parameters<typeof updatePolicyBody>) {
  return withFreshSession(() => updatePolicyBody(...args))
}
export async function upsertRepository(...args: Parameters<typeof upsertRepositoryBody>) {
  return withFreshSession(() => upsertRepositoryBody(...args))
}
export async function patchRepository(...args: Parameters<typeof patchRepositoryBody>) {
  return withFreshSession(() => patchRepositoryBody(...args))
}
export async function deleteRepository(...args: Parameters<typeof deleteRepositoryBody>) {
  return withFreshSession(() => deleteRepositoryBody(...args))
}
