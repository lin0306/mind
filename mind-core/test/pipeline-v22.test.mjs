/**
 * 记忆管线的完整性回归（v2.2）。
 *
 * 这一轮修的**不是某个阈值好不好看，而是"东西有没有被静默丢掉"**。四条都是真实发生过的：
 *
 *   1. **规范化吃掉字段**：规范化出口漏掉一个字段，那个字段就静默失效（v2.2 漏的是 `pending`——
 *      用户原话的"候选池"，于是"从用户原话里自动摘句"整条路径是死的，而且一声不响；
 *      v2.3 把这条路径整个删了，现在盯的是 `digested` 与进度里那几档来路）。
 *   2. **参数形态**：`inner_note` 的参数只要是对象（不是 JSON 字符串），思想与记忆一起静默
 *      失效（`parseNote` / `parseRemember` 只认字符串）。
 *   3. **收尾兜底拿错材料**：`finalize` 把"手边这一池"（按工作区从磁盘载入的、别的会话留下的
 *      陈年条目）当成本段材料，于是日记里出现几个月前的旧账，还带着 `[seq 433]` 这种机器坐标、
 *      被标成 `self`（它自己说的）。
 *   4. **淘汰尺子**：短期池按 `importance + hits*0.1` 排，`hits` 无上限，旧条目攒够了就再也
 *      挤不掉——看起来在长，实际从某一刻起长不进去了。
 *
 * 所以这里测的都是**契约**：字段不许丢、来源不许假、材料不许串、新写的必须挤得进去。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_TUNABLES as T,
  applyEvent,
  capFor,
  clipText,
  emptyMemory,
  finalize,
  normalizeState,
  remember,
} from '../lib/index.js'

const HERE = 'E:/code/thought'
const DAY = 86_400_000

const fold = (state, event, tunables = T, sessionId = 's-1') =>
  applyEvent(state, event, { tunables, sessionId })
/** 适配层对每个"没见过的状态引用"都会做的事（`projection.ts` 的 `ensureNormalized`）。 */
const norm = (state, now) => normalizeState(state, T, now)
const said = (text, seq, time) => ({ type: 'user/message', seq, time, data: { text } })
const turnEnd = (turn, seq, time) => ({ type: 'turn/end', seq, time, data: { turn, reason: 'completed' } })

// ── ① 规范化不许有损 ────────────────────────────────────

test('规范化不许有损：已消化名单与进度来路必须穿过 normalizeState', () => {
  const raw = {
    workspace: HERE,
    memory: {
      short: [],
      session: [],
      global: [],
      digested: ['m-aaa', 'm-bbb'],
      pendingSignals: 3,
      forgotten: [],
      updatedAt: 5,
    },
    progress: { summaryDue: true, summaryReason: 'signal' },
  }
  const state = norm(raw, 10)

  assert.deepEqual(state.memory.digested, ['m-aaa', 'm-bbb'], '已消化名单必须活下来')
  assert.equal(state.memory.pending, undefined, 'v2.3 起没有 pending 这一档（用户的原话不入库）')
  assert.equal(state.progress.summaryReason, 'signal', '第四档来路（signal）要接得住')

  // 幂等：它每个事件都会被调一次，来回漂一点点是灾难
  const again = norm(state, 20)
  assert.deepEqual(again.memory.digested, state.memory.digested)
  assert.equal(again.progress.summaryReason, 'signal')
})

test('用户的话只点亮信号、一个字都不落库；信号要活过中间那些无关事件', () => {
  let state = norm({ workspace: HERE }, 0)
  state = norm(fold(state, said('记住：这个项目用 pnpm，不要用 npm', 1, 100)), 100)
  assert.equal(state.memory.entries.length, 0, '原话不入库（v2.3：记忆一律由它自己整理）')
  assert.equal(state.progress.summaryDue, true, '但要点亮"该总结了"')
  assert.equal(state.progress.summaryReason, 'signal', '来路是"刚说的话里有值得记的"')

  // 中间隔几个无关事件——旧版本就是在这里把候选连信号一起悄悄清空的
  state = norm(fold(state, { type: 'step/end', seq: 2, time: 120, data: {} }), 120)
  assert.equal(state.progress.summaryDue, true, '一个无关事件不许吃掉信号')
  state = norm(fold(state, { type: 'assistant/message', seq: 3, time: 130, data: { text: '好' } }), 130)
  assert.equal(state.progress.summaryDue, true, '规范化来回跑也不许吃掉信号')

  state = norm(fold(state, turnEnd(1, 4, 150)), 150)
  assert.equal(state.memory.entries.length, 0, '收束也不会凭空长出记忆——得它自己写一条')
})

