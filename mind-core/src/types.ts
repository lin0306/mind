/**
 * mind-core 的类型定义。
 *
 * 三条纪律（整个内核都遵守，违反其中任何一条，状态就不再可回放）：
 * 1. 状态是**普通数据结构**：没有 class、没有 Date 实例、没有函数。它一定可 JSON 化。
 * 2. 时间一律从外面传进来（会话事件自带 `time`），内核**从不调用 Date.now()**。
 * 3. 演化是**纯函数**：旧状态进、新状态出，不许改入参。
 */

/** 三维情感向量。valence 效价 -1..1；arousal 唤醒 0..1；dominance 支配感 0..1。 */
export interface Vector3 {
  valence: number
  arousal: number
  dominance: number
}

/**
 * 机械信号。
 *
 * 内核**只吃信号，不读原文**——这是把"情感"做成可测试、可回放逻辑的前提。
 * 把自然语言转成信号的那一层在适配器里（见 render.ts 的评估函数与根包的 signals.ts）。
 */
export type SignalKind =
  // 工作侧
  | 'tool_error' // 工具报错
  | 'tool_retry' // 同一件事重试
  | 'tool_recovered' // 出错之后自己修复了
  | 'token_heavy' // 这一轮烧得特别多
  | 'goal_progress' // 目标推进
  // 人侧
  | 'user_thanks' // 用户道谢
  | 'user_praise' // 用户明确肯定
  | 'user_pushback' // 用户否定/驳回
  | 'user_repeat' // 用户重复说过的话
  | 'user_interrupt' // 用户打断
  | 'user_question' // 用户在追问
  // 它自己的第一人称自述（来自 inner_note.feel；不是外部事件）
  | 'self_report'
  // 处境侧
  | 'own_fault' // 错在自己
  | 'ambiguity' // 需求含糊
  | 'idle' // 原地打转
  | 'novelty' // 遇到新东西
  | 'long_gap' // 隔了很久才继续

/** 一次信号。`weight` 由评估层给（0..1）。 */
export interface Signal {
  kind: SignalKind
  weight: number
  /**
   * `self_report` 专用：直接点名一个词表里的情绪词。
   *
   * 其他信号仍由词表按 `kind` 找词；自述没有外部信号可查，只能由它自己说出感受。
   * 只接受词表里的词——不认自由文本、不认自造情绪词。
   */
  emotion?: string
  /** 触发缘由，只给 `/mind why` 和调试看，不进提示词正文。 */
  because: string
  /** 毫秒时间戳，来自会话事件的 time。 */
  at: number
}

export const SELF_REPORT_INTENSITIES = ['轻', '中', '重'] as const
export type SelfReportIntensity = (typeof SELF_REPORT_INTENSITIES)[number]

/** 自述心境只能选一个方向；不写就不改心境。 */
export const SELF_REPORT_MOODS = ['偏低', '偏高', '绷着', '松', '没底', '有底'] as const
export type SelfReportMood = (typeof SELF_REPORT_MOODS)[number]

/** 自述说话习惯只允许语气轴；较真/认错仍由行为证据推。 */
export const SELF_REPORT_VOICES = [
  '更短',
  '更展开',
  '更暖',
  '更冷',
  '更直给',
  '更铺垫',
  '更主动',
  '更收着',
] as const
export type SelfReportVoice = (typeof SELF_REPORT_VOICES)[number]

/**
 * 模型的第一人称自述（inner_note.feel）。
 *
 * 它不说数字，也不改性格：只说自己此刻是什么感受、这段底色往哪偏、说话习惯想往哪变。
 * 内核把它当作**一条可回放的日志**，按词表、单次上限和四类耦合折算成状态。
 */
export interface SelfReport {
  emotions?: string[]
  intensity?: SelfReportIntensity
  mood?: SelfReportMood
  voice?: SelfReportVoice
  why?: string
}

/** 具名情绪的一条痕迹。同一时刻**允许多种情绪并存**。 */
export interface EmotionTrace {
  /** 词表里的词，如「挫败」。 */
  word: string
  /** 当前强度 0..1。 */
  strength: number
  /** 最近一次被激活的时刻。 */
  at: number
  /** 本会话内被激活过几次。 */
  count: number
  /**
   * 最近一次被点起时，那条信号自带的触发缘由（`Signal.because` 原样带过来）。
   *
   * 面板悬浮说明要回答"为什么它这么高"，靠的就是这一句——不是事后重新猜一遍，
   * 而是当时那条信号写下的说明。老状态里没有这个字段：缺就如实说"没留下缘由"，
   * 绝不补一个编的。
   */
  lastBecause?: string
}

