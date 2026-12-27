import { existsSync, globSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { uiOverlay } from '../lib/ui-overlay.mjs'
import { officialUiSkip } from './official-ui-requirement.mjs'

// A policy fixture runs in its own repository, without the caller's release pin.
export const repository = process.cwd()
const env = resolve(fileURLToPath(new URL('..', import.meta.url))) === repository ? process.env : {}
const checkout = env.MIKKA_UI_OVERLAY_DIR?.trim() || '.hosted-ui'
export const needsOfficialUi = officialUiSkip(existsSync(checkout), checkout, env)
export const officialCheckout = needsOfficialUi ? null : uiOverlay(repository, { MIKKA_UI_OVERLAY_DIR: checkout }).dir

// Use repository-relative paths for both diagnostics and file reads.
export const rendererRoot = officialCheckout && relative(repository, officialCheckout).split(sep).join('/')
export const officialRendererFiles = rendererRoot
  ? globSync(['apps/web/src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}'], { cwd: officialCheckout })
    .filter(file => !/\.(?:test|spec|fixture|stories|d)\./.test(file))
    .map(file => rendererRoot + '/' + file.split(sep).join('/'))
  : []
