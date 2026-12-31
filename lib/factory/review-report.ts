import { runInputTextLimit } from '@mikka/protocol/device'
import type { RunReport } from '@mikka/protocol/run'
import { redactArtifact } from './evidence'

/** Redact the data first. Masking a serialized command or URL can remove
 * a closing quote or a comma, making the remaining evidence unreadable. */
export function reviewJson(value: unknown): string {
  return JSON.stringify(redactArtifact(value), (_, item) => typeof item === 'string'
    ? item.replace(/"(password|token|secret|api[_-]?key|authorization|cookie)"\s*:\s*"(?:\\.|[^"\\])*"/gi, '"$1":"[REDACTED]"')
    : item)
}

/** Keep each record intact. The report schema bounds a single criterion
 * or file well below the protocol limit, even with JSON escaping. */
export function reviewReport(report: Pick<RunReport, 'sourceCommit' | 'summary' | 'filesChanged' | 'verify' | 'criteria'> | null) {
  const { sourceCommit, summary, verify, filesChanged, criteria } = report ?? {}
  const blocks = [reviewJson({ sourceCommit, summary, verify })]
  function records(key: 'filesChanged' | 'criteria', items: readonly unknown[]) {
    const text = reviewJson({ [key]: items })
    if (text.length <= runInputTextLimit || items.length < 2) {
      blocks.push(text)
      return
    }
    const half = Math.ceil(items.length / 2)
    records(key, items.slice(0, half))
    records(key, items.slice(half))
  }
  if (filesChanged?.length) records('filesChanged', filesChanged)
  if (criteria?.length) records('criteria', criteria)
  return blocks
}
