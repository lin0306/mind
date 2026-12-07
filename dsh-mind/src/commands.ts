/**
 * `/mind` 命令：让人能看见里面到底发生了什么。
 *
 * 一条纪律：**这个命令不改变任何状态**（除了 `reset-archive` 明确要求清档案）。
 *
 * 为什么不能"重置情绪"：会话状态**只能由会话日志派生**，没有写入 API
 * （只有 register / stateOf / snapshot / checkpoint / restore / hydrate）。
 * 想让情绪归零，只能改日志——那不是命令该干的事。
 * 所以 `/mind reset` 不装作用，它如实说明为什么，并指向真正能清的东西：档案。
 */

import {
  KIND_LABEL,
  describeEntry,
  describePersona,
  renderPanel,
  renderWhy,
  type MemoryEntry,
  type MindPersist,
  type MindState,
  type MindStats,
  type MindTunables,
} from 'dsh-mind-core'
import type { CommandInvocation, CommandSpec } from './host.js'
import { logger } from './log.js'

/** 命令依赖。 */
export interface CommandDeps {
  tunables(): MindTunables
  stateOfSession(session: unknown): MindState | undefined
  /** 当前档案（跨会话部分）。 */
  persist(): MindPersist
  /** 当前累计统计。 */
  stats(): MindStats
  /** 清空档案（连人设自我认知与统计一起归零），返回给用户看的结果。 */
  resetArchive(): string
  /**
   * 清空**记忆三层**（手边 / 本会话日记 / 跨会话库），人设与统计原样保留。
   *
   * 与 `resetArchive` 的分工：那个是"从零开始的自己"，这个是"把记得的事忘掉，我还是我"。
   * 划掉的 id 都进遗忘名单，所以正在跑的会话也写不回旧记忆。
   */
  resetMemory(): string
  /** 配置与降级自检（如实报告）。 */
  diagnose(): string
  /** 人设内核文件路径。 */
  personaFile(): string
  /** 启动以来发生了什么（自己落的日志，headless 下宿主日志看不见）。 */
  logTail(limit: number): string[]
  /**
   * 回滚内核到第 index 份快照之前。
   *
   * 注意它是**档案级**操作：会话状态由日志派生、投影没有写入 API，
   * 所以它只改档案，从下一个会话开始生效。
   */
  rollbackKernel(index: number): string
  /**
   * 看它记得什么（长期库）。
   * 这一半存在的理由：记忆最招人烦的地方就是"它凭什么记着这个"，
   * 所以每条都要能答出「什么类型 / 重要到什么程度 / 被取回几次 / 什么时候记的 / 为什么记」。
   */
  remember(query: string): string
  /**
   * 划掉一条（**宿主侧**动作，直接改档案）。
   *
   * 它和模型自己的 `forget_memory` 工具是两件不同的事：
   * 这个是"我（用户）替它决定忘掉什么"，那个是"它自己决定忘掉什么"。
   * 两者都会记进遗忘名单；区别是本会话内那一条会不会立刻消失（工具走日志，能立刻消失）。
   *
   * `layer` 指认在哪一层找（序号来自 `show <层>`）；不给层时按"片段在三层里找唯一命中的那条"。
   */
  forget(target: string, layer: MemoryLayerArg | '' | undefined, state: MindState | undefined): string
  /**
   * 清某一层（`short` / `session` / `global` / `all`）；`''` = 只列各层条数，**不真清**。
   *
   * 与 `resetArchive` 的分工：这个只清"记得的事"，那个连"自己是谁、相处了多久"一起归零。
   */
  clear(layer: MemoryLayerArg | '', state: MindState | undefined): string
  /** 当前的遗忘名单（`show forgotten` 用）：宿主侧 ＋ 档案里的，去重。 */
  forgotten(): string[]
  /** 回收站里等恢复的条目（`show trash` 用；清单已在适配层格式化成中文）。 */
  trashList(): string
  /** 恢复：`''` = 看清单；`all` = 全恢复；`<序号>`（可带层名改层）。 */
  restore(target: string, layer?: string): string
  /** 把 id 从遗忘名单里摘掉（划错了能撤回）：序号来自 `show forgotten`，也可以给 id 前缀。 */
  unforget(target: string): string
  /** **真删**（唯一不可逆）：`<序号>` 或 `trash`（清空回收站）。 */
  purge(target: string): string
  /**
   * 有哪些会话记忆、各写了些什么（v2.0）。
   *
   * 这一条是给"跨会话"用的：默认它只读**本会话 + 全局**，别的会话要说得出名字才读得到，
   * 所以得有个地方能先看看有哪些。只读，不改任何文件。
   */
  sessions(): string
  /**
   * 把**这一轮真实会发出去的**两段提示词原样打出来（人设段 + 实况段）。
   *
   * ## 为什么这条命令是必须的，不是"调试方便"
   *
   * 判断"注入有没有生效"的手段，人只有一种：感觉。而"感觉没效果"有三种原因，
   * **修法完全不同**：
   *
   * ① 文本压根没进去（拿不到状态 / 段没注册上 / 被 enabled 关了）
   * ② 进去了，但形态不对（是"描述"而不是"指令"）
   * ③ 形态也对，但被别的东西压住（比如自己写的"不要复述它"）
   *
   * 分不出是哪一种，就只能在原地改、再猜一轮。这个项目已经这样绕过一次了。
   */
  promptPreview(state: MindState | undefined): string
  /**
   * 把它自己问出来：弹一张提问卡，答完之后生成一份"我是谁"。
   *
   * ## 为什么它可以返回 Promise（这里有一个必须写下来的核实结论）
   *
   * 宿主的 `CommandDefinition.handler` 签名是
   * `(invocation) => CommandResult | Promise<CommandResult>` —— **允许 Promise**。
   * 而 `commands.execute` 的描述里还有一句决定性的：
   * 「Both are direct log-only appends — **no turn wraps them**」，
   * 也就是命令**不持有回合锁**。
   *
   * 所以这里可以一路 `await` 到底（问用户 → 调模型 → 写档案），
   * 不需要 `setImmediate` 绕栈——那个"在回合回调里嵌套调模型会死等"的坑够不着。
   *
   * @param tail `/mind init` 后面跟的那半个词（`reset` 表示重写已有的人格）
   */
  initPersona(agent: unknown, signal: AbortSignal, tail: string): Promise<string>
}

