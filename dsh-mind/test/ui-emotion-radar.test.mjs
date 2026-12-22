/**
 * 雷达图：从环图换过来（2026-12-17）、动态轴（12-17）、轴名带数值（12-18），
 * 再并成一张共用组件（12-18 用户问「你这用的是同一个组件吗，怎么两边的样式完全不一样」）。
 *
 * 这些断言是护栏：
 * - 环图那套（RingChart / ringSector / legend 样式）不许回来；
 * - 只有一张画图的 RadarChart，人设和情绪都调它，不再各画各的；
 * - 情绪那头的轴只含此刻有数据的词（在 points 里），不按固定 14 根画；
 * - 强度是 0–1 绝对刻度，不按占比归一化；
 * - 轴名后面必须带数值；轴少时网格不退化。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')

test('只有一张雷达组件，环图那套已经清干净', () => {
  assert.match(source, /function RadarChart\(/, '没有 RadarChart')
  assert.ok(!/function EmotionRadar\(/.test(source), '还有单独的 EmotionRadar：人设与情绪要共用 RadarChart')
  assert.ok(!/function RingChart\(/.test(source), 'RingChart 还在（死代码或没换掉）')
  assert.ok(!/ringSector\(/.test(source), 'ringSector 还在')
  assert.ok(!/\blegend\s*:\s*\{/.test(source), '图例样式 S.legend 还在（雷达用轴标签，不需要图例）')
})

test('人设与此刻都调同一张 RadarChart', () => {
  const calls = source.match(/h\(RadarChart,\s*\{/g) ?? []
  assert.equal(calls.length, 2, `RadarChart 的调用点应是人设 + 此刻共 2 处，实际 ${calls.length} 处`)
  // 人设那处带出厂基线；情绪那处不带（情绪静息是 0，没有出厂线）。
  assert.match(source, /h\(RadarChart,\s*\{[\s\S]*?key: 'emotions',\s*axes: emotionList\s*\}\)/, '此刻没有接上 RadarChart + emotionList')
  assert.match(source, /baseline: 0\.5/, '人设没传出厂基线 0.5')
})

test('情绪轴是动态的：只含此刻有数据的词（在 points 里）', () => {
  assert.match(source, /function emotionAxes\(/, '没有 emotionAxes（把情绪转成轴的函数）')
  // 有数据的判据是 points 里有没有这个词；不在里面的词连轴带名字一起过滤掉。
  assert.match(source, /\.filter\(\(word\) => byWord\.has\(word\)\)/, '没有按 points 过滤轴')
  assert.match(source, /const emotionList = emotionAxes\(view\.emotionWords \?\? \[\], view\.emotions\)/, '没有从投影生成轴')
  // 一根都没有时走空状态（emotionList.length > 0 的判断）。
  assert.match(source, /emotionList\.length > 0/, '没有空状态判断')
  // 面板不再自己定 0.01 / 0.02 之类的门槛（内核按 emotionFloor 筛过，那是第二份真相）。
  assert.ok(!/item\.strength > 0\.01/.test(source), '还留着 0.01 的过滤')
  assert.ok(!/strength >= 0\.02/.test(source), '还留着 0.02 的过滤')
})

test('强度直接当半径（0–1 绝对刻度），不按占比归一化', () => {
  assert.match(source, /const radius = rMax \* clamp01\(value\)/, '半径不是直接按强度')
  assert.ok(
    !/const share = total <= 0/.test(source),
    '环图里的 share（占比）计算又回来了：那是在编一个不存在的整体',
  )
})

test('轴名一律带数值；轴多时字号自动压小', () => {
  assert.match(source, /`\$\{axis\.label\} \$\{axis\.value\.toFixed\(2\)\}`/, '轴名后面没有数值')
  assert.match(source, /const labelSize = Math\.max\(11, Math\.min\(14, Math\.floor\(167 \/ n\)\)\)/, '没有随轴数缩字号')
})

test('轴少时网格不退化：3 根以上用多边形，1–2 根用圆形', () => {
  assert.match(source, /const polygonGrid = n >= 3/)
  // 2 根轴时连一条线；1 根时只有点——不补空轴、不硬凑闭合形状。
  assert.match(source, /if \(n >= 3\) \{/)
  assert.match(source, /else if \(n === 2\) \{/)
  // 出厂基线只画在多边形网格上（人设固定 6 根轴）。
  assert.match(source, /if \(baseline !== undefined && polygonGrid\) \{/)
})

test('提示文案是雷达的说法，不再说"环里每一块"', () => {
  // 2026-12-22：把「此刻」拆成心境（进度条）与情绪（雷达）两块，提示文案跟着重写。
  // 要守的性质没变：情绪那头是**雷达**，不是环图。
  assert.match(source, /情绪：雷达图；一根轴一个情绪词，刻度 0–1/)
  assert.ok(!/环里每一块是一个情绪/.test(source), 'TIP_NOW 还是环图的说明')
})
