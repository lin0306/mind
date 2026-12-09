/**
 * 记忆（2026-11-26 改型：一棵树，一张表）。
 *
 * 形状只有一句话：**工作区 1:N 会话，会话 1:N 记忆，一条记忆只属于一个会话。**
 *
 * 落到数据上就是 `MemoryState.entries` 一张平表，每条都带 `sessionId`。
 * 「当前会话」「本工作区」「跨工作区」不是三份数据，是**同一张表的三个过滤**——
 * 所以同一条记忆不可能有两个家，也就不需要"升格""搬家""去重副本"那一整套补丁。
 *
 * 早先这里分过层（短期 / 会话 / 全局，外加 scope 与升格闸门）。删掉的理由：
 *   · 分层的本意是"重要的才配留在长期"——那个判断本来就是它自己的事，
 *     它觉得值得记就会写，不该由我们再设一道重要度门槛去替它筛；
 *   · 层一多，"这条住哪儿"就成了要反复回答、反复说岔、反复搬家的问题，
 *     而每次搬家都带一套新 bug（两处副本、面板重复、日记被别的会话代笔）。
 *
 * 这个文件只管记忆的**内容与检索**。它属于哪个工作区、哪个会话，
 * 由调用方传进来的 `sessionId` / `ws` 决定。
 */

import { DEFAULT_TUNABLES, type MindTunables } from './config.js'
import { DAY } from './dynamics.js'
import type { MemoryEntry, MemoryState } from './types.js'

/** 记忆分类的中文名（展示用；数据里存英文键，展示永远是中文）。 */
export const KIND_LABEL: Record<MemoryEntry['kind'], string> = {
  fact: '事实',
  agreement: '约定',
  preference: '偏好',
  lesson: '教训',
}

/** 生成一个稳定 id：同一段文本 + 同一个时刻只会有同一个 id。 */
export function makeId(text: string, at: number): string {
  let hash = 0
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) | 0
  }
  return `m${(hash >>> 0).toString(36)}-${Math.floor(at / 1000).toString(36)}`
}

/**
 * 造一条记忆条目（入库前的统一入口）。
 *
 * `ws` 是**弱绑定**的工作区键：空/缺省 = 全局（关于"人"的偏好），
 * 有值 = 只在那个工作区里注入。故意不把 ws 并进 id：id 是"同一段文本 + 同一时刻"的
 * 稳定指纹，遗忘名单与加固都按它认条目，加进工作区只会让同一句话在换目录后认不出来。
 */
export function makeEntry(input: {
  kind: MemoryEntry['kind']
  text: string
  importance?: number
  because?: string
  at: number
  maxChars: number
  ws?: string | null
  /**
   * 写下这条时的会话 id。**这条记忆的家。**
   *
   * 缺省时落 `''`（"不知道是哪一段"）——老档案与迁移前的条目就是这个形状。
   * 不让它强必填，是因为条目会先被造出来再被归位；`normalizeMemory` 负责把
   * 无主的条目收进 `legacy` 会话。
   */
  sessionId?: string
  /** 谁写的：`self` = 它自己写的，缺省 = 从用户原话里摘的。见 types.ts 的 `MemoryEntry.origin`。 */
  origin?: MemoryEntry['origin']
  /** 写在第几个事件上（可以回到日志）。 */
  seq?: number
  /** 出处：整理成这条记忆的那句原话，逐字（2026-12-10）。缺省 = 没有出处。 */
  quote?: string
}): MemoryEntry {
  const text = clipText(input.text.replace(/\s+/g, ' ').trim(), input.maxChars)
  // 会话 id：**只要给了就留**（2026-11-25 起）。2026-11-26 起它是家的同义词，
  // 所以留空也照写——"不知道是哪一段"本身就是一种要如实记下的状态。
  const session = typeof input.sessionId === 'string' ? input.sessionId : ''
  // 工作区的三档语义逐字保留（`null` / `''` / 缺省），面板靠它分档：
  //   `null` = 写下的时候不在任何项目里；`''` = 显式全局（老档案的偏好）；
  //   缺省   = 当年还没有这个字段。**注意**：现在它只是会话属性的冗余，
  //   谁是权威见 `normalizeMemory`——两处说岔了以会话为准。
  return {
    id: makeId(text, input.at),
    kind: input.kind,
    text,
    importance: Math.min(Math.max(input.importance ?? 0.5, 0), 1),
    hits: 0,
    createdAt: input.at,
    lastAt: input.at,
    because: input.because ?? '',
    sessionId: session,
    ...(input.seq === undefined ? {} : { seq: input.seq }),
    ...(input.ws === null ? { ws: null } : input.ws === undefined ? {} : { ws: input.ws }),
    // 缺省 = "听来的"（自动摘句），所以只在 `self` 时写字段：老条目读出来没有它，
    // 按缺省算就是对的，不需要为历史数据补一遍。
    ...(input.origin === undefined ? {} : { origin: input.origin }),
    /**
     * 出处（2026-12-10）。**只有真给了才写字段**。
     *
     * 空着就不写，而不是写 `quote: ''`：
     * - 老档案读出来本来就没有这个键，形状保持一致
     * - 面板判"有没有出处"用 `isLegacyEntry()`（看 `quote` 是否为空），两种都认
     * - 少一个字段，归档文件也小一点
     */
    ...(typeof input.quote === 'string' && input.quote !== '' ? { quote: input.quote } : {}),
  }
}

