import assert from "node:assert/strict"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"

import { NoSandbox } from "../agents/sandbox"
import { TOOL_OUTPUT_TAIL_CHARS } from "../chunks"
import { createLogger } from "../log"
import {
  AntigravityAdapter,
  AntigravityStreamParser,
  antigravityArgv,
  formatAntigravityUserMessage,
  isAntigravityDeniedEnvName,
  sanitizeAntigravityEnv,
} from "./antigravity"
import {
  STREAM_JSON_AGENT_IDS,
  STREAM_JSON_AGENT_SPECS,
  ampStreamJsonArgv,
  isStreamJsonAgentId,
  qoderCliStreamJsonArgv,
  streamJsonAgentArgv,
  zcodeStreamJsonArgv,
  type StreamJsonAgentId,
} from "./stream-json"

describe("antigravityArgv", () => {
  test("defaults to bidirectional stream-json mode with official agy binary", () => {
    assert.deepEqual(antigravityArgv(), [
      "agy",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ])
  })

  test("builds one-shot print mode argv with -p and --output-format stream-json", () => {
    assert.deepEqual(
      antigravityArgv({
        mode: "print",
        prompt: "Fix the failing unit test",
      }),
      [
        "agy",
        "-p",
        "Fix the failing unit test",
        "--output-format",
        "stream-json",
      ]
    )
  })

  test("supports custom binary, model, and resume session id", () => {
    assert.deepEqual(
      antigravityArgv({
        binary: "/opt/homebrew/bin/agy",
        mode: "bidirectional",
        model: "gemini-2.5-pro",
        resumeSessionId: "sess_123",
      }),
      [
        "/opt/homebrew/bin/agy",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--model",
        "gemini-2.5-pro",
        "--resume",
        "sess_123",
      ]
    )
  })
})

describe("sanitizeAntigravityEnv (zero token/env leakage)", () => {
  test("strips Google, AGY, Antigravity, Gemini, OAuth, cookie, token, and key variables", () => {
    const dirty = {
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/Users/dev",
      LANG: "en_US.UTF-8",
      HTTPS_PROXY: "http://proxy.internal:8080",
      GOOGLE_APPLICATION_CREDENTIALS: "/tmp/creds.json",
      GOOGLE_OAUTH_ACCESS_TOKEN: "ya29.fake-token",
      AGY_AUTH_TOKEN: "agy-secret",
      AGY_SESSION_COOKIE: "cookie=1",
      ANTIGRAVITY_TOKEN: "secret-2",
      ANTIGRAVITY_API_KEY: "key-3",
      GEMINI_API_KEY: "AIza-fake",
      OAUTH_REFRESH_TOKEN: "refresh-fake",
      SESSION_COOKIE: "sid=abc",
      ANTHROPIC_API_KEY: "sk-ant-fake",
      OPENAI_API_KEY: "sk-openai-fake",
      GITHUB_TOKEN: "ghp_fake",
      CLAUDE_CONFIG_DIR: "/Users/dev/.claude",
      MIKKA_RUN_ID: "run_1",
      CUSTOM_BEARER: "bearer-val",
      MY_SECRET_VALUE: "s3cr3t",
      DB_PASSWORD: "pw",
    }

    const clean = sanitizeAntigravityEnv(dirty)
    assert.deepEqual(clean, {
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/Users/dev",
      LANG: "en_US.UTF-8",
      HTTPS_PROXY: "http://proxy.internal:8080",
    })
    assert.equal(isAntigravityDeniedEnvName("AGY_TOKEN"), true)
    assert.equal(isAntigravityDeniedEnvName("GOOGLE_CLOUD_PROJECT"), true)
    assert.equal(isAntigravityDeniedEnvName("PATH"), false)
  })

  test("AntigravityAdapter declares empty envAllow", () => {
    const adapter = new AntigravityAdapter({
      sandbox: new NoSandbox(),
      stateDir: "/tmp/unused",
    })
    assert.deepEqual(adapter.envAllow, [])
    assert.equal(adapter.localAgentId, "antigravity")
    assert.equal(adapter.transport, "stream-json")
  })
})

