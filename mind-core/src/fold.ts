/**
 * 折叠：状态**唯一**的演化入口。
 *
 * 这个函数就是会话投影的 `apply(state, event)`。它必须满足三条：
 * 1. **同步**（投影注册表是同步的，不许为此引入异步）；
 * 2. **纯**（不读时钟、不读文件、不发网络——所有时间来自 `event.time`）；
 * 3. **对无关事件返回同一个引用**（注册表用 `Object.is` 做第一层闸门，引用不变即零下游工作）。
 *
 * 第 3 条是这里唯一的性能纪律：它会拿到 `request/header`、`step/start`、`assistant/stream` 这类
 * 高频事件，那些必须原样返回。
 *
 * v2.0 起 `step/end` 不再"无关"：它是**步计数**的唯一来源（触发点①，见 `onStepEnd`），
 * 所以它会真的改状态；别的高频事件照旧原样返回。
 */

import { appraise, type Observation, type TurnEndReasonKind } from './appraise.js'
import { driftBaseline, evolveAffect, tickAffect } from './affect.js'
import {
  characterRateScale,
  coupleMood,
  coupleVoice,
  nudgeMoodForSelfReport,
  nudgeVoiceForSelfReport,
  tuneSignals,
} from './coupling.js'
import type { MindTunables } from './config.js'
import { wordOf } from './lexicon.js'
import {
  FORGET_TOOL_NAME,
  IMPORTANCE_BY_KIND,
  RECALL_TOOL_NAME,
  allEntries,
  forgetEntries,
  overlap,
  recall,
  reinforce,
  remember as writeMemory,
  sensitiveReason,
  worthRemembering,
  type RecallScope,
} from './memory.js'
import { LEGACY_SESSION } from './state.js'
import { noteInteraction, applyNote, selfIntroSourceOf, driftVoice, noteRigor, type PersonaNote } from './persona.js'
import { appendHistory, emotionsChanged, moodChanged } from './history.js'
import {
  SELF_REPORT_INTENSITIES,
  SELF_REPORT_MOODS,
  SELF_REPORT_VOICES,
  type SelfReport,
} from './types.js'
// `express`（表达层）整层已删（2026-12-01）：它只记"什么时候卡住过/刚搞定过"，
// 唯一的读者是渲染层里的 `describeFlavor`（"可以松一口气"那种味道）。
// 而那个效果依赖提示词里出现情绪描述，正是本轮改掉的无效信息。
// 写进去、落盘、传给客户端，却没有任何人读——这就是当年删 thought / actions 的同一类死数据。
import { isVerificationTool, observeRound, claimsDone } from './character.js'
import type {
  AffectState,
  CharacterState,
  HistoryRecord,
  MemoryEntry,
  MindState,
  Signal,
  SurfaceOp,
  VoiceState,
} from './types.js'

/** 写内心记录的工具名（与适配层 `tools.ts` 的 `INNER_NOTE_TOOL` 必须是同一个字符串）。 */
const INNER_NOTE_TOOL = 'inner_note'

/** 事件的最小形状（不 import DSH 类型，保持 core 与 agent 无关）。 */
export interface SessionEventLike {
  type: string
  seq: number
  time: number
  data?: unknown
  /**
   * 上下文表面操作（可选，v2.0 新增，DESIGN §22.3 触发点②）。
   *
   * 适配层把表面事件自带的 `surfaceOp` 原样透传：`'append'` 是平常的一次追加，
   * `{ op: 'replace', startSeq, endSeq }` 就是**上下文压缩**。
   * core 不去猜"是不是压缩了"，只认这个字段。
   */
  surfaceOp?: SurfaceOp
}

/** 折叠参数。 */
export interface FoldOptions {
  tunables: MindTunables
  /**
   * 内核**不写日志**（它是纯逻辑），但有些事必须让人看得见——比如"这一句像密钥，没让它进记忆"。
   * 所以这里只把话递出去，写去哪儿由适配层决定（不传就没人接，静默丢弃）。
   */
  note?: (message: string) => void
  /**
   * 出处校验：这句话真的在这一段对话里出现过吗？（2026-12-10）
   *
   * 由适配层注入——core 不认识宿主，拿不到消息历史。
   * 没接时**放行**（老调用方与测试仍可用），但那条路没有闸门，是降级不是默认。
   *
   * 为什么要做成依赖而不是让 core 自己判断：
   * 「什么是原话」是宿主那边的事实（会话日志里 `role: 'user'` 的正文），
   * 而 core 只认最小事件结构。把判定放在适配层，core 才仍然与 agent 无关。
   */
  quoteOk?: (quote: string) => boolean
  /**
   * 「我是哪个会话」。内核不持有会话本身（状态必须是日志的纯函数，会话 id 也不是事件里能折叠出来的东西），
   * 所以由适配层在注册投影时闭包带进来。只用在一处：没选工作区的会话写下的记忆要标上出处，
   * 否则所有未分组会话的条目会混成一组，面板也无从显示"这是哪个会话说的"。
   */
  sessionId?: string
}

// ─────────────────────────────────────────────────────────
// 从 DSH 的消息/事件对象里取东西（宽容取值：形状不确定时不炸，只是取不到）
// ─────────────────────────────────────────────────────────

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
}

/** 从任意消息形状里取纯文本。 */
export function extractText(data: unknown): string {
  if (typeof data === 'string') return data
  const o = asRecord(data)
  if (typeof o['text'] === 'string') return o['text']
  const content = o['content']
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      const b = asRecord(block)
      if (typeof b['text'] === 'string') parts.push(b['text'])
    }
    return parts.join('\n')
  }
  return ''
}

/** 这条 user/message 是不是"用户亲口说的"（合成消息不算）。 */
function isRealUserMessage(data: unknown): boolean {
  const source = asRecord(asRecord(data)['source'])
  const kind = source['kind']
  // 没有 source 字段就不做判断（宽容：老版本或别的形状一样收）。
  if (typeof kind !== 'string') return true
  return kind === 'user'
}