/** 统一清洗：去掉空白与标点，只留下实词字符。 */
function clean(text: string): string {
  return text.replace(/[\s，。；：、！？"'（）()【】\[\]—…·,.;:!?'"]/g, '')
}

/** 中文按字取二元组（没有分词器也能做重叠度）。 */
function bigrams(text: string): string[] {
  const cleaned = clean(text)
  const out: string[] = []
  for (let i = 0; i < cleaned.length - 1; i += 1) out.push(cleaned.slice(i, i + 2))
  if (out.length === 0 && cleaned.length === 1) out.push(cleaned)
  return out
}

/** 常用虚词：做单字匹配时必须跳过，否则"的/了/是"会让任意两句话都显得相关。 */
const STOP_CHARS = new Set('的了是在有和与或吗呢吧啊呀什么怎哪这那我你他她它们会要能就都很也还把被给让从到对一个些里上下中之以其该')

/** 中文单字（去虚词），用来兜住"换了个说法就查不到"的情况。 */
function singles(text: string): string[] {
  const out: string[] = []
  for (const ch of clean(text)) {
    if (/[\u4e00-\u9fff]/.test(ch) && !STOP_CHARS.has(ch)) out.push(ch)
  }
  return out
}

/**
 * 查询与条目的重合度 0..1。
 * 二元组打底（权重 1.5），中文单字兜底（权重 1）：只做二元组时，
 * "用户的工作区在哪" 与 "用户的工作区在 E 盘" 会因为"的/标点"错位而漏掉，单字层能救回来。
 */
export function overlap(query: string, text: string): number {
  const q = bigrams(query)
  const qs = singles(query)
  if (q.length === 0 && qs.length === 0) return 0
  const set = new Set(bigrams(text))
  const singleSet = new Set(singles(text))
  let hit = 0
  let total = 0
  for (const gram of q) {
    total += 1.5
    if (set.has(gram)) hit += 1.5
  }
  for (const ch of qs) {
    total += 1
    if (singleSet.has(ch)) hit += 1
  }
  return total === 0 ? 0 : hit / total
}

/** 一条文本的全部分词（二元组打底 + 去虚词中文单字兜底）。 */
function terms(text: string): string[] {
  return [...bigrams(text), ...singles(text)]
}

/**
 * BM25 检索打分。**故意不归一化**（无上界，IDF 加权）。
 *
 * 为什么换掉单纯的"重合度"：`overlap` 是**对称**的——查询里出现的每个词都同权，
 * 于是"这/个/一"这种满库都有的词和一个只出现过一次的专有名词一样值钱。
 * BM25 的三处不同正好治这个病：
 *   ① **IDF**：满库都有的词权重趋近 0，罕见的词权重高（"pnpm" 比"用"值钱得多）；
 *   ② **词频饱和 + 长度归一**：同一个词重复十遍不等于十遍相关，长文本也不天然占优；
 *   ③ **词比字值钱**：单字只算半个词（见 `termWeight`）——中文里单字重合最容易凑出来。
 *
 * 为什么不归一化：试过"除以查询里所有词的 IDF 之和"，结果**惩罚提问的人**——
 * 真实查询总带几个库里没有的词（"包管理器 pnpm npm yarn"），分母被它们撑大，
 * 明明命中了 `pnpm` 却压到阈值以下。分数保持 BM25 原样，要阈值就走 `bm25Text()`。
 * 一处故意的退化：库很小（几条）时 IDF 不稳，这是 BM25 的本性，不是 bug。
 */
export function bm25Scores(
  query: string,
  docs: string[],
  k1 = DEFAULT_TUNABLES.bm25K1,
  b = DEFAULT_TUNABLES.bm25B,
): number[] {
  const all = [...new Set(terms(query))]
  // 查询里有二元组时，**单个字不算证据**：只跟库里的一个「不」字重合也能凑出分来，
  // 那正是"硬凑"。只有查询本身就是单字（"钱"）时，才退回用单字。
  const words = all.filter((term) => term.length >= 2)
  const qTerms = words.length > 0 ? words : all
  if (qTerms.length === 0 || docs.length === 0) return docs.map(() => 0)

  const docTerms = docs.map((doc) => terms(doc))
  const lens = docTerms.map((list) => list.length)
  const total = lens.reduce((sum, n) => sum + n, 0)
  const avg = total > 0 ? total / docs.length : 1

  const df = new Map<string, number>()
  for (const list of docTerms) {
    for (const term of new Set(list)) df.set(term, (df.get(term) ?? 0) + 1)
  }
  const n = docs.length
  const idf = (term: string): number => {
    const d = df.get(term) ?? 0
    return Math.log(1 + (n - d + 0.5) / (d + 0.5))
  }
  return docTerms.map((list, i) => {
    const tf = new Map<string, number>()
    for (const term of list) tf.set(term, (tf.get(term) ?? 0) + 1)
    const len = lens[i] ?? 0
    let raw = 0
    for (const term of qTerms) {
      const f = tf.get(term) ?? 0
      if (f === 0) continue
      raw += termWeight(term) * idf(term) * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * len) / avg)))
    }
    return raw
  })
}

