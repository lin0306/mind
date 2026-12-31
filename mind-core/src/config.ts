/**
 * 内核的可调参数。
 *
 * 约定：**内核里不许出现魔法数字**。所有会被人想调的量都在这里，并且有默认值；
 * 根包的 `Config`（schemastery）只是把这套值接到 DSH 的配置文件上。
 *
 * 单位一律写进名字（`Min` / `Hours` / `Days`），避免"90 到底是分钟还是秒"这种事故。
 */

import type { Vector3 } from './types.js'

/** 内核参数全集。 */
export interface MindTunables {
  // ── 情感 ─────────────────────────────────────────────
  /** 性情基线：静息时的效价 / 唤醒 / 支配。默认「温和中性」。 */
  baseline: Vector3
  /** 即时情感回归基线的半衰期（分钟）。 */
  halfLifeMin: number
  /** 心境的半衰期（小时）——比即时情感慢一个量级，所以它才叫"心境"。 */
  moodHalfLifeHours: number
  /** 信号强度换算成情感位移的比例。 */
  gain: number
  /**
   * **一次事件**允许施加的总强度上限（主要情绪 + 全部次要情绪合并）。
   *
   * 为什么必须有这道闸：一个 `tool_error` 会同时点起挫败、烦躁、内疚三种情绪，
   * 如果各自独立叠加，一次命令失败就等于被三件事同时打击——那不是"情绪丰富"，
   * 那是把一件小事写成创伤。有这个上限，"很挫败"需要**真的连续发生**才成立。
   */
  eventMaxStrength: number
  /** 保留最近多少条脉冲痕迹（解释用，防止无限增长）。 */
  pulseKeep: number
  /** 低于这个强度的情绪痕迹就被丢掉。 */
  emotionFloor: number
  /** 第一人称自述：一条 inner_note.feel 最多收几个情绪词（多出来的忽略）。 */
  selfReportMaxEmotions: number
  /** 第一人称自述的情绪基准强度；轻/中/重按 0.6/1/1.4 缩放。 */
  selfReportStrength: number
  /** 第一人称自述的心境：每说一个方向，心境走多少。 */
  selfReportMoodStep: number
  /** 第一人称自述的说话习惯：每说一个方向，对应语气轴走多少。 */
  selfReportVoiceStep: number
  /**
   * 性情基线漂移的半衰期（**天**）。
   *
   * 自更新闭环里最慢的一环：情绪几十分钟回基线，心境十几小时跟随情绪，
   * 而基线跟的是心境、量级是**月**。默认 30 天意味着相处一天只能挪 2%，
   * 一次对话永远看不出来，一个月的相处看得出来——这就是"三年前和三年后性格不同"
   * 在情感层的对应物。
   */
  baselineHalfLifeDays: number
  /**
   * 基线离**出厂基线**最多能漂多远（三维各自的分量上限）。
   *
   * 这是防人格崩坏的那道闸：漂移必须有界，否则一路漂下去它就不是它了。
   */
  baselineDriftLimit: number

  // 2026-11-29：这里原来有四段旋钮——「决策」（decisionGain / decisionUrgencyFloor /
  // decisionTempTilt）、「主动开口」（proactiveTensionFloor / proactiveDeviationFloor /
  // proactiveCooldownMin）、「思想」（tensionHalfLifeMin / tensionRelief / noteMaxChars）。
  // 那四块功能整个删掉了（思想层自评当证据、决策与主动开口都只吃它的张力），
  // 旋钮跟着走：留一个拨了没反应的配置项，比没有更糟——用户会以为自己调出了什么。

  // ── 人设（三档速度） ─────────────────────────────────
  /** 说话习惯的漂移上限（周尺度）。 */
  voiceDrift: number
  /** 自我认知的漂移上限（周–月尺度）。 */
  /** 内核的漂移上限（年尺度）——单次改动的幅度天花板。 */
  kernelDrift: number
  /** 提升为自我认知所需的最少印证次数。 */
  /** 提升为自我认知所需的最少跨越天数（"反复"而不是"一次"）。 */
  /** 改动内核所需的最少证据条数。 */
  /** 改动内核所需的证据跨越天数。 */
  /** 内核变化历史保留条数。 */
  kernelHistoryKeep: number
  /**
   * 四类变化历史（情绪 / 心境 / 性格 / 说话习惯）保留多少天。
   *
   * 用户 2026-12-22 的要求：不要只留最近 10 条，要"一个时间段的历史"。
   * 0 = 不留历史（只留当前值）。
   */
  historyKeepDays: number
  /** 四类变化历史最多多少条（时间窗内的硬上限，防止一条长会话把状态撑爆）。 */
  historyMax: number

