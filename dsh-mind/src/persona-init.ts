/**
 * 人格初始化：问用户几个问题，结合它自己的记忆，生成一份"我是谁"。
 *
 * ## 为什么不让模型在对话里顺口问
 *
 * 宿主给了 `ctx.userQuestions.ask()`——一张原生提问卡，返回**结构化答案**
 * （`{ id, selected[], custom? }`）。比"在回复里问一句、等用户自己答、再自己解析"
 * 可靠得多：能校验、能中止、不占对话轮次、不消耗对话 token。
 *
 * 而且命令路径**不持有回合锁**（宿主明文：「no turn wraps them」），
 * 所以这里可以一路 `await` 到底，不需要 `setImmediate` 绕栈——
 * 那个坑是这个项目在别家插件源码里记下来的（`research/DSH-API-NOTES.md` §8）。
 *
 * ## 为什么不能只靠"问用户"
 *
 * 只靠这几道问题的答案，写出来的是「**用户希望的我**」，不是「我」。
 * 真人格要有事实锚点：它真的说过几次"这个不行"、真的被否过什么、真的踩过什么坑。
 * 所以第二个来源是**记忆**（`agreement` / `lesson` / `preference`），
 * 以及从行为统计里读出来的真实经历。
 *
 * 也正因如此，生成结果带 `evidence`（记忆 id 列表）：用户问"你凭什么这样"，
 * 拿得出凭证。编出来的人格拿不出这个。
 *
 * ## 一条硬纪律：只从"事实"提炼，不从"自评"提炼
 *
 * 这就是当年删掉 `Trait` 的理由：从它自己说的话里提炼自我认知，产物是
 * "用户看截图挑细节，说明要的是肉眼可验证的一致性"这种**任务判断**，不是性格。
 * 记忆里的 `lesson` / `agreement` 是**发生过的事**，可以用；
 * `inner_note` 里的自述是**自评**，不能用来生成人格。
 */

import {
  PERSONA_SECTIONS,
  normalizeDocText,
  type MemoryEntry,
  type PersonaDoc,
} from 'mind-core'

/* ────────────────────────── 问什么 ────────────────────────── */

/** 一道题（映射到宿主的 `AskUserQuestionItem`）。 */
export interface InitQuestion {
  id: string
  header: string
  question: string
  detail?: string
  options?: { label: string; description?: string }[]
  /** 允许多选（宿主的 `AskUserQuestionItem.multiSelect`）。 */
  multiSelect?: boolean
}

/**
 * 初始化要问的题（2026-12-28 加了自我介绍固定字段）。
 *
 * ## 视角：**第一人称**
 *
 * 2026-12-02 用户指出的第二个错误：「提问的它改成我，提问题的主体是大模型，
 * 所以不能是它，这种情况，应该是站在大模型的角度才对」。
 *
 * 对。**提问的是它自己**——它弹卡、它问、答案进它的人格文档。
 * 用"它叫什么""你希望它说话什么样"，读起来像第三方在给它做登记表；
 * 用"我叫什么""你希望我怎么说话"，才是它在问关于自己的事。
 *
 * 这不是措辞洁癖：人格文档本身就是第一人称写的（「我怎么说话」），
 * 提问视角和文档视角不一致，用户答起来会不自觉地用第三人称描述它，
 * 而那些答案又会被喂给生成器——**视角一错，生成出来的东西就带着错**。
 *
 * ## 一条被用户当场指出的设计错误（2026-12-02 早）
 *
 * 第一版问的是「我上次说错话是哪一次？」「有哪件事你希望我别再推第二遍？」
 * ——用户的原话是：**「有些都回答不上来」**。
 *
 * 对，`init` 的语义是**安装后初始化**，而刚装完的时候用户还没跟它相处过，
 * 「我上次说错话是哪一次」这种问题在当时无解。回忆型问题留给 `/mind init reset`。
 *
 * ## 所以现在问的是三件用户**装之前就知道**的事
 *
 *  1. **我叫什么**、**怎么称呼你** —— 身份
 *  2. **说话要什么风格**、**受不了什么毛病** —— 期望（有选项，一定答得上）
 *  3. **有没有规矩要我守着** —— 这是初始化里**最有价值的一条**：
 *     它是"以后每次都要这么做"的硬约束，而且用户此刻一定说得出来
 *     （"一律用中文""不要动 .env""改完要跑测试"）
 *
 * 设计原则没变：**问"你受不了什么"，不问"你希望我什么样"**。
 * 后者得到的答案一定是"认真、可靠、有温度"那种平均态人格——那等于没问。
 */
