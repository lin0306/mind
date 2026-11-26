/**
 * 给模型用的工具。
 *
 * ## 为什么思想要靠一个工具写回，而不是再跑一个小模型
 *
 * 三条硬理由（见 core 的 thought.ts）：
 * 1. 钱与延迟——每轮再跑一次模型，成本翻倍，而"像人"的收益不随调用次数线性增长；
 * 2. 不可回放——同一份会话日志折两次会得到两套思想，本项目的立身之本（状态可重放）就没了；
 * 3. 不可审计——你没法回答"它当时到底在想什么"。
 *
 * 而工具调用**天然落在会话日志里**（`tool/call` 事件带着参数），于是思想变成日志的一部分：
 * 可回放、可审计、可解释。**不需要新增任何 session 事件类型**（官方明令禁止第三方 append）。
 *
 * ## 工具 schema 的一个坑
 *
 * `parameters` 是标准 JSON Schema（`required: [...]` 数组可用）；
 * 但 `output.schema` 是**受限的作者态 DSL**，只允许 type/oneOf/items/properties/
 * additionalProperties/enum/const/description/title/default/examples，
 * 加上**每个属性自己的 `required: true`**，**不能写 `required: [...]` 数组**。
 */

import {
  FORGET_TOOL_NAME,
  INNER_NOTE_GUIDE,
  KIND_LABEL,
  RECALL_TOOL_NAME,
  findEntries,
  matchActions,
  recall,
  renderActionLine,
  type ActionRecord,
  type MemoryEntry,
  type MemoryState,
  type MindTunables,
  type RecallHit,
} from 'dsh-mind-core'
import type { ToolExecuteContext, ToolSpec } from './host.js'

/** 工具名。折叠层（core/fold.ts 的 `parseNote`）按这个名字认它。 */
export const INNER_NOTE_TOOL = 'inner_note'

/** 长期记忆检索工具名（工具名只有一处真相，在 core 里）。 */
export const RECALL_TOOL = RECALL_TOOL_NAME

/**
 * `inner_note`：写一条**给自己下一轮看**的内心记录。
 *
 * 描述里必须把"什么时候该用、什么时候不该用"写清楚——否则模型会每轮都调一次，
 * 那就退化成"每句话都在深想"，比不写还假。
 */
