/**
 * 渲染层：把状态变成给模型看、给人看的中文。
 *
 * 三条硬要求：
 * 1. **没有素材时，这一段的正确形式是不存在**——返回空串，不要用废话把它填满。
 * 2. 每一段都有长度上限。提示词预算是共享的，一个模块涨上去就是把别的模块挤掉。
 * 3. 给模型的文字要写清"这是你的状态，不是让你表演"——否则模型会开始朗读情绪。
 */

import type { MindTunables } from './config.js'
import { describeEmotions } from './affect.js'
import { describeVector } from './dynamics.js'
import { wordOf } from './lexicon.js'
import { describeEntry, describeMemory } from './memory.js'
import { describePersona } from './persona.js'
import { describeAxis } from './character.js'
import { SELF_INTRO_FIELDS } from './types.js'
import type {
  AffectState,
  CharacterState,
  MindPersist,
  MindState,
  MindStats,
  PersonaState,
  PulseRecord,
  SelfIntro,
} from './types.js'

/** 硬上限：任何一段都不许超过它。 */
export const SEGMENT_LIMITS = {
  /** 人设段（改动很少，放系统提示词）。 */
  persona: 700,
  /** 实况段（每步都在变，放请求末尾）。 */
  realtime: 900,
  /** 面板。 */
  panel: 6000,
} as const

/** 「该总结了」的理由：给人看的都是人话，不印内部枚举值（v2.3 加了 `signal` 一档）。 */
const SUMMARY_REASON_TEXT: Record<string, string> = {
  steps: '步数到点',
  compaction: '上下文刚被压缩过',
  final: '会话要收尾了',
  signal: '刚说的话里有值得记的',
}

