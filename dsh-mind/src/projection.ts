/**
 * 会话投影：状态的**唯一**正统载体。
 *
 * 三条纪律（违反任何一条，状态就不再可回放）：
 * 1. `apply` 同步、纯：时间一律取 `event.time`，**从不调用 `Date.now()`**；
 * 2. 对无关事件**返回同一个状态引用**（注册表用 `Object.is` 做第一层闸门，
 *    引用不变即零下游工作。它会拿到 `assistant/stream` 这类高频事件，那些必须原样返回）；
 * 3. 没有写入 API —— 想改状态只能改"会话日志里的事件"，再由 `apply` 折出来。
 *    所以 `inner_note` 这类动作不需要新事件类型：它天然落在 `tool/call` 事件里。
 */

import {
  KIND_LABEL,
  applyEvent,
  AXIS_LABEL,
  describeEmotions,
  describeMemory,
  describePersona,
  dominantEmotion,
  emptyState,
  LEGACY_SESSION,
  memoryCounts,
  normalizeState,
  allWords,
  tensionOf,
  wordOf,
  type MemoryEntry,
  type HistoryRecord,
  type MemoryState,
  type MindState,
  type MindTunables,
  type SessionEventLike,
} from 'mind-core'
import {
  resolveModule,
  type Disposable,
  type ProjectionDefinition,
  type ProjectionHandle,
  type SessionProjectionsService,
} from './host.js'
import { logger } from './log.js'

/** 投影键。改折叠语义时必须同时 +1 `STATE_VERSION`。 */
export const PROJECTION_KEY = 'mind'
/**
 * 状态版本：宿主冷读会丢弃版本不匹配的持久行。
 *
 * v2：多了 `workspace`（工作区键）。老投影缓存里没有这个键，不升版本会被 zod
 * 的 `object()` 剥掉，于是"工作区永远为空"——而插件表面一切正常。
 *
 * v3：多了 `session`（会话 id）。同样的坑：不升版本，缓存里那份状态没有这个键，
 * 未分组会话写下的记忆就永远标不出出处。
 * v7（2026-12-22）：多了 `history`（四类变化历史）；折叠时会往里记，老状态的字段是缺的。
 */
export const STATE_VERSION = 7

/**
 * 会话状态里**必须**存在的顶层键（zod 降级 shim 与自检都用它）。
 *
 * 2026-11-29 去掉了 `thought` 与 `actions`：思想层整个砍掉、动作日志不做了。
 * 老会话的状态里还会有这两个键——`normalizeState` 不认它们，直接忽略，
 * 所以升级不需要迁移脚本，也不会因为"多了两个键"报错。
 */
export const STATE_KEYS = ['affect', 'persona', 'memory', 'character', 'history', 'workspace', 'session', 'progress', 'pulses', 'folded', 'updatedAt'] as const

/** zod 是否可用（诊断输出要如实报告）。 */
export const hasZod = (() => {
  const loaded = resolveModule('zod', 'zod')
  if (loaded === null || typeof loaded !== 'object') return false
  const z = loaded as Record<string, unknown>
  return typeof z['object'] === 'function'
})()

/**
 * 状态 schema。
 *
 * 用 zod 是**有代价**的：zod 的 `object()` 默认**剥掉未声明的键**，
 * 漏一个字段 = 每轮 hydrate 之后那份数据凭空消失，而插件表面还在正常工作。
 * 所以顶层八个数全声明，**内部一律 `z.any()`**——内部完整性由 core 的
 * `normalizeState` 负责（它本来就容忍缺字段与老版本数据）。
 * 另外有一条测试专盯这件事：`emptyState()` 过一遍 `parse` 再深比较。
 */
export function buildStateSchema(): unknown {
  const loaded = resolveModule('zod', 'zod')
  const z = (loaded as Record<string, (...args: any[]) => any> | null)?.['object'] ? (loaded as Record<string, any>) : null
  if (z === null) return fallbackSchema()

  try {
    const anyNode = z['any']?.()
    const numberNode = z['number']?.()
    if (anyNode === undefined || numberNode === undefined) return fallbackSchema()
    return z['object']?.({
      affect: anyNode,
      persona: anyNode,
      memory: anyNode,
      // 工作区键是字符串（空串 = 未知），用 string 节点而不是 any：
      // 它是要参与"本工作区 / 全局"判定的值，形状必须可预期
      workspace: z['string']?.() ?? anyNode,
      // 会话 id 同样是字符串（空串 = 拿不到头）。它只用来标"这条记忆是哪个会话写的"
      session: z['string']?.() ?? anyNode,
      progress: anyNode,
      // 表达层（`express`）2026-12-01 整层不做，所以这里**不声明**它。
      // zod 会剥掉未声明的键——这一次是**故意的**：老会话状态里那份 episodes
      // 本来就没用了，剥掉正好，而且不会报错（`normalizeState` 也不认它）。
      // 性格（从行为算的五维，带证据条数）
      character: anyNode,
      // 四类变化历史（2026-12-22）：内部完整性交给 core 的 normalizeState。
      history: anyNode,
      pulses: z['array']?.(anyNode) ?? anyNode,
      folded: numberNode,
      updatedAt: numberNode,
    })
  } catch {
    return fallbackSchema()
  }
}

