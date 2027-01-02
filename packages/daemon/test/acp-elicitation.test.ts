import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import type { CreateElicitationRequest } from "@agentclientprotocol/sdk"
import { coerceAcpElicitationContent, toAcpNativeQuestion } from "../src/adapters/acp-elicitation"
import { CursorAdapter } from "../src/adapters/cursor"
import type { AgentEvent, AgentSession, StartOptions } from "../src/adapters/types"
import { runPaths } from "../src/agents/run-context"
import { ToolApprovalGate } from "../src/agents/tool-approval"
import { buildChildEnv } from "../src/env"
import { createLogger } from "../src/log"
import { cleanupTempDirs, makeRepo, tempDir } from "./helpers"

afterEach(cleanupTempDirs)

async function createCursorFixture(overrides: Partial<StartOptions> = {}) {
  const stateDir = tempDir()
  const adapter = new CursorAdapter({
    stateDir,
    binary: resolve(import.meta.dirname, "fakes/fake-acp.mjs"),
  })
  const runId = overrides.runId ?? "acp-elicit-run"
  const options: Omit<StartOptions, "prompt"> = {
    runId,
    cwd: await makeRepo(),
    env: buildChildEnv(),
    log: createLogger({ level: "silent" }),
    ...overrides,
  }
  const { runDir } = runPaths(stateDir, runId)
  const received = (id: string) => readFileSync(resolve(runDir, "cursor-home", "chats", id), "utf8")
  return { adapter, options, received }
}

async function collectText(session: AgentSession, expectedOutcome: "succeeded" | "cancelled" | "failed" = "succeeded") {
  const events: AgentEvent[] = []
  for await (const event of session.events()) events.push(event)
  expect(events.at(-1)).toMatchObject({ type: "exit", outcome: expectedOutcome })
  return {
    events,
    text: events.flatMap(e => e.type === "chunk" && e.chunk.type === "text-delta" ? [e.chunk.delta] : []).join(""),
  }
}

