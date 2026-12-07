/**
 * 插件配置：接到 DSH 的设置表单上，再翻译成内核参数。
 *
 * ## 为什么不能"拿不到 schemastery 就算了"
 *
 * feiyu-memory 实测（社区报告 + 自己的铁证）：**`Config` 导出 undefined 时，DSH 会传一份空模板**
 * （每个字段都是 `{}`），于是所有回落默认，**用户改的任何配置都不生效**。
 * 证据是 `cordis.patch.yml` 里显式写 `config: { debugLog: true }`，传进来还是 `{}`。
 *
 * 所以这里兜一个**纯 JS 的形状等价物**：loader 只用到 `Config(dict)` 与 `Config.toString()/.dict`，
 * 手写一个最小的即可。
 *
 * ## 另一个坑
 *
 * `@deepseek-ai/schemastery` 是宿主自带的包，插件里不一定解析得到；静态 import 失败会让
 * **整个插件加载失败**。所以走 `resolveModule` 多基准试探 + 降级。
 */

import { withDefaults, type MindTunables } from 'dsh-mind-core'
import { resolveModule, type LoggerLike } from './host.js'

/** 一个配置字段的形状（降级 schema 与翻译都要用它）。 */
interface ConfigField {
  key: string
  kind: 'boolean' | 'number' | 'string'
  fallback: boolean | number | string
  description: string
  /**
   * 设置页上显示的短名（中文）。
   *
   * 为什么要单独有一栏：`key` 是给代码看的（`baselineValence`），
   * `description` 是完整解释（一句话，适合放控件下面），而设置页左侧那一列需要一个**扫一眼就懂**的名字。
   * 三样东西是三种用途，不能互相顶替——把 `key` 直接当名字摆出来，用户看的就是一列英文驼峰。
   */
  label: string
  min?: number
  max?: number
  /**
   * 进不进**设置页**（默认进）。
   *
   * 为什么要有这一栏：有些项是内核参数，不是给用户拧的旋钮——比如短期记忆条数
   * （该由对话内容自己决定）、BM25 权重、路径。把它们摆在设置页上，等于暗示"调大就能多记"，
   * 那种误导比少一个开关更贵。
   *
   * 注意它**只影响设置页**：字段仍在 `Config` 里，配置文件（`cordis.patch.yml`）照旧能写。
   */
  exposed?: boolean
  /**
   * 摆出来但**不许改**（2026-11-26）。
   *
   * 与 `exposed: false` 的区别：那是"没有这个旋钮"，这是"旋钮在那儿、灰着、拨不动"。
   * 为什么需要：有些能力**想好了位置但还没做**（比如未分组会话的记忆），
   * 把位置留出来、写清"暂时不支持"，比干脆不出现更诚实——用户看得见边界在哪，
   * 也不会以为"我没找到那个开关"。
   *
   * 这条只影响设置页：字段仍在 `Config` 里、`fallback` 照旧生效，
   * 但**不许**被改成 `fallback` 之外的值（见 `disabledBecause`）。
   */
  disabled?: boolean
}