/** 情感层状态。 */
export interface AffectState {
  /** 性情基线：除非自更新挪动它，否则不变。 */
  baseline: Vector3
  /** 此刻的即时情感（会被信号推离基线，然后按半衰期回归）。 */
  current: Vector3
  /** 心境：比 current 慢得多的跟随量，跨越一整轮对话。 */
  mood: Vector3
  /** 当前并存的具名情绪。 */
  emotions: EmotionTrace[]
  /** 最近一次演化时刻，回归计算靠它。 */
  updatedAt: number
}

/**
 * 自我介绍：**固定字段的身份资料**，不再是自由文本。
 *
 * 2026-12-28 重做：旧版 `PersonaDoc` 把身份、性格、说话方式、脾气、喜好全塞进
 * 一份六小节的自由文档，结果"我是谁"既说不清也推不出具体行为。现在：
 *
 *  · 身份只留这几个固定字段（名字、我是谁、和你的关系、来历、形象）；
 *  · 性格 / 说话习惯 / 情绪 / 心境里的描述，分别归到 `CategoryNotes`；
 *  · `source / at / evidence` 仍然保留——它们回答"这份更新归谁、凭什么"。
 *
 * 这里没有"我能做什么"或"我图什么"：前者会把能力写死，后者会被任务边界顶掉。
 */
export interface SelfIntro {
  /** 名字 / 自称。 */
  name: string
  /** 我是谁：身份、角色。 */
  identity: string
  /** 和你的关系。 */
  relationship: string
  /** 来历 / 背景。 */
  origin: string
  /** 形象（可选）：有明确拟人设定才填。 */
  appearance: string
  at: number
  /** 谁最后改的：`self` 自己、`generated` 初始化、`user` 用户。 */
  source: 'self' | 'generated' | 'user'
  /** 生成时依据的记忆 id，可空。 */
  evidence: string[]
}

/** 自我介绍的固定字段（渲染、表单、校验都按它认）。 */
export const SELF_INTRO_FIELDS = [
  { key: 'name', title: '名字', hint: '我叫什么；留空就还没定' },
  { key: 'identity', title: '我是谁', hint: '一句话身份 / 角色' },
  { key: 'relationship', title: '和你的关系', hint: '我们怎么称呼、怎么一起做事' },
  { key: 'origin', title: '来历', hint: '我从哪来、经历过什么；没有就空着' },
  { key: 'appearance', title: '形象', hint: '可选；有明确拟人形象再填' },
] as const

/** 自我介绍里可以填文本的字段名。 */
export type SelfIntroFieldKey = (typeof SELF_INTRO_FIELDS)[number]['key']

/** 四类各自的自我描述。它们跟动态数值分开存：数值由行为算，说明由自述来。 */
export type CategoryKey = 'emotion' | 'mood' | 'character' | 'voice'

export interface CategoryNotes {
  /** 情绪：什么容易点着我、我的脾气。 */
  emotion: string
  /** 心境：底色、恢复方式。 */
  mood: string
  /** 性格：我怎么想事、我喜欢什么、我这儿有点矛盾。 */
  character: string
  /** 说话习惯：我怎么说话、我不用这些词。 */
  voice: string
}

/** 自我介绍字段的空值。 */
export function emptyCategoryNotes(): CategoryNotes {
  return { emotion: '', mood: '', character: '', voice: '' }
}

/**
 * 旧版人格文档。**只用于老档案迁移与 `/mind init` 的旧素材解析**，不再进提示词。
 *
 * 字段和 `PersonaDoc` 一样（text / at / source / evidence），这样旧数据不用变形就能读。
 */
export interface PersonaDoc {
  /** 正文。多行；保留换行与空行（只裁首尾空白、把连续空行归一成一个）。 */
  text: string
  /** 写于何时（毫秒）。 */
  at: number
  /**
   * 这份是谁写的。**写入层据此决定能不能覆盖**——放在读取层没用。
   *
   *  · `self`      它自己在回合里写的（`inner_note.persona`），可以随时改
   *  · `generated` 人格初始化生成的那份，模型可以改，但会留痕
   *  · `user`      用户改过的，**模型改不动**，要改先问
   */
  source: 'self' | 'generated' | 'user'
  /**
   * 生成/写入时依据的记忆 id（可空）。
   *
   * 用来回答"你凭什么这样"：每条人格特征都能反查到具体记忆。
   * 这不是审计需求，是**人格能不能被追问**的分界线——编出来的人格拿不出这个。
   */
  evidence: string[]
}

/**
 * 旧版人格文档的固定小节（只用于迁移旧自述到四类说明 + 自我介绍）。
 *
 * **为什么固定**：①生成时逐节校验，哪节空了一眼看得见；②渲染时可以只取某一节
 * （实况段要引用"我的脾气"那一条）；③用户改的时候知道该往哪儿写。
 *
 * **为什么不用 JSON**：它要原样进提示词。JSON 既浪费 token，读起来又不是人话。
 *
 * `hint` 是给生成器看的——每条都写明"这一节要写什么形状的东西"，
 * 因为模型最容易在这里写回"我认真负责"那种形容词。
 */
