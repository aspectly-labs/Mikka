import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

// #1414: both mobile and web poll incrementally. A separate full reader
// would reload 200 messages and every citation on each push or focus.
test('the retired full Coordinator chat reader stays out of production', () => {
  const result = spawnSync('git', ['grep', '-lw', 'getCoordinatorChat', '--', 'app', 'components', 'hooks', 'lib', ':!*.test.ts'], { encoding: 'utf8' })
  assert.equal(result.status, 1, result.stdout || result.stderr)
})