describe("AntigravityStreamParser", () => {
  test("parses chunked NDJSON stream_event deltas and closes parts cleanly", () => {
    const parser = new AntigravityStreamParser("agy")
    const lines = [
      JSON.stringify({
        type: "system",
        session_id: "agy-sess-42",
        model: "gemini-2.5-pro",
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "thinking_delta", thinking: "Checking files..." },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "Hello " },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "world!" },
        },
      }),
      // Summary assistant message should not duplicate already-streamed text
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "Hello world!" }] },
      }),
      JSON.stringify({
        type: "result",
        usage: {
          input_tokens: 120,
          output_tokens: 45,
          cache_read_input_tokens: 30,
        },
        total_cost_usd: 0.002,
      }),
    ].join("\r\n") + "\r\n"

    // Split across arbitrary byte boundaries to verify line buffering.
    const chunks = [
      ...parser.feed(lines.slice(0, 37)),
      ...parser.feed(lines.slice(37, 190)),
      ...parser.feed(lines.slice(190)),
      ...parser.flush(),
    ]

    assert.equal(parser.sessionId, "agy-sess-42")
    assert.equal(parser.runtimeModel, "gemini-2.5-pro")
    assert.equal(parser.resultError, null)
    assert.equal(parser.resultReceived, true)

    assert.deepEqual(chunks, [
      { type: "reasoning-start", id: "agy-1" },
      { type: "reasoning-delta", id: "agy-1", delta: "Checking files..." },
      { type: "reasoning-end", id: "agy-1" },
      { type: "text-start", id: "agy-2" },
      { type: "text-delta", id: "agy-2", delta: "Hello " },
      { type: "text-delta", id: "agy-2", delta: "world!" },
      { type: "text-end", id: "agy-2" },
      {
        type: "data-usage",
        data: {
          inputTokens: 120,
          outputTokens: 45,
          costUsd: 0.002,
          source: "antigravity stream-json",
          model: "gemini-2.5-pro",
          cacheReadTokens: 30,
        },
      },
    ])
  })

  test("parses non-streamed assistant messages, tool calls, tool errors, and truncates long output", () => {
    const parser = new AntigravityStreamParser("agy")
    const longOutput = "x".repeat(TOOL_OUTPUT_TAIL_CHARS + 500) + "TAIL"
    const chunks = [
      ...parser.parseLine("not-valid-json-line"),
      ...parser.parseLine(""),
      ...parser.parseLine(
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "text", text: "Running command" },
              {
                type: "tool_use",
                id: "call_1",
                name: "run_shell",
                input: { cmd: "ls" },
              },
            ],
          },
        })
      ),
      ...parser.parseLine(
        JSON.stringify({
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_1",
                content: longOutput,
              },
            ],
          },
        })
      ),
      ...parser.parseLine(
        JSON.stringify({
          type: "tool_result",
          tool_use_id: "call_2",
          is_error: true,
          content: "permission denied",
        })
      ),
      ...parser.close(),
    ]

    assert.equal(chunks[0]?.type, "text-start")
    assert.equal(chunks[1]?.type, "text-delta")
    assert.equal(chunks[2]?.type, "text-end")
    assert.deepEqual(chunks[3], {
      type: "tool-input-available",
      toolCallId: "call_1",
      toolName: "run_shell",
      input: { cmd: "ls" },
    })
    assert.equal(chunks[4]?.type, "tool-output-available")
    if (chunks[4]?.type === "tool-output-available") {
      assert.equal(chunks[4].toolCallId, "call_1")
      assert.equal(chunks[4].outputTruncated, true)
      assert.equal(
        typeof chunks[4].output === "string" && chunks[4].output.endsWith("TAIL"),
        true
      )
      assert.equal(
        typeof chunks[4].output === "string" && chunks[4].output.length,
        TOOL_OUTPUT_TAIL_CHARS
      )
    }
    assert.deepEqual(chunks[5], {
      type: "tool-output-error",
      toolCallId: "call_2",
      errorText: "permission denied",
    })
  })

  test("records error events and result errors", () => {
    const parser = new AntigravityStreamParser("agy")
    parser.parseLine(
      JSON.stringify({
        type: "result",
        is_error: true,
        error: "Rate limit exceeded",
      })
    )
    assert.equal(parser.resultError, "Rate limit exceeded")
  })
})

