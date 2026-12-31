/**
 * 人设层：只有一份，但整体会演化。
 *
 * 三档速度，**每档有自己的闸门**：
 *
 * | 档 | 变化幅度 | 时间尺度 | 闸门 |
 * |---|---|---|---|
 * | 说话习惯 voice | ±0.2 | 周 | 单次 ±0.01 |
 * | 自我认知 traits | 证据制 | 周–月 | hits≥3 且跨≥2 天 |
 * | 内核 kernel | ±0.02 | **年** | 证据≥8 且跨≥60 天，且留快照可回滚 |
 *
 * 内核**不是不许变**——人三年后性格确实不同。它是**变得慢、变得小、变得有据可查**。
 * 唯一真正锁死的是硬边界 boundaries：任何演化路径都不碰它。
 */

import type { MindTunables } from './config.js'
import { legacyProfileFromDoc, normalizeDocText } from './state.js'
import type { CategoryNotes, PersonaDoc, PersonaState, SelfIntro, SelfReport, VoiceState } from './types.js'

/** 说话习惯的允许区间（相对初始 0.5 的 ±limit）。 */
function voiceBounds(limit: number): { lo: number; hi: number } {
  return { lo: 0.5 - limit, hi: 0.5 + limit }
}

function clampVoice(v: number, limit: number): number {
  const { lo, hi } = voiceBounds(limit)
  return v < lo ? lo : v > hi ? hi : v
}

/**
 * 内核调整：**它自己显式改**，不靠"自评反复出现"。
 *
 * 2026-11-24 重做。原来这里叫 `settleKernel`，做法是从 `traits`（它自己说过的判断）
 * 里挑"反复出现且跨了时间"的，慢慢把权重推向 1。两个问题：
 *
 *  1. **证据是自评**。"我每次都跑测试"被记成"重视验证"，哪怕一次没跑——
 *     用户已经裁定过这是根本性错误。
 *  2. **产物不是性格**。实机上沉淀出来的是"用户看截图挑细节，说明要的是肉眼可验证的一致性"
 *     这种**任务判断**，把它当成人设的一部分纯属张冠李戴。
 *
 * 用户的裁定是："内核可以由用户调整，大模型也可以自己调整，内核这个东西也不是一成不变的，
 * 就比如是个人就不会一直不变。"所以改由它自己显式调用（`inner_note.kernel`）。
 *
 * 三条纪律：
 *  · **硬边界不动**：`boundaries` 是安全底线，只有用户能改，模型的调整碰不到它；
 *  · **单次改动有天花板**（`kernelDrift`）：一次想通不等于换个人；
 *  · **每次改动留快照**：可回滚、可审计，理由（`why`）一起存下来。
 */
export function applyKernelNote(
  persona: PersonaState,
  note: { values?: Record<string, number>; why?: string },
  at: number,
  t: MindTunables,
): PersonaState {
  const incoming = note.values ?? {}
  const keys = Object.keys(incoming).filter((key) => Number.isFinite(incoming[key]))
  if (keys.length === 0) return persona

  const values = { ...persona.kernel.values }
  const changes: string[] = []
  for (const key of keys) {
    const target = Math.min(Math.max(incoming[key] as number, 0), 1)
    const before = values[key] ?? 0
    // 单次最多挪 kernelDrift：想通一次不等于换个人。
    const delta = Math.min(Math.max(target - before, -t.kernelDrift), t.kernelDrift)
    const after = Number((before + delta).toFixed(4))
    if (after === before) continue
    values[key] = after
    changes.push(`${key} ${before.toFixed(2)}→${after.toFixed(2)}`)
  }
  if (changes.length === 0) return persona

  const reason = note.why?.trim()
  return {
    ...persona,
    kernel: { ...persona.kernel, values },
    kernelHistory: [
      ...persona.kernelHistory,
      {
        at,
        reason: reason !== undefined && reason !== '' ? reason : '它自己调整了内核',
        evidence: changes,
        values: { ...values },
      },
    ].slice(-t.kernelHistoryKeep),
    driftCount: persona.driftCount + changes.length,
    updatedAt: at,
  }
}