/** 单字只算半个词：中文里"这/个/用"这种单字重合太容易凑，二元组才是"词"的近似。 */
function termWeight(term: string): number {
  return term.length >= 2 ? 1 : 0.45
}

/**
 * 把无上界的 BM25 分压进 0..1，给阈值与权重组合用。
 *
 * 用**饱和映射**而不是"除以最大值"：除以最大值会让库里最好的一条永远是 1.0，
 * 于是再无关的查询也能"凑"出一条来——那正好违背"宁可说记不清"的纪律。
 * `raw / (raw + half)` 单调、有界，并且**不看查询里有多少没命中的词**。
 */
export function bm25Text(raw: number, t: MindTunables = DEFAULT_TUNABLES): number {
  if (!(raw > 0)) return 0
  const half = t.bm25Half > 0 ? t.bm25Half : 1
  return raw / (raw + half)
}

// ─────────────────────────────────────────────────────────
// 敏感信息闸门：密钥与证件号**绝不入库**
// ─────────────────────────────────────────────────────────

/**
 * 看起来像密钥 / 证件号的规则表。
 *
 * 为什么必须有这道闸：记忆是要**进提示词、还要落盘**的。用户把一段 API key 贴在
 * 会话里，规则表只看"有没有信息量"，会老老实实把它当"事实"记下来——那等于把秘密
 * 抄进了两个地方（档案 + 每次请求的上下文）。这不是洁癖，是真的会出事。
 *
 * 命中就**整条不记**，而不是脱敏后记：脱敏后的残句没有检索价值，反而占额度。
 * 正则一律不用后行断言（打包目标可能压到更低语法，`(?<=)` 会直接语法错）。
 */
