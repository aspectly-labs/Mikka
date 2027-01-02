import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gzipSync, gunzipSync } from 'node:zlib'
import { RUN_CHECKPOINT_TURN_MAX_INFLATED } from '@mikka/protocol/device'
import { createSecretMasker, identityMasker } from './secrets/mask'
import { prepareTurnPatch, readTurnPatch, scopedRepositoryChanges, turnFiles } from './thread-turn-patch'
import { parseUnifiedDiff } from './thread-changes'

const DIFF = `diff --git a/app/pricing/components/pricing-table.tsx b/app/pricing/components/pricing-table.tsx
index 1111111..2222222 100644
--- a/app/pricing/components/pricing-table.tsx
+++ b/app/pricing/components/pricing-table.tsx
@@ -19,3 +19,4 @@ export function PricingTable() {
 export function PricingTable({ plans }: Props) {
-  const rows = plans.map(toRow);
+  const competitors = useCompetitorPrices(plans);
+  const rows = plans.map((p) => toRow(p, competitors));

@@ -58,2 +59,2 @@
-    <PriceHeader />
+    <PriceHeader showCompetitors />
 </Table>
diff --git a/lib/pricing/competitors.ts b/lib/pricing/competitors.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/lib/pricing/competitors.ts
@@ -0,0 +1,2 @@
+import { z } from "zod";
+export const Price = z.object({});
\\ No newline at end of file
diff --git a/old-name.ts b/new-name.ts
similarity index 90%
rename from old-name.ts
rename to new-name.ts
diff --git a/public/logo.png b/public/logo.png
index 4444444..5555555 100644
Binary files a/public/logo.png and b/public/logo.png differ
`

test('files come in the diff\'s order with their own and the total +x −y', () => {
  const changes = parseUnifiedDiff(DIFF)
  assert.deepEqual(changes.files.map(file => file.path), ['app/pricing/components/pricing-table.tsx', 'lib/pricing/competitors.ts', 'new-name.ts', 'public/logo.png'])
  assert.deepEqual(changes.files.map(file => [file.additions, file.deletions]), [[3, 2], [2, 0], [0, 0], [0, 0]])
  assert.equal(changes.additions, 5)
  assert.equal(changes.deletions, 2)
  assert.equal(changes.files[1].status, 'added')
  assert.deepEqual([changes.files[2].status, changes.files[2].previousPath], ['renamed', 'old-name.ts'])
  assert.equal(changes.files[3].binary, true)
})

test('lines the diff left out fold into 「N 行未修改」 runs before and between hunks', () => {
  const [table, created] = parseUnifiedDiff(DIFF).files
  const folds = table.blocks.flatMap(block => block.kind === 'unchanged' ? [block.count] : [])
  // 18 lines before line 19; then old lines 22–57 between the hunks.
  assert.deepEqual(folds, [18, 36])
  assert.equal(table.blocks[0].kind, 'unchanged')
  // A new file has nothing unchanged.
  assert.equal(created.blocks.some(block => block.kind === 'unchanged'), false)
})

test('each line keeps its old and new numbers; an added line has no old number', () => {
  const [table] = parseUnifiedDiff(DIFF).files
  const lines = table.blocks.flatMap(block => block.kind === 'line' ? [block.line] : [])
  assert.deepEqual(lines.slice(0, 5).map(line => [line.kind, line.old, line.new]), [
    ['context', 19, 19], ['removed', 20, null], ['added', null, 20], ['added', null, 21], ['context', 21, 22],
  ])
  assert.deepEqual(lines.slice(5).map(line => [line.kind, line.old, line.new]), [['removed', 58, null], ['added', null, 59], ['context', 59, 60]])
  assert.equal(lines[1].text, '  const rows = plans.map(toRow);')
})

