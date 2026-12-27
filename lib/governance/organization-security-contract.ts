/** JSON contracts for the existing organization and personal security settings surfaces. */
export type OrganizationSecurityPolicy = {
  requireTwoFactor: boolean
  gracePeriodDays: number
  requiredAt: string | null
  graceEndsAt: string | null
}

export type PersonalSecurityState = {
  twoFactorEnabled: boolean
  sessionVerified: boolean
  passkeyCount: number
  workspaces: Array<{
    workspaceId: string
    name: string
    status: 'enrollment_required' | 'verification_required' | 'verified'
  }>
  organizations: Array<{
    organizationId: string
    name: string
    requireTwoFactor: boolean
    graceEndsAt: string | null
    status: 'not_required' | 'grace' | 'enrollment_required' | 'verification_required' | 'verified'
  }>
}