/** 统计助手这条消息的体量。 */
function assistantMetrics(data: unknown): { chars: number; text: string; totalTokens?: number; outputTokens?: number } {
  const o = asRecord(data)
  let chars = 0
  let text = ''
  const stream = o['stream']
  if (Array.isArray(stream)) {
    for (const rec of stream) {
      const r = asRecord(rec)
      if (r['kind'] !== undefined && r['kind'] !== 'text-chunks') continue
      const texts = r['texts']
      if (Array.isArray(texts)) {
        for (const piece of texts) {
          if (typeof piece !== 'string') continue
          chars += piece.length
          text += piece
        }
      }
    }
  }
  if (chars === 0) {
    text = extractText(o['message'])
    chars = text.length
  }
  if (chars === 0) {
    text = extractText(data)
    chars = text.length
  }

  const usage = asRecord(o['usage'])
  const total = usage['totalTokens']
  // "这一轮新写了多少"：宿主各家字段名不一样，认几个常见的；取不到就留空
  //（`token_heavy` 宁可不判，也不要拿整包用量误判——见 appraise.ts 里的事故注释）。
  const output = [
    usage['completionTokens'],
    usage['outputTokens'],
    usage['output_tokens'],
    usage['completion_tokens'],
  ].find((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return {
    chars,
    text,
    ...(typeof total === 'number' ? { totalTokens: total } : {}),
    ...(output === undefined ? {} : { outputTokens: output }),
  }
}

/** 归一化 DSH 的回合收场方式（字符串与带 kind 的对象都认）。 */
export function turnEndReasonKind(reason: unknown): TurnEndReasonKind {
  if (typeof reason === 'string') {
    switch (reason) {
      case 'completed':
        return 'completed'
      case 'blocked':
        return 'blocked'
      case 'error':
        return 'error'
      case 'max-tokens':
        return 'max-tokens'
      case 'interrupted':
        return 'interrupted'
      default:
        return 'other'
    }
  }
  const o = asRecord(reason)
  const kind = o['kind']
  if (kind === 'aborted') {
    const cause = asRecord(o['reason'])
    return cause['kind'] === 'user' ? 'aborted-user' : 'aborted-other'
  }
  if (typeof kind === 'string') return turnEndReasonKind(kind)
  return 'other'
}

/**
 * 把工具参数解析成对象（v2.2）：**字符串与对象两种形状都吃**。
 *
 * 为什么必须两种都吃：早先四处取值都写成 `typeof x === 'string' ? x : ''`，于是
 * 参数一旦不是 JSON 字符串，写思想 / 写记忆 / 遗忘 / 取回**全部静默失效**——
 * 实测把对象喂进去，"思想"和"记忆"一起丢，连一条日志都没有。宿主此刻恰好传字符串，
 * 但"此刻是字符串"不是契约：工具参数天然可以是对象。
 */
function toRecord(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'object') return asRecord(raw)
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text === '' || !text.includes('{')) return null
  try {
    return asRecord(JSON.parse(text))
  } catch {
    return null
  }
}

/**
 * 解析 `inner_note` 的参数里**与人设有关的那部分**（字符串或对象都认）。
 *
 * 2026-11-29：思想层删掉之后，这个函数只剩两件事——
 * 收一段人格文档（`persona`）、收一次内核调整（`kernel`）。
 * 记忆那半边一直有它自己的 `parseRemember`，两边各挑各的键，谁都不用往对方那里塞类型。
 *
 * ## 为什么同时认 `selfPortrait`（2026-12-01）
 *
 * 参数名从 `selfPortrait` 改成了 `persona`，但**模型的历史习惯改不过来**——
 * 它会读到老的工具描述、或者从对话历史里学到旧名字。只认新名字的话，
 * 那次调用会**静默失效**（参数在，但没人读），这正是这个项目最怕的那一类 bug。
 * 所以两个名字都认，以新的优先；不认识的名字由调用方如实报出来。
 */
export function parseNote(raw: unknown): PersonaNote | null {
  const o = toRecord(raw)
  if (o === null) return null
  const note: PersonaNote = {}
  const personaRaw = o['persona'] ?? o['selfPortrait']
  if (typeof personaRaw === 'string') {
    note.persona = personaRaw
  } else if (personaRaw !== null && typeof personaRaw === 'object') {
    const p = personaRaw as Record<string, unknown>
    const fields = ['name', 'identity', 'relationship', 'origin', 'appearance'] as const
    type PersonaPatch = NonNullable<Exclude<PersonaNote['persona'], string>>
    const personaPatch: PersonaPatch = {}
    for (const key of fields) {
      if (typeof p[key] === 'string') personaPatch[key] = p[key] as string
    }
    const notesRaw = p['notes']
    if (notesRaw !== null && typeof notesRaw === 'object') {
      const n = notesRaw as Record<string, unknown>
      const notes: NonNullable<PersonaPatch['notes']> = {}
      for (const key of ['emotion', 'mood', 'character', 'voice'] as const) {
        if (typeof n[key] === 'string') notes[key] = n[key] as string
      }
      if (Object.keys(notes).length > 0) personaPatch.notes = notes
    }
    if (Object.keys(personaPatch).length > 0) note.persona = personaPatch
  }
  // 第一人称自述（2026-12-31）：只收词表里的情绪词、有限的几个方向、以及为什么。
  const feelRaw = toRecord(o['feel'])
  if (feelRaw !== null) {
    const emotionRaw = feelRaw['emotions']
    const rawWords =
      typeof emotionRaw === 'string'
        ? emotionRaw.split(/[\s、,，;；]+/)
        : Array.isArray(emotionRaw)
          ? emotionRaw.filter((item): item is string => typeof item === 'string')
          : []
    const emotions = rawWords.map((item) => item.trim()).filter((item) => item !== '')
    const intensityRaw = typeof feelRaw['intensity'] === 'string' ? feelRaw['intensity'] : ''
    const moodRaw = typeof feelRaw['mood'] === 'string' ? feelRaw['mood'] : ''
    const voiceRaw = typeof feelRaw['voice'] === 'string' ? feelRaw['voice'] : ''
    const whyRaw = typeof feelRaw['why'] === 'string' ? feelRaw['why'].trim() : ''
    const feel: SelfReport = {}
    if (emotions.length > 0) feel.emotions = emotions
    if ((SELF_REPORT_INTENSITIES as readonly string[]).includes(intensityRaw)) {
      feel.intensity = intensityRaw as NonNullable<SelfReport['intensity']>
    }
    if ((SELF_REPORT_MOODS as readonly string[]).includes(moodRaw)) {
      feel.mood = moodRaw as NonNullable<SelfReport['mood']>
    }
    if ((SELF_REPORT_VOICES as readonly string[]).includes(voiceRaw)) {
      feel.voice = voiceRaw as NonNullable<SelfReport['voice']>
    }
    if (whyRaw !== '') feel.why = whyRaw
    if (feel.emotions !== undefined || feel.mood !== undefined || feel.voice !== undefined) {
      note.feel = feel
    }
  }
  // 内核：对象形状（`{ name, values, why }`）。`boundaries` 不在这里认——
  // 那是安全底线，只有用户能改（`applyKernelNote` 也压根不读它）。
  const kernelRaw = toRecord(o['kernel'])
  if (kernelRaw !== null) {
    const name = typeof kernelRaw['name'] === 'string' ? kernelRaw['name'] : undefined
    const why = typeof kernelRaw['why'] === 'string' ? kernelRaw['why'] : undefined
    const valuesRaw = toRecord(kernelRaw['values'])
    const values: Record<string, number> = {}
    if (valuesRaw !== null) {
      for (const [key, value] of Object.entries(valuesRaw)) {
        if (typeof value === 'number' && Number.isFinite(value)) values[key] = value
      }
    }
    note.kernel = {
      ...(name === undefined ? {} : { name }),
      ...(why === undefined ? {} : { why }),
      ...(Object.keys(values).length === 0 ? {} : { values }),
    }
  }
  return Object.keys(note).length > 0 ? note : null
}

/** 四类记忆的合法取值（写进档案，所以这里要挡住乱值）。 */
const MEMORY_KINDS = ['fact', 'agreement', 'preference', 'lesson'] as const

/**
 * 解析 `inner_note` 里"顺手记一条"的那部分参数。
 *
 * 为什么跟 `parseNote` 分开解析同一段 JSON：思想层（`thought.ts`）不该知道记忆的存在，
 * 反过来也一样。两边各挑各的键，谁都不用往对方那里塞类型。
 */
