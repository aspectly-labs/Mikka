import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { validateCompatLifecycleLedger } from './compat-lifecycle-ledger.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const HANDBOOK_PATH = 'docs/engineering/HANDBOOK.md'
const DECISIONS_DIR = 'docs/design/decisions'
const DECISIONS_README = 'docs/design/decisions/README.md'
const FROZEN_DECISIONS = 'docs/design/decisions.md'

const REQUIRED_TEMPLATES = [
  'docs/engineering/templates/design-doc.md',
  'docs/engineering/templates/coe-postmortem.md',
]

const CROSS_REPO_PREFIXES = ['mikka-hosted-ui/', 'mikka-cloud/']
const LOCAL_DIR_PREFIXES = new Set([
  '.agents',
  '.claude',
  '.github',
  'app',
  'apps',
  'cloudflare',
  'config',
  'deploy',
  'docs',
  'drizzle',
  'lib',
  'messages',
  'packages',
  'public',
  'scripts',
  'tests',
])
const LOCAL_ROOT_FILES = new Set(['AGENTS.md', 'CONTRIBUTING.md', 'package.json', 'ui-policy.json'])

// A successor is a record in this folder, or a UI-only record in the private hosted repository
// (UI decisions moved there on 2026-11-27; only the link's shape can be checked here).
const HOSTED_DECISIONS_URL = 'https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/decisions/'
const CANONICAL_ADR_STATUS_RE =
  /^(?:-\s+)?(?:\*\*Status:\*\*|Status:)\s*(Accepted\b|Superseded(?:\s+in\s+part)?\s+by\s+\[[^\]]+\]\(((?:https:\/\/github\.com\/aspectly-labs\/mikka-hosted-ui\/blob\/main\/docs\/design\/decisions\/)?[0-9]{4}-[0-9]{2}-[0-9]{2}-[a-z0-9-]+\.md)\))/

function stripFencedCodeBlocks(markdown) {
  const lines = markdown.split(/\r?\n/)
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  return lines
    .map(line => {
      const m = /^\s*(`{3,}|~{3,})/.exec(line)
      if (m) {
        if (!inFence) {
          inFence = true
          fenceChar = m[1][0]
          fenceLen = m[1].length
          return ''
        }
        if (m[1][0] === fenceChar && m[1].length >= fenceLen) {
          inFence = false
          fenceChar = ''
          fenceLen = 0
          return ''
        }
      }
      return inFence ? '' : line
    })
    .join('\n')
}

function headingSlugs(markdown) {
  const slugs = new Set()
  const seen = new Map()
  for (const line of stripFencedCodeBlocks(markdown).split(/\r?\n/)) {
    const m = /^#{1,6}\s+(.+?)\s*#*$/.exec(line)
    if (!m) continue
    const base = m[1]
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[`*_~]/g, '')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/\s+/g, '-')
    if (!base) continue
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    slugs.add(count === 0 ? base : `${base}-${count}`)
  }
  return slugs
}

