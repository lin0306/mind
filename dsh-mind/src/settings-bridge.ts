/**
 * 设置页的宿主半边：把"心念"的配置接到 DSH 的设置服务上，再开一条受围栏的路由给客户端读写。
 *
 * ## 为什么要有这一层
 *
 * 光导出 `Config` 只够让宿主画出**它自己的**那张自动表单；用户要的是在 **DSH 设置面板**里
 * 有一页自己的界面（左侧导航里点得进去）。平台给的路是两条：
 *
 * 1. **宿主侧**：从 `settings` 服务拿到本插件这个 **profile entry** 的配置（值与版本号），
 *    再注册一条路由让客户端能读能写；
 * 2. **客户端侧**：`ctx.slots.inject('settings.section', …)` 注册一页（见 `client/src/index.ts`）。
 *
 * 这一层只做第 1 条。契约是照 `dsh-better-sidebar` 的实测实现抄的（本机
 * `~/.dsh/profiles/desktop/node_modules/dsh-better-sidebar/src/index.ts:1311/1334-1426`）：
 *
 * - 命名空间 = **loader entry 的 id**（不是包名，也不是 `Config` 的名字）；
 * - 读：`settings.describe({ redactSecrets: true })` → 找到 `ns` 那一条的 `{ value, revision }`；
 * - 写：`await settings.update(ns, patch, expectedRevision)`（版本对不上会抛冲突错）；
 * - 围栏：0.3.0 起用 `ctx.connection.admit(req)`（`{ rejection }` 即拒绝）；0.2.x 用
 *   `ctx.connection.requestRejection(req) === undefined`。两种都认（见 `fenceWith`）。
 *
 * ## 三条自己定的规矩（写进注释，免得以后被"简化"掉）
 *
 * 1. **拿不到就不假装。** 没有 `settings` 服务时，`settings.get` 会如实带上 `available: false`
 *    与一句中文原因；客户端拿它显示实话，而不是回落成一份"看起来正常的默认值"。
 * 2. **不吞错。** 冲突映射 409、参数错映射 400、服务缺失映射 503，原始 `message` 原样带出去。
 * 3. **宁可不开门，也不开没人把守的门。** 拿不到 `connection` 时整条路由不注册：
 *    它是一条**写入口**（能改配置），围栏缺失就意味着任何碰到这个端口的进程都能改。
 */

import { configCatalog } from './config.js'
import { service, warn, type MindContext } from './host.js'
// 2026-12-04：诊断信息也要落**插件自己的**日志文件。
// 宿主 logger 在这台机器上并不落盘，只靠它等于没有证据。
import { logger } from './log.js'

/**
 * 本包在 loader 里可能出现的名字。
 *
 * ## 为什么是复数（2026-12-02 真机抓到的 bug）
 *
 * 原来只写了一个 `'dsh-mind'`，而 `ownEntryId` 用**严格相等**去比。
 * 真机上 `Config/listConfigs` 报的那一条是：
 *
 * ```
 * { id: "include:mind", patchId: "mind", name: "@lin0306/dsh-mind" }
 * ```
 *
 * 名字是**包的真名**（`@lin0306/dsh-mind`），不是 profile 里 `link:` 的目录名（`dsh-mind`）。
 * 于是 `name !== 'dsh-mind'` 把所有条目都跳过了，`ownEntryId` 永远返回 undefined。
 *
 * 后果不是"设置页不可用"，而是**设置页存不进去**——页面顶部那行
 * 「设置里还没有「心念」这一条记录」就是它。用户改任何一项都白改。
 *
 * 教训：**entry 的 name 取决于怎么装的**（包名 / link 名的两种写法都见过），
 * 任何按名字对 entry 的地方都必须两种都认。
 */
export const MIND_PACKAGE_NAMES = ['dsh-mind', '@lin0306/dsh-mind'] as const

/** 旧名字，保留给外部引用（等价于 `MIND_PACKAGE_NAMES[0]`）。 */
export const MIND_PACKAGE_NAME = MIND_PACKAGE_NAMES[0]

/** 路由前缀：客户端把 `<前缀>/settings.get` 与 `<前缀>/settings.update` POST 过来。 */
export const SETTINGS_ROUTE_PREFIX = '/dsh-mind/api'

/** 请求体上限：设置页只发几十个字段，给到 256 KiB 已经很宽松。 */
const MAX_BODY_BYTES = 256 * 1024

/**
 * "这台宿主没有提供设置服务"的**唯一说法**。
 *
 * 单独拎成常量，是因为它会出现在三个地方（未接通、注入后确认缺失、路由 503），
 * 三处各写一遍迟早会漂成三句不同的话，用户看到的就成了三种毛病。
 */
export const MISSING_SETTINGS_REASON = '这台宿主没有提供设置服务，只能用配置文件改。'

/* ───────────────────────── 命名空间来源 ───────────────────────── */

/** loader 条目里我们用到的最小形状。 */
interface LoaderEntryLike {
  options?: { name?: unknown; id?: unknown }
  disabled?: unknown
  fiber?: unknown
  /** 父条目（`entries()` 用它判"这条是不是挂在 include 树下"）。 */
  parent?: {
    tree?: { ctx?: { fiber?: { entry?: { id?: unknown } } } }
  }
}

interface LoaderLike {
  entries?: () => Iterable<LoaderEntryLike>
}

/**
 * 取本插件在组合里的 **entry id**——它就是设置服务的命名空间。
 *
 * 为什么要遍历、不能写死：`id` 由**挂载点**决定（本仓库的 `cordis.patch.yml` 写的是 `id: mind`，
 * 但别的组合可以挂成别的 id，比如被聚合包内联时）。写死一个值，在别人的组合里就会读到空。
 * 取法照 better-sidebar：优先 `entry.fiber === ctx.fiber`（那就是"我"这一条），
 * 否则拿第一个未禁用的同包名条目兜底；整段 try/catch，取不到返回 undefined（由上层如实说明）。
 */