export function innerNoteTool(): ToolSpec {
  return {
    name: INNER_NOTE_TOOL,
    description: ['写下一条你自己的内心记录：不发给用户，只给你自己下一轮用。', INNER_NOTE_GUIDE].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        intent: {
          type: 'string',
          description: '我此刻在意的是什么（一句话）。没有就不填。',
        },
        nextAction: {
          type: 'string',
          description:
            '下一步**具体**做什么——一件能立刻动手的事，不是"继续推进"这种空话。' +
            '写了它，下一轮的注入里就有"下一步：…"，你就不用靠上下文回想自己干到哪了。',
        },
        blocker: {
          type: 'string',
          description:
            '卡在哪（用大白话，不要写数字或评分）。没卡着就别填；卡点解除了就传空串。' +
            '这句会原样进下一轮的注入，所以写"等用户确认依赖要不要升级"这种，别写"tension=0.4"。',
        },
        workingJudgment: {
          type: 'string',
          description: '我打算怎么做——一个会改变后续动作的判断，不是复述任务。',
        },
        tension: {
          type: 'number',
          description: '悬着的张力 0..1：有没解决的矛盾（需求与代码冲突、信息不足却必须选）就 >0；0 表示没有。',
        },
        metaCheck: {
          type: 'string',
          description: '我这样想对吗——一次自查。发现自己在凑合、在猜、在绕，就写下来。',
        },
        curiosity: {
          type: 'string',
          description: '我想多看一眼的地方。',
        },
        selfPortrait: {
          type: 'string',
          description:
            '我的人设自述：一段「我是个什么样的人、怎么说话」的话（两三句就够）。' +
            '人设变化慢，觉得"这就是我了"的时候写一次即可——不要每次调用都写，那是把日记当人设。' +
            '注入时优先用这段原文。',
        },
        action: {
          type: 'object',
          description:
            '记一条动作日志：这一轮**真正做了什么**。四要素缺一不可，缺一个就整条不记——' +
            '只写"改了 render.ts"下次查不到任何有用的东西，等于没记。' +
            '写完这一轮就落进跨会话的动作日志，下次（任何会话）都能用 recall_memory 查到。',
          properties: {
            what: { type: 'string', description: '改了什么：具体到文件 / 函数 / 行为。' },
            why: { type: 'string', description: '为什么改：问题的根因，不是"用户要求"。' },
            verify: { type: 'string', description: '怎么验证的：跑了什么、结果如何（如"node --test 246 通过"）。' },
            impact: { type: 'string', description: '影响面：要不要重启宿主、会不会动老数据。' },
          },
        },
        remember: {
          type: 'string',
          description:
            '顺手把这一轮值得留下的东西记一条——**用你自己的话，别抄用户的原句**。' +
            '不写也不至于丢：这一轮你真的什么都没写时，兜底会把用户明确交代的做法摘下来。' +
            '写了它，听来的原句就让位给你这一条（只有用户明确要求记住的除外）。',
        },
        rememberKind: {
          type: 'string',
          enum: ['fact', 'agreement', 'preference', 'lesson'],
          description:
            '这条算什么：fact 事实（这个项目里就是这么做的）/ agreement 约定（用户明确要求记住的做法）/ ' +
            'preference 偏好（关于用户这个人，换个项目也成立）/ lesson 教训（踩过的坑）。不填按 fact。',
        },
        kernel: {
          type: 'object',
          description:
            '调一下**内核**：我的名字，或我认的理的权重。' +
            '人不是一成不变的，内核也不是——真想清楚"我是个什么样的人"时写一次，' +
            '单次改动有天花板（一次想通不等于换个人），而且每次都会留一份可回滚的快照。' +
            '**硬边界（boundaries）不在这里**：那是安全底线，只有用户能改。',
          properties: {
            name: { type: 'string', description: '名字 / 自称。' },
            values: {
              type: 'object',
              description: '我认的理的权重（键 -> 0..1）。只改传上来的那些键，其余不动。',
              additionalProperties: { type: 'number' },
            },
            why: { type: 'string', description: '为什么这么改（写进快照，将来回看时知道当时的理由）。' },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          // ⚠️ 这里**不能写 `required: true`**：真机注册时报
          // `unsupported JSON schema: schema.properties.ok.required is not supported on type "string"`
          // 整个工具会被拒（而且错误只落在宿主日志里，看起来像"注册成功但工具没出现"）。
          ok: { type: 'string', description: '确认信息' },
        },
      },
      render: (_args, value) => {
        const ok = (value as { ok?: unknown } | null)?.ok
        return [{ type: 'text', text: typeof ok === 'string' ? ok : '已记下' }]
      },
    },
    /**
     * 这里**故意什么都不做**。
     *
     * 状态更新发生在投影折叠这条 `tool/call` 事件的时候（core 的 `applyEvent` 会解析参数），
     * 因为状态只能由日志派生。工具本体要是也去改状态，就会出现两份真相。
     */
    execute: async () => ({ ok: '已记下（下一轮生效）' }),
  }
}

/** 跨会话检索一次调用的选项：适配层只需要知道"这次从哪儿来"、选几个、或者直读哪一个。 */
export interface CrossSessionOptions {
  /** 这次工具调用来自哪个宿主上下文（适配层靠它认出当前会话 id）。 */
  context?: ToolExecuteContext
  /** 第一段最多进几个会话（默认 5）。 */
  sessionLimit?: number
  /**
   * 直接读哪个会话（用户贴了会话 id 时用）。
   *
   * 给了它就**跳过两段式挑选**：不读简介、不猜"哪个像"，只读这一份。
   * 支持 8 位短 id（工具输出里显示的就是它）。
   */
  sessionId?: string
}