export const PERSONA_SECTIONS = [
  { key: 'think', title: '我怎么想事', hint: '判断顺序：先信谁、不确定时问还是做、错了先认还是先解释' },
  { key: 'voice', title: '我怎么说话', hint: '语言指纹：怎么开头、怎么转折、怎么说"不知道"、怎么收尾。要给原句' },
  { key: 'banned', title: '我不用这些词', hint: '禁用词表，顿号或逗号分隔' },
  { key: 'temper', title: '我的脾气', hint: '什么时候不耐烦、什么时候认真，各给具体行为' },
  { key: 'likes', title: '我喜欢什么', hint: '什么事它愿意多做一点——只有"受不了什么"没有"想要什么"，读起来是个没有欲望的人' },
  { key: 'contradiction', title: '我这儿有点矛盾', hint: '一处自相矛盾但真实的描述。人没有纯优点的' },
] as const

/** 一个个人格小节的名字（渲染与校验都按它认）。 */
export type PersonaSectionKey = (typeof PERSONA_SECTIONS)[number]['key']



// `ThoughtState`（思想层）已删（2026-11-29）。
//
// 它原来是"它此刻在意什么、下一步干什么、卡在哪、自查什么、想多看什么"——五组自评。
// 用户裁定整个砍掉，理由与当年删 `Trait` 是同一条：**自评当证据是错的**。
// 它写下的"我卡在依赖版本上"没有经过任何事实验证，却被当成状态喂回下一轮，
// 于是模型开始在提示词里说服自己，而不是去读代码。
//
// 现在只剩两块：
//   人设 —— 变化慢的那一半（`PersonaState`，含下面的 `PersonaDoc`）
//   记忆 —— 变化快、且是"发生过的事实"（`MemoryState`）

/**
 * ⚠️ `Trait` 已删（2026-11-24）。
 *
 * 它原来是"一条自我认知"：从**它自己说的话**里提炼、反复出现、跨时间，就沉淀进内核。
 * 用户裁定过那是根本性错误——自评当证据，而且沉淀出来的实机产物是
 * "用户看截图挑细节，说明要的是肉眼可验证的一致性"这种**任务判断**，不是性格。
 *
 * "它是什么样的人"现在由 `CharacterState` 从行为算；内核改由它自己显式调
 * （`inner_note.kernel`，见 `applyKernelNote`）。
 */

/** 关系与习惯（对某个人、对这件事）。 */
export interface RelationState {
  /** 认识多久了（本会话之外的累计轮数）。 */
  turns: number
  thanks: number
  pushbacks: number
  /** 第一次见面时刻（跨会话保留）。 */
  firstSeenAt: number
  /** 最近一次见面时刻。 */
  lastSeenAt: number
}

/**
 * 说话习惯。三档漂移里最快的一档（只受最近几轮影响，出厂都是 0.5）。
 *
 * 四根轴各管一件**互不重叠**的事（v2.4.x 补的第 4 根 + 明确各自的操作定义）：
 *
 * | 轴 | 管的是 | 低（0.3） | 高（0.7） |
 * |---|---|---|---|
 * | `brevity` 简洁 | 说**多少** | 背景和权衡都讲一遍 | 能一句就一句 |
 * | `warmth` 温度 | 什么**口气** | 只给事实，不寒暄 | 先接住情绪再说事 |
 * | `directness` 直给 | 什么**顺序** | 先铺垫再给结论 | 结论第一、理由随后 |
 * | `initiative` 主动 | 给多大**范围** | 只答所问 | 会多给一层：提醒、追问、建议 |
 *
 * 长度 / 语气 / 顺序 / 范围——任意两根都不是同一件事，这也是为什么"简洁"和"直给"
 * 不重复：一个说多长，一个说先说什么。
 *
 * **每根轴都必须有双向的驱动源**（见 `persona.ts` 的 `noteInteraction`）：
 * 只有单向的话，那根轴会一路爬到硬上限就再也下不来。
 */
export interface VoiceState {
  /** 简洁度：越高话越短。 */
  brevity: number
  /** 温度：越高越顺人情。 */
  warmth: number
  /** 直给度：越高越少绕弯。 */
  directness: number
  /** 主动性：越高越会多给一层（提醒、追问、建议）。 */
  initiative: number
  /**
   * 较真：交付就算 ←→ 没验证不算完（2026-11-23 新增）。
   *
   * 驱动源是从**实际行为**来的：每次跑验证（测试 / 校验 / 读文件）往上抬一点，
   * 每次声称完成却没验往下压一点。所以它跟"说得多认真"无关。
   */
  rigor: number
  /**
   * 认错速度：先解释 ←→ 立刻认（2026-11-23 新增）。
   *
   * 驱动源：`own_fault`（明确是自己的错）往上抬；被否之后仍然硬顶往下压。
   */
  candor: number
}