export function ownEntryId(ctx: MindContext): string | undefined {
  try {
    const loader = loaderOf(ctx)
    if (loader === undefined || typeof loader.entries !== 'function') return undefined
    const fiber = (ctx as { fiber?: unknown }).fiber
    /**
     * 候选分三档，**按可信度从高到低**取第一个命中的。
     *
     * ## 2026-12-05 真机抓到的 bug：两个 entry 同名
     *
     * 诊断日志打出了这个：
     *
     * ```
     * [{ id: "mkt-mind", parentId: "include:dsh-market", hasConfig: false }
     *  { id: "mind",     parentId: "include",            hasConfig: true  }]
     * ```
     *
     * `dsh-market`（插件市场）里也有一条指向本包的 entry，而它**先被遍历到**，
     * 于是旧的"第一个未禁用的就是 fallback"规则选了 `mkt-mind`——
     * 那条根本没有 Config（`hasConfig: false`），设置页当然认不出来。
     *
     * 真正的我们那条是 `mind`：父条目是 `include`，且 `fiber.runtime.Config` 有 `toJSON`。
     *
     * 所以判据换成：**谁身上真有本包的 Config schema，谁就是"我们"**。
     */
    let byConfig: string | undefined
    let byId: string | undefined
    let fallback: string | undefined
    for (const entry of loader.entries()) {
      const name = entry?.options?.name
      const id = entry?.options?.id
      // 两种名字都认（包名 / link 目录名），见 `MIND_PACKAGE_NAMES` 的说明。
      if (typeof name !== 'string' || !MIND_PACKAGE_NAMES.includes(name as (typeof MIND_PACKAGE_NAMES)[number])) continue
      if (typeof id !== 'string' || id === '') continue
      // ① 同一个 fiber = 就是我们自己（最可靠）
      if (fiber !== undefined && entry.fiber === fiber) return id
      // ② 身上带着本包的 Config schema = 真在跑的那一条
      const runtime = (entry.fiber as { runtime?: { Config?: { toJSON?: unknown } } } | undefined)?.runtime
      if (byConfig === undefined && typeof runtime?.Config?.toJSON === 'function') byConfig = id
      // ③ 父条目是 `include`（顶层组合里的那一条，不是某个聚合包内联的副本）
      if (byId === undefined && entry.parent?.tree?.ctx?.fiber?.entry?.id === 'include') byId = id
      if (entry.disabled !== true && fallback === undefined) fallback = id
    }
    return byConfig ?? byId ?? fallback
  } catch {
    return undefined
  }
}

/**
 * 拿 loader 服务。
 *
 * 先读属性、再问 `ctx.get`：cordis 的 `ctx.loader` 是个常驻属性，
 * 而 `get('loader')` 在不同部署里未必挂得上（这一层只做"两条路都试一下"）。
 */
function loaderOf(ctx: MindContext): LoaderLike | undefined {
  const loader = serviceVia<LoaderLike>(ctx, 'loader')
  return loader !== undefined && typeof loader.entries === 'function' ? loader : undefined
}

/**
 * 拿一个服务：先 `ctx.get(name)`，再退到直接读属性。
 *
 * 两条都试是有原因的：cordis 的注入回调里，服务**也可以**当属性直接读
 * （better-sidebar 就是 `sctx.settings.describe(...)`），而 `ctx.get(name)` 是另一条路。
 * 只认一条的话，换一个宿主版本就可能整个功能静默失效——"设置页永远是空的"，
 * 而且不报任何错。多试一次的成本是一次属性读取。
 */
export function serviceVia<T>(ctx: MindContext, name: string): T | undefined {
  const viaGet = service<T>(ctx, name)
  if (viaGet !== undefined && viaGet !== null) return viaGet
  const direct = ctx[name]
  return direct === undefined || direct === null ? undefined : (direct as T)
}

/* ───────────────────────── 设置服务 ───────────────────────── */

interface SettingsDescriptorLike {
  ns?: unknown
  value?: unknown
  revision?: unknown
  schema?: unknown
  /**
   * 宿主给这一条自动画不画表单（`SettingsDescriptor.autoGenerate`）。
   *
   * 我们**没有**调 `settings.configure({ auto: false })`（那段注释里写着为什么不能调），
   * 所以它正常应当是 `true`。留这个字段是为了诊断：如果真有哪次变成 false，
   * 那就是这一页存不进去的直接原因。
   */
  autoGenerate?: unknown
}

/**
 * 只在我们的字段表里出现的键：名字对不上时，用它认出"我们这一条"。
 *
 * 为什么需要这个兜底：命名空间是 profile 里那条 Loader entry 的 id，而 id 由**挂载方式**决定。
 * 实测本机：`Config/listConfigs` 报的 id 是 `include:mind`（而 `cordis.patch.yml` 里写的 patch id
 * 才是 `mind`）。`describe()` 里的 `ns` 到底是哪一个，不该靠猜——猜错的代价是**整页读不到值**。
 * 所以先用 id 的几种写法对名字，对不上就用"这份 schema 里有只有我们才有的键"做指纹。
 */
/**
 * 键名指纹：只用**现存**的、且只有我们会有的键。
 *
 * ## 2026-12-02 修掉一个自己埋的雷
 *
 * 这里原来有 `proactive` —— 那个配置项 2026-11-29 跟着"主动开口"一起删了。
 * 指纹要求"至少命中 2 个"，含有已删键的列表不会**立刻**失效，但它把余量吃掉了：
 * 一旦别的键也改了名，指纹就再也命中不了，而失败的样子是**静默的**
 * （设置页顶部出现"存不进去"，但日志里只有一句 warn）。
 *
 * 纪律：**删配置项时，要顺手搜一遍这种"键名清单"**——它们不在 `CONFIG_FIELDS` 里，
 * 编译器不会提醒。
 */
const NAMESPACE_PROBE_KEYS = ['memorySummarySteps', 'injectRealtime', 'baselineValence', 'voiceDrift', 'memoryEnabled']

/**
 * 本插件在设置里的命名空间的候选写法。
 *
 * 为什么有固定别名：命名空间**由挂载方式决定**，真机上见过三种写法——
 * `Config/listConfigs` 报的 entry id（本机是 `include:mind`）、包/条目的名字（`dsh-mind`）、
 * 以及 `cordis.patch.yml` 里的 patch id（`mind`）。它们都是**我们自己的名字**，不是瞎猜；
 * 真正的把关在 `resolveSettingsNamespace`（唯一命中，或键名指纹；都不成立就认输）。
 */
export function entryIdCandidates(id: string | undefined): string[] {
  const out = new Set<string>(['dsh-mind', 'include:dsh-mind', 'mind', 'include:mind'])
  if (id !== undefined) {
    const trimmed = id.trim()
    if (trimmed !== '') {
      const bare = trimmed.replace(/^include:/, '')
      out.add(trimmed)
      out.add(bare)
      out.add(`include:${bare}`)
    }
  }
  return [...out]
}

