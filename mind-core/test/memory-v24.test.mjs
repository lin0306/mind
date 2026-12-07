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

import {
  DEFAULT_TUNABLES as T, applyEvent, emptyState, finalize,
} from '../lib/index.js'

const fold = (state, event) => applyEvent(state, event, { tunables: T, sessionId: 's-1' })

const note = (args, seq, time) => ({
  type: 'tool/call',
  seq,
  time,
  data: { name: 'inner_note', arguments: JSON.stringify(args) },
})
const turnEnd = (seq, time) => ({ type: 'turn/end', seq, time, data: { turn: 1, reason: 'completed' } })

test('记得下：它自己记的一条当场进记忆，不经过任何中转层', () => {
  let state = { ...emptyState(T, 0), workspace: 'E:/code/thought' }
  state = fold(state, note({ remember: '这个项目用 pnpm', rememberKind: 'agreement' }, 1, 100))

  // 2026-11-26：分层删掉之后只有一张表。"进库"与"进日记"不再是两条路，
  // 所以早先那对"有工作区的条目不进日记 / 记一条就进库"的断言没有对象了——
  // 现在它只说一件事：写下就有一条，家是这一段的会话。
  assert.equal(state.memory.entries.length, 1, '记一条就进记忆——不再等收束点')
  assert.equal(state.memory.entries[0].text, '这个项目用 pnpm')
  assert.equal(state.memory.entries[0].ws, 'E:/code/thought', '工作区键原样带着（那个会话在哪）')
  assert.equal(
    state.memory.entries[0].sessionId,
    's-1',
    '会话 id 就是它的家——收尾拼日记靠它认出"哪一条是这一段写的"',
  )

  // 回合收束不该再动它
  const after = fold(state, turnEnd(2, 200))
  assert.equal(after.memory.entries.length, 1, '收束不搬家（没有"升格"这回事了）')
  assert.deepEqual(after.memory.entries[0], state.memory.entries[0], '一个字都不动')
})

test('同一个事实写两遍：只加固，不新增', () => {
  let state = { ...emptyState(T, 0), workspace: 'E:/code/thought' }
  state = fold(state, note({ remember: '提交前跑全量测试', rememberKind: 'agreement' }, 1, 100))
  const first = { ...state.memory.entries[0] }

  state = fold(state, note({ remember: '提交前跑全量测试', rememberKind: 'agreement' }, 3, 300))
  assert.equal(state.memory.entries.length, 1, '文本重合的再写一遍不新增')
  assert.equal(state.memory.entries[0].id, first.id, '同一条，同一个身份')
  assert.ok(state.memory.entries[0].hits > first.hits, '加固要看得到')
})

test('没绑工作区时，记忆也有家：家是那个会话，不是"全局"', () => {
  let state = emptyState(T, 0) // workspace 为空
  state = fold(state, note({ remember: '大文件不要一次全读进来', rememberKind: 'lesson' }, 1, 100))
  assert.equal(state.memory.entries.length, 1, '没绑工作区 → 记忆归这一段自己的会话')
  assert.equal(state.memory.entries[0].sessionId, 's-1', '没有工作区不等于没有会话')
  assert.equal(
    state.memory.entries[0].ws,
    null,
    '没有工作区时 ws 是 null（"当时确实不在任何项目里"），不是缺省——缺省是"当年还没这个字段"',
  )

  // 收束也不搬它：没有"全局库"可以搬过去了
  const after = fold(state, turnEnd(2, 200))
  assert.equal(after.memory.entries.length, 1)
  assert.equal(after.memory.entries[0].sessionId, 's-1', '收束之后家还是那个家')
})

test('收尾兜底只拿这一段自己写的材料，别的会话的库不替它代笔', () => {
  let state = { ...emptyState(T, 0), workspace: 'E:/code/thought' }
  // 这一段写的
  state = fold(state, note({ remember: '这一段决定用 pnpm', rememberKind: 'agreement' }, 1, 100))
  const mine = state.memory.entries[0]
  // 冒充"别的会话写的"：直接往库里塞一条，sessionId 是别人的
  state = {
    ...state,
    memory: {
      ...state.memory,
      entries: [...state.memory.entries, { ...mine, id: 'other-1', text: '别的会话写的陈年旧账', sessionId: 's-other' }],
    },
  }

  const notes = []
  const done = finalize(state, 200, { tunables: T, sessionId: 's-1', note: (m) => notes.push(m) }, 2)
  const digest = done.memory.entries.filter((e) => e.origin === 'digest')
  const text = digest.map((e) => e.text).join('\n')
  assert.match(text, /这一段决定用 pnpm/, '这一段自己的材料要写进日记')
  // 别人的那条**仍然留在表里**（它是另一个会话的记忆，没理由删），
  // 但绝不能出现在这一次兜底拼出来的日记里。所以要查的范围是"拼出来的那几条"，
  // 不是整张表——查整张表的话，这条断言会把"别人的记忆还在"也判成错。
  assert.doesNotMatch(text, /别的会话写的陈年旧账/, '别人的库不许替这一段代笔')
  assert.ok(
    done.memory.entries.some((e) => e.text.includes('别的会话写的陈年旧账')),
    '别人的记忆仍然在那儿（兜底只是不拿它，不是删它）',
  )
  assert.ok(
    done.memory.digested.includes(mine.id),
    '拼过的材料 id 要记进 digested（下一次兜底不许拿它再拼一遍）',
  )
})