// Shared real Mikka MCP catalogue and business handlers. No CLI or provider proxy.
import { createHash, randomUUID } from "node:crypto"
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { closeSync, fstatSync, openSync, readSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync, constants } from "node:fs"
import { isAbsolute, join, resolve, sep } from "node:path"
import { request as httpRequest } from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import { copyCaptureFd } from './capture-copy.mjs'
import { captureVideoBinaries } from './capture-video.mjs'

// Acceptance-only, best-effort observation of the two business fetch paths
// below. The receiver is the host's existing loopback OTLP server, not an
// authorization/proxy endpoint. No business call awaits these reports. In
// particular SIGTERM/SIGKILL keep their normal behavior; lost generations and
// missing terminal events must remain unknown in the host's receipt.
function observeMcpHttp(endpoint) {
  const ignored = { headers: () => {}, body: () => {} }
  const disabled = { begin: () => ignored, catalogue: () => {}, close: () => {} }
  if (typeof endpoint !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/v1\/mcp-http\/[a-f0-9]{32}$/.test(endpoint)) return disabled
  try { if (new URL(endpoint).port === '' || Number(new URL(endpoint).port) > 65535) return disabled } catch { return disabled }
  const child = randomUUID().replaceAll('-', '')
  const queue = []
  let sequence = 0, sent = 0, completed = 0, lost = 0, active = false, closed = false
  const loss = () => { lost = Math.min(1_000_000, lost + 1) }
  function pump() {
    if (active || queue.length === 0) return
    active = true
    const body = JSON.stringify({ ...queue.shift(), lost })
    let done = false, timer, request
    const settled = ok => {
      if (done) return
      done = true; clearTimeout(timer)
      if (!ok) loss()
      active = false
      queueMicrotask(pump)
    }
    try {
      request = httpRequest(endpoint, { method: 'POST', agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, response => {
        response.resume()
        response.once('end', () => settled(response.statusCode === 200))
        response.once('error', () => settled(false))
        response.once('aborted', () => settled(false))
      })
      // An observation never keeps an otherwise exiting MCP child alive.
      request.once('socket', socket => socket.unref())
      request.once('error', () => settled(false))
      timer = setTimeout(() => { request.destroy(); settled(false) }, 250)
      timer.unref()
      request.end(body)
    } catch { request?.destroy(); settled(false) }
  }
  function emit(type, fields = {}) {
    const event = { version: 3, child, type, sequence: ++sequence, at: Date.now(), ...fields }
    // Up to three events per request, plus child start/catalogue/close. Overflow is a known loss;
    // it cannot turn into a complete zero-request observation.
    if (sequence > 387) { loss(); return }
    queue.push(event); queueMicrotask(pump)
  }
  emit('child_start')
  return {
    catalogue(sha256) { emit('catalogue_ready', { source: 'claim', sha256 }) },
    begin(operation) {
      if (closed || !['decision_catalogue', 'decision_record'].includes(operation)) { loss(); return ignored }
      const request = ++sent, started = performance.now()
      emit('request_start', { request, operation })
      let finished = false, bodyFinished = false
      return {
        headers(status) {
          if (finished) return
          finished = true; completed++
          emit('request_end', { request, durationMs: Math.round((performance.now() - started) * 1000) / 1000,
            status: status ?? null, outcome: status >= 200 && status < 300 ? 'ok' : 'error' })
        },
        body(outcome) {
          if (!finished || bodyFinished) return
          bodyFinished = true
          emit('request_body_end', { request, durationMs: Math.round((performance.now() - started) * 1000) / 1000, outcome })
        },
      }
    },
    close() {
      if (closed) return
      closed = true; emit('child_close', { sent, completed })
    },
  }
}

function readPreparedDecisionCatalogue(raw) {
  if (Buffer.byteLength(raw) > 32_768) throw new Error('decision_catalogue_size')
  const catalogue = JSON.parse(raw)
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key))
  const tool = catalogue?.tool
  if (!exact(catalogue, ['version', 'tool']) || catalogue.version !== 1
    || !exact(tool, ['name', 'title', 'description', 'inputSchema', 'annotations']) || tool.name !== 'record_decision'
    || typeof tool.title !== 'string' || !tool.title.length || tool.title.length > 200
    || typeof tool.description !== 'string' || !tool.description.length || tool.description.length > 2000
    || !object(tool.inputSchema) || tool.inputSchema.type !== 'object'
    || !exact(tool.annotations, ['idempotentHint']) || tool.annotations.idempotentHint !== true)
    throw new Error('decision_catalogue_invalid')
  return tool
}

const VERIFY_TOOL = { name: 'verify_command', description: 'Run this Factory check’s frozen command, or the command inferred from repository scripts when the host explicitly enabled inference. Use this tool for real command observations when native shell is unavailable. It does not submit or accept the task.', inputSchema: { type: 'object', properties: { command: { type: 'string' }, basis: { type: 'string' } }, required: ['command'] } }

const REPOSITORY_TOOL = { name: 'switch_repository', description: 'When this checkout does not match the task, choose the correct owner/repo after inspecting the task, Git origin and repository files. The host rechecks your owner’s live GitHub authorization, preserves this checkout, clones the selected repository into a new bound execution, and continues with the same model and credential. End your turn only if the response confirms a repository selection was recorded. If it reports already_active, continue the task in this checkout. Do not change origin or clone a nested delivery in the wrong worktree. Independent checks cannot switch their fixed candidate.', inputSchema: { type: 'object', properties: { repository: { type: 'string', description: 'Exact GitHub owner/repo or GitHub clone URL.' }, reason: { type: 'string', description: 'Task and repository evidence explaining the mismatch and chosen target.' } }, required: ['repository', 'reason'], additionalProperties: false } }

const ARTIFACT_TEXT_LIMIT = 64 * 1024
const ARTIFACT_TOOL = {
  name: 'inspect_artifact',
  description: 'Read a file in this fixed worktree: byte count, SHA256, Git HEAD, committed file SHA256, Git comparison and complete UTF8 text up to 64 KiB. Optionally compare exact expected UTF8 bytes, including every newline. Binary or larger files return no text. No shell commands, repository changes, submission or acceptance.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to this worktree.' },
      expectedUtf8: { type: 'string', maxLength: ARTIFACT_TEXT_LIMIT, description: 'Optional exact expected text, including all whitespace and the final newline; at most 64 KiB as UTF8.' },
      renderInspection: { type: 'boolean', description: 'For read-only inspection evidence, render the actual file comparison (path, size and hashes, no file contents) in run temp storage with FFmpeg. Pass the returned inspectionPath to submit_capture.' },
    },
    required: ['path'], additionalProperties: false,
  },
}
const INSPECT_REPOSITORY_TOOL = { name: 'inspect_repository', description: 'Read this fixed worktree’s actual Git HEAD, sanitized GitHub origin, working-tree status and one directory’s files. Supply baseCommit to observe committed changes from that exact baseline to HEAD across the whole worktree. Start with path ".", then inspect a listed directory or read a file with inspect_artifact. Listings, status and comparison are bounded and mark truncation; truncated observations cannot establish the complete change scope. Symlinks and .git are not listed. No shell commands, changes, repository selection, submission or acceptance.', inputSchema: { type: 'object', properties: { path: { type: 'string', maxLength: 2000, description: 'Directory relative to this worktree; defaults to ".".' }, baseCommit: { type: 'string', pattern: '^[a-f0-9]{40}$', description: 'Optional exact baseline commit SHA for committed change scope; full 40-character lowercase hex, never a branch or revision expression.' } }, additionalProperties: false } }