describe("AntigravityAdapter process integration", () => {
  test("spawns official binary in print mode with sanitized env and parses NDJSON", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mikka-agy-test-"))
    t.after(() => rm(dir, { recursive: true, force: true }))

    const fakeAgy = join(dir, "fake-agy.mjs")
    await writeFile(
      fakeAgy,
      [
        `#!${process.execPath}`,
        `const leaked = Object.keys(process.env).filter(k => /AGY|ANTIGRAVITY|GOOGLE|GEMINI|OAUTH|TOKEN|SECRET|API_KEY|COOKIE/i.test(k));`,
        `console.log(JSON.stringify({ type: "system", session_id: "agy-print-1", model: "gemini-2.5-pro" }));`,
        `console.log(JSON.stringify({ type: "text_delta", text: JSON.stringify({ argv: process.argv.slice(2), leaked }) }));`,
        `console.log(JSON.stringify({ type: "result", usage: { input_tokens: 10, output_tokens: 5 } }));`,
      ].join("\n"),
      "utf8"
    )
    await chmod(fakeAgy, 0o755)

    const adapter = new AntigravityAdapter({
      sandbox: new NoSandbox(),
      stateDir: join(dir, "state"),
      binary: fakeAgy,
      mode: "print",
    })

    const session = await adapter.start({
      runId: "run_agy_print",
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        GOOGLE_OAUTH_ACCESS_TOKEN: "should-never-leak",
        AGY_TOKEN: "should-never-leak",
        ANTIGRAVITY_COOKIE: "should-never-leak",
        GEMINI_API_KEY: "should-never-leak",
      },
      log: createLogger({ level: "silent" }),
      prompt: "Say hello",
      model: "gemini-2.5-pro",
    })

    const textParts: string[] = []
    let exitOutcome: string | undefined
    for await (const event of session.events()) {
      if (event.type === "chunk" && event.chunk.type === "text-delta") {
        textParts.push(event.chunk.delta)
      }
      if (event.type === "exit") {
        exitOutcome = event.outcome
      }
    }

    assert.equal(exitOutcome, "succeeded")
    assert.equal(session.sessionId, "agy-print-1")
    assert.equal(session.runtimeModel, "gemini-2.5-pro")
    const observed = JSON.parse(textParts.join("")) as {
      argv: string[]
      leaked: string[]
    }
    assert.deepEqual(observed.argv, [
      "-p",
      "Say hello",
      "--output-format",
      "stream-json",
      "--model",
      "gemini-2.5-pro",
    ])
    assert.deepEqual(observed.leaked, [])
  })

  test("supports bidirectional stream-json stdin/stdout messaging", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mikka-agy-bidi-"))
    t.after(() => rm(dir, { recursive: true, force: true }))

    const fakeAgy = join(dir, "fake-agy-bidi.mjs")
    await writeFile(
      fakeAgy,
      [
        `#!${process.execPath}`,
        `import readline from "node:readline";`,
        `const rl = readline.createInterface({ input: process.stdin });`,
        `let count = 0;`,
        `rl.on("line", (line) => {`,
        `  const msg = JSON.parse(line);`,
        `  count++;`,
        `  console.log(JSON.stringify({ type: "text_delta", text: "echo:" + msg.message.content }));`,
        `  if (count >= 2) {`,
        `    console.log(JSON.stringify({ type: "result" }));`,
        `    process.exit(0);`,
        `  }`,
        `});`,
      ].join("\n"),
      "utf8"
    )
    await chmod(fakeAgy, 0o755)

    const adapter = new AntigravityAdapter({
      sandbox: new NoSandbox(),
      stateDir: join(dir, "state"),
      binary: fakeAgy,
      mode: "bidirectional",
    })

    const session = await adapter.start({
      runId: "run_agy_bidi",
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: dir },
      log: createLogger({ level: "silent" }),
      prompt: "first",
    })

    await session.send("second")

    const deltas: string[] = []
    let outcome: string | undefined
    for await (const event of session.events()) {
      if (event.type === "chunk" && event.chunk.type === "text-delta") {
        deltas.push(event.chunk.delta)
      }
      if (event.type === "exit") {
        outcome = event.outcome
      }
    }

    assert.equal(outcome, "succeeded")
    assert.deepEqual(deltas, ["echo:first", "echo:second"])
    assert.equal(
      formatAntigravityUserMessage("hi"),
      '{"type":"user","message":{"role":"user","content":"hi"}}\n'
    )
  })
})