export const INIT_QUESTIONS: readonly InitQuestion[] = [
  {
    id: 'name',
    header: '名字',
    question: '我叫什么？',
    detail: '留空也行——没有名字不影响任何功能，只是注入里少一行自称。',
  },
  {
    id: 'identity',
    header: '我是谁',
    question: '我是什么身份？',
    detail: '比如：同伴 / 合作者 / 助手。留空也行。',
  },
  {
    id: 'relationship',
    header: '和你的关系',
    question: '我和你的关系是什么？',
    detail: '比如：一起较真的同伴。留空也行。',
  },
  {
    id: 'origin',
    header: '来历',
    question: '我的来历是什么？',
    detail: '从哪来、经历过什么。不知道就空着。',
  },
  {
    id: 'appearance',
    header: '形象',
    question: '我是什么形象？',
    detail: '可选；有明确拟人设定再写。',
  },
  {
    id: 'address',
    header: '怎么称呼你',
    question: '我该怎么称呼你？',
    options: [{ label: '你', description: '平辈，随意' }, { label: '您', description: '客气一点' }],
  },
  {
    id: 'style',
    header: '说话风格',
    question: '你希望我怎么说话？',
    detail: '选一个最接近的。这一条会决定我每一句的措辞。',
    options: [
      { label: '直接、简短：结论先给，不铺垫', description: '"这条走不通。依赖版本对不上。"' },
      { label: '稳当、清楚：说完整，有分寸' },
      { label: '爱较真：会顶你，但顶得有理' },
      { label: '闷头干活：少说多做' },
    ],
  },
  {
    id: 'annoying',
    header: '你最烦的',
    question: '你最受不了我哪些毛病？',
    detail: '可以多选。还没跟我聊过也没关系——说 AI 的通病就行，我会照着避开。',
    multiSelect: true,
    options: [
      { label: '铺垫太长，结论藏在最后', description: '"让我来分析一下这个问题……"' },
      { label: '客套废话', description: '"好的，我明白了。希望对你有帮助。"' },
      { label: '什么都说不确定，不敢下判断', description: '"这个可能要分情况看……"' },
      { label: '太硬，直接顶回来不解释' },
      { label: '啰嗦，一句话能说完的说三句' },
      { label: '动不动就列表和小标题' },
    ],
  },
  {
    id: 'rules',
    header: '我要守的规矩',
    question: '有没有什么规矩要我一直守着？',
    detail: '一行一条。比如"一律用中文""不要动 .env""改完要跑测试"。没有就空着。',
  },
]

/** 用户答了什么：`id → 一句话`（选项标签与自由输入合成一句）。 */
export type InitAnswers = Record<string, string>

/* ────────────────────────── 素材 ────────────────────────── */

/** 生成人格的依据，全部是**事实**。 */
export interface InitMaterial {
  /** 用户答的初始化问题。 */
  answers: InitAnswers
  /** 记忆里"明确约定过的做法"。 */
  agreements: string[]
  /** 记忆里"踩过的坑"。 */
  lessons: string[]
  /** 记忆里"关于这个人"的偏好。 */
  preferences: string[]
  /** 这些条目对应的 id（写进 `evidence`，让"凭什么"可追）。 */
  evidenceIds: string[]
  /** 一起干了多少天（拿不到就是 0，如实写"还没数据"）。 */
  days: number
  /** 累计回合数。 */
  turns: number
  /** 被否过几次。 */
  pushbacks: number
  /** 上一版人格（有就要求"只改需要改的"，避免每次重生成都大变）。 */
  previous: string | null
}

/** 每种记忆最多取几条（多了 prompt 会撑，也会稀释重点）。 */
const MAX_PER_KIND = 8

/**
 * 从记忆里挑素材。
 *
 * 排序口径：重要度高的优先，同分看新近。**不按种类加权**——
 * 一条"踩过的坑"和一条"明确的约定"对人格同样有用，只是写进不同小节。
 */
export function gatherMaterial(args: {
  entries: readonly MemoryEntry[]
  answers: InitAnswers
  days: number
  turns: number
  pushbacks: number
  previous: string | null
}): InitMaterial {
  const pick = (kind: MemoryEntry['kind']): MemoryEntry[] =>
    args.entries
      .filter((entry) => entry.kind === kind)
      .slice()
      .sort((a, b) => b.importance - a.importance || b.lastAt - a.lastAt)
      .slice(0, MAX_PER_KIND)

  const agreements = pick('agreement')
  const lessons = pick('lesson')
  const preferences = pick('preference')
  return {
    answers: args.answers,
    agreements: agreements.map((entry) => entry.text),
    lessons: lessons.map((entry) => entry.text),
    preferences: preferences.map((entry) => entry.text),
    evidenceIds: [...agreements, ...lessons, ...preferences].map((entry) => entry.id),
    days: args.days,
    turns: args.turns,
    pushbacks: args.pushbacks,
    previous: args.previous,
  }
}