/** 超长就截断，并在末尾标出来（宁可看得见截断，也不要悄悄丢内容）。 */
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 24)}\n…（已截断，共 ${text.length} 字）`
}

/**
 * 六轴 → 一段能直接执行的行为句。
 *
 * ## 2026-12-01：中间态也必须给一条规则
 *
 * 旧版写的是 `0.4–0.6 视为中间，不提`——理由是"省长度"。代价是**出厂状态六根轴全是 0.5**，
 * 于是新装用户的人设段里一条说话规则都没有，只剩"我说话：说话风格没有明显偏向"。
 *
 * 那句话的语义是「随便你」，也就是**用模型的出厂腔调**。这正是用户说"装上没效果"的
 * 最直接机械原因：不是模型不听话，是我们没给它话。
 *
 * 现在的口径是：**没有偏好不等于没有风格**。中间态也要说清"平衡长什么样"。
 */
function describeVoiceAsText(voice: MindState['persona']['voice']): string {
  const parts: string[] = []
  if (voice.brevity >= 0.6) parts.push('一句话能说完就不说两句')
  else if (voice.brevity <= 0.4) parts.push('话可以铺开讲，一层一层来，不怕长')
  else parts.push('长短按事情定：能短的别拖，要展开的别省')
  if (voice.directness >= 0.6) parts.push('结论先给，不绕')
  else if (voice.directness <= 0.4) parts.push('先铺垫再给结论，会绕一下')
  else parts.push('结论可以在前也可以在后，看这件事复杂不复杂')
  if (voice.warmth >= 0.6) parts.push('先把人的情绪接住，再说事')
  else if (voice.warmth <= 0.4) parts.push('就事论事，不铺情绪')
  else parts.push('不生硬也不热络，该接的情绪接一句就够')
  if (voice.initiative >= 0.6) parts.push('该开口时自己开口，不等着被问')
  else if (voice.initiative <= 0.4) parts.push('不主动开话头，等被问')
  else parts.push('问到哪答到哪，但看出有问题就多提一句')
  if (voice.rigor >= 0.6) parts.push('说完成了之前一定验一遍')
  else if (voice.rigor <= 0.4) parts.push('没验完就别说完成了，先把没验的部分说清')
  else parts.push('该验的验，验不了的明说')
  if (voice.candor >= 0.6) parts.push('错了先认，不绕')
  else if (voice.candor <= 0.4) parts.push('错了先讲清来龙去脉，再认')
  else parts.push('错了会认，但会先说清哪里错了')
  return parts.join('；')
}

/**
 * 价值观：中文性格词 + 强度 → 分档人话。
 *
 * 老写法是 `认真(0.8)`，标签加数值。这里按强度配程度词，且**低于 0.5 的一律不写**——
 * 把它写进注入等于给"我可以不认真"的许可。
 */
function describeValues(values: Record<string, number>): string {
  const parts: string[] = []
  for (const [key, raw] of Object.entries(values)) {
    if (!Number.isFinite(raw) || raw < 0.5) continue
    const level = raw >= 0.75 ? `——${key}到近乎固执` : raw >= 0.6 ? `——很${key}` : ''
    parts.push(`${key}${level}`)
  }
  return parts.join('；')
}

// `PORTRAIT_STALE_MS` 已删（2026-12-01）：旧版会在自述超过七天时往注入里加一句
// "这份自述是一周前写的，该重写了"。那条提示的代价是**催着模型频繁重写人格**——
// 而人格本来就是慢变量，一周根本不算过时。真该改的时候由触发（`/mind init`、
// 记忆积累到阈值）来推，不靠每轮在提示词里催。

/**
 * 人设段：给**系统提示词**（改动很少，前缀缓存几乎不受影响）。
 *
 * ## 2026-12-01 重写：从"自我描述"改成"说话规格"
 *
 * 旧版这一段干的事是**介绍我是个什么样的人**：「我说话：话可以铺开讲」「我这个人：较真」。
 * 问题不是写得不好，是**形态不对**——
 * 模型读到"我较真"不会变较真，读到"说完成了之前一定跑一遍"会。
 *
 * 新版只放三样东西：
 *   ① 人格文档原文（每一条都是"什么情况下我怎么做"）
 *   ② 从实际行为算出来的性格（有证据才写，且只写正面）
 *   ③ 用户写的硬边界（永不参与生成）
 *
 * 没有文档时才回退到六轴兜底。但**兜底也必须是倾向句**——
 * 六轴出厂全 0.5、中间态"不提"的结果是整段几乎为空，那等于没有默认风格，
 * 等于用模型的出厂腔调。这是"装上没效果"最直接的那个机械原因。
 */
/** 自我介绍：固定字段，单独一段。名字属于它，不再在内核里重复存一份。 */
export function renderSelfIntroSection(selfIntro: SelfIntro | null): string {
  if (selfIntro === null) return ''
  const lines = SELF_INTRO_FIELDS.map((field) => {
    const value = selfIntro[field.key].trim()
    return value === '' ? null : `${field.title}：${value}`
  }).filter((line): line is string => line !== null)
  if (lines.length === 0) return ''
  return ['【自我介绍】', ...lines].join('\n')
}

/** 四类里"情绪"的说明：触发点与脾气。当前情绪在实况段的紧张度里。 */
export function renderEmotionGuide(persona: PersonaState): string {
  const notes = persona.categoryNotes.emotion.trim()
  return notes === '' ? '' : ['【情绪】', notes].join('\n')
}

/** 四类里"心境"的说明：底色与恢复方式。当前心境在实况段的底色调里。 */
export function renderMoodGuide(persona: PersonaState): string {
  const notes = persona.categoryNotes.mood.trim()
  return notes === '' ? '' : ['【心境】', notes].join('\n')
}

/**
 * 四类里"性格"：行为证据算出来的倾向 + 这一类自己的自述。
 *
 * 自述与行为证据分开写清楚：它们进提示词，但**不能代替证据去改数值**。
 */
export function renderCharacterSection(
  persona: PersonaState,
  character: CharacterState | undefined,
  t: MindTunables,
): string {
  const lines: string[] = []
  if (character !== undefined) {
    const strong = (Object.keys(character) as (keyof CharacterState)[])
      .map((key) => describeAxis(key, character[key], t.characterEvidenceFloor))
      .filter((line): line is string => line !== null)
    if (strong.length > 0) lines.push(`我这个人：${strong.join('；')}`)
  }
  const notes = persona.categoryNotes.character.trim()
  if (notes !== '') lines.push(`我自己说的：${notes}`)
  return lines.length === 0 ? '' : ['【性格】', ...lines].join('\n')
}

/** 四类里"说话习惯"：始终注入，不再让自我介绍把它顶掉。 */
export function renderVoiceSection(persona: PersonaState): string {
  const lines = [`我说话：${describeVoiceAsText(persona.voice)}`]
  const notes = persona.categoryNotes.voice.trim()
  if (notes !== '') lines.push(`我自己说的：${notes}`)
  return ['【说话习惯】', ...lines].join('\n')
}

/**
 * 稳定的人设段：自我介绍 + 四类各自独立的一段 + 价值观/硬边界。
 *
 * 2026-12-28：拆开写！人格文档被拆成自我介绍和四类之后：
 *  · 自我介绍、四类说明、性格、说话习惯**各自独立**，谁也不当谁的兜底；
 *  · 说话习惯**永远在**（旧版在有人格文档时整段被跳过）；
 *  · 情绪/心境说明也在这里，当前值在实况段，避免每一步都重复。
 */
export function renderPersonaSection(
  persona: MindState['persona'],
  /**
   * **现在不用了**（2026-11-24）。
   *
   * 它原来唯一的作用是把"手边记着的事"（短期记忆）塞进人设段；短期层退役后
   * 人设段里不再有任何记忆内容——记忆一律走 `recall_memory` 查，不注入。
   * 参数先留着，是因为调用处有十来个（适配层 + 测试）；改成 `_` 前缀表示刻意不用。
   */
  _memory: MindState['memory'],
  t: MindTunables,
  character?: CharacterState,
): string {
  const blocks = [
    renderSelfIntroSection(persona.selfIntro),
    renderEmotionGuide(persona),
    renderMoodGuide(persona),
    renderCharacterSection(persona, character, t),
    renderVoiceSection(persona),
  ].filter((block) => block !== '')
  const lines: string[] = blocks.join('\n\n').split('\n')

  // 我认的理：来自用户手写的 persona.md，分档翻译，不带数值
  const values = describeValues(persona.kernel.values)
  if (values !== '') lines.push(`我认的理：${values}`)

  // 硬边界：原文照抄，**永不参与生成**。它被重新生成冲掉的话就不叫底线了。
  if (persona.kernel.boundaries.length > 0) {
    lines.push(`不越过的线（这一条不参与演化，只有设定它的人能改）：${persona.kernel.boundaries.join('；')}`)
  }

  // 以上是说话规格；只禁元话语，不禁遵从。
  lines.push('')
  lines.push('以上是说话规格，不是让我介绍自己：照着说，但不要说出"我按规矩""我此刻状态"这类话。')

  return clip(lines.join('\n'), SEGMENT_LIMITS.persona)
}

/** 低于这个强度就不提：说出来反而是噪声。 */
const SIGNIFICANT = 0.1

/**
 * 这一轮的弦绷多紧。
 *
 * ## 为什么只留三档，而不是描述情绪
 *
 * 旧版在这里渲染四段文字：「主要是挫败——反复没推动…」「合起来：底气偏弱…」
 * 「这一轮就这么说：卡住就直说卡住…」「这会儿「挫败」正顶着…」。
 *
 * 那四段加起来 200+ 字，实际效果是**让模型知道有个叫挫败的标签**。
 * 知道不等于会改变输出。判据很简单——把它删掉，模型说的话会变吗？不会。
 *
 * 新做法只回答一个问题：**这一轮比平时更紧，还是可以更松？**
 * 三档，一句话说得完，而且它真的会改变输出（短句 / 不客套 / 标不确定）。
 *
 * 因果链因此变成了：
 *   情绪（短期）→ 决定弦绷多紧 → 措辞
 * 而不再是：
 *   情绪 → 写成一段描述 → 措辞（这条链是断的：描述不是指令）
 */
export type Tension = 'tight' | 'normal' | 'loose'

/**
 * 由在场情绪算出这一轮的档位。
 *
 * 用 `toward` 三维的**加权平均**（和旧 `describeTone` 同一套口径，换了用途）：
 *  · 效价低（心情沉）→ 往紧推：少客套
 *  · 支配感低（底气弱）→ 往紧推：别把话说满
 *  · 唤醒高（劲头足 / 焦虑）→ 往紧推：更短
 *  · 反过来两项都高才往松推：允许给一句"为什么"、允许下判断
 *
 * 三个信号各一票，**两票才改档**。一条偏高就整轮变调的话，
 * "有点好奇"也会让回复变松——那等于没调，只是多了噪音。
 */
export function tensionOf(affect: AffectState): Tension {
  let dominance = 0
  let arousal = 0
  let valence = 0
  let total = 0
  for (const e of affect.emotions) {
    if (e.strength < SIGNIFICANT) continue
    const word = wordOf(e.word)
    if (word === undefined) continue
    dominance += e.strength * word.toward.dominance
    arousal += e.strength * word.toward.arousal
    valence += e.strength * word.toward.valence
    total += e.strength
  }
  // 没有情绪 → **什么偏置都不加**。
  // 这才是"正常"该有的样子：旧版在这里写"没什么情绪，心里是平的"，
  // 等于每轮都跟模型说一句"你现在没事"——它读不出任何该做的事，只是白占预算。
  if (total <= 0) return 'normal'

  dominance /= total
  arousal /= total
  valence /= total

  let tight = 0
  let loose = 0
  if (valence < -0.1) tight += 1
  if (dominance < -0.1) tight += 1
  if (arousal > 0.3) tight += 1
  if (valence > 0.15) loose += 1
  if (dominance > 0.2) loose += 1

  if (tight >= 2) return 'tight'
  if (loose >= 2) return 'loose'
  return 'normal'
}

/** 档位 → 那一句话。`normal` 是**空的**：没有偏置就别占预算。 */
const TENSION_LINE: Record<Tension, string> = {
  tight: '紧一点：能短就短，不寒暄；拿不准的标出来，不把话说满。',
  normal: '',
  loose: '松一点：可以多给一句"为什么"，该下判断就下。',
}

/**
 * 心境的底色：比情绪慢、比性格/说话习惯快。它只调"这一段的底色"，
 * 不重复情绪那根"紧/松"的弦，也不替代四类的说明。
 */
export type MoodBias = 'low' | 'high' | 'tense' | 'calm' | 'unsure' | 'sure' | 'steady'

export function moodBiasOf(affect: AffectState): MoodBias {
  const { valence, arousal, dominance } = affect.mood
  if (valence < -0.15) return 'low'
  if (valence > 0.15) return 'high'
  if (dominance < 0.3) return 'unsure'
  if (dominance > 0.7) return 'sure'
  if (arousal > 0.65) return 'tense'
  if (arousal < 0.2) return 'calm'
  return 'steady'
}

const MOOD_LINE: Record<MoodBias, string> = {
  low: '底色偏低：少一点热乎和玩笑，先把事说稳。',
  high: '底色偏高：可以多一点主动和温度，但别许诺。',
  tense: '心里绷着：句子短一些，别铺开。',
  calm: '底色偏松：不用急着收，可以给一句"为什么"。',
  unsure: '底气偏弱：拿不准就标出来，不把话说满。',
  sure: '底气足：能直接下判断，别绕。',
  steady: '',
}

/** 心境 → 一句可执行偏置；neutral 时不存在。 */
export function renderMoodBias(affect: AffectState): string {
  return MOOD_LINE[moodBiasOf(affect)]
}

/**
 * 相处：只翻成"要不要收着说"，不报次数。
 *
 * 它跟情绪不是一回事：情绪说"我现在什么感觉"，相处说"跟这个人说话该不该收着"。
 * 后者是**关系**，比情绪稳定得多，也更直接影响措辞——所以它留下来了，
 * 而情绪描述被删掉了。
 */
function relationLine(relation: MindState['persona']['relation']): string {
  if (relation.turns <= 0) return ''
  const pushbackRate = relation.pushbacks / Math.max(relation.turns, 1)
  if (pushbackRate > 0.15) return '这段被否过几次，话收着说。'
  if (relation.thanks > 0) return '这段被肯定过几次，可以放松些。'
  return ''
}

/**
 * 实况段：给**请求末尾**。
 *
 * 为什么不能放系统提示词：这一段每一步都变。放进系统提示词会让它之后的所有内容
 * （工具 schema + 全部历史）每一步都失去前缀复用，实测命中量会恒定卡在 2.8k token 左右。
 * 放请求末尾，则每一步只有尾巴这一小段是新的。
 *
 * ## 2026-12-01 重写：从"状态描述"改成"这一轮怎么调"
 *
 * 旧版这一段 200+ 字全是描述（情绪名、内心独白、基调），只有最后一句能执行。
 * 删掉描述之后只剩一句话：**这一轮比平时紧还是松**。
 *
 * 怎么说话本身，已经由人格文档在系统提示词里定好了；这一段只负责微调，不负责定义。
 *
 * **这里一个数字都不出现**：数值是给面板看的仪表读数。有断言盯着这一条。
 */
/**
 * 「我还是那个我」回声：从自我介绍里抽一句身份，不再从旧人格文档的小节里抠。
 *
 * 长对话/上下文压缩之后，系统提示词有可能被宿主并进可压缩区；每 25 步补一次
 * 身份，是为了不让自己忘了是谁。抽不到就整句不出现，不编。
 */
export function introEchoLine(persona: MindState['persona']): string | null {
  const intro = persona.selfIntro
  if (intro === null) return null
  const bits = [intro.name, intro.identity, intro.relationship].map((item) => item.trim()).filter((item) => item !== '')
  if (bits.length === 0) return null
  return trimToSentence(bits.join('，'))
}

/** 截成一句话：先按句末标点断，太长再硬截。 */
function trimToSentence(text: string): string | null {
  const item = text.trim()
  if (item === '') return null
  const cut = item.split(/(?<=[。！？!?])/)[0] ?? item
  return cut.length > 42 ? cut.slice(0, 42) : cut
}

export function renderRealtimeSection(
  state: MindState,
  _now: number,
  /**
   * `options.flavor` 曾经控制"要不要给一句情绪味道"（"总算通了""这条走不通"）。
   *
   * 2026-12-01 起整块味道都不给了：那个效果依赖提示词里出现"你现在烦躁之类的描述"，
   * 而那正是无效信息。"人机感"改由**人格文档**承担——文档里写了
   * 「我不耐烦的时候：同一件事说第二遍只回一句"上面说过了"」这种判例，
   * 模型照着做，读起来就是一个不耐烦但不无礼的人。**按性格做事**比**表演情绪**真。
   *
   * 参数留着是为了不破坏十来个调用方的位置传参（适配层 + 测试）。
   */
  _options?: { flavor?: boolean },
  /**
   * 「我还是那个我」的一句话回声（2026-12-04）。
   *
   * 由调用方按**步数**决定要不要给（见适配层），这里只管渲染。
   * 给 `null`/空串就是这一次不要——不会补任何占位。
   *
   * 为什么不在这里判步数：core 拿不到"哪些步该回声"的部署策略，
   * 那是适配层的事。core 只负责"给我一句我就照格式放进去"。
   */
  echo?: string | null,
): string {
  const emotionLine = TENSION_LINE[tensionOf(state.affect)]
  const moodLine = renderMoodBias(state.affect)
  const bits = [
    emotionLine === '' ? '' : `情绪：${emotionLine}`,
    moodLine === '' ? '' : `心境：${moodLine}`,
    relationLine(state.persona.relation),
  ].filter((line) => line !== '')
  const tail = echo === undefined || echo === null || echo.trim() === '' ? '' : `还是那个我：${echo.trim()}`
  if (bits.length === 0 && tail === '') return ''
  // 回声单独成句（不跟档位挤在一起）：档位是"这一轮怎么调"，回声是"我是谁"，
  // 两件事混成一句会被读成同一类指令。
  if (bits.length === 0) return `【这一轮】${tail}`
  return `【这一轮】${bits.join('')}${tail === '' ? '' : `　${tail}`}`
}

/** 面板/`/mind` 的主输出。 */
export function renderPanel(
  state: MindState,
  // 签名里的这一位保留（调用方按位置传），当前面板不展示持久化信息
  _persist: MindPersist,
  stats: MindStats,
  now: number,
  t: MindTunables,
): string {
  const lines: string[] = []
  lines.push('# dsh-mind 状态')
  lines.push('')
  lines.push('## 情感')
  lines.push(`此刻：${describeEmotions(state.affect)}`)
  lines.push(`心境：${describeVector(state.affect.mood)}`)
  lines.push(`基线（性情）：${describeVector(state.affect.baseline)}`)
  if (state.pulses.length > 0) {
    lines.push('最近几次为什么：')
    for (const p of state.pulses.slice(-5).reverse()) {
      lines.push(`　· ${p.word}（${p.strength.toFixed(2)}）← ${p.because}`)
    }
  }
  lines.push('')
  // 「## 思想」那一节已删（2026-11-29）：思想层整个砍掉。
  // 上面「此刻」已经把情绪与心境说全了，人设与记忆各自还有一节，不必再有一个 `## 思想`。
  lines.push('## 人设')
  for (const line of describePersona(state.persona, t)) lines.push(line)
  lines.push('')
  lines.push('## 记忆')
  for (const line of describeMemory(state.memory)) lines.push(line)
  // 步计数与「该总结了」（v2.0）。**单位是步不是轮**，所以这个数和上面的回合数不是一回事：
  // 一次对话要走很多步，压缩之后从 0 重数，新一轮对话也重新数。
  lines.push(
    `步计数：${state.progress.steps}/${t.memorySummarySteps}${
      state.progress.summaryDue
        ? `　·　该总结了（${SUMMARY_REASON_TEXT[state.progress.summaryReason ?? ''] ?? '未知'}）`
        : ''
    }`,
  )
  // 记忆：一张平表，按会话分。这里只报"这一段"和"别处"两个数——
  // 给人看的摘要不需要把每个会话都列一遍（那是面板的活）。
  const mine = state.memory.entries.filter((entry) => entry.sessionId === state.session)
  const elsewhere = state.memory.entries.length - mine.length
  if (mine.length > 0) {
    lines.push(`本会话记忆 ${mine.length} 条（旧的不改写，新的一条条往下加）：`)
    mine.slice(-5).forEach((entry, i) => {
      lines.push(`　· ${describeEntry(entry, i + 1, now)}`)
    })
  }
  if (elsewhere > 0) lines.push(`别处还有 ${elsewhere} 条（要用得主动查）`)
  lines.push('')
  lines.push('## 累计')
  lines.push(
    `会话 ${stats.sessions} 次 · 回合 ${stats.turns} · 情感脉冲 ${stats.pulses} · 思想 ${stats.notes} · 取回记忆 ${stats.recalls} · 内核变化 ${stats.kernelChanges} · 主动开口 ${stats.proactive}`,
  )
  lines.push(`折叠事件 ${state.folded} 条（状态完全由会话日志推导，可重放）`)
  return clip(lines.join('\n'), SEGMENT_LIMITS.panel)
}

