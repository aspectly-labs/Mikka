import { recordAuthenticationSecrets } from '../../scripts/test-accounts/session.mjs'
import { test as base, expect, register, app } from './fixtures'

type DeviceGrant = { user_code: string; verification_uri_complete: string }

const test = base.extend<{ networkFailureGrant: DeviceGrant }>({
  networkFailureGrant: async ({ request }, use) => {
    const response = await request.post(app('/api/auth/device/code'), { data: { client_id: 'mikka-daemon' } })
    expect(response.status()).toBe(200)
    await use(await response.json())
  },
  // One exact browser network fault is the recovery scenario, not an ignored
  // application error. Approval and token responses below remain real.
  expectedConsoleErrors: async ({ networkFailureGrant }, use) => {
    await use([{ path: app('/api/auth/device') + '?user_code=' + encodeURIComponent(networkFailureGrant.user_code), message: 'Failed to load resource: net::ERR_INTERNET_DISCONNECTED' }])
  },
})

test('a device grant is reviewed in the browser and exchanged for a daemon credential', { tag: '@smoke' }, async ({ page, request, networkFailureGrant }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 960 })
  const { email } = await register(page, '/settings?section=computers', undefined, { onboarding: true })
  await page.getByRole('button', { name: '添加设备', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '添加设备', exact: true })
  const server = new URL(page.url()).origin + app('/')
  await expect(dialog.locator('code')).toHaveText([
    'npm install --global @aspectlylabs/mikka',
    `mikka daemon login --server '${server}'`,
    `mikka daemon --server '${server}'`,
  ])
  await expect(dialog).not.toContainText('pnpm daemon')
  await expect(dialog.getByRole('textbox')).toHaveCount(0)
  await testInfo.attach('connect-device-light', { body: await page.screenshot(), contentType: 'image/png' })
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('html')).toHaveClass(/dark/)
  await testInfo.attach('connect-device-dark', { body: await page.screenshot(), contentType: 'image/png' })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.setViewportSize({ width: 390, height: 844 })
  await testInfo.attach('connect-device-narrow', { body: await page.screenshot(), contentType: 'image/png' })
  await page.setViewportSize({ width: 1440, height: 960 })
  await dialog.getByRole('button', { name: '完成', exact: true }).click()

  const before = await (await page.request.get(app('/api/auth/get-session'))).json()
  // The daemon has its own cookie-free HTTP client. page.request shares the
  // browser's session cookies, so its missing Origin correctly fails CSRF.
  const grantResponse = await request.post(app('/api/auth/device/code'), { data: { client_id: 'mikka-daemon', device_name: 'build-box', device_platform: 'linux', client_version: '0.9.1' } })
  expect(grantResponse.status()).toBe(200)
  const grant = await grantResponse.json()
  expect(new URL(grant.verification_uri).pathname).toBe(app('/device'))
  const authorization = page.getByRole('region', { name: '连接这台电脑', exact: true })
  const decisions: string[] = []
  const reviews: (string | null)[] = []
  page.on('request', req => {
    const url = new URL(req.url())
    if (url.pathname === app('/api/auth/device')) reviews.push(url.searchParams.get('user_code'))
    if (url.pathname === app('/api/auth/device/approve') || url.pathname === app('/api/auth/device/deny'))
      decisions.push(url.pathname)
  })
  // The review GET binds an unclaimed code. Opening a link must not claim it.
  async function reviewLink(link: DeviceGrant) {
    const count = reviews.length
    expect(link.verification_uri_complete).toBe(server + '/device?user_code=' + encodeURIComponent(link.user_code))
    await page.goto(link.verification_uri_complete)
    await expect(authorization.getByRole('heading', { name: '连接这台电脑', exact: true })).toBeVisible()
    await expect(authorization.getByText(email, { exact: true })).toBeVisible()
    await expect(authorization.getByText(link.user_code, { exact: true })).toBeVisible()
    const review = authorization.getByRole('button', { name: '核对设备', exact: true })
    await expect(review).toBeVisible()
    expect(reviews).toHaveLength(count)
    await review.click()
  }
  await reviewLink(grant)
  // RFC 8628 §5.4: the page names the machine asking, and a code that came in the link is checked against the terminal first.
  await expect(page.locator('[data-slot="device-request"]')).toContainText('build-box · Linux · daemon 0.9.1')
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeDisabled()
  await page.getByRole('checkbox', { name: '终端里显示的也是这个验证码', exact: true }).check()
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeEnabled()
  await expect(page.getByRole('button', { name: '允许', exact: true })).toHaveCSS('opacity', '1')
  await testInfo.attach('device-code-review-light', { body: await page.screenshot(), contentType: 'image/png' })
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('html')).toHaveClass(/dark/)
  await testInfo.attach('device-code-review-dark', { body: await page.screenshot(), contentType: 'image/png' })
  await page.emulateMedia({ colorScheme: 'light' })
  // Hold only delivery of the real approval response while capturing pending UI.
  let releaseApproval!: () => void
  const approvalReleased = new Promise<void>(resolve => { releaseApproval = resolve })
  const approvalPath = '**/api/auth/device/approve'
  await page.route(approvalPath, async route => {
    expect(route.request().method()).toBe('POST')
    expect(route.request().postDataJSON()).toEqual({ userCode: grant.user_code })
    const actual = await route.fetch()
    expect(actual.status()).toBe(200)
    expect(await actual.json()).toEqual({ success: true })
    await approvalReleased
    await route.fulfill({ response: actual })
  })
  expect(decisions).toEqual([])
  try {
    await page.getByRole('button', { name: '允许', exact: true }).click()
    await expect(page.getByRole('button', { name: '正在批准…', exact: true })).toBeDisabled()
    await testInfo.attach('device-code-approving', { body: await page.screenshot(), contentType: 'image/png' })
  } finally { releaseApproval() }
  await expect(page.getByRole('heading', { name: '已批准', exact: true })).toBeVisible()
  await page.unroute(approvalPath)
  await testInfo.attach('device-code-approved', { body: await page.screenshot(), contentType: 'image/png' })

  const exchange = (device_code: string) => request.post(app('/api/auth/device/token'), {
    data: { client_id: 'mikka-daemon', device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' },
  })
  const tokenResponse = await exchange(grant.device_code)
  expect(tokenResponse.status()).toBe(200)
  const credential = await tokenResponse.json()
  if (process.env.MIKKA_TEST_ENVIRONMENT_FILE) await recordAuthenticationSecrets([credential.access_token])
  expect(credential.token_type).toBe('Bearer')
  expect(/^orv_[A-Za-z0-9_-]{43}$/.test(credential.access_token)).toBe(true)
  expect(credential.scope).toBe('device')
  expect((await request.storageState()).cookies).toEqual([])
  const after = await (await page.request.get(app('/api/auth/get-session'))).json()
  expect(after.session.id).toBe(before.session.id)
  const replay = await exchange(grant.device_code)
  expect(replay.status()).toBe(400)
  expect((await replay.json()).error).toBe('invalid_grant')

  const denied = await (await request.post(app('/api/auth/device/code'), { data: { client_id: 'mikka-daemon' } })).json()
  await reviewLink(denied)
  await expect(authorization.getByRole('checkbox')).not.toBeChecked()
  await expect(authorization.getByRole('button', { name: '允许', exact: true })).toBeDisabled()
  const denialResponse = page.waitForResponse('**/api/auth/device/deny')
  await page.getByRole('button', { name: '拒绝', exact: true }).click()
  const refused = await denialResponse
  expect(refused.status()).toBe(200)
  expect(refused.request().postDataJSON()).toEqual({ userCode: denied.user_code })
  expect(await refused.json()).toEqual({ success: true })
  await expect(page.getByRole('heading', { name: '已拒绝', exact: true })).toBeVisible()
  await testInfo.attach('device-code-denied', { body: await page.screenshot(), contentType: 'image/png' })
  const denial = await exchange(denied.device_code)
  expect(denial.status()).toBe(400)
  expect((await denial.json()).error).toBe('access_denied')

  await page.goto(app('/device'))
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.getByRole('textbox', { name: '终端验证码', exact: true })).toBeVisible()
  await expect(page.getByRole('textbox', { name: '终端验证码', exact: true })).toHaveValue('')
  await testInfo.attach('device-code-entry-narrow', { body: await page.screenshot(), contentType: 'image/png' })
  await page.getByRole('textbox', { name: '终端验证码', exact: true }).fill('x')
  await page.getByRole('button', { name: '继续', exact: true }).click()
  await expect(authorization.getByRole('alert')).toHaveText('验证码无效或已过期')
  await testInfo.attach('device-code-invalid-narrow', { body: await page.screenshot(), contentType: 'image/png' })
  await page.getByRole('button', { name: '重新输入', exact: true }).click()
  await expect(page.getByRole('textbox', { name: '终端验证码', exact: true })).toHaveValue('')

  // The browser alone loses one review GET. Retrying reads the same real grant
  // from Better Auth; this screenshot is a network-failure fixture.
  const reviewUrl = new URL(app('/api/auth/device') + '?user_code=' + encodeURIComponent(networkFailureGrant.user_code), page.url()).toString()
  let failedReviews = 0
  await page.route(reviewUrl, async route => {
    expect(route.request().method()).toBe('GET')
    failedReviews += 1
    await route.abort('internetdisconnected')
  }, { times: 1 })
  await reviewLink(networkFailureGrant)
  await expect(authorization.getByRole('alert')).toHaveText('连接失败')
  const retry = authorization.getByRole('button', { name: '重试', exact: true })
  await expect(retry).toBeEnabled()
  await testInfo.attach('device-code-network-error-narrow', { body: await page.screenshot(), contentType: 'image/png' })
  const reviewed = page.waitForResponse(response => response.url() === reviewUrl && response.request().method() === 'GET')
  await retry.click()
  expect((await reviewed).status()).toBe(200)
  await expect(authorization.getByText(networkFailureGrant.user_code, { exact: true })).toBeVisible()
  // An older daemon reports no name: the page says so and still asks for the code check.
  await expect(authorization.locator('[data-slot="device-request"]')).toContainText('未报告名称')
  await expect(authorization.getByRole('button', { name: '允许', exact: true })).toBeDisabled()
  await authorization.getByRole('checkbox', { name: '终端里显示的也是这个验证码', exact: true }).check()
  await expect(authorization.getByRole('button', { name: '允许', exact: true })).toBeEnabled()
  await expect(authorization.getByRole('button', { name: '拒绝', exact: true })).toBeEnabled()
  await expect(authorization.getByRole('alert')).toHaveCount(0)
  expect(failedReviews).toBe(1)

  // A code typed in was read off the terminal: no second check.
  await page.setViewportSize({ width: 1440, height: 960 })
  const typed = await (await request.post(app('/api/auth/device/code'), { data: { client_id: 'mikka-daemon', device_name: 'mac-mini', device_platform: 'darwin', client_version: '0.9.1' } })).json()
  await page.goto(app('/device'))
  await page.getByRole('textbox', { name: '终端验证码', exact: true }).fill(typed.user_code)
  await page.getByRole('button', { name: '继续', exact: true }).click()
  await expect(page.locator('[data-slot="device-request"]')).toContainText('mac-mini · macOS')
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '允许', exact: true })).toBeEnabled()
  expect(reviews).toEqual([grant.user_code, denied.user_code, networkFailureGrant.user_code, networkFailureGrant.user_code, typed.user_code])
  expect(decisions).toEqual([app('/api/auth/device/approve'), app('/api/auth/device/deny')])
})
