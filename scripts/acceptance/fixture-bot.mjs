// Keep the fixture Bot and its new shared Environment in the same explicit workspace.
export async function createFixtureBot(rpc, workspaceId, input, rememberEnvironment, repositoryKeys = []) {
  const environment = await rpc('project-resources.saveEnvironment', [{
    workspaceId, name: input.name, scope: 'workspace', configuration: { repositoryKeys },
  }])
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(environment?.id ?? '')) throw new Error('fixture_environment_unavailable')
  // A lost second response may mean the Bot committed. Record the exact resource before submitting.
  await rememberEnvironment(environment.id)
  return rpc('bots.createBot', [{ ...input, environmentId: environment.id }, workspaceId])
}
