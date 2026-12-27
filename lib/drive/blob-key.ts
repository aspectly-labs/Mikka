export const DRIVE_STORAGE_PREFIX = 'drive/'

/**
 * A content-addressed key, scoped to its owner. The two hex characters after
 * the owner fan objects across prefixes, because a bucket listing or a
 * lifecycle rule works per prefix and one flat namespace is slow to operate.
 */
export function driveStorageKey(ownerId: string, sha256: string): string {
  // The owner is a user id, which is opaque text; encode it so a key can never
  // grow a path separator or an empty segment out of it.
  return `${DRIVE_STORAGE_PREFIX}${encodeURIComponent(ownerId)}/${sha256.slice(0, 2)}/${sha256}`
}
