import { policySnapshotHash } from '@mikka/protocol/node-policy-snapshot'
import { PERSONAL_MESSAGE_INSTRUCTIONS } from '@mikka/protocol/personal-agent-message'
import { existingThreadPull, threadPullIdentity } from '@mikka/protocol/run'
import { prepareGitHubEnvironment, type RunGitHub } from './github-runtime'
import { runAppsHost, type RunApps, type RunMcp } from './run-apps'
// What every real harness adapter needs about one run: its declared policy
// (what it writes and reaches; runs use no sandbox, decision 2026-11-01-2335),
// the Mikka MCP server (hand-in tools) and the handoff file it writes, and
// the instructions that tell the agent how a run ends.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

import type { Harness, RunKind } from "@mikka/protocol"
import { runQuestion, runRepositorySelection, runVisualEvidence, type RunQuestion } from "@mikka/protocol/run"
import { planHandoff, planSplitProblem } from "@mikka/protocol/plan"
import {
  MAX_PROFILE_SKILL_INSTRUCTIONS_LENGTH,
  MAX_PROFILE_SKILLS_PER_RUN,
  PROFILE_SKILLS_DIR,
  PROFILE_SKILL_MANIFEST_FILE,
  SKILL_BODY_FILE,
  SKILLS_DIR,
  profileRunSkillSchema,
  skillMarkdown,
  skillPromptPlan,
  skillSlug,
  skillsPromptSection,
  type ProfileRunSkill,
  type RunSkill,
  type SkillAssignmentReceipt,
} from "@mikka/protocol/skill"
import { verifyAssignedSkills, verifyMountedSkill } from '@mikka/protocol/node-skill-artifact'

import type { AgentReport, ExitEvent } from "../adapters/types"
import { assertSafeId } from "../ids"
import type { Logger } from "../log"
import { daemonPaths } from "../paths"
import {
  policyInstructions,
  runPolicy,
  type RunPolicy,
} from "../permissions"
import { CAPTURES_DIR } from "../captures"
import { ownDir } from "./harness-home"
import type { SandboxPolicy } from "./sandbox"
import { localGitOrigin } from './local-git-origin'

/**
 * Model API and login domains per harness: always reachable from that
 * harness's sandbox (ADR 0009), whatever the repo's list says.
 */
export const HARNESS_DOMAINS: Record<Exclude<Harness, "mock">, string[]> = {
  claude_code: [
    "anthropic.com",
    "*.anthropic.com",
    "claude.ai",
    "*.claude.ai",
    "claude.com",
    "*.claude.com",
  ],
  codex: ["openai.com", "*.openai.com", "chatgpt.com", "*.chatgpt.com"],
  cursor: [
    "cursor.sh",
    "*.cursor.sh",
    "cursor.com",
    "*.cursor.com",
    "cursorapi.com",
    "*.cursorapi.com",
  ],
}

export const MCP_SERVER_SCRIPT = resolve(import.meta.dirname, "mikka-mcp.mjs")

/** Name of the MCP server in every harness's config (`mcp__mikka__submit`). */
export const MCP_SERVER_NAME = "mikka"
export const COMPUTER_MCP_SERVER_NAME = "mikka_computer"

/**
 * Git runs auto maintenance after commit, fetch and merge (gc; since 2.56 also
 * pack-refs and repack by default). It would rewrite the shared clone cache
 * outside this run's git dir, which the run may not write; the daemon
 * maintains the cache. Set as GIT_CONFIG_COUNT entries, which survive a
 * wrapper that replaces GIT_CONFIG_PARAMETERS.
 */
const RUN_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [["maintenance.auto", "false"], ["gc.auto", "0"]]

function withGitConfig(env: Record<string, string>, entries: ReadonlyArray<readonly [string, string]>): Record<string, string> {
  const start = Number(env.GIT_CONFIG_COUNT ?? 0)
  const out: Record<string, string> = { ...env, GIT_CONFIG_COUNT: String(start + entries.length) }
  entries.forEach(([key, value], i) => { out[`GIT_CONFIG_KEY_${start + i}`] = key; out[`GIT_CONFIG_VALUE_${start + i}`] = value })
  return out
}

export interface McpServerSpec {
  command: string
  args: string[]
  env: Record<string, string>
}

/** Trusted daemon callback, evaluated separately for each local run. */
export type ComputerSpecProvider = (runId: string, policy?: RunPolicy) => McpServerSpec | undefined

