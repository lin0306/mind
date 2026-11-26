/**
 * 内核测试。
 *
 * 一律 `node --test`，**零依赖**——这个包不该为了跑测试而拖进任何东西。
 * 测的是"机制"而不是"数值好看"：半衰期对不对、无关事件是否原样返回、
 * 证据不够时会不会乱提升、时间顺序会不会算错。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DEFAULT_TUNABLES,
  DAY,
  MIN,
  applyEvent,
  applyNote,
  appraiseUserText,
  describeEmotions,
  emptyState,
  evolveAffect,
  isDuplicate,
  makeEntry,
  normalizeState,
  recall,
  regress,
  renderRealtimeSection,
  renderPersonaSection,
  describeFlavor,
  isHardAsk,
  makeAction,
  pushAction,
  matchActions,
  ACTIONS_MAX,
  emptyCharacter,
  observeRound,
  describeAxis,
  noteRigor,
  applyKernelNote,
  rememberLong,
  withDefaults,
} from '../lib/index.js'

const T = DEFAULT_TUNABLES
/** 造一个干净的会话状态。 */
const fresh = (now = 0) => emptyState(T, now)

/** 折叠一个事件。 */
const fold = (state, event) => applyEvent(state, event, { tunables: T })

// ── 动力学 ──────────────────────────────────────────────

test('半衰期：一个半衰期后恰好剩一半（时间一律毫秒）', () => {
  const hl = 90 * MIN
  assert.equal(regress(1, 0, 0, hl), 1)
  assert.equal(regress(1, 0, hl, hl), 0.5)
  assert.equal(regress(1, 0, 2 * hl, hl), 0.25)
  // 一半的时间 -> 剩下 sqrt(0.5)
  assert.ok(Math.abs(regress(1, 0, hl / 2, hl) - Math.SQRT1_2) < 1e-9)
})

test('单位不能错：90 分钟后脉冲只剩一半，而不是瞬间归位', () => {
  const state = fresh(0)
  const base = state.affect.baseline.valence
  const sig = { kind: 'user_thanks', weight: 1, because: '谢谢', at: 0 }

  const v0 = evolveAffect(state.affect, [sig], 0, T).affect.current.valence
  const later = evolveAffect(state.affect, [sig], T.halfLifeMin * MIN, T).affect.current.valence

  assert.ok(v0 - base > 0.1, `道谢应该抬高效价，实际 ${v0}`)
  assert.ok(
    Math.abs(later - base - (v0 - base) / 2) < 1e-9,
    `一个半衰期后应剩一半：起始 ${v0}，一小时半后 ${later}（若为基线值说明单位传错了）`,
  )
})

test('每个信号各自按自己的时刻衰减（时间顺序必须参与计算）', () => {
  const state = fresh(0)
  const half = T.halfLifeMin * 60_000
  // 权重取小一点，免得撞上 ±1 的夹取，把要测的东西掩盖掉
  const sig = (at) => ({ kind: 'goal_progress', weight: 0.25, because: '推进', at })
  const base = state.affect.baseline.valence
  const widen = (r) => evolveAffect(state.affect, r, half, T).affect.current.valence - base

  // A：一下在 t=0，一下在 t=half      B：两下都在 t=0
  const a = widen([sig(0), sig(half)])
  const b = widen([sig(0), sig(0)])

  // v2.4：单次推动仍然**精确**按自己的时刻衰减——同一颗信号放在 t=half 不衰减、
  // 放在 t=0 要衰减半个周期，**恰好 2:1**。饱和阻尼只看"起点还剩多少余地"，
  // 两次的起点一样（都从 `state.affect` 出发），所以这里不受它影响：这是"时间顺序参与计算"的精确守卫。
  const oneEarly = widen([sig(0)])
  const oneLate = widen([sig(half)])
  assert.ok(Math.abs(oneLate - 2 * oneEarly) < 1e-9, `期望 2:1，实际 ${oneLate / oneEarly}`)

  assert.ok(b > 0, '推进应该把效价抬起来')
  // A：一下在 t=0、一下在 t=half；B：两下都在 t=0。
  // 分散开的（A）比挤在一起的（B）高——后来那一下赶上"余地更大"的时候。
  // 但**不再是精确的 1.5 倍**：v2.4 起边际收益递减（饱和阻尼），挤在一起时第二下打的折扣更重，
  // 所以 a/b 会偏离 1.5（旧实现是恒等于 1.5——那不是特性，是线性累加）。
  assert.ok(a > b, `同强度下分散开的应当更高：A=${a} 应 > B=${b}`)
  assert.ok(Math.abs(a - 1.5 * b) > 1e-6, 'v2.4 起不再是线性叠加（这正是情绪饱和根治的证据）')

  // 同一时刻猛推：**渐近逼近**上界，而不是撞在 1.0 上被夹住（老实现是后者）
  const many = evolveAffect(state.affect, Array.from({ length: 40 }, () => sig(0)), 0, T).affect.current.valence
  assert.ok(many < 1 && many > 0.9, `应当渐近逼近 1 而不是贴死在 1.0，实际 ${many}`)

  // 一个信号能点亮多种情绪（主要 + 次要），而不是只挑起一种
  const outcome = evolveAffect(state.affect, [{ kind: 'tool_error', weight: 0.5, because: 'x', at: 0 }], 0, T)
  const words = outcome.pulses.map((p) => p.word)
  assert.ok(words.length >= 2, `一个信号应牵动多种情绪，实际 ${words.join('/')}`)
  assert.ok(words.includes('挫败'), `主要情绪应是挫败，实际 ${words.join('/')}`)
})

