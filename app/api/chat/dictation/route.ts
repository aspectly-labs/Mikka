import {
  dictationFailure,
  handleDictationPost,
  MAX_DICTATION_AUDIO_BYTES,
} from '@/lib/dictation-route'
import {
  defineRoute,
  NO_STORE_PRIVATE_HEADERS,
  routeError,
  routeJson,
} from '@/lib/primitives/define-route'
import {
  attachErrorContract,
  toMikkaErrorContract,
  type MikkaErrorContract,
} from '@/lib/primitives/error-contract'
import { WorkspaceError } from '@/lib/workspace-error'

export const maxDuration = 120

const CONTENT_LENGTH_RE = /^\d{1,12}$/
const RESPONSE_HEADERS = {
  ...NO_STORE_PRIVATE_HEADERS,
  'X-Content-Type-Options': 'nosniff',
} as const

const ALLOWED_AUDIO_MEDIA_TYPES = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/mpeg',
  'audio/x-mpeg',
  'audio/mp3',
  'audio/mpga',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/flac',
  'audio/x-flac',
  'audio/aac',
  'audio/m4a',
  'audio/x-m4a',
  'audio/pcm',
  'audio/opus',
  'audio/3gpp',
  'audio/amr',
  'audio/l16',
])

function withNoSniff(response: Response): Response {
  try {
    if (!response.headers.has('X-Content-Type-Options')) {
      response.headers.set('X-Content-Type-Options', 'nosniff')
    }
    return response
  } catch {
    const next = new Headers(response.headers)
    if (!next.has('X-Content-Type-Options')) {
      next.set('X-Content-Type-Options', 'nosniff')
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: next,
    })
  }
}

/**
 * Chat composer voice dictation (#3333): transcribes recorded audio into text
 * for coding threads and Bot chats, reusing the same provider and limits as
 * `/api/tasks/dictation`.
 */
export const POST = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/chat/dictation',
    auth: 'session',
    origin: 'native-mobile-allowed',
    workspace: 'pat-scoped',
    write: true,
    onWorkspaceError: () => withNoSniff(dictationFailure('notFound', 404)),
  },
  async ({ request, session, requestId }) => {
    const searchParams = new URL(request.url).searchParams
    for (const key of searchParams.keys()) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: key,
        headers: RESPONSE_HEADERS,
      })
    }

    const mediaType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
    if (!ALLOWED_AUDIO_MEDIA_TYPES.has(mediaType)) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: 'content-type',
        headers: RESPONSE_HEADERS,
      })
    }

    const rawLength = request.headers.get('content-length')
    if (rawLength !== null) {
      const trimmed = rawLength.trim()
      if (!CONTENT_LENGTH_RE.test(trimmed)) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: 'content-length',
          headers: RESPONSE_HEADERS,
        })
      }
      const declared = Number(trimmed)
      if (!Number.isSafeInteger(declared)) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: 'content-length',
          headers: RESPONSE_HEADERS,
        })
      }
      if (declared === 0) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: 'body',
          headers: RESPONSE_HEADERS,
        })
      }
      if (declared > MAX_DICTATION_AUDIO_BYTES) {
        const contract = {
          ...toMikkaErrorContract('MESSAGE_TOO_LONG'),
          requestId,
          param: 'body',
        } as MikkaErrorContract
        return routeJson(
          attachErrorContract({ error: 'tooLarge' }, contract),
          413,
          RESPONSE_HEADERS,
        )
      }
    }

    if (!request.body) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: 'body',
        headers: RESPONSE_HEADERS,
      })
    }

    try {
      return withNoSniff(await handleDictationPost(request, session, 'chatDictationFailed'))
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      console.error('Chat dictation failed', {
        name: error instanceof Error ? error.name : 'UnknownError',
        requestId,
      })
      return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), {
        requestId,
        headers: RESPONSE_HEADERS,
      })
    }
  },
)