export interface RunContextOptions {
  github?: RunGitHub
  /** Local daemon-owned native gh config, never supplied by an assignment. */
  githubEnvironment?: Record<string, string>
  /** The run's app entries; their Mikka server host joins the sandbox's reachable hosts. */
  apps?: RunApps
  mcp?: RunMcp
  /** Acceptance-only loopback receiver supplied by the host, never a task variable. */
  mcpHttpObservationUrl?: string
  githubRuntime?: { nodeBinary: string; ghBinary: string }
  /** A task VM uses its ordinary HOME, git and gh environment. */
  machineEnvironment?: true
  /** Clean caller PATH, before adding a run-local gh wrapper. */
  childPath?: string
  /** Only the host may advertise this bound control-channel capability. */
  mailboxEnabled?: boolean
  harness: Exclude<Harness, "mock">
  /** What the run is for; `plan` runs are told to write a spec (ADR ORV-205). */
  kind?: RunKind
  standaloneThread?: string
  factoryCheck?: import('@mikka/protocol').RunAssignment['factoryCheck']
  verifyCommand?: string
  worktree: string
  /** Extra domains for this run (the repo's allow-list). */
  networkAllow?: readonly string[]
  /** Where this machine's harness reaches its API, beyond the vendor's own hosts. */
  harnessDomains?: readonly string[]
  /** The workspace's agent policy (ADR 0028); defaults when absent. */
  policy?: RunPolicy
  /** Host-verified final policy binding, checked before any run files exist. */
  policyHash?: string
  /** The skills the run was given; none when the assignment carries none. */
  skills?: readonly RunSkill[]
  skillReceipt?: SkillAssignmentReceipt
  /** Frozen Profile capabilities whose bodies the `load_skill` tool serves. */
  profileSkills?: readonly ProfileRunSkill[]
  /** Repository Skill names the Profile declared; pinned from this checkout. */
  repositorySkills?: readonly string[]
  /** Extra writable paths (the harness's own session store). */
  extraWrite?: readonly string[]
  /** Per-worktree git metadata, object store and this run's branch ref. */
  gitWritePaths?: readonly string[]
  /**
   * The run's own dir in the daemon's state dir (handoff file, temp files,
   * the harness's per-run home). Writable from the sandbox; nothing the
   * daemon later executes lives there.
   */
  runDir: string
  /** The daemon's data dir; its secrets are unreadable (`daemonSecrets`). */
  privateDir: string
  /** Node binary for the MCP server; defaults to the daemon's own. */
  nodeBinary?: string
}

/** Recorded by `mikka-mcp.mjs`. */
interface HandoffFile {
  repositorySelection?: unknown
  verificationCommand?: AgentReport['verificationCommand']
  kind: "submit" | "ask" | "blocked"
  summary?: string
  nextStep?: string | null
  openQuestions?: string[]
  question?: RunQuestion
  blockedOn?: string
  existingThreadPull?: unknown
  awaitingCi?: unknown
  /** A planning hand-in; see `planFromHandoff`. */
  plan?: unknown
  /** Per acceptance criterion, with the evidence the agent saw. */
  criteria?: unknown
  visualEvidence?: AgentReport["visualEvidence"]
  reviewVerdict?: AgentReport["reviewVerdict"]
  previewDatabaseBranch?: unknown
}

/**
 * Credential stores no agent may read, whatever its harness: with reads
 * open, a file copied into the worktree would leave with the push.
 * (Keychain items are read through securityd, not these files.)
 */
export function credentialDenyRead(
  /** Its own login stays readable; null (verify) hides every harness login. */
  harness: Exclude<Harness, "mock"> | null,
  home = homedir(),
): string[] {
  return [
    ".ssh",
    ".aws",
    ".gnupg",
    ".netrc",
    ".docker/config.json",
    ".kube",
    ".config/gcloud",
    ".config/gh",
    ".npmrc",
    ".git-credentials",
    ".pypirc",
    ".cargo/credentials.toml",
    ".gem/credentials",
    // Other harnesses' logins; each harness still reads its own.
    ...(harness === "codex" ? [] : [".codex/auth.json"]),
    ...(harness === "claude_code" ? [] : [".claude/.credentials.json"]),
  ].map((path) => join(home, path))
}

/**
 * The daemon's own files no agent may read: the RPC secret, the device
 * credential, the run journal (run tokens), queued uploads, logs.
 *
 * The whole data dir cannot be denied with this run's dirs allowed back:
 * Cursor stats the parents of its data dir and gives up when it cannot.
 */
export function daemonSecrets(dataDir: string): string[] {
  const paths = daemonPaths(realpathSync(dataDir))
  return [
    paths.secret,
    paths.device,
    paths.journal,
    paths.outbox,
    paths.logs,
    paths.devRepos,
    join(paths.adapterState, "pids"),
  ]
}

/** Where one run's daemon-side files live under an adapter's state dir. */
export function runPaths(stateDir: string, runId: string) {
  const id = assertSafeId("run id", runId)
  return {
    /** The daemon's data dir (`stateDir` is `<dataDir>/adapters`). */
    privateDir: resolve(stateDir, ".."),
    /** Writable from the sandbox. */
    runDir: join(stateDir, "runs", id),
    /** Daemon only. */
    pidFile: join(stateDir, "pids", `${id}.pgid`),
  }
}

/** A declared repository Skill from this checkout's standard directories.
 * Precedence is fixed, symlinks and hard links are refused, and an unsafe
 * entry wins over a same-named one elsewhere rather than being skipped. */