const SENSITIVE_RULES: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: '私钥', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: 'sk- 开头的密钥', re: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { label: 'GitHub 令牌', re: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/ },
  { label: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{30,}/ },
  { label: 'AWS 访问密钥', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: 'Slack 令牌', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { label: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/ },
  { label: 'Bearer 令牌', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/i },
  {
    label: '赋值形式的密钥',
    re: /(?:api[_-]?key|access[_-]?token|secret|passwd|password|口令|密码|令牌)\s*[:=：]\s*['"]?[A-Za-z0-9_\-./+]{12,}/i,
  },
  { label: '身份证号', re: /(?:^|\D)\d{17}[\dXx](?:\D|$)/ },
  { label: '手机号', re: /(?:^|\D)1[3-9]\d{9}(?:\D|$)/ },
  { label: '一长串数字（可能是卡号）', re: /(?:^|\D)\d{16,19}(?:\D|$)/ },
]

/**
 * 这句话像不像不该记住的东西。命中返回它是什么（人话，用于日志），否则 null。
 *
 * 只报"是什么"，**不回显命中的内容**——日志也是会被人看到、被贴出去的地方。
 */
export function sensitiveReason(text: string): string | null {
  for (const rule of SENSITIVE_RULES) {
    if (rule.re.test(text)) return rule.label
  }
  return null
}

/** 全部记忆条目（一张平表，直接就是它）。 */
export function allEntries(memory: MemoryState): MemoryEntry[] {
  return memory.entries
}

/**
 * 是否算重复（同一件事的两种说法）。
 *
 * `ws` 传了就**只在同一个工作区里**比：同一句话在别的项目里可能有别的意思
 * （"这个项目用 pnpm" 在这个仓库是约定，在别人的仓库是别人的约定）。
 * 省略 `ws` = 全库比，保持老调用方的行为。
 */
export function isDuplicate(
  memory: MemoryState,
  text: string,
  threshold = 0.6,
  ws?: string | null,
): boolean {
  // 2026-11-26：早先这里还有"落脚点键"（会话 / 工作区 / 全局三档）——
  // 那是分层留下的零件，层没了它就只剩"同一个工作区"这一件事。
  const key = ws === undefined ? undefined : wsKey(ws)
  return allEntries(memory).some(
    (entry) => (key === undefined || wsKey(entry.ws) === key) && overlap(text, entry.text) >= threshold,
  )
}

/** 老口径的工作区键：空 / 缺省 / null 都算"没绑工作区"。 */
function wsKey(entryWs: string | undefined | null): string {
  if (entryWs === undefined || entryWs === '' || entryWs === null) return ''
  return entryWs
}

/** `recall_memory` 的工具名。core 与适配层共用这一处，避免两边拼错。 */
export const RECALL_TOOL_NAME = 'recall_memory'

/** 分类既定，重要度就不该在两条路上各写一套（它自己写的笔记与兜底拼的日记共用这张表）。 */
export const IMPORTANCE_BY_KIND: Record<MemoryEntry['kind'], number> = {
  agreement: 0.85,
  preference: 0.7,
  lesson: 0.65,
  fact: 0.5,
}

/**
 * 记忆规则表：什么样的用户话值得**回头整理**。
 *
 * v2.3 起这张表**不再产出记忆**，只产出一个信号（见 `worthRemembering`）。用户 2026-11-12
 * 明确要求：「所有的记忆，都让 ai 自己整理生成，不要直接引用用户的原话」。抄原话看着"忠实"，
 * 实际是把被长度上限切过的半句话塞进记忆库——过几个月连说话的人都不记得自己指什么，检索时
 * 全是噪声；而且那不是"它记得"，是"它替我存了个片段"。
 *
 * **宁可少打扰，不可瞎打扰。** 命中的词太宽，每一轮都会催着总结，那就不叫提醒了。`fact` 那条
 * 特意收得很紧（必须出现盘符路径、代码文件后缀或明确的技术决定），否则"项目""版本"这种天天
 * 出现的词会让它每轮都点一次。
 */
const MEMORY_RULES: ReadonlyArray<{ kind: MemoryEntry['kind']; re: RegExp }> = [
  { kind: 'agreement', re: /记住|记一下|以后都|以后要|下次要|别再|不要再|约定|规矩|规则是|默认用|一直用|统一用/ },
  { kind: 'preference', re: /我喜欢|我不喜欢|我希望|我想要|我倾向于|我习惯|我更愿意|请用|不要用/ },
  { kind: 'lesson', re: /不对|不是这样|错了|别这样|应该是|改成|坑|踩过/ },
  { kind: 'fact', re: /[A-Za-z]:[\\/]|\.(?:ts|js|mjs|json|md|py|yml|yaml)\b|决定用|选型是|统一用/ },
]

/**
 * 从用户这一轮的话里认出"值得记的东西"，**只回种类，不回原句**（v2.3）。
 *
 * 它不再是写入路径，而是**提醒的扳机**：命中了就把「该总结了」点起来，下一轮注入点名要它
 * 用自己的话写一条（`inner_note` 的 `remember`）。写不写、写成什么，是它的判断。
 *
 * 为什么不在这里就把话存下来（v2.0–v2.2 的做法）：
 *   · 用户要的是"它记得"，不是"它抄了一段"——原话被 160 字上限切过，读起来是半句；
 *   · 抄进短期池的那一条会跟它自己总结的抢位置（池子只有十几格），而抄来的分还更高；
 *   · 一旦库里混着"用户原话"，就再也分不清哪些条目是它真的理解过的。
 *
 * 一句话只认一类（`MEMORY_RULES` 按重要度从高到低排），一轮最多两类：同一句既像"约定"又像
 * "偏好"时不该催两次。
 */
export function worthRemembering(userText: string): MemoryEntry['kind'][] {
  const text = userText.replace(/\s+/g, ' ').trim()
  if (text.length < 4) return []
  const sentences = text
    .split(/[。！？!?；;\n]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4)

  const kinds: MemoryEntry['kind'][] = []
  for (const sentence of sentences) {
    const rule = MEMORY_RULES.find((r) => r.re.test(sentence))
    if (rule === undefined || kinds.includes(rule.kind)) continue
    kinds.push(rule.kind)
    if (kinds.length >= 2) break
  }
  // 逐句都没命中（比如整段话被切成的句子都太短）：整块再试一次，仍然只取最靠前的一类
  if (kinds.length === 0) {
    const rule = MEMORY_RULES.find((r) => r.re.test(text))
    if (rule !== undefined) kinds.push(rule.kind)
  }
  return kinds
}

/**
 * 一条记忆的"材料"（还没落库时的输入）。
 *
 * 三个写入入口（`rememberShort` / `appendSession` / `organizeGlobal`）共用它，
 * 免得同一件事在三处各写一套字段。
 */
export interface MemoryInput {
  kind: MemoryEntry['kind']
  text: string
  importance?: number
  because?: string
  at: number
  ws?: string | null
  /** 写下这条时的会话 id。**这条记忆的家。** 缺省落空串（老档案 / 迁移前的条目）。 */
  sessionId?: string
  /** 谁写的：`self` = 它自己写的，缺省 = 从用户原话里摘的。 */
  origin?: MemoryEntry['origin']
  /** 写在第几个事件上（可以回到日志）。 */
  seq?: number
  /**
   * 出处：整理成这条记忆的那句原话，逐字（2026-12-10）。
   *
   * 缺省空串 = 老条目 / 规则兜底拼的 `digest`。那两类**没有出处**，
   * 面板上如实标出来，不假装有。
   */
  quote?: string
}

/**
 * 按**子句边界**截断（v2.2）。
 *
 * 早先是 `text.slice(0, max)`——一句话在半个词上断掉，档案里留下"…是不是不"、"…但是"、
 * "…而"这种残句。读者（和它自己）看到的是"记忆坏了"，而不是"这条很长"。
 *
 * 规则：放不下就退到最近的子句边界（。！？；，、换行）；边界离得太靠前（不到一半）才硬切
 * （留半句总比只留一个头强）。**截断了就补一个 `…`**，让人一眼看出这里还有下文。
 */
export function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const head = text.slice(0, maxChars)
  let cut = -1
  for (const mark of ['。', '！', '？', '；', '，', '\n']) {
    const at = head.lastIndexOf(mark)
    if (at > cut) cut = at
  }
  if (cut < Math.floor(maxChars / 2)) return `${head}…`
  return `${head.slice(0, cut + 1)}…`
}

