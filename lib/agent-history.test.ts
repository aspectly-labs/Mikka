import assert from 'node:assert/strict'
import test from 'node:test'
import { markdownLine } from './agent-history'

test('a bot row reads Markdown as its plain text', () => {
  assert.equal(markdownLine('## 结论\n\n**已合并** `#781`，见 [PR](https://github.com/x/y/pull/781)。'), '结论 已合并 #781，见 PR。')
})

test('a row preview reads every Markdown form as its words, like a chat app list', () => {
  // Headings, emphasis, quotes, lists, task boxes, rules and tables keep only their words.
  assert.equal(markdownLine('## 第 69 轮：检查结果\n\n- [x] **复核** 通过\n> 引用一句\n\n---\n\n| 列 | 值 |\n| --- | --- |\n| a | 1 |'), '第 69 轮：检查结果 复核 通过 引用一句 列 值 a 1')
  // A code fence reads as its first line; inline code keeps its text; HTML tags and images go, an image keeps its alt text.
  assert.equal(markdownLine('改好了：\n```ts\nconst a = 1\nconst b = 2\n```\n见 `fix()`'), '改好了： const a = 1 见 fix()')
  assert.equal(markdownLine('```\n\n```'), '')
  assert.equal(markdownLine('<details><summary>日志</summary>\n\n截图 ![构建图](https://x.test/a.png)</details>'), '日志 截图 构建图')
  // Autolinks read as their address; escaped characters as themselves; strikethrough and *italic* lose their marks.
  assert.equal(markdownLine('看 <https://example.com/a> 和 \\*星号\\*，~~旧~~ *新*'), '看 https://example.com/a 和 *星号*，旧 新')
  // Every typed marker goes, a named chat's too.
  assert.equal(markdownLine('对照 [[issue:6f1c2c4e-0d7a-4c1b-9a43-2b6c1f3e9a10]] 和 [[chat:6f1c2c4e-0d7a-4c1b-9a43-2b6c1f3e9a11]]'), '对照 和')
})
