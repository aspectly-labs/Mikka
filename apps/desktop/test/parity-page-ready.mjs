import assert from 'node:assert/strict'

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