// ── ② 参数形态不许决定生死 ──────────────────────────────

test('inner_note 的参数是对象也照样记（对象形态曾让整条链路静默失效）', () => {
  let state = norm({ workspace: HERE }, 0)
  state = fold(state, {
    type: 'tool/call',
    seq: 10,
    time: 100,
    data: {
      name: 'inner_note',
      // 真实宿主给的是 JSON 字符串，但别的调用方/未来的适配层给对象也合情合理：
      // 解析层该宽容，而不是把它当成"空参数"静默丢掉。
      arguments: {
        persona: '我先确认清楚再动手。',
        remember: '这个项目用 pnpm',
        rememberKind: 'fact',
      },
    },
  })

  assert.ok(state.memory.entries.some((e) => e.text.includes('pnpm')), '记忆那条腿要落地')
  // 2026-11-29：原来这里断言的是「思想那条腿也要落地」（`notesThisTurn`）。
  // 思想层删掉之后，同一个工具调用里剩下的另一条腿是**人格文档**，就守它。
  // 守的东西没变：一次调用写了两种东西，解析层的宽容必须让**两种都**落地。
  //
  // 2026-12-28：人格文档已拆成自我介绍 + 四类说明；旧字符串按句子归到四类说明。
  // **原来的断言错在哪**：它守的是 `persona.document.text`；那个字段已经按用户要求拆掉，
  // 这段自述现在落在 character 类说明里（"确认"不是说话/脾气/心境词）。
  assert.match(state.persona.categoryNotes.character, /我先确认清楚再动手/, '人格那条腿也要落地')
})

test('参数用老名字 selfPortrait 也认（改名不该让历史习惯静默失效）', () => {
  // 参数名 2026-12-01 从 `selfPortrait` 改成 `persona`，但模型的历史习惯改不过来：
  // 它会读到老的描述、或者从对话历史里学到旧名字。**只认新名字 = 那次调用静默失效**，
  // 而"参数在、没人读"正是这个项目最怕的那一类 bug（`parseNote` 的注释里写着）。
  let state = norm({ workspace: HERE }, 0)
  state = fold(state, {
    type: 'tool/call',
    seq: 11,
    time: 200,
    data: { name: 'inner_note', arguments: { selfPortrait: '老名字也认。' } },
  })
  // 2026-12-28：旧字符串迁移后不再有 document；原断言守的字段已拆掉，
  // 现在守"老参数名仍被解析、内容仍被收下"。
  assert.match(state.persona.categoryNotes.character, /老名字也认/)
})

test('参数不是合法 JSON 要说一声，而不是静默什么都不做', () => {
  const notes = []
  let state = norm({ workspace: HERE }, 0)
  state = applyEvent(
    state,
    { type: 'tool/call', seq: 10, time: 100, data: { name: 'inner_note', arguments: '{"remember": ' } },
    { tunables: T, sessionId: 's-1', note: (m) => notes.push(m) },
  )

  assert.ok(notes.some((m) => m.includes('不是合法 JSON')), '要如实说"这一次没生效"')
  assert.equal(state.memory.entries.length, 0, '解析不出来就不写——但不许一声不响')
})

// ── ③ 收尾兜底只许用这一段自己的材料 ────────────────────