describe("STREAM_JSON_AGENT_SPECS and streamJsonAgentArgv", () => {
  test("registers antigravity, amp, qoder_cli, and zcode stream-json CLIs", () => {
    const expectedIds: readonly StreamJsonAgentId[] = [
      "antigravity",
      "amp",
      "qoder_cli",
      "zcode",
    ]
    assert.deepEqual(STREAM_JSON_AGENT_IDS, expectedIds)
    for (const id of expectedIds) {
      assert.equal(isStreamJsonAgentId(id), true)
      assert.equal(STREAM_JSON_AGENT_SPECS[id].id, id)
    }
    assert.equal(isStreamJsonAgentId("unknown"), false)
  })

  test("delegates antigravity spec directly to ToS-compliant antigravityArgv", () => {
    assert.deepEqual(streamJsonAgentArgv("antigravity"), [
      "agy",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ])
    assert.deepEqual(
      streamJsonAgentArgv("antigravity", {
        mode: "print",
        prompt: "Check status",
        model: "gemini-2.5-pro",
      }),
      [
        "agy",
        "-p",
        "Check status",
        "--output-format",
        "stream-json",
        "--model",
        "gemini-2.5-pro",
      ]
    )
  })

  test("builds amp (`amp -x`) stream-json launch argv", () => {
    assert.deepEqual(ampStreamJsonArgv(), ["amp", "-x", "--stream-json"])
    assert.deepEqual(
      streamJsonAgentArgv("amp", {
        binary: "/usr/local/bin/amp",
        prompt: "Fix lint errors",
        model: "claude-sonnet",
        resumeSessionId: "amp_sess_1",
      }),
      [
        "/usr/local/bin/amp",
        "-x",
        "Fix lint errors",
        "--stream-json",
        "--model",
        "claude-sonnet",
        "--resume",
        "amp_sess_1",
      ]
    )
  })

  test("builds qoder_cli (`qodercli -p`) stream-json launch argv", () => {
    assert.deepEqual(qoderCliStreamJsonArgv(), [
      "qodercli",
      "-p",
      "--output-format",
      "stream-json",
    ])
    assert.deepEqual(
      streamJsonAgentArgv("qoder_cli", {
        binary: "/opt/homebrew/bin/qodercli",
        prompt: "Refactor parser",
        model: "qoder-pro",
        resumeSessionId: "qoder_sess_2",
      }),
      [
        "/opt/homebrew/bin/qodercli",
        "-p",
        "Refactor parser",
        "--output-format",
        "stream-json",
        "--model",
        "qoder-pro",
        "--resume",
        "qoder_sess_2",
      ]
    )
  })

  test("builds zcode (`zcode --prompt`) stream-json launch argv", () => {
    assert.deepEqual(zcodeStreamJsonArgv(), [
      "zcode",
      "--prompt",
      "--output-format",
      "stream-json",
    ])
    assert.deepEqual(
      streamJsonAgentArgv("zcode", {
        binary: "/usr/local/bin/zcode",
        prompt: "Add unit tests",
        model: "glm-5",
        resumeSessionId: "zcode_sess_3",
      }),
      [
        "/usr/local/bin/zcode",
        "--prompt",
        "Add unit tests",
        "--output-format",
        "stream-json",
        "--model",
        "glm-5",
        "--resume",
        "zcode_sess_3",
      ]
    )
  })
})