  // ── 记忆 ─────────────────────────────────────────────
  /** 短期记忆（会被注入）最多留几条。 */
  /** 全局记忆库上限。 */
  memoryLongMax: number
  /** recall 一次最多返回几条。 */
  recallLimit: number
  /**
   * 性格一个维度要见过多少次行为证据才算数（2026-11-24 新增）。
   *
   * 低于这个数时：面板显示"证据不足"，注入里也不出现那一维。
   * 为什么必须有个门槛：一两次行为就给它定性，等于编一个人格出来——
   * "它昨天跑了一次测试"不能推出"它是个较真的人"。
   */
  characterEvidenceFloor: number
  /** 记忆条目的字符上限（**从用户话里摘的原句**用这一档，默认 160）。 */
  memoryMaxChars: number
  /**
   * **它自己写下的**那一条的字符上限（默认 400）。
   *
   * 为什么跟 `memoryMaxChars` 分开：听来的原句是"摘一句"，越紧越好；而它自己写下的是
   * **它已经想过一遍的结论**——那句话里往往同时有结论和理由，按 160 切会在半句上截断
   * （旧档案里就留下一堆"…但是"、"…而"这样的残句，看起来像 bug，因为它确实就是）。
   */
  memorySelfMaxChars: number
  /** 收尾兜底拼的那一段的字符上限（默认 600：一段话要装下几件事）。 */
  digestMaxChars: number
  /**
   * 每走多少**步**总结一次记忆（DESIGN §22.3 触发点①，默认 20）。
   *
   * 注意单位是**步**不是轮：一次对话会执行很多步，按轮数算就永远等不到总结。
   * `step/end` 累加，`turn/start`（新一轮对话）与上下文压缩都会把计数归零重数。
   * 这个值必须能在设置页改（见 REQUIREMENTS §9）。
   */
  memorySummarySteps: number
  /**
   * 短期记忆里"常驻"几条（按分数取前几条），其余名额**跨轮轮换**。
   *
   * 为什么要轮换：不轮换的话每轮注入的都是同几条，库里其余的永远不露面，
   * 模型也就永远不知道它们存在（这也是"跨会话效果不好"的原因之一）。
   * 常驻的几条是"每轮都得知道的事"（约定、偏好），轮换的是事实与教训——一轮一轮翻，总能翻到。
   */
  /** BM25 词频饱和参数：越大，同一个词重复出现带来的加分越早到顶。 */
  bm25K1: number
  /** BM25 长度归一化强度：0 = 不按长度归一，1 = 完全按长度归一。 */
  bm25B: number
  /**
   * 把**无上界**的 BM25 分压进 0..1 的那个"半分点"：原始分等于它时映射成 0.5。
   *
   * 为什么不"除以查询里所有词的 IDF 之和"：那样一来，提问时多写一个库里没有的词
   * 就会把分压低——惩罚的是提问的人，不是衡量相关。饱和映射只看命中的部分。
   */
  bm25Half: number

  // ── 处境 ─────────────────────────────────────────────
  /** 连续多少个回合没什么新东西算"原地打转"。 */
  idleAfterTurns: number
  /** 单轮 token 超过这个量算"这一轮很重"。 */
  heavyTokens: number
  /** 用户消息超过这个字符数算"一次给了很多"。 */
  longUserChars: number
}

/** 默认参数：温和中性、慢、克制。 */
export const DEFAULT_TUNABLES: MindTunables = {
  baseline: { valence: 0.05, arousal: 0.25, dominance: 0.5 },
  halfLifeMin: 90,
  moodHalfLifeHours: 12,
  gain: 1,
  eventMaxStrength: 0.25,
  pulseKeep: 12,
  emotionFloor: 0.02,
  selfReportMaxEmotions: 3,
  selfReportStrength: 0.18,
  selfReportMoodStep: 0.12,
  selfReportVoiceStep: 0.01,
  baselineHalfLifeDays: 30,
  baselineDriftLimit: 0.25,

  // 2026-11-29：决策 / 主动开口 / 思想 三段的默认值跟着功能一起删了（见接口声明处那段说明）。

  voiceDrift: 0.2,
  kernelDrift: 0.02,
  kernelHistoryKeep: 20,
  // 历史：默认留 7 天；2000 条是硬上限（正常会话碰不到，极端情况兜底）。
  historyKeepDays: 7,
  historyMax: 2000,

  // 与设置页那份保持一致（那边是 6 / 400）。两处不同的默认值 = 用户永远调不到他看到的那个数。
  // 短期 6 条：这些是每轮都要注入的，多于六条就是拿上下文换"记性"，不划算。
  memoryLongMax: 400,
  recallLimit: 5,
  // 跟 `character.ts` 的 `EVIDENCE_FLOOR` 一致（那里是这条规则的"消费者"）
  characterEvidenceFloor: 3,
  memoryMaxChars: 160,
  memorySelfMaxChars: 400,
  digestMaxChars: 600,
  memorySummarySteps: 20,
  bm25K1: 1.2,
  bm25B: 0.75,
  bm25Half: 1.5,

  idleAfterTurns: 4,
  // ⚠️ 这两个默认值**必须与设置页那份**（`dsh-mind/src/config.ts` 的 `CONFIG_FIELDS`）一致：
  // 两处写着不同的数，就等于"设置页显示 8000、实际跑 40000"，用户调了也不生效（真发生过）。
  // `heavyTokens` 判的是"这一轮**新写了**多少 token"，8000 已经是很长的一段。
  heavyTokens: 8_000,
  longUserChars: 800,
}

/** 半份配置 + 默认值 = 全量配置（外部只传想改的那几个）。 */
export function withDefaults(partial?: Partial<MindTunables>): MindTunables {
  if (!partial) return DEFAULT_TUNABLES
  return {
    ...DEFAULT_TUNABLES,
    ...partial,
    baseline: { ...DEFAULT_TUNABLES.baseline, ...(partial.baseline ?? {}) },
  }
}
