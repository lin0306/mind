/**
 * 第一人称自述通道（2026-12-31）。
 *
 * 用户要求：监听是第三视角，模型应当能把「我此刻怎么感受」主动说出来；
 * 但它只说感受和意义，不直接填数字，也不能拿自评改性格。
 *
 * 这些用例钉的是：
 *  1. inner_note.feel 的情绪词真的进情感层，且来源标记为 self_report；
 *  2. 心境/说话习惯只走有限方向，有上限；
 *  3. 性格不因为自述改变（仍只认行为证据）；
 *  4. 同一份日志折两次得到同一个状态。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_TUNABLES as T,
  applyEvent,
  emptyState,
} from '../lib/index.js'

const fold = (state, event) => applyEvent(state, event, { tunables: T, sessionId: 's-1' })
const note = (payload, seq, time) => ({
  type: 'tool/call',
  seq,
  time,
  data: { name: 'inner_note', arguments: JSON.stringify(payload) },
})

test('自述情绪：词表里的词真进情感层，来源标 self_report，性格不动', () => {
  const base = emptyState(T, 0)
  const after = fold(
    base,
    note({ feel: { emotions: '挫败、烦躁', intensity: '中', why: '这个结论被否了' } }, 1, 1000),
  )
  assert.ok(after.affect.emotions.some((item) => item.word === '挫败'))
  assert.ok(after.affect.emotions.some((item) => item.word === '烦躁'))
  assert.ok(
    after.pulses.some((pulse) => pulse.kind === 'self_report' && pulse.because.includes('这个结论被否了')),
    '脉冲里要留自述来历，不能伪装成监听信号',
  )
  assert.deepEqual(after.character, base.character, '自述不能改性格')
})

test('自述心境 / 说话习惯：只走有限方向，不越过漂移上限', () => {
  const base = emptyState(T, 0)
  const after = fold(
    base,
    note({ feel: { mood: '偏低', voice: '更直给', why: '这段有点沉，想把话说直一点' } }, 1, 1000),
  )
  assert.ok(after.affect.mood.valence < base.affect.mood.valence, '偏低要真把心境压低')
  assert.ok(after.persona.voice.directness > base.persona.voice.directness, '更直给要真推一点')
  assert.ok(after.persona.voice.directness <= 0.5 + T.voiceDrift + 1e-9, '不许越过说话习惯上限')
  assert.deepEqual(after.character, base.character, '语气自述也不能改性格')
})

test('自述一次最多收配置个数的情绪词', () => {
  const base = emptyState(T, 0)
  const after = fold(
    base,
    note(
      { feel: { emotions: '挫败、烦躁、焦虑、疲惫、内疚、困惑、委屈' } },
      1,
      1000,
    ),
  )
  assert.ok(
    after.pulses.filter((pulse) => pulse.kind === 'self_report').length <= T.selfReportMaxEmotions,
    '一次自述不是倒垃圾，超过上限的词要忽略',
  )
})

test('自述不认识的情绪词 / 方向会被忽略，不静默改别的类', () => {
  const base = emptyState(T, 0)
  const after = fold(
    base,
    note({ feel: { emotions: '这不是情绪词', mood: '乱写', voice: '更凶' } }, 1, 1000),
  )
  assert.deepEqual(after.affect.emotions, base.affect.emotions)
  assert.deepEqual(after.affect.mood, base.affect.mood)
  assert.deepEqual(after.persona.voice, base.persona.voice)
})

test('自述也走同一条日志：折两次结果一致', () => {
  const payload = {
    feel: { emotions: ['挫败'], intensity: '重', mood: '没底', voice: '更暖', why: '被否了，有点没底' },
  }
  const first = fold(fold(emptyState(T, 0), note(payload, 1, 1000)), note(payload, 2, 2000))
  const second = fold(fold(emptyState(T, 0), note(payload, 1, 1000)), note(payload, 2, 2000))
  assert.deepEqual(first, second)
})