export function parseRemember(
  raw: unknown,
): { kind: MemoryEntry['kind']; text: string; quote: string } | null {
  const args = toRecord(raw)
  if (args === null) return null
  const text = typeof args['remember'] === 'string' ? args['remember'].replace(/\s+/g, ' ').trim() : ''
  if (!text) return null
  const kind = typeof args['rememberKind'] === 'string' ? args['rememberKind'] : ''
  /**
   * 出处（2026-12-10）：**原样保留，不做空白归一**。
   *
   * 别的字段都做了 `\s+` → 单空格，因为那是给它自己看的。
   * 但 `quote` 要拿去和会话原文做子串比对——一归一就永远对不上了。
   * 这里只裁首尾空白。
   */
  const quote = typeof args['rememberQuote'] === 'string' ? args['rememberQuote'].trim() : ''
  return {
    kind: (MEMORY_KINDS as readonly string[]).includes(kind) ? (kind as MemoryEntry['kind']) : 'fact',
    text,
    quote,
  }
}

/**
 * 一条记忆该落在哪儿：弱绑定按种类分级，未分组会话再标上"是哪个会话说的"。
 *
 * 两条写入路径（它自己写的、从用户原话里摘的）共用这一处判定——
 * 否则同一个"偏好"从哪条路进来会落到不同范围，跨会话读起来就乱了。
 */
/**
 * 这一条记忆的家：写到哪个会话里，以及那个会话在哪个工作区。
 *
 * 2026-11-26 改型后没有"层"了，所以这里不再有"该去哪一层"的判断——
 * 条目就写在**调用方告诉我们的那个会话**里。`ws` 是会话属性的冗余副本。
 *
 * 关于"偏好"那条分支：早先它被塞成 `ws: ''`（显式的、跨项目的全局记忆）。
 * 那种东西现在不存在了——一条偏好也是在某一段对话里说出来的，就归那一段。
 * 工作区为空（`''`）时它自动就是"独立会话的记忆"，不需要再造一个全局档。
 */
function locationOf(
  kind: MemoryEntry['kind'],
  workspace: string,
  sessionId?: string,
): { ws: string | null; sessionId: string } {
  // 会话 id 是家，没有它这条记忆无处安放（调用方应该总要给；
  // 真的给不出时落空串，`normalizeMemory` 会把它收进 legacy 会话）。
  const me = sessionId ?? ''
  // 偏好与其余一概同规矩：在哪儿说的，就归哪儿。
  // `kind` 保留在签名里是为了让调用处不用改，将来若要按种类分档也有个入口。
  void kind
  if (workspace !== '') return { ws: workspace, sessionId: me }
  return { ws: null, sessionId: me }
}

// ─────────────────────────────────────────────────────────
// 内部：把一批信号并进状态
// ─────────────────────────────────────────────────────────

/**
 * 没有信号时**原样返回**（不滴答、不更新时间戳）。
 * 时间的流逝会在下一个带信号的事件里一次性补上——因为 `evolveAffect` 是按时间戳回归的，
 * 不是"每调一次退一点"。
 */
function withSignals(state: MindState, signals: Signal[], now: number, t: MindTunables): MindState {
  if (signals.length === 0) return state
  // 2026-12-28：信号先被另外三类调制（心境/性格/说话习惯），再进情感层。
  const tuned = tuneSignals(state, signals)
  const { affect: rawAffect, pulses } = evolveAffect(state.affect, tuned, now, t)
  // 心境再向当下情绪靠一点；这一步用上了 情绪 + 性格 + 说话习惯。
  const affect = coupleMood({ ...state, affect: rawAffect }).affect
  const records = affectHistory(state.affect, affect, now, sourceOfPulses(signals, pulses))
  const next: MindState = {
    ...state,
    affect,
    history: appendHistory(state.history, records, t),
    pulses: [...state.pulses, ...pulses].slice(-t.pulseKeep),
    folded: state.folded + 1,
    updatedAt: now,
  }
  // 情绪刚涨起来这条情境不再记了（2026-12-01，express 层已删）：
  // 它唯一的用途是让渲染层说一句"这会儿「挫败」正顶着"，而那句话已经不进提示词。
  return next
}

/** 只让时间过去（回合结束时用一次）。 */
function tickOnly(state: MindState, now: number, t: MindTunables): MindState {
  const affect = tickAffect(state.affect, now, t)
  const records = affectHistory(state.affect, affect, now, '时间流逝')
  return {
    ...state,
    affect,
    history: appendHistory(state.history, records, t),
    folded: state.folded + 1,
    updatedAt: now,
  }
}

/**
 * 第一人称自述：它自己说「我现在是什么感受、这段底色往哪偏、说话习惯想往哪变」。
 *
 * 2026-12-31 用户要求：**监听是旁观，模型才是当事人**。监听层继续看事件；
 * 这一路只收它主动交上来的自述，且：
 *  · 情绪词必须来自词表；心境/说话习惯只能选有限方向，不直接填数字；
 *  · 单次强度/步长有配置上限；
 *  · 性格不碰——自评不能当行为证据。
 */
function applySelfReport(state: MindState, report: SelfReport, at: number, t: MindTunables): MindState {
  const why = (report.why ?? '').trim().slice(0, 200)
  const source = why === '' ? '它自己说的' : `它自己说的：${why}`
  const level = report.intensity === '轻' ? 0.6 : report.intensity === '重' ? 1.4 : 1
  const words = (report.emotions ?? [])
    .map((word) => wordOf(word))
    .filter((word): word is NonNullable<typeof word> => word !== undefined)
    .slice(0, Math.max(0, t.selfReportMaxEmotions))
  const signals: Signal[] = words.map((word) => ({
    kind: 'self_report',
    weight: Math.min(t.selfReportStrength * level, 1),
    because: source,
    at,
    emotion: word.word,
  }))

  let next = state
  const advanced = signals.length > 0
  if (advanced) next = withSignals(next, signals, at, t)

  if (report.mood !== undefined) {
    // 没有情绪自述时也要让时间先走一格，心境才不会带着旧时钟被硬拧。
    if (!advanced) next = tickOnly(next, at, t)
    const before = next.affect
    const after = nudgeMoodForSelfReport(before, report.mood, t)
    if (after !== before) {
      next = {
        ...next,
        affect: after,
        history: appendHistory(next.history, affectHistory(before, after, at, source), t),
      }
    }
  }

  if (report.voice !== undefined) {
    const before = next.persona.voice
    const persona = nudgeVoiceForSelfReport(next.persona, report.voice, at, t)
    if (persona !== next.persona) {
      next = {
        ...next,
        persona,
        history: appendHistory(next.history, voiceHistory(before, persona.voice, at, source), t),
      }
    }
  }

  return next
}

// ─────────────────────────────────────────────────────────
// 变化历史（2026-12-22）
// ─────────────────────────────────────────────────────────

/** 信号/脉冲的来源文字：去重后用「；」连起来；没有缘由就如实说。 */
function sourceOfPulses(signals: readonly Signal[], pulses: readonly { because: string }[]): string {
  const raw = pulses.length > 0 ? pulses.map((pulse) => pulse.because) : signals.map((signal) => signal.because)
  const unique = [...new Set(raw.filter((text) => text !== ''))]
  return unique.length > 0 ? unique.join('；') : '有信号，但没有记下来由'
}

/**
 * 一次影响演化之后：情绪和心境**各自**变了才各记一条。
 * 两条共用同一个来源（同一次事件触发的）——但分别是两条，因为面板上是两张图。
 */
