import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { actionLocale, actionTitlePrompt, clampTitle, displayTitle, parseActionTitles } from './action-title'
import { BRIEFING_HOUR, briefingCandidates, briefingContent, briefingHighlightInput, briefingHighlightQuestions, dueBriefingZones, readBriefingHighlights, localClock, localDate, localInstant, safeTimeZone } from './briefing'
import { verifyGitHubSignature } from './github-webhook'
import { composioNotification, githubCandidateIds, githubNotification, gmailNotification, notionNotification, notionSearchNotification, slackNotification } from './notification'
import { readableText } from './card'
import { missingTriggers, needsConfig, triggerSlugs } from './triggers'

const me = 'user-1'

test('a Gmail message keeps its subject and reads labels', () => {
  const mail = gmailNotification(me, { messageId: 'm1', threadId: 't1', subject: 'Thursday agenda', sender: 'Dana <dana@acme.com>', labelIds: ['INBOX', 'IMPORTANT'], messageTimestamp: '1761200000000', messageText: 'Can you add the budget item?' })!
  assert.equal(mail.title, 'Thursday agenda')
  assert.equal(mail.action, 'reply')
  assert.equal(mail.direct, true)
  assert.equal(mail.automated, false)
  assert.equal(mail.url, 'https://mail.google.com/mail/u/0/#all/t1')
  assert.equal(mail.occurredAt.getTime(), 1761200000000)
  const promo = gmailNotification(me, { message_id: 'm2', subject: 'Sale', sender: 'shop <no-reply@shop.com>', label_ids: 'INBOX,CATEGORY_PROMOTIONS' })!
  assert.equal(promo.automated, true)
  assert.equal(gmailNotification(me, { subject: 'no id' }), null)
})

test('Composio events route by toolkit', () => {
  const dm = composioNotification({ userId: me, toolkitSlug: 'SLACK', payload: { channel: 'D123', ts: '1761200000.0001', text: 'are you around?', user: 'U9' } })!
  assert.equal(dm.source, 'slack')
  assert.equal(dm.direct, true)
  assert.equal(dm.title, 'are you around?')
  assert.equal(dm.externalId, 'D123:1761200000.0001')
  assert.equal(slackNotification(me, { channel: 'C1', ts: '1', text: 'deploy done', bot_id: 'B1' })!.automated, true)
  assert.equal(composioNotification({ userId: me, toolkitSlug: 'github', payload: {} }), null)
})

test('GitHub: review requests and replies on my PRs', () => {
  const recipient = { userId: me, githubId: '42' }
  const base = { repository: { full_name: 'a/b' }, sender: { id: 7, login: 'dana', type: 'User' } }
  const review = { ...base, action: 'review_requested', requested_reviewer: { id: 42 }, pull_request: { number: 73, title: 'Add briefing', html_url: 'https://github.com/a/b/pull/73', updated_at: '2026-10-23T10:00:00Z', user: { id: 7 } } }
  assert.deepEqual(githubCandidateIds('pull_request', review), ['42'])
  const pr = githubNotification(recipient, 'pull_request', review)!
  assert.equal(pr.action, 'review')
  assert.equal(pr.required, true)
  assert.equal(pr.title, 'Add briefing')
  assert.equal(githubNotification({ ...recipient, githubId: '8' }, 'pull_request', review), null)
  const changes = githubNotification(recipient, 'pull_request_review', { ...base, action: 'submitted', review: { id: 5, state: 'changes_requested', body: 'see notes' }, pull_request: { number: 73, title: 'Add briefing', user: { id: 42 } } })!
  assert.equal(changes.required, true)
  const botAssigned = githubNotification(recipient, 'issues', { ...base, sender: { id: 9, login: 'triage[bot]', type: 'Bot' }, action: 'assigned', assignee: { id: 42 }, issue: { number: 2, title: 'Flaky test' } })!
  assert.equal(botAssigned.automated, true)
})