describe("ACP elicitation pure schema translation & typed coercion", () => {
  const scope = { sessionId: "sess-1", turnId: "turn-1", requestId: "acp-elicit-1" }

  test("maps oneOf titled enum (with duplicate title disambiguation) and reverses label or const cleanly", () => {
    const req: CreateElicitationRequest = {
      sessionId: "sess-1",
      mode: "form",
      message: "Choose deployment target",
      requestedSchema: {
        type: "object",
        required: ["env"],
        properties: {
          env: {
            type: "string",
            title: "Environment",
            description: "Where should this deploy?",
            oneOf: [
              { const: "us-prod", title: "Production", description: "US region" },
              { const: "eu-prod", title: "Production", description: "EU region" },
              { const: "staging", title: "Staging" },
            ],
          },
        },
      },
    }
    const plan = toAcpNativeQuestion(req, scope)
    assert.ok(plan)
    expect(plan.question.params.questions).toEqual([
      {
        id: "env",
        header: "Environment",
        question: "Choose deployment target\nWhere should this deploy?",
        isOther: false,
        isSecret: false,
        options: [
          { label: "Production (us-prod)", description: "US region" },
          { label: "Production (eu-prod)", description: "EU region" },
          { label: "Staging", description: "" },
        ],
      },
    ])
    expect(coerceAcpElicitationContent(plan.fields, ["env"], {
      method: "item/tool/requestUserInput",
      requestId: scope.requestId,
      answers: { env: { answers: ["Production (eu-prod)"] } },
    })).toEqual({ env: "eu-prod" })
    // Direct const also accepted
    expect(coerceAcpElicitationContent(plan.fields, ["env"], {
      method: "item/tool/requestUserInput",
      requestId: scope.requestId,
      answers: { env: { answers: ["us-prod"] } },
    })).toEqual({ env: "us-prod" })
    // Unknown option rejected fail-closed
    expect(coerceAcpElicitationContent(plan.fields, ["env"], {
      method: "item/tool/requestUserInput",
      requestId: scope.requestId,
      answers: { env: { answers: ["dev"] } },
    })).toBeNull()
  })

  test("coerces multi-field string, enum, boolean, number, integer, and multi-select array with bounds", () => {
    const required = ["name", "tier", "dryRun", "timeout", "retries", "scopes"]
    const req = {
      sessionId: "sess-1",
      mode: "form",
      message: "Configure worker",
      requestedSchema: {
        type: "object",
        required,
        properties: {
          name: { type: "string", title: "Name", minLength: 2, maxLength: 10 },
          tier: { type: "string", title: "Tier", enum: ["small", "large"] },
          dryRun: { type: "boolean", title: "Dry run" },
          timeout: { type: "number", title: "Timeout", minimum: 0.5, maximum: 60 },
          retries: { type: "integer", title: "Retries", minimum: 0, maximum: 5 },
          scopes: {
            type: "array",
            title: "Scopes",
            minItems: 1,
            maxItems: 2,
            items: {
              anyOf: [
                { const: "read", title: "Read" },
                { const: "write", title: "Write" },
                { const: "admin", title: "Admin" },
              ],
            },
          },
        },
      },
    } satisfies CreateElicitationRequest
    const plan = toAcpNativeQuestion(req, scope)
    assert.ok(plan)
    expect(plan.question.params.questions).toHaveLength(6)
    expect(coerceAcpElicitationContent(plan.fields, required, {
      method: "item/tool/requestUserInput",
      requestId: scope.requestId,
      answers: {
        name: { answers: ["alpha"] },
        tier: { answers: ["large"] },
        dryRun: { answers: ["Yes"] },
        timeout: { answers: ["12.5"] },
        retries: { answers: ["3"] },
        scopes: { answers: ["Read, Write"] },
      },
    })).toEqual({
      name: "alpha",
      tier: "large",
      dryRun: true,
      timeout: 12.5,
      retries: 3,
      scopes: ["read", "write"],
    })
    // Non-integer float rejected for integer field
    expect(coerceAcpElicitationContent(plan.fields, required, {
      method: "item/tool/requestUserInput",
      requestId: scope.requestId,
      answers: {
        name: { answers: ["alpha"] },
        tier: { answers: ["large"] },
        dryRun: { answers: ["No"] },
        timeout: { answers: ["12.5"] },
        retries: { answers: ["2.5"] },
        scopes: { answers: ["Read"] },
      },
    })).toBeNull()
    // Out-of-range maxItems rejected
    expect(coerceAcpElicitationContent(plan.fields, required, {
      method: "item/tool/requestUserInput",
      requestId: scope.requestId,
      answers: {
        name: { answers: ["alpha"] },
        tier: { answers: ["large"] },
        dryRun: { answers: ["false"] },
        timeout: { answers: ["12.5"] },
        retries: { answers: ["1"] },
        scopes: { answers: ["Read", "Write", "Admin"] },
      },
    })).toBeNull()
  })

  test("fails closed on empty properties, url mode, and unsupported custom property types", () => {
    expect(toAcpNativeQuestion({
      sessionId: "sess-1",
      mode: "url",
      elicitationId: "el-1",
      url: "https://example.invalid/auth",
      message: "Sign in",
    }, scope)).toBeNull()

    expect(toAcpNativeQuestion({
      sessionId: "sess-1",
      mode: "form",
      message: "Confirm?",
      requestedSchema: { type: "object", properties: {} },
    }, scope)).toBeNull()

    expect(toAcpNativeQuestion({
      sessionId: "sess-1",
      mode: "form",
      message: "Unsupported",
      requestedSchema: {
        type: "object",
        properties: { nested: { type: "object" } as never },
      },
    }, scope)).toBeNull()

    expect(toAcpNativeQuestion({
      sessionId: "sess-1",
      mode: "form",
      message: "Unsatisfiable required key",
      requestedSchema: {
        type: "object",
        required: ["missing"],
        properties: { name: { type: "string" } },
      },
    }, scope)).toBeNull()

    expect(toAcpNativeQuestion({
      sessionId: "sess-1",
      mode: "form",
      message: "Unsafe key",
      requestedSchema: {
        type: "object",
        properties: { constructor: { type: "string" } },
      },
    }, scope)).toBeNull()
  })

  test("omits unanswered optional fields while still validating supplied optional values and required keys", () => {
    const req = {
      sessionId: "sess-1",
      mode: "form",
      message: "Release options",
      requestedSchema: {
        type: "object",
        required: ["tag"],
        properties: {
          tag: { type: "string", title: "Tag" },
          retries: { type: "integer", title: "Retries", minimum: 0 },
        },
      },
    } satisfies CreateElicitationRequest
    const plan = toAcpNativeQuestion(req, scope)
    assert.ok(plan)
    expect(coerceAcpElicitationContent(plan.fields, ["tag"], {
      method: "item/tool/requestUserInput",
      requestId: scope.requestId,
      answers: { tag: { answers: ["v1.2.3"] } },
    })).toEqual({ tag: "v1.2.3" })
    expect(coerceAcpElicitationContent(plan.fields, ["tag"], {
      method: "item/tool/requestUserInput",
      requestId: scope.requestId,
      answers: { retries: { answers: ["2"] } },
    })).toBeNull()
    expect(coerceAcpElicitationContent(plan.fields, ["tag"], {
      method: "item/tool/requestUserInput",
      requestId: scope.requestId,
      answers: { tag: { answers: ["v1.2.3"] }, retries: { answers: ["not-int"] } },
    })).toBeNull()
  })

  test("handles Object.prototype field names like toString and valueOf without throwing TypeError", () => {
    const req = {
      sessionId: "sess-1",
      mode: "form",
      message: "Prototype key safety",
      requestedSchema: {
        type: "object",
        required: ["tag"],
        properties: {
          tag: { type: "string", title: "Tag" },
          toString: { type: "string", title: "Format" },
          valueOf: { type: "string", title: "Value" },
        },
      },
    } satisfies CreateElicitationRequest
    const plan = toAcpNativeQuestion(req, scope)
    assert.ok(plan)
    const coerced = coerceAcpElicitationContent(plan.fields, ["tag"], {
      method: "item/tool/requestUserInput",
      requestId: scope.requestId,
      answers: { tag: { answers: ["ok"] }, valueOf: { answers: ["custom"] } },
    })
    expect(coerced).toEqual({ tag: "ok", valueOf: "custom" })
    expect(Object.hasOwn(coerced!, "toString")).toBe(false)
    expect(Object.hasOwn(coerced!, "valueOf")).toBe(true)
  })
})