function affectHistory(
  before: AffectState,
  after: AffectState,
  at: number,
  source: string,
): HistoryRecord[] {
  const records: HistoryRecord[] = []
  if (emotionsChanged(before.emotions, after.emotions)) {
    records.push({
      kind: 'emotion',
      at,
      source,
      emotions: after.emotions.map((trace) => ({ word: trace.word, strength: trace.strength })),
    })
  }
  if (moodChanged(before.mood, after.mood)) {
    records.push({ kind: 'mood', at, source, mood: { ...after.mood } })
  }
  return records
}

/** 说话习惯真的变了才记一条。 */
function voiceHistory(before: VoiceState, after: VoiceState, at: number, source: string): HistoryRecord[] {
  const changed =
    before.brevity !== after.brevity ||
    before.warmth !== after.warmth ||
    before.directness !== after.directness ||
    before.initiative !== after.initiative ||
    before.rigor !== after.rigor ||
    before.candor !== after.candor
  return changed ? [{ kind: 'voice', at, source, voice: { ...after } }] : []
}

/** 性格真的变了才记一条（值或证据数变了都算）。 */
function characterHistory(
  before: CharacterState,
  after: CharacterState,
  at: number,
  source: string,
): HistoryRecord[] {
  const keys = Object.keys(before) as (keyof CharacterState)[]
  const changed = keys.some(
    (key) => before[key].value !== after[key].value || before[key].evidence !== after[key].evidence,
  )
  return changed ? [{ kind: 'character', at, source, character: after }] : []
}

/** 对话里是哪句话推动了说话习惯（给历史记录当来源）。 */
function userVoiceSource(signals: readonly Signal[]): string {
  const has = (kind: Signal['kind']): boolean => signals.some((signal) => signal.kind === kind)
  const bits: string[] = []
  if (has('user_thanks')) bits.push('用户道谢')
  if (has('user_praise')) bits.push('用户肯定')
  if (has('user_pushback')) bits.push('用户否定了我的判断')
  if (has('user_interrupt')) bits.push('用户打断了')
  if (has('user_question')) bits.push('用户在追问')
  if (has('user_repeat')) bits.push('同一件事又被提起')
  if (has('own_fault')) bits.push('用户指出是我的错')
  return bits.join('；')
}

/** 一轮行为里有哪些推动了性格（给历史记录当来源）。 */
function characterSource(round: {
  verified: boolean
  claimedDone: boolean
  toolNames: readonly string[]
  hadError: boolean
  recovered: boolean
  pushback: boolean
  spokeUp: boolean
}): string {
  const bits: string[] = []
  if (round.claimedDone) bits.push(round.verified ? '说了完成，也验过' : '说了完成，却没验')
  else if (round.verified) bits.push('这一轮验过')
  if (round.toolNames.length > 0) bits.push(`这一轮用了 ${round.toolNames.length} 次工具`)
  if (round.hadError) bits.push(round.recovered ? '出错后接回来了' : '这一轮出过错')
  if (round.pushback) bits.push('被否后接着干活')
  if (round.spokeUp) bits.push('主动开口')
  return bits.join('；') || '这一轮的行为'
}

// ─────────────────────────────────────────────────────────
// 各事件的处理
// ─────────────────────────────────────────────────────────

function onUserMessage(state: MindState, event: SessionEventLike, t: MindTunables): MindState {
  if (!isRealUserMessage(event.data)) return state
  const text = extractText(event.data)
  if (!text.trim()) return state

  const signals = appraise(
    { kind: 'user-text', text, at: event.time, turn: state.progress.turn },
    state.progress,
    t.longUserChars,
  )

  const has = (kind: Signal['kind']) => signals.some((s) => s.kind === kind)
  const interacted = noteInteraction(
    { ...state.persona, relation: { ...state.persona.relation, lastSeenAt: event.time } },
    {
      thanks: has('user_thanks') || has('user_praise'),
      pushback: has('user_pushback'),
      // 四根轴都要有双向的驱动源：这三项是 v2.4.x 补的（原来只有"被谢/被驳回"两条单向的）
      interrupt: has('user_interrupt'),
      question: has('user_question'),
      repeat: has('user_repeat'),
      // 认错速度的证据：用户明确指出"这是你的错"
      ownFault: has('own_fault'),
    },
    event.time,
    t,
  )
  // 说话习惯的这次互动变化，还要向 性格/心境/情绪 的当前状态靠一点。
  const persona = coupleVoice(interacted, state, event.time, t)

  const next: MindState = {
    ...state,
    persona,
    history: appendHistory(
      state.history,
      voiceHistory(state.persona.voice, persona.voice, event.time, userVoiceSource(signals)),
      t,
    ),
    progress: { ...state.progress, notesThisTurn: 0, toolCallsThisTurn: 0, pushbackThisTurn: has('user_pushback') },
  }
  // 「派了个硬活」这条情境也不记了（2026-12-01，express 层已删）——
  // 它原本让渲染层说一句"这个有点难度，我想想"，那句话已经不进了。
  return withSignals(next, signals, event.time, t)
}

function onToolCall(state: MindState, event: SessionEventLike, opts: FoldOptions): MindState {
  const t = opts.tunables
  const o = asRecord(event.data)
  const name = typeof o['name'] === 'string' ? o['name'] : ''
  // 性格证据：这一轮用了哪些工具、是不是验证类工具。
  // 判的是**工具名**而不是它的自我描述——"我验过了"这句话不算证据。
  const seenTools = state.progress.seenTools.includes(name)
    ? state.progress.seenTools
    : [...state.progress.seenTools, name]
  const isNew = !state.progress.seenTools.includes(name)
  const progress = {
    ...state.progress,
    toolCallsThisTurn: state.progress.toolCallsThisTurn + 1,
    toolNamesThisTurn: [...state.progress.toolNamesThisTurn, name],
    newToolsThisTurn: state.progress.newToolsThisTurn + (isNew ? 1 : 0),
    verifiedThisTurn: state.progress.verifiedThisTurn || isVerificationTool(name),
    seenTools,
  }

  if (name !== INNER_NOTE_TOOL) return { ...state, progress, folded: state.folded + 1, updatedAt: event.time }

  // 字符串与对象都认（v2.2）；"不是合法 JSON"这件事由 `applyEvent` 统一说一次，这里不出声
  const note = parseNote(o['arguments'])
  if (!note) return { ...state, progress, folded: state.folded + 1, updatedAt: event.time }

  // 自我介绍 / 四类说明与内核调整：**写在这里**。
  // 思想层删掉之后 `inner_note` 只剩两件事——改自我介绍与四类说明、调内核，两件都是人设的。
  //
  // 2026-12-02：这里原来有一道闸门（用户定的人格不许模型改），已经删掉。
  // 用户的原话是「人格用户初始化，然后后续大模型自己调整」——
  // 冻住人格不叫保护，那它就只是一份配置文件。
  //
  // 但**改人格是大事，要留痕**：它什么时候把自己改成了什么样，
  // 这条日志是将来唯一能回看的线索（面板只显示"最近一版"）。
  if (note.persona !== undefined) {
    const was = selfIntroSourceOf(state.persona)
    const beforeChars = JSON.stringify(state.persona.selfIntro ?? {}).length
    const afterChars = JSON.stringify(note.persona).length
    const from =
      was === 'user' ? '原来那份是用户定的' : was === 'generated' ? '原来那份是生成的' : was === 'self' ? '原来那份是它自己写的' : '原来还没写过'
    opts.note?.(`[人格] 它改了自我介绍/四类说明（${from}，${beforeChars} 字 → ${afterChars} 字）`)
  }
  let next: MindState = {
    ...state,
    persona: applyNote(state.persona, note, event.time, t),
  }
  if (note.feel !== undefined) {
    next = applySelfReport(next, note.feel, event.time, t)
  }

  return {
    ...next,
    progress: { ...progress, notesThisTurn: progress.notesThisTurn + 1 },
    folded: state.folded + 1,
    updatedAt: event.time,
  }
}

