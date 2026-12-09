/**
 * 会话简介：从**这一段已确认的记忆**派生出一两句话。
 *
 * ## 为什么要它（2026-12-10）
 *
 * 面板记忆页原来是"按会话分组、条目平铺"，用户否掉了那个切法：
 *
 * > 现在这一页把记忆切成"一个记忆、一个会话记忆"几块，看起来乱。
 * > **问题是切法，不是样式。**
 *
 * 切法错在从目录出发。正确的切法是**从"这一段"出发**：先给人一句"这段在干什么"，
 * 他才知道要不要往下看别人的记忆。
 *
 * ## 为什么是纯规则、不调模型
 *
 * 简介的作用只是"让人一眼认出来"，不需要好看。每段多一次模型调用换一句更好的话，
 * 不划算——而且那会让简介每次重算都不一样，"这段在干什么"不该每看一次变一个说法。
 *
 * ## 抽不出就返回 null
 *
 * 没有记忆、或者记忆都不够重要 → 没有简介。本项目的老规矩：
 * 没有素材时，这一段的正确形式就是不存在，不拿"暂无简介"去填。
 */

import type { MemoryEntry, SessionBrief } from './types.js'

/** 简介里最多放几条记忆。三条已经够认出来，再多就成流水账了。 */
const BRIEF_MAX_ITEMS = 3

/** 进简介的最低重要度：太随意的事不该代表这一段在干什么。 */
const BRIEF_MIN_IMPORTANCE = 0.4

/** 单条摘录最多保留多少字（超了截断，简介不该比条目还长）。 */
const BRIEF_ITEM_MAX_CHARS = 34

/**
 * 从这一段的记忆里派生简介。
 *
 * @param entries **已经筛成这一段**的条目（调用方负责按 sessionId 过滤）
 * @param now 现在的时间，写进 `derivedAt`
 * @returns 抽得出就给一份，抽不出返回 `null`
 */
export function describeSessionBrief(entries: readonly MemoryEntry[], now: number): SessionBrief | null {
  // 孤儿条目（出处失效）不进简介：它连"从哪来的"都不知道，不该代表这一段。
  const usable = entries.filter((entry) => entry.orphaned !== true)
  if (usable.length === 0) return null

  // 排序：重要度优先，其次新近。这两样合起来才是"这段最要紧的事"。
  const picked = [...usable]
    .filter((entry) => entry.importance >= BRIEF_MIN_IMPORTANCE || usable.length <= BRIEF_MAX_ITEMS)
    .sort((a, b) => b.importance - a.importance || b.lastAt - a.lastAt)
    .slice(0, BRIEF_MAX_ITEMS)

  // 全都被重要度门槛挡掉 → 没东西可讲。不要为了"有简介"去凑一条不重要的。
  if (picked.length === 0) return null

  const items = picked.map((entry) => trim(entry.text, BRIEF_ITEM_MAX_CHARS))
  // 两句以内：一条记忆就直接陈述，多条用分号连。
  const text = items.length === 1 ? (items[0] as string) : items.join('；')
  return { text, derivedAt: now, basedOn: usable.length }
}

/**
 * 简介该不该重算。
 *
 * 判据只有一条：**记忆条数变了**。
 *
 * 为什么不比时间（"超过 N 天就重算"）：那会让一句正确的话无缘无故变样。
 * 内容没变就不该重算——简介是索引，索引跟着数据走，不跟着日历走。
 */
export function briefStale(brief: SessionBrief | null, entryCount: number): boolean {
  if (brief === null) return entryCount > 0
  return brief.basedOn !== entryCount
}

/** 截断并补省略号。不截在半个字上——中文没有这个问题，但要裁掉结尾空白。 */
function trim(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length <= max ? one : `${one.slice(0, max)}…`
}
