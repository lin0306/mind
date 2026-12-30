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
  tensionOf,
  emptyCharacter,
  observeRound,
  describeAxis,
  noteRigor,
  applyKernelNote,
  remember,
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

  // 改名：2026-12-28 起名字属于自我介绍，不属于内核。
  // 原来的断言是 `two.kernel.name`，那是"名字还留在内核"的旧结构；现在走 persona.name。
  const two = applyNote(one, { persona: { name: '小希' } }, 2000, T)
  assert.equal(two.selfIntro?.name, '小希')
  assert.equal(two.kernelHistory.length, 1, '改名不再伪造一条内核快照')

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
  state = fold(
    state,
    call(
      { kernel: { values: { 服理: 0.9 }, why: '想清楚了' }, persona: { name: '小希' } },
      1,
      1000,
    ),
  )

  assert.equal(state.persona.selfIntro?.name, '小希', '名字要真的落进自我介绍')
  assert.ok(state.persona.kernel.values['服理'] > 0, '价值观权重要真的挪了一点')
  assert.equal(state.persona.kernelHistory.length, 1, '留了快照')
  assert.equal(state.persona.kernelHistory[0].reason, '想清楚了')

  // 没写 kernel 的一轮：内核不动（别每次 inner_note 都当成"改人设"）
  const before = state.persona.kernel
  state = fold(state, call({ workingJudgment: '先跑测试' }, 2, 2000))
  assert.deepEqual(state.persona.kernel, before, '没写 kernel 就不许动内核')

  // 可重放：同一份日志折两次得到同一份内核
  let again = fresh(0)
  again = fold(
    again,
    call(
      { kernel: { values: { 服理: 0.9 }, why: '想清楚了' }, persona: { name: '小希' } },
      1,
      1000,
    ),
  )
  assert.deepEqual(
    again.persona.kernel,
    fold(
      fresh(0),
      call(
        { kernel: { values: { 服理: 0.9 }, why: '想清楚了' }, persona: { name: '小希' } },
        1,
        1000,
      ),
    ).persona.kernel,
    '纯函数，可重放',
  )
})

// ── 记忆 ────────────────────────────────────────────────

test('重复的记忆只加固，不新增', () => {
  let memory = fresh(0).memory
  memory = remember(memory, { kind: 'agreement', text: '以后别再用 pnpm install 改 profile', at: 1 }, T)
  memory = remember(memory, { kind: 'agreement', text: '以后不要再用 pnpm install 改 profile', at: 2 }, T)
  assert.equal(memory.entries.length, 1, '几乎一样的两句应判为同一条')
  assert.ok(memory.entries[0].hits >= 1)
})

test('全局记忆查不到就老实返回空，不硬凑', () => {
  // 2026-11-26：没有"全局层"了，记忆都在一张表里；范围是"这一段"，所以条目与查询
  // 都用同一个会话 id（这里两边都没给，就都是空串，按同一段算）。
  const memory = { ...fresh(0).memory, entries: [makeEntry({ kind: 'fact', text: '用户的工作区在 E 盘', at: 1, maxChars: 160, sessionId: '' })] }
  assert.equal(recall(memory, '量子色动力学是什么', 10, T).length, 0)
  const hit = recall(memory, '用户工作区在哪', 10, T)
  assert.ok(hit.length >= 1)
})

test('isDuplicate 认得同一件事的两种写法', () => {
  const memory = { ...fresh(0).memory, entries: [makeEntry({ kind: 'fact', text: '这个项目用 pnpm workspace 双包', at: 1, maxChars: 160, sessionId: '' })] }
  assert.equal(isDuplicate(memory, '这个项目是 pnpm workspace 双包结构'), true)
  assert.equal(isDuplicate(memory, '明天上海会下雨'), false)
})

// ── 渲染与规范化 ────────────────────────────────────────

