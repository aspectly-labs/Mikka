import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { findCopyProblems, labelShapeProblems } from './check-copy.mjs'

const rules = (key, value) => labelShapeProblems(key, value).map(problem => problem.rule)

test('C-11: a label, button, tab or title ends without a full stop', () => {
  assert.deepEqual(rules('Settings.saveButton', '保存。'), ['C-11-period'])
  assert.deepEqual(rules('ConversationDirectory.emptyTitle', 'No threads yet.'), ['C-11-period'])
  assert.deepEqual(rules('Settings.saveButton', '保存'), [])
  assert.deepEqual(rules('Shell.loadingTitle', 'Loading...'), [], 'an ellipsis is not a full stop')
  assert.deepEqual(rules('Shell.status.label', '{count, plural, one {# item.} other {# items.}}'), [], 'ICU branches are not literal text')
})

test('C-11: a label has no parenthetical note, except the optional-field mark', () => {
  assert.deepEqual(rules('Settings.modelLabel', '模型（用于新线程）'), ['C-11-paren'])
  assert.deepEqual(rules('Models.recommendedTitle', 'Claude Sonnet (recommended)'), ['C-11-paren'])
  assert.deepEqual(rules('Invite.skippedTitle', '{count} address(es) were not invited'), ['C-11-paren'])
  assert.deepEqual(rules('Issue.copyTitle', '{title}（副本）'), ['C-11-paren'], 'literal text around an argument still counts')
  assert.deepEqual(rules('Devices.baseBranchLabel', '基准分支（选填）'), [])
  assert.deepEqual(rules('Devices.baseBranchLabel', 'Base branch (optional)'), [])
  assert.deepEqual(rules('Devices.localPathLabel', '本地路径（可选）'), [])
  assert.deepEqual(rules('Thread.renameLabel', '重命名 {name}'), [])
})

test('C-11 applies to labels only; tooltips, placeholders and body text may be sentences', () => {
  assert.deepEqual(rules('Settings.modelTooltip', '用于新线程（可在设置里修改）。'), [])
  assert.deepEqual(rules('Settings.urlPlaceholder', '输入网址（例如 example.com）'), [])
  assert.deepEqual(rules('Settings.description', '模型用于新线程。'), [])
})

test('check-copy enforces strict zero C-11 violations without a baseline file', t => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const scriptPath = fileURLToPath(new URL('./check-copy.mjs', import.meta.url))
  assert.equal(existsSync(join(repoRoot, 'scripts/check-copy-baseline.json')), false, 'scripts/check-copy-baseline.json must stay deleted once burned down to zero')

  const root = mkdtempSync(join(tmpdir(), 'mikka-check-copy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'messages'), { recursive: true })
  copyFileSync(join(repoRoot, 'messages/zh-CN.json'), join(root, 'messages/zh-CN.json'))
  copyFileSync(join(repoRoot, 'messages/en.json'), join(root, 'messages/en.json'))

  const run = () => spawnSync(process.execPath, [scriptPath], { cwd: root, encoding: 'utf8' })

  const clean = run()
  assert.equal(clean.status, 0, clean.stderr)

  // Adding any C-11 parenthetical note fails immediately at strict zero.
  const en = JSON.parse(readFileSync(join(root, 'messages/en.json'), 'utf8'))
  en.Artifact.frameTitle = 'Artifact preview (extra note)'
  writeFileSync(join(root, 'messages/en.json'), `${JSON.stringify(en, null, 2)}\n`, 'utf8')
  const regressed = run()
  assert.equal(regressed.status, 1)
  assert.match(regressed.stderr, /Artifact\.frameTitle/)
})

test('findCopyProblems catches Artifact leaks, half-EN review/crew, colloquialisms, API leaks, vague buttons/errors, and typography drift', () => {
  const zhBad = new Map([
    ['Errors.artifactNotFound', '找不到这个成果。'],
    ['IssueThreads.executionIdentity.outputOwner', '产物归属'],
    ['SettingsRegistry.artifactShareVisibility.keywords', '产物|分享|可见'],
    ['Automations.githubEvent.review_submitted', '提交 review'],
    ['RightColumn.menu.crew', 'Crew'],
    ['Automations.editor.linear.teamsError', 'Linear 团队没加载出来'],
    ['MobileCore.review.tooLarge', '改动太大，没法在手机上显示'],
    ['Settings.appearance.unavailable', '这项还没有接口'],
    ['Onboarding.confirm', '确定'],
    ['IssueThreads.tool.search', '"{target}"'],
    ['HostedThread.steps.search', '已搜索“{target}”'],
    ['Settings.agentProfiles.rolesPlaceholder', '前端, 审阅, 排障'],
    ['FactoryFlow.blocked', '阻塞: {reason}'],
    ['Devices.connect.hostPlaceholder', 'ssh 主机、主机名或 IP[:端口]'],
    ['HostedSettings.models.fiveHourUsed', '5小时已用'],
    ['Settings.apiKeys.models', '模型（可选）'],
    ['Common.optional', '可选'],
  ])
  const zhHits = findCopyProblems(zhBad, 'zh')
  assert.deepEqual(
    zhHits.map(hit => hit.key),
    [
      'Errors.artifactNotFound',
      'IssueThreads.executionIdentity.outputOwner',
      'Automations.githubEvent.review_submitted',
      'RightColumn.menu.crew',
      'Automations.editor.linear.teamsError',
      'MobileCore.review.tooLarge',
      'Settings.appearance.unavailable',
      'Onboarding.confirm',
      'IssueThreads.tool.search',
      'HostedThread.steps.search',
      'Settings.agentProfiles.rolesPlaceholder',
      'FactoryFlow.blocked',
      'HostedSettings.models.fiveHourUsed',
      'Settings.apiKeys.models',
    ],
  )

  const enBad = new Map([
    ['Settings.appearance.unavailable', 'No API for this yet'],
    ['IssueDetail.operationFailed', 'Something went wrong. Please try again.'],
    ['IssueDetail.dialog.deleting', 'Deleting...'],
    ['IssueDetail.dialog.saving', 'Saving…'],
  ])
  const enHits = findCopyProblems(enBad, 'en')
  assert.deepEqual(
    enHits.map(hit => hit.key),
    [
      'Settings.appearance.unavailable',
      'IssueDetail.operationFailed',
      'IssueDetail.dialog.deleting',
    ],
  )
})