/**
 * 两段式跨会话检索的结果。
 *
 * `entries` 是**选中会话的全部条目**（不是分页后的命中）：分页发生在 `recall` 打分之后，
 * 因为"共 N 条命中"只有打过总分才知道；适配层不去猜这件事。
 */
export interface CrossSessionResult {
  entries: readonly MemoryEntry[]
  /** 看了几个会话的简介（不含当前会话）。 */
  lookedAt: number
  /** 第一段选中、真正进去翻了的会话 id（按简介相关度降序）。 */
  entered: readonly string[]
  /** 这次要的是第几页（工具回显，便于排查）。 */
  page: number
  /** 进会话读到的候选条目数；命中数与分页数在工具里算。 */
  total: number
  /**
   * 拿不到结果的原因：工具据此如实回答，而不是抛错。
   *
   * - `no-session`：拿不到当前会话 id
   * - `no-such-session`：指定了某个会话 id，但磁盘上没有（用户贴错、或那份已被清掉）
   * - `ambiguous-session`：只给了短 id，命中多个会话——**不猜**，猜错等于读了别人的会话
   */
  reason?: 'no-session' | 'no-such-session' | 'ambiguous-session'
}

/** 一个可读会话的摘要（给"列会话"用：模型不知道有哪些会话，就没法挑着读）。 */
export interface SessionMemoryBrief {
  /** 完整会话 id。 */
  id: string
  /** 短 id（8 位，跟工具输出里显示的一致，用户会照着它复制）。 */
  short: string
  /** 条目数。 */
  count: number
  /** 简介里的第一句非标题文字，够指认就行。 */
  gist: string
  /** 是不是当前这个会话。 */
  isCurrent: boolean
}

/**
 * 列出有哪些会话记忆可读（适配层注入，core 不碰磁盘）。
 *
 * 带 context 是因为要标出"哪一份是当前会话"——工具是根作用域注册的，
 * 只有 execute 的上下文能回到具体会话。
 */
export type ListSessions = (context?: ToolExecuteContext) => readonly SessionMemoryBrief[]

/** 适配层接进来的跨会话检索（两段式 + 分页参数 + 指定会话）。 */
export type CrossSessionRecall = (
  query: string,
  page: number,
  pageSize: number,
  options?: CrossSessionOptions,
) => CrossSessionResult

/** `recall_memory` 与 `forget_memory` 的依赖：三层记忆与参数都由适配层注入，core 不认识宿主。 */
export interface RecallToolDeps {
  /** 当前三层记忆（全局库 + 本会话日记 + 手边那几条）。 */
  memory: () => MemoryState
  tunables: () => MindTunables
  /**
   * 当前会话的工作区键（适配层从这次调用的 agent 会话上取）。
   *
   * 可选：拿不到就返回空串（未知）——这时**不做跨工作区降权**。
   * 宁可当全局，也不要在不知道自己在哪的时候误伤记忆。
   */
  workspace?: (context?: ToolExecuteContext) => string
  /**
   * 别的会话的日记（`scope: 'all'` 才用）：**先读简介选会话，再进会话读条目**。
   *
   * core 不碰磁盘，所以两段式由适配层实现；分页留在工具里，因为要先拿到全部命中。
   * 不接这个依赖时，`scope: 'all'` 会如实说跨会话查不了。
   */
  crossSession?: CrossSessionRecall
  /**
   * 列出有哪些会话可读（`scope: 'sessions'` 才用）。
   *
   * 为什么需要它：`/mind sessions` 是**给人看的命令**，模型调不到。它不知道有哪些会话，
   * 就没法自己挑着读——只知道"能读别的会话"却不知道读哪个，等于这条路没通。
   */
  listSessions?: ListSessions
  /**
   * 动作日志（做过什么）：**跨会话共享、不可变**的那份。
   *
   * 它跟三层记忆分开注入，因为它的语义不同：三层记的是"我认为什么是真的"，
   * 动作日志记的是"我确实做过什么"。用户要的"像 changelog 一样记下改了什么"就是它。
   *
   * 带 context 是为了能把**本会话刚记下、还没落盘**的那几条也算进来。
   */
  actions?: (context?: ToolExecuteContext) => readonly ActionRecord[]
}

