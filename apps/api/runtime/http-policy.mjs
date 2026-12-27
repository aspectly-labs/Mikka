import Negotiator from 'negotiator'
import { match } from '@formatjs/intl-localematcher'
import { createHttpPolicy } from '@mikka/protocol/http-policy'
import { envValue } from '../../../lib/env/runtime.mjs'

const negotiator = headers => new Negotiator({ headers })

export const { prefersServerHtml, pageRedirect, pageResponse } = createHttpPolicy({
  parseMediaType: (accept, supported) => negotiator({ accept }).mediaType(supported),
  parseLanguages: acceptLanguage => negotiator({ 'accept-language': acceptLanguage }).languages(),
  matchLocales: match,
  environment: () => ({
    production: envValue('NODE_ENV') === 'production',
    legacyHost: envValue('MIKKA_LEGACY_APP_HOST'),
    origin: envValue('BETTER_AUTH_URL'),
    edition: envValue('MIKKA_EDITION'),
  }),
})
