/**
 * 情绪从环形图换成雷达图（2026-12-17）。
 *
 * ## 用户原话
 *
 * > 心念的此刻，换成雷达图感觉效果会好一点，这个圆环，怎么看都感觉怪怪的
 *
 * 环图逼着把强度当"占比"读：一整圈切开，每块的角度是它在总和里的份额。
 * 可情绪强度是 14 根各自独立的 0–1 刻度，没有"总和"这回事。
 * 雷达按绝对强度画半径，不编比例。
 *
 * 这些断言是"别又改回环图"的护栏：
 * - 环图那套函数 / 图例（RingChart / ringSector / S.legend）不许留成死代码；
 * - 轴必须来自 `view.emotionWords`（内核词表全序），不能客户端自己排序；
 * - 强度直接当半径，不许再出现"占比/share"的计算。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')

test('此刻画的是雷达图，环图那套已经清干净', () => {
  assert.match(source, /function EmotionRadar\(/, '没有 EmotionRadar')
  assert.ok(!/function RingChart\(/.test(source), 'RingChart 还在（死代码或没换掉）')
  assert.ok(!/ringSector\(/.test(source), 'ringSector 还在')
  assert.ok(!/\blegend\s*:\s*\{/.test(source), '图例样式 S.legend 还在（雷达用轴标签，不需要图例）')
})

test('此刻用的是 EmotionRadar，轴取内核词表全序，点取投影来的情绪', () => {
  assert.match(
    source,
    /h\(EmotionRadar,\s*\{\s*key: 'emotions',\s*words: view\.emotionWords \?\? \[\],\s*points: view\.emotions\s*\}\)/,
    '渲染点没接上 EmotionRadar / emotionWords / emotions',
  )
})

test('强度直接当半径（0–1 绝对刻度），不按占比归一化', () => {
  assert.match(source, /return \[cx \+ radius \* Math\.cos\(angleOf\(index\)\), cy \+ radius \* Math\.sin\(angleOf\(index\)\)\]/)
  assert.ok(
    !/const share = total <= 0/.test(source),
    '环图里的 share（占比）计算又回来了：那是在编一个不存在的整体',
  )
})

test('提示文案改成雷达的说法，不再说"环里每一块"', () => {
  assert.match(source, /雷达图：每一根轴是一个情绪，刻度 0–1/)
  assert.ok(!/环里每一块是一个情绪/.test(source), 'TIP_NOW 还是环图的说明')
})

test('动态轴：没有数据的词不画轴', () => {
  // 2026-12-17 用户：「这个雷达图是动态的，如果此刻没有某个轴的数据，这个轴应该是不显示的」。
  // 有数据的判据是 points 里有没有这个词；不在里面的词连轴带名字一起过滤掉。
  assert.match(source, /const words = wordOrder\.filter\(\(word\) => byWord\.has\(word\)\)/, '没有按 points 过滤轴')
  assert.match(source, /if \(words\.length === 0\) return null/, '一根轴都没有时没有兜底')
  // 网格/形状/标签都只遍历过滤后的 words，不再遍历全词表。
  assert.ok(!/\bprops\.words\.map\(/.test(source), '还有地方直接遍历整张词表')
  // 面板不再自己定 0.02 的门槛（内核按 emotionFloor 筛过，那是第二份真相）。
  assert.ok(!/strength >= 0\.02/.test(source), '面板又写死了 0.02 的阈值')
})

test('轴少时网格不退化：3 根以上用多边形，1–2 根用圆形', () => {
  assert.match(source, /const polygonGrid = words\.length >= 3/)
  // 2 根轴时连一条线；1 根时只有点——不补空轴、不硬凑闭合形状。
  assert.match(source, /words\.length >= 3\) \{/)
  assert.match(source, /words\.length === 2\) \{/)
})

test('数值直接印在轴名后面（和人设那块一个格式）', () => {
  // 2026-12-18 用户：人设那块是「简洁 0.66」，此刻这块只显示了「满足」——得跟着一样。
  assert.match(source, /`\$\{word\} \$\{strength\.toFixed\(2\)\}`/, '轴名后面没有数值')
  // 名字最多 14 根；多了字号要压小，不然「好奇 0.18」这种会撞。
  assert.match(source, /const labelSize = Math\.max\(11, Math\.min\(14, Math\.floor\(161 \/ axes\)\)\)/, '没有随轴数缩字号')
})