/** 配置项全集。想加一项就加在这里，别处不用改。 */
export const CONFIG_FIELDS: readonly ConfigField[] = [
  // 2026-12-04 改名：总开关 → 总控制。用户点出来"总开关"读着像一个普通开关，
  // 而它的作用是"整页的总闸"——关掉下面全部收起。名字要说明它管的是范围，不是一个功能。
  { key: 'enabled', kind: 'boolean', fallback: true, label: '总控制', description: '关掉之后所有行为停用，下面全部收起（状态仍继续折叠）。' },
  { key: 'injectPersona', kind: 'boolean', fallback: true, label: '注入人设段', description: '把「我是谁、我怎么说话」放进系统提示词。' },
  { key: 'injectRealtime', kind: 'boolean', fallback: true, label: '注入实况段', description: '把「这一轮怎么说话」放在每次请求末尾；关掉就没有这份开销。' },
  // 2026-12-01：`allowExpose`（允许流露情绪）删了。
  // 它控制的是旧版那句情绪味道（"这条走不通""总算通了"），而整块味道已经不进提示词
  // —— 那个效果依赖"你现在烦躁"这种描述，正是被判定为无效信息、整块删掉的东西。
  // 留一个拨了没反应的开关，比没有它更让人以为"是不是我哪里没配对"。
  // 2026-11-29：`proactive`（允许主动开口）连同决策与思想的九个旋钮一起删了——
  // 主动开口的唯一依据是思想层的张力，思想层删掉之后它就没有判据了。
  // 用户要的是**先不做**这个功能，所以连"关着的开关"也不留：摆一个永远不会亮的开关，
  // 比没有它更让人以为"是不是我哪里没配对"。
  { key: 'baselineValence', kind: 'number', fallback: 0.05, min: -1, max: 1, label: '静息效价', description: '平时的心情底色：负=偏沉，正=偏亮。' },
  { key: 'baselineArousal', kind: 'number', fallback: 0.25, min: 0, max: 1, label: '静息唤醒', description: '平时偏安静还是偏紧绷。' },
  { key: 'baselineDominance', kind: 'number', fallback: 0.5, min: 0, max: 1, label: '静息支配感', description: '平时觉得事情在不在自己手里。' },
  { key: 'halfLifeMin', kind: 'number', fallback: 90, min: 1, label: '情绪半衰期', description: '一次情绪多久退掉一半（分钟）。' },
  { key: 'moodHalfLifeHours', kind: 'number', fallback: 12, min: 0.1, label: '心境半衰期', description: '整体心情多久退掉一半（小时），比单次情绪慢一个量级。' },
  { key: 'gain', kind: 'number', fallback: 1, min: 0, label: '情绪增益', description: '情绪有多容易被带起来：1 是标准，越大越容易被点着。' },
  { key: 'voiceDrift', kind: 'number', fallback: 0.2, min: 0, max: 1, label: '说话习惯漂移上限', description: '说话习惯最多能离开出厂值多远（0.2 = 上下两成）。' },
  // `traitDrift` 已删（2026-11-25）：它喂的是"自评反复出现就变成自我认知"那条路，
  // 而那条路整个删掉了（自评当证据是错的，面板也不再显示那批"候选自我认知"）。
  // 留着一个拨了没反应的旋钮，比没有更糟——用户会以为自己调出了什么。
  { key: 'kernelDrift', kind: 'number', fallback: 0.02, min: 0, max: 1, label: '内核漂移上限', description: '它自己调内核时，单次最多挪多少（一次想通不等于换个人）。' },
  { key: 'memorySummarySteps', kind: 'number', fallback: 20, min: 1, label: '总结间隔（步）', description: '每走这么多步，就提醒它回头总结一次。' },
  // 2026-11-26：记忆的两个开关。不是"要不要用这个功能"，而是记忆能力自身的边界——
  // 用户要的正是这两条：能不能记、能不能跨会话看。
  { key: 'memoryEnabled', kind: 'boolean', fallback: false, label: '开启记忆', description: '关掉就完全不记：不写入、不检索、注入里也不报数。默认关——记忆会长期保存它对你的判断，该由你决定开不开。' },
  { key: 'memoryCrossSession', kind: 'boolean', fallback: true, label: '允许跨会话读取', description: '打开后它能在别的会话的记忆里找东西（`recall_memory` 的 workspace / all 范围）。关掉就只看得到当前这一段。' },
  // 这两项是**占位**：未分组会话（不属于任何工作区的会话）的记忆还没做，
  // 所以先把位置与说法留出来，但灰着、锁死在关——不许开启，也不接任何代码逻辑。
  // 用户 2026-11-26：「未分组的几个配置先设置关闭，并且加说明暂时不支持未分组记忆」。
  { key: 'memoryUngrouped', kind: 'boolean', fallback: false, disabled: true, label: '未分组会话生成记忆', description: '不属于任何工作区的会话要不要留记忆。**暂时不支持**：这类记忆还没做，开关先关着、且不能打开。' },
  { key: 'memoryUngroupedCrossSession', kind: 'boolean', fallback: false, disabled: true, label: '未分组记忆允许跨会话读取', description: '未分组会话的记忆能不能被别的会话查到。**暂时不支持**（依赖上一条，那条还没做），开关先关着、且不能打开。' },
  { key: 'memoryLongMax', kind: 'number', fallback: 400, min: 10, label: '跨会话库上限', description: '跨会话库（全局记忆）的条数上限。', exposed: false },
  { key: 'recallLimit', kind: 'number', fallback: 5, min: 1, label: '单次取回上限', description: '它去翻一次记忆，最多拿回几条。' },
  // 2026-11-24 新增：这两条原来硬编码在代码里（`EVIDENCE_FLOOR=3` / `ACTIONS_MAX=200`），
  // 而它们都是"用户能理解、也可能会想调"的东西，摆出来比藏在源码里强。
  { key: 'characterEvidenceFloor', kind: 'number', fallback: 3, min: 1, max: 30, label: '性格证据门槛', description: '一个性格维度要见过多少次行为才算数。低于这个数就显示"证据不足"，也不进注入——一两次行为定不了性。' },
  { key: 'heavyTokens', kind: 'number', fallback: 8000, min: 100, label: '重轮 token 门槛', description: '单轮 token 超过多少算"这一轮很重"（会把唤醒推高）。' },
  // fallback 与内核的 `DEFAULT_TUNABLES` 必须一致（那边也是 800），否则设置页显示的和实际跑的对不上
  { key: 'longUserChars', kind: 'number', fallback: 800, min: 100, label: '长消息字数门槛', description: '你一条消息超过多少字，算"一次给了很多"。' },
  { key: 'personaPath', kind: 'string', fallback: '', label: '人设内核路径', description: '人设内核文件（persona.md）路径。留空则用 DSH_HOME/dsh-mind/persona.md。', exposed: false },
  { key: 'stateDir', kind: 'string', fallback: '', label: '档案目录', description: '跨会话档案目录。留空则用 DSH_HOME/dsh-mind。', exposed: false },
  // 2026-12-02：`debugLog` 从"藏起来"改成**摆出来**。它是排错时唯一该拨的旋钮，
  // 而 `/mind log` 只能看到已经写下的那些——不知道"为什么没写下"的时候，得先把它打开。
  { key: 'debugLog', kind: 'boolean', fallback: false, label: '调试日志', description: '把每一步的决策也写进日志（`/mind log` 能看到）。平时关着，排错时打开。' },
]