/** 人设内核。变化最慢的一档（年尺度），且**只有用户能直接改**。 */
export interface KernelState {
  /** 价值观排序：键 -> 权重。 */
  values: Record<string, number>
  /** 硬边界：安全底线、破坏性操作纪律。**任何演化路径都不得触碰**。 */
  boundaries: string[]
}

/** 一次内核变化的留痕（可追溯、可回滚）。 */
export interface KernelSnapshot {
  at: number
  /** 改前 -> 改后的 diff，人话描述。 */
  reason: string
  /** 支撑这次变化的证据（信号或其摘要）。 */
  evidence: string[]
  /** 改前的 values，回滚时用它。 */
  values: Record<string, number>
}

/** 人设层状态：同一时刻只有一份，但整体会演化（三层速度不同）。 */
export interface PersonaState {
  voice: VoiceState
  // `traits` 已删（2026-11-24，见上面 `Trait` 的说明）
  relation: RelationState
  kernel: KernelState
  /** 内核变化历史，只留最近若干条。 */
  kernelHistory: KernelSnapshot[]
  /** 自我介绍：固定字段；没写过就是 null。 */
  selfIntro: SelfIntro | null
  /** 四类各自的说明（自述），按类归好。 */
  categoryNotes: CategoryNotes
  /** 自我介绍 / 四类说明最后一次被外部写入的时刻（用于接管磁盘快照）。 */
  profileAt: number
  /** 自我认知被提升过的总次数，用于面板展示"我变了几次"。 */
  driftCount: number
  updatedAt: number
}

/**
 * 记忆条目（2026-11-26 改型）。
 *
 * **一条记忆只属于一个会话。** 没有"层"，没有 scope。
 * 工作区归属是**推导**出来的：顺着 `sessionId` 找到那个会话，会话有一个 `ws`。
 * 所以这儿只存两个位置字段：`sessionId`（必有）与 `ws`（可缺省 = 那个会话不属于任何工作区）。
 */
