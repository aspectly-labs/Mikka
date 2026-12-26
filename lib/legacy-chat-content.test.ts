import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extractLegacyOpenUIText } from './legacy-chat-content'

const WELCOME = `root = Stack([TextContent("你好，Alex！我是你的 Coordinator。"), BeQuestions("我可以帮你管理任务和日程。", [{id:"start", title:"想先从哪里开始？", options:[{value:"a", label:"整理收件箱"}, {value:"b", label:"看看今天的日程"}], allowCustom:true}])])`

test('extractLegacyOpenUIText returns null for ordinary Markdown and code blocks mentioning root =', () => {
  const markdown = '## Summary\n\nAll checks passed on [[issue:11111111-1111-4111-8111-111111111111]].'
  assert.equal(extractLegacyOpenUIText(markdown), null)
  for (const sample of [
    '```python\nroot = Path(__file__).parent\n```',
    '```python\nroot = Stack()\nroot.push(1)\n```',
    '```python\nroot = Stack([TextContent("not a card")])\n```',
    '```text\nroot = Stack()\nroot.push(1)\n```',
    '```\nroot = Stack()\nroot.push(1)\n```',
    'Set `root = /var/www` in nginx.conf.',
    '```\nroot = 1\n```',
    'Talk about Stack(1) in prose.',
  ]) {
    assert.equal(extractLegacyOpenUIText(sample), null, sample)
  }

  const textFencedCard = '```text\nroot = Stack([TextContent("Your report is ready.")])\n```'
  assert.equal(extractLegacyOpenUIText(textFencedCard), 'Your report is ready.')
})

test('extractLegacyOpenUIText projects historical controls, tabs, accordions, tables, code and ComputerCard safely', () => {
  const archived = `root = Stack([TextContent("Readable saved answer"), BeButton("继续细化", "never execute this prompt", "outline"), ShadcnAccordion([{title:"First section",content:"First saved content"},{title:"Second section",content:"Second saved content"}]), ShadcnTabs([{title:"First tab",children:[TextContent("First pane")]},{title:"Second tab",children:[TextContent("Second pane")] }]), ComputerCard("archived-bot", "archived-run", "Saved computer task", "approval", "Saved bot", "Saved thread")])`
  const text = extractLegacyOpenUIText(archived) ?? ''
  for (const expected of ['Readable saved answer', 'First saved content', 'Second saved content', 'First pane', 'Second pane', '继续细化', 'Saved computer task', 'Saved thread']) {
    assert.ok(text.includes(expected), expected)
  }
  assert.doesNotMatch(text, /never execute|archived-bot|archived-run|root =|Stack\(/)

  const rawCard = 'root = Card([TextContent("Saved raw card"), CodeBlock("js", "const savedRaw = true")])'
  const rawText = extractLegacyOpenUIText(rawCard) ?? ''
  assert.match(rawText, /Saved raw card/)
  assert.match(rawText, /const savedRaw = true/)

  const repeated = 'root = Stack([body,body,BeCodeBlock("const saved = true", "js"),ShadcnTable(["Name","Value"],[["saved","42"]]),TaskChip("11111111-1111-4111-8111-111111111111"),RunChip("22222222-2222-4222-8222-222222222222")])\nbody = TextContent("Repeated saved text")'
  const repText = extractLegacyOpenUIText(repeated) ?? ''
  assert.equal(repText.split('Repeated saved text').length - 1, 2)
  assert.match(repText, /\[\[issue:11111111-1111-4111-8111-111111111111\]\]/)
  assert.match(repText, /\[\[run:22222222-2222-4222-8222-222222222222\]\]/)
})

test('malformed or unknown historical root components fail closed without throwing', () => {
  assert.equal(extractLegacyOpenUIText('root = MissingComponent("<script>execute()</script>")'), null)
  assert.equal(extractLegacyOpenUIText('root = Stack([a])\na = Stack([b])\nb = Stack([a])'), '')
})

test('extractLegacyOpenUIText preserves prose, inline citations, fenced programs and chart omission', () => {
  assert.equal(
    extractLegacyOpenUIText(WELCOME),
    '你好，Alex！我是你的 Coordinator。\n想先从哪里开始？\n- 整理收件箱\n- 看看今天的日程',
  )
  assert.equal(
    extractLegacyOpenUIText(`\`\`\`openui\n${WELCOME}\n\`\`\``),
    '你好，Alex！我是你的 Coordinator。\n想先从哪里开始？\n- 整理收件箱\n- 看看今天的日程',
  )
  assert.equal(
    extractLegacyOpenUIText('先看重点：\nroot = InlineText(["处理 ", TaskChip("6f1c2c4e-0d7a-4c1b-9a43-2b6c1f3e9a10"), " 见 ", SourceChip("https://example.com/pr/1", "PR #1")])'),
    '先看重点：\n处理 [[issue:6f1c2c4e-0d7a-4c1b-9a43-2b6c1f3e9a10]] 见 [PR #1](https://example.com/pr/1)',
  )
  assert.equal(
    extractLegacyOpenUIText('root = Stack([chart])\nchart = BarChart(["周一", "周二"], [{name: "量", values: [4, 9]}])', { omitCharts: true }),
    '',
  )
  assert.equal(
    extractLegacyOpenUIText('Stack([TextContent("没写 root 也是历史卡片")])'),
    '没写 root 也是历史卡片',
  )
})

test('saved forms, EditableTable select columns, and BeQuestions project cleanly without leaking action payloads', () => {
  const tableWithSelect = `root = Stack([Form("status-board", Buttons([Button("Save", Action([@ToAssistant("Save status")]), "primary")]), [FormControl("Release status", EditableTable("status", [{type: "text", key: "task", header: "Task"}, {type: "select", key: "status", header: "Status", options: [{value: "in_progress", label: "In progress"}, {value: "done", label: "Done"}]}], [{id: "1", values: ["Webhook replay", "in_progress"]}, {id: "2", values: ["Legacy row", "custom_raw"]}]))])])`
  const tableText = extractLegacyOpenUIText(tableWithSelect) ?? ''
  assert.ok(tableText.includes('Webhook replay'))
  assert.ok(tableText.includes('In progress'))
  assert.ok(tableText.includes('custom_raw'))
  assert.doesNotMatch(tableText, /in_progress|@ToAssistant|Save status/)

  const savedQuestions = `root = Stack([intro, questions])
intro = TextContent("Two blockers left.")
questions = BeQuestions("v2.4 release", [{id: "ios", title: "Should iOS wait?", description: "Affects the Friday mobile cut.", options: [{value: "wait", label: "Wait and ship together", description: "Could slip to next Tuesday"}, {value: "web-first", label: "Web first, iOS next week"}]}])`
  const questionText = extractLegacyOpenUIText(savedQuestions) ?? ''
  assert.ok(questionText.includes('Should iOS wait?'))
  assert.ok(questionText.includes('Affects the Friday mobile cut.'))
  assert.ok(questionText.includes('- Wait and ship together — Could slip to next Tuesday'))
  assert.ok(questionText.includes('- Web first, iOS next week'))
  assert.doesNotMatch(questionText, /web-first|v2\.4 release|root =/)
})

test('unknown nested components matching Object.prototype keys never throw during render', () => {
  assert.equal(extractLegacyOpenUIText('root = Stack([toString("hello")])'), '')
  for (const name of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
    const sample = `root = Stack([${name}("Visible fallback text")])`
    assert.equal(extractLegacyOpenUIText(sample), 'Visible fallback text', name)
  }
})

