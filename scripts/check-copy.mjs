/**
 * Guards the parts of mikka-hosted-ui/docs/design/copy.md that a script can decide without
 * reading the component. Run it with `node scripts/check-copy.mjs`; it exits
 * non-zero and lists every offender.
 *
 * Whether a sentence needs 「请」 depends on what the component renders next to
 * it (C-04), so this script does not guess with a regex. It checks only:
 *
 * - C-04 label keys: button, label, placeholder, title and heading strings
 *   (picked by key name) never contain an imperative 「请」.
 * - C-04 retry-button keys: strings listed in `retryButtonKeys` are rendered
 *   next to a retry or matching action button, so they must not repeat the
 *   action as 「请重试」 / "try again". Add a key here when you put its text
 *   beside such a button; remove it when the button goes away.
 * - C-02 colloquial words in zh-CN (「没能」「打不开了」「没…出来」「没法」,
 *   sentence-final 吧/呢/哦/啊).
 * - C-03 apologies and interjections (「抱歉」「请稍等」, "sorry", "oops").
 * - C-08 specific actions/errors: no bare 「确定」 or vague "something went wrong".
 * - R-44 greeting headlines: a title or heading names the place or period,
 *   never 「欢迎回来」 / 「早上好，…」 / "Welcome back".
 * - R-40 exclamation marks and internal API leaks (「还没有接口」 / "No API for this yet").
 * - R-43 glossary compliance: no "harness" / 「执行器」, no translated Artifact
 *   (「产物」「工件」「成果」 outside `*.keywords`), and no mixed English
 *   "review" / "crew" in zh-CN.
 * - Typography & consistency: typographic `…` (not `...`), zh-CN quotes 「」,
 *   full-width punctuation beside CJK, CJK-digit spacing, and 「（选填）」.
 *
 * - C-11 label shape, as a ratchet: a label, button, tab or title ends without a
 *   full stop and has no parenthetical note, except the optional-field mark
 *   「（选填）」 / 「（可选）」 / "(optional)". Strings that broke this before the rule
 *   are listed in `check-copy-baseline.json`; only new ones fail. When you fix
 *   one, delete its baseline line.
 *
 * It does not check English contractions (Microsoft recommends them), 「请」 in
 * full sentences, or whether a status line offers a next step. Reviewers judge
 * those against mikka-hosted-ui docs/design/copy.md.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const imperativeQing = /(?<![邀申])请(?!求)/
const labelKey = /(Button|Label|Placeholder|Title|Heading|Tab|Tooltip|Cta)\d*$|^(label|placeholder|title|heading|button|cta)\d*$/
const zhRetry = /请.{0,12}(重试|再试)/
const enRetry = /\b(try again|retry)\b/i
const zhColloquial = /没能|没发出去|打不开了|没[\u4e00-\u9fff]{1,6}出来|没法|[吧呢哦啊](?=[。！？!?，]|$)/
const zhApology = /抱歉|对不起|不好意思|哎呀|哎哟|请稍等|请稍候/
const enApology = /\b(sorry|oops|whoops|uh-oh|apologi[sz]e)\b/i
const greetingKey = /(Title|Heading)\d*$|^(title|heading|welcome)\d*$/
const greeting = /^(欢迎回来|欢迎|早上好|下午好|晚上好|你好)|^(welcome( back)?|good (morning|afternoon|evening)|hi|hey|hello)\b/i
const exclamation = /[!！]/
const workerTerm = /harness|执行器/i
const zhArtifactLeak = /产物|工件|成果/
const zhHalfEn = /(?<![A-Za-z])(?:review|crew)(?![A-Za-z])/i
const zhApiLeak = /还没有接口/
const enApiLeak = /\bno api for this yet\b/i
const zhBareConfirm = /^确定$/
const enVagueError = /\bsomething went wrong\b/i
const asciiEllipsis = /\.\.\./
const zhQuotes = /"[^"]*"|[“”]/
const zhHalfWidthPunct = /[\u4e00-\u9fff]\s*[,:;]|[,:;]\s*[\u4e00-\u9fff]/
const zhCjkDigitSpace = /[\u4e00-\u9fff]\d|\d[\u4e00-\u9fff]/
const zhOptionalSuffix = /（可选[））：,，]/
const withoutPlaceholders = value => value.replace(/\{\s*\w+/g, '{')
/** Strips ICU `{…}` placeholders while preserving text inside plural/select branches. */
const stripIcuPlaceholders = value => value
  .replace(/\{\s*\w+\s*,\s*(?:plural|select|selectordinal)\s*,/g, ' ')
  .replace(/\b(?:zero|one|two|few|many|other|=\d+)\s*\{/g, ' ')
  .replace(/\{\s*[A-Za-z0-9_]+(?:\s*,\s*(?:number|date|time)\b[^}]*)?\s*\}/g, '')
  .replace(/\}/g, '')