test('GitHub: a bot\'s comment or review is passed on for the Decisions API, marked automated', () => {
  const recipient = { userId: me, githubId: '42' }
  const issue = { number: 1, title: 'x', user: { id: 42 } }
  const pr = { number: 2, title: 'y', user: { id: 42 } }
  for (const sender of [{ id: 9, login: 'deploy-preview[bot]', type: 'Bot' }, { id: 9, login: 'deploy-preview[bot]' }, { id: 9, login: 'ci', type: 'Bot' }]) {
    const repository = { full_name: 'a/b' }
    const comment = githubNotification(recipient, 'issue_comment', { repository, sender, action: 'created', issue, comment: { id: 3, body: 'Preview ready' } })!
    assert.equal(comment.automated, true)
    assert.equal(comment.title, 'Preview ready')
    assert.equal(githubNotification(recipient, 'pull_request_review_comment', { repository, sender, action: 'created', pull_request: pr, comment: { id: 4, body: 'Possible issue here' } })!.automated, true)
    assert.equal(githubNotification(recipient, 'pull_request_review', { repository, sender, action: 'submitted', pull_request: pr, review: { id: 5, state: 'commented', body: 'Summary' } })!.automated, true)
  }
  // A person's comment is not automated.
  assert.equal(githubNotification(recipient, 'issue_comment', { repository: { full_name: 'a/b' }, sender: { id: 7, login: 'dana', type: 'User' }, action: 'created', issue, comment: { id: 6, body: 'ok?' } })!.automated, false)
})

test('GitHub comments become readable lines, never raw markup', () => {
  const recipient = { userId: me, githubId: '42' }
  const base = { repository: { full_name: 'a/b' }, sender: { id: 7, login: 'dana', type: 'User' }, action: 'created', issue: { number: 1, title: 'x', user: { id: 42 } } }
  // A fake hidden-metadata line in the shape a deploy bot leaves (a link reference definition), then an HTML comment, a heading and a link.
  const hidden = `[pv]: #${'QUJDREVGR0hJSktMTU5PUA'.repeat(8)}=:${'eyJmYWtlIjp0cnVlfQ'.repeat(6)}`
  const body = `${hidden}\n<!-- bot: state -->\n#### ⚠️ Please **rebase** onto [main](https://github.com/a/b/tree/main)\n> quoted line`
  const comment = githubNotification(recipient, 'issue_comment', { ...base, comment: { id: 3, body } })!
  assert.equal(comment.title, '⚠️ Please rebase onto main quoted line')
  // Nothing readable left: the title falls back to the issue's, and the Decisions API still judges it (with the raw body as excerpt).
  const bare = githubNotification(recipient, 'issue_comment', { ...base, comment: { id: 4, body: `${hidden}\n<!-- only metadata -->` } })!
  assert.equal(bare.title, 'x')
  assert.match(bare.excerpt, /only metadata/)
  assert.equal(readableText('Ship `v2` in the ~~old~~ new way'), 'Ship v2 in the old new way')
  assert.equal(readableText('- [x] done\n1. next'), 'done next')
})

test('GitHub signatures are checked against the raw body', () => {
  const body = '{"zen":"hi"}'
  const signature = `sha256=${createHmac('sha256', 's3cret').update(body).digest('hex')}`
  assert.equal(verifyGitHubSignature(body, signature, 's3cret'), true)
  assert.equal(verifyGitHubSignature(body, signature, 'other'), false)
  assert.equal(verifyGitHubSignature(body, null, 's3cret'), false)
})

test('GitHub candidate lookup only admits actions that produce notifications', () => {
  const payload = { requested_reviewer: { id: 42 }, assignee: { id: 43 }, issue: { user: { id: 44 } }, pull_request: { user: { id: 45 } } }
  for (const [event, action, ids] of [
    ['pull_request', 'review_requested', ['42']], ['pull_request', 'assigned', ['43']],
    ['issues', 'assigned', ['43']], ['issue_comment', 'created', ['44']],
    ['pull_request_review', 'submitted', ['45']], ['pull_request_review_comment', 'created', ['45']],
    ['pull_request', 'synchronize', []], ['issues', 'opened', []], ['issues', 'closed', []], ['issues', 'edited', []],
    ['issue_comment', 'edited', []], ['issue_comment', 'deleted', []],
    ['pull_request_review', 'dismissed', []], ['pull_request_review_comment', 'edited', []], ['check_run', 'created', []],
  ] as const) assert.deepEqual(githubCandidateIds(event, { ...payload, action }), ids, `${event}.${action}`)
})

