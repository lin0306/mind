/**
 * 初始状态与状态规范化。
 *
 * 为什么需要 `normalize`：
 * 会话投影的 `stateSchema`（zod）会**剥掉未声明的键**，而且跨会话持久层是磁盘 JSON，
 * 可能来自更老的版本。任何一个字段缺失，都会表现为"插件看起来在跑，但某一块永远是空的"。
 * 所以：**读进来先 normalize，写完再落盘**。
 */

import { DEFAULT_TUNABLES, type MindTunables } from './config.js'
import { emptyCharacter } from './character.js'
import type {
  AffectState,
  BigFiveAxis,
  CategoryKey,
  CategoryNotes,
  CharacterState,
  HistoryRecord,
  MemoryEntry,
  MemoryState,
  MindPersist,
  MindState,
  MindStats,
  PersonaState,
  ProgressState,
  SelfIntro,
  VoiceState,
  PersonaDoc,
} from './types.js'
import { PERSONA_SECTIONS, emptyCategoryNotes } from './types.js'

/** 初始情感：就在基线上，没有情绪。 */
export function emptyAffect(t: MindTunables, now: number): AffectState {
  return {
    baseline: { ...t.baseline },
    current: { ...t.baseline },
    mood: { ...t.baseline },
    emotions: [],
    updatedAt: now,
  }
}

// `emptyThought` 已删（2026-11-29）：思想层整个删掉了，见 types.ts 里那段说明。

/** 初始说话习惯：不短不长，不过分热情，不绕弯，不多也不少给。 */
export function emptyVoice(): VoiceState {
  return { brevity: 0.5, warmth: 0.5, directness: 0.5, initiative: 0.5, rigor: 0.5, candor: 0.5 }
}

/** 初始人设：内核为空（等用户填 persona.md），没有任何自我认知。 */
export function emptyPersona(now: number): PersonaState {
  return {
    voice: emptyVoice(),
    relation: { turns: 0, thanks: 0, pushbacks: 0, firstSeenAt: now, lastSeenAt: now },
    kernel: { values: {}, boundaries: [] },
    kernelHistory: [],
    // 它还没写过自我介绍（注入侧的四类仍然照常注入，只是没有身份这段）
    selfIntro: null,
    categoryNotes: emptyCategoryNotes(),
    profileAt: 0,
    driftCount: 0,
    updatedAt: now,
  }
}

/**
 * 老档案里那些"不属于任何会话"的条目的落脚点。
 *
 * v1.x/v2.0 有一份跨会话的全局库，v2.0 还有按工作区分的短期池——里面的条目都没有
 * `sessionId`。改型之后一条记忆必须有家，所以给它们这个假会话 id，而不是丢掉。
 *
 * 它是**如实的标注**，不是编造：面板上会写"早先的（早于按会话记录）"，
 * 意思是"这些不是你现在这几段对话说的"。用户看得见、查得到、删得掉。
 */
export const LEGACY_SESSION = 'legacy'

/** 初始记忆：一张空表（短期层与全局库都已删除，2026-11-24 / 2026-11-26）。 */
export function emptyMemory(now: number): MemoryState {
  return {
    entries: [],
    // "这一段已经进过日记的条目"是**一等字段**：它必须在状态里完整地出生、被规范化接住、
    // 被后续事件看见（理由见 types.ts 的 `digested`）。
    digested: [],
    pendingSignals: 0,
    forgotten: [],
    updatedAt: now,
  }
}

/** 初始折叠观察。 */
export function emptyProgress(turn: number): ProgressState {
  return {
    lastToolError: null,
    consecutiveErrors: 0,
    lastAssistantChars: 0,
    notesThisTurn: 0,
    toolCallsThisTurn: 0,
    turn,
    // 步计数**单位是步不是轮**，所以从 0 起（`turn/start` 也会把它归零）
    steps: 0,
    summaryDue: false,
    summaryReason: null,
    // 性格证据的本回合临时统计（回合结束就清）
    toolNamesThisTurn: [],
    newToolsThisTurn: 0,
    pushbackThisTurn: false,
    verifiedThisTurn: false,
    claimedDoneThisTurn: false,
    seenTools: [],
  }
}