/** zod 缺失时的浅校验：只确认顶层键都在。 */
function fallbackSchema(): unknown {
  return {
    parse(value: unknown): unknown {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('dsh-mind: 状态不是对象')
      }
      for (const key of STATE_KEYS) {
        if (!(key in (value as Record<string, unknown>))) {
          throw new TypeError(`dsh-mind: 状态缺键 ${key}`)
        }
      }
      return value
    },
    _dshMind: 'fallback',
  }
}

/**
 * 视图 schema。
 *
 * 契约要求 `wire` **同时**给 `viewSchema` 与 `view`（`ProjectionDefinition` 里它们是一个整体）：
 * 宿主把值交给客户端之前会先过 `viewSchema`。早先这里只写了 `view`，
 * 于是"客户端可见"这件事根本不成形——面板拿不到任何数据，而插件表面上一切正常。
 *
 * 视图是**中枢自己造的**形状（不是用户数据），所以校验从宽：zod 在就用 zod，
 * 不在就只查"有没有 sections 数组"。
 */
export function buildViewSchema(): unknown {
  const loaded = resolveModule('zod', 'zod')
  const z = (loaded as Record<string, (...args: any[]) => any> | null)?.['object']
    ? (loaded as Record<string, any>)
    : null
  if (z !== null) {
    try {
      const anyNode = z['any']?.()
      const arrayNode = z['array']?.(anyNode)
      // ⚠️ zod 的 `object()` 会**剥掉没声明的键**：这里少写一个键，
      // 客户端拿到的视图里那个字段就永远不存在（而且是静默的）。
      // 所以 MindView 每加一个字段，这份 schema 必须同步加一行。
      const built = z['object']?.({
        summary: z['string']?.(),
        emotion: anyNode,
        sections: arrayNode,
        text: z['string']?.(),
        emotions: arrayNode,
        emotionWords: arrayNode,
        // 2026-11-29：`tension` / `thoughtAt` / `nextAction` / `intent` / `blocker` /
        // `actions` 跟着思想层与动作日志一起删了。
        // 2026-12-01：`selfPortrait` → `document`（字段换来换去，`view` 与 `viewSchema`
        // **必须成对**，漏一处就是"面板永远看不见"而插件表面一切正常）。
        document: anyNode,
        // `expressEpisodes` 已删（2026-12-01）：表达层整层不做，客户端也没渲染过它。
        character: arrayNode,
        history: arrayNode,
        folded: z['number']?.(),
        mood: anyNode,
        // 2026-12-02 新增：这一轮的档位（`tight` / `normal` / `loose`）。
        // 用 string 节点而不是 any：它是三个固定值之一，形状必须可预期。
        tension: z['string']?.() ?? anyNode,
        voice: anyNode,
        voiceTraits: arrayNode,
        sessionMemory: arrayNode,
        longGroups: arrayNode,
        memoryKinds: arrayNode,
      })
      if (built !== undefined && built !== null) return built
    } catch {
      /* 落到浅校验 */
    }
  }
  return {
    parse(value: unknown): unknown {
      if (value === null || typeof value !== 'object' || !Array.isArray((value as MindView).sections)) {
        throw new TypeError('dsh-mind: 视图缺 sections')
      }
      return value
    },
    _dshMind: 'view-fallback',
  }
}

/**
 * 客户端视图（v1.5 面板用）。
 *
 * 设计取舍：面板要什么，这里就带什么，而且**文本已经在中枢格式化好**
 * （`sections[].lines`）。客户端因此是个"画出来"的哑组件——中文措辞只有一处真相，
 * 不会出现"面板上一套说法、命令里另一套说法"这种慢慢跑偏的事。
 */