function repositorySkill(worktree: string, slug: string): ProfileSkillManifestEntry {
  const id = `repository:${slug}`
  const missing = (reason: string): ProfileSkillManifestEntry => ({ id, name: slug, description: '', source: 'repository', digest: null, instructions: null, available: false, reason })
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) return missing('invalid')
  for (const root of ['.claude/skills', '.agents/skills']) {
    const file = join(worktree, root, slug, SKILL_BODY_FILE)
    const meta = lstatSync(file, { throwIfNoEntry: false })
    if (!meta) continue
    if (!meta.isFile() || meta.isSymbolicLink() || meta.nlink !== 1 ||
      meta.size < 1 || meta.size > MAX_PROFILE_SKILL_INSTRUCTIONS_LENGTH) return missing('invalid')
    let body: string
    try {
      const bytes = readFileSync(file)
      if (bytes.length !== meta.size || bytes.includes(0)) return missing('invalid')
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (!decoded.trim()) return missing('invalid')
      body = decoded
    } catch { return missing('invalid') }
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body)?.[1] ?? ''
    const declaredName = /^name:\s*([^\r\n]+)$/m.exec(frontmatter)?.[1]?.trim().replace(/^["']|["']$/g, '')
    const description = /^description:\s*([^\r\n]+)$/m.exec(frontmatter)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? ''
    return {
      id, name: (declaredName || slug).slice(0, 80), description: description.slice(0, 500), source: 'repository',
      digest: createHash('sha256').update(body, 'utf8').digest('hex'), instructions: body, available: true,
    }
  }
  return missing('not_found')
}

/** Write the manifest `load_skill` reads. Preparation has no checkout yet, so
 * it lists declared repository names as pending; the final RunContext rewrites
 * the manifest after the clone with the pinned bodies. Writes are atomic, and
 * the directory is created before the MCP child resolves it. */
function writeProfileSkillManifest(options: RunContextOptions, runDir: string, worktree: string, includeRepository: boolean) {
  const assigned = (options.profileSkills ?? []).map(skill => profileRunSkillSchema.parse(skill))
  const declared = [...new Set(options.repositorySkills ?? [])]
  if (assigned.length === 0 && declared.length === 0) return
  if (assigned.length > MAX_PROFILE_SKILLS_PER_RUN || declared.length > MAX_PROFILE_SKILLS_PER_RUN) throw new Error('Profile Skill assignment limit')
  const entries: ProfileSkillManifestEntry[] = []
  for (const skill of assigned) {
    const digest = createHash('sha256').update(skill.instructions, 'utf8').digest('hex')
    if (digest !== skill.digest) throw new Error('Profile Skill artifact digest mismatch')
    entries.push({ id: skill.id, name: skill.name, description: skill.description, source: skill.source, digest, instructions: skill.instructions, available: true })
  }
  for (const slug of declared) entries.push(includeRepository ? repositorySkill(worktree, slug)
    : { id: `repository:${slug}`, name: slug, description: '', source: 'repository', digest: null, instructions: null, available: false, reason: 'pending' })
  const unique = [...new Map(entries.map(entry => [entry.id, entry])).values()]
  const dir = join(runDir, PROFILE_SKILLS_DIR)
  ownDir(dir)
  const manifest = { version: 1, skills: unique }
  const file = join(dir, PROFILE_SKILL_MANIFEST_FILE)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(manifest)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
}

/** Only run-owned files and fixed MCP configuration. It does not stat or create
 * the future checkout; the final RunContext still validates realpath and Git. */
export function prepareRunContextFiles(options: RunContextOptions) {
  if (options.policyHash && (!options.policy || policySnapshotHash(options.policy) !== options.policyHash)) throw new Error('Run child policy hash mismatch')
  ownDir(options.runDir)
  const runDir = realpathSync(options.runDir)
  const files = { worktree: resolve(options.worktree), runDir, handoffFile: join(runDir, 'handoff.json'),
    tmpDir: join(runDir, 'tmp'), capturesDir: join(runDir, CAPTURES_DIR) }
  ownDir(files.tmpDir); ownDir(files.capturesDir)
  // The prewarmed MCP child resolves this directory at construction; it must
  // exist before the future checkout is ready. Assigned bodies are frozen
  // already, so writing them here changes nothing later.
  writeProfileSkillManifest(options, runDir, files.worktree, false)
  return { ...files, mcpServer: () => runMcpServer(options, files),
    tempEnv: (): Record<string, string> => options.policyHash ? { MIKKA_POLICY_HASH: options.policyHash } : {} }
}

function decisionMcpEnvironment(mcp: RunContextOptions['mcp']): Record<string, string> {
  // Override any inherited parent even when this run has no tracing carrier.
  return { MIKKA_DECISION_MCP_TRACEPARENT: mcp?.traceparent ?? '', ...(mcp ? {
    MIKKA_DECISION_MCP_URL: mcp.url, MIKKA_DECISION_MCP_TOKEN: mcp.token,
    ...(mcp.decisionCatalogue ? { MIKKA_DECISION_MCP_CATALOGUE: JSON.stringify(mcp.decisionCatalogue) } : {}),
  } : {}) }
}