function describeList(settings: SettingsServiceLike): SettingsDescriptorLike[] {
  let list: unknown
  try {
    list = settings.describe?.({ redactSecrets: true })
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  return list.filter((entry): entry is SettingsDescriptorLike => entry !== null && typeof entry === 'object')
}

/** 这份描述里有没有只有我们才有的键（键名出现在 schema 或值里都算）。 */
function looksLikeOurs(entry: SettingsDescriptorLike): boolean {
  return probeHitCount(entry) >= 2
}

/**
 * 这份描述命中几个"只有我们才有的键"。
 *
 * 判定用 `>= 2`（见 `looksLikeOurs`），这个函数单独拿出来是为了**诊断**：
 * 认不出命名空间时，"有条目命中 1 个" 和 "一个都没有" 是两个完全不同的结论
 * （前者是 ns 候选表该补，后者是我们的 Config 压根没被投影成表单）。
 */
function probeHitCount(entry: SettingsDescriptorLike): number {
  let text: string
  try {
    text = JSON.stringify(entry.schema ?? entry.value ?? {})
  } catch {
    return 0
  }
  let hits = 0
  for (const key of NAMESPACE_PROBE_KEYS) if (text.includes(key)) hits += 1
  return hits
}

/** 描述表里有几条命中过我们的键（诊断用）。 */
function probeHitCountAmong(descriptors: readonly SettingsDescriptorLike[]): number {
  return descriptors.filter((entry) => probeHitCount(entry) > 0).length
}

/**
 * 在设置服务的描述表里认出"我们这一条"：先用 entry id 的几种写法对名字，再用键名指纹兜底。
 * 两个都认不出就返回 undefined——由上层如实说"存不进去"，不猜、不假装。
 */
export function resolveSettingsNamespace(
  settings: SettingsServiceLike,
  hint: string | undefined,
): { ns: string; via: 'id' | 'fingerprint' } | undefined {
  const descriptors = describeList(settings)
  const candidates = entryIdCandidates(hint)
  const byId = descriptors.find((entry) => typeof entry.ns === 'string' && candidates.includes(entry.ns))
  if (byId !== undefined && typeof byId.ns === 'string') return { ns: byId.ns, via: 'id' }
  // 名字都没对上：如果描述表里**只有一个**命名空间的名字里带我们的包名或 patch id，那就是它。
  // 要求"只有一个"是因为这条规则比前一条松——松的规则必须更保守，宁可认输也不能认错。
  const aliased = descriptors.filter((entry) => typeof entry.ns === 'string' && /dsh-mind|(^|[._-])mind([._-]|$)/.test(entry.ns))
  if (aliased.length === 1 && typeof aliased[0]?.ns === 'string') return { ns: aliased[0].ns, via: 'id' }
  const byFingerprint = descriptors.find((entry) => typeof entry.ns === 'string' && looksLikeOurs(entry))
  if (byFingerprint !== undefined && typeof byFingerprint.ns === 'string') return { ns: byFingerprint.ns, via: 'fingerprint' }
  return undefined
}

/** 设置服务的最小形状（只声明我们用到的三个方法）。 */
export interface SettingsServiceLike {
  describe?: (options?: { redactSecrets?: boolean }) => unknown
  update?: (ns: string, patch: Record<string, unknown>, expectedRevision?: unknown) => unknown
  /**
   * "先把所有 live 字段重置，再套上这一份"——**恢复默认值只能走它**。
   *
   * `update` 是合并语义，传空对象等于什么都没做；要"回到出厂"必须让宿主自己
   * 先把 live 字段清掉。这是 2026-12-04 加"重置全部配置"时才注意到的区别。
   */
  replace?: (ns: string, section: Record<string, unknown>, expectedRevision?: unknown) => unknown
  configure?: (options: { auto: boolean }, fiber: unknown) => unknown
}

export interface SettingsView {
  /** 认出来的命名空间。没认出来时是空串，`found` 是 false。 */
  ns: string
  value: unknown
  revision: unknown
  /** 设置服务里到底有没有"我们这一条"。false 时页面如实说存不进去，不假装成功。 */
  found: boolean
}

/**
 * 一个命名空间的读写面。
 *
 * **命名空间每次现认**（`resolveSettingsNamespace`），不缓存：缓存下来的名字一旦不对，
 * 整页就永久读不到值（本机真发生过——名字猜成了 patch id `mind`，而宿主用的是 entry id）；
 * 重新解析一次的成本可以忽略。
 */
export interface SettingsFace {
  get: () => SettingsView
  update: (patch: Record<string, unknown>, expectedRevision: unknown) => Promise<SettingsView>
  /** 恢复出厂值。`section` 传空对象即可（见实现里的说明）。 */
  reset: (expectedRevision: unknown) => Promise<SettingsView>
}

/** 桥的当前状态：`face` 有就是接通了；没有时 `reason` 是一句给用户看的中文实话。 */
export interface SettingsBridgeState {
  face?: SettingsFace
  reason: string
}

/**
 * 设置页上那两个"危险按钮"要干的事（由适配层提供）。
 *
 * ## 为什么它们是两条独立的路由，而不是一个 `settings.update` 的补丁
 *
 * 「重置全部配置」和「清空所有记忆」都**不是在改配置项**：
 *  · 重置配置 = 把所有 live 字段回到默认值（要 `replace` 而不是 `update`：
 *    `update` 只是合并，传空对象等于什么都不做）；
 *  · 清空记忆 = 动档案与各会话的记忆文件，跟 profile 的 Config 毫无关系。
 *
 * 塞进 `settings.update` 的后果是先把两件事都说成"改一个字段"，
 * 用户就分不清"我改的这一项"和"把一切都抹掉"哪个真的发生了。
 */
export interface SettingsActionsLike {
  /** 把所有配置项恢复出厂值（**不动记忆**）。失败要抛，由路由翻成错误信封。 */
  resetConfig: () => Promise<void>
  /** 清空所有记忆（**不动配置、不动自我介绍**）。返回一句给用户看的结果。 */
  clearMemory: () => Promise<string>
  /**
   * 日志文件夹的绝对路径（2026-12-04）。
   *
   * 只有宿主知道它在哪（`<stateDir>/log`），所以必须由它给。
   * 客户端拿到它会**显示出来**——用户得能看见"日志到底写到哪儿了"，
   * 而不是只知道"有个调试开关"。
   *
   * **只显示，不打开**：曾经有过一个"打开文件夹"的路由，删了。
   * 插件跑在宿主的 Node 进程里，拉起资源管理器要穿过 Electron 的进程模型与沙箱，
   * 实测 `spawn('explorer', [dir])` 会**静默什么都不做**。一条"能不能打开窗口"
   * 取决于部署形态的功能不该留在插件里——路径可选中复制，用户自己粘贴更可靠。
   */
  logDir: () => string
}

/**
 * 把设置服务包成一个读写面。
 *
 * 值永远是**从设置服务现读的**（`viewOf`），不在插件里存第二份：
 * 存一份就成了"两个真相"，用户在外面改了、面板里还显示旧的。
 */
export function makeSettingsFace(settings: SettingsServiceLike, hint: string | undefined): SettingsFace {
  const viewOf = (): SettingsView => {
    const match = resolveSettingsNamespace(settings, hint)
    if (match === undefined) return { ns: '', value: undefined, revision: undefined, found: false }
    const entry = describeList(settings).find((candidate) => candidate.ns === match.ns)
    return { ns: match.ns, value: entry?.value, revision: entry?.revision, found: entry !== undefined }
  }
  return {
    get: viewOf,
    update: async (patch, expectedRevision) => {
      const update = settings.update
      if (typeof update !== 'function') throw new Error('设置服务没有 update 方法')
      const match = resolveSettingsNamespace(settings, hint)
      // 认不出来是"设置服务里没有这一条"，属于**环境没到位**，不是用户填错了参数：
      // 用 503 而不是 400，免得把"这一页暂时存不进去"说成"你的改动有问题"。
      if (match === undefined) throw new RouteFailure('settings-unavailable', '设置里找不到「心念」这一条记录，暂时存不进去。', 503)
      if (expectedRevision === undefined) await update.call(settings, match.ns, patch)
      else await update.call(settings, match.ns, patch, expectedRevision)
      return viewOf()
    },
    /**
     * 把这一条的所有 live 字段恢复出厂值。
     *
     * `section` 传**空对象**：`replace` 的语义是"先重置所有 live 字段，再套上这一份"，
     * 所以空对象正好等于"全部回到默认"。传一份"默认值"反而会错——
     * 那需要另存一张默认值表，而它必然和 `CONFIG_FIELDS.fallback` 分叉。
     */
    reset: async (expectedRevision) => {
      const replace = settings.replace
      if (typeof replace !== 'function') {
        throw new RouteFailure('settings-unavailable', '这台宿主的设置服务不支持重置（没有 replace）。', 503)
      }
      const match = resolveSettingsNamespace(settings, hint)
      if (match === undefined) throw new RouteFailure('settings-unavailable', '设置里找不到「心念」这一条记录，暂时存不进去。', 503)
      if (expectedRevision === undefined) await replace.call(settings, match.ns, {})
      else await replace.call(settings, match.ns, {}, expectedRevision)
      return viewOf()
    },
  }
}

/**
 * 这是不是一个"版本冲突"。
 *
 * 为什么按名字判、不 `instanceof SettingsConflictError`：那个类在 `@deepseek-ai/dsh-settings` 里，
 * 而该包**不在** profile 的 node_modules 里（只在 DSH 自己的安装目录 / asar 内），
 * 静态 import 解析不到会让整个插件加载失败——这一层的头号禁忌。
 * 所以按名字与 code 认；认不出来时走 400 而不是 409，**不会把冲突伪装成成功**。
 */
export function isSettingsConflict(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const holder = error as { name?: unknown; code?: unknown; constructor?: { name?: unknown } }
  const names = [holder.name, holder.constructor?.name].filter((name): name is string => typeof name === 'string')
  if (names.includes('SettingsConflictError')) return true
  const code = typeof holder.code === 'string' ? holder.code.toLowerCase() : ''
  return code === 'settings-conflict' || code === 'conflict' || code === 'revision-conflict'
}

/* ───────────────────────── 路由 ───────────────────────── */

/** 一条路由失败：带 HTTP 状态码，交给 `handleSettingsRequest` 写出去。 */
export class RouteFailure extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'RouteFailure'
    this.code = code
    this.status = status
  }
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message
  return String(error)
}

