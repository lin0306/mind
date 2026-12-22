/**
 * 四类变化历史（2026-12-22）。
 *
 * 用户要四条曲线（情绪 / 心境 / 性格 / 说话习惯），并且：
 * - 「每次的数值都要记录来源」；
 * - 「实际记录的数据，是不止 10 条的，得记录一个时间段的历史」；
 * - 将来「会话顶部也需要加一个 tab，显示统计」。
 *
 * 这份测试盯的是**机制**：记的时机、来源、时间窗/条数上限、老状态兼容与可重放。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DAY,
  DEFAULT_TUNABLES,
  appendHistory,
  applyEvent,
  emptyState,
  normalizeState,
  tick,
} from '../lib/index.js'

const T = DEFAULT_TUNABLES
const fold = (state, event, tunables = T) => applyEvent(state, event, { tunables })
const seen = (state, kind) => state.history.filter((record) => record.kind === kind)

/** 一条会触发用户道谢 + 用户肯定的消息。 */
const THANKS = { type: 'user/message', seq: 1, time: 1000, data: { text: '谢谢，这个不错' } }

test('新状态有空的 history；旧状态没有这个字段也能读', () => {
  const state = emptyState(T, 0)
  assert.deepEqual(state.history, [], '新会话从空历史开始')

  const old = normalizeState({ affect: {}, persona: {}, memory: {}, character: {} }, T)
  assert.deepEqual(old.history, [], '旧状态缺 history 时回落成空数组，不补假历史')
})

test('用户道谢：情绪 / 心境 / 说话习惯各记一条，每条都带来源', () => {
  const state = fold(emptyState(T, 0), THANKS)
  const kinds = state.history.map((record) => record.kind)
  for (const kind of ['emotion', 'mood', 'voice']) {
    assert.ok(kinds.includes(kind), `用户道谢后应有 ${kind} 记录，实际：${kinds.join('/')}`)
  }
  for (const record of state.history) {
    assert.equal(record.at, 1000, '历史的时间必须来自事件时间（不读时钟）')
    assert.ok(typeof record.source === 'string' && record.source.length > 0, '每条都必须带来源')
  }

  const emotion = seen(state, 'emotion').at(-1)
  assert.ok(emotion !== undefined && emotion.emotions.length > 0, '情绪记录里要有当时在的情绪')
  assert.match(emotion.source, /用户道谢/)
  assert.deepEqual(emotion.emotions, state.affect.emotions.map((trace) => ({ word: trace.word, strength: trace.strength })))

  const mood = seen(state, 'mood').at(-1)
  assert.deepEqual(mood.mood, state.affect.mood, '心境记录就是那一刻的心境')

  const voice = seen(state, 'voice').at(-1)
  assert.match(voice.source, /用户道谢|用户肯定/)
  assert.equal(voice.voice.warmth, state.persona.voice.warmth, '说话习惯记录就是那一刻的六轴')
  assert.ok(voice.voice.warmth > 0.5)
})

test('时间流逝也会记一条（来源是「时间流逝」），且只记真变了的类别', () => {
  let state = fold(emptyState(T, 0), THANKS)
  const before = state.history.length
  state = tick(state, 1000 + 60 * 60 * 1000, { tunables: T })
  const added = state.history.slice(before)
  assert.ok(added.length > 0, '过了一小时，情绪与心境会变，应该有记录')
  assert.ok(added.every((record) => record.source === '时间流逝'))
  assert.ok(added.every((record) => record.kind === 'emotion' || record.kind === 'mood'))
})

