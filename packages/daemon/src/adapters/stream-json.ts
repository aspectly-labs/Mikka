// Launch spec registry for local coding-agent CLIs that speak NDJSON
// `stream-json` over stdio:
// - `antigravity`: `agy -p <prompt> --output-format stream-json` /
//   `agy --input-format stream-json --output-format stream-json` (delegates to
//   `./antigravity.ts`, strictly ToS-compliant with zero Google/AGY token/env access)
// - `amp`: `amp -x [prompt] --stream-json`
// - `qoder_cli`: `qodercli -p [prompt] --output-format stream-json`
// - `zcode`: `zcode --prompt [prompt] --output-format stream-json`
import {
  antigravityArgv,
  type AntigravityTransportMode,
} from "./antigravity"

export type StreamJsonAgentId = "antigravity" | "amp" | "qoder_cli" | "zcode"

export interface StreamJsonArgvOptions {
  /** Override CLI binary path or name; defaults to the spec's `defaultBinary`. */
  binary?: string
  /** Transport mode (honoured by `antigravity`; other CLIs use one-shot prompt flags). */
  mode?: AntigravityTransportMode
  /** Prompt text passed to the CLI's prompt flag. */
  prompt?: string
  /** Optional model flag passed through to the CLI. */
  model?: string
  /** Optional session ID to resume via `--resume`. */
  resumeSessionId?: string
}

export interface StreamJsonAgentSpec {
  readonly id: StreamJsonAgentId
  readonly displayName: string
  /** Default CLI executable name on PATH. */
  readonly defaultBinary: string
  /** CLI flag used to pass a prompt. */
  readonly promptFlag: string
  /** Output-format flags selecting NDJSON `stream-json` output. */
  readonly streamJsonArgs: readonly string[]
  /** CLI flag used to pass a model override. */
  readonly modelFlag: string
  /** CLI flag used to resume an earlier session. */
  readonly resumeFlag: string
  /** Builds the canonical launch argv for this CLI. */
  readonly buildArgv: (options?: StreamJsonArgvOptions) => string[]
}

function buildOneShotStreamJsonArgv(
  spec: Pick<
    StreamJsonAgentSpec,
    "defaultBinary" | "promptFlag" | "streamJsonArgs" | "modelFlag" | "resumeFlag"
  >,
  options: StreamJsonArgvOptions = {}
): string[] {
  const binary = options.binary ?? spec.defaultBinary
  const argv: string[] = [binary, spec.promptFlag]
  if (options.prompt !== undefined) {
    argv.push(options.prompt)
  }
  argv.push(...spec.streamJsonArgs)
  if (options.model) {
    argv.push(spec.modelFlag, options.model)
  }
  if (options.resumeSessionId) {
    argv.push(spec.resumeFlag, options.resumeSessionId)
  }
  return argv
}

/**
 * Typed registry of local coding-agent CLIs using NDJSON `stream-json`.
 */
export const STREAM_JSON_AGENT_SPECS: Readonly<
  Record<StreamJsonAgentId, StreamJsonAgentSpec>
> = Object.freeze({
  antigravity: {
    id: "antigravity",
    displayName: "Antigravity",
    defaultBinary: "agy",
    promptFlag: "-p",
    streamJsonArgs: ["--output-format", "stream-json"],
    modelFlag: "--model",
    resumeFlag: "--resume",
    buildArgv(options: StreamJsonArgvOptions = {}): string[] {
      return antigravityArgv({
        binary: options.binary,
        mode: options.mode,
        prompt: options.prompt,
        model: options.model,
        resumeSessionId: options.resumeSessionId,
      })
    },
  },
  amp: {
    id: "amp",
    displayName: "Amp",
    defaultBinary: "amp",
    promptFlag: "-x",
    streamJsonArgs: ["--stream-json"],
    modelFlag: "--model",
    resumeFlag: "--resume",
    buildArgv(options: StreamJsonArgvOptions = {}): string[] {
      return buildOneShotStreamJsonArgv(
        {
          defaultBinary: "amp",
          promptFlag: "-x",
          streamJsonArgs: ["--stream-json"],
          modelFlag: "--model",
          resumeFlag: "--resume",
        },
        options
      )
    },
  },
  qoder_cli: {
    id: "qoder_cli",
    displayName: "Qoder CLI",
    defaultBinary: "qodercli",
    promptFlag: "-p",
    streamJsonArgs: ["--output-format", "stream-json"],
    modelFlag: "--model",
    resumeFlag: "--resume",
    buildArgv(options: StreamJsonArgvOptions = {}): string[] {
      return buildOneShotStreamJsonArgv(
        {
          defaultBinary: "qodercli",
          promptFlag: "-p",
          streamJsonArgs: ["--output-format", "stream-json"],
          modelFlag: "--model",
          resumeFlag: "--resume",
        },
        options
      )
    },
  },
  zcode: {
    id: "zcode",
    displayName: "ZCode",
    defaultBinary: "zcode",
    promptFlag: "--prompt",
    streamJsonArgs: ["--output-format", "stream-json"],
    modelFlag: "--model",
    resumeFlag: "--resume",
    buildArgv(options: StreamJsonArgvOptions = {}): string[] {
      return buildOneShotStreamJsonArgv(
        {
          defaultBinary: "zcode",
          promptFlag: "--prompt",
          streamJsonArgs: ["--output-format", "stream-json"],
          modelFlag: "--model",
          resumeFlag: "--resume",
        },
        options
      )
    },
  },
})

export const STREAM_JSON_AGENT_IDS: readonly StreamJsonAgentId[] = Object.freeze(
  Object.keys(STREAM_JSON_AGENT_SPECS) as StreamJsonAgentId[]
)

export function isStreamJsonAgentId(value: string): value is StreamJsonAgentId {
  return Object.prototype.hasOwnProperty.call(STREAM_JSON_AGENT_SPECS, value)
}

/**
 * Builds the launch argv for a registered `stream-json` coding-agent CLI.
 */
export function streamJsonAgentArgv(
  id: StreamJsonAgentId,
  options: StreamJsonArgvOptions = {}
): string[] {
  return STREAM_JSON_AGENT_SPECS[id].buildArgv(options)
}

/** Builds the launch argv for Amp (`amp -x [prompt] --stream-json`). */
export function ampStreamJsonArgv(options: StreamJsonArgvOptions = {}): string[] {
  return streamJsonAgentArgv("amp", options)
}

/** Builds the launch argv for Qoder CLI (`qodercli -p [prompt] --output-format stream-json`). */
export function qoderCliStreamJsonArgv(
  options: StreamJsonArgvOptions = {}
): string[] {
  return streamJsonAgentArgv("qoder_cli", options)
}

/** Builds the launch argv for ZCode (`zcode --prompt [prompt] --output-format stream-json`). */
export function zcodeStreamJsonArgv(
  options: StreamJsonArgvOptions = {}
): string[] {
  return streamJsonAgentArgv("zcode", options)
}
