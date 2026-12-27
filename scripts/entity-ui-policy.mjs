import ts from 'typescript'

// The backend owns these operations. The shared application owns their presentation.
export const entityContracts = [
  { entity: 'Task', sources: [['app/actions/issues.ts', 'pollIssue', 'saveIssue'], ['lib/task-presentation-read.ts', 'readTaskPresentations']] },
  { entity: 'Thread', sources: [['app/actions/agents.ts', 'getIssueThread', 'sendIssueThreadReply', 'stopRun']] },
  { entity: 'Review diff', sources: [['app/actions/agents.ts', 'getThreadChanges'], ['lib/thread-changes.ts', 'parseUnifiedDiff']] },
  { entity: 'Search', sources: [['app/api/search/route.ts', 'GET'], ['lib/federated-search/input.ts', 'parseInput'], ['lib/federated-search/store.ts', 'readSearchPage']] },
  { entity: 'Project', sources: [['app/actions/projects.ts', 'listProjectEvents', 'updateProjectProperties']] },
  { entity: 'Artifact', sources: [['app/actions/artifacts.ts', 'getArtifact', 'getArtifactText', 'shareArtifact', 'stopSharingArtifact', 'saveArtifactVersion']] },
  { entity: 'Group conversation', sources: [['app/api/conversations/[id]/messages/route.ts', 'GET', 'POST']] },
  { entity: 'Bot name', sources: [['app/actions/bots.ts', 'updateBot']] },
  { entity: 'Settings device', sources: [['app/actions/agents.ts', 'renameDevice', 'setDeviceEnabled', 'removeDevice', 'sendDeviceCommand']] },
]

const detailName = /^[A-Z][A-Za-z0-9]*Detail(?:Page|Panel|Screen)?$/
const taskController = /^(?:(?:use)?(?:Task|Issue)(?:Detail|Panel)Controller|TaskPanel|TaskForm)$/
const sharedHooks = new Set(['useInboxCount', 'factoryQuestionsVersion', 'useFactoryQuestions', 'useChatComposer'])
const nativeDetailPath = /^apps\/mobile\/app\/(?:[^/]+\/)*\[[^/]+\](?:\/index)?\.tsx$/

const sourceFile = (file, text) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const exported = node => node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)

// Only top-level component declarations count; a DTO type, comment, or private
// helper inside the existing editor is not a new business detail entry point.
function declarations(source) {
  const names = []
  for (const node of source.statements) {
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
      if (node.name) names.push({ name: node.name.text, node, exported: exported(node) })
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const item of node.exportClause.elements) if (!item.isTypeOnly)
        names.push({ name: item.name.text, node: item, exported: true })
    } else if (ts.isVariableStatement(node)) {
      for (const item of node.declarationList.declarations) if (ts.isIdentifier(item.name))
        names.push({ name: item.name.text, node: item, exported: exported(node) })
    }
  }
  return names
}

export function auditEntityDetail(file, text) {
  if (/\.(?:test|spec|stories)\./.test(file)) return []
  if (nativeDetailPath.test(file)) return [{ file, line: 1, column: 1,
    rule: 'entity/native-detail-route', message: 'Native detail routes belong to the frontend.' }]
  if (!/^(?:components|hooks|lib|features|shared|routes|apps\/mobile\/(?:features|app)|apps\/desktop\/src\/renderer)\//.test(file)
    || !/(?:Detail|TaskPanel|TaskForm|PanelController|useInboxCount|factoryQuestionsVersion|useFactoryQuestions|useChatComposer)/.test(text)) return []
  const source = sourceFile(file, text)
  const violations = []
  for (const entry of declarations(source)) {
    const duplicate = taskController.test(entry.name)
    const unregistered = !file.startsWith('lib/') && entry.exported && detailName.test(entry.name)
    const duplicateSharedHook = sharedHooks.has(entry.name)
    if (!duplicate && !unregistered && !duplicateSharedHook) continue
    const position = source.getLineAndCharacterOfPosition(entry.node.getStart(source))
    violations.push({ file, line: position.line + 1, column: position.character + 1,
      rule: duplicateSharedHook ? 'entity/shared-hook-owner' : 'entity/detail-source',
      message: duplicateSharedHook
        ? `${entry.name} belongs to the shared application.`
        : `${entry.name} must use a registered canonical business operation or its compact/native adapter.` })
  }
  return violations
}

export function verifyEntityContracts(read) {
  const diagnostics = []
  for (const contract of entityContracts) {
    for (const [file, ...names] of contract.sources) {
      const text = read(file)
      const actual = new Set(text === undefined ? [] : declarations(sourceFile(file, text)).filter(item => item.exported).map(item => item.name))
      for (const name of names) if (!actual.has(name)) diagnostics.push({ file, line: 1, column: 1,
        rule: 'entity/contract-export', message: `${contract.entity} requires the declared export ${name}.` })
    }
  }
  return diagnostics
}
