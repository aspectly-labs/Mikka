import assert from 'node:assert/strict'
import { expect } from '@playwright/test'
import { observedAction, rpcReadResult } from '../../../scripts/acceptance/read-action-transport.mjs'

export async function offlineReady(page) {
  await page.getByRole('status').filter({ hasText: /等待连接恢复。|Waiting for the connection to recover\./ }).waitFor()
  const retry = page.getByRole('link', { name: /^(立即重试|Retry now)$/ })
  await retry.waitFor()
  return retry
}

// A switch invalidates the session in place. Only the refreshed switcher can
// identify the account and workspace when two menu entries share a name.
export async function selectParityWorkspace(page, { workspace, workspaceName }, ownerId, ownerEmail, timeout = 45_000) {
  const menu = page.getByRole('button', { name: '切换工作区', exact: true })
  await menu.click()
  let item = page.getByRole('menuitem').filter({ has: page.getByText(workspaceName, { exact: true }) })
  if (ownerEmail) item = item.filter({ has: page.getByText(ownerEmail, { exact: true }) })
  await item.waitFor({ timeout })
  if (await item.locator('[aria-label="当前工作区"]').count()) await item.click()
  else {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname === '/mikka/api/workspace/switcher', { timeout }),
      item.click(),
    ])
    assert.ok(response.ok(), 'Workspace refresh failed')
    const account = await response.json()
    assert.ok(account.currentAccountId === ownerId && account.workspace.id === workspace, 'Wrong workspace or account selected')
  }
  await menu.and(page.getByTitle(workspaceName, { exact: true })).waitFor({ timeout })
}

export function observeReads(page, requirements, basePath) {
  const waits = requirements.map(requirement => {
    let phase = 'response'
    let timer
    const read = page.waitForResponse(response => {
      const request = response.request()
      const { pathname, searchParams } = new URL(response.url())
      if (requirement.path) return request.method() === 'GET' && pathname === `${basePath}${requirement.path}`
        && (!requirement.tab || searchParams.get('tab') === requirement.tab)
      return observedAction(request, pathname, basePath)?.action === requirement.action
    }, { timeout: 45_000 }).then(async response => {
      if (requirement.isolatedCatalogBase) {
        assert.equal(requirement.path, '/api/skills/search')
        assert.equal(response.url(), requirement.isolatedCatalogBase + '/api/skills/search?q=&page=0')
        assert.equal(response.status(), 503)
      } else assert.equal(response.ok(), true, `Read must succeed: ${requirement.path ?? requirement.action}`)
      const headers = response.headers()
      assert.ok((headers['content-type'] ?? '').includes('application/json'), 'The observed API/RPC read must return JSON')
      phase = 'body'
      assert.equal(await response.finished(), null, 'Read body must finish before capture')
      phase = 'json'
      const data = await response.json()
      if (requirement.isolatedCatalogBase) {
        assert.deepEqual(data, { error: 'skills_search_identity_unavailable' })
        return { catalogUnavailable: { status: response.status(), error: data.error } }
      }
      assert.ok(!data?.error && data?.ok !== false, 'Successful transport must contain successful application data')
      if (requirement.action) {
        const result = rpcReadResult(data)
        assert.ok(!result?.error, 'The required RPC read must contain successful application data')
        if (requirement.workspace) {
          assert.deepEqual(response.request().postDataJSON().args, [requirement.slug])
          assert.equal(result?.workspaceId, requirement.workspace)
        }
        if (requirement.thread) {
          const { thread, issue, run } = requirement
          assert.ok(response.request().postDataJSON().args[1] === thread, 'The renderer must request the persistent Thread')
          assert.ok(result.thread?.threadId === thread && result.thread.ownedByCurrentUser &&
            result.thread.issueId === issue && result.thread.latestRunId === run, 'Unexpected Thread, task or execution')
        }
      }
      // Preserve the isolated environment's explicit unavailable status and its
      // visible error. This does not permit ignoring any other failed reads.
      return { linearUnavailable: requirement.path === '/api/integrations/linear/status' && response.status() === 200 && data?.enabled === false && data?.state === 'unavailable' }
    })
    // Ordinary JSON headers are not completion. Keep the same total deadline
    // while waiting for that real body, and report its exact unfinished phase.
    return Promise.race([read, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`PARITY_READ_TIMEOUT:${requirement.path ?? requirement.action}:${phase}`)), 45_000)
    })]).finally(() => clearTimeout(timer))
  })
  // Attach rejection handlers immediately, including if an earlier DOM check
  // fails. A timed-out observation must never become an unhandled rejection.
  const results = Promise.allSettled(waits)
  return async () => {
    const settled = await results
    const status = { linearUnavailable: false }
    for (const result of settled) {
      if (result.status === 'rejected') throw result.reason
      if (result.value.linearUnavailable) status.linearUnavailable = true
      if (result.value.catalogUnavailable) status.catalogUnavailable = result.value.catalogUnavailable
    }
    if (waits.length) await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    return status
  }
}

export function pageReadRequirements(name, fixture) {
  if (name === 'thread' || name === 'task-thread' || name.startsWith('artifact-')) return [
    { action: 'agents.getIssueThread', thread: fixture.thread, issue: fixture.issue, run: fixture.run },
  ]
  if (name === 'workspace-link') return [{ action: 'desktop.workspaceLink', slug: fixture.workspaceSlug, workspace: fixture.workspace }]
  if (name === 'task') return [{ action: 'agents.pollIssueThreads' }]
  if (name === 'new-task') return [{ action: 'bots.listBotsForWorkspace' }]
  if (name === 'new-thread') return [{ action: 'model-order.getModelOrder' }]
  if (name === 'inbox') return [{ path: '/api/inbox', tab: 'pending' }]
  if (name === 'suggestions') return [{ path: '/api/suggestions' }]
  if (name === 'automations') return [{ action: 'automations.listAutomations' }]
  if (['pulls', 'all-threads', 'bot-thread-list'].includes(name)) return [{ action: 'task-runs.listConversations' }]
  return []
}