/** What `load_skill` may serve; `instructions` is null when the source was
 * declared but is unavailable in this checkout. */
type ProfileSkillManifestEntry = {
  id: string
  name: string
  description: string
  source: 'official' | 'personal' | 'workspace' | 'repository'
  digest: string | null
  instructions: string | null
  available: boolean
  reason?: string
}

export function runMcpProfile(options: RunContextOptions) {
  const repositorySelection = !options.factoryCheck && ['implement', 'fix'].includes(options.kind ?? '')
  const readOnlyInspection = !options.factoryCheck && ['implement', 'fix', 'plan'].includes(options.kind ?? '') && runPolicy(options.policy).readOnly === true
  return {
    captures: true, repositorySelection,
    artifactInspection: Boolean(options.factoryCheck?.reportOnly || readOnlyInspection),
    factoryVerify: Boolean(options.factoryCheck && (!options.factoryCheck.reportOnly || options.factoryCheck.inferCommand)),
    profileSkills: Boolean(options.profileSkills?.length || options.repositorySkills?.length),
    decisionCatalogue: options.mcp?.decisionCatalogue ? JSON.stringify(options.mcp.decisionCatalogue) : undefined,
  }
}

function runMcpServer(options: RunContextOptions, files: Pick<RunContext, 'worktree' | 'handoffFile' | 'capturesDir' | 'tmpDir' | 'runDir'>): McpServerSpec {
    const command = options.nodeBinary ?? process.execPath
    const profile = runMcpProfile(options)
    return {
      command,
      args: [
        MCP_SERVER_SCRIPT, "--handoff", files.handoffFile,
        "--captures", files.capturesDir, "--capture-root", files.worktree, "--capture-root", files.tmpDir,
        ...(profile.profileSkills ? ['--profile-skills', join(files.runDir, PROFILE_SKILLS_DIR)] : []),
        ...(profile.factoryVerify && options.factoryCheck ? ['--factory-verify', JSON.stringify({ cwd: files.worktree, command: options.verifyCommand ?? null, infer: options.factoryCheck.inferCommand })] : []),
        ...(profile.artifactInspection ? ['--factory-artifacts', files.worktree] : []),
        ...(profile.repositorySelection ? ['--repository-selection', files.worktree] : []),
      ],
      // Inside Electron, `process.execPath` is the app; run it as plain Node.
      env: { ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}), ...decisionMcpEnvironment(options.mcp),
        ...(options.mcpHttpObservationUrl ? { MIKKA_MCP_HTTP_OBSERVATION_URL: options.mcpHttpObservationUrl } : {}) },
    }
}

/** Identical backend inputs for the stdio and late-bound SDK transports. */
export function runMcpBackendContext(options: RunContextOptions, files: Pick<RunContext, 'worktree' | 'handoffFile' | 'capturesDir' | 'tmpDir' | 'runDir'>,
  env: Record<string, string | undefined>) {
  const profile = runMcpProfile(options)
  return {
    handoffFile: files.handoffFile, capturesDir: files.capturesDir, captureRoots: [files.worktree, files.tmpDir],
    ...(profile.repositorySelection ? { repositoryRoot: files.worktree } : {}),
    ...(profile.artifactInspection ? { artifactRoot: files.worktree } : {}),
    ...(profile.profileSkills ? { profileSkillsDir: join(files.runDir, PROFILE_SKILLS_DIR) } : {}),
    ...(profile.factoryVerify && options.factoryCheck ? {
      factoryVerify: { cwd: files.worktree, command: options.verifyCommand ?? null, infer: options.factoryCheck.inferCommand },
    } : {}),
    ...(options.mcp ? { decisionUrl: options.mcp.url, decisionToken: options.mcp.token, decisionTraceparent: options.mcp.traceparent,
      ...(options.mcp.decisionCatalogue ? { decisionCatalogue: JSON.stringify(options.mcp.decisionCatalogue) } : {}) } : {}),
    ...(options.mcpHttpObservationUrl ? { observationUrl: options.mcpHttpObservationUrl } : {}),
    env,
  }
}

export class RunContext {
  private githubEnv: Record<string, string> = {}
  /** Real path of the worktree (macOS: `/tmp` is `/private/tmp`). */
  readonly worktree: string
  /** The worktree's own git administration (`<repo>/.git/worktrees/<name>`). */
  readonly gitDir: string
  readonly runDir: string
  readonly handoffFile: string
  /**
   * Where this run's skills are written, inside the run dir rather than the
   * worktree: a skill in the worktree would show up in `git status` and be
   * committed with the run's changes, ending up in the pull request.
   */
  readonly skillsDir: string
  /** Scratch dir for the CLI's own temp files (writable, never committed). */
  readonly tmpDir: string
  /** Screenshots and recordings `submit_capture` queued; the daemon uploads them (`captures.ts`). */
  readonly capturesDir: string
  /** The run's pinned Profile Skills and the manifest the `load_skill` tool reads. */
  readonly profileSkillsDir: string