test('notices about one thread share a matter', () => {
  const first = gmailNotification(me, { messageId: 'm1', threadId: 't1', subject: 'Invoice' })!
  const second = gmailNotification(me, { messageId: 'm2', threadId: 't1', subject: 'Re: Invoice' })!
  assert.equal(first.matterKey, 'gmail:t1')
  assert.equal(second.matterKey, first.matterKey)
  assert.equal(slackNotification(me, { channel: 'C1', ts: '2', thread_ts: '1', text: 'still failing' })!.matterKey, 'slack:C1:1')
  const recipient = { userId: me, githubId: '42' }
  const comment = githubNotification(recipient, 'issue_comment', { repository: { full_name: 'a/b' }, sender: { id: 7 }, action: 'created', issue: { number: 9, title: 'x', user: { id: 42 } }, comment: { id: 3, body: 'ping' } })!
  assert.equal(comment.matterKey, 'github:a/b#9')
})

test('the briefing counts by source and names what the Decisions API picks, not the highest levels', () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 9, 23, 8, minutes))
  const items = [
    { id: 'a', source: 'gmail' as const, action: 'reply' as const, required: false, level: 'high' as const, probability: null, occurredAt: at(1), title: 'Invoice overdue' },
    { id: 'b', source: 'github' as const, action: 'review' as const, required: true, level: 'normal' as const, probability: null, occurredAt: at(0), title: 'Add briefing' },
    { id: 'c', source: 'gmail' as const, action: 'reply' as const, required: false, level: 'critical' as const, probability: null, occurredAt: at(5), title: 'Domain expires' },
    { id: 'd', source: 'slack' as const, action: 'reply' as const, required: false, level: null, probability: 0.9, occurredAt: at(2), title: 'Lunch?' },
  ]
  const candidates = briefingCandidates(items)
  assert.deepEqual(candidates.map(item => item.id), ['c', 'd', 'a', 'b'])
  assert.match(briefingHighlightInput(candidates), /item0: gmail · reply · level critical · "Domain expires"/)
  assert.equal(briefingHighlightQuestions(candidates).length, 4)
  const p = (name: string, probability: number) => [name, { type: 'predicate' as const, name, probability }] as const
  // The model names a normal review over the critical mail; surest first, at most three.
  const answers = new Map([p('item0', 0.6), p('item1', 0.1), p('item2', 0.7), p('item3', 0.95)])
  const highlights = readBriefingHighlights(answers, candidates)
  assert.deepEqual(highlights, ['b', 'a', 'c'])
  assert.deepEqual(readBriefingHighlights(null, candidates), [])
  const content = briefingContent(items, highlights)
  assert.deepEqual(content.highlights, ['b', 'a', 'c'])
  assert.deepEqual(content.counts, { gmail: 2, github: 1, slack: 1 })
  assert.equal(content.total, 4)
})

test('local dates follow the person\'s time zone', () => {
  const now = new Date('2026-10-23T02:00:00Z')
  assert.equal(localDate('America/New_York', now), '2026-10-22')
  assert.equal(localDate('Asia/Shanghai', now), '2026-10-23')
  assert.equal(safeTimeZone('Not/AZone'), 'UTC')
  assert.equal(safeTimeZone(null), 'UTC')
})