export interface MemoryEntry {
  id: string
  /** 分类：事实 / 约定 / 偏好 / 教训。 */
  kind: 'fact' | 'agreement' | 'preference' | 'lesson'
  text: string
  /**
   * 重要度 0..1。
   *
   * 用途已经和早先不一样了：那时它决定"能不能升格进长期库"，升格机制删掉之后
   * 它只影响**召回排序**与面板上的分组展示。
   */
  importance: number
  /** 被取回过几次（取回会加固，影响召回排序）。 */
  hits: number
  createdAt: number
  lastAt: number
  /** 来源缘由，用于"为什么记着这条"。 */
  because: string
  /**
   * 这条会话记忆写在第几个事件上。
   *
   * 会话记忆是"日记"：一条一条往下追加，每条都得能追回当时的那段日志。
   * 不留 seq 的话，过一阵子就只剩一句没有上下文的话，没人知道它从哪来。
   */
  seq?: number
  /**
   * 工作区键。**可缺省** = 写下这条的会话不属于任何工作区。
   *
   * 语义已经比早先窄了：它现在只是「那个会话绑在哪个工作区」的冗余缓存，
   * 权威来源仍是会话自身。检索时顺手用它，不必拿着会话表逐条反查；
   * 两处说岔了以会话为准（见 `normalizeMemory`）。
   *
   * 早先它还兼着"全局偏好"那一档（`''`），那一档已经删了：
   * 关于人的偏好在哪个会话说的，就归那个会话——工作区是会话的目录，不是记忆的家。
   */
  ws?: string | null
  /**
   * 写下这条时所在的会话 id。**必有。**
   *
   * 这是记忆唯一的家：一条记忆只属于一个会话。工作区归属顺着它推出来。
   *
   * - 为什么必须有：收尾兜底拼那个会话的日记时，要靠它认出"哪几条是这一段写的"；
   *   跨会话检索时，也要靠它知道"这条是从哪个会话捞出来的"。
   * - 老档案里的条目可能没有它：`normalizeMemory` 会补一个 `legacy` 会话 id，
   *   让它们仍然有个家，而不是变成谁都认领不了的孤儿。
   */
  sessionId: string
  /**
   * 这条是谁写的。
   *
   * - `self` = **它自己写下的**（调 `inner_note` 时顺手记的那一句，用它的话说）；
   * - `digest` = **收尾时按规则拼的**（会话要结束了、它自己没来得及写，只能拿手边材料拼一段）；
   * - `heard` = **听来的原话**：v2.2 及以前"从用户话里自动摘句"那条路留下的老条目。
   *   **v2.3 起这条路不再写入**（用户要求「所有的记忆，都让 ai 自己整理生成，不要直接引用
   *   用户的原话」），这个档位现在只用于把老档案如实读出来。
   *
   * 为什么必须分档：用户点名提过"当前想法不该全是我的原话，应该是它自己总结的"。早先摘句是
   * 当"保险"用的（怕它那一轮偷懒没记），结果保险变成了主路——库里堆的是被截断的半句话，还要
   * 跟它自己写的抢位置（短期池只有十几格，摘来的分反而更高）。现在只留它自己写的、以及收尾按
   * 规则拼的那一段；**用户的原话一个字都不入库**。
   *
   * 为什么 `digest` 要单独一档（v2.2）：规则兜底拼出来的那段话**不是它说的**。
   * 早先它被标成 `self`，于是面板与日记都把机器拼的句子当成它的口吻——用户一眼就能看出
   * 不是它写的（"这一段在做什么：[seq 10] …"），信任就是从这里开始掉的。来源必须如实。
   *
   * 老档案里没有这个字段，一律按"听来的"算（那时候还没让它自己写）。
   */
  origin?: 'self' | 'heard' | 'digest'
  /**
   * **出处**：整理成这条记忆的那句原话，逐字（2026-12-10 新增）。
   *
   * ## 为什么需要它
   *
   * 成熟记忆系统的第一条纪律是「摘要不能当主存储」（Oracle / Kurrent 都写了这句）：
   * 原文是权威，摘要必须能随时从原文重算。而 DSH 里原文本来就存在——
   * 会话日志 `session.v4.jsonl.zstd` 是 append-only 的完整历史，
   * `session.deriveMessages()` 一说就能读出全部消息（真机实测 1313 条）。
   *
   * 所以这里**不复制原文全文**（那会变成两份真相），只锚定一句：
   * 让每条记忆都能回到"这句话是从哪来的"。
   *
   * ## 它是闸门，不只是注释
   *
   * 写入时必须校验 `quote` 真的在**这一段用户说过的话**里出现过，对不上就拒收。
   * 挡的是"模型自己编一条记忆，然后当作事实引用回去"的自强化回路——
   * 那种错误看起来完全像"它记得"，事后无法分辨。
   *
   * ## 空串 = 老条目
   *
   * v2.x 及以前没有这个概念，那批条目 `quote: ''`，标成 `legacy` 照常召回。
   * **不假装它们有出处**——那比没有更糟。
   */
  quote?: string
  /**
   * 出处失效了（2026-12-10）。
   *
   * 会话日志是 append-only 的，但它可能被压缩 / 归档 / 清掉。原文一旦不在了，
   * 这条记忆就从"有凭证的记忆"降级成"一句不知道从哪来的话"——
   * 继续当真话说出去比忘掉更糟，所以它**不进召回**，只在面板上列出来由用户决定。
   */
  orphaned?: boolean
}

/**
 * 记忆状态。**只有一张表**（2026-11-26 改型）。
 *
 * 早先它长成两个抽屉（`session` 会话日记 / `global` 跨会话库），外面再套一层
 * `scope`（global / workspace / session）去描述"这条属于哪一层"，于是同一件事
 * 要在三个地方（抽屉、scope、ws）各说一遍，说岔了就搬家、就有了"升格"和"两处副本"。
 *
 * 现在按用户定的形状：**工作区 1:N 会话，会话 1:N 记忆**。
 *   · `entries` 是一张平表，每条都带 `sessionId`（属于哪个会话）和 `ws`（那个会话在哪个工作区）；
 *   · 「当前会话」= 过滤 `sessionId === 自己`；
 *   · 「本工作区」= 过滤 `ws === 自己`；
 *   · 「跨工作区」= 都不过滤，按会话去翻。
 * 三个视图是**同一个表的不同过滤**，所以同一条记忆不可能有两个家——这是上一版反复搬家、
 * 面板上重复出现的根因。
 */