/** 回滚到某一次内核快照之前。 */
export function rollbackKernel(persona: PersonaState, index: number, at: number): PersonaState {
  const snapshot = persona.kernelHistory[index]
  if (!snapshot) return persona
  return {
    ...persona,
    kernel: { ...persona.kernel, values: { ...snapshot.values } },
    kernelHistory: [
      ...persona.kernelHistory,
      {
        at,
        reason: `回滚到 ${new Date(snapshot.at).toISOString()} 的那份内核`,
        evidence: ['手动回滚'],
        values: { ...persona.kernel.values },
      },
    ],
    updatedAt: at,
  }
}

/** 说话习惯漂移：单次幅度极小，且有硬上限。 */
export function driftVoice(
  persona: PersonaState,
  delta: Partial<VoiceState>,
  at: number,
  t: MindTunables,
): PersonaState {
  const step = 0.01
  const voice: VoiceState = {
    brevity: clampVoice(persona.voice.brevity + Math.sign(delta.brevity ?? 0) * step, t.voiceDrift),
    warmth: clampVoice(persona.voice.warmth + Math.sign(delta.warmth ?? 0) * step, t.voiceDrift),
    directness: clampVoice(
      persona.voice.directness + Math.sign(delta.directness ?? 0) * step,
      t.voiceDrift,
    ),
    initiative: clampVoice(
      persona.voice.initiative + Math.sign(delta.initiative ?? 0) * step,
      t.voiceDrift,
    ),
    // 2026-11-23 新增的两根。它们的驱动源是**实际行为**（验没验 / 认不认错），
    // 所以跟"说得多认真"无关——这正是它们存在的理由。
    rigor: clampVoice(persona.voice.rigor + Math.sign(delta.rigor ?? 0) * step, t.voiceDrift),
    candor: clampVoice(persona.voice.candor + Math.sign(delta.candor ?? 0) * step, t.voiceDrift),
  }
  if (
    voice.brevity === persona.voice.brevity &&
    voice.warmth === persona.voice.warmth &&
    voice.directness === persona.voice.directness &&
    voice.initiative === persona.voice.initiative &&
    voice.rigor === persona.voice.rigor &&
    voice.candor === persona.voice.candor
  ) {
    return persona
  }
  return { ...persona, voice, updatedAt: at }
}

/**
 * 把说话习惯向一个风格目标拉一小步（2026-12-28 四类耦合用）。
 *
 * 跟 `driftVoice` 的区别：不是按固定 ±0.01 推，而是朝目标按 `rate` 走；
 * 目标由性格/心境/情绪给，仍然受 `voiceDrift` 的硬上限约束。
 */
export function nudgeVoice(
  persona: PersonaState,
  target: Partial<VoiceState>,
  rate: number,
  at: number,
  t: MindTunables,
): PersonaState {
  const k = Math.min(Math.max(rate, 0), 1)
  if (k <= 0) return persona
  const voice: VoiceState = { ...persona.voice }
  for (const key of ['brevity', 'warmth', 'directness', 'initiative', 'rigor', 'candor'] as const) {
    const goal = target[key]
    if (goal === undefined) continue
    voice[key] = clampVoice(voice[key] + (goal - voice[key]) * k, t.voiceDrift)
  }
  const unchanged = (Object.keys(voice) as (keyof VoiceState)[]).every(
    (key) => voice[key] === persona.voice[key],
  )
  return unchanged ? persona : { ...persona, voice, updatedAt: at }
}

/**
 * 记一次互动（关系在变，同时推动说话习惯）。
 *
 * 四根轴**每根都有双向的驱动源**（v2.4.x 修）：原来只有两条单向的
 * ——"被谢 → 温度 +1"、"被驳回 → 直给 +1"——于是那两根只会一路爬到硬上限、
 * 再也下不来（真机证据：`directness` 停在 0.50+0.20 的上限上）。
 */
