/**
 * 雷达图：从环图换到雷达（2026-12-17），2026-12-23 再按用户要求
 *「全部换成 echarts + 按需打包」整体换成 ECharts 雷达。
 *
 * 这些断言是护栏：
 * - 环图那套（RingChart / ringSector / S.legend）与自绘雷达不许回来；
 * - 只引 ECharts 用得上的模块（charts / components / renderers），不引整包；
 * - 情绪轴仍是动态的（只含此刻有数据的词）；
 * - 轴名仍带数值；轴少于 3 根时退化成 ECharts 横条（雷达会退化）；
 * - 少一根/多一根时数值不被占比归一化。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')
const charts = readFileSync(path.join(ROOT, 'client/src/charts.ts'), 'utf8')
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

test('图表全部换成 ECharts（按需引入）；环图 / 自绘雷达不许回来', () => {
  assert.ok(pkg.devDependencies?.echarts, 'echarts 应在 devDependencies（构建时打进客户端）')
  assert.equal(pkg.dependencies?.echarts, undefined, '不能作为运行时依赖——客户端要内联打包')
  assert.match(charts, /from 'echarts\/core'/)
  assert.match(charts, /from 'echarts\/charts'/)
  assert.match(charts, /from 'echarts\/components'/)
  assert.match(charts, /from 'echarts\/renderers'/)
  assert.match(charts, /use\(\[/, '要按需 use 用到的图表与组件')
  assert.ok(!/from 'echarts'\s*$/.test(charts.trim()), '不许 import 整包 echarts')
  assert.ok(!/function EmotionRadar\(/.test(source), '还有单独的 EmotionRadar：人设与情绪要共用 RadarChart')
  assert.ok(!/function RingChart\(/.test(source), 'RingChart 还在（死代码或没换掉）')
  assert.ok(!/ringSector\(/.test(source), 'ringSector 还在')
  assert.ok(!/function RadarChart\(/.test(source), 'index.ts 里还有自绘 RadarChart')
  assert.ok(!/h\('polygon'/.test(source), '自绘多边形（雷达）还在')
  assert.ok(!/h\('polygon'/.test(charts), 'charts.ts 里还在手画多边形')
})

test('客户端产物由 tsdown 打包（ECharts 内联），构建脚本不能再只跑 tsc', () => {
  assert.match(pkg.scripts.build, /tsdown -c tsdown\.client\.config\.ts/, '构建脚本没有客户端打包这一步')
  const config = readFileSync(path.join(ROOT, 'tsdown.client.config.ts'), 'utf8')
  assert.match(config, /entry: \['client\/src\/index\.ts'\]/)
  assert.match(config, /format: \['cjs'\]/, '客户端产物必须仍是 CJS')
  assert.match(config, /minify: true/, '客户端产物没压缩：ECharts 内联后会过大')
  assert.match(config, /neverBundle: \['react', 'react-dom'\]/, 'react / react-dom 必须留给宿主')
})

test('性格/说话习惯与情绪都调同一张 ECharts RadarChart', () => {
  const calls = source.match(/h\(RadarChart,\s*\{/g) ?? []
  assert.equal(calls.length, 2, `RadarChart 的调用点应是人设 + 此刻共 2 处，实际 ${calls.length} 处`)
  // 人设那处带出厂基线；情绪那处不带（情绪静息是 0，没有出厂线）。
  assert.match(
    source,
    /h\(RadarChart,\s*\{[\s\S]*?key: 'emotions',\s*ariaLabel: '情绪',\s*axes: emotionList,\s*height: 300\s*\}\)/,
    '情绪没有接上 RadarChart + emotionList，或没把高度收进卡片',
  )
  assert.match(source, /baseline: 0\.5/, '人设没传出厂基线 0.5')
  assert.match(charts, /export function RadarChart\(/, 'charts.ts 里没有公共的 RadarChart')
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

test('刻度仍是 0–1 绝对强度（按值直接画），不按占比归一化', () => {
  assert.match(charts, /const values = axes\.map\(\(axis\) => clamp01\(axis\.value\)\)/, '雷达值不是直接取 0–1 强度')
  assert.ok(!/const share = total <= 0/.test(source), '环图里的 share（占比）计算又回来了：那是在编一个不存在的整体')
})

test('轴名一律带数值；轴多时字号自动压小', () => {
  assert.match(charts, /labelSize = Math\.max\(10, Math\.min\(13, Math\.floor\(167 \/ axes\.length\)\)\)/, '没有随轴数缩字号')
  assert.match(charts, /axisName:\s*\{[\s\S]*?formatter:/, '轴名没有 formatter 来补数值')
  assert.match(charts, /value\.toFixed\(2\)/, '轴名 formatter 里没写数值')
})

test('轴少于 3 根时退化成 ECharts 横条（雷达会退化）', () => {
  assert.match(charts, /if \(axes\.length < 3\) \{/)
  assert.match(charts, /return h\(Bars, \{/)
  assert.match(charts, /return h\(EChart, \{/)
})

test('情绪轴很多时收紧半径和高度，轴名不许顶出卡片', () => {
  assert.match(charts, /height: props\.height \?\? \(axes\.length > 8 \? 320 : 360\)/, '轴多时仍用 360 高的画布')
  assert.match(charts, /radius: axes\.length > 8 \? '48%' : '66%'/, '轴多时没有收紧雷达半径')
  assert.match(charts, /axisNameGap: axes\.length > 8 \? 6 : 8/, '轴多时没有收紧标签间距')
})

test('提示文案是雷达的说法，不再说"环里每一块"', () => {
  // 2026-12-22：把「此刻」拆成心境（进度条）与情绪（雷达）两块，提示文案跟着重写。
  // 要守的性质没变：情绪那头是**雷达**，不是环图。
  assert.match(source, /情绪：雷达图；一根轴一个情绪词，刻度 0–1/)
  assert.ok(!/环里每一块是一个情绪/.test(source), 'TIP_NOW 还是环图的说明')
})