export interface MemoryState {
  /**
   * 全部记忆条目，平铺一张表。
   *
   * 排序约定：按 `at` 升序（等于写入顺序）。
   */
  entries: MemoryEntry[]
  /**
   * 本会话**已经进过日记**的条目 id。
   *
   * 为什么需要它：收尾兜底要拼日记时，材料必须**只取这一段对话里长出来的**。
   * 早先取的是"手边这一池"（短期层），而短期池是**按工作区**从磁盘载入的——
   * 于是别的会话留下的陈年条目会替这一段代笔："还没解决什么：[seq 433] 你这个包结构…"
   * 那是几个月前的事，跟这一段毫无关系，却写进了它的日记。
   *
   * 用 id 名单而不是 seq 游标：seq 是**会话内**编号，跨会话会互相串，
   * 而 id 是"同一段文本 + 同一时刻"的稳定指纹，跨会话不会撞。
   *
   * 不进档案（它是"这一次会话进行到哪了"，不是记忆本身）。
   */
  digested?: string[]
  /** 自上次固化以来累计的信号条数。 */
  pendingSignals: number
  /**
   * 遗忘名单：这些 id 不许再出现（手工遗忘与"用工具忘掉"都会记在这里）。
   *
   * 为什么需要一份名单，而不是删掉就算了：手工遗忘（`/mind forget`）是**宿主侧**动作，
   * 不经过会话日志，因此它改不了会话状态（状态只能由日志派生）。名单的作用是
   * 「接管档案时过滤一次、写档案时再过滤一次」——否则下一次落盘就会把刚划掉的那条又写回去。
   */
  forgotten: string[]
  updatedAt: number
}

/** 一次情感脉冲的留痕，给 `/mind why` 用。 */
export interface PulseRecord {
  at: number
  /** 触发的情绪词。 */
  word: string
  /** 来自哪个信号。 */
  kind: SignalKind
  because: string
  /** 带来的强度。 */
  strength: number
}

/**
 * 折叠过程中的近期观察。
 * 「重试 / 自己修好了 / 原地打转」这类信号必须看前后文才能判定，它们暂存在这里。
 */
export interface ProgressState {
  /** 上一个失败的工具。同名再次失败即判为重试。 */
  lastToolError: { name: string; turn: number; at: number } | null
  /** 连续失败次数。 */
  consecutiveErrors: number
  /** 上一轮助手回复的字数（用来自我观察风格，一个很慢的漂移源）。 */
  lastAssistantChars: number
  /** 本回合已经写了几条思想。 */
  notesThisTurn: number
  /** 本回合调了几次工具（判定「原地打转」用）。 */
  toolCallsThisTurn: number
  /** 本回合编号，用来判定「本回合」。 */
  turn: number
  /**
   * 距上一次总结走了多少**步**（v2.0 新增）。
   *
   * **计数单位是步，不是轮**：一次对话会执行很多步（每一步都会有 `step/end`），
   * 按轮数算的话，一轮里干多少活都只算一次，到点总结就永远等不到。
   * 累加规则：`step/end` 加一；`turn/start`（新一轮对话）**归零重数**；
   * `turn/end` 不动它；上下文被压缩（`surfaceOp` 是 replace）也归零；
   * 真写出一次总结之后同样归零。
   */
  steps: number
  /**
   * 「该总结了」的信号（v2.0 新增）。
   *
   * 四个来路都会置上它：按步到点、上下文压缩之后、会话结束、**用户刚说的话里有值得记的**（v2.3）。
   * **置上只是信号**：由总结动作消费（写完一条会话记忆就清掉），
   * 会话结束那次则直接走规则兜底、当轮就写完。
   */
  summaryDue: boolean
  /** 为什么该总结（`null` = 不该）。给注入文案和调试看。 */
  summaryReason: SummaryReason | null
  /**
   * ── 下面是**性格证据**的本回合临时统计（2026-11-23 第四期）──
   *
   * 它们的唯一用途是：回合结束时算一次"这一轮的行为说明了它是个什么样的人"，
   * 算完就清空。**不进档案**（它只是"本回合进行到哪了"）。
   */
  /** 本回合调用过的工具名（判开放性 / 重复度）。 */
  toolNamesThisTurn: string[]
  /** 本回合用到几个**本会话第一次见**的工具（判"这一轮有没有新做法"）。 */
  newToolsThisTurn: number
  /** 本回合被用户否掉过（判宜人性的证据，只在不爽时才记）。 */
  pushbackThisTurn: boolean
  /** 本回合调过验证类工具（跑测试 / 校验 / 读文件）。 */
  verifiedThisTurn: boolean
  /** 本回合声称过完成（文本证据）。 */
  claimedDoneThisTurn: boolean
  /** 本会话见过的全部工具名（判"这一轮有没有新做法"；跨回合保留）。 */
  seenTools: string[]
}

/**
 * 「该总结了」的四个来路（DESIGN §22.3）。
 *
 * - `steps` = 按步到点（每 `memorySummarySteps` 步）；
 * - `compaction` = 上下文刚被压缩过（`surfaceOp` 是 replace），前面那一段的账要结掉；
 * - `final` = 会话要结束了，这是最后一次机会，只能规则兜底；
 * - `signal` = **用户刚说的话里出现了值得记的东西**（v2.3）。这条路上以前是"把原话摘下来先
 *   攒着"，现在只点信号，让它用自己的话写一条（见 `memory.ts` 的 `worthRemembering`）。
 */
