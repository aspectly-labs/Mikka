import { sniffAvatarType } from '../account/avatar-file'

/**
 * Workspace icons are stored inline as a data URL on mikka_workspaces.icon.
 * The repository has no object storage, and account avatars are also a URL
 * string on the user row; a ≤200 KB raster image keeps the row small and needs
 * no extra service. SVG is refused: it can carry script.
 */
export const WORKSPACE_ICON_MAX_BYTES = 200 * 1024

const DATA_URL = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/

/** Returns the icon to store, or null to clear; false when it is not an acceptable image. */
export function parseWorkspaceIcon(value: string | null): string | null | false {
  if (value === null || value === '') return null
  // Base64 is 4/3 of the payload; refuse oversized strings before decoding.
  if (value.length > Math.ceil(WORKSPACE_ICON_MAX_BYTES / 3) * 4 + 40) return false
  const match = DATA_URL.exec(value)
  if (!match) return false
  const bytes = Buffer.from(match[2], 'base64')
  if (bytes.length > WORKSPACE_ICON_MAX_BYTES) return false
  if (match[1] === 'gif') return bytes.toString('latin1', 0, 4) === 'GIF8' ? value : false
  return sniffAvatarType(bytes) === `image/${match[1]}` ? value : false
}
