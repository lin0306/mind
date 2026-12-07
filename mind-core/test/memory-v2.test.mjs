/**
 * 记忆的机制测试（触发点 + 检索范围）。
 *
 * 2026-11-26 改型之后，"三层各有不同更新语义"这一整块没有了：
 * 记忆只有一张平表，一条记忆属于一个会话。所以这个文件只测两件还活着的事：
 *
 *   1. 三个"该总结了"的触发点（按步到点 / 上下文压缩 / 会话结束兜底）；
 *   2. `recall` 的三个**范围**（这一段 / 本项目的所有会话 / 调用方给的那些）。
 *
 * 数值好看不在契约里；这里测的是"什么时候被叫醒"和"看得见哪些"。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_TUNABLES as T,
  remember,
  applyEvent,
  consumeSummary,
  emptyMemory,
  emptyStats,
  finalize,
  makeEntry,
  normalizeState,
  recall,
  LEGACY_SESSION,
  toPersist,
  withDefaults,
} from '../lib/index.js'

const HERE = 'E:/code/thought'
const OTHER = 'E:/code/others'

const fold = (state, event, tunables = T, sessionId = 's-1') =>
  applyEvent(state, event, { tunables, sessionId })
const fresh = (tunables = T) => normalizeState({ workspace: HERE }, tunables, 0)
const stepEnd = (seq, time) => ({ type: 'step/end', seq, time, data: {} })
const turnStart = (turn, seq, time) => ({ type: 'turn/start', seq, time, data: { turn } })
const turnEnd = (turn, seq, time) => ({ type: 'turn/end', seq, time, data: { turn, reason: 'completed' } })
const said = (text, seq, time) => ({ type: 'user/message', seq, time, data: { text } })

// ── 触发点①：按步到点 ──────────────────────────────────

test('触发点①：按步到点（计数单位是步不是轮），到点归零并置信号', () => {
  const t = withDefaults({ memorySummarySteps: 3 })
  let state = fresh(t)

  state = fold(state, stepEnd(1, 100), t)
  state = fold(state, stepEnd(2, 200), t)
  assert.equal(state.progress.steps, 2, '走两步数两步')
  assert.equal(state.progress.summaryDue, false, '没到点不许喊总结')

  state = fold(state, stepEnd(3, 300), t)
  assert.equal(state.progress.steps, 0, '到点就归零——不归零的话之后每一步都会再喊一次')
  assert.equal(state.progress.summaryDue, true)
  assert.equal(state.progress.summaryReason, 'steps')

  // 一轮里走多少步都算数：`turn/end` 不动步计数
  let one = fold(fresh(t), stepEnd(1, 100), t)
  one = fold(one, turnEnd(1, 2, 150), t)
  assert.equal(one.progress.steps, 1, '回合收束不重置步计数（单位是步，回合只管回合）')

  // 新一轮对话重新数（REQUIREMENTS §9：计数不跨对话）
  one = fold(one, turnStart(2, 3, 200), t)
  assert.equal(one.progress.steps, 0, 'turn/start 才是归零点')
})

test('触发点①的信号是"先置的来路说了算"，而且消费掉之后才安静', () => {
  const t = withDefaults({ memorySummarySteps: 1 })
  let state = fold(fresh(t), stepEnd(1, 100), t)
  assert.equal(state.progress.summaryDue, true)
  assert.equal(state.progress.summaryReason, 'steps')

  // 再来一步：信号还亮着，来路不被顶掉（先置的那个才是原因）
  state = fold(state, stepEnd(2, 200), t)
  assert.equal(state.progress.summaryReason, 'steps')

  const quiet = consumeSummary(state, 300)
  assert.equal(quiet.progress.summaryDue, false)
  assert.equal(quiet.progress.summaryReason, null)
  assert.equal(quiet.progress.steps, 0, '消费只清信号，不动计数')
  assert.equal(consumeSummary(quiet, 400), quiet, '本来就安静：原样返回同一引用')
})

// ── 触发点②：上下文压缩之后 ─────────────────────────────

test('触发点②：压缩（surfaceOp.op = replace）→ 置信号并把步数归零', () => {
  let state = fresh()
  for (let i = 1; i <= 5; i += 1) state = fold(state, stepEnd(i, i * 100))
  assert.equal(state.progress.steps, 5)

  const compacted = fold(state, {
    type: 'request/context',
    seq: 9,
    time: 900,
    data: {},
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 8 },
  })
  assert.equal(compacted.progress.steps, 0, '旧账追不回来了，从 0 重数')
  assert.equal(compacted.progress.summaryDue, true)
  assert.equal(compacted.progress.summaryReason, 'compaction')

  // 追加式表面操作与不带 surfaceOp 的事件都原样返回（高频路径，别多造对象）
  const appended = fold(state, { type: 'request/context', seq: 10, time: 1000, data: {}, surfaceOp: 'append' })
  assert.equal(appended, state, "surfaceOp: 'append' 不该改任何东西")
  assert.equal(fold(state, { type: 'request/header', seq: 11, time: 1100, data: {} }), state)
})

test('触发点②：压缩不该顶掉已经亮着的来路', () => {
  const t = withDefaults({ memorySummarySteps: 2 })
  let state = fresh(t)
  state = fold(state, stepEnd(1, 100), t)
  state = fold(state, stepEnd(2, 200), t)
  assert.equal(state.progress.summaryReason, 'steps')

  state = fold(state, { type: 'request/context', seq: 3, time: 300, data: {}, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } })
  assert.equal(state.progress.summaryReason, 'steps', '先置的来路保留：是"按步到点"先喊的')
  assert.equal(state.progress.steps, 0, '但步数照样归零')
})

// ── 触发点③：会话结束（只允许规则兜底） ──────────────────

test('触发点③：会话结束按规则兜底拼一段日记，只用这一段自己的材料', () => {
  // v2.3：材料只能来自**它自己写下的**条目（用户的原话一概不入库），所以先让它写一条。
  const note = (args, seq, time) => ({
    type: 'tool/call',
    seq,
    time,
    data: { name: 'inner_note', arguments: JSON.stringify(args) },
  })
  let state = fresh()
  state = fold(state, note({ remember: '这个项目用 pnpm，不要用 npm', rememberKind: 'agreement' }, 1, 100))

  const notes = []
  const done = finalize(state, 200, { tunables: T, sessionId: 's-1', note: (m) => notes.push(m) }, 2)

  assert.equal(done.memory.entries.length >= 1, true, '有材料就该写出日记')
  const text = done.memory.entries.map((e) => e.text).join('\n')
  assert.match(text, /定下了什么/, '约定归到"定下了什么"那一桶')
  // v2.2：`[seq N]` 是机器坐标，**不进正文**——出处保留在条目的 seq 字段上
  assert.doesNotMatch(text, /\[seq/, '正文里不许出现机器坐标（那读起来像调试输出，不像日记）')
  // 2026-11-26：`scope` 删掉了。原来断言的是"写进去的是会话层"，现在同一件事
  // 只能也只需要由 `sessionId` 说清——家的位置就是会话 id，没有第二个字段。
  assert.ok(
    done.memory.entries.every((e) => e.sessionId === 's-1'),
    '写进去的是本会话的日记',
  )
  // v2.2：来源如实——规则拼的那几条要标 digest，不是它自己说的。
  // 2026-11-26：这里收窄到 `digest` 那几条。早先断言的是**全部**条目都是 digest，
  // 那时候"它自己写的"还不会直接进这张表（要先过手边那一层）；分层删掉之后
  // 它自己写的那条当场就在表里了，`origin === 'self'`，再要求它也是 digest 就是断言错了对象。
  const digests = done.memory.entries.filter((e) => e.origin === 'digest')
  assert.ok(digests.length >= 1, '兜底要拼出至少一条')
  assert.ok(
    digests.every((e) => e.because !== ''),
    '兜底拼的日记来源必须是 digest，并带上人话的来由',
  )
  assert.ok(
    done.memory.entries.every((e) => typeof e.seq === 'number'),
    '出处仍然保留在结构化字段上（随时能回到日志）',
  )
  assert.equal(done.progress.summaryDue, true, '这个点也要置"该总结了"')
  assert.equal(done.progress.summaryReason, 'final')
  assert.equal(done.memory.pending, undefined, 'v2.3 起没有 pending 这一档了（用户的原话不入库）')
  assert.ok(
    // `digested` 记的是**被吃掉的材料的 id**（它自己写的那条），
    // 不是表里的条数：兜底拼出来的新日记自己没有 id 可言，不该混进"消化过什么"的名单。
    done.memory.digested.length >= 1,
    '拼过的材料 id 要记进 digested（下一次兜底不许拿它再拼一遍）',
  )

  // 再说一件事：旧日记一个字都不改，而且只有"新长出来的材料"才配写新日记
  const before = { ...done.memory.entries[0] }
  const sessionCount = done.memory.entries.length
  let more = fold(done, note({ remember: '提交前一定要跑全量测试', rememberKind: 'agreement' }, 3, 300))
  const twice = finalize(more, 400, { tunables: T, sessionId: 's-1' }, 4)
  assert.ok(twice.memory.entries.length > sessionCount, '新长出来的材料才配写新日记')
  assert.deepEqual(twice.memory.entries[0], before, '补总结也得只增不改')

  // 没有材料就什么都不写，只如实说一声（适配层据此写 summary.md）
  const empty = finalize(fresh(), 500, { tunables: T, sessionId: 's-1', note: (m) => notes.push(m) }, 5)
  assert.equal(empty.memory.entries.length, 0, '一条材料都没有 → 不写空话')
  assert.equal(empty.progress.summaryReason, 'final')
  assert.ok(notes.some((m) => m.includes('没有值得留下的')), '要如实说"这一段没有值得留下的"')
})

test('规则兜底复用时，来路不被改写成 final', () => {
  const t = withDefaults({ memorySummarySteps: 1 })
  let state = fold(fresh(t), stepEnd(1, 100), t)
  assert.equal(state.progress.summaryReason, 'steps')

  // 到点了，模型没写 → 适配层调 finalize 兜底。来路必须还是 'steps'。
  const done = finalize(state, 200, { tunables: t, sessionId: 's-1' }, 1)
  assert.equal(done.progress.summaryReason, 'steps')
  assert.equal(done.progress.summaryDue, true)
})

// ── 规范化对老档案的回落 ────────────────────────────────

test('normalizeState：老档案（只有 long / short）都收进一张表，缺的字段不编', () => {
  const old = normalizeState(
    {
      memory: {
        short: [{ kind: 'fact', text: '短期里的一条', importance: 0.5, hits: 0, createdAt: 1, lastAt: 1 }],
        long: [
          { kind: 'fact', text: '老条目一', importance: 0.6, hits: 2, createdAt: 1, lastAt: 5, seq: 12 },
          { kind: 'preference', text: '老条目二', importance: 0.7, hits: 0, createdAt: 1, lastAt: 1, ws: '' },
        ],
        pendingSignals: 0,
        forgotten: [],
        updatedAt: 5,
      },
    },
    T,
    9,
  )

  // 2026-11-26：老档案里的东西**必须一条不丢**，全收进 `entries`。
  // 顺序是"新的在前"（`entries` 位最优先，`long` 其次，`short` 最后）——旧格式里
  // `short` 是手边最近的东西，搬到同一张表上它也该排在前面。
  assert.deepEqual(
    old.memory.entries.map((e) => e.text),
    ['短期里的一条', '老条目一', '老条目二'],
    '三种老形状全部收进一张表，一条都不许丢',
  )
  // 老条目本身没写会话 id，所以它们都归到 `legacy` 会话——这是"早先的"，不是编造。
  assert.ok(
    old.memory.entries.every((e) => e.sessionId === LEGACY_SESSION),
    '没有会话 id 的老条目一律归到「早先的」',
  )
  // `short` 那一条老形状本来没有 seq 字段：规范化不替它编一个（缺省就缺省）。
  assert.equal(old.memory.entries[0].seq, undefined, '老 short 条目不编 seq')
  // `ws` 三档逐字保留：`''` = 当年那个会话显式不属于任何项目，缺省 = 当年还没有这个字段。
  assert.equal(old.memory.entries[1].ws, undefined, '缺省的老条目不许凭空造一个 ws')
  assert.equal(old.memory.entries[1].scope, undefined, '没有 scope 了')
  assert.equal(old.memory.entries[2].ws, '', 'ws:"" 原样留着（它是一档语义，不是一个空值）')
  assert.equal(old.memory.entries[2].scope, undefined, '没有 scope 了')

  // 两份都给时以 `entries` 为准（新形状最权威，免得同一条读两遍）
  const both = normalizeState({ memory: { long: [{ kind: 'fact', text: '旧的', at: 1 }], entries: [{ kind: 'fact', text: '新的', at: 1 }] } }, T, 9)
  assert.deepEqual(both.memory.entries.map((e) => e.text), ['新的'])

  // 进度里的步计数：老档案完全没有这几个字段
  const progress = normalizeState({ progress: { turn: 3 } }, T, 9).progress
  assert.equal(progress.steps, 0, '回落成"刚归零"')
  assert.equal(progress.summaryDue, false)
  assert.equal(progress.summaryReason, null)
  assert.equal(progress.turn, 3, '老字段照旧接住')

  // 落盘：`digested` 是"这一段已经消化过哪些条目"（这一段对话进行到哪了），不进档案
  let live = fresh()
  live = fold(live, said('记住：这个项目用 pnpm', 1, 100))
  assert.equal(live.memory.entries.length, 0, 'v2.3：用户的原话不入库')
  assert.deepEqual(toPersist(live, emptyStats(), 0).memory.digested ?? [], [], '档案里不写 digested')
})