// `emptyExpress` 已删（2026-12-01）：表达层整层不做，见 types.ts 里 `SituationKind` 那段说明。

/**
 * 规范化性格（老状态没有这一项：回落成"全都是 0.5、零证据"）。
 *
 * 数值夹在 0..1、证据数不能是负的：这份数据会被面板画成条，
 * 越界值画出来就是一条错到边上的条，比缺字段更难发现。
 */
export function normalizeCharacter(raw: unknown): CharacterState {
  const o = (raw ?? {}) as Record<string, unknown>
  const axis = (key: string): BigFiveAxis => {
    const item = (o[key] ?? {}) as Record<string, unknown>
    const value = num(item['value'], 0.5)
    const evidence = num(item['evidence'], 0)
    return {
      value: Math.min(Math.max(value, 0), 1),
      evidence: Math.max(0, Math.floor(evidence)),
    }
  }
  return {
    conscientiousness: axis('conscientiousness'),
    stability: axis('stability'),
    openness: axis('openness'),
    extraversion: axis('extraversion'),
    agreeableness: axis('agreeableness'),
  }
}

// `normalizeActions` 已删（2026-11-29）：动作日志不做，见 types.ts 里 `ActionRecord` 那段说明。
// `emptyExpress` / `normalizeExpress` / `SITUATION_KINDS` / `MAX_EPISODES` 已删（2026-12-01）：
// 表达层整层不做，见 types.ts 里 `SituationKind` 那段说明。老档案里的 `express` 键折叠时直接忽略。

/**
 * 规范化变化历史（2026-12-22 新增）。
 *
 * 旧状态里没有这个字段 → 空数组（不补假历史）；来自 JSON 的脏条目宁可丢掉，
 * 也不许让面板读到"看着像数字、其实不是"的东西。
 */
function normalizeHistory(raw: unknown, t: MindTunables): HistoryRecord[] {
  const out: HistoryRecord[] = []
  for (const item of arr<unknown>(raw)) {
    if (item === null || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const at = num(o['at'], Number.NaN)
    if (!Number.isFinite(at)) continue
    const source = str(o['source'])
    switch (o['kind']) {
      case 'emotion': {
        const emotions = arr<unknown>(o['emotions'])
          .map((entry) => {
            const e = (entry ?? {}) as Record<string, unknown>
            const word = str(e['word'])
            if (word === '') return null
            return { word, strength: Math.min(Math.max(num(e['strength'], 0), 0), 1) }
          })
          .filter((entry): entry is { word: string; strength: number } => entry !== null)
        out.push({ kind: 'emotion', at, source, emotions })
        break
      }
      case 'mood': {
        out.push({ kind: 'mood', at, source, mood: vec(o['mood'], t.baseline) })
        break
      }
      case 'character': {
        out.push({ kind: 'character', at, source, character: normalizeCharacter(o['character']) })
        break
      }
      case 'voice': {
        const v = (o['voice'] ?? {}) as Record<string, unknown>
        const fallback = emptyVoice()
        out.push({
          kind: 'voice',
          at,
          source,
          voice: {
            brevity: num(v['brevity'], fallback.brevity),
            warmth: num(v['warmth'], fallback.warmth),
            directness: num(v['directness'], fallback.directness),
            initiative: num(v['initiative'], fallback.initiative),
            rigor: num(v['rigor'], fallback.rigor),
            candor: num(v['candor'], fallback.candor),
          },
        })
        break
      }
      default:
        // 认不出的类别直接丢（将来删了某类，老状态也不会炸）
        break
    }
  }
  return out
}

/** 会话状态根。 */
export function emptyState(t: MindTunables = DEFAULT_TUNABLES, now = 0): MindState {
  return {
    affect: emptyAffect(t, now),
    persona: emptyPersona(now),
    memory: emptyMemory(now),
    character: emptyCharacter(),
    // 空串 = 还没拿到会话头（适配层在 `init` 里按 cwd 填）。它不随时间变化。
    workspace: '',
    // 同上：会话 id 也由会话头填，拿不到就是空串（这时未分组会话的记忆不标出处）。
    session: '',
    progress: emptyProgress(0),
    // 四类变化历史（2026-12-22）：新会话从空开始；由 apply 边折边记。
    history: [],
    pulses: [],
    folded: 0,
    updatedAt: now,
  }
}

/** 初始累计统计。 */
export function emptyStats(): MindStats {
  return {
    sessions: 0,
    turns: 0,
    pulses: 0,
    notes: 0,
    recalls: 0,
    kernelChanges: 0,
    proactive: 0,
    lastProactiveAt: 0,
  }
}

/** 跨会话持久层的初始内容。 */
export function emptyPersist(now = 0, t: MindTunables = DEFAULT_TUNABLES): MindPersist {
  return {
    version: 1,
    persona: emptyPersona(now),
    baseline: { ...t.baseline },
    memory: emptyMemory(now),
    character: emptyCharacter(),
    stats: emptyStats(),
    savedAt: now,
  }
}

// ─────────────────────────────────────────────────────────
// 规范化：把任何来源的数据收敛成合法的完整形状
// ─────────────────────────────────────────────────────────

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

function arr<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : []
}

