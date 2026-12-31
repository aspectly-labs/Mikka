import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeJsonAtomic } from '../src/fs-util'
import { daemonPaths } from '../src/paths'
import { createSseParser, resolveThreadCliConnection, runThreadCli } from '../src/thread-cli'
import { cleanupTempDirs, tempDir } from './helpers'

afterEach(() => {
  cleanupTempDirs()
})

function makeIo() {
  const stdout: string[] = []
  const stderr: string[] = []
  return {
    stdout,
    stderr,
    io: {
      out: (line: string) => stdout.push(line),
      err: (line: string) => stderr.push(line),
    },
  }
}

describe('mikka interactive thread CLI', () => {
  it('lists threads against a self-hosted server from saved device profile without ever touching official cloud', async () => {
    const dir = tempDir()
    const selfHosted = 'https://mikka.internal.example/app'
    writeJsonAtomic(daemonPaths(dir).device, {
      serverUrl: selfHosted,
      ownerId: 'alice',
      credential: 'mkp_selfhosted_saved_token',
    })

    const threadId = randomUUID()
    const calls: { url: string; headers: Headers }[] = []
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input)
      calls.push({ url, headers: new Headers(init?.headers) })
      return Response.json({
        threads: [{
          runId: threadId,
          rootRunId: threadId,
          threadId,
          issueId: null,
          status: 'running',
          title: 'Fix OAuth sync',
          updatedAt: '2026-12-31T05:00:00.000Z',
        }],
      })
    })

    const { io, stdout, stderr } = makeIo()
    const code = await runThreadCli(['threads', '--limit', '10', '--data-dir', dir], io, {
      fetch: mockFetch,
      env: {},
    })
    expect(code).toBe(0)
    expect(stderr).toEqual([])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`${selfHosted}/api/v1/threads?limit=10`)
    expect(calls[0]!.url).not.toContain('aspectlylabs.com')
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer mkp_selfhosted_saved_token')
    expect(calls[0]!.headers.get('x-mikka-api-version')).toBe('1')
    expect(stdout[0]).toContain(threadId)
    expect(stdout[0]).toContain('[running]')
    expect(stdout[0]).toContain('Fix OAuth sync')
  })

  it('refuses cross-server credential reuse when --server differs from --data-dir profile', () => {
    const dir = tempDir()
    writeJsonAtomic(daemonPaths(dir).device, {
      serverUrl: 'https://self-a.example/mikka',
      ownerId: 'alice',
      credential: 'mkp_token_a',
    })
    const result = resolveThreadCliConnection({
      server: 'https://self-b.example/mikka',
      'data-dir': dir,
    }, {})
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('different server')
  })

  it('streams thread --follow over SSE across split chunks with zero polling', async () => {
    const threadId = randomUUID()
    const encoder = new TextEncoder()
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input)
      expect(url).toBe(`https://self.example/mikka/api/v1/threads/${threadId}/stream`)
      expect(new Headers(init?.headers).get('accept')).toBe('text/event-stream')
      const chunks = [
        ': keepalive\n\nevent: snapshot\ndata: ',
        `${JSON.stringify({
          threadId,
          rootRunId: threadId,
          latestRunId: threadId,
          attempts: [{
            runId: threadId,
            attempt: 1,
            status: 'running',
            summary: null,
            agentText: 'Hello',
            messages: [{ text: 'Check tests', createdAt: '2026-12-31T05:00:00.000Z' }],
          }],
        })}\n\n`,
        `event: delta\ndata: ${JSON.stringify({ runId: threadId, delta: ' world!' })}\n\n`,
        `event: message\ndata: ${JSON.stringify({ runId: threadId, text: 'Continue', createdAt: '2026-12-31T05:01:00.000Z' })}\n\n`,
        `event: status\ndata: ${JSON.stringify({ runId: threadId, status: 'succeeded', summary: 'Green build' })}\n\n`,
        `event: done\ndata: ${JSON.stringify({ status: 'succeeded' })}\n\n`,
      ]
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
          controller.close()
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
    })

    const { io, stdout, stderr } = makeIo()
    const code = await runThreadCli(
      ['thread', threadId, '--follow', '--server', 'https://self.example/mikka', '--token', 'mkp_test'],
      io,
      { fetch: mockFetch, env: {} },
    )
    expect(code).toBe(0)
    expect(stderr).toEqual([])
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(stdout.join('\n')).toContain('Check tests')
    expect(stdout.join('\n')).toContain('Hello')
    expect(stdout.join('\n')).toContain(' world!')
    expect(stdout.join('\n')).toContain('Continue')
    expect(stdout.join('\n')).toContain('[status] succeeded — Green build')
    expect(stdout.join('\n')).toContain('[done] succeeded')
  })

  it('sends follow-up and --steer messages with Stripe Idempotency-Key and fails closed on HTTP 426', async () => {
    const threadId = randomUUID()
    const requests: { url: string; method: string; headers: Headers; body: Record<string, unknown> }[] = []
    let status = 202
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      requests.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      })
      if (status === 426) return Response.json({ error: 'update_required' }, { status: 426 })
      return Response.json({ threadId, runId: threadId, continued: false }, { status: 202 })
    })

    const { io, stdout, stderr } = makeIo()
    const code = await runThreadCli(
      ['send', threadId, 'Please', 'run', 'lint', '--steer', '--key', 'cli_idem_1', '--server', 'https://self.example/mikka', '--token', 'mkp_test'],
      io,
      { fetch: mockFetch, env: {} },
    )
    expect(code).toBe(0)
    expect(stderr).toEqual([])
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe(`https://self.example/mikka/api/v1/threads/${threadId}/messages`)
    expect(requests[0]!.headers.get('idempotency-key')).toBe('cli_idem_1')
    expect(requests[0]!.headers.get('x-mikka-api-version')).toBe('1')
    expect(requests[0]!.body).toEqual({ text: 'Please run lint', key: 'cli_idem_1', delivery: 'steer' })
    expect(stdout[0]).toContain('Sent (steer)')

    status = 426
    const upgradeIo = makeIo()
    const upgradeCode = await runThreadCli(
      ['send', threadId, 'retry', '--server', 'https://self.example/mikka', '--token', 'mkp_test'],
      upgradeIo.io,
      { fetch: mockFetch, env: {} },
    )
    expect(upgradeCode).toBe(1)
    expect(upgradeIo.stderr[0]).toContain('HTTP 426')
  })

  it('parses multi-line SSE data frames cleanly across chunk splits', () => {
    const frames: { event: string; data: string }[] = []
    const parser = createSseParser(frame => frames.push(frame))
    parser.push('event: delta\ndata: line1\n')
    parser.push('data: line2\n\n: comment\n\n')
    parser.end()
    expect(frames).toEqual([{ event: 'delta', data: 'line1\nline2' }])
  })
})