const stripProseNoise = value => stripIcuPlaceholders(value).replace(/https?:\/\/\S+/g, '').replace(/<[^>]+>/g, '')

// C-11: labels, buttons, tabs and titles. Tooltips and placeholders are left out: they may be sentences.
const shortLabelKey = /(Button|Label|Title|Heading|Tab|Cta)\d*$|^(label|title|heading|button|cta)\d*$/
const optionalMark = /[（(](?:选填|可选|optional)[）)]/gi
/** The literal text of an ICU message: every `{…}` argument, nested plural branches included, removed. */
const literalText = value => {
  let out = ''
  let depth = 0
  for (const ch of value) {
    if (ch === '{') depth++
    else if (ch === '}') depth = Math.max(0, depth - 1)
    else if (depth === 0) out += ch
  }
  return out.trim()
}

/** C-11 shape problems of one string, `[{ rule, message }]`. A label ends without a full stop and has no parenthetical note. */
export function labelShapeProblems(key, value) {
  if (!shortLabelKey.test(key.split('.').at(-1))) return []
  const text = literalText(value)
  const problems = []
  if (/[。．]$/.test(text) || (text.endsWith('.') && !text.endsWith('...'))) problems.push({ rule: 'C-11-period', message: 'C-11 标签/按钮/标题不带句号' })
  if (/[（(]/.test(text.replace(optionalMark, ''))) problems.push({ rule: 'C-11-paren', message: 'C-11 标签/按钮/标题不加括号注释（只允许「（选填）」）' })
  return problems
}

/** Copy-policy problems for one locale catalog (`Map<string, string>`), excluding ratcheted C-11 checks. */
export function findCopyProblems(strings, lang) {
  const problems = []
  for (const [key, value] of strings) {
    const leaf = key.split('.').at(-1)
    const prose = stripProseNoise(value)
    if (greetingKey.test(leaf) && greeting.test(value)) problems.push({ key, rule: 'R-44 标题不写问候，写这里是什么', value })
    if (exclamation.test(value)) problems.push({ key, rule: 'R-40 界面文字不用感叹号', value })
    if (workerTerm.test(withoutPlaceholders(value))) problems.push({ key, rule: 'R-43 the worker is an Agent, not harness/执行器', value })
    if (key.startsWith('Coordinator.activity.') && /^(?:使用工具|Use a tool)$/.test(value)) problems.push({ key, rule: 'R-83 a tool call says what it did to what, never a bare 「使用工具」', value })
    if (asciiEllipsis.test(prose)) problems.push({ key, rule: '排版：省略号使用「…」，不用 ASCII「...」', value })
    if (lang === 'zh') {
      if (labelKey.test(leaf) && imperativeQing.test(value)) problems.push({ key, rule: 'C-04 标签/按钮/占位符/标题里不写「请」', value })
      if (retryButtonKeys.has(key) && zhRetry.test(value)) problems.push({ key, rule: 'C-04 旁边已有重试按钮，文字不写「请重试」', value })
      if (zhColloquial.test(value)) problems.push({ key, rule: 'C-02 口语化', value })
      if (zhApology.test(value)) problems.push({ key, rule: 'C-03 道歉/客套', value })
      if (!key.endsWith('.keywords') && zhArtifactLeak.test(value)) problems.push({ key, rule: 'R-43 「Artifact」不翻译，不用产物/工件/成果', value })
      if (!key.endsWith('.keywords') && zhHalfEn.test(prose)) problems.push({ key, rule: 'R-43 中文界面不混用英文 review/crew', value })
      if (zhApiLeak.test(value)) problems.push({ key, rule: 'R-40 不向用户暴露内部接口实现（不用「还没有接口」）', value })
      if (zhBareConfirm.test(value)) problems.push({ key, rule: 'C-08 按钮写具体动作，不用空泛的「确定」', value })
      if (zhQuotes.test(prose)) problems.push({ key, rule: '排版：中文引号统一使用「」', value })
      if (zhHalfWidthPunct.test(prose.replace(/\[[:a-zA-Z0-9_\u4e00-\u9fff]+\]/g, ''))) problems.push({ key, rule: '排版：中文旁不使用半角逗号/冒号/分号', value })
      if (zhCjkDigitSpace.test(prose)) problems.push({ key, rule: '排版：中文与数字之间保留空格', value })
      if (zhOptionalSuffix.test(value)) problems.push({ key, rule: '一致性：选填标识统一使用「（选填）」', value })
    } else {
      if (retryButtonKeys.has(key) && enRetry.test(value)) problems.push({ key, rule: 'C-04 retry button already rendered; drop "try again"', value })
      if (enApology.test(value)) problems.push({ key, rule: 'C-03 apology or interjection', value })
      if (enApiLeak.test(value)) problems.push({ key, rule: 'R-40 avoid internal API leak ("No API for this yet")', value })
      if (enVagueError.test(value)) problems.push({ key, rule: 'C-08 avoid vague "something went wrong"', value })
    }
  }
  return problems
}

/** Ratchet: C-11 hits not in the baseline fail; baseline ids that no longer hit are stale and should be deleted. */
export function applyBaseline(hits, baseline) {
  const known = new Set(baseline)
  const seen = new Set(hits.map(hit => hit.id))
  return { fresh: hits.filter(hit => !known.has(hit.id)), stale: baseline.filter(id => !seen.has(id)) }
}

/** Shrink-only C-11 baseline update: keeps only existing baseline entries that still hit. */
export function buildShrunkCopyBaseline(hits, baseline) {
  const seen = new Set(hits.map(hit => hit.id))
  return [...new Set(baseline.filter(id => seen.has(id)))].sort()
}

const COPY_BASELINE_PATH = 'scripts/check-copy-baseline.json'

function parseBaseArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base') return argv[i + 1] ?? ''
    if (argv[i].startsWith('--base=')) return argv[i].slice('--base='.length)
  }
  return ''
}