export interface MindView {
  /** 一句话现状（侧栏 tooltip 与面板首行用）。 */
  summary: string
  /** 此刻的主情绪词（没有就是 null）。 */
  emotion: string | null
  /** 一屏四区：每区一个标题 + 若干行。 */
  sections: { title: string; lines: string[] }[]
  /** ── 以下是早期视图形状，保留给已有断言与将来的图表用 ── */
  text: string
  /**
   * 当前的情绪与强度（各自独立，加起来不等于 1——面板据此画玫瑰图，不是画占比）。
   *
   * 每项还带三样东西，专供鼠标悬浮时那句说明：
   * `inner`＝词表里"这个情绪是什么意思"的原话（不是我编的解释）；
   * `because`＝最近一次点起它时那条信号写下的触发缘由；
   * `count` / `lastAt`＝这一段里被点起过几次、最近哪一次。
   */
  emotions: { word: string; strength: number; inner: string; because: string; count: number; lastAt: number }[]
  /**
   * 词表的**全序**（14 个词名，固定顺序）。
   *
   * 面板拿它给每个词分一个**固定的扇区槽位**：同一个情绪永远在同一根柱的位置，
   * 两次刷新才能对比（按"当前有几个情绪"重排的话，每次形状都变，等于不能比）。
   * 客户端不许自己硬编码这份顺序——那是一份会和内核词表漂移的第二真相。
   */
  emotionWords: string[]
  /**
   * 人格文档（`inner_note` 的 `persona` 参数 / `/mind init` 生成 / 用户手改）。
   *
   * 面板要显示"它怎么看自己"、这份写于何时、以及**是谁写的**（`source`）——
   * 最后一项不是装饰：`user` 意味着模型改不动它，面板得说清这一点，
   * 否则用户改完之后发现它又变回去了，会以为设置没生效。
   *
   * 没写过就是 null——此时注入侧走六轴兜底，面板如实说"还没写过"。
   *
   * 2026-12-01：字段由 `selfPortrait` 换成 `document`（`SelfPortrait` → `PersonaDoc`，
   * 多了 `source` 与 `evidence`，并且正文不再被压平成一行）。
   */
  document: {
    text: string
    at: number
    source: 'self' | 'generated' | 'user'
    evidence: string[]
  } | null
  /**
   * 最近发生过哪些情境转变 —— **已删**（2026-12-01，表达层整层不做）。
   *
   * 它曾经给面板画"它什么时候被允许说一句人话"的时间线，而面板从来没画过。
   */
  /** 性格五维：数值 + 证据条数（证据不足时面板显示"证据不足"，注入里也不出现）。 */
  character: { key: string; label: string; value: number; evidence: number }[]
  /**
   * 四类变化历史（情绪 / 心境 / 性格 / 说话习惯），每条带来源（2026-12-22 新增）。
   *
   * 会话内的历史（从会话日志折出来），按时间窗裁剪；心念弹窗的「历史」页
   * 与将来会话顶部的统计页都读它。
   */
  history: HistoryRecord[]
  /** 本会话折叠过多少事件。 */
  folded: number
  /**
   * ── 面板要**画**（饼、条、分组），所以除了上面的文字，再给一份结构化数据 ──
   *
   * 为什么两套都给：文字那一套是给 `/mind` 命令和注入用的（措辞唯一真相在 core），
   * 结构化这一套只给面板画图。两套都从同一个 state 出来，不会打架。
   */
  mood: { valence: number; arousal: number; dominance: number }
  /**
   * 这一轮的弦绷多紧（`tight` / `normal` / `loose`）。
   *
   * 它是**注入里那句话的来源**，所以面板显示的和真发出去的必然一致（同一个 `tensionOf`）。
   * 情绪读数回答不了"它现在会怎么跟我说话"，这个能。
   */
  tension: 'tight' | 'normal' | 'loose'
  /** 说话习惯六轴（0–1，出厂 0.5）+ 允许漂移的半径。 */
  voice: {
    brevity: number
    warmth: number
    directness: number
    initiative: number
    /** 较真（2026-11-23 新增；之前漏了没下发，面板永远显示 0.50——2026-12-22 修）。 */
    rigor: number
    /** 认错速度（同上）。 */
    candor: number
    drift: number
  }
  /**
   * 候选中的自我认知 —— **已停用**（2026-11-24）。
   *
   * 那批东西是从**它自己说的话**里提炼的（`observeSelfStatement`），
   * 于是列表里全是"用户看截图挑细节，说明要的是肉眼可验证的一致性"这种——
   * 那是它对某个任务的判断，不是性格。面板 2026-11-23 就不再画它了。
   *
   * 字段先留着（恒为空数组）只是为了不让旧宿主读到 undefined；
   * 它背后的机制该不该整个删掉（连"内核随年月演化"一起），得由用户拍板。
   */
  voiceTraits: { label: string; hits: number; spanDays: number }[]
  // `shortMemory` / `shortGroups` 已删（2026-11-24 短期层删掉，面板不再有那两张卡）
  /**
   * **本会话的日记**（只增不改），按时间正序给最近若干条。
   *
   * 与短期、跨会话库分开给：三者的更新语义完全不同（全量覆盖 / 只追加 / 全量整理），
   * 面板上混在一起就没法解释"为什么这条不能改、那条会消失"。
   */
  sessionMemory: MemoryView[]
  /** 跨会话库**按工作区分组**（本项目 / 全局 / 其他项目），每组只带前若干条。 */
  longGroups: MemoryGroupView[]
  /** 跨会话库按类型的分布（画饼）。 */
  memoryKinds: { kind: string; label: string; count: number }[]
}

/** 一条记忆在视图里的样子（面板只负责画，不再自己措辞）。 */
export interface MemoryView {
  kind: string
  label: string
  text: string
  hits: number
  at: number
  because: string
  /**
   * 谁写的：`self` = 它自己写下的（`inner_note` 的 remember 参数），
   * `digest` = 收尾时按规则拼的（它自己没来得及写），`heard` = 从用户原话里摘的兜底。
   *
   * 为什么面板必须看见这个：用户问过"当前想法怎么都是我发的内容，不应该都是它自己总结的吗"——
   * 三种来源得在界面上一眼分得开，不能长得一样。缺省（老档案）按 `heard` 算，老实交代。
   */
  origin: 'self' | 'heard' | 'digest'
  /**
   * 出处：整理成这条记忆的那句原话（2026-12-10）。
   *
   * 空串 = 老条目 / 规则拼的，**没有出处**。面板上如实标「早先记的，没有出处」，
   * 不假装有——装出来的凭证比没有更糟。
   */
  quote: string
  /** 出处失效了（原文被压缩 / 归档 / 清掉了）。这类**不进召回**，只在面板上列出来。 */
  orphaned: boolean
  /**
   * 这条记忆属于**哪里**：`here` = 这一段（当前会话），`elsewhere` = 别处（别的会话）。
   *
   * 就这两档。早先有 `unknown` / `ungrouped` / `global` / `other` 五档，
   * 那是分层年代留下的——层没了，这条记忆属于谁只剩"是不是我这一段"这一个问题。
   */
  scope: 'here' | 'elsewhere'
}