/**
 * 设置页的分组。
 *
 * 分组是**给人看的次序**，不是内核概念：内核那 29 项按"开关 → 情绪 → 决策 → 主动 → 变化 → 记忆 → 信号 → 杂项"
 * 排，用户才能顺着"先想它像不像个人，再想它记不记得住"读下来。
 * `configCatalog()` 会校验"每个字段恰好归一组"，漏一个或重一个都有测试盯着。
 */
export interface ConfigGroup {
  id: string
  title: string
  note: string
  keys: readonly string[]
}

export const CONFIG_GROUPS: readonly ConfigGroup[] = [
  // 2026-12-04 用户重排：**总控制独立置顶**，关掉之后下面全部收起。
  // 所以它不能和中段开关挤在一组里——它是"这一页的总闸"，
  // 而下面每一组都是"闸拉开之后才该看的东西"。
  {
    id: 'master',
    // 标题留空是**刻意的**：这一组只有一个开关，而「总控制」三个字本来就是那一行
    // 自己的标签（见 `enabled` 的 `label`）。再加一个组标题就是同一句话说两遍。
    //
    // 原来的断言「每组必须有标题」会因此挂——错的是断言：它把"分组"当成了唯一形态，
    // 而"置顶的总闸"不是分组，它是一条单独的开关。已在测试里改成"要么没有，要么非空"。
    title: '',
    note: '关掉之后所有行为停用，下面全部收起（状态仍继续折叠，只是它不说话、不记、不查）。',
    keys: ['enabled'],
  },
  {
    id: 'switch',
    title: '注入',
    note: '往提示词里放什么。两段都关掉 = 零提示词开销。',
    keys: ['injectPersona', 'injectRealtime'],
  },
  {
    id: 'persona',
    title: '自我介绍',
    note: '那段自我介绍在页面最上面（它存在档案里，不在这个配置文件里）。这一组是它演化的尺度。',
    keys: ['kernelDrift', 'characterEvidenceFloor'],
  },
  {
    id: 'memory',
    title: '记忆',
    note: '它记得的事只归写下它的那一段对话。**「开启记忆」默认是关的**——不打开它就什么都不记，也不会去查。',
    keys: ['memoryEnabled', 'memoryCrossSession', 'memorySummarySteps', 'recallLimit', 'memoryUngrouped', 'memoryUngroupedCrossSession'],
  },
  // 2026-12-04：`heavyTokens` / `longUserChars` 原本在已经删掉的「信号判定」组里，
  // 于是一直没在页面上出现过——而它们仍在用（决定"这一轮算不算重"）。
  // 现在挂到情绪组下面：它们的产出正是情绪（一次很重的输入会把唤醒推高），
  // 单独开一组"信号判定"页面会太碎。
  {
    id: 'mood',
    title: '情绪',
    note: '情绪**不进提示词**。它只决定"这一轮紧一点还是松一点"，以及长期影响人格怎么长。',
    keys: ['baselineValence', 'baselineArousal', 'baselineDominance', 'halfLifeMin', 'moodHalfLifeHours', 'gain', 'heavyTokens', 'longUserChars'],
  },
  {
    id: 'fallback',
    title: '说话习惯（只在没写过自我介绍时用）',
    note: '自我介绍一旦写了就由它说了算；这一组是"还没写"时的兜底，以及它允许漂移的幅度。',
    keys: ['voiceDrift'],
  },
  // 2026-12-04 改名：进阶 → 调试配置。用户点出来"进阶"这个词看不出是干什么的，
  // 而它下面只有 `debugLog` 一个开关——直说就是排错用的。
  {
    id: 'advanced',
    title: '调试配置',
    note: '排错时用的。路径类字段（`personaPath` / `stateDir`）留在配置文件里改，不摆到这里——拨错了很难收场。',
    keys: ['debugLog'],
  },
]