/**
 * 文本上限按**来源**分档（v2.2）。
 *
 * 听来的原句是"摘一句"，越紧越好；它自己写下的是**已经想过一遍的结论**（结论 + 理由往往
 * 在同一句里），120/160 字会把它切断；收尾兜底拼的一段要装下几件事，最松。
 */
export function capFor(origin: MemoryEntry['origin'], t: MindTunables): number {
  if (origin === 'self') return t.memorySelfMaxChars
  if (origin === 'digest') return t.digestMaxChars
  return t.memoryMaxChars
}

/** 把一条"材料"清洗成可入库的文本；空 / 命中敏感闸门返回 null。 */
function prepareText(text: string, t: MindTunables, maxChars: number = t.memoryMaxChars): string | null {
  const clean = clipText(text.replace(/\s+/g, ' ').trim(), maxChars)
  if (!clean) return null
  // 敏感信息闸门（第二道）：调用方漏查也不能写进去。
  if (sensitiveReason(clean) !== null) return null
  return clean
}

/**
 * ⚠️ 分层已**整个删掉**（2026-11-24 删短期层，2026-11-26 删长期库这一层）。
 *
 * 用户 2026-11-26 的原话："记忆只做一块，每个会话单独记录记忆，记忆关联到会话"。
 *
 * 所以现在只有**一个**写入入口：`remember()`。它没有"该去哪一层"的问题要回答——
 * 条目就住在写下它的那个会话里。早先那套（`rememberShort` 挑手边 / `appendSession`
 * 挑日记 / `organizeGlobal` 整理全局 / `solidify` 升格搬家）全是同一个问题的不同补丁，
 * 而问题的前提（记忆分家）已经不存在了。
 */

/**
 * 记一条（唯一入口）。
 *
 * 重复判定按**同一个会话 + 同一个工作区**：别的项目里说过一句差不多的话，
 * 不该拦住这里再记一遍（"这个项目用 pnpm"在别人的仓库是别人的约定）；
 * 但同一个会话里把同一件事说两遍，只加固、不新增——那是它自己重复了。
 *
 * 返回同一个引用 = 没写进去（空文本 / 命中敏感闸门 / 这个会话里已有近重复）。
 * 上层的事件折叠靠 `Object.is` 判断"状态有没有变"，所以这一点必须守住。
 */
export function remember(memory: MemoryState, input: MemoryInput, t: MindTunables): MemoryState {
  const cap = capFor(input.origin, t)
  const text = prepareText(input.text, t, cap)
  if (text === null) return memory

  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
  const exist =
    memory.entries.find(
      (e) => e.sessionId === sessionId && wsKey(e.ws) === wsKey(input.ws) && overlap(text, e.text) >= 0.6,
    ) ?? null
  if (exist) {
    const entries = memory.entries.map((e) =>
      e.id === exist.id
        ? { ...e, hits: e.hits + 1, lastAt: input.at, importance: Math.min(e.importance + 0.1, 1) }
        : e,
    )
    return { ...memory, entries, updatedAt: input.at }
  }

  const entry = makeEntry({ ...input, sessionId, text, maxChars: cap })
  // 有条数上限：超了按 `pruneEntries` 淘汰（重要度 + 被取用 + 新近）。
  // 上限的粒度是**全局总量**——它不该因为换项目就无限膨胀。
  return { ...memory, entries: pruneEntries([...memory.entries, entry], t), updatedAt: input.at }
}

/** 一批材料洗干净、去重、入库（整理一份清单时用；不覆盖已有条目）。 */
export function rememberBatch(
  memory: MemoryState,
  inputs: readonly MemoryInput[],
  t: MindTunables,
): MemoryState {
  let next = memory
  // 按重要度从高到低写：名额不够时留下的是更重要的那个说法
  for (const input of [...inputs].sort((a, b) => (b.importance ?? 0.5) - (a.importance ?? 0.5))) {
    next = remember(next, input, t)
  }
  return next
}

/** 有上限就淘汰最不重要的（被翻到过的、重要的、新的留下）。 */
export function pruneEntries(list: MemoryEntry[], t: MindTunables): MemoryEntry[] {
  // 上限是**全局总量**：它不该因为换项目就无限膨胀。
  if (list.length <= t.memoryLongMax) return list
  // 淘汰规则按会话分组算，但名额是全局的 —— 这里先按分数排，再切。
  //
  // 为什么不用"每个会话各留 N 条"：那样会话一多总量还是涨，
  // 而这个上限存在的意义就是"别让它把磁盘和上下文撑爆"。
  return [...list]
    .map((e) => ({ e, score: e.importance * 2 + e.hits * 0.2 }))
    .sort((a, b) => b.score - a.score)
    .slice(0, t.memoryLongMax)
    .map((x) => x.e)
}

/**
 * 记忆的检索结果。
 *
 * 注意这里没有 `layer`（"这条住在会话层还是全局层"）——层没了。
 * 要知道一条属于谁，看它的 `entry.sessionId`，顺着会话看 `ws`。
 */