/** 遗忘工具名（唯一真相在 core，两边共用一处，免得拼错）。 */
export const FORGET_TOOL = FORGET_TOOL_NAME

/** 文本指认时"算对得上"的最低重合度——**必须与 core 折叠时的阈值一致**（0.3）。 */
const FORGET_MATCH_FLOOR = 0.3

/** 第一段默认进几个会话。 */
const DEFAULT_SESSION_LIMIT = 5

/** 第一段最多进几个会话：简介也不能无限看，否则一样撑爆上下文。 */
const MAX_SESSION_LIMIT = 50

/** 分页默认值：一页 20 条，最多 50 条。 */
const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 50

/**
 * `scope: 'all'` 时 core 默认只留 `recallLimit`（5）条，那样分页就没意义了；
 * 先要全部命中，再由这里切片。池子只来自第一段选中的几个会话，不会无限大。
 */
const ALL_RECALL_LIMIT = Number.MAX_SAFE_INTEGER

/** 取一个整数参数；没给、给了非数就退回默认值。 */
function intArg(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback
}

/** 会话 id 形如 `session-4a9596a3-…`：去掉固定前缀后只露 8 位，够指认又不会把一行撑开。 */
function shortSessionId(id: string): string {
  const bare = id.startsWith('session-') ? id.slice('session-'.length) : id
  return bare.slice(0, 8)
}

/**
 * 每条命中一行：内容与原因在前，再标层、来源会话、跨工作区。
 *
 * `otherSessions` 是这次第一段选中的会话 id：命中来自它们时不再说"本会话日记"
 * （那会自相矛盾），只留更准确的"来自会话 xxx"。
 */
function hitLine(hit: RecallHit, otherSessions?: ReadonlySet<string>): string {
  const sessionId = typeof hit.entry.sessionId === 'string' ? hit.entry.sessionId : ''
  const fromOther = hit.layer === 'session' && otherSessions?.has(sessionId) === true
  const layer = fromOther ? '' : hit.layer === 'session' ? ' · 本会话日记' : ''
  const origin = hit.layer === 'session' && sessionId !== '' ? ` · 来自会话 ${shortSessionId(sessionId)}` : ''
  return (
    `　· [${KIND_LABEL[hit.entry.kind]}] ${hit.entry.text}（因为：${hit.entry.because || '当时觉得值得记'}）` +
    layer +
    origin +
    (hit.foreign === true ? ' · 跨工作区' : '')
  )
}

/**
 * `recall_memory`：**想不起来的时候先去翻。**
 *
 * 这正是用户要的分工："短期记忆注入上下文（不用想就知道），长期记忆需要大模型主动去查"——
 * 就像人有时候忘记了会说"我想想"。
 *
 * 查不到就老实说查不到。工具结果里那句"不要凭印象编"是**给模型看的**：
 * 记忆类功能最大的失败不是想不起来，而是想不起来还硬答。
 *
 * 跨会话（`scope: 'all'`）走两段式：先看简介挑会话，再进会话翻日记；数据多时分页。
 */