  constructor(private readonly options: RunContextOptions) {
    if (options.policyHash && (!options.policy || policySnapshotHash(options.policy) !== options.policyHash)) throw new Error('Run child policy hash mismatch')
    this.worktree = realpathSync(options.worktree)
    this.gitDir = realpathSync(
      execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
        cwd: this.worktree,
        encoding: "utf8",
      }).trim(),
    )
    // The run dir is the agent's to write: never follow what it put there.
    ownDir(options.runDir)
    this.runDir = realpathSync(options.runDir)
    this.handoffFile = join(this.runDir, "handoff.json")
    this.skillsDir = join(this.runDir, SKILLS_DIR)
    this.tmpDir = join(this.runDir, "tmp")
    ownDir(this.tmpDir)
    this.capturesDir = join(this.runDir, CAPTURES_DIR)
    ownDir(this.capturesDir)
    this.profileSkillsDir = join(this.runDir, PROFILE_SKILLS_DIR)
    this.writeSkills()
    this.writeProfileSkills()
    // The owner's own GitHub credential reaches every run that has one, read-only and plan runs included.
    if (options.github && !options.machineEnvironment) {
      this.githubEnv = options.githubEnvironment ?? prepareGitHubEnvironment(this.runDir, options.github, options.childPath ?? process.env.PATH ?? '', options.githubRuntime)
    }
  }

  /**
   * Writes the run's skills as files the agent can read, next to the copy
   * that goes into its instructions. Two skills whose names reduce to the
   * same slug share a directory, so a repeat gets a numbered one.
   */
  private writeSkills(): void {
    const skills = this.options.skills ?? []
    verifyAssignedSkills(skills, this.options.skillReceipt)
    if (skills.length === 0) return
    ownDir(this.skillsDir)
    const taken = new Set<string>()
    for (const skill of skills) {
      const base = skillSlug(skill.name)
      let slug = base
      for (let n = 2; taken.has(slug); n += 1) slug = `${base}-${n}`
      taken.add(slug)
      const dir = join(this.skillsDir, slug)
      if (this.options.skillReceipt) {
        const existing = lstatSync(dir, { throwIfNoEntry:false })
        if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) throw new Error('Unsafe Skill artifact directory')
        const file = lstatSync(join(dir, SKILL_BODY_FILE), { throwIfNoEntry:false })
        if (file && (!file.isFile() || file.isSymbolicLink() || file.nlink!==1)) throw new Error('Unsafe Skill artifact file')
      }
      mkdirSync(dir, { recursive: true })
      const bodyFile=join(dir,SKILL_BODY_FILE)
      if (this.options.skillReceipt) {
        // Never truncate a previous inode. Existing pinned bytes are read-only;
        // a new pathname uses exclusive creation, rejecting a raced-in link.
        if (!lstatSync(bodyFile,{throwIfNoEntry:false})) writeFileSync(bodyFile,skillMarkdown(skill),{encoding:'utf8',flag:'wx',mode:0o600})
      } else writeFileSync(bodyFile, skillMarkdown(skill), "utf8")
      if (this.options.skillReceipt) verifyMountedSkill(join(dir, SKILL_BODY_FILE), this.options.skillReceipt)
      for (const file of skill.files) {
        const target = resolve(dir, file.path)
        // The path schema already refuses `..`, a leading `/` and a
        // backslash; this is the belt to that braces.
        if (!target.startsWith(`${dir}/`)) continue
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, file.content, "utf8")
      }
    }
  }

  /**
   * The run's Profile Skills: metadata and the exact pinned bodies, plus the
   * repository-declared names this checkout actually contains. The brief has
   * only metadata; `load_skill` reads this manifest. Nothing is written into
   * the worktree, and a repository file is pinned once at start so a later
   * edit cannot change what the agent loads.
   */
  private writeProfileSkills(): void {
    writeProfileSkillManifest(this.options, this.runDir, this.worktree, true)
  }

  get harness() {
    return this.options.harness
  }

  policy(): SandboxPolicy {
    // A read-only check (ADR 0046) may read the worktree but not change it:
    // the run dir stays writable so its handoff still lands, and the
    // worktree moves from `allowWrite` to `denyWrite`.
    const readOnly = runPolicy(this.options.policy).readOnly === true
    const fixtureOrigin = this.options.github?.repository === 'mikka-e2e/core-loop' && this.agentDelivers ? localGitOrigin() : undefined
    return {
      allowWrite: [
        ...(readOnly ? [] : [this.worktree, ...(this.options.gitWritePaths ?? [])]),
        this.runDir,
        ...(this.options.extraWrite ?? []),
        ...(fixtureOrigin ? [fixtureOrigin] : []),
      ],
      // The daemon runs git here after the agent: the `.git` file (which
      // says where the repo is) stays read-only. Only the daemon-validated
      // per-worktree administration and object/ref paths are writable.
      denyWrite: [
        // The fixture's refs/objects are writable for push; its configuration
        // and hooks must remain host-owned because fixture verification runs Git.
        ...(fixtureOrigin ? [join(fixtureOrigin, 'config'), join(fixtureOrigin, 'hooks')] : []),
        join(this.worktree, ".git"),
        join(this.gitDir, "commondir"),
        join(this.gitDir, "gitdir"),
        join(this.gitDir, "config.worktree"),
        // A repository's config and hooks in the shared clone, outside the
        // working directory, are declared read-only here too.
        ...(this.options.gitWritePaths?.length ? [join(this.gitDir, "..", "..", "config"), join(this.gitDir, "..", "..", "hooks")] : []),
        ...(readOnly ? [this.worktree, ...(this.options.gitWritePaths ?? [])] : []),
      ],
      denyRead: [
        ...credentialDenyRead(this.options.harness),
        ...daemonSecrets(this.options.privateDir),
      ],
      allowDomains: [
        ...HARNESS_DOMAINS[this.options.harness],
        ...(this.options.harnessDomains ?? []),
        ...(runAppsHost(this.options.apps) ? [runAppsHost(this.options.apps)!] : []),
        ...(this.options.mcp ? [new URL(this.options.mcp.url).host] : []),
        // Network access is open for every run (ADR 2026-11-27-1615).
        "*",
      ],
    }
  }

  /**
   * The run's rules for the agent, with this workspace's permissions and the
   * workspace's skills. A skill body that fits the prompt budget is inlined,
   * so a harness that reads nothing but its prompt still applies it; one that
   * does not is listed by description, and the file holding its text is named
   * (`skillBodyPath`). The directory is named so attached files can be opened.
   */
  instructions(lifecycle?: 'goal'): string {
    // The same pure plan the report is derived from, so what the app shows and
    // what the agent was given cannot disagree.
    const skills = skillsPromptSection(
      this.options.skills ?? [],
      this.skillsDir,
      skillPromptPlan(this.options.skills ?? []),
    )
    return [
      runInstructions(this.worktree, this.options.policy, this.options.github, this.options.kind, lifecycle, this.options.standaloneThread),
      this.options.kind === "plan" ? planInstructions() : "",
      skills,
      PERSONAL_MESSAGE_INSTRUCTIONS,
      this.options.mailboxEnabled ? 'The supplied mailbox tools use this run’s existing authority. Use stable keys, explicit inbox/ACK; queued or acknowledged never means executed. Do not poll or infer approval.' : '',
    ]
      .filter(Boolean)
      .join("\n\n")
  }

  /** Kept in child-process environments; never in a repository or handoff file. */
  decisionMcpEnv(): Record<string, string> {
    return decisionMcpEnvironment(this.options.mcp)
  }

  mcpServer(): McpServerSpec {
    return runMcpServer(this.options, this)
  }

  /**
   * Temp locations for the CLI and its shells, all inside `tmpDir`:
   * a wrapper's own TMPDIR is not inherited by every harness shell,
   * and zsh writes here-docs to `$TMPPREFIX` (default `/tmp/zsh`).
   */
  tempEnv(): Record<string, string> {
    if (this.options.machineEnvironment) return this.options.policyHash ? { MIKKA_POLICY_HASH: this.options.policyHash } : {}
    return { TMPDIR: this.tmpDir, TMPPREFIX: join(this.tmpDir, "zsh"), ...withGitConfig(this.githubEnv, RUN_GIT_CONFIG), ...(this.options.policyHash ? { MIKKA_POLICY_HASH: this.options.policyHash } : {}) }
  }

  /**
   * The agent delivers this run itself: it commits, pushes to the task
   * branch and opens the pull request with the owner's own GitHub credential.
   * A read-only or plan run, or one without a task branch, delivers nothing.
   */
  get agentDelivers(): boolean {
    return delivers(this.options.github, this.options.policy, this.options.kind)
  }

  /** A hand-in from an earlier session would end this one at once. */
  clearHandoff() {
    rmSync(this.handoffFile, { force: true })
  }

  /** The agent's hand-in as the session's exit, or null if it made none. */
  readHandoff(log?: Logger): ExitEvent | null {
    const stat = lstatSync(this.handoffFile, { throwIfNoEntry: false })
    if (!stat) return null
    let file: HandoffFile
    try {
      if (!stat.isFile()) throw new Error("not a regular file")
      file = JSON.parse(readFileSync(this.handoffFile, "utf8")) as HandoffFile
    } catch (error) {
      log?.warn({ err: error }, "unreadable handoff file; ignoring it")
      return null
    }
    // Only a `plan` run hands in a spec; another kind that attaches one is
    // dropped rather than passed up as if the daemon had asked for it.
    const plan =
      this.options.kind === "plan" ? planFromHandoff(file.plan, log) : null
    const threadPull = file.kind === 'submit' && this.options.standaloneThread ? existingThreadPull.safeParse(file.existingThreadPull) : null
    const visualEvidence = runVisualEvidence.safeParse(file.visualEvidence)
    const question = runQuestion.safeParse(file.question)
    const repositorySelection = !this.options.factoryCheck && ['implement', 'fix'].includes(this.options.kind ?? '')
      ? runRepositorySelection.safeParse(file.repositorySelection) : null
    const report: AgentReport = {
      ...(file.kind === 'blocked' && repositorySelection?.success ? { repositorySelection: repositorySelection.data } : {}),
      ...(question.success ? { question: question.data } : {}),
      summary: file.summary ?? "",
      openQuestions: file.openQuestions ?? [],
      nextStep: file.nextStep ?? null,
      ...(file.blockedOn ? { blockedOn: file.blockedOn } : {}),
      ...(threadPull?.success ? { existingThreadPull: threadPull.data } : {}),
      ...(typeof file.awaitingCi === 'string' && /^[a-f0-9-]{36}$/i.test(file.awaitingCi) ? { awaitingCi: file.awaitingCi } : {}),
      ...(plan ? { plan } : {}),
      ...(typeof file.previewDatabaseBranch === "string" ? { previewDatabaseBranch: file.previewDatabaseBranch } : {}),
      ...(Array.isArray(file.criteria) ? { criteria: file.criteria } : {}),
      ...(visualEvidence.success ? { visualEvidence: visualEvidence.data } : {}),
      ...(file.reviewVerdict ? { reviewVerdict: file.reviewVerdict } : {}),
      ...(file.verificationCommand ? { verificationCommand: file.verificationCommand } : {}),
      ...(runQuestion.safeParse(file.question).success
        ? { question: runQuestion.parse(file.question) }
        : {}),
    }
    if (file.kind === "submit")
      return {
        type: "exit",
        outcome: "succeeded",
        stopReason: "submitted",
        report,
      }
    if (file.kind === "ask")
      return {
        type: "exit",
        outcome: "succeeded",
        stopReason: "asked_human",
        report,
      }
    if (file.kind === "blocked")
      return {
        type: "exit",
        outcome: "failed",
        stopReason: "blocked",
        error: `Blocked on ${file.blockedOn ?? "an external condition"}`,
        report,
      }
    return null
  }
}