export interface RecallHit {
  entry: MemoryEntry
  score: number
  /**
   * 这条来自**别处**（别的会话 / 别的项目）。
   *
   * 别处的东西仍然可查——硬切两半一定丢东西，但降权并标出来源：
   * 别处的细节不该和本处的一样可信。
   */
  foreign?: boolean
}

/** `recall_memory` 的检索范围：树的三个方向。 */
export type RecallScope =
  /** 本会话（默认）。"这一段里说没说过 X"。 */
  | 'session'
  /** 本工作区下的所有会话。跨会话先看简介挑，再进那个会话。 */
  | 'workspace'
  /** 调用方把要看的会话都传进来（适配层负责翻盘）。 */
  | 'all'

/**
 * 检索记忆（DESIGN §22.6 的"它自己想起来"那条路）。
 *
 * 打分 = 文本相关（BM25 饱和映射）0.6 + 重要度 0.25 + 新鲜度 0.15（30 天半衰期）。
 * 全部没重合并给一个很低的分时，会返回"想不起来"，而不是硬凑几条。
 *
 * **树只有三个方向，`pool` 就是这三个方向选哪个：**
 * - `'session'`（默认）= 只看本会话。想知道"这一段说没说过 X"就用它；
 * - `'workspace'` = 本工作区下的所有会话（含当前）。跨会话先看简介再进来就是这条；
 * - `'all'` = 传进来什么就看什么（适配层负责去翻别的会话、别的工作区的文件）。
 *
 * 早先这个参数还兼着"层"的意思（`'this'` = 会话 + 全局库）。层没了之后它就是
 * 一个单纯的**范围**：看得见哪些条目由调用方决定，本函数不猜。
 *
 * `ws` 传了才做跨工作区判定（省略 = 不降权，保持与老调用方兼容）：
 * 别的项目的条目分数乘 0.55 并标 `foreign`——**留着可查**，只是排在后面。
 * `ws` 为空串 = 工作区未知：同样**不降权**（不知道自己在哪的时候，
 * 宁可不压它，也不要把一条还没确认属于别处的记忆按"外来"处理）。
 */
export function recall(
  memory: MemoryState,
  query: string,
  now: number,
  t: MindTunables,
  ws?: string,
  scope: RecallScope = 'session',
  others: readonly MemoryEntry[] = [],
  /** 当前会话 id。`scope: 'session'` 时靠它筛。 */
  sessionId?: string,
): RecallHit[] {
  // 先按范围选出候选池
  //
  // `sessionId` 缺省按空串算：条目写的时候如果也没有会话 id（老档案 / 测试里的裸状态），
  // 两边都是"不知道是哪一段"，那就该互相对上，而不是谁都筛不出来。
  // 生产里会话 id 一定有（投影从会话头读），这条降级只影响没有会话的裸状态。
  const me = sessionId ?? ''
  // 孤儿条目（出处失效）**不进召回**（2026-12-10）：它连"从哪来的"都不知道了，
  // 继续当事实说出去比忘掉更糟。它们只在面板上列出来，由用户决定删还是留。
  const alive = (entry: MemoryEntry): boolean => entry.orphaned !== true
  const pool: MemoryEntry[] =
    scope === 'all'
      ? others.filter(alive)
      : scope === 'workspace'
        ? memory.entries.filter(alive)
        : memory.entries.filter((entry) => entry.sessionId === me && alive(entry))
  if (pool.length === 0) return []

  const hits: RecallHit[] = []
  // 文本分一次把**整个候选池**当语料算：BM25 的 IDF 需要"库"这个分母，逐条算会退化成自造词频
  const textScores = bm25Scores(query, pool.map((x) => x.text), t.bm25K1, t.bm25B)
  // `others` 里带进来的都算"外来的"（别处的东西不该和本处的一样可信）
  const elsewhere = new Set(others)
  for (let i = 0; i < pool.length; i += 1) {
    const entry = pool[i] as MemoryEntry
    const textScore = bm25Text(textScores[i] ?? 0, t)
    // 先过文本关：对不上就是"想不起来"。绝不靠重要度和新鲜度硬凑一条出来——
    // 那会让人以为它记得，实际答非所问。
    if (textScore < 0.15) continue
    const fresh = Math.pow(0.5, Math.max(now - entry.lastAt, 0) / (30 * DAY))
    let score = textScore * 0.6 + entry.importance * 0.25 + fresh * 0.15
    // 「够不够相关」这道闸用**罚之前**的分。
    // 放在罚之后错了：0.55 一乘，别处明明相关的一条就掉到 0.25 以下、被整个删掉，
    // 于是"别处也查得到、只是排在后面并标出来源"这条设计等于没实现
    // （真机上跑 recall_memory 一条跨工作区的都看不见，就是这么来的）。
    // 降权只负责**排序与展示**，不负责**判定有无**。
    if (score < 0.25) continue
    // ws 省略或为空串（未知）都不判跨区：只有"确实知道自己在别的某个工作区"时才降权
    const foreign = elsewhere.has(entry) || (ws !== undefined && ws !== '' && wsKey(entry.ws) !== ws)
    if (foreign) score *= 0.55
    hits.push(foreign ? { entry, score, foreign: true } : { entry, score })
  }
  hits.sort((a, b) => b.score - a.score)
  return hits.slice(0, t.recallLimit)
}