function onToolResult(state: MindState, event: SessionEventLike, t: MindTunables): MindState {
  const o = asRecord(event.data)
  const name = typeof o['name'] === 'string' ? o['name'] : ''
  const error = asRecord(o['error'])
  const message = asRecord(o['message'])
  const failed = Object.keys(error).length > 0 || message['isError'] === true
  const errorName = typeof error['name'] === 'string' ? error['name'] : undefined

  const obs: Extract<Observation, { kind: 'tool-result' }> = {
    kind: 'tool-result',
    name,
    failed,
    ...(errorName !== undefined ? { errorName } : {}),
    at: event.time,
    turn: state.progress.turn,
  }
  const signals = appraise(obs, state.progress, t.longUserChars)

  const progress = failed
    ? {
        ...state.progress,
        consecutiveErrors: state.progress.consecutiveErrors + 1,
        lastToolError: { name, turn: state.progress.turn, at: event.time },
      }
    : {
        ...state.progress,
        consecutiveErrors: 0,
        lastToolError: null,
      }

  // 「卡住 / 从卡住里出来」这两条情境也不记了（2026-12-01，express 层已删）。
  // 它们是"可以让它说一句'这条走不通'"的触发点，而那句话已经不进提示词。
  // 实时判断"现在是不是卡着"用 `progress.consecutiveErrors` 就够，不依赖这份历史。
  const next: MindState = { ...state, progress }
  return withSignals(next, signals, event.time, t)
}

function onAssistantMessage(state: MindState, event: SessionEventLike, t: MindTunables): MindState {
  const metrics = assistantMetrics(event.data)
  const signals = appraise(
    {
      kind: 'assistant-text',
      chars: metrics.chars,
      ...(metrics.totalTokens !== undefined ? { totalTokens: metrics.totalTokens } : {}),
      ...(metrics.outputTokens !== undefined ? { outputTokens: metrics.outputTokens } : {}),
      at: event.time,
      turn: state.progress.turn,
    },
    state.progress,
    t.longUserChars,
  )

  // 自我观察：一直写得很长 / 很短，会慢慢挪动"简洁度"，一天动一点点。
  let persona = state.persona
  let voiceSource = ''
  if (metrics.chars > 1200) {
    persona = driftVoice(persona, { brevity: -1 }, event.time, t)
    voiceSource = `这一轮写了 ${metrics.chars} 字，太长`
  } else if (metrics.chars > 0 && metrics.chars < 200) {
    persona = driftVoice(persona, { brevity: 1 }, event.time, t)
    voiceSource = `这一轮写了 ${metrics.chars} 字，太短`
  }

  return withSignals(
    {
      ...state,
      persona,
      history: appendHistory(
        state.history,
        voiceHistory(state.persona.voice, persona.voice, event.time, voiceSource),
        t,
      ),
      progress: {
        ...state.progress,
        lastAssistantChars: metrics.chars,
        // 性格证据：这一条回复里有没有"搞定了 / 完成了"这类声明。
        // 光有声明不算证据——回合结束时还要看这一轮到底验没验（见 `observeRound`）。
        claimedDoneThisTurn: state.progress.claimedDoneThisTurn || claimsDone(metrics.text),
      },
    },
    signals,
    event.time,
    t,
  )
}

/**
 * 触发点①：按**步**计数（v2.0）。
 *
 * 计数单位是步，不是轮：一次对话会走很多步，每一步都有一个 `step/end`。
 * 按轮算的话，一轮里干多少活都只算一次，"到点总结"就永远等不到
 * （REQUIREMENTS §9 的原话裁决）。
 *
 * 到点就把计数**归零**：不归零的话，之后每一步都会再置一次信号，等于每步都总结。
 * `turn/end` 不动它（这一轮走了几步就是几步），`turn/start` 才归零重数。
 */
function onStepEnd(state: MindState, event: SessionEventLike, t: MindTunables): MindState {
  const steps = state.progress.steps + 1
  // 阈值可能是被人改小的坏值（0 / 负数），那样会变成"每步都总结"——按 1 兜住
  const need = Math.max(1, t.memorySummarySteps)
  const due = steps >= need
  return {
    ...state,
    progress: {
      ...state.progress,
      steps: due ? 0 : steps,
      // 已经置上的信号不许被后来的来路顶掉：先置的那个才是原因
      summaryDue: state.progress.summaryDue || due,
      summaryReason: state.progress.summaryDue ? state.progress.summaryReason : due ? 'steps' : null,
    },
    folded: state.folded + 1,
    updatedAt: event.time,
  }
}

function onTurnStart(state: MindState, event: SessionEventLike): MindState {
  const o = asRecord(event.data)
  const turn = typeof o['turn'] === 'number' ? o['turn'] : state.progress.turn
  if (
    state.progress.turn === turn &&
    state.progress.notesThisTurn === 0 &&
    state.progress.toolCallsThisTurn === 0 &&
    // 步计数也要一起看：`turn/start` 是"新一轮对话重新数"的那个点（v2.0）
    state.progress.steps === 0
  ) {
    return state
  }
  return {
    ...state,
    progress: { ...state.progress, turn, notesThisTurn: 0, toolCallsThisTurn: 0, steps: 0 },
    folded: state.folded + 1,
    updatedAt: event.time,
  }
}

