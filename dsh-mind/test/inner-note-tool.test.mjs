/**
 * inner_note.feel 的工具描述与 schema（2026-12-31）。
 * 模型得先知道可以说感受，才会主动来写；同时只能选词表词和固定方向。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

const { innerNoteTool } = await import('../lib/index.js')
const { allWords } = await import('mind-core')

test('inner_note：有 feel 第一人称自述入口，且只允许词表和固定方向', () => {
  const tool = innerNoteTool()
  const feel = tool.parameters.properties.feel
  assert.ok(feel !== undefined, '工具里没有 feel 参数')
  assert.equal(feel.type, 'object')

  const props = feel.properties
  assert.ok(props.emotions !== undefined)
  assert.match(props.emotions.description, /挫败/)
  // 每一个词表情绪都能在描述里找到（模型看得到可选范围）
  for (const word of allWords()) {
    assert.ok(feel.description.includes(word), `描述里漏了情绪词「${word}」`)
  }
  assert.deepEqual(props.intensity.enum, ['轻', '中', '重'])
  assert.deepEqual(props.mood.enum, ['偏低', '偏高', '绷着', '松', '没底', '有底'])
  assert.deepEqual(props.voice.enum, [
    '更短',
    '更展开',
    '更暖',
    '更冷',
    '更直给',
    '更铺垫',
    '更主动',
    '更收着',
  ])
  assert.match(feel.description, /不填数字，不改性格/)
})
