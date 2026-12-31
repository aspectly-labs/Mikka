// Clean environment for agent CLI children and setup recipes (ADR 0009).
// Built from an allow-list; nothing from the host leaks in by default.

/** Host variables every child may see. */
export const BASE_ENV_ALLOW = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  // CLIs and setup commands must use the same network route and CA trust
  // as the daemon on managed machines and corporate networks.
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const

/**
 * Never inherited, even if an adapter declares them: host MCP / Claude
 * config, cloud and forge credentials, and the daemon's own variables.
 */
export const ENV_DENY_PATTERNS: readonly RegExp[] = [
  /^CLAUDE_/,
  /^MCP_/,
  /^ANTHROPIC_/,
  /^OPENAI_/,
  /^AWS_/,
  /^E2B_/,
  /^AZURE_/,
  /^GOOGLE_/,
  /^GCLOUD_/,
  /^CLOUDSDK_/,
  /^GITHUB_TOKEN$/,
  /^GH_TOKEN$/,
  /^NPM_TOKEN$/,
  /^MIKKA_/,
  /^ELECTRON_/,
  /^NODE_OPTIONS$/,
  /SECRET/,
  /PASSWORD/,
  /_TOKEN$/,
  /_API_KEY$/,
]

export function isDeniedEnvName(name: string): boolean {
  return ENV_DENY_PATTERNS.some((pattern) => pattern.test(name))
}

export interface ChildEnvOptions {
  host?: NodeJS.ProcessEnv
  /** Host variable names the adapter declares it needs. */
  adapterAllow?: readonly string[]
  runId?: string
}

const childHost = (host?: NodeJS.ProcessEnv) => host ?? process.env

// Claude checks cloud provider switches and bearer tokens before an API
// key. Keep ordinary machine settings, including the session directories.
const modelAuthVariables = [
  /^(?:ANTHROPIC|OPENAI|CODEX|CHATGPT)_(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|BASE_URL|CUSTOM_HEADERS)$/,
  /^ANTHROPIC_(?:PROFILE|BEDROCK_BASE_URL|VERTEX_BASE_URL|FOUNDRY_BASE_URL)$/,
  /^OPENAI_(?:ORGANIZATION|ORG_ID|PROJECT_ID)$/,
  /^CLAUDE_CODE_(?:USE_BEDROCK|USE_VERTEX|USE_FOUNDRY|PROVIDER_MANAGED_BY_HOST|OAUTH_.*|API_KEY_FILE_DESCRIPTOR|SESSION_ACCESS_TOKEN.*)$/,
]

/** Only for a hosted run with its own assigned model credential. */
export function hostedWorkerEnvironment(
  host: NodeJS.ProcessEnv = childHost(), ...overlays: (Readonly<Record<string, string | undefined>> | undefined)[]
) {
  const result: Record<string, string> = {}
  for (const source of [host, ...overlays]) {
    if (!source) continue
    for (const name of Object.keys(source)) {
      const upper = name.toUpperCase()
      if (upper === "MIKKA_MODEL_API_KEY" || modelAuthVariables.some(pattern => pattern.test(upper))) continue
      const value = source[name]
      if (typeof value === "string") result[name] = value
    }
  }
  return result
}

/** Environment for a spawned child; pass with `extendEnv: false`. */
export function buildChildEnv(
  options: ChildEnvOptions = {}
): Record<string, string> {
  const host = childHost(options.host)
  const env: Record<string, string> = {}
  for (const name of [...BASE_ENV_ALLOW, ...(options.adapterAllow ?? [])]) {
    const value = host[name]
    if (value !== undefined && !isDeniedEnvName(name)) env[name] = value
  }
  if (options.runId) env.MIKKA_RUN_ID = options.runId
  return env
}
