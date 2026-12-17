export const WORKSPACE_MACHINES: 25
export const CHECKPOINT_TIME_MS: 60000
export const TASK_MACHINE_SIZES: {
  readonly 'standard-1': { readonly vcpu: 0.5; readonly gib: 4 }
  readonly 'standard-2': { readonly vcpu: 1; readonly gib: 6 }
  readonly 'standard-3': { readonly vcpu: 2; readonly gib: 8 }
  readonly 'standard-4': { readonly vcpu: 4; readonly gib: 12 }
  readonly 'standard-4-16': { readonly vcpu: 4; readonly gib: 16 }
}
export type TaskMachineSize = keyof typeof TASK_MACHINE_SIZES
export type RequiredCheckpoint = { instanceId: string; id: string; sha256: string }
export type PortableReceipt = { size: number; sha256: string; headSha: string }
export type MachineGrant = {
  ownerId: string
  workspaceId: string
  taskId: string
  repositoryKey: string
  runId: string
  operationId: string
  expiresAt: number
  size?: TaskMachineSize
  metered?: true
  archiveOnly?: true
  portableWorkspace?: PortableReceipt
  requiredCheckpoint?: RequiredCheckpoint
}
export function requiredCheckpoint(value: unknown): RequiredCheckpoint
export function verifyCheckpoint(required: RequiredCheckpoint | undefined, instanceId: string, saved: { id?: string; sha256?: string } | null | undefined): void
export function portableReceipt(value: unknown): PortableReceipt
export function machineGrant(input: unknown): MachineGrant
export function workspaceName(grant: Pick<MachineGrant, 'ownerId' | 'workspaceId' | 'taskId' | 'repositoryKey'>): string
export function sameGrant(a: MachineGrant | null | undefined, b: MachineGrant | null | undefined): boolean
export function liveUntil(grant: Pick<MachineGrant, 'expiresAt'>, now: number): number
