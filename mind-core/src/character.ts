/**
 * 性格：**从行为算出来的人格**，不是它自己说的。
 *
 * 为什么必须这样：原来的 `traits` 是从**它说的话**里提炼的——它说"我每次都跑测试"，
 * 就被记成"重视验证"，哪怕一次没跑。那等于自欺，也是闭环断掉的那一环。
 *
 * 所以这里的每一个维度都有明确的**行为证据**，并且记住证据条数：
 * 证据不够（`evidence < 3`）就显示"证据不足"，**不许拿一两次行为给它定性**。
 *
 * 维度取大五里能从会话里真采到的那几个。采不到的宁可留空，也不编
 * （宜人性就属于容易编成"被否次数"的那种，所以它的算法写死得很克制）。
 */

import type { BigFiveAxis, CharacterState } from './types.js'

/** 证据不够就一直显示"证据不足"：一两次行为定性 = 编。（默认值兜底，可被设置覆盖。） */
export const EVIDENCE_FLOOR = 3

/**
 * 每次新证据挪多少。
 *
 * 定成 0.25 是为了跟 `EVIDENCE_FLOOR` 对齐：攒够 3 条证据就该能定性
 * （0.5 + 0.2 × (1 − 0.75³) ≈ 0.62，刚过 0.6 的线）。
 * 定小了会出现"证据够了但数值还趴在 0.5 上"——那样面板说"证据充足"、
 * 注入里却什么都不显示，两边对不上。
 */
const RATE = 0.25

/** 把一条证据并进某个维度：`target` 是这次行为"像什么样的人"（0..1）。 */
export function observe(axis: BigFiveAxis, target: number, evidence = 1): BigFiveAxis {
  const clamped = Math.min(Math.max(target, 0), 1)
  return {
    value: axis.value + (clamped - axis.value) * RATE,
    evidence: axis.evidence + evidence,
  }
}

/** 初始：全部 0.5、零证据（等于"还不知道它是什么样的人"）。 */
export function emptyCharacter(): CharacterState {
  const axis = (): BigFiveAxis => ({ value: 0.5, evidence: 0 })
  return {
    conscientiousness: axis(),
    stability: axis(),
    openness: axis(),
    extraversion: axis(),
    agreeableness: axis(),
  }
}

/**
 * 这一轮**有没有验证行为**：跑过测试 / 校验 / 构建 / 读过文件都算。
 *
 * 判的是工具名而不是它的自我描述——"我验过了"这句话不算证据。
 */
export function isVerificationTool(name: string): boolean {
  const lowered = name.toLowerCase()
  return (
    lowered.includes('bash') ||
    lowered.includes('shell') ||
    lowered.includes('test') ||
    lowered.includes('read') ||
    lowered.includes('glob') ||
    lowered.includes('grep') ||
    lowered.includes('validate') ||
    lowered.includes('build')
  )
}

/** 它这一轮**声称完成**了吗（文本证据）。 */
export function claimsDone(text: string): boolean {
  return /(搞定了|完成了|改好了|做好了|写好了|通过了|没问题了|done|finished)/i.test(text)
}

/**
 * 一轮结束时更新五维。
 *
 * 输入全是**这一轮的行为统计**，没有一项来自它的自我评价：
 * - `verified`：这一轮调用过验证类工具
 * - `claimedDone`：这一轮声称完成
 * - `toolNames`：这一轮调用过的工具名（判开放性与重复度）
 * - `newTools`：其中**本会话第一次出现**的工具名
 * - `hadError` / `recovered`：这一轮出过错 / 从错里出来了
 * - `pushback`：这一轮被用户否掉
 * - `spokeUp`：这一轮主动开口过
 */
export interface BehaviorRound {
  verified: boolean
  claimedDone: boolean
  toolNames: readonly string[]
  newTools: number
  hadError: boolean
  recovered: boolean
  pushback: boolean
  spokeUp: boolean
}

/**
 * 把一轮行为并进性格。**只在有实际动作时才动**——空转的一轮不该改变"我是什么样的人"。
 */
export function observeRound(character: CharacterState, round: BehaviorRound): CharacterState {
  const acted = round.toolNames.length > 0 || round.spokeUp || round.claimedDone
  if (!acted) return character
  let next = character

  // 尽责性：说了"完成"到底验没验。这是最能区分"交付就算"与"没验证不算完"的一条。
  if (round.claimedDone) {
    next = { ...next, conscientiousness: observe(next.conscientiousness, round.verified ? 0.85 : 0.2) }
  } else if (round.verified) {
    next = { ...next, conscientiousness: observe(next.conscientiousness, 0.7) }
  }

  // 开放性：这一轮有没有用新做法。全是老套路就往下走。
  if (round.toolNames.length > 0) {
    const fresh = round.newTools / round.toolNames.length
    next = { ...next, openness: observe(next.openness, Math.min(1, 0.3 + fresh)) }
  }

  // 稳定性：出了错能不能回来。只出错不恢复是低分，恢复了是高分。
  if (round.hadError) {
    next = { ...next, stability: observe(next.stability, round.recovered ? 0.8 : 0.35) }
  }

  // 外向性：会不会自己开口。
  if (round.spokeUp) next = { ...next, extraversion: observe(next.extraversion, 0.8) }

  // 宜人性：**只在不爽时才记证据**。被否掉之后仍然干活（而不是撂挑子），说明它服从事实而非情绪。
  // 这条刻意写得保守：它的目标是"别编"，不是"算得漂亮"。
  if (round.pushback) {
    next = { ...next, agreeableness: observe(next.agreeableness, round.toolNames.length > 0 ? 0.65 : 0.4) }
  }

  return next
}

/** 哪些维度的证据还不够（面板据此显示"证据不足"，注入里也不许出现）。 */
export function weakAxes(character: CharacterState, floor = EVIDENCE_FLOOR): (keyof CharacterState)[] {
  return (Object.keys(character) as (keyof CharacterState)[]).filter(
    (key) => character[key].evidence < floor,
  )
}

/** 维度的人话名字（面板与注入共用，措辞只有一处真相）。 */
export const AXIS_LABEL: Record<keyof CharacterState, string> = {
  conscientiousness: '较真',
  stability: '稳',
  openness: '愿意换做法',
  extraversion: '爱开口',
  agreeableness: '服理不服气',
}

/**
 * 一个维度翻成人话。**只给有证据的那些**。
 *
 * 高分与低分都只是一句话，不带数字——注入里不许出现读数（已有断言盯着）。
 */
export function describeAxis(
  key: keyof CharacterState,
  axis: BigFiveAxis,
  /** 证据门槛（设置里可调，默认 3）。低于它就返回 null——不许下结论。 */
  floor = EVIDENCE_FLOOR,
): string | null {
  if (axis.evidence < floor) return null
  const label = AXIS_LABEL[key]
  if (axis.value >= 0.6) return `${label}（多次见到）`
  if (axis.value <= 0.4) return `${label}这件事上还不太稳定（多次见到）`
  return null
}