/**
 * The planning hand-in, checked here as well as on the server: a spec or a
 * split that does not match the shared shapes is dropped rather than sent on.
 * A dropped hand-in means the run ends with no spec, which the person waiting
 * on it sees — better than storing a plan nobody can build.
 */
function planFromHandoff(
  raw: unknown,
  log?: Logger,
): AgentReport["plan"] | null {
  if (!raw) return null
  const parsed = planHandoff.safeParse(raw)
  if (!parsed.success) {
    log?.warn("planning hand-in did not match the spec and split shapes")
    return null
  }
  const problem = planSplitProblem(parsed.data.split)
  if (problem) {
    log?.warn(
      { problem },
      "planning hand-in proposes a split that cannot be built",
    )
    return null
  }
  return parsed.data
}

/**
 * What a `plan` run is told to do instead of implementing (ADR ORV-205). The
 * structure follows GitHub's Spec Kit (MIT): prioritised user stories with
 * Given/When/Then scenarios, FR-/SC- numbered requirements, `[NEEDS
 * CLARIFICATION]` markers that become the questions a person answers, and a
 * split whose issues name the files they touch. The shapes are the `spec` and
 * `split` arguments of the `submit` tool, so what the agent writes is what
 * the conversation shows.
 */
export function planInstructions(): string {
  return [
    "This is a planning run: you write a spec, not code.",
    "Do not change any file in the repository, and do not run its build or tests. Everything you produce goes into the `spec` and `split` arguments of the `mikka` `submit` tool.",
    "",
    "Write the spec for the requirement in the brief:",
    "- `title`: the feature, named the way the person asking would say it.",
    "- `summary`: one paragraph on what changes for the user.",
    "- `sections`: the body. Use these headings, in this order, and leave one out only when it is genuinely empty:",
    '  - "User stories": each "As a <role>, I want <capability>, so that <benefit>", most important first, each with its acceptance scenarios in Given/When/Then form.',
    '  - "Requirements": numbered `FR-1`, `FR-2`, ... Each one testable on its own.',
    '  - "Success criteria": numbered `SC-1`, `SC-2`, ... Measurable, with no implementation detail.',
    '  - "Out of scope": what this deliberately does not do.',
    '  - "Open questions": every `[NEEDS CLARIFICATION: <question>]` you would otherwise have had to guess.',
    "",
    "Then propose the split in `split.issues`:",
    '- Every issue needs a stable `key`, a `title`, and at least one acceptance criterion in `criteria`. An issue nobody can say "done" about is not ready to be worked on.',
    "- `blockedBy` names the keys that have to merge first. Use `parentKey` for grouping only, never for order.",
    "- The first issue is a scaffold issue that owns the shared files (schema, routes, config, lockfiles).",
    "- Keep tightly coupled work in one issue, and keep each issue near three files: name them in `predictedFiles` and size it in `sizeEstimate`.",
    "- Give an issue a `verifyCommand` whenever a command can check it.",
    "",
    'Ask instead of guessing: a product decision that is not yours to make goes in the spec\'s "Open questions" section and into an `ask_human` call. That stops the run, a person answers, and the run continues with the answer.',
    "When the spec and the split are written, call `submit` with both. A person approves the spec and then the split; no issue exists until they do.",
  ].join("\n")
}