const USAGE = [
  '用法：',
  '　/mind　　　　　　　看完整状态（情感 / 思想 / 人设 / 记忆）',
  '　/mind why　　　　  最近几次情绪到底从哪来',
  '　/mind persona　　  人设，以及三档漂移各走到哪了',
  '　/mind history　　  内核变化史（年尺度那一档，可回滚）',
  '　/mind log　　　　  插件自己记的日志（宿主日志在 headless 下看不见）',
  '　/mind config　　　 配置与降级自检',
  '　/mind sessions　　  有哪些会话记忆、各写了些什么（跨会话读取前先看这个）',
  '　/mind prompt　　　  打印这一轮真的发出去的两段提示词（人设段 / 实况段）和字数',
  '　/mind init　　　　  **安装后跑一次**：体检当前配置，问几个问题，写出第一份人格',
  '　/mind init reset　  重写人格（已有经历之后跑这个，能从真实记忆里提炼）',
  '　/mind show [session|global|all|forgotten|trash]　看某一层（不带层名＝两层一起看）',
  '　/mind clear <session|global|all>　清某一层（裸写只列各层条数，不真清；清＝假删，进回收站）',
  '　/mind restore <序号|all> [层]　从回收站捞回来（默认回原层；可指定 global 换层）',
  '　/mind unforget <序号|id>　撤销一次遗忘（划错了能撤回）',
  '　/mind purge <序号|trash>　**真删**（不可逆；别的路径一律只做假删）',
  '　/mind remember [词]  它记得什么、为什么记着（＝ show global 的别名）',
  '　/mind forget [session|global] <序号|片段>　划掉一条记忆（改档案，下一个会话起彻底查不到）',
  '　/mind rollback <n>　把内核回滚到第 n 份快照之前（只改档案，下一个会话生效）',
  '　/mind reset-memory　 清空记忆三层（手边 / 本会话日记 / 跨会话库），人设与统计保留',
  '　/mind reset-archive　清空跨会话档案（人设自我认知 + 长期记忆），并留下一枚标记：**重启 DSH 后**才彻底干净',
].join('\n')

/**
 * `/mind show|clear|forget|restore` 认的范围。
 *
 * 2026-11-26 改型：没有"层"了——记忆是一棵树（工作区 1:N 会话，会话 1:N 记忆），
 * 所以只剩两个范围：`here` 这一段、`elsewhere` 别处。
 *
 * `short` 仍在联合类型里：它已经不存在了，但**留着这个成员**是为了让"用户说 short"
 * 能被认出来并回一句实话（`SHORT_GONE`），而不是当成拼错的范围名。
 */
export type MemoryLayerArg = 'short' | 'here' | 'elsewhere' | 'all' | 'forgotten' | 'trash'

