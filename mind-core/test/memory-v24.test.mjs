/**
 * 记忆的"进库"路径（v2.4 起的老文件，2026-11-25 全篇重写）。
 *
 * 老版本守的是**升格**：它自己写下的条目先进"手边"，到回合收束时够格的才搬进跨会话库。
 * 短期层整个删掉之后，那套机制没有来源了——现在**它记一条就直接进库**，
 * 不再有中转、也不再等收束点。
 *
 * 这份文件改成守新语法的三件事：
 *   1. 记得下：`inner_note` 带 `remember` 就直接进跨会话库（不再先落在别处）；
 *   2. 不出错：同一个事实写两遍只加固、不新增；
 *   3. 不串味：收尾兜底拼日记时，只拿**这一段自己写的**材料。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_TUNABLES as T, applyEvent, emptyState, finalize } from '../lib/index.js'

const fold = (state, event) => applyEvent(state, event, { tunables: T, sessionId: 's-1' })

const note = (args, seq, time) => ({
  type: 'tool/call',
  seq,
  time,
  data: { name: 'inner_note', arguments: JSON.stringify(args) },
})
const turnEnd = (seq, time) => ({ type: 'turn/end', seq, time, data: { turn: 1, reason: 'completed' } })

test('记得下：它自己记的一条直接进跨会话库，不经过任何中转层', () => {
  let state = { ...emptyState(T, 0), workspace: 'E:/code/thought' }
  state = fold(state, note({ remember: '这个项目用 pnpm', rememberKind: 'agreement' }, 1, 100))

  assert.equal(state.memory.session.length, 0, '有工作区的条目不进日记（日记是"这一段发生过什么"）')
  assert.equal(state.memory.global.length, 1, '记一条就进库——不再等收束点')
  assert.equal(state.memory.global[0].text, '这个项目用 pnpm')
  assert.equal(state.memory.global[0].scope, 'global', '归属就是跨会话库')
  assert.equal(state.memory.global[0].ws, 'E:/code/thought', '工作区键原样带着（它说明这条属于哪个项目）')
  assert.equal(
    state.memory.global[0].sessionId,
    's-1',
    '会话 id 也带着——收尾拼日记要靠它认出"哪一条是这一段写的"',
  )

  // 回合收束不该再动它：升格那套已经删了
  const after = fold(state, turnEnd(2, 200))
  assert.equal(after.memory.global.length, 1, '收束不搬家（没有"升格"这回事了）')
  assert.deepEqual(after.memory.global[0], state.memory.global[0], '一个字都不动')
})

test('同一个事实写两遍：只加固，不新增', () => {
  let state = { ...emptyState(T, 0), workspace: 'E:/code/thought' }
  state = fold(state, note({ remember: '提交前跑全量测试', rememberKind: 'agreement' }, 1, 100))
  const first = { ...state.memory.global[0] }

  state = fold(state, note({ remember: '提交前跑全量测试', rememberKind: 'agreement' }, 3, 300))
  assert.equal(state.memory.global.length, 1, '文本重合的再写一遍不新增')
  assert.equal(state.memory.global[0].id, first.id, '同一条，同一个身份')
  assert.ok(state.memory.global[0].hits > first.hits, '加固要看得到')
})

test('没有工作区时进本会话日记（日记就是日记，不会被搬进库）', () => {
  let state = emptyState(T, 0) // workspace 为空
  state = fold(state, note({ remember: '大文件不要一次全读进来', rememberKind: 'lesson' }, 1, 100))
  assert.equal(state.memory.session.length, 1, '没绑工作区 → 落进这一段自己的日记')
  assert.equal(state.memory.global.length, 0, '不占库的名额')

  // 收束也不搬它：日记永远是日记（流水账不该变成"我认的理"）
  const after = fold(state, turnEnd(2, 200))
  assert.equal(after.memory.session.length, 1)
  assert.equal(after.memory.global.length, 0)
})

test('收尾兜底只拿这一段自己写的材料，别的会话的库不替它代笔', () => {
  let state = { ...emptyState(T, 0), workspace: 'E:/code/thought' }
  // 这一段写的
  state = fold(state, note({ remember: '这一段决定用 pnpm', rememberKind: 'agreement' }, 1, 100))
  const mine = state.memory.global[0]
  // 冒充"别的会话写的"：直接往库里塞一条，sessionId 是别人的
  state = {
    ...state,
    memory: {
      ...state.memory,
      global: [...state.memory.global, { ...mine, id: 'other-1', text: '别的会话写的陈年旧账', sessionId: 's-other' }],
    },
  }

  const notes = []
  const done = finalize(state, 200, { tunables: T, sessionId: 's-1', note: (m) => notes.push(m) }, 2)
  const text = done.memory.session.map((e) => e.text).join('\n')
  assert.match(text, /这一段决定用 pnpm/, '这一段自己的材料要写进日记')
  assert.doesNotMatch(text, /别的会话写的陈年旧账/, '别人的库不许替这一段代笔')
  assert.ok(
    done.memory.digested.includes(mine.id),
    '拼过的材料 id 要记进 digested（下一次兜底不许拿它再拼一遍）',
  )
})