/**
 * 人格文档的读写面（由适配层提供，因为档案在它那边）。
 *
 * ## 为什么人格不走 `settings.update`
 *
 * 设置服务管的是 **profile 里的 Config**（`cordis.patch.yml`）；而人格文档存在
 * `$DSH_HOME/dsh-mind/global/persona.jsonl.zst` 里——它是**档案**，不是配置。
 * 两者生命周期完全不同：配置改了就生效且永远不变，人格会随经历演化。
 *
 * 硬塞进 `settings.update` 的后果是：人格会跟着 Config 一起被"恢复默认"，
 * 而那是它最不该丢的东西。
 */
export interface PersonaBridgeLike {
  /** 读当前自我介绍与四类说明。 */
  get(): {
    selfIntro: {
      name: string
      identity: string
      relationship: string
      origin: string
      appearance: string
      at: number
      source: 'self' | 'generated' | 'user'
      evidence: string[]
    } | null
    categoryNotes: {
      emotion: string
      mood: string
      character: string
      voice: string
    }
    profileAt: number
  }
  /**
   * 用用户给的固定字段覆盖自我介绍（来源标 `user`）。名字/身份/关系等一起传。
   *
   * `ok: false` 表示**写盘失败**——那时页面必须如实说，不能假装存住了。
   */
  update(fields: {
    name: string
    identity: string
    relationship: string
    origin: string
    appearance: string
  }): { ok: boolean; reason?: string }
}

/**
 * 人格的数据部分（不含字段目录）。
 *
 * `settings.get` 与 `persona.*` 都带它：设置页一进来就要同时知道"配置是什么"和"人格是什么"，
 * 分两次请求会出现"配置是新的、人格是旧的"的中间态。
 */
function personaData(persona: PersonaBridgeLike | undefined): Record<string, unknown> {
  const profile = persona?.get()
  const intro = profile?.selfIntro ?? null
  const notes = profile?.categoryNotes ?? { emotion: '', mood: '', character: '', voice: '' }
  return {
    empty:
      intro === null &&
      notes.emotion === '' &&
      notes.mood === '' &&
      notes.character === '' &&
      notes.voice === '',
    selfIntro: intro,
    categoryNotes: notes,
    profileAt: profile?.profileAt ?? 0,
  }
}

/**
 * 日志目录。拿不到就给空串（客户端据此不画那一行）。
 *
 * 为什么不让它抛：这条信息只是**附带说明**，日志目录拿不到不该让整个快照失败——
 * 那会把"设置页能用、只是看不到日志路径"变成"设置页打不开"。
 */
function logDirOf(actions: SettingsActionsLike | undefined): string {
  if (actions === undefined) return ''
  try {
    const dir = actions.logDir()
    return typeof dir === 'string' ? dir : ''
  } catch {
    return ''
  }
}

/**
 * 人格快照。
 *
 * 与 `settings.get` 的信封**同构**（`available` / `fields` / `groups` / `reason` 都在），
 * 客户端因此可以复用同一个调用函数和同一套错误处理——多一条并行的读路径，
 * 就多一处"只改了一半"的地方。
 */
function personaSnapshotOf(
  persona: PersonaBridgeLike | undefined,
  actions?: SettingsActionsLike,
): Record<string, unknown> {
  const catalog = configCatalog()
  return {
    available: persona !== undefined,
    namespace: undefined,
    namespaceFound: persona !== undefined,
    value: undefined,
    revision: undefined,
    reason: persona === undefined ? '人格读写没接上（适配层没提供）。' : undefined,
    fields: catalog.fields,
    groups: catalog.groups,
    persona: personaData(persona),
    logDir: logDirOf(actions),
  }
}

/**
 * 路由的方法表。
 *
 * 两个方法返回的都是**同一形状**的快照（含字段清单），这样客户端一次请求就能把整页画出来，
 * 不用先问字段、再问值（两次往返之间还会出现"字段是新的、值是旧的"的中间态）。
 */
