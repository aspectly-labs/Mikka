import { describe, expect, it } from 'vitest'
import {
  CLAUDE_DANGEROUS_PASSTHROUGH_COMMANDS,
  CLAUDE_HOST_OWNED_COMMANDS,
  CODEX_CURATED_COMMANDS,
  EVE_AVAILABLE_COMMANDS,
  availableCommandSchema,
  groupAvailableCommands,
  isBlockedClaudeCommand,
  mergeAvailableCommands,
  mikkaHostCommands,
  normalizeClaudeCommands,
  normalizeCodexCommands,
  normalizeEveCommands,
  parseLeadingSlashCommand,
  rankAvailableCommands,
  resolveSkillMentionsForHarness,
  structuredMentionsSchema,
  systemEventDataSchema,
} from './slash-commands'
import { runCommandSchema } from './device'

describe('slash-commands protocol contract', () => {
  it('parses leading slash commands without misclassifying unix file paths', () => {
    expect(parseLeadingSlashCommand('/compact focus on auth')).toEqual({
      name: 'compact',
      args: 'focus on auth',
    })
    expect(parseLeadingSlashCommand('  /mcp:github:pr-review #42')).toEqual({
      name: 'mcp:github:pr-review',
      args: '#42',
    })
    expect(parseLeadingSlashCommand('/login')).toEqual({ name: 'login', args: '' })
    expect(parseLeadingSlashCommand('/usr/local/bin/node --version')).toBeNull()
    expect(parseLeadingSlashCommand('hello /compact')).toBeNull()
  })

  it('blocks every dangerous pass-through command and terminal_slash_commands entry', () => {
    for (const cmd of CLAUDE_DANGEROUS_PASSTHROUGH_COMMANDS) {
      expect(isBlockedClaudeCommand(cmd)).toMatchObject({ blocked: true, reason: 'dangerous_passthrough' })
      expect(isBlockedClaudeCommand(`/${cmd.toUpperCase()}`)).toMatchObject({ blocked: true, reason: 'dangerous_passthrough' })
    }
    for (const cmd of CLAUDE_HOST_OWNED_COMMANDS) {
      expect(isBlockedClaudeCommand(cmd).blocked).toBe(true)
    }
    expect(isBlockedClaudeCommand('vim-custom', ['vim-custom'])).toEqual({
      blocked: true,
      reason: 'terminal_only',
      canonical: 'vim-custom',
    })
    expect(isBlockedClaudeCommand('compact')).toEqual({ blocked: false })
    expect(isBlockedClaudeCommand('pr-review')).toEqual({ blocked: false })
  })

  it('normalizes Claude Code init + supportedCommands, strips terminal/host-owned, and classifies MCP & skills', () => {
    const commands = normalizeClaudeCommands({
      initSlashCommands: ['compact', 'login', 'model', 'review', 'terminal-only', 'my-skill', 'mcp__github__summarize'],
      terminalSlashCommands: ['terminal-only', 'vim'],
      initSkills: ['my-skill', 'extra-skill'],
      supportedCommands: [
        { name: 'review', description: 'Review diff', argumentHint: '[files]' },
        { name: 'linear:triage', description: 'Triage issues (MCP)', argumentHint: '<team>' },
        { name: 'config', description: 'Open config' },
      ],
    })

    const names = commands.map(c => c.name)
    expect(names).not.toContain('login')
    expect(names).not.toContain('model')
    expect(names).not.toContain('config')
    expect(names).not.toContain('terminal-only')

    expect(commands.find(c => c.name === 'compact')).toMatchObject({
      name: 'compact',
      input: { hint: '[instructions]' },
      _meta: { source: 'claude-code' },
    })
    expect(commands.find(c => c.name === 'review')).toMatchObject({
      name: 'review',
      description: 'Review diff',
      input: { hint: '[files]' },
      _meta: { source: 'claude-code' },
    })
    expect(commands.find(c => c.name === 'mcp:github:summarize')).toMatchObject({
      _meta: { source: 'mcp', server: 'github' },
    })
    expect(commands.find(c => c.name === 'mcp:linear:triage')).toMatchObject({
      description: 'Triage issues',
      input: { hint: '<team>' },
      _meta: { source: 'mcp', server: 'linear' },
    })
    expect(commands.find(c => c.name === 'my-skill')).toMatchObject({ _meta: { source: 'skill' } })
    expect(commands.find(c => c.name === 'extra-skill')).toMatchObject({ _meta: { source: 'skill' } })
    for (const cmd of commands) {
      expect(availableCommandSchema.safeParse(cmd).success).toBe(true)
    }
  })

  it('normalizes Codex curated commands + skills and Eve commands', () => {
    const codex = normalizeCodexCommands([{ name: 'deploy-check', description: 'Verify rollout' }])
    expect(codex.map(c => c.name)).toEqual([...CODEX_CURATED_COMMANDS.map(c => c.name), 'deploy-check'])
    expect(codex.find(c => c.name === 'deploy-check')).toMatchObject({ _meta: { source: 'skill' } })

    expect(EVE_AVAILABLE_COMMANDS.map(c => c.name)).toEqual(['compact'])
    const eve = normalizeEveCommands([{ name: 'daily-brief', description: 'Summarize inbox' }])
    expect(eve.map(c => c.name)).toEqual(['compact', 'daily-brief'])
    expect(eve.find(c => c.name === 'compact')).toMatchObject({ _meta: { source: 'eve' } })
    for (const removed of ['clear', 'schedules', 'memory', 'subagents', 'web-search', 'dispatch']) {
      expect(eve.find(c => c.name === removed)).toBeUndefined()
    }
  })

  it('gates model control commands by active model+route capabilities and fails closed when absent', () => {
    // Claude model capabilities: reasoning only; no fast / ultrafast / pro
    const claudeHost = mikkaHostCommands({
      threadSurface: 'coding',
      modelCapabilities: { efforts: ['low', 'medium', 'high'], speedModes: [], pro: false },
    })
    const claudeNames = claudeHost.map(c => c.name)
    expect(claudeNames).toContain('model')
    expect(claudeNames).toContain('reasoning')
    expect(claudeNames).not.toContain('fast')
    expect(claudeNames).not.toContain('ultrafast')
    expect(claudeNames).not.toContain('pro')
    expect(claudeHost.find(c => c.name === 'model')?._meta.aliases).toEqual(['models'])
    expect(claudeHost.find(c => c.name === 'reasoning')?._meta.aliases).toEqual(['effort'])

    // Codex 6.2 Sol subscription: reasoning + fast + ultrafast; no pro
    const codexSubHost = mikkaHostCommands({
      threadSurface: 'coding',
      modelCapabilities: {
        efforts: ['low', 'medium', 'high', 'xhigh'],
        speedModes: ['fast', 'ultrafast'],
        pro: false,
      },
    })
    const codexSubNames = codexSubHost.map(c => c.name)
    expect(codexSubNames).toContain('model')
    expect(codexSubNames).toContain('reasoning')
    expect(codexSubNames).toContain('fast')
    expect(codexSubNames).toContain('ultrafast')
    expect(codexSubNames).not.toContain('pro')

    // OpenAI API key / Mikka Credits on Pro-capable model: reasoning + fast + ultrafast + pro
    const proHost = mikkaHostCommands({
      threadSurface: 'bot',
      modelCapabilities: {
        efforts: ['medium', 'high'],
        speedModes: ['fast', 'ultrafast'],
        pro: true,
      },
    })
    const proNames = proHost.map(c => c.name)
    expect(proNames).toContain('model')
    expect(proNames).toContain('reasoning')
    expect(proNames).toContain('fast')
    expect(proNames).toContain('ultrafast')
    expect(proNames).toContain('pro')

    // Omitted, null, or empty capabilities: fail closed (never advertise gated model controls)
    for (const host of [
      mikkaHostCommands(),
      mikkaHostCommands({ modelCapabilities: null }),
      mikkaHostCommands({ modelCapabilities: { efforts: [], speedModes: [], pro: false } }),
    ]) {
      const names = host.map(c => c.name)
      expect(names).toContain('model')
      expect(names).not.toContain('reasoning')
      expect(names).not.toContain('fast')
      expect(names).not.toContain('ultrafast')
      expect(names).not.toContain('pro')
      for (const cmd of host) {
        expect(availableCommandSchema.safeParse(cmd).success).toBe(true)
      }
    }
  })

  it('omits noisy host/Eve commands, aliases /clear to /new, and gates /stop on canStop === true', () => {
    const codingIdle = mikkaHostCommands({ threadSurface: 'coding', hasTask: true })
    const codingNames = codingIdle.map(c => c.name)
    expect(codingNames).toEqual(['new', 'fork', 'fork-summary', 'side', 'model', 'machine', 'tags', 'folder'])
    expect(codingIdle.find(c => c.name === 'new')?._meta.aliases).toEqual(['clear'])
    expect(codingNames).not.toContain('stop')
    expect(codingNames).not.toContain('help')
    expect(codingNames).not.toContain('changes')
    expect(codingNames).not.toContain('task')

    const codingActive = mikkaHostCommands({ threadSurface: 'coding', canStop: true })
    expect(codingActive.map(c => c.name)).toContain('stop')
    expect(mikkaHostCommands({ threadSurface: 'coding', canStop: false }).map(c => c.name)).not.toContain('stop')

    const botHost = mikkaHostCommands({ threadSurface: 'bot', canStop: false })
    const botMerged = mergeAvailableCommands(botHost, [
      ...normalizeEveCommands([{ name: 'daily-brief', description: 'Summarize inbox' }]),
      // Even if a runtime emits a legacy `/clear`, `/new`'s `clear` alias prevents duplicates.
      { name: 'clear', description: 'Legacy clear', _meta: { source: 'eve' as const } },
    ])
    const botNames = botMerged.map(c => c.name)
    expect(botNames).toEqual(['new', 'model', 'compact', 'daily-brief'])
    for (const removed of ['help', 'clear', 'web-search', 'dispatch', 'memory', 'schedules', 'subagents', 'changes', 'task']) {
      expect(botNames).not.toContain(removed)
    }
    expect(rankAvailableCommands(botMerged, 'clear')[0]?.name).toBe('new')
    expect(rankAvailableCommands(botMerged, 'models')[0]?.name).toBe('model')
  })

  it('advertises the Bot Plan command to clients that support its queued send', () => {
    const plans = (options: Parameters<typeof mikkaHostCommands>[0]) =>
      mikkaHostCommands(options).filter(command => command.name === 'plan')
    expect(plans({ threadSurface: 'bot' })).toEqual([])
    expect(plans({ threadSurface: 'coding', botPlan: true })).toEqual([])
    expect(plans({ threadSurface: 'bot', botPlan: true })).toEqual([
      { name: 'plan', description: 'Plan the work', input: { hint: '<task>' }, _meta: { source: 'mikka' } },
    ])
  })

  it('merges host and runtime commands with host winning duplicates, ranks matches, and groups into 4 sections', () => {
    const host = mikkaHostCommands({
      threadSurface: 'coding',
      hasTask: true,
      modelCapabilities: { efforts: ['low', 'medium', 'high'] },
    })
    const runtime = [
      { name: 'model', description: 'CLI model', _meta: { source: 'claude-code' as const } },
      { name: 'effort', description: 'CLI effort', _meta: { source: 'claude-code' as const } },
      { name: 'compact', description: 'Compact context', _meta: { source: 'claude-code' as const } },
      { name: 'audit-ui', description: 'Run UI audit', _meta: { source: 'skill' as const } },
      { name: 'mcp:github:pr', description: 'Review PR', _meta: { source: 'mcp' as const, server: 'github' } },
    ]
    const merged = mergeAvailableCommands(host, runtime)
    expect(merged.find(c => c.name === 'model')?._meta.source).toBe('mikka')
    expect(merged.find(c => c.name === 'effort')).toBeUndefined()
    expect(merged.find(c => c.name === 'compact')?._meta.source).toBe('claude-code')

    const grouped = groupAvailableCommands(merged)
    expect(grouped.map(g => g.section)).toEqual(['mikka', 'harness', 'skill', 'mcp'])

    const ranked = rankAvailableCommands(merged, 'btw')
    expect(ranked[0]?.name).toBe('side')
    const rankedCompact = rankAvailableCommands(merged, 'comp')
    expect(rankedCompact[0]?.name).toBe('compact')
  })

  it('resolves $skill mentions per harness without corrupting shell vars', () => {
    const text = 'Check $HOME and run $security-review on auth'
    expect(resolveSkillMentionsForHarness('codex', text, ['security-review'])).toEqual({
      text,
      skills: ['security-review'],
    })
    const claude = resolveSkillMentionsForHarness('claude_code', text, ['security-review'])
    expect(claude.skills).toEqual(['security-review'])
    expect(claude.text).toContain('$HOME')
    expect(claude.text).toContain('/security-review')
    expect(claude.text).toContain('Skill tool')

    const eve = resolveSkillMentionsForHarness('eve', text, ['security-review'])
    expect(eve.skills).toEqual(['security-review'])
    expect(eve.text).toContain('load_skill')
    expect(eve.text).toContain('security-review')
  })

  it('validates structured mentions, system events, and compact/clientComposed run commands', () => {
    expect(
      structuredMentionsSchema.safeParse([
        { kind: 'slack_channel', id: 'C123', label: '#eng', start: 0, end: 4 },
        { kind: 'device', id: 'dev-1', start: 5, end: 12 },
        { kind: 'subagent', id: 'run-2', start: 13, end: 22 },
        { kind: 'plugin', id: 'plg-1', start: 23, end: 30 },
      ]).success,
    ).toBe(true)

    expect(
      systemEventDataSchema.safeParse({
        kind: 'command_blocked',
        command: 'login',
        originalText: '/login',
        validCommands: ['compact', 'review'],
        reason: 'dangerous_passthrough',
      }).success,
    ).toBe(true)
    const blockedEvent = {
      kind: 'command_blocked' as const,
      command: 'login',
      originalText: '/login',
      reason: 'dangerous_passthrough' as const,
    }
    expect(systemEventDataSchema.safeParse({ ...blockedEvent, validCommands: Array.from({ length: 500 }, (_, index) => `c${index}`) }).success).toBe(true)
    expect(systemEventDataSchema.safeParse({ ...blockedEvent, validCommands: Array.from({ length: 501 }, (_, index) => `c${index}`) }).success).toBe(false)
    expect(systemEventDataSchema.safeParse({ ...blockedEvent, validCommands: [''] }).success).toBe(false)
    expect(systemEventDataSchema.safeParse({ ...blockedEvent, originalText: '', validCommands: ['compact'] }).success).toBe(false)

    expect(
      runCommandSchema.safeParse({
        kind: 'compact',
        runId: 'run-1',
        messageId: '00000000-0000-4000-8000-000000000001',
        instructions: 'keep failing tests',
      }).success,
    ).toBe(true)

    expect(
      runCommandSchema.safeParse({
        kind: 'input',
        runId: 'run-1',
        messageId: '00000000-0000-4000-8000-000000000002',
        text: '/login',
        clientComposed: true,
      }).success,
    ).toBe(true)
  })
})