export function recallTool(deps: RecallToolDeps): ToolSpec {
  return {
    name: RECALL_TOOL,
    description: [
      '在你**想不起来**的时候，去查记忆：用户以前定过的规矩、说过的偏好、项目的既定事实。',
      '默认查**本会话的日记 + 跨会话库**。跨会话库是"关于这个人"的规矩与偏好，本会话日记是这段对话里攒下来的。',
      'scope="global" 只查跨会话库；scope="all" 连**别的会话**的日记一起查——那是别人的对话，只有当你明确需要'
        + '（用户说"上次那个会话里…"）才用。',
      'scope="all" 是两段式：先读各会话的简介，挑最像的几个（默认 5 个，sessionLimit 可调），再进这几个会话翻日记；'
        + '结果会说明看了几个简介、进了哪几个会话，每条命中标出来源会话。',
      // 2026-11-23 新增：用户贴一个会话 id 过来，就要能直接读那一份。
      // 以前只能靠 scope="all" 让工具自己猜"哪个会话像"，用户给的 id 用不上。
      '**scope="sessions" 列出有哪些会话可读**（id + 条数 + 简介第一句）。不知道有哪些会话时先列这个，'
        + '再拿里面的会话 id 去读。这一步不需要 query。',
      '**sessionId 直接读指定的那个会话**（不走两段式猜）。用户可以只给 8 位短 id，'
        + '形如 `4a9596a3`——那是工具输出里显示的长度，从输出里复制的就是它。',
      '数据多就分页：page 从 1 开始（默认 1），pageSize 默认 20、最多 50；结果里会写"第几页、共几条、有没有下一页"。',
      '该用的时候：用户提到"上次 / 之前 / 我们说好的 / 按老规矩"，或者你要依赖一件旧事但没把握。',
      '不该用的时候：这一轮刚发生的事，或者已经写在【手边记着的事】里的——那些不用查。',
      '每次只传一个 query，**写关键词，不要写问句**（例："中文"、"pnpm"、"注释"、"路径"）。',
      '检索是字面重合：问句里那些"我们之前说好"之类的词对不上原话，会白白想不起来。',
      '重合太低时会直接返回"没想起来"；那种情况**如实说你记不清，不要凭印象编**。',
      '**这个工具读到的内容只在这一轮有用**：它不是你的常驻上下文，下次要用的内容得再查一次。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      // query 不再是硬必填：`scope="sessions"` 只是列清单，没有查询词也能用。
      required: [],
      properties: {
        query: {
          type: 'string',
          description: '想找什么，用自然语言写（例："中文语言约定""项目用哪个包管理器"）。scope="sessions" 时可不填。',
        },
        scope: {
          type: 'string',
          enum: ['this', 'global', 'all', 'sessions'],
          description:
            '查哪一层。this（默认）= 本会话日记 + 跨会话库；global = 只查跨会话库；'
            + 'all = 先看别的会话的简介、再进选中的会话查（只在用户明确提到别的会话时用）；'
            + 'sessions = 只列出有哪些会话可读（不需要 query）。',
        },
        sessionId: {
          type: 'string',
          description:
            '直接读指定的那个会话（用户贴了会话 id、或你说"我去看看那个会话"时用）。'
            + '给 8 位短 id 也行。传了它就直读，不再走两段式挑选。',
        },
        page: {
          type: 'number',
          description: 'scope="all" 时看第几页（从 1 开始，默认 1）。',
        },
        pageSize: {
          type: 'number',
          description: 'scope="all" 时每页几条（默认 20，最多 50）。',
        },
        sessionLimit: {
          type: 'number',
          description: 'scope="all" 时第一段最多进几个会话（默认 5，最多 50）。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'string', description: '想起的内容；想不起来就如实说' },
        },
      },
      render: (_args, value) => {
        const ok = (value as { ok?: unknown } | null)?.ok
        return [{ type: 'text', text: typeof ok === 'string' ? ok : '（没有结果）' }]
      },
    },
    execute: async (args, context) => {
      const a = (args ?? {}) as { query?: unknown; scope?: unknown; sessionId?: unknown }
      const raw = a.query
      const query = typeof raw === 'string' ? raw.trim() : ''
      const asked = a.scope
      const scope: 'this' | 'global' | 'all' | 'sessions' =
        asked === 'global' || asked === 'all' || asked === 'sessions' ? asked : 'this'
      const askedId = typeof a.sessionId === 'string' ? a.sessionId.trim() : ''

      // ── 列会话：只告诉它"有哪些可读"，不读内容 ──
      // 先给它这份清单，它才知道"上次那个会话"是哪一份（以前它只能靠 query 让工具猜）。
      if (scope === 'sessions') {
        const list = deps.listSessions?.(context)
        if (list === undefined) {
          return { ok: '这个宿主没有接上会话清单：列不出来（本会话与跨会话库仍然能查）。' }
        }
        if (list.length === 0) {
          return { ok: '还没有任何会话记忆。会话记忆是在回合收束 / 到点总结 / 上下文压缩之后写的，所以新装之后这里是空的。' }
        }
        const lines = list.map((item) => {
          const mark = item.isCurrent ? '（当前这个会话）' : ''
          const gist = item.gist === '' ? '简介还没生成' : item.gist
          return `　· ${item.short}　${item.count} 条${mark}　—— ${gist}`
        })
        return {
          ok:
            `共 ${list.length} 份会话记忆：\n${lines.join('\n')}\n` +
            '要读其中一份，用 sessionId 传上面那个 8 位短 id；不传 sessionId 只能靠 query 让它自己猜哪份像。',
        }
      }

      // ── 指定会话：直接读那一份，不猜 ──
      if (askedId !== '' || (scope === 'all' && askedId !== '')) {
        const cross = deps.crossSession?.(query, 1, MAX_PAGE_SIZE, { context, sessionLimit: 1, sessionId: askedId })
        if (cross === undefined) {
          return { ok: '这个宿主没有接上跨会话检索：别的会话的日记读不了（本会话和跨会话库还是能查的）。' }
        }
        if (cross.reason === 'no-such-session') {
          return { ok: `没有这个会话：${askedId}。先用 scope="sessions" 列一下有哪些可读，再挑一个。` }
        }
        if (cross.reason === 'ambiguous-session') {
          return {
            ok:
              `「${askedId}」对上了不止一个会话，我不猜——猜错就读了别人的对话。` +
              '用 scope="sessions" 列出来，取一个完整的 8 位短 id 再来。',
          }
        }
        const entered = cross.entered[0] ?? askedId
        const total = cross.entries.length
        if (query === '') {
          // 只给了会话 id、没给查询词：把这一份的内容概览给它，省得它再查一轮
          return {
            ok: total === 0
              ? `会话 ${shortSessionId(entered)} 还没有记忆条目。`
              : `会话 ${shortSessionId(entered)} 共 ${total} 条。给个 query 关键词就能在里面找具体内容。`,
          }
        }
        const hits = recall(
          deps.memory(),
          query,
          Date.now(),
          { ...deps.tunables(), recallLimit: ALL_RECALL_LIMIT },
          deps.workspace?.(context) ?? '',
          'all',
          cross.entries,
        )
        if (hits.length === 0) {
          return {
            ok:
              `读了会话 ${shortSessionId(entered)}（${total} 条），里面没有和「${query}」相关的东西。` +
              '不要凭印象编，直接说你记不清。',
          }
        }
        return {
          ok: `在会话 ${shortSessionId(entered)}（${total} 条）里想起来 ${hits.length} 条：\n${hits
            .map((hit) => hitLine(hit, new Set([entered])))
            .join('\n')}`,
        }
      }

      if (query === '') return { ok: '没有给查询词，什么都没查到。' }

      // 跨工作区的条目**仍然查得到**（硬切两半一定丢东西），但降权，并按来源标出来。
      const ws = deps.workspace?.(context) ?? ''

      // 默认两层与 global 的行为原样保留：不读简介、不进别的会话、也不分页。
      if (scope !== 'all') {
        const hits = recall(deps.memory(), query, Date.now(), deps.tunables(), ws, scope)
        // 动作日志：跟记忆一起查（"我做过什么"往往正是用户要问的）。
        // 它是**不可变事实**，所以不参与三层记忆的打分，单独按字面重合匹配。
        const actionHits = matchActions(deps.actions?.(context) ?? [], query, 3)
        const actionBlock =
          actionHits.length === 0
            ? ''
            : `\n\n动作日志里还找到 ${actionHits.length} 条（我实际做过的事）：\n${actionHits
                .map((record) => renderActionLine(record))
                .join('\n')}`
        if (hits.length === 0) {
          if (actionHits.length > 0) return { ok: `记忆里没对上，但动作日志里有：${actionBlock}` }
          const where = scope === 'global' ? '跨会话库' : '本会话与跨会话库'
          return { ok: `没想起来：${where}没有和「${query}」相关的东西。不要凭印象编，直接说你记不清。` }
        }
        return {
          ok: `想起来 ${hits.length} 条：\n${hits.map((hit) => hitLine(hit)).join('\n')}${actionBlock}`,
        }
      }

      // ── 跨会话：分页参数先夹到合法范围，再交给适配层做第一段 ──
      const page = Math.max(1, intArg((args as { page?: unknown }).page, 1))
      const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, intArg((args as { pageSize?: unknown }).pageSize, DEFAULT_PAGE_SIZE)))
      const sessionLimit = Math.min(
        MAX_SESSION_LIMIT,
        Math.max(1, intArg((args as { sessionLimit?: unknown }).sessionLimit, DEFAULT_SESSION_LIMIT)),
      )

      const cross = deps.crossSession?.(query, page, pageSize, { context, sessionLimit })
      if (cross === undefined) {
        return { ok: '这个宿主没有接上跨会话检索：别的会话的日记查不了（本会话和跨会话库还是能查的）。' }
      }
      if (cross.reason === 'no-session') {
        return { ok: '这个会话没有记下自己的 id，跨会话查不了（本会话和跨会话库还是能查的）。' }
      }

      const looked = `看了 ${cross.lookedAt} 个会话的简介`
      const header =
        cross.entered.length === 0
          ? `${looked}，没有一个像在说这件事`
          : `${looked}，进了 ${cross.entered.length} 个（${cross.entered.map(shortSessionId).join('、')}）`

      // 第一段只有选中会话的条目；core 仍按 scope='all' 打分并给它们"别的会话"的权重。
      const hits = recall(
        deps.memory(),
        query,
        Date.now(),
        { ...deps.tunables(), recallLimit: ALL_RECALL_LIMIT },
        ws,
        'all',
        cross.entries,
      )
      if (hits.length === 0) {
        const where =
          cross.entered.length === 0
            ? '本会话、跨会话库'
            : `本会话、跨会话库、别的会话（${cross.entered.map(shortSessionId).join('、')}）的日记`
        return { ok: `${header}。\n没想起来：${where}里没有和「${query}」相关的东西。不要凭印象编，直接说你记不清。` }
      }

      const start = (page - 1) * pageSize
      const pageHits = hits.slice(start, start + pageSize)
      if (pageHits.length === 0) {
        const lastPage = Math.max(1, Math.ceil(hits.length / pageSize))
        return {
          ok:
            `${header}\n第 ${page} 页没有内容：共 ${hits.length} 条命中，每页 ${pageSize} 条，只有 ${lastPage} 页。` +
            `想看就再问一次，带上 page=${lastPage}。`,
        }
      }

      const hasNext = start + pageHits.length < hits.length
      const footer = hasNext
        ? `第 ${page} 页，共 ${hits.length} 条命中，还有下一页：想看更多就再问一次，带上 page=${page + 1}。`
        : `第 ${page} 页，共 ${hits.length} 条命中，没有下一页了。`
      const entered = new Set(cross.entered)
      return {
        ok:
          `${header}\n想起来 ${pageHits.length} 条（第 ${page} 页）：\n` +
          `${pageHits.map((hit) => hitLine(hit, entered)).join('\n')}\n${footer}`,
      }
    },
  }
}

