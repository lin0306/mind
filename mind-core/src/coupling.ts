/**
 * 四类之间的耦合：**每类仍然按自己的证据长，但变化都读另外三类的当前值。**
 *
 * 2026-12-28 用户要求：「每一个模块的数据都是结合当下和其他模块的数据推导出来的，
 * 不然这边是正面的，那边是负面的。」
 *
 * 这里的取舍：
 *  · 情绪 / 心境：事件信号先被 心境、性格、说话习惯 调制；心境再向当下情绪靠一点；
 *  · 说话习惯：每次互动后，向 性格 / 心境 / 情绪 给出的目标靠一小步；
 *  · 性格：证据仍然只来自行为（这条不动），另外三类只调**证据的权重**；
 *  · 所有耦合都取当前状态，不递归读本轮刚算出来的兄弟值，避免顺序依赖。
 *
 * 耦合不是把四类强行拉成同一个数：每一类有自己的时间尺度，强度也有上限。
 */

import { clamp, follow } from './dynamics.js'
import { wordForSignal } from './affect.js'
import { nudgeVoice } from './persona.js'
import type { MindTunables } from './config.js'
import type { MindState, PersonaState, Signal } from './types.js'

/**
 * 事件信号进入情绪前的增益。只动**与当前效价同向/反向**的那部分：
 * 心境低时坏消息更重、好消息更轻；性格稳、说话温度高时反向拉回一点。
 *
 * 默认状态（心境在基线上、性格与说话习惯都在 0.5）增益恰好是 1，老行为可回放。
 */
export function signalGain(state: MindState, signal: Signal): number {
  const valence = wordForSignal(signal)?.toward.valence ?? 0
  if (valence === 0) return 1
  const moodDelta = state.affect.mood.valence - state.affect.baseline.valence
  const stability = state.character.stability.value - 0.5
  const agreeableness = state.character.agreeableness.value - 0.5
  const warmth = state.persona.voice.warmth - 0.5
  const gain =
    1 +
    0.30 * moodDelta * valence +
    0.18 * stability * valence +
    0.12 * agreeableness * valence +
    0.10 * warmth * valence
  return clamp(gain, 0.5, 1.5)
}

/** 按当前四类给一批信号调权。没有信号时返回原数组（高频路径零分配）。 */
export function tuneSignals(state: MindState, signals: readonly Signal[]): Signal[] {
  if (signals.length === 0) return []
  return signals.map((signal) => {
    const gain = signalGain(state, signal)
    if (gain === 1) return signal
    return { ...signal, weight: clamp(signal.weight * gain, 0, 1) }
  })
}

/**
 * 心境向当下情绪靠。默认速度仍慢，但当差距大时这一步会把"这一轮很紧、底色还很高"
 * 这种互相打架的读数拉近；性格越稳、说话越暖，这一步越克制/越有牵引。
 */
export function coupleMood(state: MindState): MindState {
  const { affect, character, persona } = state
  const gapV = affect.current.valence - affect.mood.valence
  const gapA = affect.current.arousal - affect.mood.arousal
  const gapD = affect.current.dominance - affect.mood.dominance
  const intensity = clamp(Math.abs(gapV) * 1.5 + Math.abs(gapA) * 0.5 + Math.abs(gapD) * 0.5, 0, 1)
  if (intensity <= 0) return state
  const stability = character.stability.value
  const warmth = persona.voice.warmth
  const rate = clamp(
    0.8 * intensity * (1.1 - 0.3 * (stability - 0.5)) * (0.9 + 0.2 * (warmth - 0.5)),
    0,
    0.75,
  )
  const mood = follow(affect.mood, affect.current, rate)
  if (
    mood.valence === affect.mood.valence &&
    mood.arousal === affect.mood.arousal &&
    mood.dominance === affect.mood.dominance
  ) {
    return state
  }
  return { ...state, affect: { ...affect, mood } }
}

/**
 * 说话习惯向 性格 / 心境 / 情绪 给的风格目标靠一步。
 * 目标只作为牵引，不覆盖互动信号；单步幅度由 `nudgeVoice` 的 rate 控制。
 */
export function coupleVoice(
  persona: PersonaState,
  state: MindState,
  at: number,
  t: MindTunables,
): PersonaState {
  const character = state.character
  const affect = state.affect
  const ag = character.agreeableness.value
  const co = character.conscientiousness.value
  const ex = character.extraversion.value
  const st = character.stability.value
  const moodV = affect.mood.valence
  const currentD = affect.current.dominance
  const tension = affect.current.arousal
  return nudgeVoice(
    persona,
    {
      brevity: 0.5 + 0.16 * (tension - 0.25) + 0.10 * (co - 0.5),
      warmth: 0.5 + 0.22 * (ag - 0.5) + 0.14 * (moodV - 0.05),
      directness: 0.5 + 0.16 * (ex - 0.5) + 0.14 * (currentD - 0.5),
      initiative: 0.5 + 0.20 * (ex - 0.5) + 0.12 * (currentD - 0.5),
      rigor: 0.5 + 0.22 * (co - 0.5),
      candor: 0.5 + 0.16 * (ag - 0.5) + 0.12 * (st - 0.5),
    },
    0.04,
    at,
    t,
  )
}

/**
 * 性格证据的权重：行为证据不变，但当前情绪/心境/说话习惯会让它**多算或少算一点**。
 * 默认状态恰好为 1；这样"性格只认行为"与"变化关联三类"不冲突。
 */
export function characterRateScale(state: MindState): number {
  const base = state.affect.baseline.valence
  const moodDev = state.affect.mood.valence - base
  const emotionDev = state.affect.current.valence - base
  const voiceDev = state.persona.voice.warmth - 0.5
  return clamp(1 + 0.25 * moodDev + 0.2 * emotionDev + 0.1 * voiceDev, 0.5, 1.5)
}