/**
 * 记忆分布。
 *
 * 分四档，因为"想不起来"时它要知道**往哪个方向再找一脚**：
 * - `here`     本会话
 * - `sameWs`   同一个项目里的别的会话（先看简介挑）
 * - `other`    别的项目
 * - `unknown`  没绑工作区的条目（老档案 / 未分组会话）
 *
 * `ws` 为空串（工作区未知）时：没绑工作区的照实数，带 ws 的一律算"其他"——
 * 宁可少说，也不要把别的工作区的东西算成"本工作区"。
 */
export function memoryCounts(
  memory: MemoryState,
  ws: string,
  sessionId?: string,
): { here: number; sameWs: number; other: number; unknown: number; total: number } {
  let here = 0
  let sameWs = 0
  let other = 0
  let unknown = 0
  for (const entry of memory.entries) {
    const key = wsKey(entry.ws)
    const mine = sessionId === undefined || entry.sessionId === sessionId
    if (key === '') {
      if (mine) here += 1
      else unknown += 1
    } else if (ws !== '' && key === ws) {
      if (mine) here += 1
      else sameWs += 1
    } else {
      other += 1
    }
  }
  return { here, sameWs, other, unknown, total: memory.entries.length }
}

/**
 * 取回之后加固（被想起来的事更不容易掉）。
 *
 * 2026-11-26：只有一张表了，所以不存在"少写一层就静默失效"那种事故——
 * 这里是它当年第三次踩坑的直接受益者（现在想漏也漏不掉了）。
 */
export function reinforce(memory: MemoryState, ids: string[], at: number): MemoryState {
  if (ids.length === 0) return memory
  const idSet = new Set(ids)
  const entries = memory.entries.map((e) =>
    idSet.has(e.id)
      ? { ...e, hits: e.hits + 1, lastAt: at, importance: Math.min(e.importance + 0.05, 1) }
      : e,
  )
  return { ...memory, entries, updatedAt: at }
}

/** 记忆概览（给人看的一行行）。 */
export function describeMemory(memory: MemoryState): string[] {
  const byKind = new Map<MemoryEntry['kind'], number>()
  const sessions = new Set<string>()
  for (const e of memory.entries) {
    byKind.set(e.kind, (byKind.get(e.kind) ?? 0) + 1)
    if (e.sessionId !== undefined && e.sessionId !== '') sessions.add(e.sessionId)
  }
  const parts = [...byKind.entries()].map(([k, n]) => `${KIND_LABEL[k]} ${n}`)
  // 措辞跟着形状走：现在已经**什么都不注入**，说"会注入"就是骗人。
  const lines = [
    `共 ${memory.entries.length} 条${parts.length > 0 ? `（${parts.join('、')}）` : ''}`,
    `分在 ${sessions.size} 个会话里（要用得主动查）`,
  ]
  // 划掉过几条也如实说：遗忘是它的一部分，不该看不见
  if (memory.forgotten.length > 0) lines.push(`已遗忘：${memory.forgotten.length} 条`)
  return lines
}

// ─────────────────────────────────────────────────────────
// 遗忘与查看（v1.1 的另一半：能记，也要能看、能忘）
// ─────────────────────────────────────────────────────────

/** 遗忘工具名。和 `recall_memory` 一样走工具调用 → 落在会话日志里 → 可重放。 */
export const FORGET_TOOL_NAME = 'forget_memory'

/** 时间单位（不引 dynamics 的常量，免得记忆模块反过来依赖时间模块）。 */
const MINUTE_MS = 60_000

/** 人话的时间差（`/mind remember` 用）。 */
export function agoText(ms: number): string {
  const diff = Math.max(ms, 0)
  const minutes = Math.floor(diff / MINUTE_MS)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  const months = Math.floor(days / 30)
  return months < 12 ? `${months} 个月前` : `${Math.floor(months / 12)} 年前`
}

/**
 * 一条记忆的**新鲜度**三档（2026-12-04）。
 *
 * ## 为什么要它
 *
 * 我们原来完全没有"淡忘"——只有 `importance` 和 `hits`。于是**一年前的推测和
 * 昨天确认的事实，在注入里长得一模一样**，模型会把旧的当成刚确认的说出去。
 *
 * 这不是"功能不够"，是**会说出错话**。
 *
 * ## 为什么不改数据，只改措辞
 *
 * 参考 `dsh-agent-soul` 的做法（它的五档还改了正文长度，我们只取措辞那半）：
 *
 * > 关键不在阶梯，在**注入时的措辞**：模糊的写成「……（细节记不清了）」。
 * > 模型看到的是「我隐约记得」，而不是「查无此事」或者「细节完备但其实已经不可靠」。
 *
 * 数据一个字不动（可回放、可审计），只在**念给对方听的时候**把不确定说出来。
 *
 * 口径用 `lastAt`（最后一次被翻到/写下）而不是 `createdAt`：
 * 一件旧事如果昨天刚被确认过，它就是新的。
 */
export type MemoryFreshness = 'fresh' | 'hazy' | 'old'

/** 7 天以内算新，7–60 天算模糊，超过 60 天算旧。 */
export const FRESH_DAYS = 7
export const HAZY_DAYS = 60

