import 'server-only'
import { computerAcceptancePreview, computerProductionEnabled, gatedFeatures } from '@/lib/feature-flags'
import { serverClientFlags } from '@/lib/posthog-server'
import type { DesktopFeatures } from './wire'
import { publicEnv } from '@/lib/public-env.mjs'
import { runtimeEnv } from '@/lib/env/server'

export async function desktopFeatures(userId?: string, {
  env = runtimeEnv(),
}: {
  env?: Readonly<Record<string, string | undefined>>
} = {}): Promise<DesktopFeatures> {
  const flags = await serverClientFlags(userId)
  return {
    flags,
    cloudComputer: flags[gatedFeatures.cloudComputer.key]
      || publicEnv('MIKKA_PUBLIC_COMPUTER_MOCK', env) === '1'
      || computerAcceptancePreview(publicEnv('MIKKA_PUBLIC_COMPUTER_DEPLOYMENT', env), publicEnv('MIKKA_PUBLIC_COMPUTER_ACCEPTANCE', env))
      || computerProductionEnabled(publicEnv('MIKKA_PUBLIC_COMPUTER_DEPLOYMENT', env), publicEnv('MIKKA_PUBLIC_COMPUTER_ENABLED', env)),
  }
}