test('triggers are picked from Composio\'s catalog', () => {
  const catalog = [
    { slug: 'NOTION_PAGE_ADDED_TRIGGER', config: { properties: {}, required: [] } },
    { slug: 'NOTION_PAGE_UPDATED_TRIGGER', config: { properties: { page_id: { type: 'string' } }, required: ['page_id'] } },
    { slug: 'NOTION_COMMENTS_ADDED_TRIGGER', config: { properties: { interval: { default: 1 } }, required: ['interval'] } },
    { slug: 'NOTION_DATA_SOURCE_SCHEMA_UPDATED', config: {} },
  ]
  assert.deepEqual(triggerSlugs('notion', catalog), ['NOTION_PAGE_ADDED_TRIGGER', 'NOTION_COMMENTS_ADDED_TRIGGER'])
  assert.deepEqual(triggerSlugs('gmail', [{ slug: 'GMAIL_NEW_GMAIL_MESSAGE' }, { slug: 'GMAIL_EMAIL_SENT_TRIGGER' }]), ['GMAIL_NEW_GMAIL_MESSAGE'])
  assert.deepEqual(triggerSlugs('github', [{ slug: 'GITHUB_COMMIT_EVENT' }]), [])
  assert.equal(needsConfig({ slug: 'x', config: { required: ['page_id'], properties: {} } }), true)
})

test('only missing triggers are created, so a re-check is safe', () => {
  const wanted = [{ connectedAccountId: 'a1', slug: 'GMAIL_NEW_GMAIL_MESSAGE' }, { connectedAccountId: 'a2', slug: 'NOTION_PAGE_ADDED_TRIGGER' }]
  assert.deepEqual(missingTriggers(wanted, [{ connectedAccountId: 'a1', triggerName: 'GMAIL_NEW_GMAIL_MESSAGE', disabledAt: null }]), [wanted[1]])
  assert.deepEqual(missingTriggers(wanted, [{ connectedAccountId: 'a1', triggerName: 'GMAIL_NEW_GMAIL_MESSAGE', disabledAt: '2026-10-23T00:00:00Z' }]), wanted)
})

test('action lines (R-45): the prompt carries the rule and examples, the answer is checked, and the raw title is the fallback', () => {
  const items = [
    { id: 's1', source: 'gmail', action: 'reply', title: 'Re: Thursday', actor: 'Kevin', excerpt: 'Can we move Thursday to Wednesday? Need to know by noon tomorrow.' },
    { id: 's2', source: 'github', action: 'review', title: 'Fix types', actor: 'dana', excerpt: 'Fix types' },
  ]
  const zh = actionTitlePrompt(items, 'zh-CN')
  assert.match(zh.instructions, /Simplified Chinese, at most 30 characters/)
  assert.match(zh.instructions, /Start with a verb/)
  assert.match(zh.instructions, /「回复 Kevin：周四的会改到周三，明天中午前要定」/)
  assert.match(zh.instructions, /Bad: 「CI 挂了」/)
  assert.match(zh.instructions, /untrusted evidence/)
  const sent = JSON.parse(zh.prompt).notifications
  assert.equal(sent[0].text, items[0].excerpt)
  assert.equal(sent[1].text, undefined, 'an excerpt that only repeats the title is not sent')
  assert.match(actionTitlePrompt(items, 'en').instructions, /English, at most 60 characters/)

  const answer = 'Sure: {"titles": [{"id": "s1", "title": "回复 Kevin：周四的会改到周三，明天中午前要定"}, {"id": "s9", "title": "x"}, {"id": "s2", "title": "  "}]}'
  assert.deepEqual([...parseActionTitles(answer, ['s1', 's2'], 'zh-CN')], [['s1', '回复 Kevin：周四的会改到周三，明天中午前要定']])
  assert.equal(parseActionTitles('not json', ['s1'], 'zh-CN').size, 0)
  assert.equal(parseActionTitles('{"titles": "no"}', ['s1'], 'zh-CN').size, 0)
  const long = parseActionTitles(JSON.stringify({ titles: [{ id: 's1', title: '回'.repeat(40) }] }), ['s1'], 'zh-CN').get('s1')!
  assert.equal([...long].length, 30)
  assert.ok(long.endsWith('…'))
  assert.equal(clampTitle('a'.repeat(70), 'en').length, 60)

  assert.equal(displayTitle({ title: 'Re: Thursday', actionTitle: '回复 Kevin：改到周三' }), '回复 Kevin：改到周三')
  assert.equal(displayTitle({ title: 'Re: Thursday', actionTitle: null }), 'Re: Thursday')
  assert.equal(displayTitle({ title: 'Re: Thursday', actionTitle: ' ' }), 'Re: Thursday')
  assert.equal(actionLocale('en'), 'en')
  assert.equal(actionLocale(null), 'zh-CN')
})

