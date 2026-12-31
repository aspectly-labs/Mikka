export const maxRemainingMs: number
export function signInternalEveAuthorization(
  scope: { ownerId: string; workspaceId: string; botId: string; surface: 'web' | 'slack' | 'factory' },
  secret: string | undefined,
  now?: number,
): string