function onTurnEnd(state: MindState, event: SessionEventLike, t: MindTunables): MindState {
  const o = asRecord(event.data)
  const turn = typeof o['turn'] === 'number' ? o['turn'] : state.progress.turn
  const reason = turnEndReasonKind(o['reason'])

  const signals = appraise(
    {
      kind: 'turn-end',
      reason,
      at: event.time,
      turn,
      steps: state.progress.notesThisTurn + state.progress.toolCallsThisTurn,
      hadError: state.progress.consecutiveErrors > 0,
    },
    state.progress,
    t.longUserChars,
  )

  // 原地打转：一整回合几乎没调工具也没写思想 —— 那这一轮对"我"没有新输入。
  if (state.progress.toolCallsThisTurn === 0 && state.progress.notesThisTurn === 0) {
    signals.push({ kind: 'idle', weight: 0.25, because: '这一回合没有新东西', at: event.time })
  }

  let persona = noteInteraction(state.persona, { turn: true }, event.time, t)

  // v1.2 自更新闭环最慢的一环：性情基线跟着心境漂（半衰期按天算）。
  // 出厂基线取配置里的 `t.baseline`，所以漂移永远有界；只在回合收束时动一次。
  const affect = driftBaseline(state.affect, event.time, t, t.baseline)

  // 「该总结了」只提醒一轮：这一回合没写，就收掉；下个阈值到点或下次压缩再提。
  // 不收的话，一次到点会永远挂在每一轮的注入里——那就成了背景噪音，不是提醒。
  const progress = { ...state.progress, notesThisTurn: 0, toolCallsThisTurn: 0, turn }
  if (progress.summaryDue || progress.summaryReason !== null) {
    progress.summaryDue = false
    progress.summaryReason = null
  }

  // 较真这一根：回合收尾时才判得准（这一轮到底验没验、有没有空口说完成）。
  persona = noteRigor(persona, state.progress.verifiedThisTurn, state.progress.claimedDoneThisTurn, event.time, t)
  persona = coupleVoice(persona, state, event.time, t)
  const rigorSource = state.progress.verifiedThisTurn
    ? '这一轮验过了'
    : state.progress.claimedDoneThisTurn
      ? '说了完成却没验'
      : ''

  const next: MindState = {
    ...state,
    affect,
    persona,
    history: appendHistory(
      state.history,
      voiceHistory(state.persona.voice, persona.voice, event.time, rigorSource),
      t,
    ),
    progress,
  }
  // 性格：**回合收尾时算一次**，证据全部来自这一轮的实际行为（工具名、验证动作、被否）。
  // 算完就把本回合的临时统计清空——它们只服务这一次结算，不该留在档案里。
  //
  // 2026-12-01：`hadError` / `recovered` 原来读 `express.episodes`（表达层已整层删除）。
  // 改成直接读 `progress`：它本来就记着"现在连着错了几次"和"最后一次错在哪个工具"，
  // 判"这一轮出过错"用 `consecutiveErrors > 0` 就够，不需要一份额外的事件历史。
  const hadError = state.progress.consecutiveErrors > 0
  const recovered = !hadError && state.progress.lastToolError !== null
  const round = {
    verified: state.progress.verifiedThisTurn,
    claimedDone: state.progress.claimedDoneThisTurn,
    toolNames: state.progress.toolNamesThisTurn,
    newTools: state.progress.newToolsThisTurn,
    hadError,
    recovered,
    pushback: state.progress.pushbackThisTurn,
    // 主动开口的证据在 `proactive` 那条线上（它在回合之间判定），这里拿不到；
    // 传 false 而不是猜一个——猜出来的"外向"是编的。
    spokeUp: false,
  }
  const beforeCharacter = next.character
  // 性格的证据仍然只来自这一轮行为；另外三类只调证据的权重（2026-12-28 耦合）。
  next.character = observeRound(beforeCharacter, round, characterRateScale(next))
  next.history = appendHistory(
    next.history,
    characterHistory(beforeCharacter, next.character, event.time, characterSource(round)),
    t,
  )
  next.progress = {
    ...progress,
    toolNamesThisTurn: [],
    newToolsThisTurn: 0,
    pushbackThisTurn: false,
    verifiedThisTurn: false,
    claimedDoneThisTurn: false,
  }
  return withSignals(next, signals, event.time, t)
}

/**
 * 会话投影的 `apply`。
 *
 * 记忆闸门（v1.1）**包在主流程外面**：主流程一行都不用改，
 * 而且"无关事件原样返回同一引用"这条纪律由两层各自守住（见 `withMemory`）。
 */
export function applyEvent(state: MindState, event: SessionEventLike, opts: FoldOptions): MindState {
  // 参数不是合法 JSON 时说一声（v2.2）：下面"思想"和"记忆"两条腿都会各自解析它，
  // 但**诊断只说一次**——同一件事在日志里出现两遍比不说还糟。
  // 静默的失败是最贵的失败：上一轮排查一整晚，卡住的就是这里"没有声音"。
  if (event.type === 'tool/call') {
    const data = asRecord(event.data)
    const name = typeof data['name'] === 'string' ? data['name'] : ''
    const raw = data['arguments']
    if (
      (name === INNER_NOTE_TOOL || name === RECALL_TOOL_NAME || name === FORGET_TOOL_NAME) &&
      typeof raw === 'string' &&
      raw.trim() !== '' &&
      toRecord(raw) === null
    ) {
      opts.note?.(`[记忆] ${name} 的参数不是合法 JSON，这一次没生效`)
    }
  }
  // 触发点②（压缩）与事件类型无关：它看的是事件对象上的 `surfaceOp`，
  // 所以夹在主流程与记忆闸门之间，两类事件都能带上它。
  const folded = withSurfaceOp(evolve(state, event, opts), event)
  return withMemory(folded, event, opts)
}

/**
 * 触发点②：上下文压缩之后要总结一次（DESIGN §22.3）。
 *
 * 压缩把中间那一段对话整体换掉了，而"步"是照着上下文里的动作数的：旧账没法再追，
 * 所以计数**归零重算**（REQUIREMENTS §9 的原话裁决），同时置「该总结了」。
 *
 * `'append'` 与没带 `surfaceOp` 的事件都**原样返回**——这是高频路径。
 */
function withSurfaceOp(state: MindState, event: SessionEventLike): MindState {
  const op = event.surfaceOp
  if (op === undefined || op === 'append') return state
  if (op.op !== 'replace') return state
  return {
    ...state,
    progress: {
      ...state.progress,
      steps: 0,
      summaryDue: true,
      summaryReason: state.progress.summaryDue ? state.progress.summaryReason : 'compaction',
    },
    folded: state.folded + 1,
    updatedAt: event.time,
  }
}

/** 主流程：情感 / 思想 / 人设 / 进度。 */
function evolve(state: MindState, event: SessionEventLike, opts: FoldOptions): MindState {
  const t = opts.tunables
  switch (event.type) {
    case 'user/message':
      return onUserMessage(state, event, t)
    case 'tool/call':
      return onToolCall(state, event, opts)
    case 'tool/result':
      return onToolResult(state, event, t)
    case 'assistant/message':
      return onAssistantMessage(state, event, t)
    case 'step/end':
      // v2.0：走完一步就记一笔。这是高频事件里唯一会真的改状态的那个（见 onStepEnd）。
      return onStepEnd(state, event, t)
    case 'turn/start':
      return onTurnStart(state, event)
    case 'turn/end':
      return onTurnEnd(state, event, t)
    default:
      // ★ 高频事件必须原样返回（引用不变 = 零下游工作）。
      return state
  }
}

// ─────────────────────────────────────────────────────────
// 记忆闸门（v1.1）
// ─────────────────────────────────────────────────────────

/** 工具参数（**字符串或对象都认**）宽容解析成对象；解析不了就当空。 */
function toolArgs(raw: unknown): Record<string, unknown> {
  return toRecord(raw) ?? {}
}

/** 从 `recall_memory` 的参数里取查询词。 */
function recallQuery(argsText: unknown): string {
  const query = toolArgs(argsText)['query']
  return typeof query === 'string' ? query.trim() : ''
}

/** 从 `recall_memory` 的参数里取检索范围（认不出就当默认的 `session`）。 */
function recallScopeFromArgs(argsText: unknown): RecallScope {
  const scope = toolArgs(argsText)['scope']
  return scope === 'workspace' || scope === 'all' ? scope : 'session'
}

/**
 * 从 `forget_memory` 的参数里认出"要忘掉哪一条"。
 *
 * 只认两种指认方式：**条目 id**（精确）或**一段文本**（挑最像的那一条）。
 * 故意不做"关键词命中一堆就全删"——遗忘不可逆，宁可一条都删不掉，也不要删错。
 */
