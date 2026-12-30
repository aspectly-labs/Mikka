import { defineRoute } from '@/lib/primitives/define-route'

export const POST = defineRoute(
  { auth: 'public', origin: 'any', workspace: 'none' },
  () => Response.json({ error: 'Use the Mikka CLI on the device you want to add.' }, { status: 410 }),
)
