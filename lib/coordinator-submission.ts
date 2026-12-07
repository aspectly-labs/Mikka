import 'server-only'
import { recordPersonalSubmission as record, type PersonalSubmissionOptions } from './coordinator/record-submission'

export { personalSubmissionInput, personalSubmissionRecorded, personalSubmissionEventId, SubmissionConflictError } from './coordinator/record-submission'
export { PersonalSubmissionBodyError, readPersonalSubmissionBody } from './coordinator/submission-body'

export function recordPersonalSubmission(executor: Parameters<typeof record>[0], userId: string, text: string, options: PersonalSubmissionOptions) {
  return record(executor, userId, text, options, async (botId, ids) => {
    const { validateChatFileIds } = await import('./chat-attachments/store')
    await validateChatFileIds(userId, { kind: 'bot', id: botId }, ids)
  })
}
