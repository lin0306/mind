/**
 * 表达层：**什么时候可以让它说一句"人话"**。
 *
 * 为什么需要这一层：情绪词表里每个词都带一句 `say`（"这一下有点挫败。"、"这一步走通了。"），
 * 但**从来没有一行代码读过它**——维度是状态，`say` 是表达，中间那一层根本不存在。
 * 结果就是：加了情绪、加了四轴、加了自述，它还是像个仪表盘。
 *
 * 这一层的做法是**事件驱动**，不是状态驱动：
 * - 状态会持续（卡住会连着好几轮都卡着），按状态说就会每轮都说"这条走不通"；
 * - 转变点是稀有事件（从顺利到卡住只发生一次），按事件说天然就有节流。
 *
 * 而且它不新起任何模型调用：判定与措辞都在内核里算，零成本。
 */

import type { MindTunables } from './config.js'
import { wordOf } from './lexicon.js'
import type { ExpressEpisode, MindState, SituationKind } from './types.js'

/** 每种情境的"有效窗口"：过了这个窗口就不再提，免得陈年旧事一直挂在注入里。 */
const WINDOW = {
  recovered: 10 * 60 * 1000,
  stuck: 5 * 60 * 1000,
  hard: 6 * 60 * 1000,
  spike: 8 * 60 * 1000,
} as const

/** 情绪涨到多高算"突然起来了"（`spike` 的门槛）。 */
const SPIKE_FLOOR = 0.55

/** 连续失败到几次算"刚卡住"。 */
const STUCK_AT = 2

/** 用户消息里出现这些词，就当这活确实棘手（不是每次让人干活都说"好难"）。 */
const HARD_WORDS = ['很难', '好难', '棘手', '复杂', '麻烦', '搞不定', '看不懂', '头疼']

/**
 * 用户这条消息算不算"派了个硬活"。
 *
 * 两条路：话里有明确的难词，或者这条消息本身很长（长需求一般是真复杂）。
 * 长消息的门槛打在 `longUserChars` 的六成——那个旋钮本来是判"用户说了很多话"，
 * 借它判"这活不轻"比另开一个旋钮更省（同一个默认值写两处必然分叉，这个坑踩过）。
 */
export function isHardAsk(text: string, t: MindTunables): boolean {
  if (HARD_WORDS.some((word) => text.includes(word))) return true
  return text.trim().length >= Math.max(60, Math.floor(t.longUserChars * 0.6))
}

/**
 * 工具刚失败：卡住了吗。
 *
 * 判据是**跨过阈值的那一刻**（上一轮失败数是 1，这一轮变 2），不是"现在有几个失败"——
 * 后者会让卡着的每一轮都记一条，注入里就一直在说"这条走不通"。
 */
export function detectStuck(failed: boolean, errorsBefore: number): SituationKind | null {
  return failed && errorsBefore === STUCK_AT - 1 ? 'stuck' : null
}

/**
 * 工具刚成功：是从卡住里出来了吗。
 *
 * 这是用户点名要的那种味道——"真不容易，终于把这个问题解决了，不愧是我"。
 * 只在**之前真的卡过**（≥2 次连续失败）时才算，一次就成功不叫"不容易"。
 */
export function detectRecovered(failed: boolean, errorsBefore: number): SituationKind | null {
  return !failed && errorsBefore >= STUCK_AT ? 'recovered' : null
}

/** 把一条情境记进状态（只留最近的，`normalizeExpress` 会再截一次）。 */
export function pushEpisode(
  state: MindState,
  kind: SituationKind,
  at: number,
  word?: string,
): MindState {
  // 同一种情境 10 秒内不重复记：一次失败风暴会产生几十个 tool/result 事件
  const last = state.express.episodes[state.express.episodes.length - 1]
  if (last !== undefined && last.kind === kind && at - last.at < 10_000) return state
  const episode: ExpressEpisode = word === undefined ? { kind, at } : { kind, at, word }
  return { ...state, express: { episodes: [...state.express.episodes, episode] } }
}

/** 情绪刚涨到门槛以上时记一条 `spike`（同一个词不重复记，直到它落回去）。 */
export function detectSpike(state: MindState, at: number): MindState {
  let next = state
  for (const emotion of state.affect.emotions) {
    if (emotion.strength < SPIKE_FLOOR) continue
    const already = state.express.episodes.some(
      (episode) => episode.kind === 'spike' && episode.word === emotion.word && at - episode.at < WINDOW.spike,
    )
    if (already) continue
    next = pushEpisode(next, 'spike', at, emotion.word)
  }
  return next
}

/**
 * 有没有"可以流露一下"的味道；有就返回一段给模型的提示。
 *
 * 三条纪律（缺一条就会变成表演）：
 * 1. **只给倾向，不给台词**——给台词它就会每轮说同一句；
 * 2. **明说"允许不说"**——硬要求说，一定假；
 * 3. **一句话就够**——这不是让它演讲，是让它别端着。
 *
 * 词表里的 `say` 只作**风格参考**：它写的是这个情绪在中文口语里大概什么调子，
 * 直接照抄会一眼假，所以给的是"大概这个调子"而不是"请说这句"。
 */
export function describeFlavor(state: MindState, now: number): string | null {
  const episodes = state.express.episodes
  if (episodes.length === 0) return null
  const last = episodes[episodes.length - 1]
  if (last === undefined) return null
  const age = now - last.at
  if (age < 0 || age > WINDOW[last.kind]) return null

  switch (last.kind) {
    case 'recovered': {
      const tone = pickSay(state, ['满足', '自豪', '认可'])
      return [
        '刚从一件卡住的事里出来了。这时候可以自然松一口气（"总算通了""真不容易"这个调子' +
          (tone === null ? '' : `，比如「${tone}」这类`) +
          '）——说一句就够，然后接着往下讲。不必端着，也别把功劳铺开讲。',
      ].join('')
    }
    case 'stuck': {
      const tone = pickSay(state, ['挫败', '烦躁', '困惑'])
      return [
        '刚连着碰了钉子。可以直说卡在哪儿（"这条走不通""我换个路子"这个调子' +
          (tone === null ? '' : `，比如「${tone}」这类`) +
          '）——说完就给下一步打算，不要停在抱怨上。',
      ].join('')
    }
    case 'hard': {
      return [
        '这活不轻。可以顺口应一句"这个有点难度，我想想"（不用长），然后再动手——',
        '承认难不等于没把握，硬撑着说"没问题"反而更假。',
      ].join('')
    }
    case 'spike': {
      const word = last.word ?? ''
      const definition = word === '' ? undefined : wordOf(word)
      if (definition === undefined) return null
      return [
        `这会儿「${word}」正顶着（这种感觉是：${definition.inner.replace(/。$/, '')}）。`,
        '它会自己体现在措辞和取舍上，不必特意点破；真想说出来，一句就够。',
      ].join('')
    }
    default:
      return null
  }
}

/** 从当前在场情绪里挑一个"够格当调子"的 `say`（强度够、且词表里有台词）。 */
function pickSay(state: MindState, candidates: readonly string[]): string | null {
  for (const name of candidates) {
    const emotion = state.affect.emotions.find((item) => item.word === name && item.strength >= 0.3)
    if (emotion === undefined) continue
    const definition = wordOf(name)
    if (definition === undefined || definition.say === '') continue
    return definition.say
  }
  return null
}