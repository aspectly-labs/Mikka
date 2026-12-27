// Zero-install protocol runfiles closure. Some release and operational
// validation runs before workspace dependency installation, but it still must
// consume protocol through the owning package export. This linker materializes
// exactly the declared package directories as symlinks in node_modules; it
// never copies or rewrites protocol source. Validation then resolves the public
// export by its bare package specifier and fails closed on any mismatched or
// pre-existing foreign link.

import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ZERO_INSTALL_PROTOCOL_MANIFEST = 'scripts/release/zero-install-protocol-manifest.json'

const relative = value => typeof value === 'string' && value !== '' && !value.startsWith('/') && !value.split('/').includes('..')

export function zeroInstallProtocolEntries(root, manifestPath = ZERO_INSTALL_PROTOCOL_MANIFEST) {
  const manifest = JSON.parse(readFileSync(join(root, manifestPath), 'utf8'))
  assert.equal(manifest.schema, 'mikka.zero-install-protocol-runfiles.v1')
  assert.ok(Array.isArray(manifest.entries) && manifest.entries.length > 0, 'zero-install protocol entries required')
  const seen = new Set()
  return manifest.entries.map(entry => {
    assert.equal(typeof entry.package, 'string')
    assert.ok(entry.package.startsWith('@mikka/'), 'zero-install protocol package must be a Mikka package')
    assert.equal(typeof entry.export, 'string')
    assert.ok(entry.export.startsWith('./'), 'protocol export must be a package subpath')
    assert.ok(relative(entry.source), 'source must be repository-relative')
    assert.ok(relative(entry.link), 'link must be repository-relative')
    assert.ok(entry.link.startsWith('node_modules/'), 'runfiles link must be inside node_modules')
    const key = `${entry.package}\0${entry.export}\0${entry.link}`
    assert.ok(!seen.has(key), 'duplicate zero-install protocol entry')
    seen.add(key)
    return { package: entry.package, export: entry.export, source: entry.source, link: entry.link }
  })
}

export function ensureZeroInstallProtocol(root) {
  return zeroInstallProtocolEntries(root).map(entry => {
    const source = resolve(root, entry.source)
    const link = resolve(root, entry.link)
    const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
    assert.equal(manifest.name, entry.package)
    assert.equal(typeof manifest.exports?.[entry.export], 'string', `${entry.package} does not export ${entry.export}`)
    const exportFile = resolve(source, manifest.exports[entry.export])
    assert.ok(exportFile.startsWith(source + '/') || exportFile === source, 'protocol export escapes its package')
    assert.ok(existsSync(exportFile), `${entry.package}${entry.export} source is missing`)
    mkdirSync(dirname(link), { recursive: true })
    if (lstatSync(link, { throwIfNoEntry: false })) {
      assert.equal(realpathSync(link), realpathSync(source), `${entry.link} already exists and does not resolve to ${entry.source}`)
    } else {
      symlinkSync(source, link, 'junction')
    }
    return { ...entry, source, link }
  })
}

async function importZeroInstallExport(entry) {
  if (entry.package === '@mikka/protocol' && entry.export === './public-env-names') return import('@mikka/protocol/public-env-names')
  if (entry.package === '@mikka/protocol' && entry.export === './deployment-id') return import('@mikka/protocol/deployment-id')
  if (entry.package === '@mikka/protocol' && entry.export === './engineering-sandbox') return import('@mikka/protocol/engineering-sandbox')
  if (entry.package === '@mikka/protocol' && entry.export === './renderer-actions') return import('@mikka/protocol/renderer-actions')
  if (entry.package === '@mikka/protocol' && entry.export === './release-artifact-hygiene') return import('@mikka/protocol/release-artifact-hygiene')
  if (entry.package === '@mikka/protocol' && entry.export === './route-path') return import('@mikka/protocol/route-path')
  if (entry.package === '@mikka/protocol' && entry.export === './subscription-chat-route') return import('@mikka/protocol/subscription-chat-route')
  if (entry.package === '@mikka/protocol' && entry.export === './internal-api-routes') return import('@mikka/protocol/internal-api-routes')
  throw Error('ZERO_INSTALL_PROTOCOL_EXPORT_UNSUPPORTED')
}