/** 设置页要用的字段元数据（可 JSON 化，直接随路由发给客户端）。 */
export interface CatalogField {
  key: string
  label: string
  kind: 'boolean' | 'number' | 'string'
  fallback: boolean | number | string
  description: string
  group: string
  min?: number
  max?: number
  /** 摆出来但不许改（灰着）。见 `ConfigField.disabled`。 */
  disabled?: boolean
}

export interface CatalogGroup {
  id: string
  title: string
  note: string
  keys: readonly string[]
}

/**
 * 字段表的**可传输**形态：客户端的设置页就是照它画的。
 *
 * 为什么让宿主把字段清单发下去、而不是客户端各写一份：
 * 两端各写一份，改一个配置项就得记得改两处，迟早对不上（那时界面显示的说明就是假话）。
 * 这里只有一处真相（`CONFIG_FIELDS` + `CONFIG_GROUPS`），客户端只管画。
 */
export function configCatalog(): { fields: CatalogField[]; groups: CatalogGroup[] } {
  // 只有 `exposed !== false` 的字段进设置页。分组里的键也要跟着筛，
  // 否则分组会列出页面上根本没有的行（点不到、还占标题）。
  const exposed = CONFIG_FIELDS.filter((field) => field.exposed !== false)
  const visible = new Set(exposed.map((field) => field.key))
  const groupOf = new Map<string, string>()
  for (const group of CONFIG_GROUPS) for (const key of group.keys) groupOf.set(key, group.id)
  const fields = exposed.map((field) => {
    const catalogField: CatalogField = {
      key: field.key,
      label: field.label,
      kind: field.kind,
      fallback: field.fallback,
      description: field.description,
      group: groupOf.get(field.key) ?? 'other',
    }
    if (field.min !== undefined) catalogField.min = field.min
    if (field.max !== undefined) catalogField.max = field.max
    if (field.disabled === true) catalogField.disabled = true
    return catalogField
  })
  const known = new Set(fields.map((field) => field.group))
  const groups: CatalogGroup[] = []
  for (const group of CONFIG_GROUPS) {
    if (!known.has(group.id)) continue
    const keys = group.keys.filter((key) => visible.has(key))
    // 一组里全是隐藏项时整组不出现：空标题比没有更让人困惑。
    if (keys.length === 0) continue
    groups.push({ id: group.id, title: group.title, note: group.note, keys })
  }
  return { fields, groups }
}