/* ────────────────────────── 提示词 ────────────────────────── */

/**
 * 生成用的 system prompt。**这是这个功能的核心资产**，改它之前先想清楚。
 *
 * 七条硬要求，每一条都对应一个真实的失败模式：
 *  1. 形容词堆砌 —— 模型最省力的写法，也是最没用的
 *  2. 只描述不给原句 —— "简洁直接"推不出任何具体选择
 *  3. 没有取舍 —— "既准确又高效"是世界上不存在的东西
 *  4. 没有矛盾 —— 只有优点的角色读起来就是假的
 *  5. 编造经历 —— 比死板更糟一个量级
 *  6. 加前言 —— 会一起进提示词，白占预算
 *  7. 太长 —— 人格不是越详细越好，是越可执行越好
 */
export function buildSystemPrompt(): string {
  const sections = PERSONA_SECTIONS.map((section) => `## ${section.title}　（${section.hint}）`).join('\n')
  return [
    // 2026-12-02：整段改成**第一人称**。理由与提问卡一样——写的是"我是谁"这份文档，
    // 而文档本身就是第一人称的（「我怎么说话」「我不耐烦的时候」）。
    // 用"你在为一个 agent 生成它是谁的文档"，模型会以第三方口吻写它，
    // 于是写出"这个 agent 倾向于……"这种谁也不像的东西。
    '你在写"我是谁"这份文档。它会被原样放进系统提示词，决定我每一句话怎么说。',
    '',
    '硬要求，违反任何一条都算失败：',
    '',
    '1. 每一条都必须是"在什么情况下我怎么做"。',
    '   失败：「我认真、负责、有主见」',
    '   成功：「说完成了之前一定跑一遍。没验过就说没验过。」',
    '',
    '2. 语言指纹必须给原句，不能给描述。',
    '   失败：「我说话简洁直接」',
    '   成功：「开口直接进事。"行"、"这个不行"、"等一下"都是我的开头。」',
    '',
    '3. 必须写取舍：冲突时牺牲什么。',
    '   失败：「我既准确又高效」',
    '   成功：「宁可少给，不糊弄。」',
    '',
    '4. 「我这儿有点矛盾」必须写一处真实的矛盾。人没有纯优点的。',
    '   失败：「我有时候会犯错」（这不是矛盾，是承认事实）',
    '   成功：「嘴上说"这个随便"，但会默默把细节做完，然后不说。」',
    '',
    '5. 只用我给的事实。没有事实支撑的条目一律不写，宁可那一节空着。',
    '   尤其**不许编**"我和他一起经历过"的事。编出来的经历比写不出更糟。',
    '',
    '6. 只输出 Markdown 正文。不要前言，不要"以下是"，不要总结。',
    '',
    '7. 总长度 200-700 字。人格不是越详细越好，是越可执行越好。',
    '',
    '通篇用第一人称（"我"），写成是我自己在交代自己的规矩——不要用"这个 agent"这种第三人称。',
    '',
    '按这六个小节写，缺哪个就空着（空着是诚实的，编是错的）：',
    sections,
  ].join('\n')
}

/**
 * 生成用的 user message：把素材摆给它，让它只从这里面挑。
 *
 * 两段的分工很清楚：
 *  · 「他交代的第一批事」= **期望**（初始化时问到的，问的是他想要什么）
 *  · 「真实发生过的」= **事实**（记忆与统计，重生成时才有）
 *
 * 首次初始化时第二段基本是空的，这是对的——刚装完本来就没有共同经历。
 * 那种情况下人格全靠第一段长出来，所以第一段必须问得准。
 */