/**
 * 记忆视图里的一个**家**：一个会话一组。
 *
 * 2026-11-26 改型：早先这里按工作区分组（本项目 / 未标注 / 全局 / 其他项目四档），
 * 因为记忆那时分成好几层、每层还有自己的工作区归属。树长好之后这些都不需要了：
 * 一条记忆属于一个会话，会话属于一个工作区——**分组就是会话本身**。
 */
export interface MemoryGroupView {
  /** `here` = 这一段（当前会话）；`elsewhere` = 别处（别的会话）。 */
  scope: 'here' | 'elsewhere'
  /** 会话 id（也是排序依据，保证结果稳定可复现）。 */
  key: string
  label: string
  count: number
  entries: MemoryView[]
}

/**
 * 视图缓存：**同一个状态引用必须复用同一个视图引用**。
 *
 * 2026-12-10：缓存多带一样东西——**全局记忆的引用**。
 *
 * 为什么：视图里的记忆列表改成了读**档案里的全表**（见 `makeView` 的 `allMemory`），
 * 而那份数据不在 `state` 里。如果只按 `state` 缓存，用户清空记忆 / 别的会话写了一条，
 * `state` 没变、全局变了，面板就会一直显示旧列表——那是最难查的一类"页面不动"。
 *
 * 所以缓存项记下当时那份全局记忆的引用，引用一变就重建。
 */
const viewCache = new WeakMap<object, { all: unknown; view: MindView }>()

/**
 * 已经规范化过的状态。
 *
 * 为什么不能每次 `apply` 都调 `normalizeState`：那会**每次都产生新对象**，
 * 于是注册表的 `Object.is` 第一层闸门永远失效——它会拿到 `assistant/stream`
 * 这类高频事件，那些本该零成本原样返回，变成每一步都全量重建 + 通知下游。
 *
 * 所以用"见过就跳过"：每个状态引用只规范化一次，之后是 O(1) 查表，且不分配。
 */
const normalizedStates = new WeakSet<object>()

/**
 * 从会话头的 `cwd` 算工作区键。
 *
 * 只做三件事：去空白、反斜杠转正斜杠、去掉结尾斜杠。**故意不解析真实路径**——
 * 工作区键只需要"同一个目录稳定地得到同一个键"，不需要它是个合法路径；
 * 去做符号链接 / 大小写归一，反而会把同一台机器上的两种写法学成两个工作区，
 * 于是记忆凭空分家。空 / 拿不到 → 空串（未知），这时只认全局记忆。
 */
export function workspaceKey(cwd: string | undefined): string {
  if (typeof cwd !== 'string') return ''
  let key = cwd.trim().replace(/\\/g, '/')
  while (key.length > 1 && key.endsWith('/')) key = key.slice(0, -1)
  return key
}

/** 需要时规范化一次；已见过就原样返回（**保持引用**）。 */
function ensureNormalized(state: unknown, t: MindTunables): MindState {
  if (state !== null && typeof state === 'object' && normalizedStates.has(state)) {
    return state as MindState
  }
  const next = normalizeState(state, t)
  if (next !== null && typeof next === 'object') normalizedStates.add(next)
  return next
}

/** 把一条记忆压成视图模型（面板只画，不再自己措辞）。 */
function toMemoryView(entry: MemoryEntry, currentSession: string): MemoryView {
  return {
    kind: entry.kind,
    label: KIND_LABEL[entry.kind as keyof typeof KIND_LABEL] ?? entry.kind,
    text: entry.text,
    hits: entry.hits,
    at: entry.lastAt > 0 ? entry.lastAt : entry.createdAt,
    because: entry.because ?? '',
    origin: entry.origin === 'self' || entry.origin === 'digest' ? entry.origin : 'heard',
    // 出处（2026-12-10）：没有就空串，面板据此标"早先记的，没有出处"。
    quote: typeof entry.quote === 'string' ? entry.quote : '',
    orphaned: entry.orphaned === true,
    // 只有一件事要判断：这条是不是**这一段**说的。
    // 早先还要分"未标注 / 未分组 / 全局 / 其他项目"四档，那是分层年代的问题；
    // 现在一条记忆属于一个会话，拿会话 id 一比就够了。
    scope: entry.sessionId === currentSession ? 'here' : 'elsewhere',
  }
}

/**
 * 按**会话**把这些记忆分组——一个家一组。
 *
 * 2026-11-26：取代了早先的 `groupByWorkspace`。记忆的形状是树
 * （工作区 1:N 会话，会话 1:N 记忆），所以分组要按树上的那一级来：
 * 一个会话一组，组标题就是会话 id 的短名（客户端会拿它去查会话标题）。
 */
