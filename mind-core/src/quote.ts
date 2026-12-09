/**
 * 出处校验：一条记忆引的那句原话，**真的在这一段对话里出现过吗？**
 *
 * ## 为什么这是闸门，不是注释（2026-12-10）
 *
 * 记忆类功能最坏的失败不是想不起来，是**想不起来还硬答**。而比那更糟的一种是：
 * 模型自己编一条记忆存进去，下一轮再把它当事实引用——两轮之后，
 * 它自己都分不清那是"发生过"还是"它编过"。
 *
 * 那个样子**看起来完全像它记得**，事后查不出来。所以必须在写入那一刻挡。
 *
 * ## 为什么只校验用户说的话
 *
 * 它自己的措辞不能当证据。它说"我决定用 pnpm"不构成"这件事发生过"——
 * 同一段对话里它还可以说"我决定用 npm"。证据只能是**这一段里人说过的原话**。
 *
 * ## 为什么是子串判定，不是模糊匹配
 *
 * 模糊匹配会让"意思差不多"的编造过关。这个功能的价值就在于**严格**：
 * 对不上就是拒收，让模型改一句真的引用（或者干脆别记这条）。
 *
 * 代价（主动接受）：它只能引完整的连续片段，不能跨句拼、不能改一个词。
 * 这正好是我们要的纪律——**引原话就该逐字**。
 */

import type { MemoryEntry } from './types.js'

/** 一句话的正文：`content` 可能是字符串，也可能是 `[{type:'text', text}]`。 */
type MessageLike = {
  role?: unknown
  content?: unknown
}

/**
 * 把一条消息的正文抽成纯文本。抽不出返回空串（不是 null，调用方不用判空两次）。
 *
 * 为什么要处理两种形状：宿主的 `Message.content` 在实测里是数组
 * （`[{"type":"text","text":"..."}]`），但老版本 / 别的 agent 可能是裸字符串。
 */
export function textOfMessage(message: MessageLike): string {
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    const piece = part as { type?: unknown; text?: unknown }
    if (piece.type === 'text' && typeof piece.text === 'string') parts.push(piece.text)
  }
  return parts.join('\n')
}

/**
 * 这一段对话里**用户说过的全部原话**拼成的语料。
 *
 * 只收 `role === 'user'`，别的一概不要：
 * - `assistant` = 它自己说的，不能当证据
 * - `tool` = 工具输出，不是人说的
 * - `system` / `developer` = 宿主注入的上下文，更不是
 */
export function userCorpus(messages: readonly MessageLike[]): string {
  const parts: string[] = []
  for (const message of messages) {
    if (message.role !== 'user') continue
    const text = textOfMessage(message)
    if (text !== '') parts.push(text)
  }
  return parts.join('\n')
}

/** 校验结果。拒收的原因要能一句说清，否则用户看到"没记上"却不知道为什么。 */
export interface QuoteCheck {
  ok: boolean
  /** 不通过时的原因（给模型看，也写进日志）。 */
  reason?: string
}

/** 引用的最短长度：太短的引用（"那个"、"好"）在任何一段对话里都能撞上，等于没校验。 */
const MIN_QUOTE_CHARS = 6

/**
 * 校验一条记忆的出处。
 *
 * @param entry 待写入的条目（只看 `quote`）
 * @param messages 这一段的消息历史（`session.deriveMessages()`）
 */
export function checkQuote(entry: Pick<MemoryEntry, 'quote'>, messages: readonly MessageLike[]): QuoteCheck {
  const quote = (entry.quote ?? '').trim()
  if (quote === '') {
    return {
      ok: false,
      reason: '这条没有出处。写记忆时必须把「让你记下它的那句原话」一起带上（quote），逐字复制，不要改写。',
    }
  }
  if (quote.length < MIN_QUOTE_CHARS) {
    return {
      ok: false,
      reason: `出处只有 ${quote.length} 个字，太短了——这么短的片段在任何话里都能撞上，等于没有校验。引一句完整的。`,
    }
  }
  const corpus = userCorpus(messages)
  if (corpus === '') {
    return {
      ok: false,
      reason: '这一段读不到用户说过的话（消息历史为空），所以没法定出处。这次先不记。',
    }
  }
  if (!corpus.includes(quote)) {
    return {
      ok: false,
      reason: `出处「${quote.slice(0, 40)}」在这一段对话里找不到。引用必须**逐字**来自用户说过的话，不能改写、不能拼。`,
    }
  }
  return { ok: true }
}

/**
 * 这一条算不算"老条目"（没有出处概念的年代写下的）。
 *
 * 用途只有一个：面板上标注「早先记的，没有出处」。
 * 它**照常召回**——老数据是真数据，不能因为新规则就废掉。
 */
export function isLegacyEntry(entry: Pick<MemoryEntry, 'quote'>): boolean {
  return (entry.quote ?? '').trim() === ''
}
