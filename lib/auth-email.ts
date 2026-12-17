import { createHash, createHmac, randomBytes } from 'node:crypto'
import { APIError, type BetterAuthOptions, type User, type DBAdapter } from 'better-auth'
import { getCurrentAdapter, runWithTransaction } from '@better-auth/core/context'
import type { EmailOTPOptions } from 'better-auth/plugins/email-otp'
import { verifyJWT } from 'better-auth/crypto'
import { otpPurposeByPath, otpRequestPaths } from './auth-email-otp'
import { deliverMail, mailConfigured, mailFrom } from './mail-delivery'
import { toMikkaErrorContract } from './primitives/error-contract'
import { LOCALHOST_HOSTNAME, LOOPBACK_IPV4 } from '@mikka/protocol/host-constants'
import { readEnv, runtimeEnv } from './env/server'

export const AUTH_EMAIL_TTL_SECONDS = 15 * 60
const EMAIL_OTP_TTL_SECONDS = 5 * 60
/** Per-address limits that span codes and IP addresses, stored as verification rows (durable, shared by every
 * server). Better Auth's allowedAttempts resets with each new code; these do not. Past the failure budget an
 * address cannot redeem codes until the window ends and must use the emailed link (or request a reset link). */
export const OTP_LIMITS = {
  failuresPerHour: 10, failuresPerDay: 20,
  issuesPerHour: 5, issuesPerDay: 10,
} as const
/** Every code request and code redemption answers no sooner than this, whatever the address or outcome. */
export const AUTH_EMAIL_RESPONSE_FLOOR_MS = 500
const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
export const AUTH_EMAIL_FROM = mailFrom()

type VerificationStore = {
  createVerificationValue(input: { identifier: string; value: string; expiresAt: Date }): Promise<unknown>
  reserveVerificationValue(input: { identifier: string; value: string; expiresAt: Date }): Promise<boolean>
  consumeVerificationValue(identifier: string): Promise<{ value: string } | null>
  findVerificationValue(identifier: string): Promise<{ value: string; expiresAt: Date } | null>
  findUserById(id: string): Promise<User | null>
  updateUser(id: string, data: Partial<User> & Record<string, unknown>): Promise<User | null>
}
export type AuthMailContext = { secret: string; internalAdapter: VerificationStore }
type MailContext = AuthMailContext & { adapter: DBAdapter }
type HookContext = { path?: string; body?: Record<string, unknown>; query?: Record<string, unknown>; request?: Request; context: MailContext }
type MailKind = 'verification' | 'password-reset'
const otpSubjects = { 'sign-in': 'Sign in to Mikka', 'email-verification': 'Verify your Mikka email address', 'forget-password': 'Reset your Mikka password' }
const mailRequestPaths = ['/send-verification-email', '/request-password-reset', ...otpRequestPaths]
type MailData = { user: { id: string; email: string }; url: string; token: string }
type Delivery = { kind: MailKind | 'one-time-code'; outcome: 'accepted_by_provider' | 'failed' | 'throttled' }

function digest(value: string) { return createHash('sha256').update(value).digest('hex') }
function invalidLink(stage = 'validation'): never {
  console.warn('auth_email_verification_rejected', { stage })
  const detail = stage.startsWith('reset_') ? 'password_reset' : undefined
  throw new APIError('BAD_REQUEST', {
    code: 'INVALID_TOKEN',
    message: 'Invalid or expired link',
    errorContract: toMikkaErrorContract({ code: 'INVALID_TOKEN', detail, status: 400 }),
  })
}
function attemptsExhausted(): never {
  throw new APIError('TOO_MANY_REQUESTS', {
    code: 'OTP_ATTEMPTS_EXHAUSTED',
    message: 'Too many attempts. Use the link in your email, or request a password reset link.',
    errorContract: toMikkaErrorContract({ code: 'OTP_ATTEMPTS_EXHAUSTED', status: 429 }),
  })
}
function rateLimited(): never {
  throw new APIError('TOO_MANY_REQUESTS', { code: 'RATE_LIMITED', message: 'Try again later' })
}
async function untilFloor(start: number | undefined) {
  if (start === undefined) return
  const remaining = AUTH_EMAIL_RESPONSE_FLOOR_MS - (Date.now() - start)
  if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining))
}
/** Take one of `limit` numbered slots in the current fixed window, or null when all are taken. Each slot is a
 * unique verification row, so concurrent requests on any server cannot both take the last one. */