function groupBySession(entries: MemoryEntry[], currentSession: string, limit: number): MemoryGroupView[] {
  const groups = new Map<string, MemoryView[]>()
  for (const entry of entries) {
    const view = toMemoryView(entry, currentSession)
    const list = groups.get(entry.sessionId)
    if (list === undefined) groups.set(entry.sessionId, [view])
    else list.push(view)
  }
  return [...groups.entries()]
    .map(([sessionId, views]) => ({
      scope: sessionId === currentSession ? ('here' as const) : ('elsewhere' as const),
      key: sessionId,
      // 组标题在客户端补（会话标题只有宿主知道）。这里给一个**看得出是哪一段**的短名：
      // 会话 id 形如 `session-4a9596a3-…`，取中间那 8 位就够区分，且不会把长 id 铺满一行。
      label: sessionId === LEGACY_SESSION ? '早先的' : shortSession(sessionId),
      count: views.length,
      entries: views.slice(0, limit),
    }))
    .sort((a, b) => {
      // 这一段永远排第一；其余按条数多的在前，再按 id 稳定排序。
      if (a.scope !== b.scope) return a.scope === 'here' ? -1 : 1
      if (a.count !== b.count) return b.count - a.count
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
    })
}

/** 会话 id 的短名（面板上那一行标题用）。`session-4a9596a3-xxxx` → `4a9596a3`。 */
function shortSession(sessionId: string): string {
  const parts = sessionId.split('-').filter((part) => part !== '')
  // 形如 `session-<hash>-<时间>`：取第二段（那段就是宿主给的短哈希）。
  if (parts.length >= 2 && parts[1] !== undefined && parts[1] !== '') return parts[1]
  return sessionId.slice(0, 8)
}


/** 每组最多带几条明细：面板是"看一眼"，不是浏览全库。 */
const GROUP_DETAIL_LIMIT = 12

/**
 * 拼一份视图。
 *
 * @param state 这一段会话的状态（情绪 / 档位 / 性格——本来就会话级的东西）
 * @param t 可调参数
 * @param allMemory **档案里的全部记忆**（2026-12-10 新增）。
 *   心念页是全局的，不能只显示"这一段接管的那些"——
 *   记忆关着时会一条都接不进来，面板就会显示"还没记下什么"而库里其实有几十条。
 *   没给（老调用方 / 测试）时退回 `state.memory`，保持可用。
 */