// Tools the host-bound worker endpoint owns: the daemon advertises their fixed
// schemas and forwards calls to the Mikka server with the run's own token,
// exactly like record_decision. The server is the only authority; an absent
// value is unknown, never fabricated here.
const PR_STATUS_TOOL = {
  name: 'pr_status',
  description: 'Read this run’s task delivery state as Mikka recorded it: the assigned issue branch and base, the bound pull request URL, number and state, its head SHA, and the latest synchronized check rollup (counts and per-check states). The server’s publication record is the authority: an absent pull request or check means unknown, never passing. Read-only; it cannot open, update or merge anything.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
}
const DELEGATE_SUBAGENT_TOOL = {
  name: 'delegate_subagent',
  description: 'Queue one bounded sub-agent run on this task. It runs on your own Agent, computer and repository with your `task` text appended after the task brief, is claimed through the normal device path, and reports on this task’s thread. Only one delegated run may be live at a time and retries must reuse `requestKey`. The call returns the child run id — track it with list_runs/get_run. It never names a different account, repository, credential or device.',
  inputSchema: { type: 'object', properties: {
    task: { type: 'string', minLength: 1, maxLength: 4000, description: 'The bounded work for the sub-agent.' },
    requestKey: { type: 'string', minLength: 1, maxLength: 140, description: 'Idempotency key; a retry of this same call must reuse it.' },
  }, required: ['task', 'requestKey'], additionalProperties: false },
}
const PR_WATCH_TOOLS = [
  { name: 'watch_pr', description: 'Watch CI and reviews for the PR opened by this thread. Continue other work while checks run.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', format: 'uri' }, headSha: { type: 'string', pattern: '^[a-fA-F0-9]{40}$' } },
      required: ['url', 'headSha'], additionalProperties: false } },
  { name: 'stop_pr_watch', description: 'Stop automatic CI and review delivery to this thread.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
]
const PR_WATCH_NAMES = new Set(PR_WATCH_TOOLS.map(tool => tool.name))
const WORKER_PROXY_TOOLS = new Set([PR_STATUS_TOOL.name, DELEGATE_SUBAGENT_TOOL.name, ...PR_WATCH_NAMES])

const stringArray = { type: "array", items: { type: "string" } }

// A `plan` run hands in a spec and the split it proposes instead of code
// (ADR 0047). The shapes are `planSpec` / `planSplit` in
// packages/protocol/src/plan.ts; the daemon checks them again on the way out.
const SPEC_SCHEMA = {
  type: "object",
  description: "The product-level spec. Required on a planning run.",
  properties: {
    title: { type: "string" },
    summary: { type: "string", description: "One paragraph, for the card." },
    sections: {
      type: "array",
      items: {
        type: "object",
        properties: {
          heading: { type: "string" },
          items: stringArray,
        },
        required: ["heading", "items"],
      },
    },
  },
  required: ["title", "sections"],
}

const SPLIT_SCHEMA = {
  type: "object",
  description:
    "The issues the spec splits into. Required on a planning run. Every issue needs at least one acceptance criterion; nothing is created until a person approves the split.",
  properties: {
    summary: { type: "string" },
    issues: {
      type: "array",
      items: {
        type: "object",
        properties: {
          key: {
            type: "string",
            description: "Local id; parentKey and blockedBy name these.",
          },
          title: { type: "string" },
          goal: { type: "string" },
          parentKey: { type: "string", description: "Grouping only." },
          blockedBy: {
            ...stringArray,
            description: "Keys that must merge first.",
          },
          criteria: {
            type: "array",
            items: {
              type: "object",
              properties: {
                body: { type: "string" },
                checkCommand: {
                  type: "string",
                  description: "Omit when a person checks it.",
                },
              },
              required: ["body"],
            },
          },
          verifyCommand: { type: "string" },
          predictedFiles: stringArray,
          sizeEstimate: {
            type: "object",
            properties: {
              files: { type: "number" },
              lines: { type: "number" },
            },
            required: ["files", "lines"],
          },
          priority: {
            type: "string",
            enum: ["none", "urgent", "high", "medium", "low"],
          },
        },
        required: ["key", "title", "criteria"],
      },
    },
  },
  required: ["issues"],
}

const TOOLS = [
  {
    name: "submit",
    description:
      "Hand in your finished work. Follow the delivery rules supplied for this run, including any required commit, push, pull request and successful CI checks, before calling this once as your last action. On a planning run, hand in the spec and the split you propose instead of code.",
    inputSchema: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "What you did, in a few sentences.",
        },
        nextStep: {
          type: "string",
          description: "What should happen next, if anything.",
        },
        openQuestions: {
          ...stringArray,
          description: "Questions a human should look at.",
        },
        awaitingCi: { type: 'string', format: 'uuid', description: 'Active subscription receipt from watch_pr when this Run finished its local work and is waiting for CI.' },
        spec: SPEC_SCHEMA,
        split: SPLIT_SCHEMA,
        previewDatabaseBranch: { type: "string", description: "Name of the preview database branch you actually created or used; omit when none." },
        verificationCommand: { type: "object", description: "For a Factory verification with no frozen command: the command inferred from repository scripts, Makefile or CI and its concrete source. Run it and report its actual observations too. If no command can be inferred, mark that criterion unverified with its reason; do not invent a command or ask the person for one.", properties: { command: { type: "string" }, basis: { type: "string" } }, required: ["command", "basis"] },
        reviewVerdict: { type: "string", enum: ["passed", "changes_requested", "needs_judgment"], description: "The task’s single review: clear defects require changes; ambiguous findings go to the person. An unverified observation is not an observed defect." },
        visualEvidence: {
          type: "array", maxItems: 40,
          description: "Capture IDs from this task's real visual verification. Inspect every image/video before declaring publicSafe: no credentials, private account details or personal data may appear. This explicit declaration permits only these captures to be linked in the public PR. Never invent a capture ID or authorize an uninspected recording.",
          items: { type: "object", additionalProperties: false, properties: {
            captureId: { type: "string", format: "uuid" }, publicSafe: { type: "boolean", const: true },
          }, required: ["captureId", "publicSafe"] },
        },
        criteria: {
          type: "array",
          description:
            "One entry per acceptance criterion (AC-n) the issue lists, in order. On a read-only check, an entry with no evidence counts as not passed, so report only what you actually saw.",
          items: {
            type: "object",
            properties: {
              criterionId: {
                type: "string",
                description: "The criterion's id, as given in your brief.",
              },
              text: { type: "string", description: "The criterion checked, required when the brief provides no criterion UUID." },
              passed: { type: "boolean", description: "True only for an observed pass; false for failed and unverified." },
              status: { type: "string", enum: ["passed", "failed", "unverified"] },
              reason: { type: "string", description: "Required for unverified: why the observation could not be made." },
              resolution: { type: "string", description: "For a repair, how the review finding on this criterion was addressed; keep the original criterion id or text." },
              command: { type: "string", description: "Exact command used to check this criterion, when one was run." },
              exitCode: { type: ["integer", "null"], description: "Observed exit code of that command." },
              evidence: {
                type: "string",
                description:
                  "What you saw: the command and its output, or the file and line.",
              },
            },
            required: ["passed"],
          },
        },
      },
      required: ["summary"],
    },
  },
  {
    name: "request_help",
    description:
      "Stop and request missing task context from the Orchestrator. It first checks the issue and existing facts; only genuinely unresolved input is escalated to the person. Work is preserved for the original session.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string" },
        context: { type: "string" },
        purpose: { type: "string", enum: ["verification_command"] },
        summary: { type: "string" },
      },
      required: ["question"],
    },
  },
  {
    name: "ask_human",
    description:
      "Stop and ask a human about what to do when you cannot decide it yourself (a product decision, missing information). Never ask for permission: you already have full access. Your work so far is kept; the run continues after the answer.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string" },
        kind: { type: "string", enum: ["context", "decision", "external"] },
        summary: { type: "string", description: "Where you are so far." },
      },
      required: ["question"],
    },
  },
  {
    name: "report_blocked",
    description:
      "Stop because something outside the code blocks you (quota, a service down, a sign-in or credential that only the person can supply).",
    inputSchema: {
      type: "object",
      properties: {
        blockedOn: {
          type: "string",
          description: "The external condition, e.g. quota_exhausted.",
        },
        summary: { type: "string" },
      },
      required: ["blockedOn"],
    },
  },
]

