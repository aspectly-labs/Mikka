import 'server-only'
import { z } from 'zod'
import { diffSnapshot, reviewAnchor, taskReviewNativeRef } from '@mikka/protocol/coding-workspace-review'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const nativeReviewAnchor = z.strictObject({ version: z.literal(2), sourceVersion: digest, fileVersion: digest,
  path: reviewAnchor.shape.path, previousPath: reviewAnchor.shape.previousPath, side: reviewAnchor.shape.side,
  lineStart: reviewAnchor.shape.lineStart, lineEnd: reviewAnchor.shape.lineEnd, hunkFingerprint: digest,
}).refine(value => value.lineEnd >= value.lineStart && value.lineEnd - value.lineStart < 2000)
export const nativeReviewComment = z.strictObject({ id: z.uuid(), anchor: nativeReviewAnchor, body: z.string().min(1).max(4000) })
export const nativeBatchSource = z.strictObject({ kind: z.literal('github_pull_request'), reference: taskReviewNativeRef,
  diffBaseSha: taskReviewNativeRef.shape.headSha, manifestComplete: z.literal(true), factory: diffSnapshot.shape.factory })
export type NativeBatchSource = z.infer<typeof nativeBatchSource>