function loadCopyBaselineAtRef(root, baseRef) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], {
      cwd: root,
      stdio: 'ignore',
    })
  } catch (error) {
    throw new Error(`${COPY_BASELINE_PATH}: cannot resolve --base ref "${baseRef}"`, { cause: error })
  }
  const existsInBase = execFileSync('git', ['ls-tree', '--name-only', baseRef, '--', COPY_BASELINE_PATH], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
  if (!existsInBase) return null
  const text = execFileSync('git', ['show', `${baseRef}:${COPY_BASELINE_PATH}`], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return JSON.parse(text).c11 ?? []
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])

/** Keys whose component renders a retry or matching action button beside the text. */
const retryButtonKeys = new Set([
  'Issue.create.createError',
  'Auth.oauthFailed',
  'Auth.githubStartFailed',
  'Auth.googleStartFailed',
  'Auth.connectionFailed',
  'Auth.testWorkspaceFailed',
  'Invite.signOutFailed',
  'Invite.acceptFailed',
  'Invite.errors.createFailed',
  'Workspace.detail.documentNotConnected',
  'Workspace.detail.autosaveFailed',
  'IssueDetail.restoreFailed',
  'IssueDetail.history.restoreFailed',
  'IssueDetail.history.restoreIncomplete',
  'Members.readFailed',
  'Members.keptPrevious',
  'Members.addFailed',
  'Members.removeFailed',
  'Projects.loadErrorTitle',
  'DeviceAuthorization.failed',
  'Shell.newTaskDialog.failed',
  'FeatureCopy.c_85f5c4d3',
  'FeatureCopy.c_281364f7',
  'FeatureCopy.c_3f765954',
  'AgentCopy.aCardOrTableInThisResponse',
  'AgentCopy.unableToCreateWorkspacePleaseTryAgain',
  'AgentCopy.submissionFailedYourChoicesAndAnswersAre',
])