// The same limits as @mikka/protocol/capture; this file has no dependencies.
const CAPTURE_LIMITS = { png: 10_000_000, jpg: 10_000_000, webp: 10_000_000, mp4: 1_000_000_000, webm: 1_000_000_000 }
const MAX_QUEUED_CAPTURES = 20
const CAPTURE_TOOL = {
  name: "submit_capture",
  description:
    "Queue a screenshot or real screen recording you made (for example with Playwright) as evidence. Returns its captureId for submit.visualEvidence. Images: PNG/JPEG/WebP up to 10 MB. Raw MP4/WebM up to 1 GB is processed before upload into the existing 100 MB limit; processing failure leaves the task blocked. Prefer video. Pass a file inside the worktree or your temp directory. Include measured action steps to remove only the idle gaps between actions; omit guessed timings.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "The file's path." },
      title: { type: "string", description: "What it shows, for the person." },
      steps: { type: "array", maxItems: 200, description: "Optional real recording timeline. atMs is the action's end offset and durationMs its actual execution duration. Omit unknown duration; never guess a timing to remove footage.",
        items: { type: "object", additionalProperties: false, properties: {
          atMs: { type: "integer", minimum: 0, maximum: 300000 }, label: { type: "string", minLength: 1, maxLength: 200 },
          source: { type: "string", enum: ["action", "mark"] }, durationMs: { type: "integer", minimum: 0, maximum: 300000 },
        }, required: ["atMs", "label", "source"] } },
    },
    required: ["path", "title"],
  },
}

const KINDS = { submit: "submit", request_help: "ask", ask_human: "ask", report_blocked: "blocked" }

// Profile Skills: only names and purposes are in the brief. This tool serves
// the exact body pinned for this run, from the daemon-written manifest under
// the run directory. It grants no tool, credential or repository authority.
const LOAD_SKILL_TOOL = {
  name: "load_skill",
  description:
    "Load the full instructions of one Assigned Skill when this task needs that capability. Pass the exact id listed in your brief. The body is the version pinned for this run; you may call it again with another id. It grants no tools, credentials or permissions.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "The exact Assigned Skill id, for example official:systematic-debugging." } },
    required: ["id"],
    additionalProperties: false,
  },
}
const PROFILE_SKILL_ID = /^(?:(?:official|personal|workspace):[a-z0-9][a-z0-9-]{0,127}|repository:[a-z0-9][a-z0-9-]{0,63})$/
const PROFILE_SKILL_UNAVAILABLE = {
  not_found: "This Skill was declared for the run but was not found in the task repository.",
  invalid: "This Skill source is unusable or failed its integrity check.",
  disabled: "This Skill is no longer enabled.",
  pending: "This repository Skill has not been pinned yet. Continue the current step and try again.",
}

/**
 * The real Mikka tool implementation, shared by stdio and an in-process host.
 * Context is copied once. Merely constructing it performs no business request
 * and never creates a handoff, capture, repository or credential file.
 */