test('a hunk that only adds or only removes starts where git puts its empty side', () => {
  const text = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -3,1 +3,2 @@
-x
+y
+z
@@ -10,0 +12,2 @@
+p
+q
@@ -20,2 +22,0 @@
-r
-s
`
  const [file] = parseUnifiedDiff(text).files
  assert.deepEqual(file.blocks.flatMap(block => block.kind === 'line' ? [[block.line.old, block.line.new]] : []), [
    [3, null], [null, 3], [null, 4], [null, 12], [null, 13], [20, null], [21, null],
  ])
})

test('a change of thousands of lines parses whole', () => {
  const lines = Array.from({ length: 3000 }, (_, index) => index % 3 === 0 ? `-old ${index}` : index % 3 === 1 ? `+new ${index}` : ` same ${index}`)
  const [file] = parseUnifiedDiff(`diff --git a/big.ts b/big.ts\n--- a/big.ts\n+++ b/big.ts\n@@ -1,2000 +1,2000 @@\n${lines.join('\n')}\n`).files
  assert.deepEqual([file.additions, file.deletions, file.blocks.length], [1000, 1000, 3000])
  assert.deepEqual(file.blocks.at(-1), { kind: 'line', line: { kind: 'context', old: 2000, new: 2000, text: 'same 2999' } })
})

test('binary file paths with spaces survive the unquoted git header', () => {
  const [file] = parseUnifiedDiff(`diff --git a/a file.bin b/a file.bin
index c1b0730..a08fd8b 100644
Binary files a/a file.bin and b/a file.bin differ
`).files
  assert.equal(file.path, 'a file.bin')
  assert.equal(file.binary, true)
})

test('binary paths containing the header separator keep the unchanged real path', () => {
  const [file] = parseUnifiedDiff(`diff --git a/a b/file.bin b/a b/file.bin
index c1b0730..a08fd8b 100644
Binary files a/a b/file.bin and b/a b/file.bin differ
`).files
  assert.equal(file.path, 'a b/file.bin')
})

test('quoted paths with many escapes parse in linear time', () => {
  const escaped = 'x'.repeat(10000).replace(/x/g, '\u4e2d')
  const [file] = parseUnifiedDiff(`diff --git "${escaped}" "${escaped}"
index c1b0730..a08fd8b 100644
Binary files "${escaped}" and "${escaped}" differ
`).files
  assert.equal(file.path.length, 10000)
})

test('copy metadata owns the destination path even when the header is ambiguous', () => {
  const [file] = parseUnifiedDiff(`diff --git a/a b/source.bin b/a b/copy.bin
similarity index 100%
copy from a b/source.bin
copy to a b/copy.bin
`).files
  assert.equal(file.path, 'a b/copy.bin')
  assert.equal(file.status, 'added')
  assert.equal(file.previousPath, null)
})

test('prefix-free deletions with spaces keep the old metadata path', () => {
  const [file] = parseUnifiedDiff(`diff --git old file.txt old file.txt
deleted file mode 100644
index 1111111..0000000 100644
--- old file.txt
+++ /dev/null
@@ -1 +0,0 @@
-before
`).files
  assert.equal(file.path, 'old file.txt')
  assert.equal(file.status, 'deleted')
  assert.equal(file.deletions, 1)
})

test('custom source prefixes do not corrupt deleted file destinations', () => {
  const [file] = parseUnifiedDiff(`diff --git old/foo b/foo
deleted file mode 100644
index 1111111..0000000 100644
--- old/foo
+++ /dev/null
@@ -1 +0,0 @@
-before
`).files
  assert.equal(file.path, 'foo')
  assert.equal(file.status, 'deleted')
})

test('a terminal patch owns the visible file list, additions, deletions and masked readback', () => {
  const value = 'masked-test-value'
  const mask = createSecretMasker([{ name: 'sample', value }])
  const text = DIFF.replaceAll('competitors', value)
  const turn = prepareTurnPatch({ state: 'ready', patch: gzipSync(text).toString('base64') }, mask)
  assert.ok(turn.patch)
  assert.ok(!gunzipSync(turn.patch).toString().includes(value))
  const result = readTurnPatch(turn.patch)
  assert.equal(result.state, 'ready')
  assert.ok(!JSON.stringify(result).includes(value))
  const files = result.changes.files.map(file => file.path)
  assert.deepEqual(files, ['app/pricing/components/pricing-table.tsx', 'lib/pricing/[secret:sample].ts', 'new-name.ts', 'public/logo.png'])
  const turnSummary = { state: 'ready', additions: 5, deletions: 2 }
  assert.deepEqual(turn.summary, { ...turnSummary, files })
  assert.deepEqual(turnFiles(turn.summary, ['older.txt']), { filesChanged: files, turnSummary })
})

test('a conversation never uses hidden files, a malformed patch, or a cumulative checkpoint as a preview', () => {
  const submit = (data: string | Buffer) => prepareTurnPatch({
    state: 'ready', patch: gzipSync(data).toString('base64'),
  }, identityMasker)
  for (const invalid of [Buffer.from([0xff, 0x00]), 'not a diff', DIFF.replace('old-name.ts', '.env').replace('rename from old-name.ts', 'rename from .env'),
    DIFF.replaceAll('new-name.ts', '.ssh/key'), DIFF.replaceAll('public/logo.png', '/../outside'), DIFF + DIFF]) {
    assert.deepEqual(submit(invalid), { patch: null, summary: null })
  }
  assert.deepEqual(prepareTurnPatch({ state: 'ready', patch: Buffer.from('no gzip').toString('base64') }, identityMasker),
    { patch: null, summary: null })
  const tooLarge = { patch: null, summary: { state: 'tooLarge' } }
  assert.deepEqual(submit(Buffer.alloc(RUN_CHECKPOINT_TURN_MAX_INFLATED + 1)), tooLarge)
  assert.deepEqual(submit(DIFF + '\n'.repeat(50_001)), tooLarge)
  assert.deepEqual(prepareTurnPatch({ state: 'tooLarge' }, identityMasker), tooLarge)
  assert.deepEqual(submit(''), { patch: null, summary: { state: 'none' } })
  assert.deepEqual(turnFiles(submit('').summary, ['old']), { filesChanged: [], turnSummary: undefined })
  assert.deepEqual(turnFiles(null, ['a', '.env', '', 'a', 'b']), { filesChanged: ['a', 'b'], turnSummary: { state: 'reported' } })
  assert.deepEqual(turnFiles({ state: 'tooLarge' }, ['new']), { filesChanged: ['new'], turnSummary: { state: 'tooLarge' } })
})

test('reported files keep distinct frozen repository identities and never resolve outside the selection', () => {
  const keys = ['v2/github.com/team/one', 'v2/github.com/team/two']
  assert.deepEqual(scopedRepositoryChanges(keys, undefined, ['team/one/README', 'team/two/README']), {
    files: keys.map(repositoryKey => ({ repositoryKey, path: 'README', status: 'modified', committed: false })),
    unavailable: [],
  })
  assert.deepEqual(scopedRepositoryChanges(keys, undefined, []), { files: [], unavailable: [] })
  for (const value of [null, ['team/one-other/README'], ['team/one/../two/README'], ['team/one/.env'], ['README']])
    assert.equal(scopedRepositoryChanges(keys, undefined, value), null)
})

test('structured repositoryChanges preserves real git statuses and partial unavailable failures', () => {
  const keys = ['v2/github.com/team/one', 'v2/github.com/team/two']
  assert.deepEqual(
    scopedRepositoryChanges(keys, {
      files: [
        { repositoryKey: keys[0], path: 'README.md', status: 'modified' },
        { repositoryKey: keys[0], path: 'added.ts', status: 'added' },
        { repositoryKey: keys[0], path: 'draft.txt', status: 'untracked' },
        { repositoryKey: keys[0], path: 'gone.ts', status: 'deleted' },
        { repositoryKey: keys[0], path: 'moved.ts', status: 'renamed' },
      ],
      unavailable: [keys[1]],
    }, []),
    {
      files: [
        { repositoryKey: keys[0], path: 'README.md', status: 'modified', committed: false },
        { repositoryKey: keys[0], path: 'added.ts', status: 'added', committed: false },
        { repositoryKey: keys[0], path: 'draft.txt', status: 'untracked', committed: false },
        { repositoryKey: keys[0], path: 'gone.ts', status: 'deleted', committed: false },
        { repositoryKey: keys[0], path: 'moved.ts', status: 'renamed', committed: false },
      ],
      unavailable: [keys[1]],
    },
  )
  // Legacy fallback retains partial unavailable repositories from knownIssues.
  assert.deepEqual(
    scopedRepositoryChanges(keys, undefined, ['team/one/README.md'], ['File changes unavailable for team/two']),
    {
      files: [{ repositoryKey: keys[0], path: 'README.md', status: 'modified', committed: false }],
      unavailable: [keys[1]],
    },
  )
  // Out-of-scope repository keys, hidden files, and malformed payloads fail closed.
  for (const invalid of [
    { files: [{ repositoryKey: 'v2/github.com/team/other', path: 'a.ts', status: 'modified' }] },
    { files: [{ repositoryKey: keys[0], path: '.env', status: 'untracked' }] },
    { files: [], unavailable: ['v2/github.com/team/other'] },
    { files: 'bad' },
  ]) {
    assert.equal(scopedRepositoryChanges(keys, invalid, []), null)
  }
})