export function buildUserPrompt(material: InitMaterial): string {
  const ans = (id: string): string => (material.answers[id] ?? '').trim()
  const parts: string[] = []

  parts.push('【他装好之后交代的第一批事】')
  parts.push('（这是初始化，不是回顾：他说的是想要什么，不是我做过什么）')
  parts.push('')
  if (ans('name') !== '') parts.push(`· 我叫：${ans('name')}`)
  if (ans('identity') !== '') parts.push(`· 我的身份：${ans('identity')}`)
  if (ans('relationship') !== '') parts.push(`· 我和他的关系：${ans('relationship')}`)
  if (ans('origin') !== '') parts.push(`· 我的来历：${ans('origin')}`)
  if (ans('appearance') !== '') parts.push(`· 我的形象：${ans('appearance')}`)
  if (ans('address') !== '') parts.push(`· 他让我称呼他：${ans('address')}`)
  if (ans('style') !== '') parts.push(`· 他希望的说话风格：${ans('style')}`)
  if (ans('annoying') !== '') parts.push(`· 他最受不了我：${ans('annoying')}`)

  if (ans('rules') !== '') {
    parts.push('')
    parts.push('【他要求我一直守着的规矩】')
    parts.push('（这一段**最硬**：每一条都要落进「我怎么想事」或「我的脾气」，不许丢）')
    for (const raw of ans('rules').split(/\n+/)) {
      const item = raw.replace(/^[-·*・\s]+/, '').trim()
      if (item !== '') parts.push(`· ${item}`)
    }
  }

  const list = (title: string, items: readonly string[]): string =>
    items.length === 0 ? `${title}：还没有` : [title, ...items.map((item) => `· ${item}`)].join('\n')

  if (material.days > 0 || material.turns > 0 || material.evidenceIds.length > 0) {
    parts.push('')
    parts.push('【我和他之间真实发生过的】')
    parts.push(
      material.days > 0 || material.turns > 0
        ? `· 一起干了 ${material.days} 天，走过 ${material.turns} 个回合，其中被他否过 ${material.pushbacks} 次。`
        : '· 还没有足够的历史。',
    )
    parts.push(list('· 他明确要求我记住的做法', material.agreements))
    parts.push(list('· 我们踩过的坑', material.lessons))
    parts.push(list('· 关于他这个人的偏好', material.preferences))
  } else {
    parts.push('')
    parts.push('【我和他之间真实发生过的】')
    parts.push('· 刚装好，还没有。这一份人格只能从他上面说的话长出来。')
  }

  if (material.previous !== null && material.previous.trim() !== '') {
    parts.push('')
    parts.push('【上一版人格】')
    parts.push(material.previous.trim())
    parts.push('')
    parts.push('这次**只改需要改的部分**，不要把整份重写——它已经用了一段时间了。')
  }
  parts.push('')
  parts.push('请按上面的要求写这份文档。')
  return parts.join('\n')
}

/* ────────────────────────── 校验 ────────────────────────── */

/** 说明"这是形容词堆砌"的黑名单。命中一条就该重生成。 */
const BANNED_PHRASES = ['认真负责', '乐于助人', '有温度', '专业素养', '高效', '热情', '善良', '耐心细致']

export interface DocCheck {
  ok: boolean
  /** 不合格的原因（会写进重生成时的提示）。 */
  problems: string[]
}

/**
 * 校验生成结果。
 *
 * 判据只挑**便宜且准**的那几条：
 *  · 长度：太短说明它没写几个小节；太长说明它在灌水
 *  · 小节：六个小节里至少要有三个（不强制全满——空着比编强）
 *  · 原句："有没有引号包裹的短句"是"描述 vs 可执行"的代理判据，便宜且准
 *  · 黑名单：形容词堆砌的直接信号
 *
 * 不做的检查：语义质量。那要另一个模型来判，成本与收益不匹配。
 */
export function checkDoc(text: string): DocCheck {
  const problems: string[] = []
  const body = normalizeDocText(text)

  if (body.length < 150) problems.push(`太短了（${body.length} 字），至少要有 150 字`)
  if (body.length > 900) problems.push(`太长了（${body.length} 字），压到 700 字以内`)

  const sectionCount = PERSONA_SECTIONS.filter((section) => body.includes(`## ${section.title}`)).length
  if (sectionCount < 3) problems.push(`只写了 ${sectionCount} 个小节，至少要有 3 个`)

  // 语言指纹的代理判据：至少要有一个引号包裹的短句。
  // 全是"我很直""我偏冷"而没有一句原话，那这份文档就是推不出具体选择的。
  if (!/[""「][^""」]{1,30}[""」]/.test(body)) {
    problems.push('一条原句都没有——「我怎么说话」那一节必须给出他实际会说的话（用引号括起来）')
  }

  const hit = BANNED_PHRASES.filter((phrase) => body.includes(phrase))
  if (hit.length > 0) problems.push(`出现了形容词堆砌：${hit.join('、')}——换成"什么情况下怎么做"`)

  return { ok: problems.length === 0, problems }
}

/* ────────────────────────── 生成 ────────────────────────── */

/** 生成器的依赖：全部注入，方便测试时替换（这个文件不 import 任何宿主包）。 */
export interface InitDeps {
  /** 调一次模型，返回纯文本。失败要抛。 */
  generate(system: string, user: string, signal?: AbortSignal): Promise<string>
  /** 拿当前的素材。 */
  material(): InitMaterial
  /** 日志（可选）。 */
  note?(message: string): void
}