export function freshnessOf(entry: MemoryEntry, now: number): MemoryFreshness {
  const days = Math.max(0, now - Math.max(entry.lastAt, entry.createdAt)) / 86_400_000
  if (days <= FRESH_DAYS) return 'fresh'
  if (days <= HAZY_DAYS) return 'hazy'
  return 'old'
}

/**
 * 新鲜度 → 念出来时加的那个前缀。`fresh` 不加（新的就正常说）。
 *
 * 这两句话是**给模型看的态度提示**，不是数据标注：它该读成"我自己记不太清了"，
 * 而不是"这条数据质量差"。所以用第一人称的含糊，不用"低置信度"这类工程词。
 */
export const FRESHNESS_PREFIX: Record<MemoryFreshness, string> = {
  fresh: '',
  hazy: '（记不太清了）',
  old: '（很早以前的事，细节可能不准）',
}

/**
 * 一条记忆"念出来"的样子：措辞带新鲜度。
 *
 * 这个函数存在的理由是**只有一处口径**——`recall_memory` 的输出与 `/mind remember`
 * 看到的是同一句话。各写一份必然分叉，而分叉的样子是"模型看到的和用户看到的不一样"。
 */
export function speakEntry(entry: MemoryEntry, now: number): string {
  return `${FRESHNESS_PREFIX[freshnessOf(entry, now)]}${entry.text}`
}

/**
 * 一条记忆的完整说明。
 *
 * 这一半是给**人**看的：记忆最招人烦的地方就是"它凭什么记着这个"。
 * 所以每条都要能答出来：什么类型、重要到什么程度、被取回过几次、什么时候记的、为什么记。
 */
export function describeEntry(entry: MemoryEntry, index: number, now: number): string {
  // 给人看的说明：用"被翻到"，不用内部动词"取回"
  const used = entry.hits > 0 ? `被翻到 ${entry.hits} 次` : '还没被翻到过'
  const last = entry.lastAt > entry.createdAt ? `，最近 ${agoText(now - entry.lastAt)}` : ''
  const why = entry.because !== '' ? `｜因为：${entry.because}` : ''
  const age = agoText(now - entry.createdAt)
  // 出处（2026-12-10）：有就附上，让人能自己判断这条对不对。
  // 老的没有出处，如实说"没标出处"，不假装有。
  const quote =
    entry.quote !== undefined && entry.quote.trim() !== ''
      ? `｜出处：「${entry.quote}」`
      : entry.origin === 'self'
        ? '｜没标出处'
        : ''
  // 正文用 `speakEntry`：用户在这里看到的和模型 recall 时看到的必须是同一句话
  // （2026-12-04）。各写一份必然分叉，而分叉的样子是"它说的和我看到的不一样"。
  return `${index}. [${KIND_LABEL[entry.kind]}] ${speakEntry(entry, now)}（重要度 ${entry.importance.toFixed(2)}｜${used}${last}｜记于 ${age}）${why}${quote}`
}

/**
 * 按关键词找长期记忆——给人用的那一半（`/mind remember` 与 `/mind forget` 共用）。
 *
 * 与模型用的 `recall` 有两处**故意不同**：
 * - 阈值更低（0.12 而不是 0.15）：人手打的词短，卡太严就总是"没找到"；
 * - 空关键词就列前几条：人只是想看一眼里面有什么。
 */
export function findEntries(memory: MemoryState, query: string, limit: number): RecallHit[] {
  const q = query.trim()
  // 人与机器看的是同一张表。"看看里面有什么"就是全表。
  const pool: MemoryEntry[] = memory.entries
  // 空关键词 = "我就想看看里面有什么"：按重要度列出来，不做检索
  if (q === '') {
    const all = pool.map((entry) => ({ entry, score: entry.importance + entry.hits * 0.1 }))
    all.sort((a, b) => b.score - a.score)
    return all.slice(0, limit)
  }
  const scores = bm25Scores(q, pool.map((x) => x.text))
  const hits = pool
    .map((entry, i) => ({ entry, score: bm25Text(scores[i] ?? 0) }))
    .filter((hit) => hit.score >= 0.12)
  hits.sort((a, b) => b.score - a.score)
  return hits.slice(0, limit)
}

/**
 * 遗忘：把这些 id 全删掉，并记进遗忘名单。
 *
 * 主动遗忘是"像人"的一部分（有些事就是不该一直记着），但它必须**可重放**：
 * 模型通过 `forget_memory` 工具说忘掉，那次调用就在日志里，折叠时删掉即可。
 */
export function forgetEntries(memory: MemoryState, ids: string[], at: number): MemoryState {
  if (ids.length === 0) return memory
  const idSet = new Set(ids)
  const entries = memory.entries.filter((entry) => !idSet.has(entry.id))
  const changed = entries.length !== memory.entries.length
  // 名单也要更新：那条可能已经不在表里了，但记下来能让"同一份档案被别的会话接管"时不再长回来
  const forgotten = [...new Set([...memory.forgotten, ...ids])].slice(-500)
  if (!changed && forgotten.length === memory.forgotten.length) return memory
  return { ...memory, entries, forgotten, updatedAt: at }
}