test('实况段：平静时**整个不出现**（没有素材，这一段的正确形式就是不存在）', () => {
  const text = renderRealtimeSection(fresh(0), 0)
  // 2026-12-01 改：旧版这里断言"空态也要说一句'没什么情绪'"。
  // **那个断言错在哪**：它守的是"别空着让模型自己编"，但代价是每轮都跟模型说一句
  // "你现在没事"——那句话它读不出任何该做的事，只是白占预算。
  // 真正防编造的是"有状态才说话"，不是"没状态也硬说一句"。
  assert.equal(text, '', '平静且没有相处信息时，这一段就该是空的')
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
  assert.equal(s.memory.entries.length, 0, '规范化之后形状必须齐全（只有一张表）')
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

// ── 注入：数值与情绪词都不许进实况段 ────────────────────
//
// 这一组原来是"数值只给面板，文案给模型"——四道锁守的是"不许出现读数"。
// 2026-12-01 收紧了一档：**情绪词本身也不许出现**。
// 理由不是洁癖，是判据一——把「主要是挫败——反复没推动…」删掉，模型说的话会变吗？不会。
// 不会变的东西就不该进提示词。真正会变的是它旁边那句"紧一点/松一点"。

/** 造一个带指定情绪的状态（强度精确可控，不依赖信号链）。 */
const withEmotions = (pairs) => {
  const state = fresh(0)
  state.affect = {
    ...state.affect,
    emotions: pairs.map(([word, strength]) => ({ word, strength, at: 0, count: 1 })),
  }
  return state
}

/** 词表里的全部 14 个情绪词。实况段里一个都不许出现。 */
const ALL_WORDS = [
  '挫败', '烦躁', '焦虑', '疲惫', '困惑', '内疚', '委屈', '无聊',
  '认可', '满足', '好奇', '感激', '自豪', '期待',
]

test('实况段里不许出现裸数值——数值是给面板看的，模型只看文案', () => {
  const text = renderRealtimeSection(withEmotions([['挫败', 0.55], ['疲惫', 0.16]]), 0)
  assert.ok(!/\(\s*[0-9]/.test(text), `不许出现 (0.55) 这类读数，实际：${text}`)
  assert.ok(!/[0-9]+\.[0-9]+/.test(text), `不许出现小数读数，实际：${text}`)
})

test('实况段里不许出现情绪词——那是描述，不是指令', () => {
  // 多个情绪同时在场也要一样：它们只用来算档位，不该被念出来。
  // 注意这里**不要求**实况段非空——算出来是 normal 时它本来就该是空的，
  // 那正是新设计的一部分（没有偏置就别占预算）。
  const state = withEmotions([
    ['好奇', 0.6],
    ['满足', 0.42],
    ['疲惫', 0.16],
    ['挫败', 0.3],
  ])
  const text = renderRealtimeSection(state, 0)
  for (const word of ALL_WORDS) {
    assert.ok(!text.includes(word), `实况段里出现了情绪词「${word}」：${text}`)
  }
})

test('实况段：情绪只用来算档位，同一种情绪强度变了档位才该变', () => {
  const weak = renderRealtimeSection(withEmotions([['挫败', 0.05]]), 0)
  const strong = renderRealtimeSection(withEmotions([['挫败', 0.9]]), 0)
  assert.equal(weak, '', '0.05 太淡，不该推出任何档位')
  assert.match(strong, /紧一点/, '强度够了才推得动')
})

test('实况段：心境会作为独立的底色调进提示词，不念数值', () => {
  const state = emptyState(DEFAULT_TUNABLES, 0)
  state.affect.mood.valence = 0.5
  const text = renderRealtimeSection(state, 0)
  assert.match(text, /底色偏高/, '心境偏亮时要有底色句')
  assert.ok(!/[0-9]+\.[0-9]+/.test(text), '底色是给人看的指令，不是仪表读数')

  const low = emptyState(DEFAULT_TUNABLES, 0)
  low.affect.mood.valence = -0.5
  assert.match(renderRealtimeSection(low, 0), /底色偏低/)
})

test('人设段：自我介绍 / 四类说明 / 性格 / 说话习惯各自成段', () => {
  // 旧版这里断言"有人格文档就用文档原文、说话习惯整段消失"。
  // 那个结构在 2026-12-28 被拆了：文档的内容归到四类说明，身份进固定字段，
  // 说话习惯不再被文档顶掉。旧断言守的是一个已经决定取消的行为。
  const state = fresh(0)
  state.persona = {
    ...state.persona,
    selfIntro: {
      name: '小希',
      identity: '同伴',
      relationship: '合作者',
      origin: '',
      appearance: '',
      at: 1_000,
      source: 'user',
      evidence: [],
    },
    categoryNotes: {
      emotion: '- 被一直催会烦。',
      mood: '- 这一阵底色偏稳。',
      character: '- 先确认再动手。',
      voice: '- 说话不绕弯。',
    },
  }
  const text = renderPersonaSection(state.persona, state.memory, T, state.character)
  assert.match(text, /【自我介绍】/)
  assert.match(text, /名字：小希/)
  assert.match(text, /【情绪】/)
  assert.match(text, /【心境】/)
  assert.match(text, /【性格】/)
  assert.match(text, /【说话习惯】/)
  assert.match(text, /我说话：/)
  assert.match(text, /被一直催会烦/)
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

// ── 实况段：这一轮的弦绷多紧（2026-12-01 重写）──
//
// 这一组替换掉原来那六条「表达层」测试（`describeFlavor` 系列）。**它们测的功能整个删了**：
// 表达层只记"刚才卡住过/刚搞定过"，唯一的读者是渲染层那句"总算通了"。
// 而那句话的效果依赖提示词里出现情绪描述——那正是这次改掉的东西。
//
// 守的东西没变，还是"状态怎么变成一句能执行的话"，换了个问法：
// 不再是"它该说什么味道"，而是"这一轮要比平时更紧还是更松"。

test('档位：没有任何情绪时是 normal——不加任何偏置', () => {
  assert.equal(tensionOf(fresh(0).affect), 'normal', '空态不该硬塞一句"心里很平静"')
})

test('档位：连着的负面情绪会把它推紧（短句 / 不客套 / 别把话说满）', () => {
  let state = fresh(0)
  for (let i = 1; i <= 4; i += 1) state = fold(state, toolResult(i * 1000, true, i))
  assert.equal(tensionOf(state.affect), 'tight')
})

test('档位：被肯定几次之后会松下来（允许给一句"为什么"、允许下判断）', () => {
  let state = fresh(0)
  for (let i = 1; i <= 4; i += 1) {
    state = fold(state, {
      type: 'user/message',
      seq: i,
      time: i * 1000,
      data: { text: '不错，很好，就这样', role: 'user' },
    })
  }
  assert.equal(tensionOf(state.affect), 'loose')
})

test('实况段：一句话说得完，而且**不再出现情绪词**', () => {
  let state = fresh(0)
  for (let i = 1; i <= 4; i += 1) state = fold(state, toolResult(i * 1000, true, i))
  const text = renderRealtimeSection(state, 5000)

  // 旧版这里会出现「主要是挫败——反复没推动…」「合起来：底气偏弱…」。
  // 那些是**描述**，删掉它们模型说的话不会变——所以现在一句都不许有。
  assert.ok(!/主要是|还带着|底下压着|合起来/.test(text), '不许再出现情绪描述')
  assert.ok(!/挫败|烦躁|焦虑|疲惫/.test(text), '不许再出现情绪词')
  // 但这一轮该往哪调必须说清楚，且一句话说完
  assert.match(text, /^【这一轮】/)
  assert.match(text, /紧一点/)
  assert.ok(text.length <= 120, `一句话说得完，实际 ${text.length} 字`)
})

test('实况段：平静且没有相处信息时，这一段**整个不出现**', () => {
  const text = renderRealtimeSection(fresh(0), 1000)
  assert.equal(text, '', '没有素材时这一段的正确形式就是不存在')
})

test('实况段：被否过几次会收着说（相处比情绪稳定，所以它留下来了）', () => {
  // `relation.turns` 是在 `turn/end` 里累加的（`noteInteraction` 的 `turn` 标志），
  // 所以这里要真的走完几个回合，而不是只投 user/message。
  let state = fresh(0)
  for (let i = 1; i <= 4; i += 1) {
    state = fold(state, {
      type: 'user/message',
      seq: i * 3,
      time: i * 10_000,
      data: { text: '不对，这样不行', role: 'user' },
    })
    state = fold(state, {
      type: 'turn/end',
      seq: i * 3 + 1,
      time: i * 10_000 + 1,
      data: { turn: i, reason: 'completed' },
    })
  }
  assert.match(renderRealtimeSection(state, 90_000), /收着说/)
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











/** 一轮"什么都没做"的行为：性格那几组测试拿它当基准。 */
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

/** 反复跑同一类轮次，看性格往哪边漂。 */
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
  const text = renderPersonaSection(state.persona, state.memory, T, character)
  assert.match(text, /我这个人：/, '有证据时要出现"我这个人"')
  assert.ok(!text.includes('我对自己有数的几点'), '不再从自评提炼（那是原来的根本性错误）')
})

test('性格：注入里不许出现证据条数或数值', () => {
  const character = train({ verified: true, toolNames: ['bash'] }, 9)
  const state = fresh(0)
  const text = renderPersonaSection(state.persona, state.memory, T, character)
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

// 「允许流露情绪」这条测试 2026-12-01 删掉了：那个开关控制的是 `describeFlavor` 的
// "味道"（"这条走不通""总算通了"），而整块味道已经不进提示词（见 types.ts 里
// `SituationKind` 那段说明）。**留着这条断言等于守一个不存在的功能**。
//
// 一个副作用要记下来：设置页上的「允许流露情绪」开关现在**没有消费者**了。
// 它要么接上新的落点（比如控制"这一轮"那句话给不给），要么一起摘掉——
// 摆一个拨了没反应的旋钮，比没有它更让人以为"是不是我哪里没配对"。
// 这一条留待第 3 步（六轴出厂值 + 死开关清理）一起处理。

// 2026-11-24：这两条测试守着"短期层与库里的重复副本"——短期层删掉之后这个场景
// 不存在了（同一条只可能在日记里或库里，不可能两处都有副本）。整块删掉。