export function createSettingsApi(
  bridge: () => SettingsBridgeState,
  persona?: PersonaBridgeLike,
  actions?: SettingsActionsLike,
): Record<string, (payload: unknown) => unknown> {
  const snapshotOf = (view: SettingsView | undefined, state: SettingsBridgeState): Record<string, unknown> => {
    const catalog = configCatalog()
    if (view === undefined) {
      return {
        available: false,
        namespace: undefined,
        namespaceFound: false,
        value: undefined,
        revision: undefined,
        reason: state.reason,
        fields: catalog.fields,
        groups: catalog.groups,
        persona: personaData(persona),
        logDir: logDirOf(actions),
      }
    }
    return {
      available: true,
      namespace: view.ns === '' ? undefined : view.ns,
      namespaceFound: view.found,
      value: view.value,
      revision: view.revision,
      // 服务在、却认不出"我们这一条"：不是"没提供设置服务"，而是"这一页还没落进当前 profile"。
      // 两句话不一样，不能混成一句（混了会让人以为要写配置文件，其实只是没落进这个 profile）。
      // 注意：**不印命名空间名字**——那个名字是实现细节，对用户没有意义，印错了还更糟。
      reason: view.found ? undefined : '设置里还没有「心念」这一条记录，这一页暂时存不进去。',
      fields: catalog.fields,
      groups: catalog.groups,
      persona: personaData(persona),
      logDir: logDirOf(actions),
    }
  }

  return {
    'settings.get': () => {
      const state = bridge()
      return snapshotOf(state.face?.get(), state)
    },

    /**
     * 读人格文档。
     *
     * 返回形状与 `settings.get` **同构**（都是"快照"），所以客户端复用同一个调用函数与同一个信封：
     * 少一条并行的读路径，就少一处"只改了一半"的地方。
     */
    'persona.get': () => personaSnapshotOf(persona, actions),

    /**
     * 用用户给的固定字段覆盖自我介绍。
     *
     * 来源会变成 `user`——但那**不是锁**（2026-12-02 起 `source` 没有任何拦截力）。
     * 它只是让面板能如实显示"这份现在是你定的"。
     */
    'persona.update': (payload) => {
      if (persona === undefined) {
        throw new RouteFailure('persona-unavailable', '人格读写没接上（适配层没提供）。', 503)
      }
      const record = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : {}
      const fieldsRaw = record['fields']
      if (fieldsRaw === null || typeof fieldsRaw !== 'object' || Array.isArray(fieldsRaw)) {
        throw new RouteFailure('bad-request', 'fields 必须是对象。', 400)
      }
      const f = fieldsRaw as Record<string, unknown>
      const fields = {
        name: typeof f['name'] === 'string' ? f['name'] : '',
        identity: typeof f['identity'] === 'string' ? f['identity'] : '',
        relationship: typeof f['relationship'] === 'string' ? f['relationship'] : '',
        origin: typeof f['origin'] === 'string' ? f['origin'] : '',
        appearance: typeof f['appearance'] === 'string' ? f['appearance'] : '',
      }
      const result = persona.update(fields)
      if (!result.ok) {
        throw new RouteFailure('persona-rejected', result.reason ?? '写档案失败，什么都没改。', 400)
      }
      return personaSnapshotOf(persona, actions)
    },

    'settings.update': async (payload) => {
      const state = bridge()
      const face = state.face
      if (face === undefined) {
        throw new RouteFailure('settings-unavailable', state.reason, 503)
      }
      const record = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : {}
      const patch = record['patch']
      if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new RouteFailure('bad-request', 'patch 必须是一个普通对象。', 400)
      }
      // 版本号只接受数字或非空字符串：宿主给什么，客户端就原样带回来。
      // 别的形状（对象/布尔/空串）当"没带"，**不猜**——猜错的版本号会让宿主拒掉一次合法保存。
      const raw = record['expectedRevision']
      const expected = typeof raw === 'number' || (typeof raw === 'string' && raw !== '') ? raw : undefined
      try {
        const view = await face.update(patch as Record<string, unknown>, expected)
        return snapshotOf(view, state)
      } catch (error) {
        // 不吞错：原始 message 带出去，状态码按性质分。
        // 下层已经分好类的失败（比如"认不出命名空间"就是 503）原样放行——
        // 重新包一层只会把"环境没到位"改写成"你的参数不对"，那是把话说错。
        if (error instanceof RouteFailure) throw error
        if (isSettingsConflict(error)) throw new RouteFailure('settings-conflict', messageOf(error), 409)
        throw new RouteFailure('settings-rejected', messageOf(error), 400)
      }
    },

    /**
     * 把所有配置恢复出厂值，**不动记忆**。
     *
     * 为什么用 `replace` 而不是 `update`：`update` 是合并，传空对象等于什么都没做；
     * 要"回到默认"只能把完整的一份表单值交回去。每个字段的 `fallback` 就是出厂值，
     * 所以这里从字段目录现算一份，不另存一张默认值表（第二份真相必然分叉）。
     */
    'settings.reset': async () => {
      const state = bridge()
      const face = state.face
      if (face === undefined) throw new RouteFailure('settings-unavailable', state.reason, 503)
      if (actions === undefined) {
        throw new RouteFailure('settings-unavailable', '重置没接上（适配层没提供）。', 503)
      }
      await actions.resetConfig()
      return snapshotOf(face.get(), state)
    },

    /**
     * 清空所有记忆，**不动配置、不动自我介绍**。
     *
     * 返回里带一句结果（清了多少条），让页面能如实说到底发生了什么——
     * 只说"已清空"而不说清了多少，用户没法判断是本来就没有还是真的清了。
     */
    'memory.clear': async () => {
      if (actions === undefined) {
        throw new RouteFailure('settings-unavailable', '清空记忆没接上（适配层没提供）。', 503)
      }
      try {
        const note = await actions.clearMemory()
        const state = bridge()
        return { ...snapshotOf(state.face?.get(), state), cleared: note }
      } catch (error) {
        if (error instanceof RouteFailure) throw error
        throw new RouteFailure('memory-rejected', messageOf(error), 400)
      }
    },
    // `log.open`（打开日志文件夹）已删（2026-12-04 用户决定）：
    // 插件跑在宿主 Node 进程里，拉起资源管理器要穿过 Electron 的进程模型与沙箱，
    // 实测 spawn 会静默什么都不做。路径照旧显示（`logDir`），可选中复制。
  }
}

/** 请求与响应的最小形状（够真机的 `IncomingMessage` / `ServerResponse` 用，也够测试里的假对象用）。 */
export interface HttpRequestLike {
  method?: string
  url?: string
  [Symbol.asyncIterator]?: () => AsyncIterator<unknown>
}

export interface HttpResponseLike {
  writeHead?: (status: number, headers: Record<string, string>) => unknown
  end?: (body?: string) => unknown
}

export interface SettingsRouteDeps {
  api: Record<string, (payload: unknown) => unknown>
  /** 围栏：**只对可信连接**放行。返回 false 一律 403。 */
  fence: (req: unknown) => boolean
}

