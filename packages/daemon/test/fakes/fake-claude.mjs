#!/usr/bin/env node
// Stand-in for the Claude Code CLI the agent SDK starts (`--input-format
// stream-json --output-format stream-json`; the SDK spawns it through
// `spawnClaudeCodeProcess` when the daemon names a binary). Each user
// message is one turn:
//   contains "SUBMIT" -> writes NOTES.md, calls mikka submit via MCP
//   contains "WAIT"   -> answers, then holds the turn until the next message
//   contains "LATE"   -> (sent to a WAIT turn) its result comes out only once
//                        the next turn has handed in, as when the daemon
//                        reads stdout behind the agent
//   contains "HANG"   -> never finishes (cancel tests)
//   contains "MODEL"  -> reports the model `--model` named, so a test can
//                        prove the assignment's model reached the CLI
//   anything else     -> echoes it and ends the turn
// `--resume gone-...` stands for a session the store does not have: the
// CLI exits with an error before any output, as the real one does.
//
// The SDK also writes its control requests (`initialize`, …) on the same
// stdin, and names flags as `--flag=value`; both are handled here.
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"

import { callMcpTool } from "./mcp-call.mjs"


const argv = process.argv.slice(2)
const flag = (name) => {
  const inline = argv.find((arg) => arg.startsWith(`${name}=`))
  if (inline) return inline.slice(name.length + 1)
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}
const sessionId = flag("--session-id") ?? flag("--resume")
const enforceHistory = process.env.FAKE_CLAUDE_ENFORCE_HISTORY === "1"
const historyFile = enforceHistory && process.env.CLAUDE_CONFIG_DIR
  ? join(process.env.CLAUDE_CONFIG_DIR, "projects", `${sessionId}.jsonl`)
  : null
if (flag("--resume")?.startsWith("gone-") || (flag("--resume") && historyFile && !existsSync(historyFile))) {
  process.stderr.write(`No conversation found with session ID: ${sessionId}\n`)
  process.exit(1)
}
if (historyFile && !flag("--resume")) {
  mkdirSync(dirname(historyFile), { recursive: true })
  writeFileSync(historyFile, `${JSON.stringify({ type: "session_start", sessionId, pid: process.pid })}\n`)
}
const mcpServers = JSON.parse(flag("--mcp-config") ?? '{"mcpServers":{}}').mcpServers
const mcp = mcpServers.mikka
const sdkReplies = new Map()
let sdkId = 0
let sdkInitialization
const sdkCall = (method, params, server_name = 'mikka_mailbox') => new Promise(resolve => {
  const request_id = `mailbox-${++sdkId}`
  sdkReplies.set(request_id, resolve)
  out({ type: 'control_request', request_id, request: { subtype: 'mcp_message', server_name, message: { jsonrpc: '2.0', ...(method !== 'notifications/initialized' ? { id: sdkId } : {}), method, params } } })
})
const out = (event) =>
  process.stdout.write(
    `${JSON.stringify({ session_id: sessionId, ...event })}\n`
  )
let n = 0
let providerPrompts = 0
const text = (value) =>
  out({
    type: "assistant",
    message: { id: `msg_${++n}`, content: [{ type: "text", text: value }] },
  })
const result = () =>
  out({
    type: "result",
    subtype: "success",
    is_error: false,
    total_cost_usd: 0.01,
    usage: { input_tokens: 10, output_tokens: 5 },
  })

out({ type: "system", subtype: "init", cwd: process.cwd(), claude_code_version: process.env.FAKE_CLAUDE_NATIVE_VERSION ?? "2.1.305",
  permissionMode: flag("--permission-mode"), ...(flag("--model") === "delayed-requested" ? {} : { model: "observed:root-model" }) })
if (flag("--resume")) text(`resumed ${sessionId}`)

