/**
 * 心念弹窗的四类历史曲线（2026-12-22）。
 *
 * 用户的原话要点：
 * - 「我说的曲线图，是这四个的曲线图」——情绪 / 心境 / 性格 / 说话习惯；
 * - 「人设、此刻下方增加一个…切换，第一个 tab 显示当前，第二个显示历史」；
 * - 「记得维护成公共的组件，别写成多种用法」；
 * - 「通用功能尽量抽成通用组件」（这条也写进 AGENTS.md）。
 *
 * 这里守的是**结构**：只有一份折线图组件、一份分段切换组件，四类数据都走同一份。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')
const charts = readFileSync(path.join(ROOT, 'client/src/charts.ts'), 'utf8')
const count = (re) => (source.match(re) ?? []).length

test('折线图与分段切换各只有一份公共组件，四类不各写一套', () => {
  assert.equal((charts.match(/function TrendChart\(/g) ?? []).length, 1, '只该有一份 TrendChart')
  assert.equal(count(/function Segmented</g), 1, '只该有一份 Segmented')
  assert.equal(count(/h\(TrendChart,/g), 4, '情绪 / 心境 / 性格 / 说话习惯四张图都应调用同一份 TrendChart')
  assert.equal(count(/historyCard\(\{/g), 4, '四张历史卡只该用同一段卡片结构')
  assert.ok(!/function EmotionTrend|function VoiceTrend|function MoodTrend/.test(source), '不许给每类各写一张折线图')
  assert.match(charts, /type: 'line'/, 'ECharts 折线图没有用 line 系列')
  assert.ok(!/h\('polyline'/.test(source) && !/h\('polyline'/.test(charts), '手绘折线（polyline）还在')
})

test('人设页有「当前 / 历史」切换；四类都有可见的名字', () => {
  assert.match(source, /const \[personaMode, setPersonaMode\] = react\.useState<'now' \| 'history'>\('now'\)/)
  assert.match(source, /\{ value: 'now', label: '当前' \}/)
  assert.match(source, /\{ value: 'history', label: '历史' \}/)
  assert.match(source, /ariaLabel: '当前值还是历史曲线'/)
  assert.match(source, /const historyPoints = view\.history \?\? \[\]/, '历史页必须读投影的 history')
  for (const title of ['心境', '情绪', '性格', '说话习惯']) {
    assert.ok(
      new RegExp(`title: '${title}'`).test(source),
      `历史卡缺「${title}」——四类要各自看得见名字`,
    )
  }
})

test('历史每条都带来源：曲线数据把 source 传进去，说明里展示最近一次来源', () => {
  assert.match(source, /sources: moodHistory\.map\(\(record\) => record\.source\)/)
  assert.match(source, /sources: emotionHistory\.map\(\(record\) => record\.source\)/)
  assert.match(source, /sources: characterHistory\.map\(\(record\) => record\.source\)/)
  assert.match(source, /sources: voiceHistory\.map\(\(record\) => record\.source\)/)
  assert.match(source, /来源：\$\{last\.source === '' \? '没记下来源' : last\.source\}/)
  // 2026-12-23：折线图换 ECharts 后，tooltip 的"来源"在 charts.ts（ECharts formatter 里）。
  assert.match(charts, /来源：\$\{escapeHtml\(source === '' \? '这条记录没有来源' : source\)\}/)
})

test('当前页四类各自成卡：心境 / 情绪 / 性格 / 说话习惯', () => {
  // 2027-01-01 用户：「心境和情绪是放一块的，性格和说话习惯也是放一块的，这个得拆分一下」。
  for (const name of ['moodCard', 'emotionCard', 'characterCard', 'voiceCard']) {
    assert.match(source, new RegExp(`const ${name} = h\\(`), `缺 ${name}`)
  }
  // 四张卡的标题都在（顺序由四张卡各自负责，不再靠 h3 混在同一张卡里）。
  for (const title of ['心境', '情绪', '性格', '说话习惯']) {
    assert.match(source, new RegExp(`'${title}'`), `当前页缺「${title}」卡`)
  }

  // 四条说明仍在（颜色/口径别丢）
  assert.match(source, /心境：效价 \/ 唤醒 \/ 支配感三条进度条/)
  assert.match(source, /情绪：雷达图；一根轴一个情绪词/)
  assert.match(source, /性格：不是它自己说的/)
  assert.match(source, /说话习惯：六根轴出厂都是 0\.50/)
})