test('回合结束：性格真变了才记，来源写这一轮的行为', () => {
  let state = emptyState(T, 0)
  state = fold(state, { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } })
  state = fold(state, { type: 'tool/call', seq: 2, time: 1100, data: { callId: 'c1', name: 'bash', arguments: '{}' } })
  state = fold(state, { type: 'assistant/message', seq: 3, time: 1200, data: { text: '搞定了' } })
  const before = state.history.length
  state = fold(state, { type: 'turn/end', seq: 4, time: 1300, data: { turn: 1, reason: 'completed' } })

  const added = state.history.slice(before)
  const character = added.find((record) => record.kind === 'character')
  assert.ok(character !== undefined, '这一轮验过并说了完成，应有性格历史')
  assert.equal(character.at, 1300, '记录在回合收束的时刻')
  assert.match(character.source, /验/)
  assert.equal(character.character.conscientiousness.evidence, state.character.conscientiousness.evidence)
  assert.ok(character.character.conscientiousness.value > 0.5, '验过的这一轮把尽责性往上抬')

  const rigor = added.find((record) => record.kind === 'voice')
  assert.ok(rigor !== undefined, '验过 → 较真轴记一条')
  assert.equal(rigor.source, '这一轮验过了')
  assert.ok(rigor.voice.rigor > 0.5)
})

test('空转的一轮不凭空记性格历史', () => {
  let state = emptyState(T, 0)
  state = fold(state, { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } })
  state = fold(state, { type: 'turn/end', seq: 2, time: 1100, data: { turn: 1, reason: 'completed' } })
  assert.ok(
    !state.history.some((record) => record.kind === 'character'),
    '什么都没做的一轮不该改变"我是什么样的人"',
  )
})

test('历史按时间窗保留、带条数硬上限——不是只留最近 10 条', () => {
  const make = (i) => ({
    kind: 'mood',
    at: i * DAY,
    source: `第 ${i} 次`,
    mood: { valence: 0, arousal: 0, dominance: 0 },
  })
  const twelve = Array.from({ length: 12 }, (_, i) => make(i))

  const kept = appendHistory([], twelve, { ...T, historyKeepDays: 30, historyMax: 1000 })
  assert.equal(kept.length, 12, '12 条都要在——不是只留 10 条')
  assert.deepEqual(kept.map((record) => record.source)[0], '第 0 次', '来源跟着记录一起留下')

  const windowed = appendHistory([], twelve, { ...T, historyKeepDays: 5, historyMax: 1000 })
  assert.deepEqual(
    windowed.map((record) => record.at),
    [6, 7, 8, 9, 10, 11].map((i) => i * DAY),
    '时间窗以这批里最新一条为基准，裁掉 5 天以前的',
  )

  const capped = appendHistory([], twelve, { ...T, historyKeepDays: 30, historyMax: 3 })
  assert.deepEqual(
    capped.map((record) => record.at),
    [9, 10, 11].map((i) => i * DAY),
    '超过条数上限时只留最新的',
  )

  assert.deepEqual(appendHistory([], twelve, { ...T, historyKeepDays: 0 }), [], '0 天 = 不留历史')
})

test('历史过 normalize 往返不丢；坏条目被丢掉而不是变成假数据', () => {
  const state = fold(emptyState(T, 0), THANKS)
  const json = JSON.parse(JSON.stringify(state)) // 模拟写盘再读回（会丢 undefined）
  const normalized = normalizeState(json, T)
  assert.deepEqual(normalized.history, state.history, 'JSON 往返后历史应一字不差')

  const dirty = normalizeState(
    {
      ...json,
      history: [
        ...state.history,
        null,
        { kind: 'nope', at: 1, source: 'x' },
        { kind: 'mood', at: 'not-a-time', source: 'x' },
      ],
    },
    T,
  )
  assert.equal(dirty.history.length, state.history.length, '认不出或没有时间的条目直接丢')
})

test('同一份事件重放两次，历史一模一样', () => {
  const events = [
    THANKS,
    { type: 'tool/result', seq: 2, time: 2000, data: { callId: 'c1', name: 'read', error: { name: 'ENOENT' } } },
    { type: 'turn/end', seq: 3, time: 3000, data: { turn: 1, reason: 'completed' } },
  ]
  const run = () => events.reduce((state, event) => fold(state, event), emptyState(T, 0))
  const a = run()
  const b = run()
  assert.deepEqual(a.history, b.history)
  assert.ok(a.history.length > 0)
  assert.ok(a.history.every((record) => record.at >= 1000 && record.at <= 3000))
})