const flatten = (node, path = [], out = new Map()) => {
  if (typeof node === 'string') out.set(path.join('.'), node)
  else if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) flatten(value, [...path, key], out)
  return out
}

if (isMain) {
  const argv = process.argv.slice(2)
  const root = process.cwd()
  const strictRatchet = argv.includes('--strict-ratchet')
  const writeBaseline = argv.includes('--write-baseline')
  const baseRef = parseBaseArg(argv)

  const problems = []
  const report = (file, key, rule, value) => problems.push(`${file} ${key}: ${rule} — ${value}`)
  const labelHits = []
  for (const [file, lang] of [['messages/zh-CN.json', 'zh'], ['messages/en.json', 'en']]) {
    const strings = flatten(JSON.parse(readFileSync(resolve(root, file), 'utf8')))
    for (const key of retryButtonKeys) if (!strings.has(key)) report(file, key, 'retryButtonKeys 中的 key 不存在', '')
    for (const hit of findCopyProblems(strings, lang)) report(file, hit.key, hit.rule, hit.value)
    for (const [key, value] of strings) {
      for (const hit of labelShapeProblems(key, value)) labelHits.push({ id: `${file} ${key} ${hit.rule}`, file, key, message: hit.message, value })
    }
  }

  const baselineFile = resolve(root, COPY_BASELINE_PATH)
  const baseline = JSON.parse(readFileSync(baselineFile, 'utf8')).c11
  const { fresh, stale } = applyBaseline(labelHits, baseline)
  for (const hit of fresh) report(hit.file, hit.key, hit.message, hit.value)

  if (baseRef) {
    try {
      const baseEntries = loadCopyBaselineAtRef(root, baseRef)
      if (baseEntries) {
        const baseSet = new Set(baseEntries)
        for (const id of baseline) {
          if (!baseSet.has(id)) {
            problems.push(`${COPY_BASELINE_PATH}: cannot add ${id}; C-11 baseline is shrink-only relative to ${baseRef}`)
          }
        }
      }
    } catch (error) {
      problems.push(error.message)
    }
  }

  if (writeBaseline) {
    if (problems.length) {
      console.error(`Copy check refusing --write-baseline due to ${problems.length} problem(s)\n`)
      for (const problem of problems) console.error(`- ${problem}`)
      process.exit(1)
    }
    const nextC11 = buildShrunkCopyBaseline(labelHits, baseline)
    writeFileSync(baselineFile, `${JSON.stringify({ c11: nextC11 }, null, 2)}\n`, 'utf8')
    console.log(`Copy check: wrote ${nextC11.length} C-11 baseline entries to ${COPY_BASELINE_PATH}`)
    process.exit(0)
  }

  if (strictRatchet) {
    for (const id of stale) problems.push(`${COPY_BASELINE_PATH}: stale C-11 baseline entry is fixed (${id}); remove via --write-baseline`)
  } else if (stale.length > 0) {
    for (const id of stale) console.log(`C-11 baseline entry is fixed; delete it from ${COPY_BASELINE_PATH}: ${id}`)
  }

  if (problems.length) {
    console.error(`Copy check failed: ${problems.length} string(s)\n`)
    for (const problem of problems) console.error(`- ${problem}`)
    process.exit(1)
  }
  const ratchetableNote = !strictRatchet && stale.length > 0 ? ` (${stale.length} ratchetable via --write-baseline)` : ''
  console.log(`Copy check passed: labels without 「请」, no retry text beside retry buttons, no colloquial or apologetic copy, Agent for the worker, no greeting titles or exclamation marks, no bare 「使用工具」, no new full stops or parenthetical notes in labels (C-11).${ratchetableNote}`)
}