function makeView(state: MindState, t: MindTunables, allMemory?: MemoryState): MindView {
  const emotions = state.affect.emotions.map((trace) => {
    const meta = wordOf(trace.word)
    return {
      word: trace.word,
      strength: Number(trace.strength.toFixed(3)),
      // 悬浮说明的材料：词表里"它是什么意思"的原话 + 最近那条信号写下的缘由。
      // 查不到词条、或老状态没留下缘由时给空串——面板据此如实说"没留下"，不编。
      inner: meta === undefined ? '' : meta.inner,
      because: trace.lastBecause ?? '',
      count: trace.count,
      lastAt: trace.at,
    }
  })
  const dominant = dominantEmotion(state.affect)
  /**
   * 记忆一律读**全局那份**（2026-12-10）。
   *
   * 心念页是全局的：它回答"她记得什么"，不是"这一段聊了什么"。
   * 用 `state.memory` 会出错——记忆关着时它一条都没接管，面板就会说"还没记下什么"，
   * 而库里躺着几十条。那是页面在骗人。
   */
  const memory = allMemory ?? state.memory
  const long = describeMemory(memory)
  const counts = memoryCounts(memory, state.workspace, state.session)

  // 记忆只有两句话要说：这一段有多少、别处有多少。
  // 早先这里是三段（本会话日记 / 跨会话库 / 分层概览）——用户看过一次就问
  // "这个记忆在展示上又被分成几块，设计上过于复杂了"。树只有两级，展示就只该有两行。
  const memoryLines: string[] = []
  if (counts.here > 0) memoryLines.push(`这一段 ${counts.here} 条（只增不改）`)
  const elsewhere = counts.sameWs + counts.other + counts.unknown
  if (elsewhere > 0) {
    const bits: string[] = []
    if (counts.sameWs > 0) bits.push(`同项目别的会话 ${counts.sameWs}`)
    if (counts.other > 0) bits.push(`别的项目 ${counts.other}`)
    if (counts.unknown > 0) bits.push(`早先没标会话 ${counts.unknown}`)
    memoryLines.push(`别处 ${elsewhere} 条（${bits.join('｜')}）`)
  }
  memoryLines.push(...long)

  // 2026-11-29：原来这里有「思想」一节，跟着思想层一起删了。
  // 剩下三节正好对应面板的两页：此刻（情绪）、人设、记忆。
  const sections = [
    { title: '此刻', lines: [describeEmotions(state.affect)] },
    { title: '人设', lines: describePersona(state.persona, t) },
    { title: '记忆', lines: memoryLines },
  ]

  // ── 结构化那一套：面板要画饼 / 按会话分组，另外给一份 ──

  // 记忆**按会话分组**：这一段一组，别的每个会话一组。
  // 这是树本身的形状——工作区 1:N 会话，会话 1:N 记忆，所以分组就是会话那一级。
  //
  // 2026-12-10：数据源从 `state.memory` 换成**全局那份**。理由见上面 `memory` 的注释：
  // 心念页是全局的，而 `state.memory` 只是"这一段接管的那些"。
  const longGroups = groupBySession(memory.entries, state.session, GROUP_DETAIL_LIMIT)
  // 这一段自己的条目（面板上单独一块，不用从 groups 里再捞）。
  const sessionMemory = memory.entries
    .filter((entry) => entry.sessionId === state.session)
    .slice(-GROUP_DETAIL_LIMIT)
    .map((entry) => toMemoryView(entry, state.session))

  const kindCounts = new Map<string, number>()
  for (const entry of memory.entries) kindCounts.set(entry.kind, (kindCounts.get(entry.kind) ?? 0) + 1)
  const memoryKinds = [...kindCounts.entries()]
    .map(([kind, count]) => ({ kind, label: KIND_LABEL[kind as keyof typeof KIND_LABEL] ?? kind, count }))
    .sort((a, b) => b.count - a.count)

  return {
    summary: describeEmotions(state.affect),
    emotion: dominant === null ? null : dominant.word,
    sections: sections.filter((section) => section.lines.length > 0),
    text: state.affect.emotions.length > 0 ? '有情绪在' : '平静',
    emotions,
    emotionWords: allWords(),
    // 人格文档现在住在人设里（2026-12-01 由 `selfPortrait` 换过来）；面板上它在「人设」页。
    document: state.persona.document,
    // 表达层（`expressEpisodes`）已整层删除（2026-12-01）：它只记"刚才卡住过/刚搞定过"，
    // 客户端从来没渲染过它，注入也不再用它。死数据不值得占 schema。
    // 性格：摊平成数组给面板画条；`label` 走 core 的 `AXIS_LABEL`，措辞只有一处真相
    character: (Object.keys(state.character) as (keyof typeof state.character)[]).map((key) => ({
      key,
      label: AXIS_LABEL[key],
      value: Number(state.character[key].value.toFixed(3)),
      evidence: state.character[key].evidence,
    })),
    // 四类变化历史（2026-12-22）：心念的「历史」页与将来的统计 tab 读这份数据。
    history: state.history,
    folded: state.folded,
    mood: {
      valence: Number(state.affect.mood.valence.toFixed(3)),
      arousal: Number(state.affect.mood.arousal.toFixed(3)),
      dominance: Number(state.affect.mood.dominance.toFixed(3)),
    },
    /**
     * 这一轮的弦绷多紧（`tight` / `normal` / `loose`）。
     *
     * 面板显示它是为了回答用户一定会问的那个问题："它现在到底会怎么跟我说话？"
     * 情绪读数（效价 0.42 之类）回答不了这个，档位能——它正是注入里那一句话的来源。
     * **口径只有一处**：同一个 `tensionOf`，面板显示的和真发出去的必然一致。
     */
    tension: tensionOf(state.affect),
    voice: {
      brevity: Number(state.persona.voice.brevity.toFixed(3)),
      warmth: Number(state.persona.voice.warmth.toFixed(3)),
      directness: Number(state.persona.voice.directness.toFixed(3)),
      initiative: Number(state.persona.voice.initiative.toFixed(3)),
      // 2026-12-22 补：2026-11-23 加了这两根轴，但投影一直只送四轴；
      // 客户端 `?? 0.5` 兜底，于是雷达上的「较真」「认错」永远是 0.50（假数字）。
      rigor: Number(state.persona.voice.rigor.toFixed(3)),
      candor: Number(state.persona.voice.candor.toFixed(3)),
      drift: t.voiceDrift,
    },
    // 恒为空：那批"候选自我认知"是从自评提炼的，面板已不用（见类型上的说明）。
    // 先不删字段，是为了旧宿主读到的是 [] 而不是 undefined。
    voiceTraits: [],
    sessionMemory,
    longGroups,
    memoryKinds,
  }
}

/**
 * 注册投影。
 *
 * `init` 就是新会话的起点：从跨会话档案里**接管**人设与长期记忆，
 * 但情感/思想/进度从零开始（它们永远是"这一段对话内"的）。
 */