function delivers(github: RunGitHub | undefined, policy: RunPolicy | undefined, kind: string | undefined): github is RunGitHub & { branch: string } {
  return Boolean(github?.issueId && github.branch) && kind !== 'plan' && !runPolicy(policy).readOnly
}

/** Appended to the harness's system prompt (or the first message). */
export function runInstructions(worktree: string, policy?: RunPolicy, github?: RunGitHub, kind?: string, lifecycle?: 'goal', standaloneThread?: string): string {
  const goal = lifecycle === 'goal'
  const threadPull = standaloneThread && github && kind !== 'plan' && !policy?.readOnly ? threadPullIdentity(standaloneThread) : null
  return [
    "You are running as an Mikka agent, unattended, in a git worktree:",
    `${worktree}`,
    "Rules for this run:",
    ...policyInstructions(runPolicy(policy)),
    ...(github ? [
      "- Git and gh have the person's own GitHub credential, as if they ran `gh auth login`: clone, fetch, commit, push, open pull requests and comment on any repository they authorized, as the task needs. Never print, copy or store the credential.",
    ] : []),
    ...(standaloneThread ? [
      ...(threadPull ? [`- Only if the person requests a pull request, use branch ${threadPull.branch} in ${github!.repository}. End its description with ${threadPull.marker}. After creating or updating it, pass its number and exact pushed head SHA as existingThreadPull to submit. Do not merge it.`] : []),
      "- Work in the current thread's directory. Keep changes here for follow-up messages. Only publish changes if the person requests it.",
    ] : delivers(github, policy, kind) ? [
      `- You own delivery to https://github.com/${github.repository}. Keep the current local branch. Commit your tested work and push HEAD to ${github.branch} using the HTTPS repository URL. Never force-push.`,
      `- Open or update the task pull request with gh, using head ${github.branch}. Its body must end with <!-- mikka-issue:${github.issueId} --> so Mikka can attach the result.`,
      ...(github.subscribePr ? [
        ...(github.draft ? ['- Open the pull request as a draft.'] : []),
        '- Immediately call `watch_pr` on the mikka MCP server with the PR URL and pushed SHA. Keep working while CI runs.',
        ...(goal ? [] : ['- When local work is complete and CI still needs to run or repair, call `submit` with the active subscription receipt as awaitingCi. The same thread gets the result. Leave the worktree clean.']),
        '- On a CI event, use gh pr checks <PR URL> --required to verify the latest PR head. If you fix a failure, push to the same PR and call `watch_pr` with the new SHA. Report that CI passed only after all required checks ran successfully.',
      ] : [
        '- Run gh pr checks <PR URL> --watch. Read failing CI logs, fix the code, test, commit and push again, and repeat until every check has finished successfully. A queued, pending, missing or failed check is not a successful delivery.',
      ]),
      ...(goal ? ['- Finish the goal after CI passes for the final pushed commit and the worktree is clean.']
        : github.subscribePr ? []
          : ['- Only submit after CI passes for the final pushed commit and the worktree is clean. Do not change files after the final successful CI run.']),
    ] : github ? [] : [goal ? "- Keep work in the current worktree. Leave commits, pushes and branch changes to the thread owner."
      : "- Do not commit, push or switch branches. Mikka verifies, commits and pushes your work after you hand it in."]),
    ...(goal ? [
      "- Run every command in the foreground. Codex can continue with another turn until the goal is complete.",
      "- Use the native goal tools to track progress and mark the goal complete after verifying the objective.",
    ] : [
      "- Run every command in the foreground. Nothing keeps running after your turn: when your turn ends, the run ends.",
      standaloneThread ? "- Finish a conversation turn with a normal reply. Report a pull request as delivered only if you can link the actual pull request."
        : "- When the task is done and checked, call the `submit` tool of the `mikka` MCP server with a short summary. That is the only way to finish successfully.",
    ]),
    standaloneThread
      ? "- Use the thread and existing facts. Include any missing information you need from the person in your reply."
      : "- First use the issue and existing facts. For missing task context call `request_help`: the Orchestrator checks known facts before involving the person. Never ask anyone for permission or approval: within the rules above you have full access, so act. Call `ask_human` only for a genuinely unresolved product decision or missing information. Call `report_blocked` for a real external blocker (a service down, a quota, a sign-in only the person can supply). These preserve a durable question and stop this run; an answer continues its original worktree/session. Never invent authorization or start another task while waiting.",
    ...(goal ? [] : ["- Ending your turn without calling one of these tools counts as unfinished work."]),
  ].join("\n")
}

/** Message sent when a session is resumed after a daemon restart. */
export const RESUME_MESSAGE =
  "Mikka was restarted while you were working. Continue the task where you left off, and call the mikka `submit` tool when you are done."