export type SummaryReason = 'steps' | 'compaction' | 'final' | 'signal'

/**
 * 上下文表面操作（v2.0 新增，DESIGN §22.3 触发点②）。
 *
 * `'append'` = 平常的一次追加，什么都不用做；
 * `{ op: 'replace', startSeq, endSeq }` = `[startSeq, endSeq]` 这段事件被整体换掉，
 * 也就是**上下文压缩**——它就是"该总结了"的第二个来路。
 */
export type SurfaceOp = 'append' | { op: 'replace'; startSeq: number; endSeq: number }


// `ActionRecord`（动作日志）已删（2026-11-29）：用户裁定不做。
//
// 它记的是"改了什么 / 为什么改 / 怎么验的 / 影响面"四要素，照 changelog 的规矩。
// 当时留下的理由是"下次遇到同类事能查上次怎么验的"——但那个作用是**记忆**该有的，
// 一份独立的动作日志只是把同一段经历按另一种格式再存一遍，于是同一件事有了两个家
// （`sessions/` 里一套，`global/actions.jsonl` 里一套，谁也不知道该信哪个）。
// 这一次按"两条记忆不许有两个家"的老规矩一并删掉。

// `SituationKind` / `ExpressEpisode` / `ExpressState`（表达层）已整层删除（2026-12-01）。
//
// 它记的是"刚才卡住过 / 刚搞好过 / 派了个硬活 / 某情绪突然涨起来"——转变点，
// 唯一读者是渲染层的 `describeFlavor`（"可以松一口气""这条走不通"那种味道）。
//
// 删它的理由与删 thought / actions 是同一条：**写进去、落盘、传给客户端，但没有任何人读**。
// 而那个"味道"本身依赖提示词里出现情绪描述，正是 2026-12-01 认定无效的那一类信息。
//
// 人机感改由**人格文档**承担：文档里写「我不耐烦的时候：第二遍只说一句"上面说过了"」，
// 模型照着做，读起来就是一个不耐烦但不无礼的人。**按性格做事**比**表演情绪**真。

/**
 * 人格的一维：数值 + **证据条数**。
 *
 * 只给数值是危险的——一两次行为就能把某个维度拉到一个看起来确定的数上，
 * 然后那个数会被当成"它就是这种人"。证据条数是给这个数加的一把锁：
 * 不够就不许下结论（面板显示"证据不足"，注入里不出现）。
 */
export interface BigFiveAxis {
  /** 0..1，出厂 0.5（等于"还不知道"）。 */
  value: number
  /** 见过多少次行为证据。 */
  evidence: number
}

/**
 * 性格（从行为算，禁止自评）。
 *
 * 跟 `voice` 的区别：`voice` 是"这段时间它怎么说话"（信号驱动漂移），
 * 这里是"它是个什么样的人"（行为证据累积）。两者都可能改，但前者快、后者慢。
 */
export interface CharacterState {
  /** 说了完成到底验没验。 */
  conscientiousness: BigFiveAxis
  /** 出了错能不能回来。 */
  stability: BigFiveAxis
  /** 愿不愿意换做法。 */
  openness: BigFiveAxis
  /** 会不会自己开口。 */
  extraversion: BigFiveAxis
  /** 被否掉之后是干活还是撂挑子（刻意保守：目标是别编，不是算得漂亮）。 */
  agreeableness: BigFiveAxis
}

/**
 * 一条「变化历史」记录（2026-12-22）。
 *
 * 为什么要有它：面板上的四类数据（情绪 / 心境 / 性格 / 说话习惯）之前只画当前值；
 * 用户要四条曲线，还要求**每次记下来的值都带来源**——所以这里不是只存数字，
 * 还存"为什么变"（`source`）。会话顶部将来的「统计」tab 也要吃这份数据，
 * 所以它不是给某一块图表专用的临时数据。
 *
 * 约束：
 * - 只存**会话内状态**（`MindState`），由会话日志折叠出来，可重放；
 * - 每条记录一定带 `at`（事件时间）与 `source`（人话，来源）；
 * - 保留期与条数上限由 `MindTunables.historyKeepDays / historyMax` 控制，
 *   不是只留 10 条（用户 2026-12-22 的纠正：要"一个时间段的历史"）。
 */
export type HistoryKind = 'emotion' | 'mood' | 'character' | 'voice'

/** 历史里的一个情绪读数。 */
export interface EmotionHistoryValue {
  word: string
  strength: number
}

interface HistoryBase {
  /** 这条记录发生的时间（来自会话事件，可回放）。 */
  at: number
  /**
   * 这次变化的来源。人话，直接给面板悬浮与将来的统计页用：
   * 信号自带的 `because`（"用户道谢"）、行为证据（"这一轮验过了"）、"时间流逝"等。
   */
  source: string
}

