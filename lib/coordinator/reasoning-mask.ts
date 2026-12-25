import { assertNoSecret, type SecretFingerprint } from '@/lib/credentials/fingerprint'
import { credentialMasker } from '@/lib/secrets/mask'

function omitIfSecret(userId: string, masked: string, fingerprints: SecretFingerprint[]): string | undefined {
  try {
    assertNoSecret(userId, masked, fingerprints)
  } catch {
    // boundary-fallback: fail closed and omit displayed text when assertNoSecret rejects a saved secret or lacks auth secret
    return undefined
  }
  return masked
}

/** Stored reasoning is displayed only after credential masking and saved-secret checks. */
export function reasoningText(userId: string, text: string, fingerprints: SecretFingerprint[]): string | undefined {
  const masked = credentialMasker(text.trim())
  if (!masked) return undefined
  return omitIfSecret(userId, masked, fingerprints)
}

/** A stored tool call's input or output, shown when its row is opened: masked again, and left out if it holds a saved secret. */
export function storedToolText(userId: string, text: string, fingerprints: SecretFingerprint[]): string | undefined {
  return omitIfSecret(userId, credentialMasker(text), fingerprints)
}