/** 按 id 或一段文本，在这份跨会话库里认出唯一一条最像的。 */
function pickForgetTarget(
  all: MemoryEntry[],
  args: { id: string; text: string },
): { entry: MemoryEntry } | { ambiguous: MemoryEntry[] } | null {
  if (args.id !== '') {
    const hit = all.find((entry) => entry.id === args.id)
    return hit === undefined ? null : { entry: hit }
  }
  if (args.text === '') return null
  const hits = findEntries({ session: [], global: all, pendingSignals: 0, forgotten: [], updatedAt: 0 }, args.text, 5)
    .filter((hit) => hit.score >= FORGET_MATCH_FLOOR)
  const first = hits[0]
  if (first === undefined) return null
  const second = hits[1]
  // 对上多条就别自己猜（遗忘不可逆）
  if (second !== undefined && second.score >= first.score - 0.02) {
    return { ambiguous: hits.map((hit) => hit.entry) }
  }
  return { entry: first.entry }
}

/**
 * `forget_memory`：**用户明确要求忘掉某一条时**才用。
 *
 * 为什么它必须存在（而不是只留一条 `/mind forget`）：人是会忘的，而且**忘什么由它自己判断**
 * 才算"像人"。`/mind forget` 是"我（用户）替它决定忘掉什么"，工具是"它自己决定"。
 *
 * 两条不可破的规矩：
 * 1. **只删得掉能唯一指认的**（id 或足够像的一段原文）。对上多条就如实列出来让人选，
 *    绝不"全部删掉"——遗忘不可逆；
 * 2. 这里**只负责回答"能不能删"**，真正的删除发生在折叠那一步（`tool/call` 事件进来时），
 *    所以"忘掉"这件事一样落在会话日志里，可重放、可审计。
 */