/**
 * 把用户写的范围名翻成内部的；认不出返回 `''`（调用方给用法）。
 *
 * 老的 `session` / `global` 仍然**认**：它们现在分别是 `here` 与 `elsewhere` 的同义词。
 * 不改的话，用户按老习惯打 `/mind show global` 会撞上"用法错误"，而他要看的东西其实还在。
 */
export function parseLayer(arg: string): MemoryLayerArg | '' {
  const key = arg.trim().toLowerCase()
  if (key === 'here' || key === 'session' || key === '会话' || key === '本会话' || key === '日记' || key === '这一段') {
    return 'here'
  }
  if (key === 'elsewhere' || key === 'global' || key === '跨会话' || key === '库' || key === '别处') {
    return 'elsewhere'
  }
  if (key === 'all' || key === '全部') return 'all'
  if (key === 'forgotten' || key === '遗忘' || key === '名单') return 'forgotten'
  if (key === 'trash' || key === '回收站') return 'trash'
  return ''
}

/** 说要"手边"时回的一句实话（那一层 2026-11-24 删掉了）。 */
export function isShortLayer(arg: string): boolean {
  const key = arg.trim().toLowerCase()
  return key === 'short' || key === '手边' || key === '当前想法'
}

export const SHORT_GONE =
  '短期记忆那一层已经删掉了（上下文本身就是短期记忆，再存一份只会读到过时的旧结论）。' +
  '现在只有两处：这一段 `/mind show here`、别处 `/mind show elsewhere`。'

/**
 * `show`：把记忆摊开给人看。**序号与 `forget <范围> <序号>` 对齐**（各范围各自从 1 开始）。
 *
 * 2026-11-26 改型：没有层了，只有两个范围——这一段 / 别处。
 * 所以这里不再需要"从活状态还是档案里取"的区分：两者都是同一张表的不同过滤。
 */
function showMemory(
  arg: string,
  state: MindState | undefined,
  persist: MindPersist,
  forgotten: readonly string[],
  now: number,
): string {
  const layer = parseLayer(arg)
  if (arg !== '' && layer === '') {
    return [
      '用法：/mind show [here|elsewhere|all|forgotten]',
      '',
      '　· here　　　这一段（当前会话写过什么，只增不改）',
      '　· elsewhere　别处（别的会话的记忆）',
      '　· forgotten　遗忘名单（划过什么、凭据）',
      '　不带范围 = 两处一起看。',
    ].join('\n')
  }
  // 两边的权威不一样，别混：
  //   · **这一段**以活状态为准——它由会话日志折叠出来，是"此刻真的记着什么"；
  //   · **别处**以档案为准（`deps.persist()` 已经现读了盘上所有会话文件）——
  //     活状态里根本没有别的会话的条目，只看它的话"别处"永远是空的。
  // 2026-11-26 就是这么坏的：`/mind show elsewhere` 明明有货也报空，
  // 因为这里原来写的是 `state?.memory ?? persist.memory`——有活状态就完全无视了盘。
  const me = state?.session ?? ''
  const liveMemory = state?.memory
  const here = (liveMemory ?? persist.memory).entries.filter((entry) => entry.sessionId === me)
  const seen = new Set(here.map((entry) => entry.id))
  const elsewhere = persist.memory.entries.filter(
    (entry) => entry.sessionId !== me && !seen.has(entry.id),
  )
  const memory = { ...(liveMemory ?? persist.memory), entries: [...here, ...elsewhere] }
  const hint = '划掉某一条：`/mind forget <范围> <序号>`（例：`/mind forget here 2`）。'

  if (layer === 'forgotten') {
    const ids = [...new Set([...forgotten, ...persist.memory.forgotten])]
    if (ids.length === 0) {
      return ['# 遗忘名单是空的', '', '划过的东西会记在这儿——不再被查出来，也不会被重新接管回来。'].join('\n')
    }
    const rows = ids.map((id) => {
      const found = memory.entries.find((entry) => entry.id === id)
      return found === undefined
        ? `　· ${id}（原件已经不在记忆里）`
        : `　· [${KIND_LABEL[found.kind]}] ${found.text}　${id}`
    })
    return [
      `# 遗忘名单（${ids.length} 条）`,
      '',
      ...rows,
      '',
      '为什么名单要留着：不留的话，被划掉的条目会在别的会话接管档案时长回来。',
    ].join('\n')
  }

  const list = (title: string, entries: readonly MemoryEntry[], extra?: string): string[] => {
    if (entries.length === 0) return [`# ${title}`, '', '空的。']
    return [
      `# ${title}（${entries.length} 条，序号用于 /mind forget）`,
      '',
      ...entries.map((entry, index) => describeEntry(entry, index + 1, now)),
      '',
      ...(extra === undefined ? [] : [extra, '']),
      hint,
    ]
  }

  const all = arg === '' || layer === 'all'
  const parts: string[] = []
  if (all || layer === 'here') {
    parts.push(
      ...list(
        '这一段（当前会话写过什么；只增不改）',
        here,
        me === ''
          ? '拿不到当前会话 id，所以"这一段"是空的。'
          : '别的会话的记忆：`/mind show elsewhere`，或者让模型用 `recall_memory` 带 scope="workspace" 去查。',
      ),
    )
  }
  if (all || layer === 'elsewhere') {
    parts.push(...list('别处（别的会话的记忆）', elsewhere))
  }
  if (all) {
    parts.push('', '只看一处：`/mind show here|elsewhere`；清一处：`/mind clear <范围>`。')
  }
  return parts.join('\n')
}