export async function registerProjection(
  projections: SessionProjectionsService,
  deps: {
    tunables: () => MindTunables
    adoptPersist: (state: MindState, now: number) => MindState
    /** 内核递出来的话（它自己不写日志）——没人接就静默丢弃。 */
    note?: (message: string) => void
    /**
     * 出处校验（2026-12-10）：这句话真的在这一段对话里出现过吗？
     *
     * 由适配层注入并透传给内核的 `applyEvent`——core 不认识宿主，拿不到消息历史。
     * 没接时内核**放行**（老调用方与测试仍可用），那条路没有闸门，是降级不是默认。
     */
    quoteOk?: (quote: string) => boolean
    /**
     * **档案里的全部记忆**（2026-12-10）。
     *
     * 心念页是全局的，不能只看 `state.memory`——那是"这一段接管的那些"，
     * 记忆关着时它是空的，面板就会显示"还没记下什么"而库里其实有几十条。
     *
     * 没接时退回 `state.memory`（老调用方 / 测试仍可用）。
     */
    allMemory?: () => MemoryState
    /**
     * 按遗忘名单处理一份记忆（宿主侧权威：`/mind forget`、`/mind reset-memory` 划掉的）。
     *
     * 适配层给的这个函数已经把"活状态自己的名单 + 宿主侧名单"并好了，投影不自己实现它：
     * **名单只能有一处真相**，分成两处迟早有一层漏掉（v2.4 的血泪）。
     * 必须保持引用纪律：没删任何东西时要返回**同一个对象**，否则每个事件都会换引用、
     * 把注册表的 `Object.is` 第一层闸门打掉。
     */
    pruneForgotten?: (memory: MemoryState) => MemoryState
    /**
     * 反向：把 **`/mind restore` 捞回来的条目**补回活状态。
     *
     * 会话状态由日志派生、没有写入 API，所以"恢复"没法直接改它——适配层在文件里写回、
     * 同时把内容交给这个函数，下一个事件起它就在面板与注入里了。
     * 同样要守引用纪律：没补任何东西时返回**同一个对象**。
     */
    revive?: (memory: MemoryState) => MemoryState
    /**
     * 把**刚生成/刚被用户改过的人格文档**接进活状态（2026-12-01）。
     *
     * 为什么需要：`adoptPersist` 只在投影 `init` 跑一次，所以档案里改了人格，
     * **运行中的会话看不到**。而人格是用户主动触发生成的（`/mind init` 或设置页），
     * 他敲完就要看见效果——等下一个会话等于告诉他"没成功"。
     *
     * 手法与 `revive` 完全相同：磁盘影响状态，但同输入同输出，可回放这条纪律不受损。
     * 同样要守引用纪律：没有东西要接管时返回**同一个对象**。
     */
    adoptPersona?: (persona: MindState['persona']) => MindState['persona']
    /**
     * 「开启记忆」开关（2026-11-26）。返回 false 时**每个事件之后都把记忆清空**。
     *
     * 为什么做成"事后清空"而不是"写入前拦截"：写入有四五条路（它自己写、收尾兜底、
     * 召回加固、恢复、迁移），逐条判必然漏一处——这个项目里"少写一层就静默失效"
     * 出过三次。清空只有一处，漏不掉。
     *
     * 代价是：关掉时折叠会先造出条目再抹掉，白做一点功。可以接受——那条路本来就轻，
     * 而正确比省这点开销重要。
     */
    memoryEnabled?: () => boolean
  },
): Promise<ProjectionHandle | Disposable | undefined> {
  const definition: ProjectionDefinition = {
    key: PROJECTION_KEY,
    stateVersion: STATE_VERSION,
    stateSchema: buildStateSchema(),
    init: (header) => {
      const now = Date.now()
      const base = emptyState(deps.tunables(), now)
      // 工作区身份的唯一可靠来源是会话头（`SessionHeader.cwd`，平台已确认的声明）。
      // 会话头是会话身份的一部分，所以由它派生的这个键仍然可回放。
      // 老调用方/测试可能不带参数 → `workspaceKey(undefined)` = 空串（未知）。
      // 会话 id 也只有这里拿得到（`SessionHeader.id` 是会话身份的一部分，可回放）。
      // 投影的 `apply` 拿不到会话对象，所以把它放进状态里，跟 `workspace` 一个路子。
      const withWorkspace: MindState = {
        ...base,
        workspace: workspaceKey(header?.cwd),
        session: header?.id === undefined ? '' : String(header.id),
      }
      const adopted = deps.adoptPersist(withWorkspace, now)
      // `init` 的产物**按构造就是规范化的**（emptyState + 规范化过的档案），
      // 所以直接标记成"已见过"。否则第一个事件会白白规范化一次、
      // 产生新引用，把 `Object.is` 闸门在第一枪就打掉。
      if (adopted !== null && typeof adopted === 'object') normalizedStates.add(adopted)
      return adopted
    },
    // 事件形状本来就是同一份（宿主事件就是会话事件），这里只是把"可选字段"的差异吞掉：
    // 内核只读 type/seq/time/data 四个键，多一个少一个不影响。
    apply: (state, event) => {
      const t = deps.tunables()
      const current = ensureNormalized(state, t)
      const applied = applyEvent(current, event as unknown as SessionEventLike, {
        tunables: t,
        note: deps.note,
        // 出处校验透传给内核（2026-12-10）：判定「什么是原话」是宿主侧的事，
        // 但校验发生的时机在折叠里，所以只能把函数递进去。
        ...(deps.quoteOk === undefined ? {} : { quoteOk: deps.quoteOk }),
        // 会话 id 从状态里读：它是 `init` 从会话头填的，`apply` 看不到会话对象
        sessionId: current.session === '' ? undefined : current.session,
      })
      // 名单是全局权威，**活状态也要照它过滤**：会话状态由会话日志派生，宿主侧命令
      // （`/mind forget`、`/mind reset-memory`）改不了它。不在这一步滤，清完之后的
      // 面板与注入会一直显示已经划掉的条目，看着就像"命令没生效"（2026-11-13 真机现场）。
      let next = applied
      if (applied !== null && typeof applied === 'object') {
        const before = (applied as MindState).memory
        let memory = before
        // 先按遗忘名单过滤（宿主侧划掉的要立刻消失），再把捞回来的补上——
        // 顺序不能反：反了的话，刚恢复的条目会在同一步里又被名单吃掉。
        if (deps.pruneForgotten !== undefined) memory = deps.pruneForgotten(memory)
        if (deps.revive !== undefined) memory = deps.revive(memory)
        // 「开启记忆」关着：清空。放在最后一步，所以上面几条写入路都管住了。
        if (deps.memoryEnabled !== undefined && !deps.memoryEnabled()) {
          if (memory.entries.length > 0) memory = { ...memory, entries: [] }
        }
        if (memory !== before) next = { ...(applied as MindState), memory }

        // 人格文档：刚生成/刚被用户改过的那份，要在**下一个事件**就进活状态。
        //
        // 为什么必须有这一步：`adoptPersist` 只在 `init` 跑一次，所以档案里改了人格，
        // 运行中的会话看不到——用户敲完 `/mind init` 得等下一个会话才生效，
        // 他会以为坏了。手法与 `revive` 完全相同（磁盘影响状态，但同输入同输出，可回放不受损）。
        if (deps.adoptPersona !== undefined) {
          const livePersona = (next as MindState).persona
          const adopted = deps.adoptPersona(livePersona)
          // 引用纪律：没接管时要返回**同一个对象**，否则每个事件都换引用、
          // 注册表的 `Object.is` 闸门被打掉，下游全部重算。
          if (adopted !== livePersona) next = { ...(next as MindState), persona: adopted }
        }
      }
      if (next !== null && typeof next === 'object') normalizedStates.add(next)
      return next
    },
    wire: {
      // `viewSchema` 与 `view` 必须成对（缺一个，"客户端可见"就不成立，见 buildViewSchema 的注释）
      viewSchema: buildViewSchema(),
      view: (state) => {
        /**
         * 记忆列表读**档案里的全表**（2026-12-10）。
         *
         * 原来读 `state.memory.entries`，那是**这一段会话接管的那些**——
         * 而「开启记忆」关着时 `adoptPersist` 一条都不接管，于是面板显示
         * 「它还没记下什么」，而库里其实躺着二十条。**页面在骗人。**
         *
         * 用户对这一页的要求说得很清楚：
         *
         * > 这个心念的内容，全部都是全局的东西，不是局部的
         *
         * 所以：心念页读全局。`state` 仍然负责"这一刻的情绪 / 这一轮怎么说话"——
         * 那些本来就是会话级的；记忆不是。
         */
        const all = deps.allMemory?.()
        const cached = viewCache.get(state as object)
        if (cached !== undefined && cached.all === all) return cached.view
        const t = deps.tunables()
        const view = makeView(ensureNormalized(state, t), t, all)
        viewCache.set(state as object, { all, view })
        return view
      },
    },
  }

  // DSH 0.2.x 的 `register` 返回**可调用的 thenable**：await 它得到带 `stateOf`/`dispose` 的句柄。
  // 老宿主（以及测试里的假宿主）返回的是释放函数——await 一个非 thenable 会原样返回它。
  // 两种形状都留着，取状态时按"有没有 stateOf"分支（见 `stateOfVia`）。
  try {
    return (await projections.register(definition)) as ProjectionHandle | Disposable
  } catch (error) {
    logger.warn('[dsh-mind] 注册投影失败：面板与注入会没有数据', error)
    return undefined
  }
}

