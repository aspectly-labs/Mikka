import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { candidateRange } from './merge-candidate-event.mjs'

const filters = JSON.parse(readFileSync(new URL('./merge-candidate-paths.json', import.meta.url)))
const { base, head } = candidateRange(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH)), process.env)
const files = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base, head], { encoding: 'utf8' }).split('\0')
const policyChanged = files.some(file => [
  '.github/workflows/ci-merge-candidate.yml',
  'scripts/ci/merge-candidate-paths.mjs',
  'scripts/ci/merge-candidate-event.mjs',
  'scripts/ci/merge-candidate-paths.json',
].includes(file))
// These path filters use GitHub's *, ** and **/ wildcards, including dotfiles.
const matcher = pattern => new RegExp('^' + pattern.split(/(\*\*\/|\*\*|\*)/).map(part => {
  if (part === '**/') return '(?:.*/)?'
  if (part === '**') return '.*'
  if (part === '*') return '[^/]*'
  return part.replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
}).join('') + '$')
for (const [workflow, paths] of Object.entries(filters)) {
  const selected = policyChanged || paths.map(matcher).some(pattern => files.some(file => pattern.test(file)))
  appendFileSync(process.env.GITHUB_OUTPUT, `${workflow}=${selected}\n`)
}