function forgetTargets(memory: MindState['memory'], argsText: unknown): string[] {
  // 三层一起找（v2.0）：短期、会话日记、全局库都能被显式忘掉
  const all = allEntries(memory)
  const args = toolArgs(argsText)

  const id = typeof args['id'] === 'string' ? args['id'].trim() : ''
  if (id !== '') {
    const hit = all.find((entry) => entry.id === id)
    if (hit !== undefined) return [hit.id]
  }

  const text = typeof args['text'] === 'string' ? args['text'].trim() : ''
  if (text === '') return []
  let best: { id: string; score: number } | null = null
  for (const entry of all) {
    const score = overlap(text, entry.text)
    // 必须真的像（0.3）才敢删
    if (score >= 0.3 && (best === null || score > best.score)) best = { id: entry.id, score }
  }
  return best === null ? [] : [best.id]
}

/**
 * 记忆的几件事全在这里：
 *
 * 1. **写入**：用户说了值得记的话 → 进短期记忆（还要过四道闸门，见 memory.ts）；
 * 2. **固化**：一轮结束 → 短期里"被反复取用 / 重要度高"的沉淀进**全局**库；
 * 3. **加固**：调了 `recall_memory` → 用查询重算命中并加固（被想起来的事更不容易掉）；
 * 4. **遗忘**：调了 `forget_memory` → 那次调用本身就在日志里，折叠时把它删掉（可重放、可审计）。
 *
 * 会话日记那一层**不在这条路上写**：它到点才写、一次一条（三个触发点见 `onStepEnd`、
 * `withSurfaceOp`、`finalize`），走 `appendSession`——只增不改。
 *
 * 第 3 条为什么用查询重算、而不是读工具结果：`tool/result` 事件里没有返回内容，
 * 而**查询词在 `tool/call` 的 arguments 里**。状态只能由日志派生，日志里有什么就用什么——
 * 好处是"同一份日志折两次得到同一份记忆"这条仍然成立。
 *
 * 整段包在 try 里：记忆坏了顶多是想不起来，绝不能让折叠这条链断掉。
 */
function withMemory(state: MindState, event: SessionEventLike, opts: FoldOptions): MindState {
  const t = opts.tunables
  try {
    if (event.type === 'user/message') {
      if (!isRealUserMessage(event.data)) return state
      // v2.3：用户话里出现"值得记"的东西时，**原话一个字都不入库**。这里只把「该总结了」
      // 点亮，让下一轮注入点名要它用自己的话写一条——写什么、怎么写是它的判断，抄不抄不是
      // 选项（用户原话："所有的记忆，都让 ai 自己整理生成，不要直接引用用户的原话"）。
      // 到点仍然没写，收尾那次兜底也只会用**它自己写过的**材料。
      const kinds = worthRemembering(extractText(event.data))
      if (kinds.length === 0) return state
      return {
        ...state,
        progress: {
          ...state.progress,
          // 已有的信号不被顶掉：先到点的那个理由更要紧（步数/压缩是"必总结"的账）
          ...(state.progress.summaryDue ? {} : { summaryDue: true, summaryReason: 'signal' as const }),
        },
        updatedAt: event.time,
      }
    }

    if (event.type === 'tool/call') {
      const data = asRecord(event.data)
      const name = data['name']
      // 它自己写下的那一条：用它的话进短期记忆。v2.3 起这是**唯一**会产生新条目的正常路径
      // （另一条是收尾按规则拼的 `digest` 兜底），用户的原话不再入库。
      if (name === INNER_NOTE_TOOL) {
        const remember = parseRemember(data['arguments'])
        if (remember === null) return state
        const sensitive = sensitiveReason(remember.text)
        // 它动笔了，就说明"到点了"这件事办完了 → 收掉提醒。
        // （`summaryDue` 是闩锁：只有 `consumeSummary` 和这里会清。投影那半边没有写入 API，
        //  适配层碰不到这个字段，所以清除必须发生在折叠里，才仍然"只由日志派生"。）
        const settled =
          state.progress.summaryDue || state.progress.summaryReason !== null
            ? { ...state.progress, summaryDue: false, summaryReason: null }
            : state.progress
        /**
         * 出处校验（2026-12-10）。**拒收比记错好。**
         *
         * 校验用 `opts.quoteOk`（适配层注入）——core 不认识宿主，拿不到消息历史。
         * 适配层没接这个依赖时**放行**（保持老调用方与测试可用）；那条路没有闸门，
         * 是刻意保留的降级，不是默认行为。
         *
         * 注意它排在 `settled` 之后：它确实动笔了，提醒就该收掉，
         * 哪怕这一条因为出处对不上被拒收——不然它会为了消掉提醒反复重试。
         */
        if (opts.quoteOk !== undefined && !opts.quoteOk(remember.quote)) {
          opts.note?.(
            `[记忆] 它想记的一条没入库：出处对不上（「${remember.quote.slice(0, 30)}」这一段找不到）`,
          )
          return { ...state, progress: settled, updatedAt: event.time }
        }
        if (sensitive !== null) {
          opts.note?.(`[记忆] 它想记的一条没入库：像${sensitive}`)
          return { ...state, progress: settled, updatedAt: event.time }
        }
        const loc = locationOf(remember.kind, state.workspace, state.session !== '' ? state.session : opts.sessionId)
        const memory = writeMemory(
          state.memory,
          {
            kind: remember.kind,
            text: remember.text,
            // 出处逐字存：它是这条记忆的凭证，也是将来能重算的素材。
            // 老调用方没传 quote 时是空串（标 legacy），不是 undefined——
            // 统一成空串，面板与校验都只用判 `''` 一种情况。
            quote: remember.quote,
            importance: IMPORTANCE_BY_KIND[remember.kind],
            because: '它自己记下的',
            at: event.time,
            ...loc,
            origin: 'self',
            // 记下它是写在哪一步上的：会话结束时兜底拼日记要能追回这一步
            seq: event.seq,
          },
          t,
        )
        if (memory === state.memory) {
          // 同一引用 = 这一条没能进池（跟手边/日记里已有的几乎一样，被判成"说过一遍"）。
          // 如实说一句：否则"它明明记了、库里却没有"这种事又要靠人猜——上一轮就是栽在这。
          opts.note?.(`[记忆] 它想记的一条没能进池（与已有条目几乎重复）：${remember.text.slice(0, 30)}…`)
        }
        return { ...state, memory, progress: settled, updatedAt: event.time }
      }
      // 遗忘：模型明确说"忘掉它"，那一次调用就在日志里 → 折叠时删掉
      if (name === FORGET_TOOL_NAME) {
        const targets = forgetTargets(state.memory, data['arguments'])
        if (targets.length === 0) return state
        const after = forgetEntries(state.memory, targets, event.time)
        return after === state.memory ? state : { ...state, memory: after, updatedAt: event.time }
      }
      if (name !== RECALL_TOOL_NAME) return state
      const query = recallQuery(data['arguments'])
      if (query === '') return state
      // 与工具那一侧用**同一个工作区、同一个范围**重算命中：否则"模型看到的"和"被加固的"
      // 会是两套（跨工作区的条目降权后可能过不了阈值，那它就不该被这次取回加固）。
      // 注意 `scope: 'all'` 里"别的会话的日记"只有适配层手上有，折叠这条路上看不到——
      // 那几条不会被加固，但模型看到的结果是全的。
      const hits = recall(
        state.memory,
        query,
        event.time,
        t,
        state.workspace,
        recallScopeFromArgs(data['arguments']),
        // 折叠这条路上看不到别的会话（要读盘），所以 `all` 只能是空。
        [],
        // 当前会话 id：**必须传**。不传的话默认范围 `session` 会一条都筛不出来，
        // 于是"它查了自己的记忆却什么也没想起"——而且是静默的。
        state.session !== '' ? state.session : opts.sessionId,
      )
      if (hits.length === 0) return state
      const memory = reinforce(state.memory, hits.map((hit) => hit.entry.id), event.time)
      return { ...state, memory, updatedAt: event.time }
    }

    // 回合收束这里**不再做任何事**（2026-11-24）。
    // 它原来干的是"把够格的手边条目固化进全局库"——短期层删掉之后，这件事没有来源了：
    // 它自己记一条就直接进长期库，不需要中转；日记永远是日记，不会被搬成"我认的理"。
  } catch {
    // 想不起来是可以接受的失败；把折叠搞挂不是
  }
  return state
}

