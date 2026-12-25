/**
 * 0 值不显示（2026-12-25 用户要求）。
 *
 * 用户原话：
 * > 心境、性格、说话习惯也不应该是固定的几项，而是像情绪一样，有更多不同的数值才对，
 * > 0不显示
 *
 * 这里先守"0 不显示"这一半：
 * - 横条：值为 0 的项不画，整组都 0 时整块不占位；
 * - 雷达：值为 0 的轴不画；轴少于 3 根时照旧退化成横条；
 * - 历史曲线：整条都为 0 的序列不进图例、不画贴底线。
 *
 * 另一半「不固定的几项」要改内核的数据结构；目前核心里
 * 心境 3 个、性格 5 个、说话习惯 6 个都是固定字段。这里不偷偷做半步。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const charts = readFileSync(path.join(ROOT, 'client/src/charts.ts'), 'utf8')

test('横条：0 值项不画，整组都是 0 时整块不占位', () => {
  assert.match(charts, /const items = props\.items\.filter\(\(item\) => item\.value !== 0\)/)
  assert.match(charts, /if \(items\.length === 0\) return null/)
  assert.match(charts, /const height = 18 \+ items\.length \* 40/)
  assert.match(charts, /build: \(theme: ChartTheme\) => barsOption\(items, theme\)/)
})

test('雷达：0 值轴不画，剩余轴少于 3 根仍退化', () => {
  assert.match(charts, /const axes = props\.axes\.filter\(\(axis\) => axis\.value !== 0\)/)
  assert.match(charts, /if \(axes\.length === 0\) return null/)
  assert.match(charts, /if \(axes\.length < 3\) \{/)
  assert.match(charts, /build: \(theme: ChartTheme\) => radarOption\(axes, props\.baseline, theme\)/)
})

test('历史曲线：整条全 0 的序列不画、不进图例', () => {
  assert.match(
    charts,
    /const series = props\.series\.filter\(\(item\) => item\.values\.some\(\(value\) => value !== 0\)\)/,
  )
  assert.match(charts, /series\.length === 0/)
  assert.match(charts, /trendOption\(\{ \.\.\.props, series \}, theme\)/)
})