export function noteInteraction(
  persona: PersonaState,
  ev: {
    thanks?: boolean
    pushback?: boolean
    interrupt?: boolean
    question?: boolean
    repeat?: boolean
    turn?: boolean
    /** 用户明确指出"这是你的错"（`own_fault`）：认错速度往上抬。 */
    ownFault?: boolean
  },
  at: number,
  t: MindTunables,
): PersonaState {
  const relation = { ...persona.relation, lastSeenAt: at }
  if (ev.turn) relation.turns += 1
  if (ev.thanks) relation.thanks += 1
  if (ev.pushback) relation.pushbacks += 1
  const next: PersonaState = { ...persona, relation, updatedAt: at }

  const delta: Partial<VoiceState> = {}
  // 温度：被谢/被夸 → 暖；被驳回/被打断 → 收着点
  if (ev.thanks) delta.warmth = 1
  if (ev.pushback || ev.interrupt) delta.warmth = -1
  // 直给：被驳回 → 少绕弯、直接改；同一件事被重复说 → 上一遍没讲清，得铺垫
  if (ev.pushback) delta.directness = 1
  if (ev.repeat) delta.directness = -1
  // 主动：被追问 → 多给一层；被打断 → 说明多嘴了
  if (ev.question) delta.initiative = 1
  if (ev.interrupt) delta.initiative = -1
  // 认错速度：被指出是自己的错 → 抬；被否之后仍然硬顶（驳回但没认）→ 压
  if (ev.ownFault) delta.candor = 1
  if (ev.pushback && ev.ownFault !== true) delta.candor = -1
  // 同时被谢又被打断这种矛盾输入：让"收着"压过"暖"，宁可少说一句
  if (ev.interrupt && delta.warmth !== undefined && delta.warmth > 0) delta.warmth = -1

  if (Object.keys(delta).length === 0) return next
  return driftVoice(next, delta, at, t)
}

/**
 * 较真这一根单独走：它的驱动源只在**回合收尾**时才齐（验没验 / 说没说完成）。
 *
 * 为什么不并进 `noteInteraction`：那个函数在用户说话的当口调用，那时这一轮还没验完，
 * 拿它来判"较真"会永远判成"没验"。
 */
export function noteRigor(
  persona: PersonaState,
  verified: boolean,
  claimedDone: boolean,
  at: number,
  t: MindTunables,
): PersonaState {
  if (verified) return driftVoice(persona, { rigor: 1 }, at, t)
  if (claimedDone) return driftVoice(persona, { rigor: -1 }, at, t)
  return persona
}

/**
 * `inner_note` 里与人设有关的那部分参数。
 *
 * 2026-11-29：思想层删掉之后，这个工具只剩两件事可写——人设自述、内核调整。
 * 两件都是"我是谁"的东西，所以类型也搬到了这一层（原先是 `thought.ts` 的 `InnerNote`）。
 */
export interface PersonaNote {
  /**
   * 改自我介绍 / 四类说明（`inner_note.persona`）。
   *
   * 2026-12-28 起是对象：`{ name?, identity?, relationship?, origin?, appearance?,
   * notes?: { emotion?, mood?, character?, voice? } }`。
   * 字符串分支只留给旧日志回放（旧版是一份六小节人格文档）。
   */
  persona?:
    | string
    | {
        name?: string
        identity?: string
        relationship?: string
        origin?: string
        appearance?: string
        notes?: Partial<CategoryNotes>
      }
  /**
   * 内核调整：`{ values, why }`。`boundaries` 不在这里——只有用户能改。
   *
   * `name` 是旧日志的兼容位：新工具把名字放在 `persona.name`。
   */
  kernel?: { name?: string; values?: Record<string, number>; why?: string }
  /** 第一人称自述：此刻的感受、心境、说话习惯想往哪变。 */
  feel?: SelfReport
}

/** `applyNote` 的结果：新状态 + 一句要递出去的话（有没有写成）。 */

const SELF_INTRO_KEYS = ['name', 'identity', 'relationship', 'origin', 'appearance'] as const