/** 让时间过去（适配器在会话开始/结束时调一次，保证"隔了一天回来情绪已归位"）。 */
export function tick(state: MindState, now: number, opts: FoldOptions): MindState {
  return tickOnly(state, now, opts.tunables)
}

// ─────────────────────────────────────────────────────────
// 触发点③：会话结束（只能规则兜底）
// ─────────────────────────────────────────────────────────

/**
 * 规则兜底的三问（DESIGN §22.4）：只用已有材料，按时间拼「这一段在做什么 /
 * 定下了什么 / 还没解决什么」。
 */
const DIGEST_BUCKETS: ReadonlyArray<{
  kind: MemoryEntry['kind']
  label: string
  from: ReadonlyArray<MemoryEntry['kind']>
}> = [
  { kind: 'fact', label: '这一段在做什么', from: ['fact'] },
  { kind: 'agreement', label: '定下了什么', from: ['agreement', 'preference'] },
  { kind: 'lesson', label: '还没解决什么', from: ['lesson'] },
]

/**
 * 把已有材料拼成会话日记（最多三条，一问一条）。
 *
 * 每条材料都带着它来自哪个事件（`seq`）——但 `seq` 是**机器坐标，不进正文**（v2.2）：
 * 早先拼出来的是"这一段在做什么：[seq 19771] …"，读起来像调试输出，不像日记。
 * 出处仍然保留在条目字段上（`appendSession` 的 `seq` 参数），要回日志随时能回。
 * 一条材料都没有就返回空数组——**什么都不写**，比编一句空话好（DESIGN §22.4）。
 */
function composeDigest(
  material: readonly MemoryEntry[],
): Array<{ kind: MemoryEntry['kind']; text: string; importance: number }> {
  const sorted = [...material].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || a.createdAt - b.createdAt)
  const out: Array<{ kind: MemoryEntry['kind']; text: string; importance: number }> = []
  for (const bucket of DIGEST_BUCKETS) {
    const items = sorted.filter((e) => bucket.from.includes(e.kind))
    if (items.length === 0) continue
    out.push({
      kind: bucket.kind,
      text: `${bucket.label}：${items.map((e) => e.text).join('；')}`,
      importance: Math.max(...items.map((e) => e.importance)),
    })
  }
  return out
}

/**
 * 触发点③：会话结束（适配层在 `agent/disposed` / `session/flush` 时调一次）。
 *
 * 此刻**没有后续模型回合**了，所以这条路只允许规则兜底：拿手边已有的材料拼一段会话日记，
 * 不调模型（core 本来也不调）；一条材料都没有就什么都不写，只把这件事说一声。
 *
 * 写进去的是会话层，走 `appendSession`——只 push、不改旧条目，重复调用也不会写重。
 *
 * 它同时也是触发点①②③的**规则兜底**入口：到点了（或压缩之后、或用户话里出现了值得记的
 * 东西）适配层喊模型用 `inner_note.remember` 补一次总结，模型没写，适配层就调这里补一段。
 * 所以来路要保留：`summaryReason` 已经有值（'steps' / 'compaction' / 'signal'）时不覆盖成
 * 'final'。
 *
 * @param seq 会话收束那个事件的 seq（可选）：没有就用最后一条材料的 seq 当出处。
 */
export function finalize(state: MindState, now: number, opts: FoldOptions, seq?: number): MindState {
  const t = opts.tunables
  let memory = state.memory

  // 材料 = **这一段它自己记下的**条目（跨会话库里带本会话 id 的那些，且不在 digested 里）。
  //
  // 2026-11-25 短期层删掉之后改的：以前拿"手边这一池"当材料，而短期池是按工作区
  // 从磁盘载入的——里面装着别的会话留下的陈年条目，拿它代笔就会写出
  // "还没解决什么：[seq 433] 你这个包结构…"，那是几个月前的事。
  // 现在库里每条都记着"哪一段写的"（`sessionId`），材料就能精确到这一段。
  //
  // 两个来源都认：状态里的 `session`（由投影的 `init` 从会话头读）与 `opts.sessionId`
  // （适配层直接传）。正常情况下两者一样；但状态那边读不到会话头时会是空串，
  // 只认它就会把"这一段写的"全判成外人。
  const digested = new Set(memory.digested ?? [])
  const mine = new Set([state.session, opts.sessionId ?? ''].filter((id) => id !== ''))
  const material = memory.entries.filter(
    (entry) => mine.has(entry.sessionId) && !digested.has(entry.id),
  )
  if (material.length === 0) {
    // 如实说一声：适配层据此在本会话的 summary.md 里写"这一段没有值得留下的"
    opts.note?.('[记忆] 这一段没有值得留下的，会话日记没有新增')
  } else {
    const lastSeq = seq ?? material.reduce((max, e) => Math.max(max, e.seq ?? 0), 0)
    // 兜底拼出来的那几条也写回**同一个会话**（这一段没有会话 id 时落 legacy 会话）。
    const where = {
      ws: null as string | null,
      // 与 `mine` 同一口径：状态里的会话 id 优先，拿不到才退回调用方给的。
      sessionId:
        state.session !== ''
          ? state.session
          : opts.sessionId !== undefined && opts.sessionId !== ''
            ? opts.sessionId
            : LEGACY_SESSION,
    }
    for (const item of composeDigest(material)) {
      // 来源如实标 `digest`（v2.2）：这段是**规则拼的**，不是它说的。
      // 早先标成 `self`，面板与日记都把机器拼的句子当成它的口吻——信任就是从这里开始掉的。
      memory = writeMemory(
        memory,
        { ...item, at: now, ...where, origin: 'digest', because: '收尾时按规则拼的', seq: lastSeq },
        t,
      )
    }
    // 记下"这些已经进过日记"：下一次兜底（到点总结没写成、压缩之后、或会话结束）不再拼一遍
    memory = {
      ...memory,
      digested: [...(memory.digested ?? []), ...material.map((entry) => entry.id)].slice(-200),
    }
  }

  const next: MindState = {
    ...state,
    memory,
    progress: { ...state.progress, summaryDue: true, summaryReason: state.progress.summaryReason ?? 'final' },
  }
  return tickOnly(next, now, t)
}

/**
 * 「该总结了」被消费掉了（适配层写完那一段点名注入、或自己算完一次总结之后调一次）。
 *
 * 为什么要有这一步：信号置上之后没人清，它就会一直亮着，每轮都催着总结。
 * 清这个动作只能由适配层发起（只有它知道总结到底做没做），core 只负责把它记下来。
 */
export function consumeSummary(state: MindState, now: number): MindState {
  if (!state.progress.summaryDue && state.progress.summaryReason === null) return state
  return {
    ...state,
    progress: { ...state.progress, summaryDue: false, summaryReason: null },
    updatedAt: now,
  }
}