/** 按字段表补默认值（降级 schema 与 schemastery 两条路都用它兜底）。 */
function fillDefaults(fields: readonly ConfigField[], dict?: unknown): Record<string, unknown> {
  const source = dict !== null && typeof dict === 'object' ? (dict as Record<string, unknown>) : {}
  const out: Record<string, unknown> = {}
  for (const field of fields) {
    // 禁用项一律锁回 `fallback`，**不管调用方给了什么**。
    // 这是"不许开启"的唯一执行点：配置文件、设置页、各种 patch 最终都要过这里，
    // 在这一处挡住比在每一条入口各判一次可靠。改坏了也只表现为"开关拨不动"，不会崩。
    if (field.disabled === true) {
      out[field.key] = field.fallback
      continue
    }
    const value = source[field.key]
    out[field.key] = value === undefined || value === null ? field.fallback : value
  }
  return out
}

/**
 * 给一个"不像 Standard Schema 的东西"补上 `~standard.validate`。
 *
 * ⚠️ 这段是**实测出来的契约**，不是猜的。`cordis/lib/index.js:956-962`：
 *
 * ```js
 * function resolveConfig(runtime, config) {
 *   if (!runtime.Config) return config
 *   const result = runtime.Config["~standard"].validate(config)
 *   if ("then" in result) throw new TypeError("Async config validation is not supported")
 *   if (result.issues) throw new ValidationError(result.issues)
 *   else return result.value
 * }
 * ```
 *
 * 也就是说 loader **只认 `Config["~standard"].validate`**。
 * 早先的降级版只提供"可调用 + toString/dict"（那是照 feiyu 注释里写的用法做的），
 * 真实加载时报：
 *
 * ```
 * dsh: warning: 1 entry did not activate
 * mind (dsh-mind): TypeError: Cannot read properties of undefined (reading 'validate')
 * ```
 *
 * ——**整个插件不激活**。所以降级路径必须自己实现 `~standard`。
 */
function attachStandardSchema(target: unknown, validate: (value: unknown) => unknown): unknown {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return target
  const holder = target as Record<string, unknown>
  const existing = holder['~standard'] as
    | { version?: unknown; vendor?: unknown; validate?: (value: unknown) => unknown }
    | undefined

  // schemastery 自带 `~standard`——它是 `Schema.prototype` 上的**只读 getter**，
  // 自己就会做类型/范围校验**并补默认值**（实测 `validate({})` 会吐出填好默认值的对象）。
  // 所以这里**不要碰它**：曾经想"包一层再合并默认值"，对真 Schema 赋值会撞上那个只读 getter
  // 抛 `TypeError: Cannot set property ~standard of [object Object] which has only a getter`，
  // 异常被下面那层 `catch {}` 吞掉 → 降级成手写形状 → 宿主投影不出 AST →
  // 设置页里我们的配置被判成 `unsupported`，一个字段都改不了。
  // 保留原对象 = 保留它的 AST 与校验，宿主的设置页才能把配置项画成可编辑字段。
  if (typeof existing?.validate === 'function') return target

  holder['~standard'] = {
    version: 1,
    vendor: 'dsh-mind',
    validate(value: unknown) {
      try {
        return { value: validate(value) }
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
      }
    },
  }
  return target
}