function stripInlineCode(markdown) {
  return markdown.replace(/`[^`\n]+`/g, 'CODE')
}

function checkMarkdownLinks(root, relFile, text, errors) {
  const stripped = stripInlineCode(stripFencedCodeBlocks(text))
  const linkRe = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
  for (const m of stripped.matchAll(linkRe)) {
    const rawTarget = m[1]
    if (/^(?:https?:|mailto:|tel:)/i.test(rawTarget)) continue
    const [targetPath, fragment] = rawTarget.split('#')
    const resolved = targetPath ? resolve(root, dirname(relFile), targetPath) : resolve(root, relFile)
    if (!existsSync(resolved)) {
      errors.push(`${relFile}: broken markdown link target '${rawTarget}'`)
      continue
    }
    if (fragment && resolved.endsWith('.md')) {
      const slugs = headingSlugs(readFileSync(resolved, 'utf8'))
      if (!slugs.has(fragment.toLowerCase())) {
        errors.push(`${relFile}: broken heading anchor '#${fragment}' in '${rawTarget}'`)
      }
    }
  }
}

const PNPM_BUILTINS = new Set(['install', 'i', 'exec', 'run', 'test', 'add', 'remove', 'dlx', 'up', 'update'])
const SHELL_FENCE_LANGS = new Set(['bash', 'sh', 'shell', 'zsh', 'console'])

function loadWorkspaceScripts(root) {
  const rootPkgPath = resolve(root, 'package.json')
  const rootScripts = existsSync(rootPkgPath)
    ? new Set(Object.keys(JSON.parse(readFileSync(rootPkgPath, 'utf8')).scripts ?? {}))
    : new Set()
  const workspaceScripts = new Map()
  for (const parent of ['apps', 'packages', 'cloudflare']) {
    const parentAbs = resolve(root, parent)
    if (!existsSync(parentAbs)) continue
    for (const entry of readdirSync(parentAbs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkgPath = join(parentAbs, entry.name, 'package.json')
      if (!existsSync(pkgPath)) continue
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      if (pkg.name) {
        workspaceScripts.set(pkg.name, new Set(Object.keys(pkg.scripts ?? {})))
      }
    }
  }
  return { rootScripts, workspaceScripts }
}

function validateCommandSegment(root, relFile, segment, manifests, errors) {
  const trimmed = segment.trim()
  const filterMatch = /^pnpm\s+(?:--silent\s+)?--filter\s+([^\s]+)\s+([a-z0-9][a-z0-9:_-]*)(?=\s|$)/i.exec(trimmed)
  if (filterMatch) {
    const [, pkgName, script] = filterMatch
    if (!PNPM_BUILTINS.has(script)) {
      const pkgScripts = manifests.workspaceScripts.get(pkgName)
      if (!pkgScripts) {
        errors.push(`${relFile}: referenced workspace package '${pkgName}' not found`)
      } else if (!pkgScripts.has(script)) {
        errors.push(`${relFile}: referenced package script '${pkgName}#${script}' does not exist`)
      }
    }
    return
  }

  const rootMatch = /^pnpm\s+(?:--silent\s+)?([a-z0-9][a-z0-9:_-]*)(?=\s|$)/i.exec(trimmed)
  if (rootMatch) {
    const script = rootMatch[1]
    if (!PNPM_BUILTINS.has(script) && !manifests.rootScripts.has(script)) {
      errors.push(`${relFile}: referenced pnpm script '${script}' does not exist in package.json`)
    }
    return
  }

  const nodeMatch = /^node\s+(?:(?:--[a-z0-9-]+(?:=\S+)?|\S+\.mjs)\s+)*((?:scripts|apps|packages|lib|tests)\/[^\s'"]+\.[mc]?[jt]s)\b/.exec(trimmed)
  if (nodeMatch) {
    const scriptPath = nodeMatch[1]
    if (!existsSync(resolve(root, scriptPath))) {
      errors.push(`${relFile}: referenced node script '${scriptPath}' does not exist`)
    }
  }
}

function checkPnpmScripts(root, relFile, text, errors) {
  const manifests = loadWorkspaceScripts(root)
  const stripped = stripFencedCodeBlocks(text)
  for (const m of stripped.matchAll(/`([^`\n]+)`/g)) {
    const token = m[1].trim()
    if (!/^(?:pnpm|node)\s+/.test(token)) continue
    for (const part of token.split(/\s*(?:&&|\|\||;)\s*/)) {
      validateCommandSegment(root, relFile, part, manifests, errors)
    }
  }

  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let isShell = false
  for (const line of text.split(/\r?\n/)) {
    const fence = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (!inFence) {
        inFence = true
        fenceChar = fence[1][0]
        fenceLen = fence[1].length
        isShell = SHELL_FENCE_LANGS.has(fence[2].trim().split(/\s+/)[0]?.toLowerCase() ?? '')
        continue
      }
      if (fence[1][0] === fenceChar && fence[1].length >= fenceLen && fence[2].trim() === '') {
        inFence = false
        fenceChar = ''
        fenceLen = 0
        isShell = false
        continue
      }
    }
    if (!inFence || !isShell) continue
    const clean = line.replace(/(?:^|\s)#.*$/, '').replace(/^\$\s*/, '').trim()
    if (!clean) continue
    for (const part of clean.split(/\s*(?:&&|\|\||;)\s*/)) {
      validateCommandSegment(root, relFile, part, manifests, errors)
    }
  }
}