/** 从 URL 里取方法名；不是我们的前缀、或者多带了一段路径，都返回 undefined（调用方回 404）。 */
export function methodOfPath(url: unknown, prefix: string = SETTINGS_ROUTE_PREFIX): string | undefined {
  const raw = typeof url === 'string' && url !== '' ? url : '/'
  let pathname: string
  try {
    pathname = new URL(raw, 'http://dsh.internal').pathname
  } catch {
    return undefined
  }
  if (!pathname.startsWith(`${prefix}/`)) return undefined
  const rest = pathname.slice(prefix.length + 1)
  if (rest === '' || rest.includes('/')) return undefined
  try {
    return decodeURIComponent(rest)
  } catch {
    return undefined
  }
}

/** 读请求体；空体当空对象。超过上限直接失败，不默默截断（截断出来的 JSON 会变成另一条错误信息）。 */
async function readJsonBody(req: unknown): Promise<unknown> {
  const source = req as { [Symbol.asyncIterator]?: () => AsyncIterator<unknown> }
  if (typeof source[Symbol.asyncIterator] !== 'function') return null
  const chunks: string[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<unknown>) {
    const text = typeof chunk === 'string' ? chunk : String(chunk)
    size += text.length
    if (size > MAX_BODY_BYTES) throw new RouteFailure('bad-request', '请求体过大。', 413)
    chunks.push(text)
  }
  const body = chunks.join('')
  if (body.trim() === '') return null
  try {
    return JSON.parse(body)
  } catch {
    throw new RouteFailure('bad-request', '请求体不是合法的 JSON。', 400)
  }
}

/**
 * 处理一次设置路由请求。
 *
 * 响应信封与 better-sidebar 一致（客户端只认这一种形状）：
 * 成功 `{ ok: true, value }`，失败 `{ ok: false, error: { code, message } }`。
 */