/**
 * 降级 schema：可调用 + `toString/.dict`（给人看）+ **`~standard.validate`（给 loader 用）**。
 */
function plainSchema(fields: readonly ConfigField[]): unknown {
  const fill = (dict?: unknown): Record<string, unknown> => fillDefaults(fields, dict)
  const schema = fill as unknown as Record<string, unknown> & ((dict?: unknown) => Record<string, unknown>)
  schema['toString'] = () => fields.map((f) => `${f.key}: ${f.kind}`).join('\n')
  schema['dict'] = Object.fromEntries(fields.map((f) => [f.key, { type: f.kind }]))
  schema['_dshMind'] = 'plain'
  return attachStandardSchema(schema, fill)
}

/** 拿 schemastery 失败时的最后一条线索（降级时要说清为什么，不能只说"缺失"）。 */
let schemasteryError = ''

/** 宿主自带的 schemastery（拿不到就 null）。 */
const schemastery = (() => {
  const loaded = resolveModule(
    '@deepseek-ai/schemastery',
    'schemastery',
    (base, error) => {
      const code = (error as { code?: string } | undefined)?.code
      const message = error instanceof Error ? error.message : String(error)
      schemasteryError = `${base} → ${code ?? message}`
    },
    // 能用的判据就是"有 object 构造器"——不满足就换下一个基准继续找
    (candidate) => typeof (candidate as Record<string, unknown> | null | undefined)?.['object'] === 'function',
  )
  // ⚠️ 必须同时接受 **function**：schemastery 的模块导出本身是个可调用对象
  // （`typeof m === 'function'`，构造器挂在它自己的属性上：`m.object/m.string/...`）。
  // 只认 `typeof === 'object'` 会把它判成"拿不到"，然后**在没有失败记录的情况下降级**——
  // 这就是启动日志里那句"宿主没有可用的 schemastery"的真正原因。
  return loaded !== null && (typeof loaded === 'object' || typeof loaded === 'function')
    ? (loaded as Record<string, unknown>)
    : null
})()

/** 有没有用上真的 schemastery（诊断输出要如实报告）。 */
export const hasSchemastery = schemastery !== null && typeof schemastery['object'] === 'function'

