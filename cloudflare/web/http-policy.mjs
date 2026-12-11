import Negotiator from 'negotiator'
import { match } from '@formatjs/intl-localematcher'
import { createHttpPolicy } from '@mikka/protocol/http-policy'

const negotiator = headers => new Negotiator({ headers })

const policy = createHttpPolicy({
  parseMediaType: (accept, supported) => negotiator({ accept }).mediaType(supported),
  parseLanguages: acceptLanguage => negotiator({ 'accept-language': acceptLanguage }).languages(),
  matchLocales: match,
})

export {
  applySecurityHeaders,
  isMachinePath,
  isPagePath,
} from '@mikka/protocol/http-policy'

export const {
  pageRedirect,
  pageResponse,
} = policy