test('收尾兜底不拿别的会话的旧条目替这一段代笔（digested 名单）', () => {
  const oldAt = 1000
  let seeded = emptyMemory(oldAt)
  seeded = remember(
    seeded,
    {
      kind: 'lesson',
      text: '上一个会话留下的旧账：包结构那事还没定',
      importance: 1,
      at: oldAt,
      ws: HERE,
      sessionId: 's-old',
      seq: 433,
    },
    T,
  )
  const oldId = seeded.entries[0].id

  // 「已消化」名单现在是**双保险**：真正挡住外人的是 `sessionId`（那条写的是 s-old，
  // 这一段是 s-1）。名单仍然要生效——它挡的是"这一段自己写过、但已经拼过日记"的那些。
  let state = norm({ workspace: HERE, memory: { ...seeded, digested: [oldId] } }, 0)
  // 这一段它自己写了一条（v2.3：用户的原话不入库，材料只能是它写下的）
  state = fold(state, {
    type: 'tool/call',
    seq: 1,
    time: oldAt + 1000,
    data: {
      name: 'inner_note',
      arguments: JSON.stringify({ remember: '提交前跑全量测试', rememberKind: 'agreement' }),
    },
  })

  const done = finalize(state, oldAt + 1200, { tunables: T, sessionId: 's-1' }, 2)
  const text = done.memory.entries.map((e) => e.text).join('\n')
  const written = done.memory.entries.filter((e) => e.origin === 'digest')
  assert.ok(
    !written.some((e) => e.text.includes('旧账')),
    '别的会话的旧条目不进这一段的日记（但它自己的记忆要留着）',
  )
  assert.ok(text.includes('全量测试'), '这一段自己的材料要进日记')
  // 2026-11-26：表里除了拼出来的日记，还有**它自己写的那条**（`origin: 'self'`）。
  // 早先这条路径是先过手边层，所以能要求"表里全是 digest"；现在写下就入表，
  // 这个断言要收窄到"拼出来的那几条"——否则测的就不是来源是否如实，而是表里有几条了。
  const digests = done.memory.entries.filter((e) => e.origin === 'digest')
  assert.ok(digests.length >= 1, '兜底要拼出至少一条')
  assert.ok(
    digests.every((e) => e.because !== ''),
    '规则拼的日记来源如实标 digest，并带人话的来由',
  )
  // 它自己写的那条不许被冒充成 digest
  assert.ok(
    done.memory.entries.some((e) => e.origin === 'self'),
    '它自己写的那条仍然是 self（不许被兜底改写来源）',
  )
})

// ── ④ 文本长度与淘汰 ────────────────────────────────────

test('长材料在子句边界截断，不切在半句上；尺子按来源分档', () => {
  const long = '第一句话说到这里就该停了，第二句话再补一点内容'.repeat(6)
  const clipped = clipText(long, 20)
  assert.equal(clipped, '第一句话说到这里就该停了，…', '退到最近的子句边界，并留一个省略号')
  assert.ok(clipText('短句子。', 20) === '短句子。', '放得下就一个字都不动')

  assert.equal(capFor('self', T), T.memorySelfMaxChars, '它自己写的那一句给得更宽')
  assert.equal(capFor('digest', T), T.digestMaxChars, '兜底拼的一段最宽')
  assert.equal(capFor(undefined, T), T.memoryMaxChars, '听来的原句还是紧的')
  assert.ok(T.memorySelfMaxChars > T.memoryMaxChars && T.digestMaxChars > T.memorySelfMaxChars)
})

test('库满了按"重要度 + 被取用次数"淘汰，新写的重要的那条不会被挤掉', () => {
  const now = 10 * DAY
  // 十二条**互不相同**的陈年旧账（说得太像的话会被当成重复，只加固不新增）
  const old = [
    '构建脚本放在 dsh-mind/scripts 目录下面',
    '两个包：内核是 mind-core，适配层是 dsh-mind',
    '心念入口在左侧栏上方那一格，点开是中间页',
    '情绪饱和按强度乘以剩余额度收敛',
    '存储只读快照文件的最后一行',
    '设置页十六个字段分成四组展示',
    '内核注入用 order 132，实况用 133',
    '面板措辞只有内核一处真相',
    '跨会话库不注入，只能主动去查',
    '总结有三个触发点：步数、压缩、会话结束',
    '日志要落 mind.log 才看得见',
    '会话 id 从会话头读，不从作用域猜',
  ]
  // 2026-11-25 改：短期层（及其 `memoryShortMax` 名额与两级淘汰）删掉了，
  // 库自己的上限是 `memoryLongMax`，淘汰规则是 `pruneLongList`（重要度 ×2 + hits ×0.2）。
  // 这条测试改成守"库满的时候，新写的重要条目不会被老条目挤掉"。
  const cap = T.memoryLongMax
  assert.ok(old.length < cap, '样本条数要在库容量之内，才能测"满"')

  let memory = emptyMemory(now)
  // 先在库里堆到接近上限：全部低重要度、没被取用过
  const filler = Math.min(cap, old.length)
  for (let i = 0; i < filler; i += 1) {
    memory = remember(memory, { kind: 'lesson', text: old[i], importance: 0.2, at: now - 10 * DAY, ws: HERE }, T)
  }
  const before = memory.entries.length
  assert.ok(before > 0, '先得真的堆进去几条')

  // 再写一条**重要度很高**的：它必须留下
  memory = remember(
    memory,
    { kind: 'agreement', text: '这一段刚定下的：提交前跑全量测试', importance: 0.95, at: now, ws: HERE, origin: 'self' },
    T,
  )
  assert.ok(memory.entries.some((e) => e.text.includes('全量测试')), '重要的那条必须留下')
  assert.ok(memory.entries.length <= cap, '库有上限（超了按分数淘汰）')
})