export async function handleSettingsRequest(req: unknown, res: unknown, deps: SettingsRouteDeps): Promise<void> {
  const request = req as HttpRequestLike
  const response = res as HttpResponseLike

  const reply = (status: number, payload: unknown): void => {
    let body: string
    try {
      body = JSON.stringify(payload)
    } catch (error) {
      body = JSON.stringify({ ok: false, error: { code: 'encode-failed', message: messageOf(error) } })
      status = 500
    }
    try {
      response.writeHead?.(status, { 'content-type': 'application/json; charset=utf-8' })
      response.end?.(body)
    } catch {
      /* 响应都写不出去（连接已断）：没有别的可做，也不该把插件搞挂 */
    }
  }

  let trusted = false
  try {
    trusted = deps.fence(request) === true
  } catch {
    trusted = false
  }
  if (!trusted) {
    // 2026-12-04：这个功能在真机上"点了没反应"，而失败点分散在四层里。
    // 路由这一层必须留痕，否则分不清"客户端没发"和"宿主拒了"。
    // 2026-12-16：带上 host / origin / sec-fetch-site——`admit` 的可信性检查看这三个，
    // 0.3.0 里拒了 403 却看不出是哪个字段不对（不能只留 URL 一句）。
    const rawHeaders = (request as { headers?: Record<string, unknown> }).headers
    logger.warn(
      `[设置路由] 403 拒绝：${String((request as { url?: unknown }).url ?? '?')}` +
        `｜host=${String(rawHeaders?.host ?? '无')}｜origin=${String(rawHeaders?.origin ?? '无')}` +
        `｜sec-fetch-site=${String(rawHeaders?.['sec-fetch-site'] ?? '无')}`,
    )
    reply(403, { ok: false, error: { code: 'forbidden', message: '这条路由只对本机可信连接开放。' } })
    return
  }

  if (request.method !== 'POST') {
    logger.warn(`[设置路由] 405 非 POST：${String(request.method)}`)
    reply(405, { ok: false, error: { code: 'method-not-allowed', message: '设置路由只接受 POST。' } })
    return
  }

  const method = methodOfPath(request.url)
  const handler = method === undefined ? undefined : deps.api[method]
  if (method === undefined || handler === undefined) {
    // "宿主不认识这个方法"最常见的原因：**宿主还是旧代码**（没重启，或没重建产物）。
    // 把现有方法名列出来，一眼就能判断是哪一种。
    logger.warn(
      `[设置路由] 404 未知方法：${method ?? '（路径不对）'}｜现有：${Object.keys(deps.api).join(', ')}`,
    )
    reply(404, { ok: false, error: { code: 'unknown-method', message: `没有这个方法：${method ?? '（路径不对）'}` } })
    return
  }

  try {
    const payload = await readJsonBody(request)
    const value = await handler(payload)
    reply(200, { ok: true, value })
  } catch (error) {
    if (error instanceof RouteFailure) {
      reply(error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    // 没预料到的错：500（这是我们自己的 bug，不该伪装成"参数不对"让用户去改配置）
    reply(500, { ok: false, error: { code: 'internal-error', message: messageOf(error) } })
  }
}

/* ───────────────────────── 接线 ───────────────────────── */

/** 宿主网页服务的最小形状。 */
export interface WebServerServiceLike {
  register: (spec: {
    kind: 'prefix'
    path: string
    handler: (req: unknown, res: unknown) => unknown
    /**
     * 0.3.0 起路由必须显式声明准入策略（默认 `required`）。
     *
     * 我们声明 `anonymous`，然后**自己**用 `connection.admit` 把门——
     * 这是 `dsh-better-sidebar` 在 0.3.0 上的写法，也是我们原本的意图：
     * 围栏规则只写在一处（`fenceWith`），不依赖宿主的默认值。
     */
    auth?: 'anonymous' | 'required' | 'deny'
  }) => unknown
}

/**
 * 连接围栏的最小形状。
 *
 * 0.3.0 把 `requestRejection(req)` 换成了 `admit(req)`（v0.2.2-rc.2 的迁移指南：
 * 「Connection 移除 … `requestRejection` … 使用 `admit` 替代 `requestRejection`」）。
 * 两个都留着，是为了同一份代码还能跑旧宿主。
 */
export interface ConnectionServiceLike {
  admit?: (req: unknown) => unknown
  requestRejection?: (req: unknown) => unknown
}

/**
 * 声明式准入策略：把 `connection` 的裁决读成"放行 / 拒绝"。
 *
 * - 0.3.0 `admit`：拒绝时返回 `{ rejection: 401 | 403 | 503 }`；放行时返回 `{ peer }`。
 * - 0.2.x `requestRejection`：拒绝时返回错误对象，放行返回 `undefined`。
 *
 * 两个判据不一样，但都只有"是不是拒绝"这一件事要判断——
 * 别把 `{ peer }` 当拒绝（那会把所有正常请求挡在门外）。
 */
export function fenceWith(connection: ConnectionServiceLike): (req: unknown) => boolean {
  const admit = connection.admit
  if (typeof admit === 'function') {
    return (req) => {
      try {
        const verdict = admit.call(connection, req)
        if (verdict !== null && typeof verdict === 'object' && 'rejection' in verdict) {
          // 诊断：0.3.0 的 admit 拒绝会写明码（401 认证没过 / 403 来源不对 / 503 认证不可用）。
          // 不写出来就只剩一句"403"，得把三层全猜一遍（2026-12-16 就是这么查的）。
          logger.warn(`[围栏] admit 拒绝：${JSON.stringify(verdict)}`)
          return false
        }
        return true
      } catch (error) {
        // 围栏自己出错 = 判不了可信 = 不放行（fail closed）。
        // **但必须留痕**：2026-12-16 这里静默 catch 掉一个异常，
        // 表现是 403 却没有任何线索（查了三轮才想到要打这句）。
        logger.warn(`[围栏] admit 抛错：${error instanceof Error ? error.message : String(error)}`)
        return false
      }
    }
  }
  const legacy = connection.requestRejection
  if (typeof legacy === 'function') {
    return (req) => {
      try {
        return legacy.call(connection, req) === undefined
      } catch {
        return false
      }
    }
  }
  // 两个都没有：判不了，一律拒绝（宁可设置页不可用，也不开无人把守的门）。
  return () => false
}

/**
 * 把设置读写接上宿主。
 *
 * 三个服务全是**动态可选注入**，一个都不能进模块级 `inject`：
 * 那种写法会让整个 entry 硬等一个可能永远不出现的服务（loader 会把它判成永久 pending，
 * 整个插件不激活）。动态注入只是"它出现了就叫醒我"，不出现也不影响聊天。
 */
export function registerSettingsBridge(ctx: MindContext, persona?: PersonaBridgeLike, actions?: SettingsActionsLike): { face: () => SettingsFace | undefined } {
  // 初始就按"没有设置服务"说：宿主真有这个服务时，`inject` 会**同步**叫醒回调并把它清掉；
  // 一直是这句话，就等于它确实没出现。宁可让极短的未就绪窗口读到这句话，
  // 也不要给一句"就绪中"——用户点开设置页看到的是它，而那一刻的状态才是他要知道的。
  const bridge: SettingsBridgeState = { reason: MISSING_SETTINGS_REASON }
  const api = createSettingsApi(() => bridge, persona, actions)

  // ① 设置服务：接通读写面 + 关掉宿主的自动表单
  ctx.inject?.(['settings'], (scope) => {
    const settings = serviceVia<SettingsServiceLike>(scope, 'settings')
    if (settings === undefined || typeof settings.describe !== 'function' || typeof settings.update !== 'function') {
      bridge.reason = MISSING_SETTINGS_REASON
      warn(ctx, '[dsh-mind] 拿不到 settings 服务：设置页只列字段，不提供编辑')
      return
    }
    // entry id 只是**提示**，不是答案：命名空间由宿主按 loader entry 的 id 建，而 id 的写法随挂载方式变
    // （本机实测 `Config/listConfigs` 报的是 `include:mind`，而 `cordis.patch.yml` 里写的是 patch id `mind`）。
    // 所以不猜前缀：先拿 id 的几种写法去比，比不中就用"只有我们才有的键名"做指纹（见 resolveSettingsNamespace）。
    // 认不出来的代价只是**这一页暂时存不进去**（页面会如实说），不是整页不可用，所以不早退。
    const hint = ownEntryId(ctx)
    if (hint === undefined) {
      warn(ctx, '[dsh-mind] 取不到 loader entry id：改用键名指纹认设置命名空间')
    }
    const match = resolveSettingsNamespace(settings, hint)
    if (match === undefined) {
      // 把**现有**命名空间列出来：下次认不出时，日志里就有"到底有什么"这一手证据，
      // 不用再靠猜（这条是踩出来的——上一轮日志里只有一句"还没出现"，什么也判不出来）。
      //
      // 2026-12-02 加强：只列 ns 还不够。真机这次遇到的是"一个都没认出来"，
      // 而可能是三种完全不同的原因，光看 ns 分不出：
      //   ① describe() 返回空数组       → 服务本身没起来
      //   ② 有别人的条目、没有我们的     → 我们的 Config 没被投影成表单
      //   ③ 有我们的条目、但 ns 写法没想到 → 候选表该补
      // 所以把条数、每条的 `ns`、`autoGenerate`、以及"像不像我们（键名命中几个）"都打出来。
      const descriptors = describeList(settings)
      const seen = descriptors.map((entry) => {
        const ns = typeof entry.ns === 'string' ? entry.ns : '?'
        const auto = entry.autoGenerate === false ? 'auto=false' : 'auto=true'
        const probe = probeHitCount(entry)
        return probe > 0 ? `${ns}(${auto},命中${probe})` : `${ns}(${auto})`
      })
      warn(
        ctx,
        `[dsh-mind] 设置服务里没有「心念」这一条（hint=${hint ?? '无'}｜describe 共 ${descriptors.length} 条` +
          (probeHitCountAmong(descriptors) > 0 ? '｜**有条目命中键名，是 ns 没对上**' : '｜**没有任何条目命中键名**') +
          `）${seen.length === 0 ? '：一个都没有' : `：${seen.join('、')}`}`,
      )
      // 2026-12-04：同时写进**插件自己的**日志文件。
      //
      // 上面那条 `warn` 走的是宿主 logger，而真机上宿主日志**不一定落盘**
      // （这台机器 `~/.dsh/logs/` 下只有另一个插件的文件，本插件一行都没进去）。
      // 于是"设置页存不进去"这个问题查了三轮都没有证据——用户只看到页面红字，
      // 日志里什么都没有。诊断信息必须写到一个**我们能确定存在**的地方。
      logger.warn(
        `设置服务里没有「心念」这一条（hint=${hint ?? '无'}｜describe 共 ${descriptors.length} 条｜` +
          `命中键名的条目 ${probeHitCountAmong(descriptors)} 条）${seen.length === 0 ? '：一个都没有' : `：${seen.join('、')}`}`,
      )
      // 原始形状也留一份（截断）：`ns` 之外的字段名可能才是线索，
      // 比如宿主是不是把值放在 `value` 以外的键上。
      try {
        const shape = descriptors.slice(0, 8).map((entry) => ({
          ns: entry.ns,
          keys: Object.keys(entry as Record<string, unknown>),
          autoGenerate: entry.autoGenerate,
        }))
        logger.warn(`设置条目形状：${JSON.stringify(shape).slice(0, 1200)}`)
      } catch {
        /* 形状都拿不到就算了，别让诊断本身抛错 */
      }
      // 2026-12-04 追加：查"我们这条为什么没进 describe"。
      //
      // `describe()` 的判据是（宿主源码）：
      //   schema(entry) → entry.fiber?.runtime?.Config 且有 toJSON
      //   entry.fiber.state === FiberState.ACTIVE
      //   volatileForm(schema) !== undefined
      // 另外 `configEditor.entries()` 还会先过滤：父条目必须是 include 树、且 id 唯一。
      // 我们这条到底卡在哪一环，这三行日志能一次说清（不然只能来回猜、来回重启）。
      try {
        const loader = loaderOf(ctx)
        const mine = [...(loader?.entries?.() ?? [])].filter((entry) => {
          const name = entry?.options?.name
          return typeof name === 'string' && MIND_PACKAGE_NAMES.includes(name as (typeof MIND_PACKAGE_NAMES)[number])
        })
        const probe = mine.map((entry) => {
          const fiber = entry.fiber as
            | {
                state?: unknown
                runtime?: {
                  Config?: {
                    toJSON?: unknown
                    meta?: { volatile?: unknown }
                    type?: unknown
                    dict?: Record<string, { meta?: { volatile?: unknown } }>
                  }
                }
              }
            | undefined
          const cfg = fiber?.runtime?.Config
          // 复刻宿主的 `volatileForm()` 判据（`dsh-settings/lib/types/schema.ts`）：
          //   根有 meta.volatile → 通过
          //   否则 type === 'object' 且 dict 里**至少一个**子字段 meta.volatile → 通过
          // 这三项一打出来，"到底卡在 volatile 还是卡在 fiber.state"就分得清了。
          const children = cfg?.dict === undefined ? [] : Object.values(cfg.dict)
          const volatileKids = children.filter((child) => child?.meta?.volatile === true).length
          return {
            id: entry.options?.id,
            parentId: entry.parent?.tree?.ctx?.fiber?.entry?.id,
            disabled: entry.disabled === true,
            fiberState: fiber?.state,
            hasRuntime: fiber?.runtime !== undefined,
            hasConfig: typeof cfg?.toJSON === 'function',
            configRootVolatile: cfg?.meta?.volatile === true,
            configType: cfg?.type,
            configFields: children.length,
            volatileFields: volatileKids,
          }
        })
        logger.warn(`我们这条在 loader 里的样子：${JSON.stringify(probe).slice(0, 1400)}`)
      } catch (error) {
        logger.warn(`查我们这条的 loader 状态时出错：${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      warn(ctx, `[dsh-mind] 设置命名空间已接上：${match.ns}（按${match.via === 'id' ? '条目 id' : '键名指纹'}认出）`)
    }

    /**
 * ⚠️ 这里**不要**调 `settings.configure({ auto: false })`。
 *
 * 2026-11-23 真机发现：那段代码的本意是"我们自己挂了一页，别让宿主再画一份"，
 * 结果关掉之后 **`describe()` 里就再也没有我们这一条**，于是命名空间认不出来、
 * 整页变成"设置里还没有「心念」这一条记录，这一页暂时存不进去"——
 * 为了少一份重复表单，把唯一能用的那份也关死了。
 *
 * 取舍很清楚：**能让用户改配置** 比 **界面不重复** 重要。
 * 宿主那边多一份自动表单就多一份，两边改的是同一份 Config，不会分叉。
 */

    bridge.face = makeSettingsFace(settings, hint)
    bridge.reason = match === undefined ? '设置里还没有「心念」这一条记录，这一页暂时存不进去。' : ''
  })

  // ② 网页服务 + 连接围栏：**两个都在**才注册路由
  /** 路由只注册一次：两路注入（带/不带 `connection.authentication`）可能都会叫醒我们。 */
  let mounted = false
  const mount = (scope: MindContext): void => {
    if (mounted) return
    const webServer = serviceVia<WebServerServiceLike>(scope, 'webServer')
    const connection = serviceVia<ConnectionServiceLike>(scope, 'connection')
    if (webServer === undefined || typeof webServer.register !== 'function') {
      warn(ctx, '[dsh-mind] 这台宿主没有 webServer：设置页读不到值（页面会如实说明）')
      return
    }
    if (
      connection === undefined ||
      (typeof connection.admit !== 'function' && typeof connection.requestRejection !== 'function')
    ) {
      // 这是**写入口**：围栏服务缺失就不注册。宁可设置页不可用，也不开一条没人把守的门。
      // 2026-12-16：0.3.0 的 `connection` 没有 `requestRejection` 了（换成了 `admit`）——
      // 只认旧名字的话这里会静默 return，路由不注册，客户端收到 SPA 回退的 405。
      warn(ctx, '[dsh-mind] 这台宿主没有 connection 围栏：设置路由不注册')
      return
    }
    mounted = true
    const deps: SettingsRouteDeps = { api, fence: fenceWith(connection) }
    const register = (): unknown => {
      try {
        // 0.3.0 起路由默认 `required`，要显式声明 `anonymous` 才不经过宿主认证；
        // 我们自己用 `connection.admit` 把门（见 `fenceWith`），策略只写一处。
        return webServer.register({
          kind: 'prefix',
          path: SETTINGS_ROUTE_PREFIX,
          auth: 'anonymous',
          handler: (req, res) => {
            // 路由的返回值我们不关心；**必须**把 rejection 吃掉，否则宿主会看到一个未处理的 promise
            void handleSettingsRequest(req, res, deps)
          },
        })
      } catch (error) {
        warn(ctx, '[dsh-mind] 注册设置路由失败', error)
        return undefined
      }
    }
    try {
      if (typeof scope.effect === 'function') scope.effect(register, 'dsh-mind 设置路由')
      else register()
    } catch (error) {
      warn(ctx, '[dsh-mind] 挂设置路由失败', error)
    }
  }

  const inject = ctx.inject
  if (typeof inject === 'function') {
    /**
     * 0.3.0：`connection.admit` 内部要读 `connection.authentication`，
     * 而 cordis 只允许在**同一次注入**里访问服务——否则抛
     * `cannot get property "connection.authentication" without inject`（2026-12-16 真机抓到的）。
     *
     * 所以把 `connection.authentication` 也放进注入名单；`dsh-better-sidebar` 在 0.3.0 上
     * 就是先 `ctx.inject(['connection.authentication'], …)` 再取 `connection.admit` 的。
     */
    inject.call(ctx, ['webServer', 'connection', 'connection.authentication'], mount)
    /**
     * 旧宿主没有 `connection.authentication`：那条注入永不触发，
     * 所以再挂一路只含两件套的——**但只在 `admit` 不存在时**才真正 mount
     * （有 `admit` 就说明走第一路；两路都 mount 会重复注册路由而抛错）。
     */
    inject.call(ctx, ['webServer', 'connection'], (scope: MindContext) => {
      const connection = serviceVia<ConnectionServiceLike>(scope, 'connection')
      if (connection !== undefined && typeof connection.admit === 'function') return
      mount(scope)
    })
  } else mount(ctx)

  // 交出一个只读的 face 取用口：`resetConfig` 需要拿到当前 revision
  // （设置服务用 revision 做乐观锁，不带的话宿主可能拒掉这次重置）。
  return { face: () => bridge.face }
}
