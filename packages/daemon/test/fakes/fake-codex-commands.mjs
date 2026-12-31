#!/usr/bin/env node
// Fake Codex app-server fixture for #3333 scripted-model slash-command acceptance tests.
// Records received JSON-RPC calls (skills/list, thread/compact/start, review/start, turn/start)
// and emits contextCompaction & exitedReviewMode items without contacting any live model.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"

const logFile = process.env.FAKE_CODEX_LOG_FILE
const send = value => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`)
const record = entry => {
  if (logFile) appendFileSync(logFile, `${JSON.stringify(entry)}\n`)
}

let turn = 0
let heldGoal
let pauseFailures = Number(process.env.FAKE_CODEX_GOAL_PAUSE_FAILURES ?? 0)
let interruptFailures = Number(process.env.FAKE_CODEX_GOAL_INTERRUPT_FAILURES ?? 0)
const threadId = "codex-cmd-thread-1"
const ask = (id, itemId, isBlocking) => send({
  id, method: 'item/tool/requestUserInput',
  params: { threadId, turnId: `turn-${turn}`, itemId, isBlocking, questions: [{ id: 'what', question: 'What next?', options: null }] },
})
const lines = createInterface({ input: process.stdin })
lines.on("line", line => {
  if (!line.trim()) return
  const { id, method, params, result } = JSON.parse(line)
  if (id === 'rpc-first' && !method && result?.answers.what?.answers[0] === 'First answer') {
    send({ method: 'serverRequest/resolved', params: { threadId, requestId: 42 } })
    ask('rpc-third', 'third', true)
    ask('rpc-fourth', 'fourth', true)
    return
  }
  if (id === 'rpc-third' && !method && result?.answers.what?.answers[0] === 'Third answer') {
    send({ method: 'turn/completed', params: { threadId, turn: { id: `turn-${turn}`, status: 'completed', error: null } } })
    return
  }
  if (id === 'native-question' && !method) {
    record({ id, result })
    const turnId = `turn-${turn}`
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', error: null } } })
    return
  }
  if (!method) return
  record({ method, params, codexHome: process.env.CODEX_HOME })
  if (id === undefined) return

  if (method === "initialize") {
    return send({ id, result: { userAgent: "codex_cli_rs/0.163.0 fake-commands" } })
  }
  if (method === 'collaborationMode/list') {
    return send({ id, result: { data: [{ mode: 'default' }, { mode: 'plan' }] } })
  }
  if (method === "thread/start" || method === "thread/resume") {
    if (method === 'thread/resume' && process.env.FAKE_CODEX_REFUSE_THREAD_RESUME) {
      return send({ id, error: { code: -32000, message: 'Fixture thread resume refused' } })
    }
    const tid = params?.threadId ?? threadId
    let path
    if (process.env.CODEX_HOME) {
      const sessionsDir = join(process.env.CODEX_HOME, "sessions")
      mkdirSync(sessionsDir, { recursive: true })
      path = join(sessionsDir, `${tid}.jsonl`)
      if (method === "thread/start") {
        writeFileSync(
          path,
          `${JSON.stringify({ type: "session_meta", payload: { id: tid, ...(params?.dynamicTools ? { dynamic_tools: params.dynamicTools } : {}) } })}\n`,
        )
      }
    }
    const collaborationMode = method === 'thread/resume' && process.env.FAKE_CODEX_RESUME_PLAN === '1' ? { mode: 'plan' } : { mode: 'default' }
    return send({ id, result: { thread: { id: tid, ...(path ? { path } : {}) }, model: "gpt-5.3-codex", collaborationMode } })
  }
  if (method === "skills/list") {
    const reply = () => send({
      id,
      result: {
        data: [
          {
            cwd: process.cwd(),
            skills: [
              { name: "deploy-check", shortDescription: "Verify deployment readiness", enabled: true },
              { name: "disabled-skill", shortDescription: "Should be skipped", enabled: false },
            ],
          },
        ],
      },
    })
    const delayMs = Number(process.env.FAKE_CODEX_SKILLS_DELAY_MS ?? "0")
    if (delayMs > 0) setTimeout(reply, delayMs)
    else reply()
    return
  }
  if (method === "thread/inject_items") {
    return send({ id, result: {} })
  }
  if (method === "thread/goal/get") {
    const goal = process.env.FAKE_CODEX_EXISTING_GOAL
      ? { threadId, objective: 'An earlier owner goal', status: 'paused', tokensUsed: 10, timeUsedSeconds: 1 }
      : null
    return send({ id, result: { goal } })
  }
  if (method === "thread/goal/set") {
    if (params.status === 'paused' && !heldGoal && params.objective) {
      heldGoal = { threadId, objective: params.objective, tokenBudget: params.tokenBudget,
        status: 'paused', tokensUsed: 0, timeUsedSeconds: 0 }
      send({ id, result: { goal: heldGoal } })
      send({ method: 'thread/goal/updated', params: { threadId, goal: heldGoal } })
      return
    }
    if (params.status === 'paused' && heldGoal) {
      if (pauseFailures > 0) {
        pauseFailures--
        return send({ id, error: { code: -32000, message: 'Fixture Goal pause refused' } })
      }
      heldGoal = { ...heldGoal, status: 'paused' }
      send({ id, result: { goal: heldGoal } })
      send({ method: 'thread/goal/updated', params: { threadId, goal: heldGoal } })
      return
    }
    const goal = { threadId, objective: params.objective ?? heldGoal?.objective,
      tokenBudget: params.tokenBudget ?? heldGoal?.tokenBudget, status: "active", tokensUsed: 0, timeUsedSeconds: 0 }
    const goalChanged = snapshot => send({ method: "thread/goal/updated", params: { threadId: snapshot.threadId, goal: snapshot } })
    const goalTurn = (event, turnId, status) =>
      send({ method: `turn/${event}`, params: { threadId, turn: { id: turnId, status, error: null } } })
    send({ id, result: { goal } })
    goalChanged(goal)
    goalTurn("started", "goal-turn-1", "inProgress")
    if (process.env.FAKE_CODEX_HOLD_GOAL) {
      heldGoal = { ...goal, tokensUsed: 12, timeUsedSeconds: 1 }
      goalChanged(heldGoal)
      return
    }
    writeFileSync(join(process.env.CODEX_HOME, "..", "handoff.json"), JSON.stringify({ kind: "submit", summary: "Early handoff" }))
    goalChanged({ ...goal, threadId: "foreign-thread", status: "complete" })
    goalChanged({ ...goal, status: "complete", objective: "Another goal" })
    goalTurn("completed", "foreign-turn", "completed")
    goalChanged({ ...goal, tokensUsed: 12, timeUsedSeconds: 1 })
    goalTurn("completed", "goal-turn-1", "completed")
    goalTurn("started", "goal-turn-2", "inProgress")
    goalChanged({ ...goal, tokensUsed: 8, timeUsedSeconds: 0 })
    goalChanged({ ...goal, status: "complete", tokensUsed: 23, timeUsedSeconds: 2 })
    goalChanged({ ...goal, status: "complete", tokensUsed: 24, timeUsedSeconds: 2 })
    goalTurn("completed", "goal-turn-2", "completed")
    return
  }
  if (method === 'turn/interrupt' && heldGoal?.status === 'paused' && params.turnId === 'goal-turn-1') {
    if (interruptFailures > 0) {
      interruptFailures--
      return send({ id, error: { code: -32000, message: 'Fixture interruption refused' } })
    }
    send({ id, result: {} })
    send({ method: 'turn/completed', params: { threadId, turn: { id: params.turnId, status: 'interrupted', error: null } } })
    return
  }
  if (method === "thread/compact/start") {
    const turnId = `compact-turn-${++turn}`
    send({ id, result: {} })
    send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", error: null } } })
    send({ method: "item/started", params: { threadId, turnId, item: { type: "contextCompaction", id: `cmp-${turn}` } } })
    send({ method: "item/completed", params: { threadId, turnId, item: { type: "contextCompaction", id: `cmp-${turn}` } } })
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null } } })
    return
  }
  if (method === "review/start") {
    const turnId = `review-turn-${++turn}`
    send({ id, result: { turn: { id: turnId }, reviewThreadId: threadId } })
    send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", error: null } } })
    send({
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: { type: "exitedReviewMode", id: `rev-${turn}`, review: `Reviewed target: ${JSON.stringify(params?.target)}` },
      },
    })
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null } } })
    return
  }
  if (method === "turn/start") {
    const turnId = `turn-${++turn}`
    const prompt = params?.input?.[0]?.text ?? ""
    send({ id, result: { turn: { id: turnId } } })
    send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", error: null } } })
    if (prompt === "KEEP_OPEN") return
    if (prompt === 'CONCURRENT_QUESTIONS') {
      ask('rpc-first', 'first', false)
      ask(42, 'expired', false)
      send({ method: 'serverRequest/resolved', params: { threadId: 'other', requestId: 'rpc-first' } })
      send({ method: 'turn/started', params: { threadId, turn: { id: 'previous-turn', status: 'inProgress' } } })
      send({ method: 'turn/completed', params: { threadId, turn: { id: 'previous-turn', status: 'completed' } } })
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: 'continue', text: 'Working while waiting' } } })
      return
    }
    const planning = params?.collaborationMode?.mode === 'plan'
    const clarification = process.env.FAKE_CODEX_PLAN_CLARIFICATION
    if (['native', 'foreign', 'stale', 'secret'].includes(clarification)) {
      record({ nativeInputEnabled: process.argv.includes('features.default_mode_request_user_input=true') })
      send({ id: 'native-question', method: 'item/tool/requestUserInput', params: {
        threadId: clarification === 'foreign' ? 'another-thread' : threadId, turnId: clarification === 'stale' ? 'previous' : turnId,
        itemId: 'fixture-question', isBlocking: true, autoResolutionMs: null,
        questions: [{ id: 'scope', header: 'Scope', question: 'Which workflow should the plan cover?',
          isSecret: clarification === 'secret', isOther: false, options: [{ label: 'Build', description: 'Compile the project' }, { label: 'Release', description: 'Publish the build' }] },
          { id: 'location', header: 'Location', question: 'Where?', isSecret: false, isOther: true, options: null }],
      } })
      return
    }
    send({
      method: "item/completed",
      params: { threadId, turnId, item: { type: "agentMessage", id: `msg-${turn}`, text: `Codex received: ${prompt}` } },
    })
    if (planning && process.env.FAKE_CODEX_PLAN_CLARIFICATION !== '1') send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'plan', id: `plan-${turn}`, text: '1. Inspect the repository' } } })
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null } } })
    return
  }
  if (method === "turn/steer") {
    const prompt = params?.input?.[0]?.text ?? ""
    const turnId = params?.expectedTurnId ?? `turn-${turn}`
    send({ id, result: {} })
    send({
      method: "item/completed",
      params: { threadId, turnId, item: { type: "agentMessage", id: `msg-steer-${++turn}`, text: `Codex steered: ${prompt}` } },
    })
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null } } })
    return
  }
  send({ id, error: { code: -32601, message: `Method not found: ${method}` } })
})
