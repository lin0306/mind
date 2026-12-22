/**
 * 四类变化历史（情绪 / 心境 / 性格 / 说话习惯）的追加与裁剪。
 *
 * 2026-12-22 用户要四条曲线，并明确：
 * - 「每次的数值都要记录来源」——每条记录都必须带 `source`；
 * - 「实际记录的数据，是不止 10 条的，得记录一个时间段的历史」——
 *   不能再按"最近 10 次"截断，要按时间窗保留（`historyKeepDays`），外加一个条数硬上限（`historyMax`）。
 * - 「会话顶部也需要加一个 tab，显示统计」——历史存在会话状态里（`MindState.history`），
 *   从会话日志折叠而来；将来会话顶部的统计页读同一份数据。
 *
 * 这里只做两件事：**追加**与**裁剪**。什么时候记、来源怎么写，在各触发点现场
 * （`fold.ts` / `persona.ts` / `character.ts` 的调用处）决定——那儿才知道"因为什么"。
 */

import { DAY } from './dynamics.js'
import type { MindTunables } from './config.js'
import type { EmotionTrace, HistoryRecord, Vector3 } from './types.js'

/**
 * 追加一批历史，并按时间窗与条数上限裁掉旧的。
 *
 * - 传进来的 `records` 为空时原样返回 `history`（保持引用：高频事件不触发下游工作）。
 * - `historyKeepDays <= 0` 时一条都不留（用 0 关掉历史记录）。
 * - 时间基准取**这批里最新的一条**而不是 `Date.now()`：折的还是事件时间，可回放。
 */
export function appendHistory(
  history: readonly HistoryRecord[],
  records: readonly HistoryRecord[],
  t: MindTunables,
): HistoryRecord[] {
  if (t.historyKeepDays <= 0) return []
  if (records.length === 0) return history as HistoryRecord[]
  const latest = records.reduce((max, record) => Math.max(max, record.at), Number.NEGATIVE_INFINITY)
  const cutoff = latest - t.historyKeepDays * DAY
  const merged = [...history, ...records].filter((record) => record.at >= cutoff)
  const max = Math.max(1, Math.floor(t.historyMax))
  return merged.length > max ? merged.slice(-max) : merged
}

/** 情绪集合有没有真的变（按词比强度，**不看数组顺序**——trace 会按强度重排）。 */
export function emotionsChanged(before: readonly EmotionTrace[], after: readonly EmotionTrace[]): boolean {
  if (before.length !== after.length) return true
  const seen = new Map(before.map((trace) => [trace.word, trace.strength]))
  for (const trace of after) {
    if (seen.get(trace.word) !== trace.strength) return true
  }
  return false
}

/** 心境三维有没有真的变。 */
export function moodChanged(before: Vector3, after: Vector3): boolean {
  return (
    before.valence !== after.valence ||
    before.arousal !== after.arousal ||
    before.dominance !== after.dominance
  )
}
