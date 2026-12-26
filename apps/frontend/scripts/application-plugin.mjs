import { builtinModules, createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { uiOverlay } from '../../../lib/ui-overlay.mjs'

export const frontend = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const repository = resolve(frontend, '../..')
const slash = value => value.split(sep).join('/')
const byCodeUnit = (a, b) => a === b ? 0 : a < b ? -1 : 1
const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]))
export function serverSpecifier(source) {
  // The framework specifiers are gone from the source, but a browser bundle
  // that reaches for one must fail loudly rather than pull in a real package.
  return source.startsWith('@/app/') || source === 'server-only' || source.startsWith('@/lib/intl/i18n-server') || source.startsWith('node:') || builtins.has(source)
    || source === 'electron' || source.startsWith('electron/')
    || /^next(?:\/|$)/.test(source) || source.startsWith('next-intl')
    || source === 'better-auth' || source === 'pg' || source === 'postgres'
}

function serverFile(filename) {
  const path = slash(relative(repository, filename.split('?')[0]))
  // Match the resolved path as well as the specifier: a relative or absolute
  // import of a server module must fail even when the module's own imports
  // happen to stay browser-safe.
  return path.startsWith('app/') || path.startsWith('lib/server-runtime/')
    || /^lib\/intl\/i18n-server(?:\.ts|$)/.test(path)
    || path === 'lib/server-only.ts'
    || /^lib\/(?:auth|db|session)\.ts$/.test(path) || path.startsWith('lib/db/')
    || /^lib\/desktop-rpc\/(?:registry|schemas|handler|bootstrap|authentication|session(?:-cache(?:-context)?)?)\.ts$/.test(path)
    || /\/next\/dist\/(?:server|compiled\/webpack)/.test(slash(filename))
}

/** Read the literal registry without evaluating any server action or module. */
export function registryActionNames(source) {
  const file = ts.createSourceFile('registry.ts', source, ts.ScriptTarget.Latest, true)
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== 'functions') continue
      const value = ts.isSatisfiesExpression(declaration.initializer) ? declaration.initializer.expression : declaration.initializer
      if (!value || !ts.isObjectLiteralExpression(value)) throw new Error('FRONTEND_RPC_REGISTRY_LITERAL_REQUIRED')
      return new Set(value.properties.map(property => {
        if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name)) throw new Error('FRONTEND_RPC_REGISTRY_LITERAL_REQUIRED')
        return property.name.text
      }))
    }
  }
  throw new Error('FRONTEND_RPC_REGISTRY_LITERAL_REQUIRED')
}

// Read the shared client's RPC call sites without executing the checkout or
// importing a server action. Each branch of a conditional is a possible call.
function clientActions(code, filename) {
  const file = ts.createSourceFile(filename, code, ts.ScriptTarget.Latest, false)
  const names = new Set()
  function collect(node) {
    if (ts.isConditionalExpression(node)) {
      collect(node.whenTrue)
      collect(node.whenFalse)
    } else if (ts.isStringLiteralLike(node)) names.add(node.text)
    else throw new Error(`FRONTEND_RPC_LITERAL_REQUIRED: ${filename}`)
  }
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
        && ['rpc', 'mutateRpc'].includes(node.expression.text)) collect(node.arguments[1])
    ts.forEachChild(node, visit)
  }
  visit(file)
  return names
}

export async function applicationPlugin(target, { overlay = uiOverlay(repository) } = {}) {
  if (!['web', 'desktop'].includes(target)) throw new Error('FRONTEND_TARGET_INVALID')
  const allowed = registryActionNames(await readFile(resolve(repository, 'lib/desktop-rpc/registry.ts'), 'utf8'))
  const client = overlay.dir && resolve(overlay.dir, 'packages/client/src') + sep
  const calls = new Map()
  let inventory
  return {
    name: 'mikka-shared-application', enforce: 'pre',
    api: { inventory: () => inventory },
    async resolveId(source, importer) {
      // Web and Electron use the pinned UI dependencies. Read manifests as data only.
      if (source === '#compiled/zod/index.js' && client && importer) {
        const manifest = resolve(client, '../package.json')
        const fromClient = createRequire(manifest)
        const eve = fromClient.resolve('eve/package.json')
        if (!slash(importer).startsWith(slash(dirname(eve)) + '/')) return
        const sdk = JSON.parse(await readFile(eve, 'utf8'))
        const zod = JSON.parse(await readFile(fromClient.resolve('zod/package.json'), 'utf8'))
        if (sdk.devDependencies?.zod === zod.version) return this.resolve('zod', manifest)
      }
      if (source === 'mikka:frontend-runtime') return resolve(frontend, 'src/web/runtime.ts')
      if (serverSpecifier(source)) throw new Error(`FRONTEND_SERVER_IMPORT: ${source}`)
      if (source.startsWith('@/')) return this.resolve(resolve(repository, source.slice(2)), undefined, { skipSelf: true })
    },
    async transformIndexHtml() {
      if (target !== 'desktop' || !overlay.dir) return
      // Only the installed card and its styles cross into the renderer. The
      // standalone script and its navigation target stay in the file document.
      const page = await readFile(resolve(repository, 'apps/desktop/src/offline.html'), 'utf8')
      const [, css, card] = /<style>([\s\S]+?)<\/style>[\s\S]+?<body>([\s\S]+?)<script>/.exec(page)
      const style = css.replaceAll(':root', ':host').replace('body {', '.screen {')
      return [{ tag: 'div', attrs: { id: 'desktop-offline', hidden: true }, injectTo: 'body',
        children: `<template shadowrootmode="open"><style>${style}</style><div class="screen">${card}</div></template>` }]
    },
    transform(code, id) {
      const filename = id.split('?')[0]
      if (serverFile(filename) || /^\s*['"]use server['"]\s*;?/.test(code)) throw new Error('FRONTEND_SERVER_MODULE')
      if (client && filename.startsWith(client) && filename !== overlay.application.transport && /\.tsx?$/.test(filename))
        calls.set(id, clientActions(code, filename))
      if (target === 'web' && filename === overlay.application?.entry)
        return { code: `import 'mikka:frontend-runtime';\n${code}`, map: null }
    },
    generateBundle(_options, bundle) {
      const used = new Set()
      const inputs = new Set()
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue
        for (const id of Object.keys(chunk.modules)) {
          const path = id.split('?')[0]
          if (!isAbsolute(path) || path.includes('node_modules')) continue
          inputs.add(slash(relative(repository, path)))
          for (const name of calls.get(id) ?? []) used.add(name)
        }
      }
      const usedActions = [...used].sort(byCodeUnit)
      const missing = usedActions.filter(name => !allowed.has(name))
      if (missing.length) throw new Error(`FRONTEND_ACTION_NOT_ALLOWED: ${missing.join(', ')}`)
      const modules = {}
      for (const action of usedActions) {
        const [module, name] = action.split('.')
        ;(modules[module] ??= []).push(name)
      }
      inventory = {
        version: 1, target, modules, exports: usedActions.length,
        ...(!overlay.dir && { headless: true }),
        usedActions, inputs: [...inputs].sort(byCodeUnit), serverModules: [],
      }
    },
  }
}