export function createMikkaMcpBackend(config, { signal, assertLive } = {}) {
  const environment = { ...(config.env ?? process.env) }
  const lifetime = new AbortController()
  const pending = new Set()
  let closed = false, closing
  // Profile Skills live only inside the run directory; never follow a link.
  let profileSkillsDir = null
  if (typeof config.profileSkillsDir === 'string' && config.profileSkillsDir) {
    try { profileSkillsDir = realpathSync(config.profileSkillsDir) } catch { profileSkillsDir = null }
  }
  // Decisions travel directly to the bound Mikka worker endpoint. No decision,
  // conversation or credential is ever written to the handoff or worktree.
  const decisionMcpUrl = config.decisionUrl
  const decisionMcpToken = config.decisionToken
  // Match protocol/trace-context's W3C validator in this dependency-free child.
  // Only the host-bound carrier is used; env and tool arguments cannot replace it.
  const parent = config.decisionTraceparent
  const decisionTraceparent = typeof parent === 'string' && /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(parent)
    && parent.slice(3, 35) !== '0'.repeat(32) && parent.slice(36, 52) !== '0'.repeat(16) ? parent : undefined
  const decisionMcpAvailable = Boolean(decisionMcpUrl && /^mkw_[A-Za-z0-9_-]{43}$/.test(decisionMcpToken ?? ''))
  let decisionRpcId = 0
  async function decisionRpc(operation, method, params) {
    // The audited path contains business requests only. Keep this boundary at
    // the physical send, so another method cannot silently inherit its label.
    if (!(operation === 'decision_catalogue' && method === 'tools/list'
      || operation === 'decision_record' && method === 'tools/call' && params?.name === 'record_decision'
      || operation === 'worker_call' && method === 'tools/call' && WORKER_PROXY_TOOLS.has(params?.name))) throw new Error('decision_method_invalid')
    if (!decisionMcpAvailable) throw new Error('decision_unavailable')
    const id = ++decisionRpcId
    const observed = decisionObserver.begin(operation)
    let response
    try {
      response = await fetch(decisionMcpUrl, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(PR_WATCH_NAMES.has(params?.name) ? 90_000 : 20_000)]),
        headers: { authorization: 'Bearer ' + decisionMcpToken, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18',
          ...(decisionTraceparent ? { traceparent: decisionTraceparent } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      })
      observed.headers(response.status)
    } catch (error) { observed.headers(); throw error }
    if (!response.ok) throw new Error('decision_http_' + response.status)
    let text
    try { text = await response.text(); observed.body('read') }
    catch (error) { observed.body('error'); throw error }
    if (text.length > 1_000_000) throw new Error('decision_response_size')
    const envelope = response.headers.get('content-type')?.includes('application/json')
      ? JSON.parse(text)
      : text.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5).trim())).find(value => value.id === id)
    if (!envelope || envelope.id !== id || envelope.error || !envelope.result) throw new Error('decision_response')
    return envelope.result
  }
  let decisionToolPromise
  const preparedDecisionCatalogue = config.decisionCatalogue

  async function decisionTools() {
    if (!decisionMcpAvailable) return []
    if (preparedDecisionCatalogue !== undefined) {
      // Malformed supplied metadata never triggers a second remote lookup. Old
      // servers omit the field and retain their original tools/list path below.
      try {
        if (!decisionToolPromise) {
          const tool = readPreparedDecisionCatalogue(preparedDecisionCatalogue)
          decisionObserver.catalogue(createHash('sha256').update(preparedDecisionCatalogue).digest('hex'))
          decisionToolPromise = Promise.resolve([tool])
        }
        return await decisionToolPromise
      } catch { return [] }
    }
    // Use the server's canonical schema rather than a separately maintained copy.
    decisionToolPromise ??= decisionRpc('decision_catalogue', 'tools/list', {}).then(result =>
      Array.isArray(result.tools) ? result.tools.filter(tool => tool.name === 'record_decision' && tool.inputSchema?.type === 'object') : [])
    try { return await decisionToolPromise } catch { decisionToolPromise = undefined; return [] }
  }
  async function recordDecision(args) {
    try {
      const result = await decisionRpc('decision_record', 'tools/call', { name: 'record_decision', arguments: args })
      if (!Array.isArray(result.content)) throw new Error('decision_response')
      return result
    } catch {
      // Do not relay arbitrary transport text or authorization headers.
      return { isError: true, content: [{ type: 'text', text: 'Decision could not be recorded in Mikka. Check task authority and retry with the same idempotencyKey; do not save it in the repository.' }] }
    }
  }

  // One audited transport for the fixed server-owned worker tools above. The
  // server answers from its own records; a transport failure is a safe error,
  // never a fabricated status.
  async function workerCall(name, args, failureText) {
    try {
      const result = await decisionRpc('worker_call', 'tools/call', { name, arguments: args })
      if (!Array.isArray(result.content)) throw new Error('decision_response')
      return result
    } catch {
      return { isError: true, content: [{ type: 'text', text: failureText }] }
    }
  }

  const factoryVerify = config.factoryVerify ? structuredClone(config.factoryVerify) : null

  const artifactRoot = config.artifactRoot ? realpathSync(config.artifactRoot) : null
  // Metadata belongs to the bound worktree, never the CLI's shadow Git context.
  const metadataGitEnv = { PATH: environment.PATH, LANG: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const repositoryRoot = config.repositoryRoot ? realpathSync(config.repositoryRoot) : null


  // This standalone script has no package imports. Match only the standard
  // GitHub identity forms accepted by protocol/repository; this is not authority.
  function githubRepository(input) {
    if (typeof input !== 'string') return null
    let raw = input.trim()
    if (!raw || raw.length > 4000 || /[\s\\%]/.test(raw) ||
        [...raw].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) || /(^|[/:])\.{1,2}(?:\/|$)/.test(raw)) return null
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) raw = `https://github.com/${raw.replace(/\.git$/, '')}.git`
    const scp = /^git@github\.com:([^/].*)$/i.exec(raw)
    if (scp && raw.startsWith('git@')) raw = `ssh://git@github.com/${scp[1]}`
    let url
    try { url = new URL(raw) } catch { return null }
    if (url.hostname.toLowerCase() !== 'github.com' || url.search || url.hash || url.password) return null
    if (!(url.protocol === 'https:' && !url.username && (!url.port || url.port === '443')) &&
        !(url.protocol === 'ssh:' && url.username === 'git' && (!url.port || url.port === '22'))) return null
    const parts = url.pathname.replace(/^\//, '').replace(/\/+$/, '').replace(/\.git$/, '').split('/')
    if (parts.length !== 2 || parts.some(part => !/^[A-Za-z0-9_.-]+$/.test(part) || part === '.' || part === '..' || part.startsWith('-'))) return null
    return parts.join('/').toLowerCase()
  }

  function selectRepository(args) {
    if (typeof args.repository !== 'string' || !args.repository.trim() || args.repository.length > 4000 || typeof args.reason !== 'string' || !args.reason.trim() || args.reason.length > 2000) throw new Error('repository_selection')
    const git = args => spawnSync('git', ['-C', repositoryRoot, ...args], { env: metadataGitEnv, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const head = git(['rev-parse', '--verify', 'HEAD'])
    const remote = git(['remote', 'get-url', 'origin'])
    if (head.status !== 0 || !/^[a-f0-9]{40}$/.test(head.stdout.trim())) throw new Error('repository_head')
    const observedRemote = remote.status === 0 ? remote.stdout.trim() : null
    const currentRepository = githubRepository(observedRemote)
    if (currentRepository && currentRepository === githubRepository(args.repository)) {
      return { content: [{ type: 'text', text: JSON.stringify({ status: 'already_active', selectionRecorded: false,
        action: 'continue_current_checkout', currentRepository, observedRemote, observedHead: head.stdout.trim() }) }] }
    }
    record('blocked', { blockedOn: 'repository_selection', summary: args.reason,
      repositorySelection: { repository: args.repository.trim(), reason: args.reason.trim(), observedRemote, observedHead: head.stdout.trim() } }, 'switch_repository')
    return { content: [{ type: 'text', text: 'Repository selection recorded for host authorization and a new checkout. End your turn now. This checkout is preserved; no delivery has been submitted.' }] }
  }


  function inspectRepository(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => key !== 'path' && key !== 'baseCommit')) throw new Error('repository_input')
    if (args.baseCommit !== undefined && (typeof args.baseCommit !== 'string' || !/^[a-f0-9]{40}$/.test(args.baseCommit))) throw new Error('repository_base')
    const path = args.path ?? '.'
    if (typeof path !== 'string' || !path || path.length > 2000 || isAbsolute(path) || /[\\\0]/.test(path) ||
        path.split('/').some(part => part === '..' || part === '.git')) throw new Error('repository_path')
    const directory = resolve(artifactRoot, path)
    if ((directory !== artifactRoot && !directory.startsWith(artifactRoot + sep)) || realpathSync(directory) !== directory) throw new Error('repository_path')
    // Fixed metadata commands only. Ignore the CLI's shadow Git context and
    // repository hooks, fsmonitor and pagers; status must not refresh the index.
    const filterOverrides = []
    const git = argv => execFileSync('git', ['--no-pager', '--no-optional-locks', '-C', artifactRoot,
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat',
      '-c', 'core.untrackedCache=false', '-c', 'status.submoduleSummary=false', '-c', 'submodule.recurse=false', ...filterOverrides, ...argv],
    { env: { ...metadataGitEnv, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' }, timeout: 5000, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
    // A stat-dirty tracked file makes `git status` run configured clean/process
    // filters. Read names only, never values, then disable each bounded driver.
    let filterKeys = []
    try { filterKeys = git(['config', '--name-only', '--null', '--get-regexp', '^filter\\..*\\.(clean|process|required)$']).toString('utf8').split('\0').filter(Boolean) }
    catch (error) { if (error.status !== 1) throw error }
    if (filterKeys.length > 96 || filterKeys.some(key => !/^filter\.[A-Za-z0-9_.-]{1,200}\.(clean|process|required)$/.test(key))) throw new Error('repository_filters')
    for (const driver of new Set(filterKeys.map(key => key.slice(0, key.lastIndexOf('.'))))) {
      filterOverrides.push('-c', `${driver}.clean=`, '-c', `${driver}.process=`, '-c', `${driver}.required=false`)
    }
    const head = git(['rev-parse', '--verify', 'HEAD']).toString('utf8').trim()
    if (!/^[a-f0-9]{40}$/.test(head)) throw new Error('repository_head')
    let comparison = null
    if (args.baseCommit !== undefined) {
      const baseCommit = args.baseCommit
      if (git(['cat-file', '-t', baseCommit]).toString('utf8').trim() !== 'commit') throw new Error('repository_base')
      // Compare committed trees, not the clean/dirty working copy or just the
      // last commit. The listed directory never narrows this change scope.
      const parts = new TextDecoder('utf-8', { fatal: true }).decode(git(['diff', '--name-status', '-z',
        '--no-renames', '--no-ext-diff', '--no-textconv', '--no-relative', '--ignore-submodules=none',
        '-O/dev/null', baseCommit, head, '--'])).split('\0')
      if (parts.pop() !== '' || parts.length % 2 !== 0) throw new Error('repository_comparison')
      const changes = []
      let changeBytes = 0
      for (let i = 0; i < parts.length; i += 2) {
        const change = { status: parts[i], path: parts[i + 1] }
        const bytes = Buffer.byteLength(JSON.stringify(change))
        if (changes.length >= 200 || changeBytes + bytes > 16 * 1024) break
        changes.push(change); changeBytes += bytes
      }
      comparison = { baseCommit, head, changes, truncated: changes.length < parts.length / 2 }
    }
    let repository = null
    try {
      let remote = git(['remote', 'get-url', 'origin']).toString('utf8').trim()
      // Never return the raw remote: userinfo, query and fragments may carry
      // credentials. Unsupported/local origins remain unknown, not fabricated.
      if (remote.includes('://')) {
        const url = new URL(remote)
        url.username = ''; url.password = ''; url.search = ''; url.hash = ''
        // Git's SSH user is a transport name, not repository authority.
        if (url.protocol === 'ssh:') url.username = 'git'
        remote = url.toString()
      }
      repository = githubRepository(remote)
    } catch { /* No safe canonical origin is available. */ }
    const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all'])
    let porcelain = '', statusBytes = 0, statusTruncated = false
    for (const record of status.toString('utf8').split('\0').filter(Boolean)) {
      const bytes = Buffer.byteLength(record + '\0')
      if (statusBytes + bytes > 8192) { statusTruncated = true; break }
      porcelain += record + '\0'; statusBytes += bytes
    }
    const entries = [], directoryEntries = readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.name !== '.git' && (entry.isFile() || entry.isDirectory()))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    let entryBytes = 0
    for (const entry of directoryEntries) {
      const value = { name: entry.name, kind: entry.isDirectory() ? 'directory' : 'file' }
      const bytes = Buffer.byteLength(JSON.stringify(value))
      if (entries.length >= 200 || entryBytes + bytes > 16 * 1024) break
      entries.push(value); entryBytes += bytes
    }
    return { content: [{ type: 'text', text: JSON.stringify({ path, head, repository, comparison,
      origin: repository ? `https://github.com/${repository}.git` : null,
      status: { dirty: status.length > 0, porcelain, truncated: statusTruncated },
      entries, truncated: entries.length < directoryEntries.length }) }] }
  }

  async function inspectArtifact(args) {
    const path = args.path
    let expectedBytes
    if (args.expectedUtf8 !== undefined) {
      if (typeof args.expectedUtf8 !== 'string' || Buffer.byteLength(args.expectedUtf8, 'utf8') > ARTIFACT_TEXT_LIMIT) throw new Error('artifact_expected_text')
      expectedBytes = Buffer.from(args.expectedUtf8, 'utf8')
      if (expectedBytes.toString('utf8') !== args.expectedUtf8) throw new Error('artifact_expected_text')
    }
    if (typeof path !== 'string' || !path || path.length > 2000 || isAbsolute(path) || path.includes('\0') ||
      path.split(/[\\/]/).some(part => part === '..' || part === '.git')) throw new Error('artifact_path')
    const resolved = resolve(artifactRoot, path)
    if (!resolved.startsWith(artifactRoot + sep) || realpathSync(resolved) !== resolved) throw new Error('artifact_path')
    const fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let bytes
    const limit = 16 * 1024 * 1024
    try {
      const before = fstatSync(fd)
      if (!before.isFile() || before.size > limit) throw new Error('artifact_file')
      bytes = readFileSync(fd)
      const after = fstatSync(fd)
      if (bytes.length > limit || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('artifact_changed')
    } finally { closeSync(fd) }
    const git = args => spawnSync('git', ['-C', artifactRoot, ...args], { env: metadataGitEnv, timeout: 5000, maxBuffer: limit + 1024, stdio: ['ignore', 'pipe', 'pipe'] })
    const head = git(['rev-parse', '--verify', 'HEAD'])
    if (head.status !== 0 || !/^[a-f0-9]{40}$/.test(head.stdout.toString().trim())) throw new Error('artifact_git')
    const committed = git(['show', `HEAD:${path}`])
    const hash = value => createHash('sha256').update(value).digest('hex')
    let contentUtf8 = null, textUnavailable = null
    if (bytes.length > ARTIFACT_TEXT_LIMIT) textUnavailable = 'oversize'
    else {
      try {
        // Fatal decoding never turns invalid bytes into replacement characters;
        // preserve a BOM too, so the text describes the exact file contents.
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
        // oxlint-disable-next-line no-control-regex -- Preserve the original binary-text guard.
        if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) textUnavailable = 'binary'
        else contentUtf8 = text
      } catch { textUnavailable = 'binary' }
    }
    const observation = { path, bytes: bytes.length, sha256: hash(bytes),
      head: head.stdout.toString().trim(), committedSha256: committed.status === 0 ? hash(committed.stdout) : null,
      contentMatchesGit: committed.status === 0 && bytes.equals(committed.stdout), contentUtf8, textUnavailable,
      ...(expectedBytes === undefined ? {} : { matchesExpectedUtf8: bytes.equals(expectedBytes) }) }
    if (args.renderInspection === true) observation.inspectionPath = await renderInspection(observation)
    return { content: [{ type: 'text', text: JSON.stringify(observation) }] }
  }

  // Read-only workers cannot run shell commands. Render only the observed
  // comparison, keeping the worktree untouched and publication a separate call.
  const inspectionDirs = []
  async function renderInspection(result) {
    const temp = captureRoots.find(root => root !== artifactRoot && !root.startsWith(artifactRoot + sep))
    // The worktree's PATH must not choose the renderer for a read-only inspection.
    const installations = process.platform === 'darwin'
      ? ['/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg', '/usr/local/opt/ffmpeg-full/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']
      : ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg']
    const tools = await captureVideoBinaries()
    const pinned = isAbsolute(tools.ffmpeg)
    const ffmpeg = pinned ? tools.ffmpeg : installations.find(existsSync)
    if (!ffmpeg || !capturesDir || !temp || inspectionDirs.length >= MAX_QUEUED_CAPTURES) throw new Error('inspection_capture_unavailable')
    const dir = mkdtempSync(join(temp, 'inspection-'))
    inspectionDirs.push(dir)
    const lines = [
      'inspect_artifact',
      ...('Path   ' + encodeURI(result.path)).match(/.{1,66}/g),
      'Bytes  ' + result.bytes,
      'HEAD   ' + result.head,
      'Worktree SHA256', result.sha256,
      'Committed SHA256', result.committedSha256 ?? 'Unavailable',
      'Matches HEAD   ' + result.contentMatchesGit,
    ]
    const height = Math.max(600, 80 + lines.length * 48)
    let filter = 'drawtext=font=monospace:textfile=comparison.txt:expansion=none:fontcolor=white:fontsize=25:x=40:y=40:line_spacing=18'
    if (pinned) {
      // The static capture build supports libass but lacks drawtext. URI
      // encoding keeps braces, backslashes and newlines out of subtitle syntax.
      writeFileSync(join(dir, 'comparison.ass'), [
        '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 1280', 'PlayResY: ' + height,
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        'Style: Default,Liberation Mono,28,&H00FFFFFF,0,0,0,0,0,0,0,100,100,0,0,1,0,0,7,40,40,40,1',
        '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
        'Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,' + lines.join('\\N'),
      ].join('\n') + '\n')
      filter = 'ass=comparison.ass'
    } else {
      writeFileSync(join(dir, 'comparison.txt'), lines.join('\n'))
    }
    // A fontless libass can succeed with a solid background. Require the
    // light text to appear in the single frame before returning its path.
    execFileSync(ffmpeg, [
      '-nostdin', '-loglevel', 'error', '-abort_on', 'empty_output',
      '-f', 'lavfi', '-i', 'color=0x111827:s=1280x' + height + ':r=1:d=1',
      '-vf', filter + ',signalstats,metadata=select:key=lavfi.signalstats.YMAX:value=128:function=greater',
      '-frames:v', '1', '-threads', '1', 'comparison.png',
    ], { cwd: dir, env: { HOME: dir, LANG: 'C.UTF-8' }, timeout: 10000, stdio: 'ignore' })
    return join(dir, 'comparison.png')
  }

  function verifyCommand(args) {
    const command = typeof args.command === 'string' ? args.command.trim() : ''
    if (!command || command.length > 2000 || (factoryVerify.command ? command !== factoryVerify.command.trim() : !factoryVerify.infer || !args.basis?.trim())) throw new Error('Use the frozen command, or provide repository evidence for inference.')
    const home = mkdtempSync(join(tmpdir(), 'mikka-verify-tool-'))
    try {
      const env = { PATH: environment.PATH, HOME: home, TMPDIR: home, LANG: 'C.UTF-8' }
      for (const name of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy','NODE_USE_ENV_PROXY','NODE_EXTRA_CA_CERTS','SSL_CERT_FILE','SSL_CERT_DIR']) if (environment[name]) env[name] = environment[name]
      const result = spawnSync(command, { shell: true, cwd: factoryVerify.cwd, env, timeout: 300000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] })
      return { isError: result.status !== 0, content: [{ type: 'text', text: JSON.stringify({ command, exitCode: result.status, signal: result.signal, stdout: result.stdout?.slice(-8000) ?? '', stderr: result.stderr?.slice(-4000) ?? '', ...(result.error ? { error: 'verification_process_failed' } : {}) }) }] }
    } finally { rmSync(home, { recursive: true, force: true }) }
  }

  const handoffFile = config.handoffFile
  if (typeof handoffFile !== 'string' || !handoffFile) throw new Error('Mikka MCP handoff file is required')
  const capturesDir = config.capturesDir ?? null
  const captureRoots = (config.captureRoots ?? []).flatMap(root => {
    try { return [realpathSync(root)] } catch { return [] }
  })



  function sniff(head) {
    const ascii = (at, text) => [...text].every((c, i) => head[at + i] === c.charCodeAt(0))
    if (head.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => head[i] === b)) return "png"
    if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpg"
    if (head.length >= 12 && ascii(0, "RIFF") && ascii(8, "WEBP")) return "webp"
    if (head.length >= 12 && ascii(4, "ftyp")) return "mp4"
    if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3 && Buffer.from(head).toString("latin1").includes("webm")) return "webm"
    return null
  }

  /** Copies the file into the captures dir after the checks the daemon repeats. */
  function queueCapture(args) {
    if (!capturesDir) throw new Error("Captures are not available in this run.")
    const title = typeof args.title === "string" ? args.title.replace(/\s+/g, " ").trim().slice(0, 200) : ""
    if (!title) throw new Error("A title is required.")
    if (args.steps !== undefined && (!Array.isArray(args.steps) || args.steps.length > 200)) throw new Error('Invalid recording timeline.')
    const steps = args.steps?.map(step => {
      if (!step || typeof step !== 'object' || Array.isArray(step) ||
          Object.keys(step).some(key => !['atMs', 'label', 'source', 'durationMs'].includes(key)) ||
          !Number.isSafeInteger(step.atMs) || step.atMs < 0 || step.atMs > 300000 ||
          typeof step.label !== 'string' || !step.label.trim() || step.label.length > 200 || !['action', 'mark'].includes(step.source) ||
          (step.durationMs !== undefined && (step.source !== 'action' || !Number.isSafeInteger(step.durationMs) || step.durationMs < 0 || step.durationMs > step.atMs)))
        throw new Error('Invalid recording timeline.')
      return { atMs: step.atMs, label: step.label.replace(/\s+/g, ' ').trim(), source: step.source,
        ...(step.durationMs === undefined ? {} : { durationMs: step.durationMs }) }
    })
    if (typeof args.path !== "string" || !args.path) throw new Error("A path is required.")
    const real = realpathSync(args.path)
    if (!captureRoots.some((root) => real === root || real.startsWith(root + sep)))
      throw new Error("The file must be inside the worktree or your temp directory.")
    const fd = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    let ext, id
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile()) throw new Error("Not a regular file.")
      const head = Buffer.alloc(64)
      ext = sniff(head.subarray(0, readSync(fd, head, 0, 64, 0)))
      if (!ext) throw new Error("Not a PNG, JPEG or WebP image, or an MP4 or WebM video.")
      if (steps?.length && !['mp4', 'webm'].includes(ext)) throw new Error('Only recordings have a timeline.')
      if (stat.size === 0 || stat.size > CAPTURE_LIMITS[ext]) throw new Error(`At most ${CAPTURE_LIMITS[ext]} bytes for a .${ext} file.`)
      if (readdirSync(capturesDir).filter((name) => name.endsWith(".json")).length >= MAX_QUEUED_CAPTURES)
        throw new Error("Too many captures waiting to upload; try again shortly.")
      id = randomUUID()
      copyCaptureFd(fd, join(capturesDir, `${id}.${ext}`), stat.size)
    } finally {
      closeSync(fd)
    }
    // The metadata lands last: the daemon only takes files that have one.
    const meta = join(capturesDir, `${id}.json`)
    writeFileSync(`${meta}.tmp`, JSON.stringify({ title, ...(steps ? { steps } : {}), at: new Date().toISOString() }))
    renameSync(`${meta}.tmp`, meta)
    return id
  }



  /**
   * Serve one pinned Profile Skill body. The manifest is host-written under
   * the run directory; this tool never reads the worktree or the network. A
   * write-once receipt is the only evidence that this exact body was loaded.
   */
  function loadProfileSkill(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => key !== 'id')) throw new Error('profile_skill_input')
    if (typeof args.id !== 'string' || !PROFILE_SKILL_ID.test(args.id))
      return { isError: true, content: [{ type: 'text', text: 'Use the exact Assigned Skill id from your brief.' }] }
    let skills
    try {
      const file = join(profileSkillsDir, 'manifest.json')
      const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.size < 2 || stat.size > 512 * 1024) throw new Error('profile_skill_manifest')
        const manifest = JSON.parse(readFileSync(fd, 'utf8'))
        if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.skills) || manifest.skills.length > 24) throw new Error('profile_skill_manifest')
        skills = manifest.skills
      } finally { closeSync(fd) }
    } catch {
      return { isError: true, content: [{ type: 'text', text: 'Assigned Skill data is unavailable for this run.' }] }
    }
    const skill = skills.find(entry => entry && typeof entry === 'object' && entry.id === args.id)
    if (!skill) return { isError: true, content: [{ type: 'text', text: 'No such Assigned Skill id. Use only an id listed in your brief.' }] }
    const usable = skill.available === true && typeof skill.instructions === 'string' && Boolean(skill.instructions.trim()) &&
      typeof skill.digest === 'string' && /^[a-f0-9]{64}$/.test(skill.digest) && Buffer.byteLength(skill.instructions, 'utf8') <= 20_000 &&
      createHash('sha256').update(skill.instructions, 'utf8').digest('hex') === skill.digest
    if (!usable) {
      const reason = typeof skill.reason === 'string' && Object.hasOwn(PROFILE_SKILL_UNAVAILABLE, skill.reason) ? skill.reason : 'invalid'
      return { isError: true, content: [{ type: 'text', text: PROFILE_SKILL_UNAVAILABLE[reason] }] }
    }
    try {
      const dir = join(profileSkillsDir, 'loaded')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const receipt = join(dir, createHash('sha256').update(args.id, 'utf8').digest('hex').slice(0, 32) + '.json')
      try {
        writeFileSync(receipt, JSON.stringify({
          id: args.id, name: typeof skill.name === 'string' ? skill.name.slice(0, 80) : args.id,
          source: ['official', 'personal', 'workspace', 'repository'].includes(skill.source) ? skill.source : 'repository',
          digest: skill.digest, loadedAt: new Date().toISOString(),
        }), { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      } catch (error) { if (error?.code !== 'EEXIST') throw error }
    } catch { /* Serving the pinned body still stands; the run detail shows it as not loaded. */ }
    return { content: [{ type: 'text', text: JSON.stringify({ id: args.id, name: skill.name, source: skill.source, digest: skill.digest, instructions: skill.instructions }) }] }
  }

  function record(kind, args, toolName) {
    const visualEvidence = kind === 'submit' ? args.visualEvidence : undefined
    if (visualEvidence !== undefined && (!Array.isArray(visualEvidence) || visualEvidence.length > 40 || visualEvidence.some(item =>
      !item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !['captureId', 'publicSafe'].includes(key)) ||
      typeof item.captureId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item.captureId) || item.publicSafe !== true)))
      throw new Error('Visual evidence must name inspected captures explicitly safe for public sharing.')
    // A planning hand-in carries the spec and the split it proposes. The id is
    // generated here, once, so the cards the daemon puts in the conversation
    // and the row the server stores name the same spec.
    const plan =
      kind === "submit" &&
      typeof args.spec === "object" &&
      args.spec !== null &&
      typeof args.split === "object" &&
      args.split !== null
        ? { specId: randomUUID(), spec: args.spec, split: args.split }
        : null
    const questionText = String(
      kind === "blocked"
        ? (args.blockedOn ?? "External condition")
        : (args.question ?? "Missing task input"),
    )
      .trim()
      .slice(0, 4000)
    const questionKind =
      kind === "blocked"
        ? "external"
        : args.purpose === "verification_command"
          ? "decision"
        : toolName === "request_help"
          ? "context"
          : "decision"
    let questionId = randomUUID()
    try {
      const existing = JSON.parse(readFileSync(handoffFile, "utf8"))
      if (
        existing.kind === kind &&
        existing.question?.question === questionText &&
        existing.question.kind === questionKind
      )
        questionId = existing.question.questionId
    } catch {
      /* First durable hand-in; a retry reads the same id above. */
    }
    const handoff = {
      kind,
      ...(kind === "ask" || kind === "blocked"
        ? {
            question: {
              questionId,
              kind: questionKind,
              ...(args.purpose === "verification_command" ? { purpose: args.purpose } : {}),
              question: questionText,
              context: String(args.context ?? args.summary ?? "").slice(0, 4000),
              options: [],
            },
          }
        : {}),
      summary: typeof args.summary === "string" ? args.summary : "",
      nextStep: typeof args.nextStep === "string" ? args.nextStep : null,
      openQuestions: Array.isArray(args.openQuestions)
        ? args.openQuestions.filter((q) => typeof q === "string")
        : typeof args.question === "string"
          ? [args.question]
          : [],
      ...(typeof args.blockedOn === "string"
        ? { blockedOn: args.blockedOn }
        : {}),
      ...(kind === 'submit' && typeof args.awaitingCi === 'string' ? { awaitingCi: args.awaitingCi } : {}),
      ...(plan ? { plan } : {}),
      // Kept as sent; the daemon validates and trims each entry.
      ...(typeof args.previewDatabaseBranch === "string" ? { previewDatabaseBranch: args.previewDatabaseBranch } : {}),
      ...(Array.isArray(args.criteria) ? { criteria: args.criteria } : {}),
      ...(visualEvidence === undefined ? {} : { visualEvidence: visualEvidence.map(item => ({ captureId: item.captureId, publicSafe: true })) }),
      ...(typeof args.reviewVerdict === "string" ? { reviewVerdict: args.reviewVerdict } : {}),
      ...(args.verificationCommand ? { verificationCommand: args.verificationCommand } : {}),
      ...(args.repositorySelection ? { repositorySelection: args.repositorySelection } : {}),
      at: new Date().toISOString(),
    }
    const tmp = `${handoffFile}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(handoff, null, 2)}\n`)
    renameSync(tmp, handoffFile)
    return plan !== null
  }

  function reply(id, result) {
    return { jsonrpc: "2.0", id, result }
  }

  function fail(id, code, message) {
    return { jsonrpc: "2.0", id, error: { code, message } }
  }

  async function dispatch(message) {
    const { id, method, params } = message
    if (id === undefined || id === null) return // notifications
    switch (method) {
      case "initialize":
        return reply(id, {
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "mikka", version: "0.0.1" },
        })
      case "ping":
        return reply(id, {})
      case "tools/list":
        return reply(id, { tools: await readTools() })
      case "tools/call": {
        if (decisionMcpAvailable && params?.name === 'record_decision') return reply(id, await recordDecision(params.arguments ?? {}))
        if (decisionMcpAvailable && params?.name === PR_STATUS_TOOL.name) {
          return reply(id, await workerCall(PR_STATUS_TOOL.name, params.arguments ?? {},
            'Pull request status could not be read from Mikka. The run may have no server-issued delivery yet; unknown is not a passing state.'))
        }
        if (decisionMcpAvailable && PR_WATCH_NAMES.has(params?.name)) {
          return reply(id, await workerCall(params.name, params.arguments ?? {}, 'The pull request subscription could not be updated.'))
        }
        if (decisionMcpAvailable && params?.name === DELEGATE_SUBAGENT_TOOL.name) {
          return reply(id, await workerCall(DELEGATE_SUBAGENT_TOOL.name, params.arguments ?? {},
            'The sub-agent could not be delegated. The run may have finished, a delegated run may already be live, or the server refused the request.'))
        }
        if (repositoryRoot && params?.name === REPOSITORY_TOOL.name) {
          try { return reply(id, selectRepository(params.arguments ?? {})) }
          catch { return reply(id, { isError: true, content: [{ type: 'text', text: 'Repository selection could not be recorded.' }] }) }
        }
        if (artifactRoot && params?.name === ARTIFACT_TOOL.name) {
          try { return reply(id, await inspectArtifact(params.arguments ?? {})) }
          catch { return reply(id, { isError: true, content: [{ type: 'text', text: 'Artifact inspection refused or unavailable.' }] }) }
        }
        if (artifactRoot && params?.name === INSPECT_REPOSITORY_TOOL.name) {
          try { return reply(id, inspectRepository(params.arguments ?? {})) }
          catch { return reply(id, { isError: true, content: [{ type: 'text', text: 'Repository inspection refused or unavailable.' }] }) }
        }
        if (factoryVerify && params?.name === VERIFY_TOOL.name) {
          try { return reply(id, verifyCommand(params.arguments ?? {})) }
          catch { return reply(id, { isError: true, content: [{ type: 'text', text: 'Verification command refused.' }] }) }
        }
        if (profileSkillsDir && params?.name === LOAD_SKILL_TOOL.name) {
          try { return reply(id, loadProfileSkill(params.arguments ?? {})) }
          catch { return reply(id, { isError: true, content: [{ type: 'text', text: 'Assigned Skill data is unavailable for this run.' }] }) }
        }
        if (capturesDir && params?.name === CAPTURE_TOOL.name) {
          try {
            const captureId = queueCapture(params.arguments ?? {})
            return reply(id, { content: [{ type: "text", text: JSON.stringify({ captureId, status: 'queued' }) }] })
          } catch (error) {
            return reply(id, { isError: true, content: [{ type: "text", text: `Not attached: ${error instanceof Error ? error.message : error}` }] })
          }
        }
        const kind = KINDS[params?.name]
        if (!kind) return fail(id, -32602, `Unknown tool: ${params?.name}`)
        let planned
        try {
          planned = record(kind, params.arguments ?? {}, params.name)
        } catch (error) {
          return reply(id, {
            isError: true,
            content: [{ type: "text", text: `Could not record: ${error}` }],
          })
        }
        const text =
          kind !== "submit"
            ? "Recorded. End your turn now."
            : planned
              ? "Handed in. End your turn now; a person approves the spec, then the split."
              : "Handed in. End your turn now."
        return reply(id, { content: [{ type: "text", text }] })
      }
      default:
        return fail(id, -32601, `Method not found: ${method}`)
    }

  }

  function readTools() {
    return decisionTools().then(decisions => structuredClone([
      ...TOOLS, ...decisions, ...(decisionMcpAvailable && preparedDecisionCatalogue !== undefined ? [PR_STATUS_TOOL, DELEGATE_SUBAGENT_TOOL, ...PR_WATCH_TOOLS] : []),
      ...(repositoryRoot ? [REPOSITORY_TOOL] : []),
      ...(profileSkillsDir ? [LOAD_SKILL_TOOL] : []),
      ...(capturesDir ? [CAPTURE_TOOL] : []), ...(factoryVerify ? [VERIFY_TOOL] : []),
      ...(artifactRoot ? [ARTIFACT_TOOL, INSPECT_REPOSITORY_TOOL] : []),
    ]))
  }
  function handle(message) {
    if (closed || lifetime.signal.aborted) return Promise.resolve(fail(message?.id ?? null, -32603, 'Mikka tool unavailable'))
    const request = Promise.resolve().then(() => {
      lifetime.signal.throwIfAborted()
      assertLive?.()
      return dispatch(message)
    })
    pending.add(request)
    void request.finally(() => pending.delete(request)).catch(() => undefined)
    return request
  }
  function close({ abort = false } = {}) {
    closed = true
    if (abort) lifetime.abort()
    return closing ??= Promise.allSettled(pending).then(() => {
      signal?.removeEventListener('abort', onAbort)
      decisionObserver.close()
      for (const dir of inspectionDirs) rmSync(dir, { recursive: true, force: true })
    })
  }
  // Validation above can fail before a backend exists to drain. Start observation only after it succeeds.
  const decisionObserver = observeMcpHttp(config.observationUrl)
  const onAbort = () => { void close({ abort: true }) }
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()
  return { handle, close, async tools() {
    const response = await handle({ jsonrpc: '2.0', id: 0, method: 'tools/list', params: {} })
    if (response.error) throw new Error('Mikka MCP backend is closed')
    return response.result.tools
  } }
}


