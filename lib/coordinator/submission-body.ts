import { boundedBytes } from '@mikka/protocol/bounded-json'
import { MAX_PERSONAL_SUBMISSION_BYTES } from './user-attachments'

/** Byte bound applies even when Content-Length is absent or dishonest. */
export async function readPersonalSubmissionBody(request: Request, allowEmpty = false): Promise<unknown> {
  if (Number(request.headers.get('content-length')) > MAX_PERSONAL_SUBMISSION_BYTES) throw new PersonalSubmissionBodyError(413)
  if (!request.body) throw new PersonalSubmissionBodyError(400)
  const bytes = await boundedBytes(request.body, MAX_PERSONAL_SUBMISSION_BYTES)
  if (!bytes) throw new PersonalSubmissionBodyError(413)
  if (allowEmpty && !bytes.length) return {}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))}catch(error){throw Object.assign(new PersonalSubmissionBodyError(400),{cause:error})}
}
export class PersonalSubmissionBodyError extends Error {
  constructor(readonly status: 400|413){super('personalSubmissionInvalid')}
}