/** 只有字段真的变了才换引用，并记下这次是谁写的。 */
function mergeSelfIntro(
  persona: PersonaState,
  patch: Partial<Pick<SelfIntro, 'name' | 'identity' | 'relationship' | 'origin' | 'appearance'>>,
  at: number,
  source: 'self' | 'user' | 'generated',
): PersonaState {
  const current = persona.selfIntro
  const nextFields = {
    name: patch.name ?? current?.name ?? '',
    identity: patch.identity ?? current?.identity ?? '',
    relationship: patch.relationship ?? current?.relationship ?? '',
    origin: patch.origin ?? current?.origin ?? '',
    appearance: patch.appearance ?? current?.appearance ?? '',
  }
  const changed = SELF_INTRO_KEYS.some((key) => nextFields[key] !== (current?.[key] ?? ''))
  if (!changed) return persona
  const empty = Object.values(nextFields).every((value) => value === '')
  return {
    ...persona,
    selfIntro: empty
      ? null
      : {
          ...nextFields,
          at,
          source,
          evidence: source === 'generated' ? [...(current?.evidence ?? [])] : [],
        },
    profileAt: at,
    updatedAt: at,
  }
}

/** 只改四类说明里显式传上来的那几栏；其余保留。 */
function mergeCategoryNotes(
  persona: PersonaState,
  patch: Partial<CategoryNotes>,
  at: number,
): PersonaState {
  let changed = false
  const nextNotes = { ...persona.categoryNotes }
  for (const key of ['emotion', 'mood', 'character', 'voice'] as const) {
    if (patch[key] === undefined) continue
    const value = normalizeDocText(patch[key])
    if (value !== nextNotes[key]) {
      nextNotes[key] = value
      changed = true
    }
  }
  if (!changed) return persona
  return { ...persona, categoryNotes: nextNotes, profileAt: at, updatedAt: at }
}

/**
 * 把一条人设记述并进人设。
 *
 * 两条路各管各的：人格文档走 `document`（**只覆盖**，它就是"最新那一版我是谁"），
 * 内核走 `applyKernelNote`（有天花板、留快照、可回滚）。
 * 顺序不重要——两者碰的是 `PersonaState` 上互不相交的字段。
 *
 * ## 2026-12-02：取消"用户定的就不许模型改"（那个闸门是错的）
 *
 * 前一天我在这里加过一个闸门：`source === 'user'` 时模型改写不生效。
 * 用户当场纠正：
 *
 * > 「人格用户初始化，然后后续大模型自己调整，而不是只能用户自己调整」
 *
 * 对。人格的生命流程是「**用户给起点 → 它自己维护**」。
 * 那道闸门等于说"用户改过一次之后，它就再也不能成长了"——那不是保护，是把人格冻住。
 *
 * 现在改成：**谁最后改的，`source` 就是谁**。用户改 → `user`；它自己改 → `self`。
 * 两者都能写，`source` 只用来在面板上标明"这份现在归谁"，不再有任何拦截力。
 *
 * ## 那"用户调好的人格被随手冲掉"怎么办
 *
 * 不靠写入层拦，靠三处约束（都在别处）：
 *  1. `inner_note` 的工具描述写明"人格是慢变量，不要为了一轮方便重写"；
 *  2. 重生成时 prompt 里带 `previous`，并明确要求"只改需要改的"；
 *  3. `fold.ts` 在它改人格时记一条日志——**留痕，不拦截**。
 *
 * 这个取舍的道理：人格要是只能被用户改，那它就不是人格，是一份配置文件。
 */