export async function pageReady(page, name, fixture) {
  const text = value => page.getByText(value, { exact: true }).first().waitFor()
  const threadRow = root => root.getByRole('button').filter({ hasText: fixture.issueTitle })
  if (name === 'workspace-link') {
    const nav = page.getByRole('navigation', { name: '工作区', exact: true })
    for (const name of ['Coordinator', fixture.botName]) {
      await nav.getByRole('button', { name, exact: true }).first().waitFor()
    }
    const conversation = page.getByRole('region', { name: '聊天消息', exact: true })
    const earlier = conversation.getByRole('button', { name: '加载更早的消息', exact: true })
    if (await earlier.isVisible()) await earlier.click()
    await earlier.waitFor({ state: 'hidden' })
    await conversation.getByText('What should we review today?', { exact: true }).waitFor()
    await conversation.getByText('Review the desktop workspace, including conversations, tasks, artifacts and settings.', { exact: true }).waitFor()
  } else if (name === 'all-threads') {
    await threadRow(page.getByRole('region', { name: '线程列表', exact: true })).waitFor()
    await page.waitForURL(url => url.searchParams.get('view') === 'threads')
  } else if (name === 'bot-thread-list') {
    await page.getByRole('region', { name: '聊天消息', exact: true }).getByText('The review is complete. The task and its artifacts are ready for you.', { exact: true }).waitFor()
    await threadRow(page.getByRole('navigation', { name: '工作区', exact: true })).waitFor()
  } else if (name === 'pulls') {
    await page.getByRole('region', { name: 'PR 列表' }).getByText('暂无关联 PR', { exact: true }).waitFor()
  } else if (name === 'automations') {
    await expect(page.locator('[data-slot="automations-empty"]')).toHaveText('暂无自动化')
  } else if (name === 'new-thread') {
    await page.getByRole('heading', { name: '新建线程', level: 1 }).waitFor()
    await expect(page.getByPlaceholder('描述要完成的工作…')).toBeEditable()
    await expect(page.getByLabel('创建方式')).toBeEnabled()
  } else if (name === 'inbox') {
    await page.getByRole('heading', { name: '收件箱', exact: true }).waitFor()
    await text('暂无事项')
    await expect(page.getByRole('button', { name: '查看今日建议', exact: true })).toBeEnabled()
  } else if (name === 'suggestions') {
    await page.getByRole('heading', { name: '今日建议', exact: true }).waitFor()
    await text('今天暂无建议')
    await expect(page.getByRole('button', { name: '刷新建议', exact: true })).toBeEnabled()
  } else if (name === 'thread' || name.startsWith('artifact-')) {
    await page.getByRole('region', { name: '线程消息' }).getByText(fixture.finalReply, { exact: true }).waitFor()
    if (name === 'thread') return
    const panel = page.locator('[data-slot="context-panel"]')
    await panel.getByRole('tablist', { name: '线程检查器' }).getByRole('tab', { name: /文件/ }).click()
    const cards = panel.locator('ul > li > button')
    const markdown = cards.getByText(fixture.artifactTitle, { exact: true })
    const html = cards.getByText(fixture.htmlTitle, { exact: true })
    await markdown.waitFor()
    await html.waitFor()
    if (name === 'artifact-library') return
    const detail = page.locator('[data-slot="artifact-detail"]')
    if (name === 'artifact-html') {
      await html.click()
      await detail.frameLocator('iframe').getByRole('heading', { name: 'Desktop review', exact: true }).waitFor()
    } else {
      await markdown.click()
      await detail.locator('[data-slot="artifact-markdown-preview"]').getByText('The workspace shares its components with the web application.', { exact: true }).waitFor()
    }
  } else if (name === 'task' || name === 'task-thread') {
    const task = page.getByRole('dialog', { name: '任务详情' }).locator('[data-slot="task-detail"]')
    await task.getByRole('heading', { name: fixture.issueTitle, exact: true }).waitFor()
    await task.getByText(fixture.issueIdentifier, { exact: true }).waitFor()
    await task.getByText('未关联工厂', { exact: true }).waitFor()
    await task.locator('[data-slot="task-description"]').getByText('Review conversations, task details, artifacts and workspace settings in the desktop app.', { exact: true }).waitFor()
    await task.getByRole('button', { name: '编辑', exact: true }).click()
    const title = task.getByLabel('任务标题')
    await expect(title).toBeEditable()
    await expect(title).toHaveValue(fixture.issueTitle)
    await task.getByRole('button', { name: '取消', exact: true }).click()
    const linked = task.locator('[data-slot="task-thread-item"]').getByRole('button')
    await linked.waitFor()
    if (name === 'task-thread') {
      await linked.click()
      await page.waitForURL(url => url.searchParams.get('view') === 'thread:' + fixture.thread)
      await page.getByRole('region', { name: '线程消息' }).getByText(fixture.finalReply, { exact: true }).waitFor()
    }
  } else if (name === 'new-task') {
    const dialog = page.getByRole('dialog', { name: '新建任务', exact: true })
    await expect(dialog.getByLabel('交给 Bot')).toContainText(fixture.botName)
    await expect(dialog.getByRole('textbox', { name: '标题', exact: true })).toBeEditable()
    await expect(dialog.getByRole('button', { name: '创建', exact: true })).toBeDisabled()
    await expect(dialog.getByRole('alert')).toHaveCount(0)
  }
}