function vec(v: unknown, fallback: { valence: number; arousal: number; dominance: number }) {
  const o = (v ?? {}) as Record<string, unknown>
  return {
    valence: num(o['valence'], fallback.valence),
    arousal: num(o['arousal'], fallback.arousal),
    dominance: num(o['dominance'], fallback.dominance),
  }
}

/**
 * 人格正文的规范化：**只裁首尾空白、把连续空行压成一个，绝不压平换行**。
 *
 * 这一句是 2026-12-01 重做的直接目标之一。旧版 `applyNote` 里写的是
 * `.replace(/\s+/g, ' ')`——那是"两三句自我介绍"时代的处理，一行正好；
 * 而人格文档靠换行分小节，压平之后就是一行 800 字的糊，结构全没了。
 *
 * 归一化连续空行是为了防另一个方向的浪费：模型写文档时容易多敲空行，
 * 那些空行会一路进提示词，白占预算。
 */
export function normalizeDocText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 规范化人格文档。
 *
 * 只需要**正文非空 + 写于何时**；正文空、时间不是正数都当成"没写过"（null）——
 * 注入侧据此回退到按六轴拼的规则文案，而不是拿一段空话当人格。
 *
 * `source` 缺省是 `'self'`：老档案里那份确实是它自己写的，标 self 是**如实**，不是妥协。
 * `evidence` 只在生成路径上有值，缺省空数组。
 */