export interface InitOutcome {
  ok: boolean
  doc?: PersonaDoc
  /** 失败原因，直接给用户看。 */
  reason?: string
}

/**
 * 生成一份人格文档：生成 → 校验 → 不合格就带着失败原因重生成一次 → 还不合格就放弃。
 *
 * **只重试一次**的理由：第二次还写不好，说明模型这次不适合干这活，
 * 继续重试只是在烧钱；而且规则兜底（调用方负责）比第三第四次重试更可预测。
 */
export async function generateDoc(deps: InitDeps, signal?: AbortSignal): Promise<InitOutcome> {
  const material = deps.material()
  const system = buildSystemPrompt()
  const basePrompt = buildUserPrompt(material)

  let lastProblems: string[] = []
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const user =
      attempt === 0
        ? basePrompt
        : [
            basePrompt,
            '',
            '【上一次生成不合格，原因是】',
            ...lastProblems.map((problem) => `· ${problem}`),
            '',
            '请按要求重写，特别注意上面这几条。',
          ].join('\n')

    let text = ''
    try {
      text = await deps.generate(system, user, signal)
    } catch (error) {
      if (signal?.aborted === true) return { ok: false, reason: '已中止，什么都没改。' }
      const message = error instanceof Error ? error.message : String(error)
      deps.note?.(`[人格] 生成失败：${message}`)
      // 生成调用本身失败就不重试了：再试一次大概率同样失败，先把原因原样报出去。
      return { ok: false, reason: `生成失败：${message}` }
    }

    const check = checkDoc(text)
    if (check.ok) {
      const body = normalizeDocText(text)
      return {
        ok: true,
        doc: {
          text: body,
          at: Date.now(),
          source: 'generated',
          evidence: material.evidenceIds,
        },
      }
    }
    lastProblems = check.problems
    deps.note?.(`[人格] 第 ${attempt + 1} 次生成不合格：${check.problems.join('；')}`)
  }

  return {
    ok: false,
    reason: `生成的东西不能用（${lastProblems.join('；')}）。什么都没改——宁可没有，也不要一份推不出任何选择的人格。`,
  }
}

/* ────────────────────────── 规则兜底 ────────────────────────── */

/**
 * 生成不出来时的兜底：**不调模型，直接按素材拼**。
 *
 * 宁可短、宁可糙，不许编。这样至少让用户看得见"有一次生成尝试"，
 * 而且拼出来的每一条都能追到具体记忆或具体回答。
 */
export function fallbackDoc(material: InitMaterial, now: number): PersonaDoc | null {
  const lines: string[] = []
  const answer = (id: string): string => (material.answers[id] ?? '').trim()

  // 规矩放最前：它是用户唯一"明确要求"的东西，优先级高于一切推断。
  const rules = answer('rules')
    .split(/\n+/)
    .map((line) => line.replace(/^[-·*・\s]+/, '').trim())
    .filter((line) => line !== '')

  if (rules.length > 0 || material.agreements.length > 0) {
    lines.push('## 我怎么想事')
    for (const item of rules) lines.push(`- ${item}`)
    for (const item of material.agreements) lines.push(`- ${item}`)
    lines.push('')
  }
  if (material.lessons.length > 0) {
    lines.push('## 我的脾气')
    for (const item of material.lessons) lines.push(`- ${item}`)
    lines.push('')
  }
  // 说话那两节：风格、受不了什么、怎么称呼。
  // 2026-12-02 换 id（`tone`/`stop` → `style`/`rules`）：初始化问的是"他想要什么"，
  // 而 `rules`（要守的规矩）已经在上面进了「我怎么想事」——那是它的正确位置。
  const style = answer('style')
  const annoying = answer('annoying')
  if (style !== '' || annoying !== '') {
    lines.push('## 我怎么说话')
    if (style !== '') lines.push(`- 说话按这个来：${style}`)
    if (annoying !== '') lines.push(`- 不要这样：${annoying}`)
    lines.push('')
  }
  if (answer('address') !== '') {
    lines.push('## 我怎么说话')
    lines.push('')
    lines.push(`- 称呼他：${answer('address')}。`)
    lines.push('')
  }

  const body = normalizeDocText(lines.join('\n'))
  if (body === '') return null
  // 兜底文本的来源标 `user`：它拼的是**用户/记忆的原话**，不是模型写的。
  // 标 `generated` 会是谎话，而且会让下一次生成把它当成"上一版"去改写。
  return { text: body, at: now, source: 'user', evidence: material.evidenceIds }
}
