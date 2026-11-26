/**
 * 动作日志：**做过什么**。
 *
 * 用户的原话是"就像写代码，改了什么，要有对应的 changelog 记录"。
 * 但 changelog 是**可修订**的（推翻前面的就改前面的），而这里记的是**不可变事实**：
 * 这一刻我确实改了这个文件、确实这么验过。要推翻就另记一条，不改正文——
 * 改了就分不清"当时做了什么"和"现在认为什么"。
 *
 * 为什么四要素缺一不可：只记"改了 render.ts"下次查不到任何有用的东西。
 * 真正有用的是"为什么改"（根因）与"怎么验的"（下次照做）。
 */

import type { ActionRecord } from './types.js'

/** 本会话最多留多少条（默认值兜底；实际用 `t.actionLogMax`，设置里可调）。 */
export const ACTIONS_MAX = 200

/**
 * 动作 id：跟 `memory.ts` 的 `makeId` 一个路子（纯函数、零依赖）。
 *
 * 不用 `node:crypto`：这个包**不许依赖任何 Node 内置模块**，
 * 它是"与宿主无关的纯函数内核"，进了 crypto 就绑死在 Node 上了。
 */
function actionId(what: string, why: string, at: number): string {
  let hash = 0
  const seed = `${what}|${why}`
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0
  }
  return `act-${(hash >>> 0).toString(36)}-${Math.floor(at / 1000).toString(36)}`
}

/** 单个字段的长度上限：注入里不可能放宽，写歪了只会把文件撑大。 */
const FIELD_MAX = 400

/** 一个动作四要素的原始输入（`inner_note` 里给的就是它）。 */
export interface ActionInput {
  what?: string
  why?: string
  verify?: string
  impact?: string
}

function clean(text: string | undefined, max = FIELD_MAX): string {
  if (typeof text !== 'string') return ''
  const trimmed = text.replace(/\s+/g, ' ').trim()
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
}

/**
 * 造一条动作记录；四要素缺任何一个就**不记**。
 *
 * 为什么这么严：允许缺项的话，实机上它一定会只写 `what`（最容易写的那一项），
 * 于是这条日志就退化成"改了 render.ts"，跟没记一样。
 * 宁可这一轮不记，也不要攒一堆没用的。
 */
export function makeAction(input: ActionInput, at: number, sessionId?: string): ActionRecord | null {
  const what = clean(input.what)
  const why = clean(input.why)
  const verify = clean(input.verify)
  const impact = clean(input.impact)
  if (what === '' || why === '' || verify === '' || impact === '') return null
  const id = actionId(what, why, at)
  return sessionId === undefined || sessionId === ''
    ? { id, what, why, verify, impact, at }
    : { id, what, why, verify, impact, at, sessionId }
}

/** 追加一条，超上限丢最老的。`max` 走设置里的「动作日志保留条数」。 */
export function pushAction(
  actions: readonly ActionRecord[],
  record: ActionRecord,
  max = ACTIONS_MAX,
): ActionRecord[] {
  // 同 id 已经在里面（重放同一个事件）就不重复追加
  if (actions.some((item) => item.id === record.id)) return [...actions]
  const next = [...actions, record]
  return next.length > max ? next.slice(-max) : next
}

/** 一条的显示形态（`recall_memory` 的结果与面板都用它，措辞只有一处真相）。 */
export function renderActionLine(record: ActionRecord): string {
  return (
    `　· ${record.what}\n` +
    `　　为什么：${record.why}\n` +
    `　　怎么验的：${record.verify}\n` +
    `　　影响面：${record.impact}`
  )
}

/**
 * 挑跟当前意图最相关的几条动作（`recall_memory` 用）。
 *
 * 打分只看字面重合：动作日志是中文短句，语义检索在这里是过度设计，
 * 而且零依赖是这个内核的硬约束。
 */
export function matchActions(
  actions: readonly ActionRecord[],
  query: string,
  limit: number,
): ActionRecord[] {
  const words = query
    .toLowerCase()
    .split(/[\s,，。;；、:：/\\|]+/)
    .map((word) => word.trim())
    .filter((word) => word.length >= 2)
  if (words.length === 0) return []
  const scored = actions
    .map((record) => {
      const haystack = `${record.what} ${record.why} ${record.verify} ${record.impact}`.toLowerCase()
      const hits = words.filter((word) => haystack.includes(word)).length
      return { record, hits }
    })
    .filter((item) => item.hits > 0)
    .sort((a, b) => b.hits - a.hits || b.record.at - a.record.at)
  return scored.slice(0, Math.max(1, limit)).map((item) => item.record)
}