export function subscriptionJobs(run, validated = true) {
  const names = ['test', 'check', validated ? 'validate / build' : 'validate', 'await-web', 'subscriptions',
    validated ? 'publish / deploy' : 'publish', 'cleanup']
  return { total_count: names.length, jobs: names.map((name, index) => ({ id: index + 1, name,
    run_id: run.id, run_attempt: run.run_attempt, head_sha: run.head_sha, status: 'completed',
    conclusion: validated || index < 2 ? 'success' : 'skipped' })) }
}
export function buildTimeJobs(run) {
  // Official run 44140435060/1: #2789 retained the build, publication and
  // cleanup jobs, and retired the separate subscription/deploy jobs.
  const names = ['test', 'check', 'web-ready', 'release / recheck', 'release / validate / build',
    'release / await-web', 'release / templates', 'release / cleanup', 'release / remember-failure']
  return { total_count: names.length, jobs: names.map((name, index) => ({ id: index + 1, name,
    run_id: run.id, run_attempt: run.run_attempt, head_sha: run.head_sha, status: 'completed',
    conclusion: name === 'release / remember-failure' ? 'skipped' : 'success',
    ...(name === 'release / templates' ? { steps: [
      { number: 11, name: 'Make only fully accepted candidates public', status: 'completed', conclusion: 'success' },
      { number: 12, name: 'Preserve the complete public release report', status: 'completed', conclusion: 'success' },
    ] } : {}) })) }
}