function checkBacktickPaths(root, relFile, text, errors) {
  const stripped = stripFencedCodeBlocks(text)
  const codeRe = /`([^`\n]+)`/g
  for (const m of stripped.matchAll(codeRe)) {
    const token = m[1].trim()
    if (!token || /\s/.test(token)) continue
    if (token.startsWith('/') || token.startsWith('--') || token.startsWith('@')) continue
    if (/[*<>{}$]/.test(token)) continue
    if (CROSS_REPO_PREFIXES.some(prefix => token.startsWith(prefix))) {
      if (token.includes('..')) {
        errors.push(`${relFile}: invalid cross-repo path '${token}'`)
      }
      continue
    }
    const clean = token.split('#')[0].replace(/\/+$/, '')
    if (!clean) continue
    const firstSeg = clean.split('/')[0]
    const isLocalPath =
      LOCAL_ROOT_FILES.has(clean) ||
      (clean.includes('/') && LOCAL_DIR_PREFIXES.has(firstSeg))
    if (!isLocalPath) continue
    const full = resolve(root, clean)
    if (!existsSync(full)) {
      errors.push(`${relFile}: referenced local path '${clean}' does not exist`)
    }
  }
}

export function auditEngineeringHandbook(root) {
  const errors = []

  const handbookAbs = resolve(root, HANDBOOK_PATH)
  if (!existsSync(handbookAbs)) {
    errors.push(`Missing ${HANDBOOK_PATH}`)
    return { errors, adrCounts: { total: 0, accepted: 0, superseded: 0, supersededInPart: 0 } }
  }

  const handbook = readFileSync(handbookAbs, 'utf8')
  for (const requiredHeading of [
    'Three-tier documentation architecture',
    'Stage 1:',
    'Stage 2:',
    'Stage 3:',
    'Stage 4:',
    'Stage 5:',
    'Stage 6:',
  ]) {
    if (!handbook.includes(requiredHeading)) {
      errors.push(`${HANDBOOK_PATH}: missing required section '${requiredHeading}'`)
    }
  }

  for (const tpl of REQUIRED_TEMPLATES) {
    if (!existsSync(resolve(root, tpl))) {
      errors.push(`Missing required engineering template: ${tpl}`)
    }
  }

  checkMarkdownLinks(root, HANDBOOK_PATH, handbook, errors)
  checkBacktickPaths(root, HANDBOOK_PATH, handbook, errors)
  checkPnpmScripts(root, HANDBOOK_PATH, handbook, errors)

  // Verify top-level pointers and markdown links in AGENTS.md and docs/README.md
  for (const entry of ['AGENTS.md', 'docs/README.md']) {
    const abs = resolve(root, entry)
    if (!existsSync(abs)) {
      errors.push(`Missing ${entry}`)
      continue
    }
    const content = readFileSync(abs, 'utf8')
    if (!content.includes('engineering/HANDBOOK.md')) {
      errors.push(`${entry}: missing pointer to docs/engineering/HANDBOOK.md`)
    }
    checkMarkdownLinks(root, entry, content, errors)
  }

  // Verify decisions README links and Status header convention
  const decisionsReadmeAbs = resolve(root, DECISIONS_README)
  if (!existsSync(decisionsReadmeAbs)) {
    errors.push(`Missing ${DECISIONS_README}`)
  } else {
    const readmeText = readFileSync(decisionsReadmeAbs, 'utf8')
    checkMarkdownLinks(root, DECISIONS_README, readmeText, errors)
  }

  // Verify every ADR in docs/design/decisions/20*.md carries a canonical Status header
  const decisionsDirAbs = resolve(root, DECISIONS_DIR)
  const adrCounts = { total: 0, accepted: 0, superseded: 0, supersededInPart: 0 }
  if (!existsSync(decisionsDirAbs)) {
    errors.push(`Missing ${DECISIONS_DIR}`)
  } else {
    const files = readdirSync(decisionsDirAbs)
      .filter(f => /^20\d{2}-.*\.md$/.test(f))
      .sort()
    const fileSet = new Set(files)
    adrCounts.total = files.length

    for (const file of files) {
      const text = readFileSync(join(decisionsDirAbs, file), 'utf8')
      const topLines = text.split(/\r?\n/).slice(0, 15)
      let match = null
      for (const line of topLines) {
        const m = CANONICAL_ADR_STATUS_RE.exec(line.trim())
        if (m) {
          match = m
          break
        }
      }
      if (!match) {
        errors.push(`${DECISIONS_DIR}/${file}: missing canonical Status header in first 15 lines`)
        continue
      }
      const statusText = match[1]
      const hosted = match[2]?.startsWith(HOSTED_DECISIONS_URL) ?? false
      const targetFile = hosted ? match[2].slice(HOSTED_DECISIONS_URL.length) : match[2]
      if (targetFile) {
        if (hosted) {
          if (fileSet.has(targetFile)) {
            errors.push(`${DECISIONS_DIR}/${file}: Status links '${targetFile}' in the hosted repository, but it is in this folder`)
          } else if (targetFile.slice(0, 10) < file.slice(0, 10)) {
            errors.push(`${DECISIONS_DIR}/${file}: Status supersession target '${targetFile}' predates this ADR`)
          }
        } else if (targetFile === file) {
          errors.push(`${DECISIONS_DIR}/${file}: Status header cannot supersede itself`)
        } else if (!fileSet.has(targetFile)) {
          errors.push(`${DECISIONS_DIR}/${file}: Status supersession target '${targetFile}' does not exist`)
        } else if (targetFile.slice(0, 10) < file.slice(0, 10)) {
          errors.push(
            `${DECISIONS_DIR}/${file}: Status supersession target '${targetFile}' predates this ADR`,
          )
        }
        if (/^Superseded\s+in\s+part/i.test(statusText)) adrCounts.supersededInPart++
        else adrCounts.superseded++
      } else {
        adrCounts.accepted++
      }
    }
  }

  // Verify frozen decisions.md remains present and carries its non-authoritative notice
  const frozenAbs = resolve(root, FROZEN_DECISIONS)
  if (!existsSync(frozenAbs)) {
    errors.push(`Missing frozen archive ${FROZEN_DECISIONS}`)
  } else {
    const frozenText = readFileSync(frozenAbs, 'utf8')
    if (!/frozen|archive|legacy|historical|停止更新|冻结/i.test(frozenText.slice(0, 1500))) {
      errors.push(`${FROZEN_DECISIONS}: missing frozen/historical archive banner`)
    }
  }

  return { errors, adrCounts }
}

test('Engineering Handbook, templates, pointers, and all ADRs pass Tier 3 audit', () => {
  const result = auditEngineeringHandbook(REPO_ROOT)
  assert.deepEqual(result.errors, [], `Handbook / ADR audit errors:\n${result.errors.join('\n')}`)
  // UI-only records moved to mikka-hosted-ui on 2026-11-27; this folder keeps backend, product and process records.
  assert.ok(result.adrCounts.total >= 200, `expected >= 200 ADRs, saw ${result.adrCounts.total}`)
  assert.equal(
    result.adrCounts.accepted + result.adrCounts.superseded + result.adrCounts.supersededInPart,
    result.adrCounts.total,
  )
})

test('auditEngineeringHandbook rejects missing ADR Status headers, broken supersession links, missing paths, and unknown pnpm scripts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'handbook-audit-'))
  try {
    mkdirSync(join(dir, 'docs/engineering/templates'), { recursive: true })
    mkdirSync(join(dir, 'docs/design/decisions'), { recursive: true })
    mkdirSync(join(dir, 'apps/mobile'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { typecheck: 'echo ok' } }))
    writeFileSync(join(dir, 'apps/mobile/package.json'), JSON.stringify({ name: '@mikka/mobile', scripts: { typecheck: 'echo ok' } }))
    writeFileSync(join(dir, 'AGENTS.md'), 'See `docs/engineering/HANDBOOK.md`.\n')
    writeFileSync(join(dir, 'docs/README.md'), 'See [Handbook](engineering/HANDBOOK.md).\n')
    writeFileSync(join(dir, 'docs/design/decisions.md'), '# Decisions\n\nFrozen archive through 2026-10-31.\n')
    writeFileSync(join(dir, 'docs/design/decisions/README.md'), '# ADRs\n')
    for (const tpl of REQUIRED_TEMPLATES) {
      writeFileSync(join(dir, tpl), '# Template\n')
    }
    writeFileSync(
      join(dir, HANDBOOK_PATH),
      [
        '# Handbook',
        '## Three-tier documentation architecture',
        '## Stage 1: Spec',
        '## Stage 2: Arch',
        'See `scripts/does-not-exist.mjs`, [Broken](../nope.md), and [`code-link`](../also-missing.md).',
        'Example syntax: `- **Status:** Superseded by [<placeholder>](<placeholder>.md)`.',
        '## Stage 3: Static',
        'Run `pnpm typecheck`, `pnpm --filter @mikka/mobile typecheck`, `pnpm test:nonexistent-script`, `pnpm --filter @mikka/mobile ghost-script`, and `node scripts/missing-runner.mjs`.',
        '## Stage 4: Verify',
        '## Stage 5: Release',
        '## Stage 6: COE',
      ].join('\n'),
    )
    writeFileSync(join(dir, 'docs/design/decisions/2026-11-01-0000-no-status.md'), '# Missing\n\nBody.\n')
    writeFileSync(
      join(dir, 'docs/design/decisions/2026-11-02-0000-bad-target.md'),
      '# Bad\n\n- **Status:** Superseded by [missing](2026-11-03-0000-missing.md)\n',
    )
    writeFileSync(
      join(dir, 'docs/design/decisions/2026-11-05-0000-older-target.md'),
      '# Older\n\n- **Status:** Superseded by [old](2026-11-01-0000-no-status.md)\n',
    )

    writeFileSync(
      join(dir, 'docs/design/decisions/2026-11-06-0000-hosted-target.md'),
      '# Hosted\n\n- **Status:** Superseded by [ui](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/decisions/2026-11-07-0000-ui-only.md)\n',
    )
    writeFileSync(
      join(dir, 'docs/design/decisions/2026-11-08-0000-hosted-local.md'),
      '# Hosted local\n\n- **Status:** Superseded by [x](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/decisions/2026-11-09-0000-here.md)\n',
    )
    writeFileSync(join(dir, 'docs/design/decisions/2026-11-09-0000-here.md'), '# Here\n\n- **Status:** Accepted\n')

    const { errors } = auditEngineeringHandbook(dir)
    assert.ok(!errors.some(e => e.includes('2026-11-06-0000-hosted-target.md')))
    assert.ok(errors.some(e => e.includes("2026-11-08-0000-hosted-local.md: Status links '2026-11-09-0000-here.md' in the hosted repository")))
    assert.ok(errors.some(e => e.includes("referenced local path 'scripts/does-not-exist.mjs'")))
    assert.ok(errors.some(e => e.includes("broken markdown link target '../nope.md'")))
    assert.ok(errors.some(e => e.includes("broken markdown link target '../also-missing.md'")))
    assert.ok(!errors.some(e => e.includes('<placeholder>')))
    assert.ok(errors.some(e => e.includes("referenced pnpm script 'test:nonexistent-script' does not exist in package.json")))
    assert.ok(errors.some(e => e.includes("referenced package script '@mikka/mobile#ghost-script' does not exist")))
    assert.ok(errors.some(e => e.includes("referenced node script 'scripts/missing-runner.mjs' does not exist")))
    assert.ok(!errors.some(e => e.includes("'typecheck'")))
    assert.ok(errors.some(e => e.includes('2026-11-01-0000-no-status.md: missing canonical Status header')))
    assert.ok(errors.some(e => e.includes("2026-11-02-0000-bad-target.md: Status supersession target '2026-11-03-0000-missing.md' does not exist")))
    assert.ok(errors.some(e => e.includes("2026-11-05-0000-older-target.md: Status supersession target '2026-11-01-0000-no-status.md' predates this ADR")))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R4 compatibility-shim lifecycle ledger passes on repository and rejects invalid/missing fields', () => {
  const live = validateCompatLifecycleLedger(REPO_ROOT)
  assert.deepEqual(live.errors, [], `compat-lifecycle-ledger.json errors:\n${live.errors.join('\n')}`)
  assert.ok(live.count >= 1, 'compat-lifecycle-ledger.json must track active transitional shims')

  const dir = mkdtempSync(join(tmpdir(), 'mikka-compat-ledger-'))
  try {
    mkdirSync(join(dir, 'lib'), { recursive: true })
    writeFileSync(join(dir, 'lib/shim.ts'), 'export const shim = true\n')
    writeFileSync(
      join(dir, 'ledger.json'),
      JSON.stringify({
        version: 1,
        shims: [
          {
            id: 'Bad_ID',
            path: 'lib/missing.ts',
            owner: '',
            reason: 'x',
            retireCondition: '',
            verifyDeleteBy: '2026-02-30',
            canonicalReplacement: '',
          },
          {
            id: 'dup-id',
            path: 'lib/shim.ts',
            owner: '#4066',
            reason: 'Valid reason for first entry',
            retireCondition: 'All callers migrated',
            verifyDeleteBy: '2027-03-01',
            canonicalReplacement: 'Canonical module',
          },
          {
            id: 'dup-id',
            path: 'lib/shim.ts',
            owner: '#4066',
            reason: 'Duplicate entry',
            retireCondition: 'All callers migrated',
            verifyDeleteBy: '2027-03-01',
            canonicalReplacement: 'Canonical module',
          },
        ],
      }),
    )
    const bad = validateCompatLifecycleLedger(dir, 'ledger.json')
    assert.ok(bad.errors.some(e => e.includes('"id" must be a non-empty kebab-case string')))
    assert.ok(bad.errors.some(e => e.includes('does not exist on disk')))
    assert.ok(bad.errors.some(e => e.includes('"owner" must be a non-empty string')))
    assert.ok(bad.errors.some(e => e.includes('"retireCondition" must be a non-empty string')))
    assert.ok(bad.errors.some(e => e.includes('"verifyDeleteBy" must be a valid YYYY-MM-DD ISO date')))
    assert.ok(bad.errors.some(e => e.includes('duplicate shim id "dup-id"')))
    assert.ok(bad.errors.some(e => e.includes('duplicate shim path "lib/shim.ts"')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Architecture evolution policy (R1–R8), graded compatibility matrix, and 6-question exit plan stay intact', () => {
  const handbook = readFileSync(resolve(REPO_ROOT, HANDBOOK_PATH), 'utf8')
  const agents = readFileSync(resolve(REPO_ROOT, 'AGENTS.md'), 'utf8')
  const prTemplate = readFileSync(resolve(REPO_ROOT, '.github/pull_request_template.md'), 'utf8')

  assert.match(handbook, /^### Architecture evolution policy \(R1–R8\)$/m)
  for (const rule of ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8']) {
    assert.match(handbook, new RegExp(`\\*\\*${rule}\\b`), `HANDBOOK.md must define ${rule}`)
  }
  assert.match(handbook, /^#### Graded compatibility matrix$/m)
  for (const tier of [
    'Unreleased features & internal experiments',
    'Internal modules & private helpers',
    'Database schemas (`drizzle/`)',
    'Web frontend',
    'Installed clients (Desktop, CLI, Daemon; iOS paused)',
    'Public APIs & versioned RPC contracts',
    'User data & exports',
    'Audit logs & billing / credit ledgers',
  ]) {
    assert.ok(handbook.includes(tier), `HANDBOOK.md graded compatibility matrix must cover ${tier}`)
  }
  assert.match(handbook, /^#### Replacement exit-plan checklist \(6 questions\)$/m)
  for (const n of ['1.', '2.', '3.', '4.', '5.', '6.']) {
    assert.ok(handbook.includes(`\n${n} **`), `HANDBOOK.md exit-plan checklist must include question ${n}`)
  }

  assert.ok(
    agents.includes('docs/engineering/HANDBOOK.md#architecture-evolution-policy-r1r8'),
    'AGENTS.md must link to HANDBOOK.md#architecture-evolution-policy-r1r8',
  )
  for (const highlight of ['**R4**', '**R6**', '**R7**', '**R8**']) {
    assert.ok(agents.includes(highlight), `AGENTS.md invariant must highlight ${highlight}`)
  }

  assert.ok(
    prTemplate.includes('docs/engineering/HANDBOOK.md#architecture-evolution-policy-r1r8'),
    '.github/pull_request_template.md must reference HANDBOOK.md#architecture-evolution-policy-r1r8',
  )
})

test('PR sizing, WIP limit (<= 10 Ready PRs), and CI auto-cancel discipline stay documented and wired', () => {
  const handbook = readFileSync(resolve(REPO_ROOT, HANDBOOK_PATH), 'utf8')
  const agents = readFileSync(resolve(REPO_ROOT, 'AGENTS.md'), 'utf8')
  const prTemplate = readFileSync(resolve(REPO_ROOT, '.github/pull_request_template.md'), 'utf8')

  assert.match(handbook, /^### PR sizing, WIP limit, and CI auto-cancel discipline$/m)
  assert.ok(handbook.includes('200–600'), 'HANDBOOK.md must specify the 200–600 line vertical-slice sweet spot')
  assert.ok(handbook.includes('<= 10'), 'HANDBOOK.md must specify the <= 10 concurrent Ready PR WIP ceiling')
  assert.ok(handbook.includes('.github/workflows/cancel-on-pr-close.yml'), 'HANDBOOK.md must reference cancel-on-pr-close.yml')
  assert.ok(handbook.includes('scripts/ci/pr-size-policy.mjs'), 'HANDBOOK.md must reference pr-size-policy.mjs')
  assert.ok(
    agents.includes('docs/engineering/HANDBOOK.md#pr-sizing-wip-limit-and-ci-auto-cancel-discipline'),
    'AGENTS.md must link to HANDBOOK.md#pr-sizing-wip-limit-and-ci-auto-cancel-discipline',
  )
  assert.ok(
    prTemplate.includes('docs/engineering/HANDBOOK.md#pr-sizing-wip-limit-and-ci-auto-cancel-discipline'),
    '.github/pull_request_template.md must reference HANDBOOK.md#pr-sizing-wip-limit-and-ci-auto-cancel-discipline',
  )
})

test('Agent architecture governance (L1/L2/L4) reuse index, decision table, 4-stage isolation, and L4 gate stay intact', () => {
  const handbook = readFileSync(resolve(REPO_ROOT, HANDBOOK_PATH), 'utf8')
  const agents = readFileSync(resolve(REPO_ROOT, 'AGENTS.md'), 'utf8')
  const codeowners = readFileSync(resolve(REPO_ROOT, '.github/CODEOWNERS'), 'utf8')

  assert.match(handbook, /^### Agent architecture governance \(L1\/L2\/L4\)$/m)
  assert.ok(handbook.includes('Adopt / Reuse Over Hand-Rolling'), 'HANDBOOK.md must codify Adopt / Reuse Over Hand-Rolling')
  assert.ok(handbook.includes('Anti-legacy ossification'), 'HANDBOOK.md must include anti-legacy ossification rule')
  assert.ok(handbook.includes('scripts/ci/architecture-approval-gate.mjs'), 'HANDBOOK.md must reference architecture-approval-gate.mjs')
  assert.ok(handbook.includes('specify integration status'), 'HANDBOOK.md must document manifest-based Spec Kit upgrades')
  assert.ok(
    agents.includes('docs/engineering/HANDBOOK.md#agent-architecture-governance-l1l2l4'),
    'AGENTS.md must link to HANDBOOK.md#agent-architecture-governance-l1l2l4',
  )
  assert.ok(agents.includes('### Canonical Reuse & Stack Index'), 'AGENTS.md must embed the always-resident reuse index')
  assert.ok(agents.includes('Architecture Approval Gate'), 'AGENTS.md must define the Architecture Approval Gate tier')
  assert.ok(agents.includes('4-stage permission isolation'), 'AGENTS.md must define 4-stage permission isolation')
  assert.ok(codeowners.includes('/scripts/ci/'), '.github/CODEOWNERS must protect /scripts/ci/')
  assert.ok(codeowners.includes('/.specify/'), '.github/CODEOWNERS must protect /.specify/')
})