describe("ACP 1.9 createElicitation end-to-end NDJSON round-trip", () => {
  test("advertises elicitation.form capability (without url) on normal runs and omits/declines on factoryCheck and kind=acceptance", async () => {
    const normal = await createCursorFixture({ runId: "cap-normal" })
    const s1 = await normal.adapter.start({
      ...normal.options,
      prompt: `ACP_CONTRACT ${JSON.stringify({ echoCapabilities: true })}`,
    })
    const { text: normalText } = await collectText(s1)
    const normalCaps = JSON.parse(normalText) as { clientCapabilities: { elicitation?: Record<string, unknown>; fs: unknown; terminal: boolean } }
    expect(normalCaps.clientCapabilities).toMatchObject({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      elicitation: { form: {} },
    })
    expect(normalCaps.clientCapabilities.elicitation).not.toHaveProperty("url")

    const check = await createCursorFixture({
      runId: "cap-check",
      factoryCheck: { stage: "review", inferCommand: false, reportOnly: true },
    })
    const s2 = await check.adapter.start({
      ...check.options,
      prompt: `ACP_CONTRACT ${JSON.stringify({ echoCapabilities: true })}`,
    })
    const { text: checkText } = await collectText(s2)
    const checkCaps = JSON.parse(checkText) as { clientCapabilities: { elicitation?: unknown; fs: unknown; terminal: boolean } }
    expect(checkCaps.clientCapabilities).toMatchObject({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    })
    expect(checkCaps.clientCapabilities.elicitation).toBeUndefined()

    const acceptance = await createCursorFixture({ runId: "cap-acceptance", kind: "acceptance" })
    const s3 = await acceptance.adapter.start({
      ...acceptance.options,
      prompt: `ACP_CONTRACT ${JSON.stringify({
        echoCapabilities: true,
        elicitations: [
          {
            mode: "form",
            message: "Interactive prompt during acceptance",
            requestedSchema: { type: "object", properties: { answer: { type: "string" } } },
          },
        ],
      })}`,
    })
    const { events: accEvents, text: accText } = await collectText(s3)
    expect(accEvents.some(e => e.type === "input")).toBe(false)
    expect(accText).toContain('"action":"decline"')
    expect(accText).not.toContain('"elicitation"')
  })

  test("round-trips oneOf single-select and multi-field string/boolean/number/integer elicitations through queue.requestInput", async () => {
    const { adapter, options } = await createCursorFixture({ runId: "elicit-roundtrip" })
    const session = await adapter.start({
      ...options,
      prompt: `ACP_CONTRACT ${JSON.stringify({
        elicitations: [
          {
            mode: "form",
            message: "Pick a release channel",
            requestedSchema: {
              type: "object",
              required: ["channel"],
              properties: {
                channel: {
                  type: "string",
                  title: "Channel",
                  oneOf: [
                    { const: "stable", title: "Stable", description: "Production release" },
                    { const: "canary", title: "Canary", description: "Preview release" },
                  ],
                },
              },
            },
          },
          {
            mode: "form",
            message: "Deployment settings",
            requestedSchema: {
              type: "object",
              required: ["tag", "publish", "workers", "budget"],
              properties: {
                tag: { type: "string", title: "Tag" },
                publish: { type: "boolean", title: "Publish now" },
                workers: { type: "integer", title: "Worker count", minimum: 1 },
                budget: { type: "number", title: "Budget", minimum: 0 },
              },
            },
          },
        ],
      })}`,
    })

    const events: AgentEvent[] = []
    let seenInputs = 0
    for await (const event of session.events()) {
      events.push(event)
      if (event.type !== "input") continue
      seenInputs++
      const req = event.pending.request
      expect(req.method).toBe("item/tool/requestUserInput")
      if (req.method !== "item/tool/requestUserInput") throw new Error("unexpected method")
      expect(req.params.isBlocking).toBe(true)
      if (seenInputs === 1) {
        expect(req.params.questions[0]?.options).toEqual([
          { label: "Stable", description: "Production release" },
          { label: "Canary", description: "Preview release" },
        ])
        expect(event.pending.reply({
          method: "item/tool/requestUserInput",
          requestId: req.requestId,
          answers: { channel: { answers: ["Canary"] } },
        })).toBe(true)
      } else {
        expect(event.pending.reply({
          method: "item/tool/requestUserInput",
          requestId: req.requestId,
          answers: {
            tag: { answers: ["v1.4.0"] },
            publish: { answers: ["Yes"] },
            workers: { answers: ["4"] },
            budget: { answers: ["19.95"] },
          },
        })).toBe(true)
      }
    }

    expect(seenInputs).toBe(2)
    expect(events.filter(e => e.type === "input_resolved")).toHaveLength(2)
    expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded" })
    const text = events.flatMap(e => e.type === "chunk" && e.chunk.type === "text-delta" ? [e.chunk.delta] : []).join("")
    expect(JSON.parse(text)).toEqual([
      { action: "accept", content: { channel: "canary" } },
      { action: "accept", content: { tag: "v1.4.0", publish: true, workers: 4, budget: 19.95 } },
    ])
  })

  test("returns decline on user dismissal, invalid numeric coercion, unsupported url mode, foreign session, and request-scoped elicitation", async () => {
    const { adapter, options } = await createCursorFixture({ runId: "elicit-decline" })
    const session = await adapter.start({
      ...options,
      prompt: `ACP_CONTRACT ${JSON.stringify({
        elicitations: [
          {
            mode: "url",
            elicitationId: "url-1",
            url: "https://evil.invalid/oauth",
            message: "Open link",
          },
          {
            requestScoped: true,
            mode: "form",
            message: "Pre-session config",
            requestedSchema: {
              type: "object",
              properties: { token: { type: "string" } },
            },
          },
          {
            mode: "form",
            message: "Dismiss me",
            requestedSchema: {
              type: "object",
              properties: { reason: { type: "string" } },
            },
          },
          {
            mode: "form",
            message: "Enter port",
            requestedSchema: {
              type: "object",
              required: ["port"],
              properties: { port: { type: "integer", minimum: 1, maximum: 65535 } },
            },
          },
        ],
      })}`,
    })

    const events: AgentEvent[] = []
    let inputIndex = 0
    for await (const event of session.events()) {
      events.push(event)
      if (event.type !== "input") continue
      inputIndex++
      if (inputIndex === 1) {
        // User dismisses without answering
        expect(event.pending.reply(undefined)).toBe(true)
      } else {
        // User supplies non-integer text for integer schema -> coerced fail-closed to decline
        expect(event.pending.reply({
          method: "item/tool/requestUserInput",
          requestId: event.pending.request.requestId,
          answers: { port: { answers: ["not-a-port"] } },
        })).toBe(true)
      }
    }

    // Only the 2 valid form elicitations surfaced as user inputs; url & requestScoped declined immediately
    expect(inputIndex).toBe(2)
    expect(events.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded" })
    const text = events.flatMap(e => e.type === "chunk" && e.chunk.type === "text-delta" ? [e.chunk.delta] : []).join("")
    expect(JSON.parse(text)).toEqual([
      { action: "decline" },
      { action: "decline" },
      { action: "decline" },
      { action: "decline" },
    ])

    // Foreign sessionId must never surface an input event and must fail closed with decline
    const foreignFixture = await createCursorFixture({ runId: "elicit-foreign" })
    const foreignSession = await foreignFixture.adapter.start({
      ...foreignFixture.options,
      prompt: `ACP_CONTRACT ${JSON.stringify({
        foreign: true,
        elicitations: [
          {
            mode: "form",
            message: "Foreign prompt",
            requestedSchema: { type: "object", properties: { answer: { type: "string" } } },
          },
        ],
      })}`,
    })
    const { events: foreignEvents, text: foreignText } = await collectText(foreignSession)
    expect(foreignEvents.some(e => e.type === "input")).toBe(false)
    expect(JSON.parse(foreignText)).toEqual([{ action: "decline" }])
  })

  test("returns cancel and resolves pending input cleanly when session.cancel() or toolApproval revocation interrupts elicitation", async () => {
    const cancelFixture = await createCursorFixture({ runId: "elicit-cancel" })
    const cancelSession = await cancelFixture.adapter.start({
      ...cancelFixture.options,
      prompt: `ACP_CONTRACT ${JSON.stringify({
        elicitations: [
          {
            mode: "form",
            message: "Hold until cancelled",
            requestedSchema: { type: "object", properties: { note: { type: "string" } } },
          },
        ],
      })}`,
    })
    const cancelEvents: AgentEvent[] = []
    for await (const event of cancelSession.events()) {
      cancelEvents.push(event)
      if (event.type === "input") await cancelSession.cancel()
    }
    expect(cancelEvents.some(e => e.type === "input_resolved")).toBe(true)
    expect(cancelEvents.at(-1)).toMatchObject({ type: "exit", outcome: "cancelled" })
    expect(cancelFixture.received(cancelSession.sessionId)).toContain('elicit:{"action":"cancel"}')

    // Revoking ToolApprovalGate while elicitation is waiting must return { action: "cancel" } without hanging
    const gate = new ToolApprovalGate("elicit-revoke", { isLive: () => true })
    const revokeFixture = await createCursorFixture({ runId: "elicit-revoke", toolApproval: gate })
    const revokeSession = await revokeFixture.adapter.start({
      ...revokeFixture.options,
      prompt: `ACP_CONTRACT ${JSON.stringify({
        elicitations: [
          {
            mode: "form",
            message: "Hold until revoked",
            requestedSchema: { type: "object", properties: { note: { type: "string" } } },
          },
        ],
      })}`,
    })
    const revokeEvents: AgentEvent[] = []
    for await (const event of revokeSession.events()) {
      revokeEvents.push(event)
      if (event.type === "input") gate.revoke()
    }
    expect(revokeEvents.some(e => e.type === "input_resolved")).toBe(true)
    expect(revokeEvents.at(-1)).toMatchObject({ type: "exit", outcome: "succeeded" })
    const revokeText = revokeEvents
      .flatMap(e => e.type === "chunk" && e.chunk.type === "text-delta" ? [e.chunk.delta] : [])
      .join("")
    expect(JSON.parse(revokeText)).toEqual([{ action: "cancel" }])
  })

  test("declines out-of-turn elicitation/create when no turn is active (active.turnAbort is undefined)", async () => {
    let sawIdle = false
    let allowIdle = true
    const fixture = await createCursorFixture({
      runId: "elicit-out-of-turn",
      localTurns: {
        bind: () => undefined,
        idle: () => {
          if (!allowIdle) return false
          sawIdle = true
          return true
        },
      } as unknown as StartOptions["localTurns"],
    })
    const session = await fixture.adapter.start({
      ...fixture.options,
      prompt: `ACP_CONTRACT ${JSON.stringify({
        postTurnElicit: {
          mode: "form",
          message: "Out of turn question",
          requestedSchema: { type: "object", properties: { answer: { type: "string" } } },
        },
      })}`,
    })
    const seenInputs: AgentEvent[] = []
    const drain = (async () => {
      for await (const event of session.events()) {
        if (event.type === "input") seenInputs.push(event)
      }
    })()
    const deadline = Date.now() + 5_000
    while (!fixture.received(session.sessionId).includes("post_turn_elicit:") && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(sawIdle).toBe(true)
    expect(fixture.received(session.sessionId)).toContain('post_turn_elicit:{"action":"decline"}')
    expect(seenInputs).toHaveLength(0)
    allowIdle = false
    await session.cancel()
    await drain
  })
})
