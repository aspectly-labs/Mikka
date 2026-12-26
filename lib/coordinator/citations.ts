// Coordinator replies cite issues and runs as [[issue:<id>]] or [[run:<id>]].
// Bare ids in historical replies can name either a task or a thread.
import { splitCitations } from './citation-parts'
export { splitCitations, type CitationPart, type CitationKind } from './citation-parts'

export interface IssueSource {
  kind: 'issue'
  id: string
  number: number | null
  /** `MIK-12` or `ALEX-12`, from `taskIdentifier`. */
  identifier: string | null
  title: string
  status: string
  priority: string
  run?: { status: string; outcome: string | null; stopReason?: string | null } | null
  /** Its pull requests, for the same state (a merged PR is done, an open one waits for review). */
  pullRequests?: import('@/lib/issue-metadata').IssuePullRequest[]
  review?: import('@/lib/coding-workspace/task-review/read').TaskReviewSummary | null
}

export interface RunSource {
  kind: 'run'
  id: string
  agentName: string
  harness: string
  status: string
  /** How it came out once it ended (R-52); null while running or not judged yet. */
  outcome?: string | null
  /** Why it stopped (lib/agent-runs runViewColumns); `asked_human` says it ended on a question. */
  stopReason?: string | null
  /** Its group in the thread list (R-52), decided on the server: the phone draws it as is. */
  group?: import('@/lib/thread-groups').ThreadGroup
  issue: { id: string; number: number | null; identifier: string | null; title: string; status?: string; run?: { status: string; outcome: string | null; stopReason?: string | null } | null; review?: import('@/lib/coding-workspace/task-review/read').TaskReviewSummary | null } | null
  /** The conversation's own stored short title, once it has one (agent_runs.title of the chain's first run). */
  title?: string | null
  /** The first line of what it was asked to do. */
  name: string
  /** How it ended, once it has. */
  summary: string | null
  /** Tool calls so far: the steps it handed to the coding agent. */
  steps: number
  createdAt: string
  finishedAt: string | null
  /** Task outputs, already filtered through the viewer's task access. */
  pullRequests?: import('@/lib/issue-metadata').IssuePullRequest[]
  /** 运行信息, for the viewer's own runs: where it ran, on what, who pays (lib/run-info.ts). */
  info?: import('@/lib/run-info-view').RunInfo
  /** What its sub-agent card shows beyond the run itself (lib/subagent-card.ts), for the viewer's own runs only. */
  subagent?: import('@/lib/subagent-card').SubagentFacts
}

export type CitationSource = IssueSource | RunSource

/** Every id cited in `texts`:the ones to look up as issues, and as runs. Bare ids go in both. */
export function citedIds(texts: readonly string[]): { issueIds: string[]; runIds: string[] } {
  const issueIds = new Set<string>()
  const runIds = new Set<string>()
  for (const text of texts) {
    for (const part of splitCitations(text)) {
      if (part.type !== 'citation') continue
      if (part.kind !== 'run') issueIds.add(part.id)
      if (part.kind !== 'issue') runIds.add(part.id)
    }
  }
  return { issueIds: [...issueIds], runIds: [...runIds] }
}

/**
 * `text` with each cited issue or run written as the name its chip shows (a
 * thread's name, a task's title), for one-line previews such as the bot list.
 * A citation this person cannot see is left out, never shown as its id.
 * OpenUI Lang (`name = Component(…)`) comes back as it is: its ids are
 * arguments, and the preview reads its prose from the quoted strings.
 */
/** What `namedCitations` reads of a source. */
export type CitationName = { kind: 'issue'; title: string } | { kind: 'run'; name: string }

export function namedCitations(text: string, sources: Readonly<Record<string, CitationName>>): string {
  if (/^\w+\s*=/.test(text.trimStart())) return text
  return splitCitations(text).map(part => {
    if (part.type === 'text') return part.text
    if (part.type === 'link') return part.raw
    const source = sources[part.id]
    if (!source || (part.kind && part.kind !== source.kind)) return ''
    return source.kind === 'run' ? source.name : source.title
  }).join('')
}