function validateZeroInstallSurface(entry, imported) {
  if (entry.package === '@mikka/protocol' && entry.export === './public-env-names') {
    assert.equal(typeof imported.LEGACY_PUBLIC_ENV, 'object')
    for (const key of ['legacyPublicName', 'publicEnvValue', 'withLegacyPublicNames', 'withLegacyPublicDefines']) assert.equal(typeof imported[key], 'function')
    return
  }
  if (entry.package === '@mikka/protocol' && entry.export === './deployment-id') {
    for (const key of ['buildDeploymentId', 'isValidDeploymentId', 'releaseBuiltAfter']) assert.equal(typeof imported[key], 'function')
    const id = imported.buildDeploymentId({ sha: 'abcdef1234567890', runId: '123', runAttempt: '2' })
    assert.equal(id, 'abcdef123456-123-2')
    assert.equal(imported.isValidDeploymentId(id), true)
    assert.equal(imported.releaseBuiltAfter('abcdef123456-124-1', id), true)
    return
  }
  if (entry.package === '@mikka/protocol' && entry.export === './engineering-sandbox') {
    assert.equal(imported.AUDIENCE, 'mikka-engineering-sandbox')
    assert.equal(imported.REPOSITORY, 'alexj11324/Mikka')
    assert.equal(typeof imported.githubRun, 'function')
    assert.equal(imported.validJob({ workload: 'factory-handoff', sha: 'f'.repeat(40), issue: 1503 }), true)
    assert.equal(imported.validJob({ workload: 'shell', sha: 'f'.repeat(40), issue: 1503 }), false)
    return
  }
  if (entry.package === '@mikka/protocol' && entry.export === './renderer-actions') {
    for (const key of ['publishedActions', 'publishedReadActions', 'rendererActionContract', 'readRendererActions']) assert.equal(typeof imported[key], 'function')
    const rendererBuild = 'a'.repeat(64)
    const modules = {
      coordinator: ['syncCoordinatorChat'], issues: ['listWorkspaceTaskPage', 'getIssue'],
      'task-runs': ['listConversations'], agents: ['getIssueThread', 'getOlderIssueThread'],
    }
    const usedActions = Object.entries(modules).flatMap(([name, actions]) => actions.map(action => name + '.' + action))
    const contract = imported.rendererActionContract({ version: 1, target: 'web', rendererBuild, usedActions, modules })
    assert.deepEqual(contract.usedActions, usedActions)
    assert.deepEqual(contract.modules, modules)
    assert.deepEqual(imported.publishedReadActions(contract), { ...imported.readRpcActions })
    assert.equal(imported.cacheReadActions.pollIssue, 'issues.pollIssue')
    assert.throws(() => imported.publishedReadActions({ version: 1, target: 'web', usedActions: Object.values(imported.cacheReadActions) }))
    return
  }
  if (entry.package === '@mikka/protocol' && entry.export === './release-artifact-hygiene') {
    assert.equal(typeof imported.assertNoSourceMaps, 'function')
    return
  }
  if (entry.package === '@mikka/protocol' && entry.export === './route-path') {
    assert.equal(typeof imported.releaseRoutePath, 'function')
    assert.equal(imported.releaseRoutePath('/mikka/%61pi/version'), imported.versionPath)
    assert.equal(imported.releaseRoutePath('/%E0%A4%A'), '/%E0%A4%A')
    return
  }
  if (entry.package === '@mikka/protocol' && entry.export === './subscription-chat-route') {
    assert.equal(imported.subscriptionChatHost, 'subscription-chat.internal')
    assert.equal(imported.subscriptionChatPath, '/mikka/api/internal/subscription/chat')
    assert.equal(imported.subscriptionChatUrl, `https://${imported.subscriptionChatHost}${imported.subscriptionChatPath}`)
    return
  }
  if (entry.package === '@mikka/protocol' && entry.export === './internal-api-routes') {
    assert.deepEqual(imported.internalOnlyRoutes, ['/mikka/api/internal/subscription/chat'])
    assert.equal(imported.internalOnlyPath('/mikka/api/internal/%73ubscription/chat'), true)
    assert.equal(imported.internalOnlyPath('/mikka/api/version'), false)
    return
  }
  throw Error('ZERO_INSTALL_PROTOCOL_EXPORT_UNSUPPORTED')
}

export async function validateZeroInstallProtocol(root) {
  const entries = ensureZeroInstallProtocol(root)
  for (const entry of entries) validateZeroInstallSurface(entry, await importZeroInstallExport(entry))
  return entries
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const entries = await validateZeroInstallProtocol(root)
  console.log(JSON.stringify({ zeroInstallProtocol: entries.map(({ package: name, export: exportName, link }) => ({ package: name, export: exportName, link })) }))
}