/** 造一个 `/mind` 命令。 */
export function mindCommand(deps: CommandDeps): CommandSpec {
  return {
    name: 'mind',
    description: '心念：初始化（init）、看它此刻的状态与人格、管它记得的事（多数是只读）',
    input: {
      hint: '[init | prompt | show | clear | restore | unforget | purge | forget | why | persona | history | log | config | reset-memory | reset-archive]',
    },
    handler: (invocation: CommandInvocation): string | Promise<string> => {
      const raw = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : ''
      const session = invocation.agent?.session
      const state = deps.stateOfSession(session)
      const t = deps.tunables()

      if (raw === '' || raw === 'all') {
        if (state === undefined) {
          return [
            '这个会话还没有 dsh-mind 状态。',
            '可能的原因：插件刚装上、这一轮还没走到折叠、或者 `sessionProjections` 没拿到（看 `/mind log`）。',
          ].join('\n')
        }
        return renderPanel(state, deps.persist(), deps.stats(), Date.now(), t)
      }

      if (raw === 'why') {
        if (state === undefined) return '还没有状态可解释。'
        return renderWhy(state)
      }

      if (raw === 'persona') {
        if (state === undefined) return '还没有状态。'
        const lines = ['# 人设（同一时刻只有一份，但整体会演化）', '']
        for (const line of describePersona(state.persona, t)) lines.push(line)
        lines.push('')
        lines.push(`内核文件：${deps.personaFile()}`)
        lines.push('　内核也能变，只是按年尺度：证据 ≥8 次、跨 ≥60 天、单次幅度 ≤0.02，且每次留快照。')
        lines.push(`　内核快照 ${state.persona.kernelHistory.length} 份（/mind history 看细节）`)
        return lines.join('\n')
      }

      if (raw === 'history') {
        if (state === undefined) return '还没有状态。'
        const history = state.persona.kernelHistory
        if (history.length === 0) {
          return [
            '内核还没有变过。',
            '',
            '这是正常的：内核走的是年尺度闸门（证据 ≥8 次、跨 ≥60 天），',
            '刚认识的这段时间里，动的应该是说话习惯（最快）和自我认知（次快）。',
          ].join('\n')
        }
        const lines: string[] = ['# 内核变化史（越靠后越近）']
        history.forEach((snapshot, index) => {
          lines.push('')
          lines.push(`${index + 1}. ${new Date(snapshot.at).toLocaleString('zh-CN')}`)
          lines.push(`　为什么：${snapshot.reason}`)
          if (snapshot.evidence.length > 0) lines.push(`　证据：${snapshot.evidence.join('；')}`)
        })
        lines.push('')
        lines.push('要回滚就敲 `/mind rollback <n>`（n 是上面的序号）。')
        lines.push('　它只改档案，**从下一个会话开始生效**——当前会话的状态由日志派生，改不了。')
        return lines.join('\n')
      }

      if (raw === 'sessions') {
        return deps.sessions()
      }

      // 「现在到底发出去的是什么」——判"注入有没有效果"的唯一凭据。
      // 放在 `sessions` 后面、`log` 前面：它俩都是"看一眼"性质的命令。
      if (raw === 'prompt' || raw === '注入') {
        return deps.promptPreview(state)
      }

      // 把它自己问出来。**这条是唯一会等用户输入的**，所以它是 async 的。
      if (raw === 'init' || raw.startsWith('init ') || raw === '初始化') {
        const tail = raw.startsWith('init ') ? raw.slice('init'.length).trim() : ''
        // 宿主一定会给 signal；测试里的假 invocation 可能不给，那就造一个永不中止的，
        // 而不是让这条命令因为缺一个字段就不可用。
        return deps.initPersona(invocation.agent, invocation.signal ?? new AbortController().signal, tail)
      }

      if (raw === 'log') {
        const lines = deps.logTail(30)
        return lines.length === 0 ? '插件还没有记任何日志。' : ['# dsh-mind 自己的日志', '', ...lines].join('\n')
      }

      if (raw === 'config') {
        return ['# 配置自检', '', deps.diagnose(), '', `日志缓冲：${logger.verbose ? '在写' : '只留 warn 以上'}`].join('\n')
      }

      if (raw === 'show' || raw.startsWith('show ')) {
        const arg = raw.slice('show'.length).trim()
        // 说"手边"的：那一层已经删了，回它一句实话
        if (isShortLayer(arg)) return SHORT_GONE
        if (parseLayer(arg) === 'trash') return deps.trashList()
        return showMemory(arg, state, deps.persist(), deps.forgotten(), Date.now())
      }

      if (raw === 'restore' || raw.startsWith('restore ')) {
        const [head, ...rest] = raw.slice('restore'.length).trim().split(/\s+/)
        const layer = parseLayer(rest.join(' ').trim())
        return deps.restore((head ?? '').trim(), layer === '' ? undefined : layer)
      }

      if (raw === 'unforget' || raw.startsWith('unforget ')) {
        return deps.unforget(raw.slice('unforget'.length).trim())
      }

      if (raw === 'purge' || raw.startsWith('purge ')) {
        return deps.purge(raw.slice('purge'.length).trim())
      }

      if (raw === 'clear' || raw.startsWith('clear ')) {
        const spec = raw.slice('clear'.length).trim()
        // 说"手边"的：那一层已经删了，回它一句实话
        if (isShortLayer(spec)) return SHORT_GONE
        const layer = parseLayer(spec)
        // `clear all` 与 `reset-memory` 是同一件事：复用同一段实现，别写两遍
        // （两遍就有第二个真相，迟早一处改了另一处没改）。
        if (layer === 'all') return deps.resetMemory()
        return deps.clear(layer, state)
      }

      if (raw === 'reset-memory') {
        return deps.resetMemory()
      }
      if (raw === 'reset-archive') {
        return deps.resetArchive()
      }

      if (raw === 'remember' || raw.startsWith('remember')) {
        return deps.remember(raw.slice('remember'.length).trim())
      }

      if (raw.startsWith('forget')) {
        const arg = raw.slice('forget'.length).trim()
        // `forget here 3` / `forget elsewhere 三` —— 范围名可选；不带时
        // 纯数字按"别处"（兼容老习惯），片段则整张表里找唯一命中的那条。
        const [head, ...rest] = arg.split(/\s+/)
        // 说"手边"的人会撞上已删的那一层：回一句实话，而不是当成拼错的范围名。
        if (isShortLayer(head ?? '')) return SHORT_GONE
        const layer = parseLayer(head ?? '')
        if (layer === 'here' || layer === 'elsewhere') {
          return deps.forget(rest.join(' ').trim(), layer, state)
        }
        return deps.forget(arg, undefined, state)
      }

      if (raw.startsWith('rollback')) {
        const arg = raw.slice('rollback'.length).trim()
        const index = Number.parseInt(arg, 10)
        if (!Number.isFinite(index) || index <= 0) {
          return [
            '用法：/mind rollback <n>',
            '　n 是 /mind history 里的序号；回滚到第 n 份快照**之前**那一版内核。',
            '',
            '为什么要留这一步：内核按年尺度漂移，谁也保不齐它漂歪了，所以每次变化都留了快照。',
          ].join('\n')
        }
        return deps.rollbackKernel(index)
      }

      if (raw === 'reset') {
        return [
          '会话内的状态**不能重置**，这不是没做，是设计如此：',
          '',
          '它完全由会话日志折叠而来（也正因如此才可以重放、才随会话销毁而回收）。',
          '投影只有 register / stateOf / snapshot / checkpoint / restore / hydrate，**没有写入 API**。',
          '想让情绪归零，只能改日志——那不该由一条命令来干。',
          '',
          '要清"记得的事"：`/mind reset-memory`（手边 + 本会话日记 + 跨会话库，人设与统计保留）。',
          '要连"自己是谁、相处了多久"一起归零：`/mind reset-archive`。',
          '',
          '只想划掉某一条记忆，用 `/mind forget <序号>`（那条会进遗忘名单，不再被查出来）。',
        ].join('\n')
      }

      if (raw === 'memory') {
        return [deps.remember(''), '', '（这是 `/mind remember` 的旧写法，现在两个名字都能用。）'].join('\n')
      }

      return `${USAGE}\n\n（没认出来的是：${raw}）`
    },
  }
}