/** 插件配置 schema。拿不到 schemastery 就是手写形状等价物。 */
export const Config = (() => {
  const fallback = (): unknown => plainSchema(CONFIG_FIELDS)
  if (hasSchemastery) {
    try {
      const builder = schemastery as Record<string, (...args: unknown[]) => any>
      const shape: Record<string, unknown> = {}
      for (const field of CONFIG_FIELDS) {
        // 逐个字段各自 try：一个方法名对不上，不该把整张表单搞没
        let node: unknown
        try {
          node = builder[field.kind]?.()
          const chain = node as Record<string, (...args: unknown[]) => unknown> | undefined
          if (typeof chain?.['default'] === 'function') node = chain['default'](field.fallback)
          const after = node as Record<string, (...args: unknown[]) => unknown> | undefined
          if (field.min !== undefined && typeof after?.['min'] === 'function') node = after['min'](field.min)
          const afterMin = node as Record<string, (...args: unknown[]) => unknown> | undefined
          if (field.max !== undefined && typeof afterMin?.['max'] === 'function') node = afterMin['max'](field.max)
          const afterMax = node as Record<string, (...args: unknown[]) => unknown> | undefined
          if (typeof afterMax?.['description'] === 'function') node = afterMax['description'](field.description)
          /**
           * **必须标 `volatile`，否则设置页整页存不进去（2026-12-04 查到的真因）**
           *
           * 宿主的 `settings.describe()` 里有这段判据：
           *
           * ```js
           * const form = volatileForm(schema)
           * if (form === undefined) return []        // ← 这一条被静默跳过
           * ```
           *
           * 而 `volatileForm()` 只收**带 `meta.volatile` 的字段**
           * （`@deepseek-ai/dsh-settings/lib/types/schema.ts`）。
           *
           * 我们一个字段都没标 → `describe()` 返回空数组 → 客户端认不出命名空间
           * → 页面顶部那行「设置里还没有「心念」这一条记录，这一页暂时存不进去」。
           *
           * 我一开始把它当成"这台宿主没启用 dsh-settings 服务"（`listConfigs` 里
           * 显示 `absent` 也像是佐证），但那是**另一个问题**：`absent` 只表示
           * 那条 loader entry 当前不活跃，`describe()` 依然会列它的字段。
           * 真正的门槛就是这个 `volatile` 标记。
           *
           * 语义上它也确实该标：`volatile` = "改了立刻生效，不用重挂插件"。
           * 我们所有配置项都是这个性质——它们全都在事件处理时现读。
           */
          const afterDesc = node as Record<string, (...args: unknown[]) => unknown> | undefined
          if (typeof afterDesc?.['volatile'] === 'function') node = afterDesc['volatile']()
        } catch {
          node = undefined
        }
        shape[field.key] = node
      }
      const built = builder['object']?.(shape)
      // 就算 schemastery 建出来了，只要缺 `~standard` 就补一个——loader 只认这个
      if (built !== undefined && built !== null) {
        return attachStandardSchema(built, (value) => fillDefaults(CONFIG_FIELDS, value))
      }
    } catch {
      /* 退化到手写 schema，绝不因为配置表单把插件搞挂 */
    }
  }
  return fallback()
})()

/** 传入的配置（可能是任意形状：patch 里的、空模板的、甚至 undefined）。 */
export type MindConfig = Record<string, unknown> | undefined

/**
 * 如果这个值是 schemastery 的 **volatile 引用**，取出里面的真值；否则原样返回。
 *
 * ## 为什么需要它（2026-12-04，改 `volatile` 时的连带修复）
 *
 * 字段标了 `meta.volatile` 之后，schema 校验出来的**不再是数字/布尔/字符串**，
 * 而是一个可写引用对象：
 *
 * ```js
 * { get: [Function: get], [Symbol(cosmokit.volatile.write)]: [Function] }
 * ```
 *
 * 这是宿主的机制（改一个字段不用重挂整个插件）。但对**我们自己读配置**来说
 * 它是个坑：`pick()` 只认 `typeof value === typeof fallback`，
 * 拿到对象就回落到 fallback ——**用户改的所有配置都会静默失效**，
 * 而界面上一切正常，只有行为不对。这是最难查的一类错。
 *
 * `get` 直接取值（不传参数就是读当前值）。取不到就把原值还回去，由 `pick` 走 fallback。
 */
function deref(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  const candidate = (value as { get?: unknown }).get
  if (typeof candidate !== 'function') return value
  try {
    return (candidate as () => unknown).call(value)
  } catch {
    return value
  }
}

/**
 * 把 `~standard.validate()` 的结果里那层 volatile 引用**剥掉**。
 *
 * 宿主自己的设置页会处理这层引用，但两个地方需要裸值：
 *  · 我们的 `pick()`（见上）；
 *  · 测试与 `/mind config`（它们要打出一句人话，不能打 `[Function: get]`）。
 */
export function derefConfigValues(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(derefConfigValues)
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) out[key] = derefConfigValues(deref(child))
  return out
}

