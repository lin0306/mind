/**
 * 心念页「人设」tab 的卡片布局（2026-12-18 用户要求）。
 *
 * 用户原话：
 *
 * > 两边的顺序都固定一下，进度条然后是图，人设的另外两项，单独开两个卡片
 *
 * 落地成三件事：
 * 1. 「此刻」「人设」两张数据卡同构：进度条在前、雷达图在后；
 * 2. 人设卡里除数据之外的「内核」「我是谁」各自一张卡（从人设卡里搬出去）；
 * 3. 四张卡都进同一个两列网格（`chartGrid`）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')

const slice = (from, to) => {
  const start = source.indexOf(from)
  const end = source.indexOf(to)
  assert.ok(start >= 0 && end > start, `找不到片段：${from} → ${to}`)
  return source.slice(start, end)
}

test('此刻：进度条在前、雷达图在后', () => {
  const card = slice('const nowCard = h(', 'const personaCard = h(')
  // 2026-12-23：条形换成 ECharts（`Bars`）；顺序约束不变。
  const bars = card.indexOf("ariaLabel: '心境'")
  const chart = card.indexOf('h(RadarChart')
  assert.ok(bars >= 0, '此刻卡里找不到进度条')
  assert.ok(chart >= 0, '此刻卡里找不到雷达图')
  assert.ok(bars < chart, '此刻还是图在前、条在后（用户要的是进度条然后是图）')
})

test('人设：进度条在前、雷达图在后', () => {
  const card = slice('const personaCard = h(', 'const kernelCard = h(')
  const bars = card.indexOf("ariaLabel: '性格'")
  const chart = card.indexOf('h(RadarChart')
  assert.ok(bars >= 0, '人设卡里找不到进度条')
  assert.ok(chart >= 0, '人设卡里找不到雷达图')
  assert.ok(bars < chart, '人设卡不是条在前、图在后')
})

test('人设的另外两项各自成卡：内核、自我介绍', () => {
  // 内核那几行（内核 / 内核变化历史 / 硬边界）从人设节的文字里拆出来
  assert.match(source, /const isKernelLine = \(line: string\): boolean => line\.startsWith\('内核'\) \|\| line\.startsWith\('硬边界'\)/)
  assert.match(source, /const kernelLines = personaLines\.filter\(isKernelLine\)/)
  // 两张新卡各有自己的标题
  assert.match(source, /key: 'kernel', style: \{ \.\.\.S\.card, marginTop: 0 \}/, '没有内核卡')
  assert.match(source, /h\('h2', \{ key: 'h', style: S\.cardTitle \}, '内核'\)/, '内核卡没标题')
  assert.match(source, /key: 'who', style: \{ \.\.\.S\.card, marginTop: 0 \}/, '没有自我介绍卡')
  assert.match(source, /h\('h2', \{ key: 'h', style: S\.cardTitle \}, '自我介绍'\)/, '自我介绍卡没标题')
  // 标题已是「内核」，行首的「内核：」去掉（别的行照原样）
  assert.match(source, /line\.startsWith\('内核：'\) \? line\.slice\('内核：'\.length\) : line/)
})

test('人设卡不再抱着「自我介绍」的文档正文', () => {
  const card = slice('const personaCard = h(', 'const kernelCard = h(')
  assert.ok(!/style: S\.doc/.test(card), '人设卡里还有旧文档 pre')
  // 固定字段现在在 who 卡里，不再是文档 pre
  const who = slice('const whoCard = h(', '// ⚠️ 这里原来有一块')
  assert.match(who, /introRows/, '自我介绍卡没有读固定字段')
  assert.match(source, /const intro = view\.selfIntro/, '没有从 view.selfIntro 读固定字段')
  assert.ok(!/style: S\.doc/.test(who), '自我介绍卡还在用旧文档 pre')
})

test('四张卡同在一个两列网格里', () => {
  assert.match(source, /S\.chartGrid \}, nowCard, personaCard, kernelCard, whoCard\)/, '网格没有四张卡')
})
