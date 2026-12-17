import { awsKms, localKms, type Kms } from '@mikka/credential-security/kms'
import { isCloudEdition } from '@/lib/edition'
import { runtimeEnv } from '../env/runtime.mjs'

/** Resolve at use time; a cloud deployment never falls back to a local key. */
export function credentialKms(role: 'app' | 'broker'): Kms {
  const backend = () => {
    const env = runtimeEnv()
    return isCloudEdition() ? awsKms(role, env) : localKms(role, env)
  }
  return { generate: context => backend().generate(context), decrypt: (wrapped, context) => backend().decrypt(wrapped, context) }
}