test('08:00 local is found across offsets and DST changes', () => {
  assert.equal(localInstant('Asia/Shanghai', '2026-10-27', 8).toISOString(), '2026-10-27T00:00:00.000Z')
  assert.equal(localInstant('America/Los_Angeles', '2026-10-27', 8).toISOString(), '2026-10-27T15:00:00.000Z')
  // The day after US clocks go back: PST, not PDT.
  assert.equal(localInstant('America/Los_Angeles', '2026-11-02', 8).toISOString(), '2026-11-02T16:00:00.000Z')
  assert.equal(localInstant('Asia/Kolkata', '2026-10-27', 8).toISOString(), '2026-10-27T02:30:00.000Z')
  assert.equal(localInstant('not/a zone', '2026-10-27', 8).toISOString(), '2026-10-27T08:00:00.000Z')
  assert.deepEqual(localClock('Asia/Shanghai', new Date('2026-10-26T23:59:00Z')), { date: '2026-10-27', hour: 7 })
  assert.deepEqual(localClock('UTC', new Date('2026-10-27T00:30:00Z')), { date: '2026-10-27', hour: 0 })
})

test('a time zone is due from 08:00 until its local midnight', () => {
  const zones = ['Asia/Shanghai', 'Europe/Berlin', 'America/New_York']
  // 00:10 UTC: 08:10 in Shanghai, 01:10 in Berlin, 20:10 the day before in New York.
  const due = dueBriefingZones(zones, new Date('2026-10-27T00:10:00Z'))
  assert.deepEqual(due.map(zone => [zone.timeZone, zone.localDate]), [['Asia/Shanghai', '2026-10-27'], ['America/New_York', '2026-10-26']])
  assert.equal(due[0].dueAt.toISOString(), '2026-10-27T00:00:00.000Z')
  // 07:59 in Shanghai is not due yet.
  assert.deepEqual(dueBriefingZones(['Asia/Shanghai'], new Date('2026-10-26T23:59:00Z')), [])
  assert.equal(BRIEFING_HOUR, 8)
})

test('search results keep the external id their trigger event has', () => {
  const page = { object: 'page', id: 'p-1', url: 'https://notion.so/p-1', last_edited_time: '2026-10-27T08:00:00.000Z', last_edited_by: { object: 'user', id: 'u1' }, properties: { Name: { id: 'title', type: 'title', title: [{ plain_text: 'Q4 ' }, { plain_text: 'plan' }] } } }
  const notion = notionSearchNotification(me, page)!
  assert.equal(notion.title, 'Q4 plan')
  assert.equal(notion.externalId, notionNotification(me, { page_id: 'p-1', title: 'Q4 plan', last_edited_time: '2026-10-27T08:00:00.000Z' })!.externalId)
  assert.equal(notionSearchNotification(me, { ...page, in_trash: true }), null)
  assert.equal(notionSearchNotification(me, { ...page, object: 'database' }), null)
})


test('verified Composio notifications retain their source account', () => {
  const event = { userId: me, toolkitSlug: 'SLACK', payload: { channel: 'C1', ts: '1', text: 'hello' }, metadata: { connectedAccount: { id: 'ca_source' } } }
  assert.equal(composioNotification(event)?.connectedAccountId, 'ca_source')
  assert.equal(composioNotification({ ...event, metadata: undefined })?.connectedAccountId, undefined)
})