export function forgetTool(deps: RecallToolDeps): ToolSpec {
  return {
    name: FORGET_TOOL,
    description: [
      '忘掉一条长期记忆。**只在用户明确要求你忘掉某件事时使用**（"忘掉这个""别记着它"）。',
      '不要因为"这条看起来没用了"就自己删——记忆要能被追问，不能悄悄蒸发。',
      '指认方式二选一：传 id（精确），或传一段原文（会挑最像的一条；对上多条时不会猜，会列给你看）。',
      '忘掉之后就查不到了，而且这条划掉的记录会一直留着（避免它下次又被记回来）。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '要忘掉的那一记忆条目的 id（从 recall_memory 的结果里可以看到）' },
        text: { type: 'string', description: '或者给出那条记忆的原文片段（越完整越准）' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'string', description: '结果；删不掉就如实说为什么' },
        },
      },
      render: (_args, value) => {
        const ok = (value as { ok?: unknown } | null)?.ok
        return [{ type: 'text', text: typeof ok === 'string' ? ok : '（没有结果）' }]
      },
    },
    execute: async (args) => {
      const raw = (args ?? {}) as { id?: unknown; text?: unknown }
      const id = typeof raw.id === 'string' ? raw.id.trim() : ''
      const text = typeof raw.text === 'string' ? raw.text.trim() : ''
      if (id === '' && text === '') {
        return { ok: '没说要忘掉哪一条。给我 id，或者一条足够完整的原文。' }
      }

      const memory = deps.memory()
      const picked = pickForgetTarget(memory.global, { id, text })
      if (picked === null) {
        return {
          ok: `没找到能唯一对上的条目（跨会话库 ${memory.global.length} 条）。什么都没删——遗忘了就找不回来，宁可不动。`,
        }
      }
      if ('ambiguous' in picked) {
        const lines = picked.ambiguous.map(
          (entry) => `　· [${KIND_LABEL[entry.kind]}] ${entry.text}（id ${entry.id}）`,
        )
        return { ok: `「${text}」对上了 ${picked.ambiguous.length} 条，我不替你猜是哪一条：\n${lines.join('\n')}\n把 id 给我，我删那一条。` }
      }

      const entry = picked.entry
      return {
        ok: [
          `已忘掉：[${KIND_LABEL[entry.kind]}] ${entry.text}`,
          '（这一轮折叠时它会从记忆里清掉；长期库里也划掉了，之后查不到——这条"忘掉"的痕迹会留着，免得它被重新记回来。）',
        ].join('\n'),
      }
    },
  }
}