function pick<T extends boolean | number | string>(raw: MindConfig, key: string, fallback: T): T {
  const value = deref(raw?.[key])
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === typeof fallback) return value as T
  if (typeof fallback === 'number' && typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? (parsed as T) : fallback
  }
  if (typeof fallback === 'boolean' && typeof value === 'string') return (value === 'true') as T
  return fallback
}

/** 读一个布尔开关。 */
export function flag(raw: MindConfig, key: string): boolean {
  const field = CONFIG_FIELDS.find((f) => f.key === key)
  // 禁用项（还没做的那几个）**永远读回 fallback**，不管调用方给了什么。
  //
  // 为什么不靠 schemastery 的校验去挡：`attachStandardSchema` 刻意不碰真 Schema 的
  // `~standard`（它那个是只读 getter，碰了设置页就整页 `unsupported`），所以校验层不是我们的。
  // 配置文件、外部 patch 都能绕过界面直接写 `true`——那时界面灰着、实际却是开的，
  // 比干脆没有这个开关糟得多。读取层是唯一绕不过去的地方。
  if (field?.disabled === true) return field.fallback as boolean
  return pick(raw, key, (field?.fallback as boolean | undefined) ?? false)
}

/** 读一个数字项。 */
export function num(raw: MindConfig, key: string): number {
  const field = CONFIG_FIELDS.find((f) => f.key === key)
  return pick(raw, key, (field?.fallback as number | undefined) ?? 0)
}

/** 读一个字符串项。 */
export function str(raw: MindConfig, key: string): string {
  const field = CONFIG_FIELDS.find((f) => f.key === key)
  return pick(raw, key, (field?.fallback as string | undefined) ?? '')
}

/**
 * 配置 → 内核参数。
 *
 * 只有"用户真的可能想调"的量会覆盖默认值，剩下的沿用 core 的默认（core 才是权威）。
 */
export function toTunables(raw: MindConfig): MindTunables {
  return withDefaults({
    baseline: {
      valence: num(raw, 'baselineValence'),
      arousal: num(raw, 'baselineArousal'),
      dominance: num(raw, 'baselineDominance'),
    },
    halfLifeMin: num(raw, 'halfLifeMin'),
    moodHalfLifeHours: num(raw, 'moodHalfLifeHours'),
    gain: num(raw, 'gain'),
    voiceDrift: num(raw, 'voiceDrift'),
    kernelDrift: num(raw, 'kernelDrift'),
    memorySummarySteps: num(raw, 'memorySummarySteps'),
    memoryLongMax: num(raw, 'memoryLongMax'),
    recallLimit: num(raw, 'recallLimit'),
    // 2026-11-24 新增的两条（原来硬编码在代码里）
    characterEvidenceFloor: num(raw, 'characterEvidenceFloor'),
    heavyTokens: num(raw, 'heavyTokens'),
    longUserChars: num(raw, 'longUserChars'),
  })
}

/**
 * 配置自检：给 `/mind config` 与启动日志用的一句话。
 *
 * 降级条数是**数出来的**，不是写死的——写死"有两处"会在条数变化时变成假话。
 */
export function describeConfig(raw: MindConfig, logger?: LoggerLike): string {
  const degraded: string[] = []
  if (!hasSchemastery) {
    degraded.push(
      `宿主没有可用的 schemastery（设置表单用降级形状，配置仍会生效${schemasteryError === '' ? '' : `；最后失败：${schemasteryError}`}）`,
    )
  }
  if (!logger) degraded.push('logger 未接入（headless 下正常，日志仍会落到 stateDir/log/mind.log）')
  const enabled = flag(raw, 'enabled')
  if (degraded.length === 0) return `配置正常（enabled=${enabled}）`
  return `配置可用，${degraded.length} 处降级：${degraded.map((item, index) => `${index + 1}. ${item}`).join('；')}（enabled=${enabled}）`
}
