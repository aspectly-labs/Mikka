#!/usr/bin/env node
// Stand-in for `agent acp` (Cursor) built on the ACP SDK. Prompt text:
//   contains "SUBMIT" -> asks permission, writes NOTES.md, calls mikka submit
//   contains "HANG"   -> runs until `session/cancel`
//   contains "MODEL"  -> reports the model `--model` named, so a test can
//                        prove the assignment's model reached the CLI
//   anything else     -> one message chunk, end_turn
// Every prompt is echoed first ("heard: ..."). Chats are kept as files
// under `$CURSOR_DATA_DIR/chats`; `session/load` of one not there fails.
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Readable, Writable } from "node:stream"

import * as acp from "@agentclientprotocol/sdk"

import { callMcpTool } from "./mcp-call.mjs"

const sessions = new Map()
const chats = join(process.env.CURSOR_DATA_DIR, "chats")
const argv = process.argv.slice(2)

new acp.AgentSideConnection(
  (conn) => {
    const say = (sessionId, text) =>
      conn.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      })
    let initCapabilities
    return {
      async initialize(params) {
        initCapabilities = params?.clientCapabilities ?? null
        return {
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true },
        }
      },
      async newSession(params) {
        const sessionId = `cursor-${randomUUID()}`
        sessions.set(sessionId, { mcp: params.mcpServers, abort: null })
        mkdirSync(chats, { recursive: true })
        writeFileSync(join(chats, sessionId), "")
        return { sessionId }
      },
      async loadSession(params) {
        if (!existsSync(join(chats, params.sessionId)))
          throw acp.RequestError.resourceNotFound(params.sessionId)
        sessions.set(params.sessionId, { mcp: params.mcpServers, abort: null })
        // History replay: the client must not show it again.
        await say(params.sessionId, "REPLAYED HISTORY")
        return {}
      },
      async authenticate() {
        return {}
      },
      async cancel(params) {
        writeFileSync(join(chats, params.sessionId), "cancel\n", { flag: "a" })
        sessions.get(params.sessionId)?.abort?.()
      },
      async prompt(params) {
        const session = sessions.get(params.sessionId)
        writeFileSync(join(chats, params.sessionId), "prompt\n", { flag: "a" })
        const text = params.prompt.map((p) => p.text ?? "").join("\n")
        const contract = text.split("\n").find(line => line.startsWith("ACP_CONTRACT "))
        if (contract) {
          const {
            updates = [],
            permissions = [],
            elicitations = [],
            postTurnElicit,
            foreign,
            stopReason = "end_turn",
            echoPrompt,
            echoCapabilities,
          } = JSON.parse(contract.slice("ACP_CONTRACT ".length))
          if (echoCapabilities) await say(params.sessionId, JSON.stringify({ clientCapabilities: initCapabilities }))
          if (echoPrompt) await say(params.sessionId, JSON.stringify(params.prompt))
          const sessionId = foreign ? "other-session" : params.sessionId
          for (const update of updates) await conn.sessionUpdate({ sessionId, update })
          const results = []
          for (const { command, kinds } of permissions) {
            const { outcome } = await conn.requestPermission({
              sessionId,
              toolCall: { toolCallId: randomUUID(), title: command, rawInput: { command } },
              options: kinds.map(kind => ({ optionId: kind, kind, name: kind })),
            })
            results.push(outcome)
          }
          if (results.length) await say(params.sessionId, JSON.stringify(results))
          const elicitResults = []
          for (const item of elicitations) {
            const { requestScoped, ...rest } = item
            const payload = requestScoped ? { requestId: "req-1", ...rest } : { sessionId, ...rest }
            let cancelled = false
            session.abort = () => { cancelled = true }
            const response = await conn.createElicitation(payload)
            elicitResults.push(response)
            if (cancelled || response?.action === "cancel") {
              writeFileSync(join(chats, params.sessionId), `elicit:${JSON.stringify(response)}\n`, { flag: "a" })
              if (cancelled) return { stopReason: "cancelled" }
            }
          }
          if (elicitResults.length) await say(params.sessionId, JSON.stringify(elicitResults))
          if (postTurnElicit) {
            setTimeout(async () => {
              try {
                const response = await conn.createElicitation({ sessionId, ...postTurnElicit })
                writeFileSync(join(chats, params.sessionId), `post_turn_elicit:${JSON.stringify(response)}\n`, { flag: "a" })
              } catch { /* test detached */ }
            }, 25)
          }
          return { stopReason }
        }
        if (text.includes('COMPUTER_CONFIG_TEST')) {
          const server = session.mcp.find(s => s.name === 'mikka_computer')
          await say(params.sessionId, JSON.stringify({ computer: server ? { command: server.command, args: server.args, env: Object.fromEntries(server.env.map(e => [e.name, e.value])) } : null }))
          return { stopReason: 'end_turn' }
        }
        const holdLine = text.split("\n").find(line => line.startsWith("STRESS_HOLD "))
        if (holdLine) {
          const { releaseFile, label = "hold", submit = false } = JSON.parse(holdLine.slice("STRESS_HOLD ".length))
          await say(params.sessionId, `streaming:${label} `)
          let cancelled = false
          await new Promise(resolve => {
            session.abort = () => { cancelled = true; resolve() }
            const poll = () => {
              if (cancelled || existsSync(releaseFile)) return resolve()
              setTimeout(poll, 10)
            }
            poll()
          })
          if (cancelled) return { stopReason: "cancelled", usage: { totalTokens: 15, inputTokens: 10, outputTokens: 5 } }
          if (submit) {
            const server = session.mcp.find((s) => s.name === "mikka")
            await callMcpTool({ command: server.command, args: server.args, env: Object.fromEntries(server.env.map((e) => [e.name, e.value])) }, "submit", { summary: `acp-${label}` })
          }
          await say(params.sessionId, `finished:${label}`)
          return { stopReason: "end_turn", usage: { totalTokens: 15, inputTokens: 10, outputTokens: 5 } }
        }
        const cancellation = text.includes("HANG") ? new Promise(resolve => {
          if (!text.endsWith("IGNORE_CANCEL")) session.abort = resolve
        }) : null
        await say(params.sessionId, `heard: ${text} `)
        await say(params.sessionId, "thinking ")
        await say(params.sessionId, "about it")
        if (text.endsWith("ACP_CRASH")) process.exit(1)
        if (text.includes("MODEL")) {
          const at = argv.indexOf("--model")
          await say(
            params.sessionId,
            `model: ${at >= 0 ? argv[at + 1] : "none"}`
          )
          return { stopReason: "end_turn" }
        }
        // `PLAN` sends ACP plan updates, first the plan, then a revision.
        if (text.includes("PLAN")) {
          for (const statuses of [["in_progress", "pending"], ["completed", "in_progress"]])
            await conn.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: "plan", entries: [
              { content: "Read the brief", priority: "high", status: statuses[0] },
              { content: "Write NOTES.md", priority: "medium", status: statuses[1] },
            ] } })
          return { stopReason: "end_turn" }
        }
        if (cancellation) {
          await cancellation
          return { stopReason: "cancelled", usage: { totalTokens: 17, inputTokens: 14, outputTokens: 3 } }
        }
        if (text.includes("SUBMIT")) {
          await conn.sessionUpdate({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "t1",
              title: "touch NOTES.md",
              kind: "execute",
              status: "pending",
              rawInput: { command: "touch NOTES.md" },
            },
          })
          const permission = await conn.requestPermission({
            sessionId: params.sessionId,
            toolCall: {
              toolCallId: "t1",
              title: "touch NOTES.md",
              kind: "execute",
            },
            options: [
              { optionId: "no", name: "Reject", kind: "reject_once" },
              { optionId: "yes", name: "Allow", kind: "allow_once" },
            ],
          })
          if (permission.outcome.optionId !== "yes") throw new Error("denied")
          writeFileSync("NOTES.md", "notes\n")
          await conn.sessionUpdate({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "t1",
              status: "completed",
              rawOutput: { exitCode: 0 },
            },
          })
          const server = session.mcp.find((s) => s.name === "mikka")
          await callMcpTool(
            {
              command: server.command,
              args: server.args,
              env: Object.fromEntries(server.env.map((e) => [e.name, e.value])),
            },
            "submit",
            { summary: "Wrote NOTES.md" }
          )
        }
        return {
          stopReason: "end_turn",
          usage: { totalTokens: 30, inputTokens: 20, outputTokens: 10 },
        }
      },
    }
  },
  acp.ndJsonStream(
    Writable.toWeb(process.stdout),
    Readable.toWeb(process.stdin)
  )
)