// ── 折叠纪律 ────────────────────────────────────────────

test('无关事件原样返回同一个引用（高频事件不该触发下游工作）', () => {
  const state = fresh(1000)
  // `step/end` 从 v2.0 起**不在这张名单里**：它是步计数的唯一来源（见下一条），
  // 每走一步都要改状态。别的高频事件照旧原样返回，缓存纪律不变。
  for (const type of ['request/header', 'request/context', 'step/start', 'assistant/stream']) {
    assert.equal(fold(state, { type, seq: 1, time: 2000, data: {} }), state, `${type} 不该改变状态`)
  }
})

test('step/end 就是步计数的唯一来源（v2.0 新语义，计数单位是步不是轮）', () => {
  const state = fresh(1000)
  const next = fold(state, { type: 'step/end', seq: 1, time: 2000, data: {} })
  assert.notEqual(next, state, '既然要数步，就不能再原样返回同一个引用')
  assert.equal(next.progress.steps, 1, '每走一步加一')
  assert.equal(state.progress.steps, 0, '纯函数：原状态不动')
})

test('用户道谢 -> 感激/认可，且语气温度往上挪一点点', () => {
  const state = fresh(0)
  const next = fold(state, { type: 'user/message', seq: 1, time: 1000, data: { text: '谢谢，这个不错' } })
  const words = next.affect.emotions.map((e) => e.word)
  assert.ok(words.includes('感激'), `期望有感激，实际 ${words.join('/')}`)
  assert.ok(next.persona.relation.thanks === 1)
  assert.ok(next.persona.voice.warmth > 0.5)
})

test('工具连续失败 -> 烦躁/挫败，且重试能被识别出来', () => {
  let state = fresh(0)
  state = fold(state, { type: 'tool/result', seq: 1, time: 1000, data: { name: 'read', error: { name: 'ENOENT' } } })
  assert.equal(state.progress.consecutiveErrors, 1)
  const firstPulses = state.pulses.map((p) => p.kind)
  assert.ok(firstPulses.includes('tool_error'))
  assert.ok(!firstPulses.includes('tool_retry'), '第一次失败不算重试')

  state = fold(state, { type: 'tool/result', seq: 2, time: 2000, data: { name: 'read', error: { name: 'ENOENT' } } })
  assert.equal(state.progress.consecutiveErrors, 2)
  assert.ok(state.pulses.map((p) => p.kind).includes('tool_retry'), '同名再次失败应识别为重试')

  // 第三次成功 -> 自己修好了
  state = fold(state, { type: 'tool/result', seq: 3, time: 3000, data: { name: 'read', message: {} } })
  assert.equal(state.progress.consecutiveErrors, 0)
  // 注意：脉冲是按"每个信号 × 它牵动的每个情绪"记的，所以同一个信号可能有多条脉冲
  assert.ok(state.pulses.some((p) => p.kind === 'tool_recovered'), '修好之后应当能识别出来')
})