let release = null
let handedIn = null
let afterHandIn = null
let awaitingSigterm = false
let sigtermDeadline
const lines = createInterface({ input: process.stdin })
lines.on("line", async (line) => {
  const frame = JSON.parse(line)
  if (frame.type === 'control_request') {
    if (frame.request?.subtype === 'initialize') sdkInitialization = frame.request
    if (frame.request?.subtype === 'mcp_status') {
      const configured = process.env.FAKE_CLAUDE_MCP_STATUS ? JSON.parse(process.env.FAKE_CLAUDE_MCP_STATUS) : []
      out({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { mcpServers: configured } } })
      return
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { commands: [], agents: [], output_style: 'default' } } })
    return
  }
  if (frame.type === 'control_response') { const callback = sdkReplies.get(frame.response.request_id); if (callback) { sdkReplies.delete(frame.response.request_id); callback(frame.response.subtype === 'error' ? { error: { message: 'SDK server unavailable' } } : frame.response.response?.mcp_response ?? frame.response.response) }; return }
  // A control request (the SDK's initialize, or its shutdown) carries no
  // user text; only the prompt lines are turns.
  const asked = JSON.parse(line)?.message?.content?.[0]?.text
  if (typeof asked !== "string") return
  const message = asked
  if (historyFile) appendFileSync(historyFile, `${JSON.stringify({ type: "turn", message, pid: process.pid })}\n`)
  if (message.startsWith("STRESS_GATEWAY")) {
    const key = process.env.ANTHROPIC_API_KEY ?? ""
    const baseUrl = process.env.ANTHROPIC_BASE_URL ?? ""
    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({ message }),
    })
    if (!res.ok) throw new Error(`gateway returned ${res.status}`)
    const ghFile = process.env.GH_CONFIG_DIR ? join(process.env.GH_CONFIG_DIR, "fixture") : ""
    const ghFixture = ghFile && existsSync(ghFile) ? readFileSync(ghFile, "utf8") : null
    if (message.includes("SUBMIT")) await callMcpTool(mcp, "submit", { summary: `claude-gateway-${n + 1}` })
    text(JSON.stringify({
      pid: process.pid, status: res.status, baseUrl,
      keySha: createHash("sha256").update(key).digest("hex"), ghFixture,
    }))
    result()
    return
  }
  if (message === 'INSPECT_PLAN_INSTRUCTIONS') {
    text(JSON.stringify({ instructions: sdkInitialization.appendSystemPrompt, plan: sdkInitialization.planModeInstructions,
      permissionMode: flag('--permission-mode'), mikka: Boolean(mcp) }))
    result()
    return
  }
  if (message.startsWith('PLAN_MCP_TEST ')) {
    const spec = JSON.parse(message.slice('PLAN_MCP_TEST '.length))
    const preHooks = sdkInitialization?.hooks?.PreToolUse ?? []
    const hookId = preHooks[0]?.hookCallbackIds?.[0] ?? null
    const decisions = []
    for (const call of spec.calls ?? []) {
      const toolUseId = `plan-mcp-${++sdkId}`
      let hookDecision = null
      if (hookId) {
        hookDecision = await new Promise(resolve => {
          const request_id = `hook-req-${++sdkId}`
          sdkReplies.set(request_id, resolve)
          out({
            type: 'control_request',
            request_id,
            request: {
              subtype: 'hook_callback',
              callback_id: hookId,
              tool_use_id: toolUseId,
              input: {
                session_id: sessionId,
                transcript_path: '',
                cwd: process.cwd(),
                hook_event_name: 'PreToolUse',
                tool_name: call.toolName,
                tool_input: call.input ?? {},
                tool_use_id: toolUseId,
                ...(call.mcpServer ? { mcp_server: call.mcpServer } : {}),
              },
            },
          })
        })
      }
      const canUseDecision = await new Promise(resolve => {
        const request_id = `perm-req-${++sdkId}`
        sdkReplies.set(request_id, resolve)
        out({
          type: 'control_request',
          request_id,
          request: {
            subtype: 'can_use_tool',
            tool_name: call.toolName,
            tool_use_id: toolUseId,
            input: call.input ?? {},
            ...(call.mcpServer ? { mcp_server: call.mcpServer } : {}),
          },
        })
      })
      decisions.push({ toolName: call.toolName, hook: hookDecision, canUse: canUseDecision })
    }
    text(JSON.stringify({
      permissionMode: flag('--permission-mode'),
      strictMcpConfig: argv.includes('--strict-mcp-config'),
      disallowedTools: flag('--disallowedTools') ?? null,
      mcpServerNames: Object.keys(mcpServers).sort((a, b) => a.localeCompare(b)),
      preToolUseMatchers: preHooks.map(h => h.matcher ?? null),
      decisions,
    }))
    result()
    return
  }
  if (message.startsWith('FIXTURE_STRUCTURED_FAILURE')) {
    const diagnostic = JSON.stringify({ error: { code: 'insufficient_quota', message: message.includes("ECHO") ? `Your account has no remaining credit. Request: ${message}; credential: fixture-private-model-key` : "Your account has no remaining credit." } })
    writeFileSync(`${process.env.CLAUDE_CONFIG_DIR}/provider-prompts.json`, JSON.stringify({ prompts: ++providerPrompts }))
    out({ type: 'result', subtype: 'success', is_error: true, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, api_error_status: 429, terminal_reason: 'api_error', result: `API Error: 429 ${diagnostic}` })
    return
  }
  if (message.startsWith('PROVIDER_DIAGNOSTIC ')) {
    const scenario = JSON.parse(message.slice('PROVIDER_DIAGNOSTIC '.length))
    writeFileSync(`${process.env.CLAUDE_CONFIG_DIR}/provider-prompts.json`, JSON.stringify({ prompts: ++providerPrompts }))
    if (scenario.retry) out({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 2, retry_delay_ms: 1, error_status: 503, error: 'server_error' })
    if (scenario.inspectRetries) text(JSON.stringify({ retries: process.env.CLAUDE_CODE_MAX_RETRIES, watchdog: process.env.CLAUDE_CODE_RETRY_WATCHDOG }))
    if (scenario.modelText) text(scenario.modelText)
    if (scenario.toolError) out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'fixture-tool', is_error: true, content: scenario.toolError }] } })
    if (scenario.failure) {
      if (scenario.assistantError) out({ type: 'assistant', error: scenario.assistantError, message: { id: 'provider', content: [{ type: 'text', text: scenario.failure.result ?? 'private provider diagnostic' }] } })
      out({ type: 'result', subtype: 'success', is_error: true, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, ...scenario.failure })
    } else result()
    return
  }
  if (message === 'TOOL_PROGRESS_TEST') {
    const progress = { type: 'tool_progress', tool_use_id: 'ci-watch', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 11, uuid: randomUUID() }
    out({ ...progress, session_id: 'foreign-session' })
    out(progress)
    result()
    return
  }
  if (message === 'CANCEL_QUESTION_TEST') {
    out({ type: 'control_cancel_request', request_id: 'plan-question' })
    // Hold the turn open so only SDK cancellation can release this request.
    return
  }
  if (message.startsWith('PLAN_QUESTION_TEST')) {
    const reply = await new Promise(resolve => {
      sdkReplies.set('plan-question', resolve)
      out({ type: "control_request", request_id: "plan-question", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion",
        tool_use_id: "plan-question-tool", input: { questions: [
          { header: "Target", question: "Which target should the plan use?", multiSelect: false,
            options: [{ label: "Existing target", description: "Keep the current target", preview: "Preview" }, { label: "New target", description: "Use the alternate target" }] },
          { header: "Checks", question: "Which checks?", multiSelect: true,
            options: [{ label: "Unit", description: "Run unit tests" }, { label: "Build", description: "Compile" }] },
        ] } } })
    })
    if (message.endsWith('HOLD')) {
      text(reply.behavior === 'allow' ? 'Received' : 'Denied')
      return
    }
    text(JSON.stringify({ sessionId, permissionMode: flag('--permission-mode'), reply }))
    result()
    return
  }
  const captureApprovals = {
    REQUEST_HELP_APPROVAL_TEST: ['mcp__mikka__request_help', { question: 'Which existing API is specified?' }],
    CAPTURE_SCREENSHOT_APPROVAL_TEST: ['mcp__mikka_computer__capture_screenshot', { title: 'Synthetic evidence' }],
    START_RECORDING_APPROVAL_TEST: ['mcp__mikka_computer__start_screen_recording', { title: 'Synthetic flow', maxSeconds: 5 }],
    STOP_RECORDING_APPROVAL_TEST: ['mcp__mikka_computer__stop_screen_recording', {}],
    SUBMIT_CAPTURE_APPROVAL_TEST: ['mcp__mikka__submit_capture', { title: 'Synthetic local evidence', path: 'evidence.png' }],
  }
  if (['APPROVAL_TEST', 'COMPUTER_APPROVAL_TEST', 'UNKNOWN_COMPUTER_APPROVAL_TEST'].includes(message) || Object.hasOwn(captureApprovals, message)) {
    // Fixed callback fixtures only: these never invoke an MCP computer tool.
    const toolName = captureApprovals[message]?.[0] ?? (message === 'APPROVAL_TEST' ? 'Bash'
      : message === 'COMPUTER_APPROVAL_TEST' ? 'mcp__mikka_computer__click'
      : 'mcp__mikka_computer__arbitrary_tool')
    const input = captureApprovals[message]?.[1] ?? (message === 'APPROVAL_TEST' ? { command: 'synthetic' } : { x: 1, y: 2 })
    const approval = (toolUseId) => new Promise(resolve => {
      const request_id = `approval-${++sdkId}`
      sdkReplies.set(request_id, resolve)
      out({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name: toolName, input, tool_use_id: toolUseId } })
    })
    const toolUseId = `synthetic-approval-${sessionId}`
    const first = await approval(toolUseId)
    const replay = await approval(toolUseId)
    text(JSON.stringify({ first, replay }))
    result()
    return
  }
  if (message === 'PERMISSION_MODE_TEST') {
    const settings = JSON.parse(flag('--settings') ?? '{}')
    text(JSON.stringify({ permissionMode: flag('--permission-mode') ?? null, skipPermissions: argv.includes('--allow-dangerously-skip-permissions') || argv.includes('--dangerously-skip-permissions'), sandbox: settings.sandbox ?? null, permissionPromptTool: flag('--permission-prompt-tool') ?? null }))
    result()
    return
  }
  if (message === 'COMPUTER_CONFIG_TEST') {
    text(JSON.stringify({ computer: mcpServers.mikka_computer ?? null }))
    result()
    return
  }
  if (message.startsWith('MAILBOX_TEST ')) {
    const results = []
    const enabled = mcpServers.mikka_mailbox?.type === 'sdk' || sdkInitialization?.sdkMcpServers?.includes('mikka_mailbox')
    if (enabled) { await sdkCall('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake-cli', version: '1' } }); await sdkCall('notifications/initialized', {}) }
    for (const call of JSON.parse(message.slice('MAILBOX_TEST '.length))) {
      if (enabled && call.name === '__mailbox_catalog') {
        const local = await callMcpTool(mcp, call.name, {})
        const remote = await sdkCall('tools/list', {})
        results.push({ result: { tools: [...local.result.tools, ...remote.result.tools] } })
      } else results.push(enabled ? await sdkCall('tools/call', { name: call.name, arguments: call.arguments ?? {} }, call.foreignContext ? 'another_run_mailbox' : 'mikka_mailbox') : await callMcpTool(mcp, call.name, call.arguments ?? {}))
    }
    text(JSON.stringify({ mailboxResults: results, mcpConfig: mcp, hostControlMailbox: Boolean(enabled) }))
    await callMcpTool(mcp, 'report_blocked', { reason: 'Synthetic mailbox wiring complete; no provider was invoked' })
    result()
    return
  }
  if (release) {
    const done = release
    release = null
    text(`steered: ${message}`)
    if (message.includes("LATE"))
      handedIn = new Promise((resolve) => (afterHandIn = resolve))
    done()
  }
  if (message.includes("HANG")) {
    const exitMarker = message.match(/SIGTERM_EXIT_143:(\S+)/)?.[1]
    if (exitMarker) {
      awaitingSigterm = true
      process.on('SIGTERM', () => {
        clearTimeout(sigtermDeadline)
        writeFileSync(exitMarker, '143\n')
        process.exit(143)
      })
    }
    if (exitMarker) writeFileSync(`${exitMarker}.ready`, 'ready\n')
    text("working forever")
    return
  }
  if (message.includes("WAIT")) {
    text("waiting for you")
    await new Promise((resolve) => (release = resolve))
    await handedIn
    result()
    return
  }
  if (message.includes("SUBMIT")) {
    out({
      type: "assistant",
      message: {
        id: `msg_${++n}`,
        content: [
          {
            type: "tool_use",
            id: "toolu_w",
            name: "Write",
            input: { file_path: "NOTES.md" },
          },
        ],
      },
    })
    writeFileSync("NOTES.md", "notes\n")
    out({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "toolu_w", content: "ok" },
        ],
      },
    })
    await callMcpTool(mcp, "submit", { summary: "Wrote NOTES.md" })
    if (afterHandIn) {
      afterHandIn()
      await new Promise((resolve) => setImmediate(resolve))
    }
    text("handed in")
    result()
    return
  }
  // `TASKS` builds the plan with the newer task tools: TaskCreate (its structured result names the task's id), then TaskUpdate.
  if (message.includes("TASKS")) {
    const call = (id, name, input, content, structured) => {
      out({ type: "assistant", message: { id: `msg_${++n}`, content: [{ type: "tool_use", id, name, input }] } })
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] }, tool_use_result: structured })
    }
    call("toolu_task_1", "TaskCreate", { subject: "Read the brief", description: "Read it" }, "Task #1 created successfully: Read the brief", { task: { id: "1", subject: "Read the brief" } })
    call("toolu_task_2", "TaskCreate", { subject: "Write NOTES.md", description: "Write it" }, "Task #2 created successfully: Write NOTES.md", { task: { id: "2", subject: "Write NOTES.md" } })
    call("toolu_task_3", "TaskUpdate", { taskId: "1", status: "completed" }, "Updated task #1 status", { success: true, taskId: "1", updatedFields: ["status"] })
    call("toolu_task_4", "TaskUpdate", { taskId: "2", status: "in_progress" }, "Updated task #2 status", { success: true, taskId: "2", updatedFields: ["status"] })
    result()
    return
  }
  // `PLAN` writes a to-do list, then revises it, as TodoWrite does.
  if (message.includes("PLAN")) {
    const todo = (id, todos) => {
      out({ type: "assistant", message: { id: `msg_${++n}`, content: [{ type: "tool_use", id, name: "TodoWrite", input: { todos } }] } })
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "Todos have been modified successfully" }] } })
    }
    todo("toolu_plan_1", [{ content: "Read the brief", status: "in_progress", activeForm: "Reading the brief" }, { content: "Write NOTES.md", status: "pending", activeForm: "Writing NOTES.md" }])
    todo("toolu_plan_2", [{ content: "Read the brief", status: "completed", activeForm: "Reading the brief" }, { content: "Write NOTES.md", status: "in_progress", activeForm: "Writing NOTES.md" }])
    result()
    return
  }
  if (message.includes("MODEL")) {
    if (message.includes("DELAYED")) {
      await new Promise(resolve => setTimeout(resolve, 50))
      out({ type: "assistant", parent_tool_use_id: null,
        message: { id: "delayed-root", model: "observed:delayed-model", content: [{ type: "text", text: "root output" }] } })
    }
    text(`model: ${flag("--model") ?? "none"}`)
    if (message.includes("SUBAGENT")) out({ type: "assistant", parent_tool_use_id: "child-tool",
      message: { id: "child-model", model: "observed:subagent-model", content: [{ type: "text", text: "child output" }] } })
    result()
    return
  }
  text(`echo: ${message}`)
  result()
})
lines.on("close", () => {
  // SDK cancellation can close stdin before SIGTERM is handled. Only this
  // explicit signal fixture waits for it; a missing signal still fails boundedly.
  if (awaitingSigterm) {
    sigtermDeadline = setTimeout(() => process.exit(1), 20_000)
    return
  }
  process.exit(0)
})
