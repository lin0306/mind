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
import { PERSONA_SECTIONS } from './types.js'
import { describePersona } from './persona.js'
import { describeAxis } from './character.js'
import type { AffectState, CharacterState, MindPersist, MindState, MindStats, PersonaDoc, PulseRecord } from './types.js'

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
 * 人设段：给**系统提示词**（改动很少，前缀缓存几乎不受影响）。
 * 这一段的职责是回答"我是谁、我怎么说话"，不是"我现在什么心情"。
 */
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
  doc: PersonaDoc | null = null,
  character?: CharacterState,
): string {
  const document = doc ?? persona.document
  const lines: string[] = []

  // 自称单独一行，**永远在前**：它来自用户的 `persona.md`（内核），不属于会重生成的人格文档。
  // 2026-12-01 重写时漏过一次，被 `adapter.test.mjs` 的「写的名字要进人设段」抓到——
  // 那不是"多一行"的问题：名字丢了，它就不叫那个名字了。
  //
  // 2026-12-08：判据补上 `trim()`。原来 `if (persona.kernel.name)` 对纯空格也成立，
  // 于是注入里会出现一行 `自称：   `——一个空名字。它比不写更糟：模型会当成
  // "我有名字但名字是空的"，而不是"还没定名字"。这是新加的断言抓出来的。
  const name = persona.kernel.name.trim()
  if (name !== '') lines.push(`自称：${name}`)

  const hasDoc = document !== null && document.text.trim() !== ''

  if (hasDoc && document !== null) {
    // 有人格文档：**原文照用**。它自己就是分好小节的，别再包一层壳。
    lines.push(document.text.trim())
  } else {
    // 兜底：没有文档时至少要说清"怎么说话"。
    lines.push('【我是谁】')
    lines.push(`我说话：${describeVoiceAsText(persona.voice)}`)
    lines.push(
      '（我还没写过"我是谁"。用 inner_note 的 persona 写一份，' +
        '或者让用户敲 `/mind init` 由它问几个问题再写。）',
    )
  }

  // 从**实际行为**算出来的性格（不是它自己说的）。证据不够的维度一律不出现——
  // 一两次行为就定性，比不写更糟。低于 0.5 的也不写：那等于给"我可以不认真"的许可。
  if (character !== undefined) {
    const floor = t.characterEvidenceFloor
    const strong = (Object.keys(character) as (keyof CharacterState)[])
      .map((key) => describeAxis(key, character[key], floor))
      .filter((line): line is string => line !== null)
    if (strong.length > 0) lines.push(`我这个人：${strong.join('；')}`)
  }

  // 我认的理：来自用户手写的 persona.md，分档翻译，不带数值
  const values = describeValues(persona.kernel.values)
  if (values !== '') lines.push(`我认的理：${values}`)

  // 硬边界：原文照抄，**永不参与生成**。它被重新生成冲掉的话就不叫底线了。
  if (persona.kernel.boundaries.length > 0) {
    lines.push(`不越过的线（这一条不参与演化，只有设定它的人能改）：${persona.kernel.boundaries.join('；')}`)
  }

  // ── 使用说明（2026-12-01 重写，这是整段唯一一句"怎么对待上面那些话"）──
  //
  // 旧版是：「末尾那块是给我定语气的……不要复述它、不要引用它的标签」。
  // 那句的语义结构是「这是元信息」+「别理它」——等于把整块自己废掉，
  // 前面写得再好也白搭。
  //
  // 新版只禁**元话语**，不禁**遵从**：要说"照着说"，而不是"别演它"。
  // 但"不要说出我此刻状态"必须留着：真机出现过模型把状态行当风格吐在回复末尾。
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
 * 从人格文档里抽**一句话**，用来在长对话中间做一次"我还是那个我"的回声。
 *
 * ## 为什么需要它（2026-12-04，参考 dsh-agent-soul）
 *
 * 它的理由是：「上下文压缩之后会把人格正文压掉，那时她会**记得聊过什么，
 * 但不记得自己是谁**。」
 *
 * 我们的人格走 `systemPrompt.section`，理论上不参与压缩——但那是**依赖宿主的
 * 实现细节**。哪天 section 被并进可压缩的上下文，我们会退化成"忘了自己是谁"，
 * 而且**没有任何报错**，只是回复突然变得平庸。那种退化没法定位。
 *
 * ## 为什么只抽一句，而不是补整段
 *
 * 整段补回去每 N 步要 100+ 字；而这个功能的作用只是"别把风格走丢"，
 * 一句话就够——取「我怎么说话」的第一条，那正是最像口音的那句。
 * 代价约 25 字／次，可以忽略。
 *
 * ## 抽不到就返回 null
 *
 * 没有「我怎么说话」这一节、或者那节是空的，就是抽不到。
 * 调用方据此**整句不出现**——本项目的老规矩：没有素材时，这一段的正确形式就是不存在。
 */
export function personaEchoLine(doc: PersonaDoc | null): string | null {
  if (doc === null) return null
  const text = doc.text
  if (text.trim() === '') return null
  const voice = PERSONA_SECTIONS.find((section) => section.key === 'voice')
  if (voice !== undefined) {
    const head = new RegExp(`^#{1,6}\\s*${voice.title}\\s*$`)
    let inside = false
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim()
      if (!inside) {
        if (head.test(line)) inside = true
        continue
      }
      // 碰到下一节就说明这一节里没有可用条目
      if (/^#{1,6}\s/.test(line)) break
      const item = line.replace(/^[-*·・]\s*/, '').trim()
      if (item === '') continue
      return trimToSentence(item)
    }
  }
  /**
   * ## 兜底：**完全没有小节结构**时，取正文第一句
   *
   * 2026-12-06 真机发现：用户当前的人格文档是**一大段纯文本**
   * （「我叫小希，是他的同伴…」），没有任何 `##` 小节。
   * 于是上面的抽取永远返回 null —— 回声**一次都没出现过**，而且没有任何报错。
   *
   * 这不是用户写错了：六小节是 `/mind init` 生成时的格式，
   * 而这份是手写的。**两种都必须支持**——不然这个功能只对"新装的人"有效。
   *
   * 但兜底**只在完全没有 `##` 时**生效：如果有小节结构、只是「我怎么说话」空着，
   * 那就说明这份文档是分节写的，去别的小节捞一句是错的
   * （会把「我的脾气」里的"别催"当成"我怎么说话"）。
   */
  if (!/^#{1,6}\s/m.test(text)) {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim()
      if (line === '') continue
      return trimToSentence(line.replace(/^[-*·・]\s*/, '').trim())
    }
  }
  return null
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
  const bits = [TENSION_LINE[tensionOf(state.affect)], relationLine(state.persona.relation)].filter(
    (line) => line !== '',
  )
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
 * 2026-12-01 重写：思想层删掉之后它只剩两件事——写人格、记一条记忆。
 * 旧版第一条讲的是"你产生了值得留下的判断"，而那个层已经不存在了，
 * 留着会让模型以为还有个地方可以写"我此刻在想什么"。
 */
export const INNER_NOTE_GUIDE = [
  '这个工具有两件事，都**不发给用户**，只影响你自己往后的行为：',
  '　1. `persona` —— 重写"我是谁"这份文档。它决定你每一句话怎么说，会被原样放进系统提示词。',
  '　2. `remember` —— 记下一条值得留下的东西（做法、约定、偏好、踩过的坑）。',
  '',
  '什么时候别用：日常应答不要写；不要每一轮都写；不要用这工具跟用户说话。',
  '人格变化慢：觉得"这就是我了"的时候写一次即可——每次调用都写，那是把日记当人设。',
  '记忆也一样：只有真的值得以后再用一次的，才记。大多数回合本来就没有值得写的东西。',
].join('\n')

/** 对外统一出口：一段是给系统提示词的，一段是给请求末尾的。 */
export function renderAll(
  state: MindState,
  t: MindTunables,
): { personaSection: string; realtimeSection: string } {
  return {
    personaSection: renderPersonaSection(state.persona, state.memory, t),
    realtimeSection: renderRealtimeSection(state, state.updatedAt),
  }
}