test('用户打断 -> 委屈；长消息 -> 疲惫', () => {
  let state = fresh(0)
  state = fold(state, { type: 'turn/end', seq: 1, time: 1000, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  assert.ok(state.affect.emotions.some((e) => e.word === '委屈'))

  const long = fold(fresh(0), { type: 'user/message', seq: 2, time: 2000, data: { text: '啊'.repeat(1200) } })
  assert.ok(long.pulses.some((p) => p.kind === 'token_heavy'))
})

// ── 思想 ────────────────────────────────────────────────

test('inner_note 写回：判断留下、张力记上，且截断超长文本', () => {
  const note = {
    intent: '把注入量压下去',
    workingJudgment: '不'.repeat(200),
    tension: 0.6,
    metaCheck: '其实我还没验证缓存是真的没坏',
  }
  const thought = applyNote(fresh(0).thought, note, 1000, T)
  assert.equal(thought.tension, 0.6)
  assert.equal(thought.noteCount, 1)
  assert.ok(thought.judgment.length <= T.noteMaxChars + 1, '判断必须被截断')
  assert.equal(thought.metaCheck, note.metaCheck, '没超长的不该动')
  assert.equal(thought.openLoops, 1)
})

test('工具调用能被折成思想，且参数是 JSON 字符串也能解析', () => {
  const args = JSON.stringify({ intent: '查缓存', tension: 0.4 })
  const state = fold(fresh(0), { type: 'tool/call', seq: 1, time: 500, data: { name: 'inner_note', arguments: args, turn: 1, step: 1, callId: 'c1' } })
  assert.equal(state.thought.intent, '查缓存')
  assert.equal(state.thought.tension, 0.4)
  assert.equal(state.progress.notesThisTurn, 1)
})

// ── 人设三档速度 ────────────────────────────────────────

// 2026-11-24：原来的「自我认知要证据：说一次不算，跨天说三次才算」整块删掉。
// 它守的是 `observeSelfStatement` → `traits` 那条路，而那条路已经删了——
// 它把"它说过的判断"当证据沉淀成自我认知，正是用户裁定的根本性错误。
// 现在"它是什么样的人"由 `character.ts` 从**实际行为**算（见下面性格那一组），
// 内核由它自己显式调（见下面内核那一组）。

test('说话习惯漂移有硬上限（±0.2）', () => {
  let state = fresh(0)
  for (let i = 0; i < 200; i += 1) {
    state = fold(state, { type: 'user/message', seq: i, time: 1000 + i, data: { text: '谢谢' } })
  }
  assert.ok(state.persona.voice.warmth <= 0.7 + 1e-9, `温度冲破了上限：${state.persona.voice.warmth}`)
  assert.ok(state.persona.voice.warmth >= 0.3)
})

// 2026-11-24 重写：内核改由**它自己显式调**（`inner_note.kernel`），
// 不再从"自评反复出现"里沉淀。原来的测试守的是自评那条路（`settleKernel` +
// `traits`），那条路整个删掉了——它拿自评当证据，沉淀出来的是任务判断而不是性格。
test('内核：它自己调才动，单次改动有天花板，每次留快照', () => {
  let persona = fresh(0).persona

  // 什么都不传：原样返回（不打掉引用纪律）
  assert.equal(applyKernelNote(persona, {}, 1000, T), persona, '没参数就不动')

  // 推一个价值观：单次最多挪 kernelDrift
  const one = applyKernelNote(persona, { values: { 先确认再动手: 1 }, why: '想通了' }, 1000, T)
  assert.equal(one.kernelHistory.length, 1, '内核变化必须留快照')
  assert.ok(
    Math.abs(one.kernel.values['先确认再动手']) <= T.kernelDrift + 1e-9,
    `单次改动不得超过天花板，实际 ${one.kernel.values['先确认再动手']}`,
  )
  assert.equal(one.kernelHistory[0].reason, '想通了', '理由要原样存进快照')

  // 改名
  const two = applyKernelNote(one, { name: '小希' }, 2000, T)
  assert.equal(two.kernel.name, '小希')
  assert.equal(two.kernelHistory.length, 2)

  // 硬边界碰不到：传了 boundaries 也不认（只有用户能改）
  const three = applyKernelNote(two, { boundaries: ['随便删东西'] }, 3000, T)
  assert.deepEqual(three.kernel.boundaries, two.kernel.boundaries, '模型的调整碰不到硬边界')
})

test('内核走 inner_note 这条路：参数能被解析、真的落到人设上、可重放', () => {
  // 这条守的是**接线**：`parseNote` 认不认 `kernel` 这个键。
  // 光有 `applyKernelNote` 没用——参数解析不出来，那条路就是死的（这类"少写一层"在本项目出过三次）。
  const call = (payload, seq, time) => ({
    type: 'tool/call',
    seq,
    time,
    data: { name: 'inner_note', arguments: JSON.stringify(payload) },
  })

  let state = fresh(0)
  state = fold(state, call({ kernel: { name: '小希', values: { 服理: 0.9 }, why: '想清楚了' } }, 1, 1000))

  assert.equal(state.persona.kernel.name, '小希', '名字要真的落进内核')
  assert.ok(state.persona.kernel.values['服理'] > 0, '价值观权重要真的挪了一点')
  assert.equal(state.persona.kernelHistory.length, 1, '留了快照')
  assert.equal(state.persona.kernelHistory[0].reason, '想清楚了')

  // 没写 kernel 的一轮：内核不动（别每次 inner_note 都当成"改人设"）
  const before = state.persona.kernel
  state = fold(state, call({ workingJudgment: '先跑测试' }, 2, 2000))
  assert.deepEqual(state.persona.kernel, before, '没写 kernel 就不许动内核')

  // 可重放：同一份日志折两次得到同一份内核
  let again = fresh(0)
  again = fold(again, call({ kernel: { name: '小希', values: { 服理: 0.9 }, why: '想清楚了' } }, 1, 1000))
  assert.deepEqual(again.persona.kernel, fold(fresh(0), call({ kernel: { name: '小希', values: { 服理: 0.9 }, why: '想清楚了' } }, 1, 1000)).persona.kernel, '纯函数，可重放')
})

// ── 记忆 ────────────────────────────────────────────────

test('重复的记忆只加固，不新增', () => {
  let memory = fresh(0).memory
  memory = rememberLong(memory, { kind: 'agreement', text: '以后别再用 pnpm install 改 profile', at: 1 }, T)
  memory = rememberLong(memory, { kind: 'agreement', text: '以后不要再用 pnpm install 改 profile', at: 2 }, T)
  assert.equal(memory.global.length, 1, '几乎一样的两句应判为同一条')
  assert.ok(memory.global[0].hits >= 1)
})

test('全局记忆查不到就老实返回空，不硬凑', () => {
  // 长期库在 v2.0 改名成"全局层"（`long` → `global`），语义没变：不注入、只能主动查
  const memory = { ...fresh(0).memory, global: [makeEntry({ kind: 'fact', text: '用户的工作区在 E 盘', at: 1, maxChars: 160 })] }
  assert.equal(recall(memory, '量子色动力学是什么', 10, T).length, 0)
  const hit = recall(memory, '用户工作区在哪', 10, T)
  assert.ok(hit.length >= 1)
})

test('isDuplicate 认得同一件事的两种写法', () => {
  const memory = { ...fresh(0).memory, global: [makeEntry({ kind: 'fact', text: '这个项目用 pnpm workspace 双包', at: 1, maxChars: 160 })] }
  assert.equal(isDuplicate(memory, '这个项目是 pnpm workspace 双包结构'), true)
  assert.equal(isDuplicate(memory, '明天上海会下雨'), false)
})

// ── 渲染与规范化 ────────────────────────────────────────

test('实况段永远存在且很短（空态也只报平静，绝不复述情绪）', () => {
  const text = renderRealtimeSection(fresh(0), 0)
  assert.ok(text.startsWith('【此刻】'), '要用明确的边界标记开头')
  assert.ok(text.endsWith('【此刻结束】'), '边界要闭合——真跑里模型会把没闭合的状态行接在自己回复末尾')
  assert.ok(text.length < 220, `空态实况段应很短，实际 ${text.length}`)
  assert.ok(text.includes('平'), '空态也要说一句"没什么情绪"，不能空着让模型自己编')
})

test('没有任何情绪时显示平静', () => {
  assert.equal(describeEmotions(fresh(0).affect, 0), '平静')
})

test('规范化：残缺/陌生的输入不会炸，且字段齐全', () => {
  // `persona.traits` 2026-11-24 删掉了：这里改成塞一个陌生字段，验证"陌生东西不炸"。
  const messy = { affect: { current: { valence: 'x' } }, persona: { 胡说八道: 1 }, folded: 'nan' }
  const s = normalizeState(messy, T, 123)
  assert.equal(s.affect.current.valence, T.baseline.valence)
  assert.equal(s.progress.toolCallsThisTurn, 0)
  assert.equal(s.memory.global.length, 0)
  assert.equal(s.memory.session.length, 0, '两层都要在：规范化之后形状必须齐全')
})

test('状态是纯数据：可以 JSON 往返，不会有 class / Date 漏进去', () => {
  let state = fresh(0)
  state = fold(state, { type: 'user/message', seq: 1, time: 10, data: { text: '谢谢' } })
  state = fold(state, { type: 'turn/end', seq: 2, time: 20, data: { turn: 1, reason: 'completed' } })
  const round = JSON.parse(JSON.stringify(state))
  assert.deepEqual(round, state, '状态必须能被 JSON 无损往返（可回放的前提）')
})

test('配置项：只传想改的，其余取默认', () => {
  const t = withDefaults({ halfLifeMin: 60 })
  assert.equal(t.halfLifeMin, 60)
  assert.equal(t.moodHalfLifeHours, T.moodHalfLifeHours)
  assert.deepEqual(t.baseline, T.baseline)
})

test('文本规则表：几种说法都能命中', () => {
  const hit = (text) => appraiseUserText(text, 1, 1, 800).map((s) => s.kind)
  assert.ok(hit('谢谢').includes('user_thanks'))
  assert.ok(hit('这个不对').includes('user_pushback'))
  assert.ok(hit('你没看懂').includes('own_fault'))
  assert.ok(hit('随便').includes('ambiguity'))
  assert.ok(hit('我说过三遍了').includes('user_repeat'))
  assert.deepEqual(hit('嗯'), ['goal_progress'], '很短的推进语只给一点点推进感')
})

// ── 注入：数值只给面板，文案给模型 ─────────────────────────
//
// 这一组的四道锁是 2026-11-23 那次改动的目的本身：注入里**不许再有读数**。
// 一旦有人（包括我）手滑把 `疲惫(0.55)` 之类塞回去，这几条会立刻红。

/** 造一个带指定情绪的状态（强度精确可控，不依赖信号链）。 */
const withEmotions = (pairs) => {
  const state = fresh(0)
  state.affect = {
    ...state.affect,
    emotions: pairs.map(([word, strength]) => ({ word, strength, at: 0, count: 1 })),
  }
  return state
}

test('实况段里不许出现裸数值——数值是给面板看的，模型只看文案', () => {
  const text = renderRealtimeSection(withEmotions([['挫败', 0.55], ['疲惫', 0.16]]), 0)
  assert.ok(!/\(\s*[0-9]/.test(text), `不许出现 (0.55) 这类读数，实际：${text}`)
  assert.ok(!/[0-9]+\.[0-9]+/.test(text), `不许出现小数读数，实际：${text}`)
  assert.match(text, /挫败/, '情绪词本身要在——那是文案，不是读数')
})

test('强度是权重不是筛选：最小的那个也要出现在文案里', () => {
  const text = renderRealtimeSection(withEmotions([['好奇', 0.6], ['满足', 0.42], ['疲惫', 0.16]]), 0)
  assert.match(text, /好奇/)
  assert.match(text, /满足/)
  assert.match(text, /疲惫/, '0.16 的疲惫是底色，丢了它语气就偏了（"别铺太长"就是它给的）')
  assert.match(text, /底下压着/, '低强度应当作为"底色"出现，而不是被丢掉')
})

test('太淡的情绪（<0.1）不写进文案：说出来只是噪声', () => {
  const text = renderRealtimeSection(withEmotions([['好奇', 0.5], ['无聊', 0.05]]), 0)
  assert.ok(!text.includes('无聊'), `0.05 不该出现，实际：${text}`)
})

test('文案里的情绪词不许超出状态（防编造）', () => {
  const state = withEmotions([['挫败', 0.5]])
  const text = renderRealtimeSection(state, 0)
  // 词表里的全部 14 个情绪词；除了状态里那个，别的都不许出现在文案里
  const all = ['挫败', '烦躁', '焦虑', '疲惫', '困惑', '内疚', '委屈', '无聊', '认可', '满足', '好奇', '感激', '自豪', '期待']
  for (const word of all) {
    if (!text.includes(word)) continue
    assert.ok(
      state.affect.emotions.some((e) => e.word === word && e.strength >= 0.1),
      `文案里出现了状态里没有的「${word}」：${text}`,
    )
  }
})

test('人设段：优先用 selfPortrait 原文，没写过才走规则兜底', () => {
  const state = fresh(0)
  const fallback = renderPersonaSection(state.persona, state.memory, T)
  assert.match(fallback, /【我是谁】/)
  assert.match(fallback, /我说话/, '没写过自述时用四轴拼的规则文案兜底')

  const mine = '我说话偏短，先给结论；没把握就直说。'
  const withPortrait = renderPersonaSection(state.persona, state.memory, T, { text: mine, at: 0 })
  assert.ok(withPortrait.includes(mine), '写过自述就直接用原文，不许再拼规则文案')
})

test('人设段：价值观不许以「标签(数值)」的形式出现', () => {
  const state = fresh(0)
  state.persona = {
    ...state.persona,
    kernel: { ...state.persona.kernel, values: { 认真: 0.8, 克制: 0.6, 随便: 0.3 } },
  }
  const text = renderPersonaSection(state.persona, state.memory, T)
  assert.ok(!/认真\([0-9]/.test(text), `不许出现 认真(0.8)，实际：${text}`)
  assert.match(text, /认真/, '但要翻译成人话：程度词 + 性格词')
  assert.ok(!text.includes('随便'), '低于 0.5 的价值观不写（写了等于给"我可以不认真"的许可）')
})

// ── 表达层：什么时候可以让它说一句人话（2026-11-23 第一期）──
//
// 用户要的是这种人味：难题时说"这个好难啊，我想想"，搞定后说"真不容易，终于解决了"。
// 这一组守四件事：
//   1. 情境只在**转变点**记（不是"现在是什么状态"），否则卡着的每一轮都说"走不通"；
//   2. 每种情境有**时间窗口**，过了就不提，免得陈年旧事一直挂在注入里；
//   3. 提示里**允许它不说**（硬要求说就会变表演）；
//   4. 提示里**不给台词**（给了就每轮同一句），只给"调子"。

/** 造一个工具结果事件。 */
const toolResult = (time, failed, seq = 1) => ({
  type: 'tool/result',
  seq,
  time,
  data: failed ? { name: 'bash', error: { name: 'ExitError' } } : { name: 'bash', message: { isError: false } },
})

test('表达层：连续失败只在跨过阈值那一次记「卡住」，不是每轮都记', () => {
  let state = fresh(0)
  // 三次连续失败
  for (let i = 1; i <= 3; i += 1) {
    state = fold(state, toolResult(i * 1000, true, i))
  }
  const stuck = state.express.episodes.filter((e) => e.kind === 'stuck')
  assert.equal(stuck.length, 1, `连续失败三轮只该记一条 stuck，实际 ${stuck.length} 条`)
})

test('表达层：卡住之后成功 → 记「刚出来」（用户要的"真不容易"就在这一刻）', () => {
  let state = fresh(0)
  state = fold(state, toolResult(1000, true, 1))
  state = fold(state, toolResult(2000, true, 2))
  state = fold(state, toolResult(3000, true, 3))
  state = fold(state, toolResult(4000, false, 4))

  const last = state.express.episodes[state.express.episodes.length - 1]
  assert.equal(last.kind, 'recovered', '从卡住里出来要记一条 recovered')

  const flavor = describeFlavor(state, 5000)
  assert.ok(flavor !== null, '窗口内必须给出味道')
  assert.match(flavor, /总算通了|真不容易/, '调子要对——这就是人机感')
  assert.match(flavor, /说一句就够|不必端着/, '要明说"一句就够"：多了就成表演')
})

test('表达层：一次就成功不算"不容易"，不记 recovered', () => {
  let state = fresh(0)
  state = fold(state, toolResult(1000, false, 1))
  const recovered = state.express.episodes.filter((e) => e.kind === 'recovered')
  assert.equal(recovered.length, 0, '没卡过就不叫"终于搞定了"')
})

test('表达层：过了时间窗口就不再提，陈年旧事不许一直挂着', () => {
  let state = fresh(0)
  state = fold(state, toolResult(1000, true, 1))
  state = fold(state, toolResult(2000, true, 2))
  state = fold(state, toolResult(3000, false, 3))
  assert.ok(describeFlavor(state, 4000) !== null, '刚发生时要给')
  assert.equal(describeFlavor(state, 3000 + 11 * 60 * 1000), null, '过了十分钟就不提了')
})

test('表达层：没发生过任何情境时不给味道（平静时闭嘴）', () => {
  const state = fresh(0)
  assert.equal(describeFlavor(state, 1000), null)
  assert.equal(state.express.episodes.length, 0)
})

test('表达层：硬活只在真难或话很长时才算，普通消息不算', () => {
  assert.equal(isHardAsk('这个很难，你想想办法', T), true)
  assert.equal(isHardAsk('这个有点棘手', T), true)
  assert.equal(isHardAsk('好的', T), false, '普通对话不算硬活')
  assert.equal(isHardAsk('嗯', T), false)
  assert.equal(isHardAsk('x'.repeat(T.longUserChars), T), true, '很长的需求一般确实不轻')
})

test('表达层：派了个硬活 → 注入里出现"可以应一句"的提示', () => {
  let state = fresh(0)
  state = fold(state, {
    type: 'user/message',
    seq: 1,
    time: 1000,
    data: { text: '这个很难，改了好几遍都不对，你想想办法', role: 'user' },
  })
  const last = state.express.episodes[state.express.episodes.length - 1]
  assert.equal(last.kind, 'hard')
  const flavor = describeFlavor(state, 2000)
  assert.ok(flavor !== null)
  assert.match(flavor, /有点难度|不轻/, '要允许它说"这活不轻"')
  assert.match(flavor, /硬撑着说|反而更假/, '要点明"承认难不等于没把握"')
})

test('表达层：味道里不许有台词直给（给了就每轮同一句）', () => {
  let state = fresh(0)
  state = fold(state, toolResult(1000, true, 1))
  state = fold(state, toolResult(2000, true, 2))
  state = fold(state, toolResult(3000, false, 3))
  const flavor = describeFlavor(state, 4000) ?? ''
  assert.ok(!/请说[:：]/.test(flavor), '不许命令它照念')
  assert.match(flavor, /可以|不必|别/, '给的是倾向与边界，不是台词')
})

// ── 动作日志：做过什么（2026-11-23 第二期）──
//
// 用户的原话是"就像写代码，改了什么，要有对应的 changelog 记录"。
// 但这里记的是**不可变事实**，不是 changelog 那种可修订的东西。
// 这一组守三件事：
//   1. 四要素缺一不可——允许缺项的话它一定只写 `what`，日志就退化成"改了 xxx"；
//   2. 纯追加、只去重不改写——"当时做了什么"和"现在认为什么"必须分开；
//   3. 不注入上下文，只能靠工具查。

const FULL_ACTION = {
  what: '改了 render.ts 的 renderRealtimeSection',
  why: '数值模型读不懂，要换成文案',
  verify: 'node --test 246 通过、validate 53 项',
  impact: '内核改动，装完要重启宿主',
}

test('动作日志：四要素齐全才记，缺任何一个都不记', () => {
  const ok = makeAction(FULL_ACTION, 1000)
  assert.ok(ok !== null, '四要素齐全要能记下')
  assert.equal(ok.what, FULL_ACTION.what)

  for (const missing of ['what', 'why', 'verify', 'impact']) {
    const partial = { ...FULL_ACTION }
    delete partial[missing]
    assert.equal(
      makeAction(partial, 1000),
      null,
      `缺 ${missing} 就不许记——只写一半的日志跟没记一样`,
    )
  }
  assert.equal(makeAction({ ...FULL_ACTION, what: '   ' }, 1000), null, '空白也算缺')
})

test('动作日志：同一条重放不会记两遍（按 id 去重）', () => {
  const one = makeAction(FULL_ACTION, 1000)
  assert.ok(one !== null)
  const first = pushAction([], one)
  const second = pushAction(first, one)
  assert.equal(first.length, 1)
  assert.equal(second.length, 1, '同一个 id 不许追加两次')
})

test('动作日志：超上限丢最老的，新的留着', () => {
  let actions = []
  for (let i = 1; i <= ACTIONS_MAX + 5; i += 1) {
    const record = makeAction({ ...FULL_ACTION, what: `第 ${i} 件事` }, i * 1000)
    assert.ok(record !== null)
    actions = pushAction(actions, record)
  }
  assert.equal(actions.length, ACTIONS_MAX)
  assert.equal(actions[actions.length - 1].what, `第 ${ACTIONS_MAX + 5} 件事`, '最新的必须在')
  assert.ok(
    !actions.some((item) => item.what === '第 1 件事'),
    '最老的要被丢掉',
  )
})

test('动作日志：按字面重合挑相关的那几条，无关的不返回', () => {
  const a = makeAction({ ...FULL_ACTION }, 1000)
  const b = makeAction(
    { what: '改了 recall 工具', why: '用户要按会话 id 直读', verify: '248 通过', impact: '要重启' },
    2000,
  )
  assert.ok(a !== null && b !== null)
  const hits = matchActions([a, b], 'render 文案', 3)
  assert.equal(hits.length, 1)
  assert.match(hits[0].what, /render/)
  assert.deepEqual(matchActions([a, b], '完全无关的词', 3), [])
})

test('动作日志：inner_note 带 action 时才写入状态，且四要素缺项不写', () => {
  const noteCall = (payload, time, seq) => ({
    type: 'tool/call',
    seq,
    time,
    data: { name: 'inner_note', arguments: JSON.stringify(payload) },
  })

  let state = fresh(0)
  state = fold(state, noteCall({ action: FULL_ACTION }, 1000, 1))
  assert.equal(state.actions.length, 1, '四要素齐全要落进状态')
  assert.equal(state.actions[0].verify, FULL_ACTION.verify)

  // 只写 what 的那种（实机上最常见的偷懒）不许进日志
  let lazy = fresh(0)
  lazy = fold(lazy, noteCall({ action: { what: '改了点东西' } }, 1000, 1))
  assert.equal(lazy.actions.length, 0, '只写 what 不许进日志')
})

test('动作日志：不许注入上下文（长期记忆一律不注入）', () => {
  let state = fresh(0)
  state = fold(
    state,
    {
      type: 'tool/call',
      seq: 1,
      time: 1000,
      data: { name: 'inner_note', arguments: JSON.stringify({ action: FULL_ACTION }) },
    },
  )
  const text = renderRealtimeSection(state, 2000) + renderPersonaSection(state.persona, state.memory, T)
  assert.ok(!text.includes(FULL_ACTION.what), '动作日志的内容不许出现在注入里')
  assert.ok(!text.includes('动作日志'), '连提都不该提')
})

// ── 行动卡：这一轮要怎么做（2026-11-23 第三期）──
//
// 以前的实况段全是"我此刻什么感觉"：模型读完知道自己什么心情，但不知道自己该干什么。
// 行动卡补的是这三行：在做什么 / 下一步 / 卡在哪。

const noteCall = (payload, time, seq = 1) => ({
  type: 'tool/call',
  seq,
  time,
  data: { name: 'inner_note', arguments: JSON.stringify(payload) },
})

test('行动卡：注入里先说要干什么，再说语气', () => {
  let state = fresh(0)
  state = fold(
    state,
    noteCall(
      {
        intent: '把注入从读数改成文案',
        nextAction: '换成结构性标记，然后跑全量测试',
        blocker: 'validate 的标记串对不上',
      },
      1000,
    ),
  )
  const text = renderRealtimeSection(state, 2000)
  assert.match(text, /在做什么：把注入从读数改成文案/)
  assert.match(text, /下一步：换成结构性标记/)
  assert.match(text, /卡在哪：validate 的标记串对不上/)

  // 行动卡要在**语气之前**：先说干什么，再说怎么说
  const actionAt = text.indexOf('下一步')
  const adviceAt = text.indexOf('这一轮就这么说')
  if (adviceAt >= 0) assert.ok(actionAt < adviceAt, '行动卡必须排在语气建议前面')
})

test('行动卡：卡点传空串表示"解除了"，不是"没填"', () => {
  let state = fresh(0)
  state = fold(state, noteCall({ blocker: '依赖装不上' }, 1000, 1))
  assert.equal(state.thought.blocker, '依赖装不上')

  state = fold(state, noteCall({ blocker: '' }, 2000, 2))
  assert.equal(state.thought.blocker, null, '空串要清掉卡点（它自己说通了）')
})

test('行动卡：这一轮没说下一步，就保留上一份（不会被冲掉）', () => {
  let state = fresh(0)
  state = fold(state, noteCall({ nextAction: '先跑测试' }, 1000, 1))
  state = fold(state, noteCall({ metaCheck: '别放宽断言' }, 2000, 2))
  assert.equal(state.thought.nextAction, '先跑测试', '没写不等于没有：保留上一份')
})

test('行动卡：没写过就不出这三行（不编"下一步"）', () => {
  const state = fresh(0)
  const text = renderRealtimeSection(state, 1000)
  assert.ok(!text.includes('下一步'), '没写过就不许出现"下一步"')
  assert.ok(!text.includes('卡在哪'), '没卡着就不许出现"卡在哪"')
  assert.ok(!text.includes('在做什么'), '没写过意图就不许出现"在做什么"')
})

// ── 性格：从行为算，禁止自评（2026-11-23 第四期）──
//
// 这是方案里说的"唯一的根本性错误"：原来 `traits` 从**它说的话**提炼——
// 它说"我每次都跑测试"就被记成"重视验证"，哪怕没跑。
// 这一组守三件事：
//   1. 证据来自实际行为（工具名 / 验没验 / 被否后干不干活）；
//   2. 证据不够（<3）就不许下结论——一两次行为定性 = 编；
//   3. 注入里不许出现读数。

const EMPTY_ROUND = {
  verified: false,
  claimedDone: false,
  toolNames: [],
  newTools: 0,
  hadError: false,
  recovered: false,
  pushback: false,
  spokeUp: false,
}

/** 攒够证据（默认要 3 条才允许下结论）。 */
function train(round, times) {
  let character = emptyCharacter()
  for (let i = 0; i < times; i += 1) character = observeRound(character, { ...EMPTY_ROUND, ...round })
  return character
}

test('性格：说完成但没验，尽责性往下压；验了才往上抬', () => {
  const sloppy = train({ claimedDone: true, verified: false, toolNames: ['bash'] }, 6)
  const careful = train({ claimedDone: true, verified: true, toolNames: ['bash'] }, 6)
  assert.ok(
    careful.conscientiousness.value > sloppy.conscientiousness.value,
    `验过的人该更"较真"：${careful.conscientiousness.value} vs ${sloppy.conscientiousness.value}`,
  )
  assert.ok(sloppy.conscientiousness.value < 0.5, '空口说完成要落到 0.5 以下')
})

test('性格：证据不够时不许下结论，也不许进注入', () => {
  const raw = emptyCharacter()
  assert.equal(describeAxis('conscientiousness', raw.conscientiousness), null, '零证据时不许说什么')

  const few = train({ claimedDone: true, verified: true, toolNames: ['bash'] }, 2)
  assert.equal(describeAxis('conscientiousness', few.conscientiousness), null, '两条证据还不够定性')

  const enough = train({ claimedDone: true, verified: true, toolNames: ['bash'] }, 5)
  assert.ok(describeAxis('conscientiousness', enough.conscientiousness) !== null, '够 3 条才能说')
})

test('性格：什么都不做的一轮不改变"我是什么样的人"', () => {
  const before = emptyCharacter()
  const after = observeRound(before, EMPTY_ROUND)
  assert.equal(after, before, '空转的一轮必须原样返回（连引用都不换）')
})

test('性格：人设段用行为证据，不再用"我说过什么"', () => {
  const character = train({ verified: true, toolNames: ['bash'] }, 5)
  const state = fresh(0)
  const text = renderPersonaSection(state.persona, state.memory, T, null, character)
  assert.match(text, /我这个人：/, '有证据时要出现"我这个人"')
  assert.ok(!text.includes('我对自己有数的几点'), '不再从自评提炼（那是原来的根本性错误）')
})

test('性格：注入里不许出现证据条数或数值', () => {
  const character = train({ verified: true, toolNames: ['bash'] }, 9)
  const state = fresh(0)
  const text = renderPersonaSection(state.persona, state.memory, T, null, character)
  assert.ok(!/evidence|证据\s*\d/.test(text), '不许把证据条数印给模型')
  assert.ok(!/[0-9]+\.[0-9]+/.test(text), '不许出现小数读数')
})

test('较真轴：验了往上抬，空口说完成往下压', () => {
  const base = fresh(0).persona
  const up = noteRigor(base, true, false, 1000, T)
  const down = noteRigor(base, false, true, 1000, T)
  const still = noteRigor(base, false, false, 1000, T)
  assert.ok(up.voice.rigor > base.voice.rigor, '验过 → 较真上抬')
  assert.ok(down.voice.rigor < base.voice.rigor, '没验就说完成 → 较真下压')
  assert.equal(still, base, '既没验也没说完成 → 原样返回')
})

// ── 面板/配置修复（2026-11-24，照用户给的截图改）──

test('「允许流露情绪」关掉时不给味道（它以前是个没人读的死配置）', () => {
  const makeStuck = () => {
    let state = fresh(0)
    state = fold(state, toolResult(1000, true, 1))
    state = fold(state, toolResult(2000, true, 2))
    return state
  }
  const state = makeStuck()
  const on = renderRealtimeSection(state, 2500)
  const off = renderRealtimeSection(state, 2500, { flavor: false })

  assert.ok(on.includes('走不通') || on.includes('卡'), '开着的时候要给味道')
  assert.ok(!off.includes('走不通'), '关掉之后整块味道都不给')
  // 但**别的都不能少**：只关"味道"，情绪与建议照旧
  assert.ok(off.includes('【此刻】'), '边界还在')
  assert.ok(off.includes('这一轮就这么说') || off.includes('合起来'), '情绪与基调照旧')
})

// 2026-11-24：这两条测试守着"短期层与库里的重复副本"——短期层删掉之后这个场景
// 不存在了（同一条只可能在日记里或库里，不可能两处都有副本）。整块删掉。
