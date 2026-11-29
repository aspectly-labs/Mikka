// Only real merge groups and GitHub-authenticated same-repository queue PRs may
// select the combined candidate's acceptance. The branch prefix alone is public.
export function candidateRange(event, env) {
  let base, head
  if (env.GITHUB_EVENT_NAME === 'merge_group') {
    base = event.merge_group?.base_sha
    head = event.merge_group?.head_sha
  } else {
    const pr = event.pull_request
    if (!isMergifyBatch(event, env)) {
      throw new Error('Expected an authenticated merge-queue candidate event')
    }
    base = pr.base?.sha
    head = pr.head?.sha
  }
  for (const sha of [base, head]) {
    if (!/^[a-f0-9]{40}$/.test(sha ?? '')) throw new Error('Expected a merge-candidate commit SHA')
  }
  return { base, head }
}

export function isMergifyBatch(event, env) {
  const pr = event.pull_request
  return env.GITHUB_EVENT_NAME === 'pull_request'
    && pr?.user?.login === 'mergify[bot]'
    && Boolean(env.GITHUB_REPOSITORY) && pr.head?.repo?.full_name === env.GITHUB_REPOSITORY
    && Boolean(pr.head?.ref?.startsWith('mergify/merge-queue/'))
}
