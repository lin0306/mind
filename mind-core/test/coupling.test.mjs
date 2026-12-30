/**
 * 四类耦合（2026-12-28）的契约。
 *
 * 守的是用户的要求：「每一个模块的数据都是结合当下和其他模块的数据推导出来的，
 * 不然这边是正面的，那边是负面的。」每一条只钉一个耦合方向，避免以后被简化回去。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_TUNABLES as T,
  characterRateScale,
  coupleMood,
  coupleVoice,
  emptyState,
  signalGain,
  tuneSignals,
} from '../lib/index.js'

const PUSHBACK = { kind: 'user_pushback', weight: 1, because: '用户否定', at: 0 }

test('情绪信号会被心境 / 性格 / 说话习惯调权：默认恰好 1', () => {
  const base = emptyState(T, 0)
  assert.equal(signalGain(base, PUSHBACK), 1, '默认状态不许悄悄改旧行为')

  const low = emptyState(T, 0)
  low.affect.mood.valence = -0.6
  const high = emptyState(T, 0)
  high.affect.mood.valence = 0.5
  assert.ok(
    signalGain(low, PUSHBACK) > signalGain(high, PUSHBACK),
    '心境低时坏消息要更重，心境高时更轻',
  )

  // 另外两个方向也各自有效，不能只连着心境。
  const stable = emptyState(T, 0)
  stable.character.stability.value = 0.9
  const warm = emptyState(T, 0)
  warm.persona.voice.warmth = 0.9
  assert.ok(signalGain(stable, PUSHBACK) < signalGain(base, PUSHBACK), '性格稳要压一压负面信号')
  assert.ok(signalGain(warm, PUSHBACK) < signalGain(base, PUSHBACK), '说话暖也要压一压负面信号')
})

test('tuneSignals 会真的把增益写进信号权重', () => {
  const state = emptyState(T, 0)
  state.affect.mood.valence = -0.6
  const signal = { ...PUSHBACK, weight: 0.5 }
  const tuned = tuneSignals(state, [signal])
  assert.ok(tuned[0].weight > signal.weight)
  assert.deepEqual(tuneSignals(state, []), [], '没信号时不许造出一个事件')
})

test('心境会向当下情绪靠，也会受性格 / 说话习惯调制', () => {
  const state = emptyState(T, 0)
  state.affect.current.valence = -0.5
  state.affect.mood.valence = 0.5
  const next = coupleMood(state)
  assert.ok(next.affect.mood.valence < state.affect.mood.valence, '心境应该往当下情绪的方向靠')
  assert.ok(next.affect.mood.valence > state.affect.current.valence, '不是直接抄成当前情绪')

  // 同样的差距，性格更稳时这一步更克制。
  const stable = emptyState(T, 0)
  stable.affect.current.valence = -0.5
  stable.affect.mood.valence = 0.5
  stable.character.stability.value = 0.95
  const nextStable = coupleMood(stable)
  assert.ok(
    nextStable.affect.mood.valence > next.affect.mood.valence,
    '性格越稳，心境越不该被一轮情绪拽得太狠',
  )
})

test('说话习惯会向性格 / 心境 / 情绪的目标靠一步', () => {
  const state = emptyState(T, 0)
  state.character.agreeableness.value = 0.9
  state.character.conscientiousness.value = 0.9
  state.affect.mood.valence = 0.4
  const next = coupleVoice(state.persona, state, 100, T)
  assert.ok(next.voice.warmth > 0.5, '高宜人性要把温度拉高')
  assert.ok(next.voice.rigor > 0.5, '高尽责性要把较真拉高')
  assert.ok(next.voice.warmth <= 0.5 + T.voiceDrift + 1e-9, '不许越过漂移上限')
  assert.equal(state.persona.voice.warmth, 0.5, '不许改入参')
})

test('性格证据的权重由另外三类的当前值调；默认仍是 1', () => {
  const state = emptyState(T, 0)
  assert.equal(characterRateScale(state), 1)
  state.affect.current.valence = -0.5
  state.affect.mood.valence = -0.4
  state.persona.voice.warmth = 0.8
  assert.notEqual(characterRateScale(state), 1)
  assert.ok(characterRateScale(state) > 0.5 && characterRateScale(state) <= 1.5)
})
