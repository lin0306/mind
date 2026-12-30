/**
 * 设置页「自我介绍」的保存交互（2026-12-30 用户要求）。
 *
 * 用户原话：这个丢弃改动和保存去掉，输入框输入什么，失焦的时候触发保存，没有撤销的功能。
 * 守三件事：没有保存/丢弃按钮；失焦触发 persona.update；没有撤销入口。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const client = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')

test('自我介绍：没有保存 / 丢弃按钮，失焦自动保存', () => {
  const start = client.indexOf('function PersonaBlock(')
  const end = client.indexOf('/** 档位 → 一句人话', start)
  assert.ok(start >= 0 && end > start, '找不到 PersonaBlock 片段')
  const block = client.slice(start, end)

  assert.ok(!block.includes("key: 'reload'"), '还有“丢弃改动”按钮')
  assert.ok(!block.includes("key: 'save'"), '还有“保存”按钮')
  assert.ok(!block.includes('丢弃改动'), '还有丢弃改动的文案/逻辑')
  assert.match(block, /onBlur:\s*\(event: unknown\) => blur\(/, '输入框没有失焦保存')
  assert.match(block, /callSettings\('persona\.update', \{ fields: snapshot \}\)/, '失焦后没有调 persona.update')
  assert.match(block, /没有撤销/, '交互约定里应写明没有撤销')
})