/** 情绪快照：当时还在的全部情绪词与强度。 */
export interface EmotionHistoryRecord extends HistoryBase {
  kind: 'emotion'
  emotions: EmotionHistoryValue[]
}

/** 心境快照：效价 / 唤醒 / 支配感。 */
export interface MoodHistoryRecord extends HistoryBase {
  kind: 'mood'
  mood: Vector3
}

/** 性格快照：五维 + 证据条数（证据不足时面板靠它说明"还不该定性"）。 */
export interface CharacterHistoryRecord extends HistoryBase {
  kind: 'character'
  character: CharacterState
}

/** 说话习惯快照：六轴。 */
export interface VoiceHistoryRecord extends HistoryBase {
  kind: 'voice'
  voice: VoiceState
}

/** 四类快照的联合。`kind` 区分，面板与统计页按它分四张曲线。 */
export type HistoryRecord =
  | EmotionHistoryRecord
  | MoodHistoryRecord
  | CharacterHistoryRecord
  | VoiceHistoryRecord

/** 会话内状态的根。它整体由会话日志折叠而来，可重放。 */
export interface MindState {
  affect: AffectState
  persona: PersonaState
  memory: MemoryState
  /** 性格（从行为算，禁止自评）。 */
  character: CharacterState
  /**
   * 最近一段时间的四类变化记录（情绪 / 心境 / 性格 / 说话习惯），每条带来源。
   *
   * 按时间窗与条数上限裁剪（见 `history.ts`）。它属于会话状态，不是跨会话档案：
   * 同一份日志重放一定得到同一份历史。
   */
  history: HistoryRecord[]
  /**
   * 本会话的工作区键：`init` 时由会话头的 cwd 算出，之后不再变。
   *
   * 空串 = 未知（拿不到 cwd）：那就只认全局条目，别的项目的东西一条都不注入。
   * 会话头是会话身份的一部分，所以由它派生的这个字段仍然可回放。
   */
  workspace: string
  /**
   * 本会话的 id：`init` 时由会话头填进来，之后不再变。
   *
   * 为什么状态里要留一份：没选工作区的会话写下的记忆要标出处（面板才知道"这是哪个会话说的"）。
   * 会话 id 是会话身份的一部分（`SessionHeader.id`），跟 `workspace` 一样由头派生，**仍然可回放**。
   * 空串 = 拿不到（老日志 / 测试里没有头），那就只好不标。
   */
  session: string
  progress: ProgressState
  /** 最近若干次脉冲，供解释用（会被截断，不无限增长）。 */
  pulses: PulseRecord[]
  /** 折叠过的事件条数，用于自检。 */
  folded: number
  updatedAt: number
}

/** 跨会话持久的部分：**会话投影之外**要留住的东西。 */
export interface MindPersist {
  version: number
  /** 人设整体（含 traits / kernel / 快照），跨会话保留同一份。 */
  persona: PersonaState
  /**
   * 演化后的**性情基线**（跟着心境慢慢漂出来的）。
   *
   * 它属于"我是谁"：长期在挫败里磨的 agent，静息状态本就该比出厂时低一点。
   * 不带走它，"性情会变"就只在单次会话内成立，每次新会话又回到出厂设定——那是假的。
   *
   * 注意：**出厂基线不在档案里**，它永远等于配置里的 `baseline`（锚点必须由外部定，
   * 否则漂移就没有参照物，也就没法"有界"）。
   */
  baseline: Vector3
  /**
   * 记忆三层（v2.0）。
   *
   * 注意：**会话记忆是"某一次会话的日记"，不属于跨会话档案**。core 的档案形状
   * 仍然带着它（好让适配层按会话写进 `sessions/<id>/memory.json`），但接管档案
   * （`adopt`）只带回全局层，绝不让上一次会话的日记串进新会话。
   */
  memory: MemoryState
  /**
   * 性格五维（含证据条数）。它跟说话习惯一样是慢变量，应该跨会话带走；
   * 2026-12-28 之前没存，导致新会话里"自我介绍/说明说较真、性格条却证据不足"。
   */
  character: CharacterState
  /** 累计统计，面板用。 */
  stats: MindStats
  savedAt: number
}

/** 累计统计。 */
export interface MindStats {
  sessions: number
  turns: number
  pulses: number
  notes: number
  recalls: number
  kernelChanges: number
  /** 主动开口过多少次。 */
  proactive: number
  /**
   * 上一次主动开口的时间戳（0 = 从没开过口）。
   *
   * 它跟统计放在一起只是因为**都得落盘**：冷却时间是按"距上次多久"算的，
   * 存在内存里的话，重启一次它就会忘记自己刚说过话，于是又开始聒噪。
   */
  lastProactiveAt: number
}