async function takeSlot(store: Pick<VerificationStore, 'reserveVerificationValue'>, prefix: string, limit: number, windowMs: number) {
  const window = Math.floor(Date.now() / windowMs)
  const expiresAt = new Date((window + 1) * windowMs + 60_000)
  for (let slot = 1; slot <= limit; slot++) {
    const identifier = `${prefix}:${window}:${slot}`
    if (await store.reserveVerificationValue({ identifier, value: 'reserved', expiresAt })) return identifier
  }
  return null
}

function unavailable(): never {
  throw new APIError('SERVICE_UNAVAILABLE', {
    code: 'AUTH_EMAIL_DELIVERY_UNAVAILABLE',
    message: 'Email service unavailable',
    errorContract: toMikkaErrorContract({ code: 'AUTH_EMAIL_DELIVERY_UNAVAILABLE', status: 503 }),
  })
}

export function createAuthEmail(options: {
  origin: string
  apiKey: () => string | undefined
  context: () => Promise<AuthMailContext>
  verificationCode?: (email: string) => Promise<string>
  fetch?: typeof fetch
  report?: (event: Delivery) => void
  background?: (task: () => Promise<void>) => void
}) {
  const parsedOrigin = new URL(options.origin)
  const origin = parsedOrigin.origin
  const isLoopbackHttp = parsedOrigin.protocol === 'http:' && (parsedOrigin.hostname === LOCALHOST_HOSTNAME || parsedOrigin.hostname === LOOPBACK_IPV4)
  if (origin !== options.origin || (!origin.startsWith('https://') && !isLoopbackHttp)) throw new Error('Invalid authentication email origin')
  const base = `${origin}/mikka/api/auth`
  const verifyReturn = `${origin}/mikka/sign-in`
  const resetReturn = `${origin}/mikka/reset-password`
  const requestStart = new WeakMap<Request, number>()
  // Failure-budget slots a code redemption holds; released only when the code was right.
  const heldSlots = new WeakMap<Request, string[]>()
  const report = options.report ?? (event => {
    // Never pass errors, recipients, URLs, tokens, or provider response bodies to a logger.
    if (event.outcome === 'failed') console.error('auth_email_delivery_failed', { kind: event.kind })
  })

  function callback(value: unknown, expected: string, allowDefault = true) {
    if (allowDefault && (value === undefined || value === '' || value === '/')) return expected
    if (!allowDefault && value !== expected) invalidLink('callback')
    if (typeof value !== 'string' || value.includes('\\')) invalidLink()
    let url: URL
    try { url = new URL(value, origin) } catch { invalidLink() }
    if (url.href !== expected || url.username || url.password) invalidLink()
    return expected
  }

  function otpOwnerKey(secret: string, purpose: string, address: string, code: string) {
    const key = createHmac('sha256', secret).update(JSON.stringify([purpose, address.toLowerCase(), code])).digest('hex')
    return `mikka-otp-owner:${key}`
  }

  async function bindCode(context: AuthMailContext, purpose: string, address: string, code: string, userId: string) {
    const identifier = otpOwnerKey(context.secret, purpose, address, code)
    await context.internalAdapter.createVerificationValue({
      identifier, value: userId, expiresAt: new Date(Date.now() + EMAIL_OTP_TTL_SECONDS * 1000),
    })
  }

  async function send(kind: MailKind, data: MailData) {
    const key = options.apiKey()
    if (!mailConfigured(runtimeEnv(), key)) unavailable()
    const context = await options.context()
    const window = Math.floor(Date.now() / 60_000)
    const allowed = await context.internalAdapter.reserveVerificationValue({
      identifier: `mikka-mail-rate:${kind}:${digest(data.user.email.toLowerCase())}:${window}`,
      value: 'reserved', expiresAt: new Date(Date.now() + 120_000),
    })
    if (!allowed) { report({ kind, outcome: 'throttled' }); return }
    const url = new URL(data.url)
    if (url.origin !== origin || url.username || url.password || url.hash) invalidLink()
    if (kind === 'verification') {
      if (url.pathname !== '/mikka/api/auth/verify-email' || url.searchParams.get('token') !== data.token) invalidLink()
      const nonce = randomBytes(16).toString('hex')
      const identifier = `mikka-mail-verify:${digest(`${data.token}\0${nonce}`)}`
      if (!await context.internalAdapter.reserveVerificationValue({
        identifier, value: JSON.stringify({ id: data.user.id, email: data.user.email.toLowerCase() }),
        expiresAt: new Date(Date.now() + AUTH_EMAIL_TTL_SECONDS * 1000),
      })) unavailable()
      url.searchParams.set('nonce', nonce)
      // A fixed destination also keeps direct auth.api calls inside this deployment.
      url.searchParams.set('callbackURL', verifyReturn)
    } else {
      if (url.pathname !== `/mikka/api/auth/reset-password/${encodeURIComponent(data.token)}`) invalidLink()
      callback(url.searchParams.get('callbackURL') ?? undefined, resetReturn)
      // A user ID alone is insufficient proof if the account email changes
      // between issuance and redemption. Never retain the raw reset token here.
      if (!await context.internalAdapter.reserveVerificationValue({
        identifier: `mikka-mail-reset:${digest(data.token)}`,
        value: JSON.stringify({ id: data.user.id, email: data.user.email.toLowerCase() }),
        expiresAt: new Date(Date.now() + AUTH_EMAIL_TTL_SECONDS * 1000),
      })) unavailable()
      url.searchParams.set('callbackURL', resetReturn)
    }
    const subject = kind === 'verification' ? 'Verify your Mikka email address' : 'Reset your Mikka password'
    const code = kind === 'verification' ? await options.verificationCode?.(data.user.email) : undefined
    if (code) await bindCode(context, 'email-verification', data.user.email, code, data.user.id)
    const instructions = code ? `Your verification code is ${code}. It expires in 5 minutes. You can also use this link:\n\n` : ''
    const deliver = async () => { try {
      await deliverMail({ to: data.user.email, subject,
        text: `${subject}\n\n${instructions}${url.href}\n\nThis link expires in 15 minutes. If you did not request this, ignore this email.` }, { apiKey: key, fetch: options.fetch })
      report({ kind, outcome: 'accepted_by_provider' })
    } catch {
      report({ kind, outcome: 'failed' })
      if (!options.background) unavailable()
    } }
    if (options.background) {
      try { options.background(deliver) } catch { report({ kind, outcome: 'failed' }); unavailable() }
    } else {
      await deliver()
    }
  }

  return {
    emailOtp: {
      disableSignUp: true, expiresIn: EMAIL_OTP_TTL_SECONDS, allowedAttempts: 3, otpLength: 6,
      storeOTP: { hash: async code => createHmac('sha256', (await options.context()).secret).update('mikka-email-otp\0').update(code).digest('hex') },
      async sendVerificationOTP({ email, otp, type }, endpoint) {
        if (type === 'change-email') unavailable()
        const account = await endpoint?.context.internalAdapter.findUserByEmail(email)
        if (!account) return
        await bindCode(await options.context(), type, email, otp, account.user.id)
        const subject = otpSubjects[type]
        const deliver = async () => {
          try {
            await deliverMail({ to: email, subject, text: `${subject}\n\nYour code is ${otp}. It expires in 5 minutes. If you did not request this, ignore this email.` },
              { apiKey: options.apiKey(), fetch: options.fetch })
            report({ kind: 'one-time-code', outcome: 'accepted_by_provider' })
          } catch { report({ kind: 'one-time-code', outcome: 'failed' }) }
        }
        if (options.background) {
          try { options.background(deliver) } catch { report({ kind: 'one-time-code', outcome: 'failed' }) }
        } else await deliver()
      },
    } satisfies EmailOTPOptions,
    emailVerification: {
      expiresIn: AUTH_EMAIL_TTL_SECONDS, sendOnSignUp: true, sendOnSignIn: false, autoSignInAfterVerification: false,
      sendVerificationEmail: async (data: MailData) => send('verification', data),
    } satisfies BetterAuthOptions['emailVerification'],
    emailAndPassword: {
      enabled: true, autoSignIn: true, resetPasswordTokenExpiresIn: AUTH_EMAIL_TTL_SECONDS,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async (data: MailData) => send('password-reset', data),
    } satisfies BetterAuthOptions['emailAndPassword'],
    rateLimit: { enabled: true, customRules: {
      '/send-verification-email': { window: 60, max: 3 },
      '/request-password-reset': { window: 60, max: 3 },
      '/verify-email': { window: 60, max: 10 },
      '/reset-password': { window: 60, max: 5 },
    } } satisfies BetterAuthOptions['rateLimit'],
    async before(ctx: HookContext) {
      if (ctx.request && (mailRequestPaths.includes(ctx.path ?? '') || otpPurposeByPath.has(ctx.path ?? ''))) requestStart.set(ctx.request, Date.now())
      if ([...mailRequestPaths, '/reset-password', '/email-otp/reset-password', '/email-otp/verify-email', '/sign-in/email-otp'].includes(ctx.path ?? '') && ctx.request) {
        const requestOrigin = ctx.request.headers.get('origin')
        if ((requestOrigin && requestOrigin !== origin) || ctx.request.headers.get('sec-fetch-site') === 'cross-site') {
          throw new APIError('FORBIDDEN', {
            code: 'INVALID_ORIGIN',
            message: 'Invalid origin',
            errorContract: toMikkaErrorContract({ code: 'INVALID_ORIGIN', status: 403 }),
          })
        }
      }
      if (ctx.path === '/send-verification-email') callback(ctx.body?.callbackURL, verifyReturn)
      if (ctx.path === '/request-password-reset') callback(ctx.body?.redirectTo, resetReturn)
      if (ctx.path?.startsWith('/reset-password/')) callback(ctx.query?.callbackURL, resetReturn, false)
      if (mailRequestPaths.includes(ctx.path ?? '') && !mailConfigured(runtimeEnv(), options.apiKey())) unavailable()
      if (otpRequestPaths.includes(ctx.path ?? '') && typeof ctx.body?.email === 'string' && ctx.body.email.length <= 320) {
        const minute = Math.floor(Date.now() / 60_000)
        const addressKey = digest(ctx.body.email.trim().toLowerCase())
        const allowed = await ctx.context.internalAdapter.reserveVerificationValue({
          identifier: `mikka-otp-rate:${addressKey}:${minute}`,
          value: 'reserved', expiresAt: new Date(Date.now() + 120_000),
        })
        if (!allowed) rateLimited()
        // Issuance caps per address over an hour and a day, for registered and unknown addresses alike.
        if (!await takeSlot(ctx.context.internalAdapter, `mikka-otp-issue-h:${addressKey}`, OTP_LIMITS.issuesPerHour, HOUR_MS)) rateLimited()
        if (!await takeSlot(ctx.context.internalAdapter, `mikka-otp-issue-d:${addressKey}`, OTP_LIMITS.issuesPerDay, DAY_MS)) rateLimited()
      }
      const purpose = otpPurposeByPath.get(ctx.path ?? '')
      if (purpose && typeof ctx.body?.email === 'string' && typeof ctx.body.otp === 'string') {
        const address = ctx.body.email.toLowerCase()
        // Failure budget per address across every code and IP: each redemption holds a slot until it succeeds.
        const store = ctx.context.internalAdapter
        const budgetKey = digest(address.trim())
        const hour = await takeSlot(store, `mikka-otp-fail-h:${budgetKey}`, OTP_LIMITS.failuresPerHour, HOUR_MS)
        const day = hour && await takeSlot(store, `mikka-otp-fail-d:${budgetKey}`, OTP_LIMITS.failuresPerDay, DAY_MS)
        if (!hour || !day) {
          if (hour) await store.consumeVerificationValue(hour)
          await untilFloor(ctx.request && requestStart.get(ctx.request))
          attemptsExhausted()
        }
        if (ctx.request) heldSlots.set(ctx.request, [hour, day])
        const identifier = otpOwnerKey(ctx.context.secret, purpose, address, ctx.body.otp)
        const original = ctx.context.internalAdapter
        // Better Auth validates and spends the code before resolving the user.
        // Pin that lookup to the original owner even if the address was recycled.
        return { context: { context: { internalAdapter: { ...original,
          findUserByEmail: async (requested: string) => {
            const proof = await original.findVerificationValue(identifier)
            const user = proof && proof.expiresAt > new Date() ? await original.findUserById(proof.value) : null
            if (!user || user.email.toLowerCase() !== address || requested.toLowerCase() !== address)
              throw new APIError('BAD_REQUEST', { code: 'INVALID_OTP', message: 'Invalid or expired code' })
            // A first-factor sign-in must not promote an unverified account and
            // discard its existing credentials. The code has already been spent.
            if (purpose === 'sign-in' && !user.emailVerified)
              throw new APIError('FORBIDDEN', { code: 'EMAIL_NOT_VERIFIED', message: 'Verify your email address or reset your password before signing in with a code' })
            return { user, accounts: [] }
          },
        } } } }
      }
      if (ctx.path === '/reset-password') {
        const token = ctx.body?.token || ctx.query?.token
        if (typeof token !== 'string' || !token || token.length > 4096) invalidLink('reset_token')
        if (ctx.context.adapter.options?.adapterConfig.transaction === false) unavailable()
        const original = ctx.context.internalAdapter
        const resetIdentifier = `reset-password:${token}`
        const proofIdentifier = `mikka-mail-reset:${digest(token)}`
        // Better Auth 1.7.12 invokes consumeVerificationValue inside the same
        // transaction as session revocation and the credential write. Do not use
        // onPasswordReset: it runs after commit and cannot roll back either side.
        return { context: { context: { internalAdapter: {
          ...original,
          consumeVerificationValue: async (identifier: string) => {
            if (identifier !== resetIdentifier) invalidLink('reset_identifier')
            const proof = await original.findVerificationValue(proofIdentifier)
            if (!proof || new Date(proof.expiresAt).getTime() <= Date.now()) invalidLink('reset_proof')
            let binding: { id: string; email: string }
            try { binding = JSON.parse(proof.value) } catch { invalidLink('reset_binding') }
            if (typeof binding.id !== 'string' || typeof binding.email !== 'string') invalidLink('reset_binding')
            const consumed = await original.consumeVerificationValue(identifier)
            if (!consumed || consumed.value !== binding.id) invalidLink('reset_owner')
            const spent = await original.consumeVerificationValue(proofIdentifier)
            if (!spent || spent.value !== proof.value) invalidLink('reset_proof')
            // Conditional no-op update locks the exact issuance owner/email.
            // This closes a concurrent email-change window until reset commits.
            const adapter = await getCurrentAdapter(ctx.context.adapter)
            const locked = await adapter.update<User>({ model: 'user', where: [
              { field: 'id', value: binding.id }, { field: 'email', value: binding.email },
            ], update: { email: binding.email } })
            if (!locked) invalidLink('reset_email_changed')
            const verified = await original.updateUser(binding.id, { emailVerified: true })
            if (!verified || verified.id !== binding.id || verified.email !== binding.email || !verified.emailVerified) invalidLink('reset_verification_failed')
            return consumed
          },
        } } } }
      }
      if (ctx.path !== '/verify-email') return
      const raw = ctx.request ? new URL(ctx.request.url).searchParams : null
      // Fixed booleans only: runtime logs already supply deployment/request IDs.
      // Never log the URL, parsed values, identifiers, or key fingerprints.
      console.info('auth_email_verification_input', {
        tokenIsString: typeof ctx.query?.token === 'string',
        nonceHasExpectedShape: typeof ctx.query?.nonce === 'string' && /^[a-f0-9]{32}$/.test(ctx.query.nonce),
        callbackMatches: ctx.query?.callbackURL === verifyReturn,
        rawTokenUnique: raw ? raw.getAll('token').length === 1 : null,
        rawNonceUnique: raw ? raw.getAll('nonce').length === 1 : null,
        rawTokenMatchesParsed: raw ? raw.get('token') === ctx.query?.token : null,
        rawNonceMatchesParsed: raw ? raw.get('nonce') === ctx.query?.nonce : null,
        contextSecretMatchesEnvironment: (() => {
          const authSecret = readEnv('BETTER_AUTH_SECRET')
          return authSecret ? ctx.context.secret === authSecret : null
        })(),
      })
      callback(ctx.query?.callbackURL, verifyReturn, false)
      const token = ctx.query?.token
      const nonce = ctx.query?.nonce
      if (typeof token !== 'string' || token.length > 4096 || typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)) invalidLink('token_or_nonce_shape')
      let payload: Record<string, unknown> | null
      try { payload = await verifyJWT<Record<string, unknown>>(token, ctx.context.secret) }
      catch { invalidLink('jwt_signature_or_expiry') }
      if (!payload) invalidLink('jwt_signature_or_expiry')
      if (typeof payload.email !== 'string' || payload.updateTo || payload.requestType || typeof payload.exp !== 'number' || payload.exp > Date.now() / 1000 + AUTH_EMAIL_TTL_SECONDS + 5) invalidLink('jwt_claims')
      const email = payload.email.toLowerCase()
      const identifier = `mikka-mail-verify:${digest(`${token}\0${nonce}`)}`
      const issued = await ctx.context.internalAdapter.findVerificationValue(identifier)
      if (!issued || new Date(issued.expiresAt).getTime() <= Date.now()) invalidLink('issuance_missing_or_expired')
      let binding: { id: string; email: string }
      try { binding = JSON.parse(issued.value) } catch { invalidLink() }
      const user = await ctx.context.internalAdapter.findUserById(binding.id)
      if (!user || user.emailVerified || user.email.toLowerCase() !== email || binding.email !== email) invalidLink('owner_binding')
      const original = ctx.context.internalAdapter
      // Scope the library's later lookup/write to the immutable issuance owner.
      // Do not mutate the shared adapter. Keep the library's hooks/cache handling.
      return { context: { context: { internalAdapter: {
        ...original,
        findUserByEmail: async (requestedEmail: string) => {
          if (requestedEmail.toLowerCase() !== binding.email) invalidLink()
          const current = await original.findUserById(binding.id)
          if (!current || current.emailVerified || current.email.toLowerCase() !== binding.email) invalidLink()
          return { user: current, accounts: [] }
        },
        updateUserByEmail: async (requestedEmail: string, data: Partial<User> & Record<string, unknown>) => {
          if (requestedEmail.toLowerCase() !== binding.email) invalidLink()
          // Use Better Auth's transaction context so nonce consumption and the
          // database update commit or roll back together. Better Auth still runs
          // its after-commit hooks and cache invalidation at their normal boundary.
          if (ctx.context.adapter.options?.adapterConfig.transaction === false) unavailable()
          return runWithTransaction(ctx.context.adapter, async () => {
            const consumed = await original.consumeVerificationValue(identifier)
            if (!consumed || consumed.value !== issued.value) invalidLink()
            const owner = await original.findUserById(binding.id)
            if (!owner || owner.emailVerified || owner.email.toLowerCase() !== binding.email) invalidLink()
            const current = await original.updateUser(binding.id, data)
            if (!current || current.id !== binding.id || current.email.toLowerCase() !== binding.email || !current.emailVerified) invalidLink()
            return current
          })
        },
      } } } }
    },
    /** After a code redemption: a right code gives back its failure-budget slots; every outcome, for a registered
     * or an unknown address, answers no sooner than the response floor. */
    async otpRedemptionResult(path: string | undefined, result: unknown, request?: Request) {
      if (!otpPurposeByPath.has(path ?? '') || !request) return
      const failed = result instanceof APIError || (result instanceof Response && !result.ok)
      const slots = heldSlots.get(request)
      heldSlots.delete(request)
      if (!failed && slots) {
        const store = (await options.context()).internalAdapter
        for (const slot of slots) await store.consumeVerificationValue(slot)
      }
      await untilFloor(requestStart.get(request))
    },
    async publicRequestResult(path: string | undefined, result: unknown, request?: Request) {
      if (!mailRequestPaths.includes(path ?? '')) return undefined
      const success = result && typeof result === 'object' && (('status' in result && result.status === true) || ('success' in result && result.success === true))
      const deliveryFailure = result instanceof APIError && result.body?.code === 'AUTH_EMAIL_DELIVERY_UNAVAILABLE'
      if (!success && !deliveryFailure) return undefined
      await untilFloor(request && requestStart.get(request))
      // Same public outcome for unknown/verified/eligible addresses and delivery failures.
      // This is NOT a delivery receipt or a promise to retry. Failures are reported server-side.
      return { ...(otpRequestPaths.includes(path ?? '') ? { success: true } : {}), status: true, delivery: 'unconfirmed' as const, message: 'Request processed. This response does not confirm whether an email was sent.' }
    },
    base,
  }
}
