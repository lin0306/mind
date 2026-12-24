/**
 * 进度条（ECharts 横条）的列布局（2026-12-25 用户要求）。
 *
 * 用户原话：
 * > 这个进度条左侧的文字左对齐，而不是右对齐，文字和进度条之间的间距，应该是根据
 * > 最长的那行文字来定，文字长度超过一定长度需要省略，这个证据不足和证据充足，应该
 * > 固定在右侧，现在的位置显示数值
 *
 * 四件事分开守：
 * 1. 左列文字左对齐（原来是 ECharts yAxis 默认的右对齐）；
 * 2. 左列宽度按本组最长标签算，超过上限截断并加 `…`；
 * 3. 证据（证据不足 / 证据充足 / N 条证据）进独立的右侧列，不跟着条尾走；
 * 4. 条尾仍然是数值。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')
const charts = readFileSync(path.join(ROOT, 'client/src/charts.ts'), 'utf8')

test('左列左对齐，列宽按本组最长标签算', () => {
  assert.match(
    charts,
    /const labels = items\.map\(\(item\) => fitText\(item\.name, theme\.font, 12, BAR_LABEL_MAX_WIDTH\)\)/,
    '左列没有按最长标签量宽度',
  )
  assert.match(
    charts,
    /const leftWidth = Math\.ceil\(Math\.max\(0, \.\.\.labels\.map\(\(label\) => label\.width\)\)\)/,
    '左列宽度没有取本组最大值',
  )
  assert.match(charts, /const gridLeft = leftWidth \+ BAR_LABEL_GAP/, '网格左边距不是按左列宽度算的')
  assert.match(charts, /axisLabel: \{[\s\S]*?align: 'left'[\s\S]*?margin: labelMargin/, '左列标签不是左对齐')
})

test('超过上限的标签截断并加省略号', () => {
  assert.match(charts, /const BAR_LABEL_MAX_WIDTH = 92/)
  assert.match(charts, /function fitText\(/)
  assert.match(charts, /if \(full <= maxWidth\) return \{ text, width: full \}/, '没有先判断是否超过上限')
  assert.ok(charts.includes("join('')}…"), '截断后没有加省略号')
  // 不再把完整的 item.name 直接贴到轴上。
  assert.ok(
    !/data: \[item\.name\]/.test(charts),
    '还在把完整标签直接当 yAxis 数据，超长文字不会被省略',
  )
})

test('证据固定在右侧独立一列；条尾显示数值', () => {
  assert.match(charts, /rightLabel\?: string/, 'BarItem 没有右侧标签字段')
  assert.match(
    charts,
    /const hasRightLabels = items\.some\(\(item\) => item\.rightLabel !== undefined\)/,
    '没有判断这组是否需要右列',
  )
  assert.match(charts, /const gridRight = valueWidth \+ rightWidth/, '右列宽度没有从条区域里让出来')
  assert.match(charts, /position: 'right'/, '没有右侧 y 轴')
  assert.match(charts, /margin: valueWidth/, '右列没有固定在数值列之后')
  assert.match(
    source,
    /label: axis\.value\.toFixed\(2\),[\s\S]{0,200}?rightLabel:\s*axis\.evidence < 3/,
    '性格条的条尾不是数值，或证据没有进右列',
  )
})