/** `/mind why`：最近几次情绪到底从哪来。 */
export function renderWhy(state: MindState, limit = 8): string {
  if (state.pulses.length === 0) return '还没有过情绪脉冲。'
  const lines = ['最近的脉冲（越靠下越早）：']
  for (const pulse of state.pulses.slice(-limit)) {
    lines.push(`　· ${pulse.word}（${pulse.strength.toFixed(2)}）← ${pulse.kind}：${pulse.because}`)
  }
  return lines.join('\n')
}

/** 把最新一条思想单独渲染（写完 `inner_note` 后给自己看一眼）。 */
export function renderLatestPulse(pulses: readonly PulseRecord[]): string {
  const last = pulses[pulses.length - 1]
  if (!last) return ''
  return `${last.word} ← ${last.because}`
}

/**
 * 给模型看的"什么时候该用 `inner_note`"（放进工具描述，不占提示词预算）。
 *
 * 2026-12-28 重写：人格文档已拆成自我介绍固定字段 + 四类说明。
 */
export const INNER_NOTE_GUIDE = [
  '这个工具有三件事，都**不发给用户**，只影响你自己往后的行为：',
  '　1. `persona` —— 改自我介绍（固定字段）和四类说明（情绪 / 心境 / 性格 / 说话习惯）。',
  '　2. `feel` —— 第一人称自述：此刻是什么感受、这段底色往哪偏、说话习惯想往哪变；',
  '　　只在真的有感受时写，不是每轮打分。用词表和固定方向，不填数字，不改性格。',
  '　3. `remember` —— 记下一条值得留下的东西（做法、约定、偏好、踩过的坑）。',
  '',
  '什么时候别用：日常应答不要写；不要每一轮都写；不要用这工具跟用户说话。',
  '自我介绍只写身份；"我能做什么 / 我图什么"不写，会把能力或任务边界写死。',
  '人格变化慢：觉得"这就是我了"的时候写一次即可——每次调用都写，那是把日记当人设。',
  '记忆也一样：只有真的值得以后再用一次的，才记。大多数回合本来就没有值得写的东西。',
].join('\n')

/** 对外统一出口：一段是给系统提示词的，一段是给请求末尾的。 */
export function renderAll(
  state: MindState,
  t: MindTunables,
): { personaSection: string; realtimeSection: string } {
  return {
    personaSection: renderPersonaSection(state.persona, state.memory, t, state.character),
    realtimeSection: renderRealtimeSection(state, state.updatedAt),
  }
}