/** Static metadata for the same implemented tools. No placeholder tools and
 * no authorization are introduced by advertising this catalogue. */
export function mikkaMcpToolCatalogue({
  decisionCatalogue, repositorySelection = false, captures = false,
  factoryVerify = false, artifactInspection = false, profileSkills = false,
} = {}) {
  return structuredClone([
    ...TOOLS, ...(decisionCatalogue === undefined ? [] : [readPreparedDecisionCatalogue(decisionCatalogue), PR_STATUS_TOOL, DELEGATE_SUBAGENT_TOOL, ...PR_WATCH_TOOLS]),
    ...(repositorySelection ? [REPOSITORY_TOOL] : []), ...(captures ? [CAPTURE_TOOL] : []),
    ...(factoryVerify ? [VERIFY_TOOL] : []), ...(artifactInspection ? [ARTIFACT_TOOL, INSPECT_REPOSITORY_TOOL] : []),
    ...(profileSkills ? [LOAD_SKILL_TOOL] : []),
  ])
}

/**
 * Register this exact catalogue before connecting an SDK server, then bind a
 * single authorized task context. Only metadata is available while unbound.
 * This does not start/claim a CLI and is not connected to a default run path.
 */
export function prepareMikkaMcpBackend(profile) {
  const catalogue = mikkaMcpToolCatalogue(profile)
  const lifetime = new AbortController()
  let consumed = false, closed = false, bound = false, backend, binding, closing, assertLive, signal
  const assertBound = () => {
    if (closed || lifetime.signal.aborted || !bound || !backend || !assertLive) throw new Error('Mikka MCP context is unavailable')
    assertLive()
  }
  const close = () => {
    closed = true
    lifetime.abort()
    return closing ??= Promise.resolve().then(async () => {
      await binding?.catch(() => undefined)
      await backend?.close({ abort: true })
      signal?.removeEventListener('abort', onAbort)
    })
  }
  const onAbort = () => { void close() }
  return {
    tools() {
      if (closed) throw new Error('Mikka MCP backend is closed')
      return structuredClone(catalogue)
    },
    bind(context, authority) {
      if (consumed || closed) return Promise.reject(new Error('Mikka MCP context is already bound or closed'))
      consumed = true
      binding = Promise.resolve().then(async () => {
        if (typeof authority?.assertLive !== 'function' || !authority.signal) throw new Error('Mikka MCP authority is required')
        assertLive = authority.assertLive
        signal = authority.signal
        signal.addEventListener('abort', onAbort, { once: true })
        signal.throwIfAborted()
        lifetime.signal.throwIfAborted()
        assertLive()
        // A prepared path uses the claim's canonical catalogue. Missing old
        // metadata belongs to the existing stdio path, never another lookup.
        if (context.decisionUrl && /^mkw_[A-Za-z0-9_-]{43}$/.test(context.decisionToken ?? '')
          && context.decisionCatalogue === undefined) throw new Error('Mikka MCP prepared catalogue is required')
        backend = createMikkaMcpBackend(context, { signal: lifetime.signal, assertLive })
        const actual = await backend.tools()
        lifetime.signal.throwIfAborted()
        assertLive()
        if (!isDeepStrictEqual(actual, catalogue)) throw new Error('Mikka MCP catalogue changed')
        bound = true
      }).catch(async error => {
        closed = true
        lifetime.abort()
        await backend?.close({ abort: true })
        signal?.removeEventListener('abort', onAbort)
        throw error
      })
      return binding
    },
    async handle(message) {
      if (message?.id === undefined || message.id === null) return
      if (closed) return { jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Mikka tool unavailable' } }
      if (message.method === 'initialize') return { jsonrpc: '2.0', id: message.id, result: {
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mikka', version: '0.0.1' },
      } }
      if (message.method === 'ping') return { jsonrpc: '2.0', id: message.id, result: {} }
      if (message.method === 'tools/list') return { jsonrpc: '2.0', id: message.id, result: { tools: structuredClone(catalogue) } }
      if (message.method !== 'tools/call') return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } }
      try { assertBound(); return await backend.handle(message) }
      catch { return { jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Mikka tool unavailable' } } }
    },
    close,
  }
}
