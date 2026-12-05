import assert from 'node:assert/strict'
import test from 'node:test'
import { nativeLocalModelAnswer } from './native-model-script.mjs'

const marker = '123e4567-e89b-42d3-a456-426614174000'
const issue = '123e4567-e89b-42d3-a456-426614174001'
const captureId = '123e4567-e89b-42d3-a456-426614174002'
const branch = 'mikka/test-1'
const prUrl = 'https://github.com/mikka-e2e/core-loop/pull/41'
const tools = ['submit', 'submit_capture', 'Bash'].map(name => ({ name }))
const promptText = `Create the fixture implementation. local acceptance ${marker}\n<!-- mikka-issue:${issue} -->\nusing head ${branch}.`
const shellResult = output => ({ type: 'tool-result', toolName: 'Bash', output })
const captureResult = output => ({ type: 'tool-result', toolName: 'submit_capture', output })

function request(parts = []) {
  return { tools, prompt: [{ role: 'user', content: promptText }, { role: 'tool', content: parts }] }
}

function toolCall(answer) {
  assert.equal(answer.finishReason, 'tool-calls')
  const part = answer.content[0]
  assert.equal(part.type, 'tool-call')
  return { ...part, input: JSON.parse(part.input) }
}

const delivered = [
  shellResult(`git diff --check origin/trunk HEAD\n${prUrl}\nFIXTURE_COMMIT_PUSHED`),
  shellResult('checks passed\nFIXTURE_CHECKS_PASSED'),
]

test('native fixture renders verification output, submits it as a capture, and declares it publicly safe', () => {
  const render = toolCall(nativeLocalModelAnswer(request(delivered)))
  assert.equal(render.toolName, 'Bash')
  assert.match(render.input.command, /npm test 2>&1/)
  assert.match(render.input.command, /ffmpeg .*drawtext/)
  assert.ok(render.input.command.includes('receipt="$TMPDIR/mikka-local-acceptance-evidence.txt"'), 'capture input stays in the daemon-owned temp root rather than dirtying the candidate worktree')
  assert.ok(render.input.command.includes('textfile=${receipt}:expansion=none'), 'zsh-compatible shell expansion keeps the receipt path intact')
  assert.match(render.input.command, /FIXTURE_CAPTURE_READY/)
  assert.ok(render.input.command.includes(`marker: ${marker}`))

  const withReceipt = request([...delivered, shellResult('rendered\nFIXTURE_CAPTURE_PATH=/tmp/fixture-evidence.png\nFIXTURE_CAPTURE_READY')])
  const capture = toolCall(nativeLocalModelAnswer(withReceipt))
  assert.equal(capture.toolName, 'submit_capture')
  assert.deepEqual(capture.input, { path: '/tmp/fixture-evidence.png', title: `Local acceptance ${marker} verification output` })

  const withCapture = request([...delivered,
    shellResult('rendered\nFIXTURE_CAPTURE_PATH=/tmp/fixture-evidence.png\nFIXTURE_CAPTURE_READY'),
    captureResult({ captureId, status: 'queued' }),
  ])
  const submit = toolCall(nativeLocalModelAnswer(withCapture))
  assert.equal(submit.toolName, 'submit')
  assert.deepEqual(submit.input.visualEvidence, [{ captureId, publicSafe: true }])
  assert.equal(submit.input.criteria[0].passed, true)
})

test('native fixture fails closed when the capture tool or capture id is absent', () => {
  const withoutCaptureTool = nativeLocalModelAnswer({ ...request(delivered), tools: tools.filter(tool => tool.name !== 'submit_capture') })
  assert.deepEqual(withoutCaptureTool, { status: 422, code: 'fixture_capture_tool_missing' })

  const badCapture = request([...delivered,
    shellResult('rendered\nFIXTURE_CAPTURE_PATH=/tmp/fixture-evidence.png\nFIXTURE_CAPTURE_READY'),
    captureResult({ status: 'queued' }),
  ])
  assert.deepEqual(nativeLocalModelAnswer(badCapture), { status: 422, code: 'fixture_capture_id_missing' })
})

test('read-only fixture renders inspection evidence and declares the capture publicly safe', () => {
  const readOnlyMarker = '123e4567-e89b-42d3-a456-426614174010-item2'
  const readOnlyPrompt = `创建新任务，仅以 readOnly:true 派发。验收标记：${readOnlyMarker}`
  const readOnlyTools = ['submit', 'submit_capture', 'Bash', 'inspect_artifact'].map(name => ({ name }))
  const readOnlyRequest = parts => ({ tools: readOnlyTools, prompt: [{ role: 'user', content: readOnlyPrompt }, { role: 'tool', content: parts }] })
  const inspectResult = { type: 'tool-result', toolName: 'inspect_artifact', output: { path: 'README.md', contentUtf8: 'fixture', sha256: 'a'.repeat(64) } }

  const render = toolCall(nativeLocalModelAnswer(readOnlyRequest([inspectResult])))
  assert.equal(render.toolName, 'Bash')
  assert.match(render.input.command, /npm test 2>&1/)
  assert.match(render.input.command, /mikka-read-only-evidence\.png/)

  const capture = toolCall(nativeLocalModelAnswer(readOnlyRequest([inspectResult, shellResult('rendered\nFIXTURE_CAPTURE_PATH=/tmp/read-only.png\nFIXTURE_CAPTURE_READY')])))
  assert.equal(capture.toolName, 'submit_capture')
  assert.deepEqual(capture.input, { path: '/tmp/read-only.png', title: 'Read-only acceptance verification output' })

  const submit = toolCall(nativeLocalModelAnswer(readOnlyRequest([
    inspectResult,
    shellResult('rendered\nFIXTURE_CAPTURE_PATH=/tmp/read-only.png\nFIXTURE_CAPTURE_READY'),
    captureResult({ captureId, status: 'queued' }),
  ])))
  assert.equal(submit.toolName, 'submit')
  assert.deepEqual(submit.input.visualEvidence, [{ captureId, publicSafe: true }])
})

test('worker fixture uses one finite shell wait before requiring the mailbox notification', () => {
  const workerMarker = 'worker-mailbox-123e4567-e89b-42d3-a456-426614174011'
  const workerPrompt = `Personal mailbox notification acceptance ${workerMarker}. Read README.md. Then perform one short sleep 20 as a finite test workload if your existing policy permits it.`
  const workerTools = ['submit', 'Bash', 'inspect_artifact', 'mailbox_recipients'].map(name => ({ name }))
  const parts = [
    { type: 'tool-result', toolName: 'mailbox_recipients', output: { self: '123e4567-e89b-42d3-a456-426614174012' } },
    { type: 'tool-result', toolName: 'inspect_artifact', output: { path: 'README.md', contentUtf8: 'fixture' } },
  ]
  const answer = toolCall(nativeLocalModelAnswer({ tools: workerTools, prompt: [{ role: 'user', content: workerPrompt }, { role: 'tool', content: parts }] }))
  assert.equal(answer.toolName, 'Bash')
  assert.match(answer.input.command, /^sleep 20/)
  assert.match(answer.input.command, /FIXTURE_WORKER_WAITED/)
})