/**
 * 从会话上取状态；拿不到就返回 `undefined`（绝不用空状态掩盖问题）。
 *
 * 优先用注册时拿到的**句柄**（DSH 0.2.x 的推荐路径，自己折叠、不打弃用警告）；
 * 句柄不可用（老宿主 / 假宿主）才回落注册表级读取——那条从 0.2.1-rc.2 起已弃用。
 */
export function stateOfVia(
  registration: ProjectionHandle | Disposable | undefined,
  projections: SessionProjectionsService,
  session: unknown,
): MindState | undefined {
  try {
    const handle = registration as Partial<ProjectionHandle> | undefined
    if (handle !== undefined && typeof handle.stateOf === 'function') {
      const value = handle.stateOf(session)
      if (value === null || value === undefined || typeof value !== 'object') return undefined
      return value as MindState
    }
    const fallback = projections.stateOf
    if (typeof fallback !== 'function') return undefined
    const value = fallback.call(projections, session, PROJECTION_KEY)
    if (value === null || value === undefined || typeof value !== 'object') return undefined
    return value as MindState
  } catch (error) {
    logger.warn('[dsh-mind] 取会话状态失败', error)
    return undefined
  }
}

/**
 * 老入口：直接按注册表读。
 *
 * @deprecated 用 `stateOfVia(句柄, …)`。这里只为向后兼容而保留。
 */
export function stateOf(projections: SessionProjectionsService, session: unknown): MindState | undefined {
  return stateOfVia(undefined, projections, session)
}