export function normalizePersonaDoc(raw: unknown): PersonaDoc | null {
  if (raw === null || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const text = normalizeDocText(o['text'])
  if (text === '') return null
  const at = num(o['at'], 0)
  if (!Number.isFinite(at) || at <= 0) return null
  const source = o['source']
  const evidence = Array.isArray(o['evidence'])
    ? o['evidence'].filter((id): id is string => typeof id === 'string' && id.trim() !== '').slice(0, 60)
    : []
  return {
    text,
    at,
    source: source === 'generated' || source === 'user' ? source : 'self',
    evidence,
  }
}

/** 规范化自我介绍：字段非空 + 有效时间才算写过；绝不把空串当作"一份自我介绍"。 */
export function normalizeSelfIntro(raw: unknown, now: number): SelfIntro | null {
  if (raw === null || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const text = (key: string): string => normalizeDocText(o[key])
  const intro = {
    name: text('name'),
    identity: text('identity'),
    relationship: text('relationship'),
    origin: text('origin'),
    appearance: text('appearance'),
  }
  if (Object.values(intro).every((value) => value === '')) return null
  const at = num(o['at'], now)
  const source = o['source']
  const evidence = Array.isArray(o['evidence'])
    ? o['evidence'].filter((id): id is string => typeof id === 'string' && id.trim() !== '').slice(0, 60)
    : []
  return {
    ...intro,
    at: at > 0 ? at : now,
    source: source === 'generated' || source === 'user' ? source : 'self',
    evidence,
  }
}

/** 规范化四类说明。字段一律物化成字符串（缺失 = 空，不能是 undefined）。 */
export function normalizeCategoryNotes(raw: unknown): CategoryNotes {
  const o = (raw ?? {}) as Record<string, unknown>
  return {
    emotion: normalizeDocText(o['emotion']),
    mood: normalizeDocText(o['mood']),
    character: normalizeDocText(o['character']),
    voice: normalizeDocText(o['voice']),
  }
}

/** 从旧文档里找名字（「我叫小希，…」）——只认这个明确句式，猜出来的名字宁可不要。 */
function legacyNameOf(text: string): string {
  const matched = /我叫\s*([^，,。！？!?\n；;]{1,20})/.exec(text)
  return matched?.[1]?.trim() ?? ''
}

/** 从旧文档里找关系词。拿不准就空着；这只是迁移的起点，不冒充完整身份。 */
function legacyRelationshipOf(text: string): string {
  const found = [...new Set(text.match(/同伴|合作者|搭档|朋友|伙伴|恋人|主人|助手|同事/g) ?? [])]
  return found.join('、')
}

/** 没写小节标题的旧文本：按句子粗分到四类。宁可粗，不许把用户的文本丢掉。 */
function classifyLegacySentence(sentence: string): CategoryKey {
  if (/(说话|语气|措辞|口吻|用语|口头禅|可爱|绕弯|直给|词)/.test(sentence)) return 'voice'
  if (/(脾气|情绪|生气|发火|不耐烦|委屈|难过|烦躁|紧张|害怕|开心|愉快|火大|崩溃)/.test(sentence)) {
    return 'emotion'
  }
  if (/(心境|底色|低落|平静|松弛|消沉|恢复|状态一直)/.test(sentence)) return 'mood'
  return 'character'
}

function notesFromSentences(text: string, into: CategoryNotes): void {
  const sentences = text
    .split(/(?<=[。！？!?；;])|\n+|——/)
    .map((line) => line.replace(/^[-*·・]\s*/, '').trim())
    .filter((line) => line !== '')
  for (const sentence of sentences) {
    // 身份句已经拆进自我介绍固定字段，不再塞进四类说明冒充行为/风格。
    if (/^我叫/.test(sentence)) continue
    const key = classifyLegacySentence(sentence)
    into[key] = into[key] === '' ? `- ${sentence}` : `${into[key]}\n- ${sentence}`
  }
}

export interface LegacyProfile {
  selfIntro: SelfIntro | null
  notes: CategoryNotes
}

/**
 * 旧 `PersonaDoc` → 新的自我介绍 + 四类说明。
 *
 * 有 `##` 小节的按小节归；没有小节的（真机上那份一大段）按句子粗分。身份字段只从
 * 明确句式（「我叫…」）和关系词里拿，拿不准就空着——**迁移不是编造**。
 */
export function legacyProfileFromDoc(
  doc: PersonaDoc | null,
  kernelName: string,
  now: number,
): LegacyProfile {
  if (doc === null) {
    return {
      selfIntro:
        kernelName === ''
          ? null
          : {
              name: kernelName,
              identity: '',
              relationship: '',
              origin: '',
              appearance: '',
              at: now,
              source: 'user',
              evidence: [],
            },
      notes: emptyCategoryNotes(),
    }
  }

  const notes = emptyCategoryNotes()
  const lines = doc.text.split(/\r?\n/)
  const preamble: string[] = []
  const sections = new Map<string, string[]>()
  let current: string | null = null
  let sawHeading = false

  for (const rawLine of lines) {
    const line = rawLine.trim()
    const heading = /^#{1,6}\s*(.+?)\s*$/.exec(line)
    if (heading !== null) {
      const title = heading[1] ?? ''
      const known = PERSONA_SECTIONS.find((section) => section.title === title)
      current = known?.key ?? null
      sawHeading = true
      if (current !== null) {
        const bucket = sections.get(current) ?? []
        bucket.push('')
        sections.set(current, bucket)
      }
      continue
    }
    if (line === '') continue
    if (current === null) preamble.push(line)
    else sections.get(current)?.push(line)
  }

  if (!sawHeading) {
    notesFromSentences(doc.text, notes)
  } else {
    if (preamble.length > 0) notesFromSentences(preamble.join('\n'), notes)
    const categoryOfSection: Record<string, CategoryKey> = {
      think: 'character',
      voice: 'voice',
      banned: 'voice',
      temper: 'emotion',
      likes: 'character',
      contradiction: 'character',
    }
    for (const [key, linesInSection] of sections) {
      const target = categoryOfSection[key]
      if (target === undefined) continue
      const body = normalizeDocText(linesInSection.join('\n'))
      if (body === '') continue
      notes[target] = notes[target] === '' ? body : `${notes[target]}\n${body}`
    }
  }

  const name = legacyNameOf(doc.text) || kernelName
  const relationship = legacyRelationshipOf(doc.text)
  const selfIntro: SelfIntro | null =
    name === '' && relationship === ''
      ? null
      : {
          name,
          identity: '',
          relationship,
          origin: '',
          appearance: '',
          at: doc.at,
          source: doc.source,
          evidence: [...doc.evidence],
        }
  return { selfIntro, notes }
}

/** 规范化人设。 */
export function normalizePersona(raw: unknown, now: number, extraLegacyDoc?: unknown): PersonaState {
  const fallback = emptyPersona(now)
  const o = (raw ?? {}) as Record<string, unknown>
  const voice = (o['voice'] ?? {}) as Record<string, unknown>
  const relation = (o['relation'] ?? {}) as Record<string, unknown>
  const kernel = (o['kernel'] ?? {}) as Record<string, unknown>
  const values = (kernel['values'] ?? {}) as Record<string, unknown>
  const cleanValues: Record<string, number> = {}
  for (const [k, v] of Object.entries(values)) {
    const n = num(v, Number.NaN)
    if (Number.isFinite(n)) cleanValues[k] = n
  }
  // 新字段优先；没有才从旧 `document` / `selfPortrait` / `thought.selfPortrait` 迁移。
  // 两个不同的家同时存在时，按"新位置已经写过就以它为准"处理——重放不能用旧文本
  // 盖掉后来改过的话。
  const kernelName = str(kernel['name'])
  const hasSelfIntro = Object.prototype.hasOwnProperty.call(o, 'selfIntro')
  const hasNotes = Object.prototype.hasOwnProperty.call(o, 'categoryNotes')
  const legacyDoc = normalizePersonaDoc(o['document'] ?? o['selfPortrait'] ?? extraLegacyDoc)
  const legacy = legacyProfileFromDoc(legacyDoc, kernelName, now)
  const selfIntro = hasSelfIntro ? normalizeSelfIntro(o['selfIntro'], now) : legacy.selfIntro
  const categoryNotes = hasNotes ? normalizeCategoryNotes(o['categoryNotes']) : legacy.notes

  return {
    voice: {
      brevity: num(voice['brevity'], fallback.voice.brevity),
      warmth: num(voice['warmth'], fallback.voice.warmth),
      directness: num(voice['directness'], fallback.voice.directness),
      // 老档案里没有这一根：缺就退回出厂 0.5，不替历史编一个值
      initiative: num(voice['initiative'], fallback.voice.initiative),
      // 2026-11-23 新增的两根：同上，缺就退回 0.5
      rigor: num(voice['rigor'], fallback.voice.rigor),
      candor: num(voice['candor'], fallback.voice.candor),
    },
    // `traits` 已删（2026-11-24）：自评提炼的自我认知，面板与内核都不用它了
    relation: {
      turns: num(relation['turns'], 0),
      thanks: num(relation['thanks'], 0),
      pushbacks: num(relation['pushbacks'], 0),
      firstSeenAt: num(relation['firstSeenAt'], now),
      lastSeenAt: num(relation['lastSeenAt'], now),
    },
    kernel: {
      values: cleanValues,
      boundaries: arr<unknown>(kernel['boundaries']).map((b) => str(b)).filter(Boolean),
    },
    kernelHistory: arr<unknown>(o['kernelHistory']).map((h) => {
      const s = (h ?? {}) as Record<string, unknown>
      return {
        at: num(s['at'], 0),
        reason: str(s['reason']),
        evidence: arr<unknown>(s['evidence']).map((e) => str(e)),
        values: (s['values'] ?? {}) as Record<string, number>,
      }
    }),
    selfIntro,
    categoryNotes,
    profileAt: num(o['profileAt'], selfIntro?.at ?? 0),
    driftCount: num(o['driftCount'], 0),
    updatedAt: num(o['updatedAt'], now),
  }
}

/** 规范化情感。 */
export function normalizeAffect(raw: unknown, t: MindTunables, now: number): AffectState {
  const o = (raw ?? {}) as Record<string, unknown>
  const base = vec(o['baseline'], t.baseline)
  return {
    baseline: base,
    current: vec(o['current'], base),
    mood: vec(o['mood'], base),
    emotions: arr<unknown>(o['emotions'])
      .map((e) => {
        const s = (e ?? {}) as Record<string, unknown>
        const word = str(s['word'])
        if (!word) return null
        return {
          word,
          strength: num(s['strength'], 0),
          at: num(s['at'], now),
          count: num(s['count'], 1),
        }
      })
      .filter((x): x is AffectState['emotions'][number] => x !== null),
    updatedAt: num(o['updatedAt'], now),
  }
}

// `normalizeThought` 已删（2026-11-29）：思想层整个砍掉，见 types.ts 里那段说明。
// 它当年唯一还在工作的那一支是 `selfPortrait`，已经搬进 `normalizePersonaDoc`（上面）。

/**
 * 老档案里没有 `scope` 这个字段：按"它住在哪个名单里 + `ws` 当年是什么意思"补出来。
 *
 * v1.x 是靠 `ws` 的四态**猜**归属的；v2.0 把归属写成字段，所以这里要把老条目补上。
 * 补出来的只是"它本来就该算哪一层"，不是给它编一段故事。
 */
/**
 * 规范化记忆（2026-11-26 改型：一张平表）。
 *
 * 老档案有几种形状要接住：`{ session, global }` 两层、更早的 `{ short, long }`、
 * 以及再早的单层。它们全部**搬进同一张 `entries`**，一条不丢：
 * - 条目身上有 `ws` 就照旧留着（那是"这个会话属于哪个工作区"的冗余）；
 * - 条目身上没有 `sessionId`（老档案的"全局偏好"、跨会话那份）→ 补 **`LEGACY_SESSION`**。
 *
 * 为什么补 `legacy` 而不是丢掉：丢了就是用户的记忆凭空消失。补一个叫「早先的」的会话，
 * 它至少**还看得见、还查得到、还能被删**，而且面板上会诚实地写着"不是这几段对话说的"。
 *
 * 搬完 `session` / `global` 这两个键就不再读也不再写。老文件留在盘上不动（不删用户的数据）。
 */
export function normalizeMemory(raw: unknown, now: number): MemoryState {
  const o = (raw ?? {}) as Record<string, unknown>
  const entry = (v: unknown): MemoryEntry | null => {
    const s = (v ?? {}) as Record<string, unknown>
    const text = str(s['text'])
    if (!text) return null
    const kind = str(s['kind'], 'fact')
    // `ws` 三档逐字保留：`null` = 未分组会话、`''` = 显式全局（老档案的偏好）、
    // 缺省 = 当年还没有这个字段。面板靠这三档分组，折平了就分不出来了。
    const ws = typeof s['ws'] === 'string' || s['ws'] === null ? (s['ws'] as string | null) : undefined
    // 会话 id：**必有**。老条目没有就归到 legacy。
    const sessionId =
      typeof s['sessionId'] === 'string' && s['sessionId'] !== '' ? s['sessionId'] : LEGACY_SESSION
    return {
      id: str(s['id'], `m${Math.round(num(s['createdAt'], now))}`),
      kind: (['fact', 'agreement', 'preference', 'lesson'] as const).includes(kind as 'fact')
        ? (kind as 'fact' | 'agreement' | 'preference' | 'lesson')
        : ('fact' as const),
      text,
      importance: num(s['importance'], 0.5),
      hits: num(s['hits'], 0),
      createdAt: num(s['createdAt'], now),
      lastAt: num(s['lastAt'], now),
      because: str(s['because']),
      sessionId,
      // `ws` 缺省就真的缺省——"当年没有这个字段"是一种要如实留下的状态，不补空串。
      ...(ws !== undefined ? { ws } : {}),
      // 谁写的：`self` = 它自己写的（缺省 = 从用户原话里摘的），`digest` = 收尾时按规则拼的。
      ...(s['origin'] === 'self' || s['origin'] === 'heard' || s['origin'] === 'digest'
        ? { origin: s['origin'] as NonNullable<MemoryEntry['origin']> }
        : {}),
      // 写在第几个事件上（可回到日志）。不接住就等于没有。
      ...(typeof s['seq'] === 'number' && Number.isFinite(s['seq']) ? { seq: s['seq'] } : {}),
    }
  }
  // 一张表收几种老形状。**最新那一档出现时，更旧的都不再读**——
  // 否则一份"升级到一半"的档案（新旧字段并存）会把同一批条目读两遍，
  // 落盘之后表里就真的有两份了。优先级：entries > （session/short/global/long 兜底）。
  //
  // 顺序：`short` 在前——旧格式里它是手边最近的东西，搬到同一张表上该排最前。
  const newest = arr<unknown>(o['entries'])
  const fallback =
    newest.length > 0
      ? []
      : [
          ...arr<unknown>(o['short']),
          ...arr<unknown>(o['session']),
          ...arr<unknown>(o['global']),
          // `long` 是 v1.x 的名字：全局层已经有了就不读它（否则同一批条目读两遍）
          ...(arr<unknown>(o['global']).length > 0 ? [] : arr<unknown>(o['long'])),
        ]
  const entries = [...newest, ...fallback]
    .map((v) => entry(v))
    .filter((x): x is MemoryEntry => x !== null)

  return {
    entries,
    // 一律物化成数组（而不是留着 undefined）：规范化出来的形状必须是**完整**的，
    // 否则"某个字段悄悄不见了"这种事还会再来一次。
    digested: arr<unknown>(o['digested'])
      .filter((x): x is string => typeof x === 'string')
      .slice(-200),
    pendingSignals: num(o['pendingSignals'], 0),
    forgotten: arr<unknown>(o['forgotten'])
      .filter((x): x is string => typeof x === 'string')
      .slice(0, 500),
    updatedAt: num(o['updatedAt'], now),
  }
}

/** 规范化折叠观察。 */
export function normalizeProgress(raw: unknown, turn = 0): ProgressState {
  const o = (raw ?? {}) as Record<string, unknown>
  const err = o['lastToolError'] as Record<string, unknown> | null | undefined
  return {
    lastToolError:
      err && typeof err === 'object'
        ? { name: str(err['name']), turn: num(err['turn'], 0), at: num(err['at'], 0) }
        : null,
    consecutiveErrors: num(o['consecutiveErrors'], 0),
    lastAssistantChars: num(o['lastAssistantChars'], 0),
    notesThisTurn: num(o['notesThisTurn'], 0),
    toolCallsThisTurn: num(o['toolCallsThisTurn'], 0),
    turn: num(o['turn'], turn),
    // 步计数与「该总结了」：老档案里没有这几个字段，回落成"刚归零、不欠总结"。
    // **计数单位是步不是轮**——它和 `turn` 不是一回事（一次对话要走很多步）。
    steps: num(o['steps'], 0),
    summaryDue: o['summaryDue'] === true,
    summaryReason:
      o['summaryReason'] === 'steps' ||
      o['summaryReason'] === 'compaction' ||
      o['summaryReason'] === 'final' ||
      o['summaryReason'] === 'signal'
        ? o['summaryReason']
        : null,
    // 性格证据的本回合统计：老档案没有，回落成空
    toolNamesThisTurn: arr<unknown>(o['toolNamesThisTurn'])
      .map((item) => str(item))
      .filter((item) => item !== ''),
    newToolsThisTurn: num(o['newToolsThisTurn'], 0),
    pushbackThisTurn: o['pushbackThisTurn'] === true,
    verifiedThisTurn: o['verifiedThisTurn'] === true,
    claimedDoneThisTurn: o['claimedDoneThisTurn'] === true,
    seenTools: arr<unknown>(o['seenTools'])
      .map((item) => str(item))
      .filter((item) => item !== ''),
  }
}

/**
 * 规范化整个会话状态。
 * 投影 hydrate / 冷读 / 版本升级都走这里，保证拿到的永远是一个完整合法的对象。
 */
export function normalizeState(raw: unknown, t: MindTunables = DEFAULT_TUNABLES, now = 0): MindState {
  const o = (raw ?? {}) as Record<string, unknown>
  // 旧人格文档换过两次家：
  //   2026-11-29 之前住在 `thought.selfPortrait`（思想层删掉时搬出来）
  //   2026-11-29 ~ 2026-12-01 住在 `persona.selfPortrait`
  //   2026-12-01 起住在 `persona.document`
  // 2026-12-28 起住进自我介绍 + 四类说明；老位置只作为迁移来源。
  // 只有新字段不存在时才读老位置——重放不许用旧文本盖掉后来改过的话。
  const old = o['thought']
  const earlier = old !== null && typeof old === 'object'
    ? (old as Record<string, unknown>)['selfPortrait']
    : undefined
  const persona = normalizePersona(o['persona'], now, earlier)
  return {
    affect: normalizeAffect(o['affect'], t, now),
    persona,
    memory: normalizeMemory(o['memory'], now),
    // 老状态没有表达层（2026-11-23 才加）：回落成"没发生过任何情境转变"，不炸
    // 老状态里的 `express`（表达层）已不做：读的时候**直接忽略**，不迁移、不报错。
    // 老状态没有性格（2026-11-23 才加）：回落成"全都是 0.5、零证据"（等于"还不知道"）
    character: normalizeCharacter(o['character']),
    // 四类变化历史（2026-12-22 新增）：老状态没有就是空，不补假历史。
    history: normalizeHistory(o['history'], t),
    // 老状态没有 workspace：回落成空串（未知工作区 = 只认全局条目），不炸
    workspace: str(o['workspace']),
    // 老状态也没有会话 id：回落成空串（这时未分组会话的记忆不标出处，是坦白不是编造）
    session: str(o['session']),
    progress: normalizeProgress(o['progress']),
    pulses: arr<unknown>(o['pulses'])
      .map((p) => {
        const s = (p ?? {}) as Record<string, unknown>
        const word = str(s['word'])
        if (!word) return null
        return {
          at: num(s['at'], 0),
          word,
          kind: str(s['kind'], 'idle') as MindState['pulses'][number]['kind'],
          because: str(s['because']),
          strength: num(s['strength'], 0),
        }
      })
      .filter((x): x is MindState['pulses'][number] => x !== null),
    folded: num(o['folded'], 0),
    updatedAt: num(o['updatedAt'], now),
  }
}

/** 规范化跨会话持久层。 */
export function normalizePersist(
  raw: unknown,
  now = 0,
  t: MindTunables = DEFAULT_TUNABLES,
): MindPersist {
  const o = (raw ?? {}) as Record<string, unknown>
  const stats = (o['stats'] ?? {}) as Record<string, unknown>
  return {
    version: num(o['version'], 1),
    persona: normalizePersona(o['persona'], now),
    baseline: vec(o['baseline'], t.baseline),
    memory: normalizeMemory(o['memory'], now),
    character: normalizeCharacter(o['character']),
    stats: {
      sessions: num(stats['sessions'], 0),
      turns: num(stats['turns'], 0),
      pulses: num(stats['pulses'], 0),
      notes: num(stats['notes'], 0),
      recalls: num(stats['recalls'], 0),
      kernelChanges: num(stats['kernelChanges'], 0),
      proactive: num(stats['proactive'], 0),
      lastProactiveAt: num(stats['lastProactiveAt'], 0),
    },
    savedAt: num(o['savedAt'], now),
  }
}

/** 只保留需要跨会话带走的部分。 */
export function toPersist(state: MindState, stats: MindStats, now: number): MindPersist {
  return {
    version: 1,
    persona: state.persona,
    baseline: state.affect.baseline,
    character: state.character,
    // `digested` 是**这一次会话进行到哪了**，不是记忆本身，所以落盘前清掉（下个会话没有
    // "这一段"）：档案是"这些记忆现在长什么样"的快照。注意这**不是**"可以随便丢"的理由——
    // 运行时它必须完整活着（规范化要接住），丢的只是档案里那一份。
    // 三层（短期 / 本会话日记 / 全局）都原样带走；
    // 下一个会话要不要读其中某一层，由 `adopt` 决定（它只带回全局层，日记不跨会话串味）。
    memory: { ...state.memory, digested: [] },
    stats,
    savedAt: now,
  }
}

/** 调试用：这份配置是否是默认值（面板上标「默认」）。 */
export function isDefaultTunables(t: MindTunables): boolean {
  return JSON.stringify(t) === JSON.stringify(DEFAULT_TUNABLES)
}
