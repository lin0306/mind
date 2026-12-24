/**
 * 面板的**文案**里不许出现 markdown 星号（2026-12-11）。
 *
 * ## 为什么
 *
 * 这个面板是**手绘 DOM**（`h(tag, props, ...children)`），没有 markdown 渲染。
 * 所以在文案里写 `**加粗**`，用户看到的字面就是两个星号：
 *
 * > 记忆已清空：原有 6 条。**人设、性情基线、相处统计原样保留**（要连它们…
 *
 * 这条在真机上出现过三次（清空结果、重置结果、情绪环提示、性格轴说明），
 * 每次都是「我写的时候以为是 markdown，其实是一段纯文本」。
 *
 * ## 为什么做成测试
 *
 * 这类错**测试全绿、人眼一眼就看见**，但它散落在几十处文案里，
 * 而每加一句提示就可能再犯一次。扫一遍文件很便宜。
 *
 * ## 怎么写出强调
 *
 * 用「」括起来，或者用破折号引出。中文本来就靠这些标点断句，
 * 不依赖加粗也能读得出来——而且和这个面板其它文案一致。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 去掉注释，只留代码：注释里的星号是正常的（注释本来就该写 markdown）。 */
function codeOnly(file) {
  const text = readFileSync(file, 'utf8')
  const noBlock = text.replace(/\/\*[\s\S]*?\*\//g, '')
  return noBlock
    .split('\n')
    .map((line) => {
      const at = line.indexOf('//')
      return at < 0 ? line : line.slice(0, at)
    })
    .join('\n')
}

test('面板文案里不许有 markdown 星号（这里不渲染 markdown，会原样露出来）', () => {
  // 2026-12-23：图表抽到 charts.ts（ECharts 打包）后，它的 tooltip 文案也一样会显示给用户。
  const code = ['client/src/index.ts', 'client/src/charts.ts']
    .map((file) => codeOnly(path.join(ROOT, file)))
    .join('\n')
  const bad = []
  for (const line of code.split('\n')) {
    for (const match of line.matchAll(/'([^']*?)'|`([^`]*?)`/g)) {
      const content = match[1] ?? match[2] ?? ''
      if (content.includes('**')) bad.push(content.trim().slice(0, 80))
    }
  }
  assert.deepEqual(
    bad,
    [],
    `这些文案里的 ** 会原样显示给用户（改用「」或破折号强调）：\n  ${bad.join('\n  ')}`,
  )
})

test('中枢给面板的文案（sections / lines）也不许带星号', () => {
  // 面板把中枢 wire 过来的 `sections[].lines` 原样画出来，
  // 所以中枢那边写的字同样是"给人看的纯文本"——同一把尺子。
  const code = codeOnly(path.join(ROOT, '../dsh-mind/src/projection.ts'))
  const bad = []
  for (const line of code.split('\n')) {
    for (const match of line.matchAll(/'([^']*?)'|`([^`]*?)`/g)) {
      const content = match[1] ?? match[2] ?? ''
      if (content.includes('**')) bad.push(content.trim().slice(0, 80))
    }
  }
  assert.deepEqual(
    bad,
    [],
    `这些中枢文案会原样出现在面板上（改用「」或破折号）：\n  ${bad.join('\n  ')}`,
  )
})

test('设置页的字段标签 / 说明 / 分组说明也不许带星号', () => {
  // 2026-12-16 真机：设置页「记忆」组的说明里 `**「开启记忆」默认是关的**` 原样露出来了。
  // 那条文案在 `config.ts` 的 `CONFIG_GROUPS.note` —— 前两份检查都没扫到这个文件，
  // 所以它漏了过去。这一份把 config.ts 也纳入同一把尺子。
  const code = codeOnly(path.join(ROOT, '../dsh-mind/src/config.ts'))
  const bad = []
  for (const line of code.split('\n')) {
    for (const match of line.matchAll(/'([^']*?)'|`([^`]*?)`/g)) {
      const content = match[1] ?? match[2] ?? ''
      if (content.includes('**')) bad.push(content.trim().slice(0, 80))
    }
  }
  assert.deepEqual(
    bad,
    [],
    `这些设置页文案会原样显示给用户（改用「」或破折号）：\n  ${bad.join('\n  ')}`,
  )
})