export function applyNote(
  persona: PersonaState,
  note: PersonaNote,
  at: number,
  t: MindTunables,
  source: 'self' | 'user' | 'generated' = 'self',
): PersonaState {
  let next = persona
  if (typeof note.persona === 'string') {
    // 旧日志：一份六小节文档。迁移成自我介绍 + 四类说明，绝不把旧日志丢掉。
    const text = normalizeDocText(note.persona)
    if (text !== '') {
      const doc: PersonaDoc = { text, at, source: 'self', evidence: [] }
      const legacy = legacyProfileFromDoc(doc, persona.selfIntro?.name ?? '', at)
      const current = persona.selfIntro
      let selfIntro = legacy.selfIntro
      if (selfIntro === null) selfIntro = current
      else if (selfIntro.name === '' && current?.name !== undefined) {
        selfIntro = { ...selfIntro, name: current.name }
      }
      const notes = { ...persona.categoryNotes }
      for (const key of ['emotion', 'mood', 'character', 'voice'] as const) {
        if (legacy.notes[key] !== '') notes[key] = legacy.notes[key]
      }
      next = { ...next, selfIntro, categoryNotes: notes, profileAt: at, updatedAt: at }
    }
  } else if (note.persona !== undefined) {
    const patch = note.persona
    const fields: Partial<Pick<SelfIntro, 'name' | 'identity' | 'relationship' | 'origin' | 'appearance'>> = {}
    for (const key of SELF_INTRO_KEYS) {
      if (typeof patch[key] === 'string') fields[key] = normalizeDocText(patch[key])
    }
    if (Object.keys(fields).length > 0) next = mergeSelfIntro(next, fields, at, source)
    if (patch.notes !== undefined) next = mergeCategoryNotes(next, patch.notes, at)
  }
  if (note.kernel !== undefined) {
    // 旧日志里的 `kernel.name`：它现在属于自我介绍，不能再悄悄丢掉。
    const name = typeof note.kernel.name === 'string' ? note.kernel.name.trim() : ''
    if (name !== '') next = mergeSelfIntro(next, { name }, at, source)
    next = applyKernelNote(next, { ...(note.kernel.values === undefined ? {} : { values: note.kernel.values }), ...(note.kernel.why === undefined ? {} : { why: note.kernel.why }) }, at, t)
  }
  return next
}

/**
 * 这份人格是谁写的（`self` / `generated` / `user`）。
 *
 * **它只用来展示，没有任何拦截力**（2026-12-02 起）。想判"能不能改"的调用方
 * 请重新想一遍：人格就是它自己的，它想改就能改。
 */
export function selfIntroSourceOf(persona: PersonaState): 'self' | 'generated' | 'user' | null {
  return persona.selfIntro === null ? null : persona.selfIntro.source
}

/** 用户给的 persona.md 直接接管内核（这不算演化，不写快照）。 */
export function adoptKernel(
  persona: PersonaState,
  kernel: { name?: string; values?: Record<string, number>; boundaries?: string[] },
  at: number,
): PersonaState {
  let next: PersonaState = {
    ...persona,
    kernel: {
      values: { ...persona.kernel.values, ...(kernel.values ?? {}) },
      boundaries: kernel.boundaries ?? persona.kernel.boundaries,
    },
    updatedAt: at,
  }
  const name = typeof kernel.name === 'string' ? kernel.name.trim() : ''
  if (name !== '') next = mergeSelfIntro(next, { name }, at, 'user')
  return next
}

/** 把硬边界拿出来单独展示（它们是唯一不许自动变的东西）。 */
export function boundariesOf(persona: PersonaState): string[] {
  return persona.kernel.boundaries
}

/** 给面板/命令看的几行中文。 */
export function describePersona(persona: PersonaState, t: MindTunables): string[] {
  const lines: string[] = []
  const v = persona.voice
  lines.push(
    `语气：简洁 ${v.brevity.toFixed(2)} / 温度 ${v.warmth.toFixed(2)} / 直给 ${v.directness.toFixed(2)}（区间 ±${t.voiceDrift}）`,
  )
  // 自我认知那一节删掉了（2026-11-24）：它列的是 `traits`——从自评提炼的东西。
  // 现在"它是什么样的人"由 `character.ts` 的行为五维回答，那条线看面板。
  // 内核改由它自己调（`inner_note.kernel`），历史在 `kernelHistory` 里。
  // 这些话是给人看的：不用"沉淀""年尺度"这类内部说法
  const kernelKeys = Object.keys(persona.kernel.values)
  lines.push(
    kernelKeys.length === 0
      ? '内核：还没定下来（这类东西一年才可能动一次）'
      : `内核：${kernelKeys.map((k) => `${k}=${persona.kernel.values[k]}`).join('、')}`,
  )
  if (persona.kernelHistory.length > 0) {
    lines.push(`内核变化历史：${persona.kernelHistory.length} 条（可回滚）`)
  }
  if (persona.kernel.boundaries.length > 0) {
    lines.push(`硬边界（永不自动变）：${persona.kernel.boundaries.join('；')}`)
  }
  return lines
}
