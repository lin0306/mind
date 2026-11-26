/**
 * 思想层。
 *
 * 这里的取舍是整个项目最关键的一条：**思想不由第二个模型模拟**。
 *
 * 理由是三条硬的：
 * 1. 钱与延迟——每轮再跑一次模型，成本翻倍，而"像人"的收益并不随调用次数线性增长；
 * 2. 不可回放——同一份会话日志折两次会得到两套思想，这个项目的立身之本（状态可重放）就没了；
 * 3. 不可审计——你没法回答"它当时到底在想什么"，因为它每次都在重新想。
 *
 * 所以做法是：模型在**真的产生了值得留下的判断**时，调用 `inner_note` 工具写一条。
 * 那条工具调用本身就落在会话日志里，于是思想变成**日志的一部分**，可回放、可审计、可解释。
 * 没有值得写的就不写——大多数回合是空的，这正是"人不是每句话都在深想"。
 */

import type { MindTunables } from './config.js'
import { MIN, regress } from './dynamics.js'
import type { ThoughtState } from './types.js'

/** `inner_note` 工具的参数。字段全部可选：写得出哪条就写哪条。 */
export interface InnerNote {
  /** 我此刻在意的是什么。 */
  intent?: string
  /** 下一步具体做什么（行动卡的一行）。 */
  nextAction?: string
  /** 卡在哪（人话）。没卡着就不填；填了就是"这一轮我被什么挡住了"。 */
  blocker?: string
  /** 我打算怎么做（工作判断）。 */
  workingJudgment?: string
  /** 悬着的张力 0..1：有没解决的矛盾就 >0。 */
  tension?: number
  /** 我这样想对不对（元认知自查）。 */
  metaCheck?: string
  /** 我想多看一眼的地方。 */
  curiosity?: string
  /**
   * 我的人设自述：一段「我是个什么样的人、怎么说话」的话。
   *
   * 人设变化慢（天/月尺度），所以不必常写——觉得"这就是我了"的时候写一次就够。
   * 注入时优先用这段原文，没有才回退到按四轴拼的规则文案。
   */
  selfPortrait?: string
  /**
   * 记一条**动作日志**：这一轮真正做了什么。
   *
   * 四要素缺一不可（`what` / `why` / `verify` / `impact`）——只写"改了 render.ts"
   * 下次查不到任何有用的东西，那等于没记。所以缺项就整条不记。
   */
  action?: { what?: string; why?: string; verify?: string; impact?: string }
  /**
   * 调一下**内核**：我的名字/自称，或我认的理的权重。
   *
   * 2026-11-24 新增。内核以前只能靠"自评反复出现"慢慢沉淀（`settleKernel`），
   * 那条路已经删了——它拿自评当证据，而自评是错的。
   * 现在改由**它自己显式调整**：真想清楚"我是个什么样的人"时写一次，
   * 每次改动都会留一条快照（可回滚、可审计）。
   *
   * **硬边界（`boundaries`）不在这里**：那是安全底线，只有用户能改。
   */
  kernel?: {
    /** 名字 / 自称。 */
    name?: string
    /** 我认的理的权重（键 -> 0..1）。只改传上来的那些键，其余不动。 */
    values?: Record<string, number>
    /** 为什么这么改（写进快照，将来回看时知道当时的理由）。 */
    why?: string
  }
}

/** 人设自述的长度上限。 */
// 不用 tunables：这是"一段话能有多长"的硬边界，不是用户该调的旋钮
// （放进设置页就会和内核默认值分叉，那个坑已经踩过）。
const PORTRAIT_MAX = 400

/** 截断一条自我陈述，防止把提示词撑爆。 */
function clip(text: string | undefined, max: number): string | null {
  if (typeof text !== 'string') return null
  const trimmed = text.replace(/\s+/g, ' ').trim()
  if (!trimmed) return null
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
}

/** 写一条思想。 */
export function applyNote(
  thought: ThoughtState,
  note: InnerNote,
  at: number,
  t: MindTunables,
): ThoughtState {
  const tension = typeof note.tension === 'number' && Number.isFinite(note.tension)
    ? Math.min(Math.max(note.tension, 0), 1)
    : thought.tension
  // 人设自述只在新写了非空内容时替换：没写就保留上一份，不要被"这一轮没提人设"冲掉
  const portrait = clip(note.selfPortrait, PORTRAIT_MAX)

  return {
    tension,
    intent: clip(note.intent, 60) ?? thought.intent,
    // 下一步与卡点：**写了才覆盖**。没写就保留上一份——它们比判断更"持久"，
    // 一轮没提不等于"没有下一步"了。
    nextAction: clip(note.nextAction, t.noteMaxChars) ?? thought.nextAction,
    // 卡点相反：写空串视为"卡点解除了"（它自己说通了）。`clip('')` 返回 null，
    // 所以这里不能用 `??`，要区分"没传"和"传了空串"。
    blocker:
      note.blocker === undefined
        ? thought.blocker
        : note.blocker.trim() === ''
          ? null
          : clip(note.blocker, t.noteMaxChars),
    judgment: clip(note.workingJudgment, t.noteMaxChars) ?? thought.judgment,
    metaCheck: clip(note.metaCheck, t.noteMaxChars) ?? thought.metaCheck,
    curiosity: clip(note.curiosity, t.noteMaxChars) ?? thought.curiosity,
    selfPortrait: portrait === null ? thought.selfPortrait : { text: portrait, at },
    noteCount: thought.noteCount + 1,
    openLoops: tension > 0.05 ? thought.openLoops + 1 : thought.openLoops,
    updatedAt: at,
  }
}

/** 一次有效的行动会消解一部分张力。 */
export function relieve(
  thought: ThoughtState,
  amount: number,
  at: number,
): ThoughtState {
  if (thought.tension <= 0) return thought
  const tension = Math.max(thought.tension - amount, 0)
  return {
    ...thought,
    tension,
    openLoops: tension <= 0.05 ? 0 : thought.openLoops,
    updatedAt: at,
  }
}

/** 没人管的张力自己会淡（默认半衰期 4 小时）。 */
export function tickTension(thought: ThoughtState, now: number, t: MindTunables): ThoughtState {
  const dt = now - thought.updatedAt
  if (dt <= 0) return thought
  const next = regress(thought.tension, 0, dt, t.tensionHalfLifeMin * MIN)
  if (Math.abs(next - thought.tension) < 1e-4) return thought
  return { ...thought, tension: next, updatedAt: now }
}

/** 新回合开始：清掉回合内的计数（思想本身留着）。 */
export function beginTurn(thought: ThoughtState): ThoughtState {
  return thought
}

/** 这条思想值不值得进提示词。 */
export function hasSomething(thought: ThoughtState): boolean {
  return Boolean(thought.judgment || thought.intent || thought.tension > 0.1 || thought.curiosity)
}

/** 给面板/命令看的几行中文。 */
export function describeThought(thought: ThoughtState): string[] {
  const lines: string[] = []
  if (thought.intent) lines.push(`在意：${thought.intent}`)
  if (thought.judgment) lines.push(`判断：${thought.judgment}`)
  if (thought.tension > 0.05) lines.push(`悬着：${thought.tension.toFixed(2)}（没解决的矛盾）`)
  if (thought.metaCheck) lines.push(`自查：${thought.metaCheck}`)
  if (thought.curiosity) lines.push(`好奇：${thought.curiosity}`)
  if (lines.length === 0) lines.push('（没有留下思想——大多数回合本来就没有）')
  return lines
}
