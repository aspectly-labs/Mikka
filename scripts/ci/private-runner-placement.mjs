import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

// Exact workflow bytes reviewed at private d7d4666 (mikka-cloud#509). The five manual
// docs/overlay/lifecycle workflow updates were reviewed at private f7fd2873: one
// read-only docs fallback and four comment/input-description changes. Removals are
// safe; all later edits, including runner changes, need public policy review.
// observe-cloudflare-runtime.yml and ops-scheduler-deploy.yml were re-reviewed at private
// 487f279d (mikka-cloud#600): same runners; only read-only credential reads and secret delivery.
// capture-retention.yml adds a bounded upload scope at private 7a2e7d5 (mikka-cloud#698).
// Its runner, manual trigger, permissions and existing source qualification stay the same.
// Private 53c5e89 and da5d16a only extend the two manual workflows' offline test lists.
// Private fc773d3 keeps both observers manual and main-only. The inactive scheduled branch
// is gone and alert enrollment reads its configured recipient. Runner limits are unchanged.
// Private 1ed526c updates the scheduler's Datadog source. Runner, trigger and permissions are unchanged.
const approvedWorkflows = Object.freeze({
  '.github/workflows/capture-retention.yml': '1fce2686bee3e91dfa0bb259c9b78219adf4d7c5434a71118d566dbed655fd70',
  '.github/workflows/cloudflare-billing-evidence.yml': 'f9182c2cfaa012a27435f1221d4e5ecb521ddc60e429261a82519e45f4f025ca',
  '.github/workflows/container-identity-metadata.yml': '57864183f1bb7b63c82d1ef45f8a581d6d1dd6910512ad4edcbb2cc856037e7a',
  '.github/workflows/docs-gates.yml': 'bb12d5d5471335f34138bbb5a79a3986ce0e8609bc80297df5858eb44ac3a26f',
  '.github/workflows/eve-lifecycle-tests.yml': '14c52f98e699411cf37821a5502a6e231ddeb2c4a2437ae1a8f4520010d73b44',
  '.github/workflows/eve-world-resources.yml': '912351b1cf33e4c1ccee722dddb1b818a6078072235389c8df412c4d9f7384bb',
  '.github/workflows/github-webhook-prepare.yml': '13a8fdc3d450e80d1e91932af28b81faac7263ced5935b243a62cb5f420d2d32',
  '.github/workflows/marketing-cloudflare-release.yml': '8e734ae3a6f8cb2687c5d1b3bd6d5d076e882f4057cffd3322962f283306848b',
  '.github/workflows/migration-drift.yml': '7d9f25946cf3105e794402ec46bc2e4120ca73fd20960d433ff6dcabb6da99e7',
  '.github/workflows/observe-cloudflare-runtime.yml': '7ee4c87f859e450fdf419b83c31b023ebe9d0c476dcff9095036f3cc8544e6bc',
  '.github/workflows/ops-scheduler-deploy.yml': '3430e2fd46837410a3cda7f2a8ab188c824e386aa4415ed722ea6a455bc81c1b',
  '.github/workflows/overlay-source-sync.yml': '22a833b602cf214c20e9cd52a94581d53767b88ccd6dab6b690d59ff0d538dc2',
  '.github/workflows/overlay-sync-tests.yml': '0293a28ddf9905ea8a2af4869871b146068c54c3c4f47e2232296f017d02e42d',
  '.github/workflows/private-source-download.yml': '795c9055b705095776983f91a22a62725b714a7a942e9bfeb676e849624618d0',
  '.github/workflows/product-task-canary.yml': '9d65ccc5473d8987f564b39f590223395fcb7e6b918c8c60381fb8cdc9d031cb',
  '.github/workflows/production-daemon-qualification.yml': 'e54873ad25403ae51203eaac9f160ae5d3cd9740e4321b70d2d790dea00b7304',
  '.github/workflows/public-migration-markers.yml': 'ee615e8b4997dee2982868d530b933cb3ac155f35c7fcab37196b683aa9c2ea1',
  '.github/workflows/runtime-native-alert.yml': 'aa62189681c42f034e006d2ccc1eec7815f4c8915bea7dbea99c3fdf92b4749a',
  '.github/workflows/runtime-observer-runner-canary.yml': 'be71c2c734859587e894e0da7f960cdac80bd7690853c0d5ad6cd00307d0b53f',
  '.github/workflows/vercel-project-billing.yml': '8a88971d6d6993ecd46d58f91f73374b3bade2692f468864866d6f3c472f64aa',
  '.github/workflows/vercel-workflow-inventory.yml': '361bbecfd13498e131f9c05bb05ba390a6f106bf16e3218b14654f07e91b73cf',
  '.github/workflows/verify-overlay-pin.yml': 'da9a97c2d26a74ab3a842be55fe290944561f34bfcf095695024dd0e363404dd',
  '.github/workflows/zero-residency-guard.yml': '0d20d10bfeaa64650301042db30bf5dc49f78933eeac2b492f05c0512ac48d03',
})
const fail = () => { throw new Error('CLOUD_PUBLIC_CI_PRIVATE_RUNNER_PLACEMENT') }

/** Hash approved bytes instead of interpreting untrusted YAML without a parser. */
export function assertApprovedWorkflowBytes(files, approved) {
  const seen = new Set()
  for (const { path, mode, bytes } of files) {
    if (seen.has(path) || mode !== '100644' || !Object.hasOwn(approved, path)
      || createHash('sha256').update(bytes).digest('hex') !== approved[path]) fail()
    seen.add(path)
  }
}

export function assertPrivateRunnerPlacement(directory, source) {
  if (!/^[a-f0-9]{40}$/.test(source ?? '')) fail()
  const git = args => execFileSync('git', ['-C', directory, ...args], { maxBuffer: 2 * 1024 * 1024, timeout: 10_000 })
  const rows = git(['ls-tree', '-rz', '--full-tree', source, '--', '.github/workflows']).toString('utf8').split('\0').filter(Boolean)
  const files = rows.flatMap(row => {
    const match = /^([0-7]{6}) blob ([a-f0-9]{40})\t([\s\S]+)$/.exec(row)
    if (!match) fail()
    const [, mode, blob, path] = match
    if (!/\.ya?ml$/i.test(path)) return []
    if (!Object.hasOwn(approvedWorkflows, path)) fail()
    return [{ path, mode, bytes: git(['cat-file', 'blob', blob]) }]
  })
  assertApprovedWorkflowBytes(files, approvedWorkflows)
}
