/**
 * dsh-mind 的**客户端半边**：侧栏左下角的一颗「心念」按钮 + 它打开的弹窗。
 *
 * 三条硬规矩（写在最前面，免得以后手滑）：
 *
 * 1. 这个文件最后会被包成 **CJS factory**（见 `scripts/build-client.mjs`）：
 *    `window.__ModuleLoader__.load({ id: 'dsh-mind', factory: (require) => { … } })`。
 *    所以这里**不能用 ESM import、不能用 JSX**，只能 `require('react')`（弹窗另用
 *    `require('react-dom')` 的 `createPortal`，两者都在宿主的共享模块表里）；
 * 2. 面板**不做任何格式化**：把中枢通过会话投影 wire 过来的 `sections` 原样画出来。
 *    这样「中文措辞」只有一处真相（core 里那组 describe / render 函数），不会两端各写一套然后慢慢跑偏。
 *    （写注释时注意：不要在块注释里写出星号加斜杠那两个字符，会**提前关闭注释**，报错还指向后面几行。）
 * 3. 拿不到数据就**如实说拿不到**，绝不编一个看起来正常的空面板——那是最难查的一类错。
 *
 * 这里同时挂着**两个座位**：
 * - `sidebar.footer.action`：侧栏左下角的按钮（就是上面说的那颗）；
 * - `settings.section`：DSH **设置**面板里的一页「心念」——用户点名要的那个（"设置面板里根本就看不到"）。
 *   它通过宿主自己的受围栏路由 `/dsh-mind/api/settings.get|settings.update` 读写配置，
 *   值的真相在宿主那边（这条路由的宿主半边是 `src/settings-bridge.ts`），
 *   客户端**不另存一份**——存一份就是两个真相，改完在别处一看还是旧的。
 *
 * ## 为什么从「侧栏一排 + 中间页」改成「底部按钮 + 弹窗」（2026-12-21）
 *
 * 用户的原话：「现在心念是打开一个新的界面，这个效果不是很好，我想改成弹窗的形式…
 * 位置，我想放到左下角，然后以按钮的形式」。
 *
 * 以前 `sidebar.panellist` 是一整排里的**一格**：点击权在宿主，点它只会打开 `main` 槽里
 * 的一整页（那是宿主给全局面板的正路）。用户现在要的是**一个小按钮 + 弹窗**，
 * 那就不能占那一排，得挪到 `sidebar.footer.action`（侧栏底部、设置区上方），
 * 自己画按钮、自己管开关；点开时把页面用 `createPortal` 挂到 `document.body` 上。
 *
 * 注意：页面的内容还是那个 `MindPage`，只是外面套了一层弹窗壳（遮罩 + 圆角面板 + 关闭）。
 * 这样「心念」页的数据与排版一处没变，变的是它出现在哪儿、怎么出现。
 */

// 客户端 bundle 里没有 Node 类型，`require` 由宿主工厂注入，所以要自己声明。
// （`window` / `setInterval` 由 DOM lib 提供，别再声明一次，会撞名。）
declare const require: (name: string) => unknown

interface ReactLike {
  createElement: (...args: unknown[]) => unknown
  useState: <T>(initial: T | (() => T)) => [T, (next: T) => void]
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => void
  /**
   * 2026-12-04 加：自动保存要记住"上一次的 save / 是否正在存 / 待存的草稿"，
   * 而那些值**不能进 state**——写 state 会触发重渲染，而它们的变化不该影响画面。
   * 这正是 ref 的用途（`useState` 会多画一次，还会因为闭包拿到旧值）。
   */
  useRef: <T>(initial: T) => { current: T }
  /** 弹窗要在同一组返回值里放「按钮 + 传送门」，需要一个不产生 DOM 的包裹元素。 */
  Fragment?: unknown
}

const react = require('react') as ReactLike
const h = react.createElement

/**
 * 弹窗要挂到 `document.body`：侧栏那一列有 overflow 与层叠上下文，
 * 留在里面会被裁掉、被别的层压住。`react-dom` 和 `react` 一样在宿主的共享模块表里，
 * 不需要额外装依赖。
 *
 * 拿不到就退回原位渲染（`position: fixed` 仍然生效），不让整个客户端因此起不来。
 */
const reactDom = ((): { createPortal?: (node: unknown, container: Element) => unknown } => {
  try {
    return require('react-dom') as { createPortal?: (node: unknown, container: Element) => unknown }
  } catch {
    return {}
  }
})()
const createPortal = reactDom.createPortal

/** 中枢 wire 过来的视图（与 `dsh-mind/src/projection.ts` 的 `MindView` 一一对应）。 */
interface MindView {
  summary: string
  emotion: string | null
  sections: { title: string; lines: string[] }[]
  text: string
  /**
   * 情绪与强度（各自独立）；`emotionWords` 是词表全序，扇区槽位靠它固定。
   * `inner`/`because`/`count`/`lastAt` 是悬浮说明的材料（旧宿主不送就只说能说的）。
   */
  emotions: {
    word: string
    strength: number
    inner?: string
    because?: string
    count?: number
    lastAt?: number
  }[]
  emotionWords?: string[]
  // 2026-11-29：`tension` / `thoughtAt` / `nextAction` / `intent` / `blocker` / `actions`
  // 都不再下发了——思想层与动作日志整个删掉。这里跟着删，面板不许再画它们。
  folded: number
  // 下面这几个是**后加的**：旧版宿主不会送它们（会话没重启时拿到的就是旧视图）。
  // 所以是可选的——缺了就说缺了，绝不编一个看着正常的数字（编数字比空白更难查）。
  mood?: { valence: number; arousal: number; dominance: number }
  /**
   * 这一轮的弦绷多紧（2026-12-02 新增；旧宿主不送就是 undefined）。
   *
   * 它是**注入里那句话的来源**——面板显示的和真发出去的必然是同一个判断。
   */
  tension?: 'tight' | 'normal' | 'loose'
  /** 说话习惯六轴 + 漂移半径；后加的三根旧宿主可能不送，面板按 0.5 显示。 */
  voice?: {
    brevity: number
    warmth: number
    directness: number
    initiative?: number
    /** 较真：验不验（2026-11-23 新增；旧宿主不送）。 */
    rigor?: number
    /** 认错速度（2026-11-23 新增；旧宿主不送）。 */
    candor?: number
    drift: number
  }
  /** 候选中的自我认知（旧宿主不送就是空）。 */
  voiceTraits?: { label: string; hits: number; spanDays: number }[]
  /**
   * 人格文档（2026-12-01 由 `selfPortrait` 换过来）。null = 还没写过。
   *
   * `source` 决定面板怎么说：`user` 意味着模型改不动它（设置里改过的），
   * 面板要标明这一点——否则用户改完发现又变回去了，会以为设置没生效。
   */
  document?: {
    text: string
    at: number
    source: 'self' | 'generated' | 'user'
    evidence: string[]
  } | null
  /** 性格五维（后加）：数值 + 证据条数。 */
  character?: { key: string; label: string; value: number; evidence: number }[]
  /**
   * 四类变化历史（2026-12-22 新增；旧宿主不送）。
   *
   * 每条都带 `source`（为什么变）。心念弹窗的「历史」页按 kind 分四张曲线，
   * 将来的会话顶部统计页读同一份数据。
   */
  history?: HistoryPointView[]
  // `expressEpisodes` 已删（2026-12-01）：表达层整层不做，这一页从来没渲染过它。
  // `shortMemory` / `shortGroups` 已删（2026-11-24 短期层删掉，面板没有那两张卡了）
  longGroups: MemoryGroupView[]
  memoryKinds: { kind: string; label: string; count: number }[]
  /** 本会话日记：只增不改，最多最近几条（后加；旧宿主不送）。 */
  sessionMemory?: MemoryRowView[]
}

/** 与内核 `HistoryRecord` 一一对应的一条变化历史（客户端只画，不做判断）。 */
interface HistoryPointView {
  kind: 'emotion' | 'mood' | 'character' | 'voice'
  at: number
  source: string
  emotions?: { word: string; strength: number }[]
  mood?: { valence: number; arousal: number; dominance: number }
  character?: {
    conscientiousness: { value: number; evidence: number }
    stability: { value: number; evidence: number }
    openness: { value: number; evidence: number }
    extraversion: { value: number; evidence: number }
    agreeableness: { value: number; evidence: number }
  }
  voice?: {
    brevity: number
    warmth: number
    directness: number
    initiative: number
    rigor: number
    candor: number
  }
}

/** 一条记忆（文字与标签都由中枢给好，这里只画）。 */
interface MemoryRowView {
  kind: string
  label: string
  text: string
  hits: number
  at: number
  because: string
  /** 本项目 / 未标注（老档案） / 未分组会话 / 全局 / 其他项目（旧宿主不给 → 当作"本项目的"）。 */
  scope?: 'here' | 'elsewhere'
  /**
   * 谁写的：`self` = 它自己写下的，`digest` = 收尾时按规则拼的，`heard` = 从用户原话里摘的兜底。
   * 旧宿主不给这个字段，按 `heard` 画——老实标"听来的原话"，
   * 不能把不知道来源的说成"它自己记的"（那是替它冒领）。
   */
  origin?: 'self' | 'heard' | 'digest'
  /** 出处：整理成这条的那句原话（2026-12-10）。空 / 缺省 = 没有出处（老条目）。 */
  quote?: string
  /** 出处失效了（原文被压缩或归档）。这类不进召回，只在面板上列出来。 */
  orphaned?: boolean
}

/** 记忆的一组：**一个会话一组**（宿主按会话分；树只有这一级）。 */
interface MemoryGroupView {
  scope: 'here' | 'elsewhere'
  key: string
  label: string
  count: number
  entries: MemoryRowView[]
}

/** 客户端插件上下文（只声明我用到的部分）。 */
interface ClientCtx {
  slots: {
    register: (definition: Record<string, unknown>, component: unknown) => () => void
    inject: (key: string, callback: () => unknown) => () => void
  }
  get: (name: string) => unknown
}

/** 会话列表快照（宿主给客户端的公开形状；`dsh-context` 与 `dsh-mneme` 都用它）。 */
interface SessionRow {
  projectionValues?: Record<string, unknown>
  /**
   * 会话标题。
   *
   * 字段名不是猜的：`dsh-better-sidebar` 的 `jobs-client.ts:119` 就是
   * `byId[job.owner ?? watched]?.displayTitle`，`tasks-model.ts:426` 也拿它当标题。
   * `label` 是同源的别名，有的行只带它。
   */
  displayTitle?: string
  label?: string
}
interface SessionsService {
  list?: {
    getSnapshot?: () => { byId?: Record<string, SessionRow> } | null
    subscribe?: (fn: () => void) => (() => void) | void
  }
}

/**
 * 查一个会话的标题。
 *
 * 为什么按 id 当场查、不把标题存进记忆条目：条目可能来自早就删掉的会话，
 * 那会儿的标题在这儿已经查不到了——查不到就如实说"会话 xxxxxx"，
 * 不能编一个出来，也不能把当时的标题冻进记忆里（那是新的信息源，会过期）。
 */
function sessionTitle(ctx: ClientCtx | undefined, sessionId: string | undefined): string | undefined {
  if (ctx === undefined || sessionId === undefined || sessionId === '') return undefined
  const row = snapshotOf(ctx)?.byId?.[sessionId]
  const title = row?.displayTitle ?? row?.label
  return typeof title === 'string' && title.trim() !== '' ? title.trim() : undefined
}

/** 只依赖 `slots`：多声明一个服务就多一次"它不在就不激活"的风险。 */
export const inject = ['slots']

/**
 * 座位 id：侧栏按钮与设置页那一栏都用它。它等于**包名**（`@lin0306/dsh-mind`）——
 * 有测试盯着：两个座位的 id 必须与包名同源。
 * 注意它**不参与** HTTP 路由（路由是下面独立的 `SETTINGS_ROUTE`），所以带 `/` 不会破路由。
 */
const PANEL_ID = '@lin0306/dsh-mind'

export function apply(ctx: ClientCtx): void {
  // 钉住的那块说明要能用 Esc 关掉（装一次就够，插件只 apply 一次）
  installTipEscape()

  // ① 侧栏左下角那颗按钮（2026-12-21 用户要求：从上方那一排挪下来，点开是弹窗）。
  //
  // `sidebar.footer.action` 是宿主给侧栏底部留的动作位：按钮的几何与 hover 归占位者自己
  // （宿主 CSS 原话："Each occupant owns its button geometry and hover chrome"）。
  // 座位交来 `wide`；我们把 ctx 一起注进去，弹窗里的 MindPage 要用它读投影/会话快照。
  // 不再占 `sidebar.panellist` + `main`：那一排的点击权在宿主，只能打开中间页——做不到弹窗。
  ctx.slots.inject('sidebar.footer.action', () =>
    ctx.slots.register(
      { name: 'sidebar.footer.action', id: PANEL_ID, inject: () => ({ ctx }) },
      MindEntry,
    ),
  )

  // ② DSH **设置**面板里的一页。用户点名要的就是这一页：
  //    "设置面板里根本就看不到"——设置面板与侧栏是两回事。
  //
  // `order` 取 40：设置面板里的页是按这个数排的（实测 better-sidebar 用 100、llm-retry-settings 用 15），
  // 放在它们之间，不抢最前面。
  // DSH 0.1.x **不通过这个注册传图标**——宿主给每页画一个通用齿轮，传了也不认。
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      { name: 'settings.section', id: PANEL_ID, order: SETTINGS_SECTION_ORDER, label: () => '心念', inject: () => ({}) },
      SettingsSection,
    ),
  )
}

/**
 * 「心念」的图标：一颗心 + 一条穿过它的脉搏（和仓库里的 `icon.svg` 同一个意思，只是缩到十几个像素）。
 *
 * props 是 `{ size, active }`：`size` 是边长，`active`（打开弹窗时）把里面淡淡填上。
 * 跟着它走，才不会和邻近的图标大小、粗细对不齐。
 */
function MindIcon(props: { size?: number; active?: boolean }): unknown {
  const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
  const active = props?.active === true
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: active ? 'currentColor' : 'none',
      fillOpacity: active ? 0.16 : 0,
      stroke: 'currentColor',
      strokeWidth: active ? 1.5 : 1.35,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', {
      key: 'heart',
      d: 'M8 13.5C4.3 10.9 2.3 8.9 2.3 6.6 2.3 4.9 3.7 3.7 5.2 3.7c1 0 1.9.5 2.8 1.6.9-1.1 1.8-1.6 2.8-1.6 1.5 0 2.9 1.2 2.9 2.9 0 2.3-2 4.3-5.7 6.9Z',
    }),
    h('path', { key: 'pulse', d: 'M3.1 7.9h1.6l.6-1.5.9 2.8.7-1.3h1.6' }),
  )
}

/** 弹窗右上角的关闭图标（和宿主弹窗里的 × 同一个样子）。 */
function CloseIcon(): unknown {
  return h(
    'svg',
    {
      width: 14,
      height: 14,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M3.5 3.5l9 9M12.5 3.5l-9 9' }),
  )
}

/**
 * 侧栏左下角的「心念」按钮 + 弹窗（2026-12-21）。
 *
 * ## 它为什么长这样
 *
 * 用户给了对照图：侧栏底部那种 36×36 的小图标按钮（悬停亮一个圆角底）。
 * 宿主 `sidebar.footer.action` 席位不管按钮长什么样——「Each occupant owns its button
 * geometry and hover chrome」——所以我们自己画：36×36、透明底、悬停/打开时亮一个圆角底。
 * 图标还是 `MindIcon`（心 + 脉搏），打开时淡填（`active`），跟以前在那一排里被选中时一致。
 *
 * ## 弹窗
 *
 * 点开后在 `document.body` 上挂一层：遮罩（点它 / 按 Esc 关）+ 圆角面板。
 * 面板里就是原来的 `MindPage`——内容和排版一行没改，只是不再占中间那一栏。
 */
function MindEntry(props: { wide?: boolean; ctx?: ClientCtx }): unknown {
  const [open, setOpen] = react.useState(false)
  const [hover, setHover] = react.useState(false)
  const [closeHover, setCloseHover] = react.useState(false)
  const closeRef = react.useRef<unknown>(null)
  const triggerRef = react.useRef<unknown>(null)
  const ctx = props?.ctx as ClientCtx

  // 打开时：Esc 关；焦点放到关闭按钮上，键盘/读屏不至于还落在背后的页面上。
  // 关掉时把焦点还给那颗按钮——它是整个弹窗的入口。
  react.useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    const closeButton = closeRef.current as { focus?: () => void } | null
    closeButton?.focus?.()
    return () => {
      document.removeEventListener('keydown', onKey)
      const triggerButton = triggerRef.current as { focus?: () => void } | null
      triggerButton?.focus?.()
    }
  }, [open])

  const trigger = h(
    'button',
    {
      ref: triggerRef,
      type: 'button',
      title: '心念',
      'aria-label': '心念',
      'aria-haspopup': 'dialog',
      'aria-expanded': open,
      style: hover || open ? S.entryHot : S.entry,
      onClick: () => setOpen(true),
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => setHover(false),
    },
    h(MindIcon, { key: 'icon', size: 16, active: open }),
  )

  if (!open) return trigger

  const dialog = h(
    'div',
    { key: 'modal', style: S.modalRoot, role: 'presentation' },
    h('div', { key: 'mask', style: S.modalMask, 'aria-hidden': 'true', onClick: () => setOpen(false) }),
    h(
      'div',
      { key: 'dialog', style: S.modalDialog, role: 'dialog', 'aria-modal': 'true', 'aria-label': '心念' },
      h(
        'button',
        {
          key: 'close',
          ref: closeRef,
          type: 'button',
          'aria-label': '关闭',
          style: closeHover ? S.modalCloseHot : S.modalClose,
          onClick: () => setOpen(false),
          onMouseEnter: () => setCloseHover(true),
          onMouseLeave: () => setCloseHover(false),
        },
        h(CloseIcon, { key: 'x' }),
      ),
      h('div', { key: 'body', style: S.modalBody }, h(MindPage, { key: 'page', ctx })),
    ),
  )

  const overlay =
    typeof createPortal === 'function' && typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog

  // 用 Fragment 把按钮和传送门包在一起；没有 Fragment 时退回数组（React 18+ 都认）。
  return react.Fragment === undefined ? [trigger, overlay] : h(react.Fragment, null, trigger, overlay)
}

/** 会话列表快照。 */
function snapshotOf(ctx: ClientCtx): { byId?: Record<string, SessionRow> } | null {
  try {
    const sessions = ctx.get('sessions') as SessionsService | undefined
    return sessions?.list?.getSnapshot?.() ?? null
  } catch {
    return null
  }
}

/** 订阅快照变化；宿主没给订阅口就返回个空的清理函数（由页面里的轮询兜底）。 */
function subscribe(ctx: ClientCtx, onChange: () => void): () => void {
  try {
    const sessions = ctx.get('sessions') as SessionsService | undefined
    const off = sessions?.list?.subscribe?.(onChange)
    return typeof off === 'function' ? off : () => {}
  } catch {
    return () => {}
  }
}

/**
 * 找出该显示哪个会话的状态。
 *
 * 顺序是"从最可信到最兜底"：
 * 1. 座位交过来的 `sessionId`（宿主要给了，它就是权威）；
 * 2. `ctx.get('sidebarRight').mounted`——DSH 公布的"哪个会话的座位正显示着"；
 * 3. 任何**有 mind 投影**的会话（宿主没给会话 id 时，宁可显示一个真会话并**标出是哪个**，
 *    也不假装自己有数据）。
 */
function resolveSession(ctx: ClientCtx, injected?: string): { sessionId: string; view: MindView } | undefined {
  const byId = snapshotOf(ctx)?.byId ?? {}
  const read = (id: string): MindView | undefined => {
    const value = byId[id]?.projectionValues?.['mind']
    return (value as MindView | undefined) ?? undefined
  }

  if (typeof injected === 'string' && injected !== '') {
    const view = read(injected)
    if (view !== undefined) return { sessionId: injected, view }
  }

  try {
    const right = ctx.get('sidebarRight') as { mounted?: { getSnapshot?: () => unknown } } | undefined
    const mounted = right?.mounted?.getSnapshot?.()
    if (typeof mounted === 'string' && mounted !== '') {
      const view = read(mounted)
      if (view !== undefined) return { sessionId: mounted, view }
    }
  } catch {
    /* 没有这个服务就往下走 */
  }

  for (const id of Object.keys(byId)) {
    const view = read(id)
    if (view !== undefined) return { sessionId: id, view }
  }
  return undefined
}

/**
 * 每个情绪一个**专属固定色**：14 个词、14 种颜色，不随机、也不按下标轮换。
 *
 * 为什么必须固定：颜色在这张图里是第二个坐标——扫一眼"那块蓝的又长了"就知道是焦虑，
 * 不必去读标签。轮换配色会让同一个情绪今天蓝明天绿，这份记忆就废了。
 *
 * 配色原则：负向偏深偏冷（闷、压着），正向偏亮偏暖（透气、亮起来）——
 * 与"亮色＝正向、深色＝负向"的约定一致，同时保证 14 个词彼此分得开。
 */
const EMOTION_COLORS: Record<string, string> = {
  // 负向 8（深、冷、闷）
  挫败: '#6E5470',
  烦躁: '#C4603C',
  焦虑: '#4F63A6',
  疲惫: '#5B6E7C',
  困惑: '#6B5A93',
  内疚: '#8C5454',
  委屈: '#A45F76',
  无聊: '#6E7379',
  // 正向 6（亮、暖、透）
  认可: '#4E9FD1',
  满足: '#3FA98B',
  好奇: '#79C05A',
  感激: '#D9A03C',
  自豪: '#B96BB4',
  期待: '#E08A4B',
}

/**
 * 取一个情绪的固定色。
 *
 * 词表将来加新词时走兜底：按词名哈希从备用色里取一个**稳定的**颜色
 * （同一个名字永远同一个色），绝不随机——随机等于每次刷新换一套配色。
 */
function emotionColor(word: string): string {
  const known = EMOTION_COLORS[word]
  if (typeof known === 'string') return known
  const pool = ['#7C8AA0', '#9A7C6A', '#6A9A8A', '#8A6A9A']
  let sum = 0
  for (let i = 0; i < word.length; i += 1) sum = (sum + word.charCodeAt(i) * (i + 1)) % 997
  return pool[sum % pool.length] ?? '#7C8AA0'
}

/**
 * 雷达图：人设六轴与「此刻」的情绪动态轴共用这一张。
 *
 * ## 为什么合成一份（2026-12-18 用户问）
 *
 * 用户：「你这用的是同一个组件吗，怎么两边的样式完全不一样，不能抽成一个组件？」
 * ——之前确实不是：人设是 360×300 的六轴 `RadarChart`，情绪是另写的 `EmotionRadar`，
 * 画布、字号、粗细、点大小都是各写各的。现在图只画一次，两边只有**数据上的差别**：
 *
 * - `baseline`：人设画出厂 0.5 虚线；情绪没有出厂线（静息是 0），不传不画；
 * - `note`：轴名下面那行小字（"偏短"这类），情绪不传；
 * - `color`：顶点颜色，情绪传每个词的固定色，人设不传就是主色；
 * - `tip`：悬浮说明，谁有谁传；
 * - 轴数：人设固定 6 根；情绪是**动态轴**——只画此刻有数据的词（在 points 里），
 *   顺序按内核词表；轴数会变。
 *
 * 轴数少于 3 时多边形网格会退化（1 个点 / 2 点共线），网格改用同心圆。
 * 轴名一律「名字 + 数值」；名字最多 14 根，字号随轴数压小，免得相邻撞在一起。
 *
 * 历史：情绪那头 2026-12-17 从环图换成雷达（环图把各自独立的 0–1 强度画成了占比，
 * 等于暗示一个不存在的总和），12-17 改成动态轴，12-18 轴名带数值；现在并进这一份。
 */
interface RadarAxis {
  label: string
  value: number
  /** 轴名下面那行小字（人设的"偏短"）；没有就不画。 */
  note?: string
  /** 顶点颜色；缺省主色。 */
  color?: string
  /** 悬浮说明。 */
  tip?: string[]
}

function RadarChart(props: { axes: RadarAxis[]; baseline?: number }): unknown {
  // 440×400：名字 + 数值要围一圈；卡片宽度约 340 时缩放 0.77 左右，名字约 11px。
  const w = 440
  const hgt = 400
  const cx = w / 2
  const cy = hgt / 2
  const rMax = 124
  // 名字挂在轴端外侧：太近会压到网格，太远会被卡片裁掉。
  // +26 而不是 +20：人设的第二行小字要落在最外圈网格的上方，不然会压到顶点。
  const labelR = rMax + 26
  const axes = props.axes
  if (axes.length === 0) return null
  const n = axes.length
  const clamp01 = (value: number): number => Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0))
  /**
   * 轴名后面直接跟数值（两处同一个格式）。名字一多同样的字号会撞：
   * 「轴名 0.18」宽约 4.5×字号，标签圈上相邻轴的弧距约 2π×150/n；
   * 留两成余量 → 字号上限约 167/n（14 根时 11，11 根以内仍是 14）。
   */
  const labelSize = Math.max(11, Math.min(14, Math.floor(167 / n)))
  // 少于 3 根轴时多边形网格会退化，所以网格改用圆形（见下面）。
  const polygonGrid = n >= 3
  const angleOf = (index: number): number => -Math.PI / 2 + (Math.PI * 2 * index) / n
  const pointAt = (index: number, value: number): [number, number] => {
    const radius = rMax * clamp01(value)
    return [cx + radius * Math.cos(angleOf(index)), cy + radius * Math.sin(angleOf(index))]
  }
  const polygonOf = (values: number[]): string =>
    values.map((value, index) => pointAt(index, value).map((v) => v.toFixed(1)).join(',')).join(' ')

  const parts: unknown[] = []
  // 四层网格 + 每根轴一条细线：给"0.62 大概在哪"一个参照。
  for (const level of [0.25, 0.5, 0.75, 1]) {
    parts.push(
      polygonGrid
        ? h('polygon', {
            key: `g${level}`,
            points: polygonOf(axes.map(() => level)),
            fill: 'none',
            stroke: 'rgba(140,140,150,0.18)',
            strokeWidth: 1,
          })
        : h('circle', {
            key: `g${level}`,
            cx,
            cy,
            r: rMax * level,
            fill: 'none',
            stroke: 'rgba(140,140,150,0.18)',
            strokeWidth: 1,
          }),
    )
  }
  axes.forEach((_, index) => {
    const [x, y] = pointAt(index, 1)
    parts.push(
      h('line', { key: `sp${index}`, x1: cx, y1: cy, x2: x, y2: y, stroke: 'rgba(140,140,150,0.22)', strokeWidth: 1 }),
    )
  })
  // 出厂基线：人设六根轴都是 0.5；情绪没有基线（静息就是 0），所以这是可选的。
  const baseline = props.baseline
  if (baseline !== undefined && polygonGrid) {
    parts.push(
      h('polygon', {
        key: 'base',
        points: polygonOf(axes.map(() => baseline)),
        fill: 'none',
        stroke: 'rgba(140,140,150,0.5)',
        strokeWidth: 1,
        strokeDasharray: '4 3',
      }),
    )
  }
  // 当前值：3 根以上连成闭合多边形；2 根时是一条线；1 根时只有一个点（不硬凑形状）。
  if (n >= 3) {
    parts.push(
      h('polygon', {
        key: 'now',
        points: polygonOf(axes.map((axis) => axis.value)),
        fill: 'rgba(90,120,200,0.16)',
        stroke: '#5A78C8',
        strokeWidth: 1.8,
      }),
    )
  } else if (n === 2) {
    const [x1, y1] = pointAt(0, axes[0]?.value ?? 0)
    const [x2, y2] = pointAt(1, axes[1]?.value ?? 0)
    parts.push(h('line', { key: 'now', x1, y1, x2, y2, stroke: '#5A78C8', strokeWidth: 1.8 }))
  }
  axes.forEach((axis, index) => {
    const hover = axis.tip === undefined ? {} : hoverTip(axis.tip)
    const [x, y] = pointAt(index, axis.value)
    parts.push(h('circle', { key: `d${index}`, cx: x, cy: y, r: 4.5, fill: axis.color ?? '#5A78C8', ...hover }))
    // 透明热区：4.5px 的圆点几乎没有可点面积（用户原话：「右侧这个人设，也没有任何显示」）。
    parts.push(h('circle', { key: `h${index}`, cx: x, cy: y, r: 12, fill: 'transparent', ...hover }))
    // 标签摆在轴端外侧；数值直接跟着标签——雷达读不出精确值，只能靠文字补。
    const [ex, ey] = pointAt(index, 1)
    const dx = (ex - cx) / rMax
    const dy = (ey - cy) / rMax
    const anchor = Math.abs(dx) < 0.2 ? 'middle' : dx > 0 ? 'start' : 'end'
    const labelX = cx + dx * labelR
    const labelY = cy + dy * labelR + 4
    parts.push(
      h(
        'text',
        {
          key: `l${index}`,
          x: labelX,
          y: labelY,
          fontSize: labelSize,
          fontWeight: 500,
          fill: '#4b5563',
          textAnchor: anchor,
          // 轴端文字也是悬浮热区：文字比圆点大得多，最容易命中
          ...hover,
        },
        `${axis.label} ${axis.value.toFixed(2)}`,
      ),
    )
    // 第二行写"这一档是什么样"（偏长 / 偏冷 / 偏铺垫 / 只答所问）：
    // 光有 0.30 这种数字，读者没法判断它是多是少。情绪没有这一行。
    if (axis.note !== undefined) {
      parts.push(
        h(
          'text',
          {
            key: `n${index}`,
            x: labelX,
            y: labelY + 18,
            fontSize: Math.max(10, labelSize - 2),
            fill: '#9ca3af',
            textAnchor: anchor,
            ...hover,
          },
          axis.note,
        ),
      )
    }
  })

  // 外面套一层 `aspect-ratio` 容器：它的高度由宽度和这个比例算出来，
  // 里面的 SVG 用 width/height 100% 填满。之前直接给 svg 设 `height: auto`，
  // 宿主里没按 viewBox 换算，结果图只渲染出 430×260、四周全是空白。
  return h(
    'div',
    { key: 'radar', style: { width: '100%', aspectRatio: `${w} / ${hgt}`, margin: '2px 0 4px' } },
    h(
      'svg',
      {
        viewBox: `0 0 ${w} ${hgt}`,
        preserveAspectRatio: 'xMidYMid meet',
        style: { display: 'block', width: '100%', height: '100%' },
      },
      ...parts,
    ),
  )
}

/**
 * 把「此刻」的情绪投影转成雷达的轴：只留**此刻有数据的词**（在 points 里），
 * 顺序按内核词表全序（词表缺省时退回点的顺序），每根轴带自己的固定色与悬浮说明。
 *
 * 有没有数据以投影给的点为准（内核已按 emotionFloor 筛过），面板不自己定第二道门槛。
 * 这里只负责准备数据，画图交给上面的 `RadarChart`（和人设共用）。
 */
function emotionAxes(
  words: string[],
  points: {
    word: string
    strength: number
    inner?: string
    because?: string
    count?: number
    lastAt?: number
  }[],
): RadarAxis[] {
  const byWord = new Map(points.map((point) => [point.word, point]))
  const clamp01 = (value: number): number => Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0))
  const wordOrder = words.length > 0 ? words : points.map((point) => point.word)
  return wordOrder
    .filter((word) => byWord.has(word))
    .map((word) => {
      const point = byWord.get(word)
      const strength = clamp01(point?.strength ?? 0)
      return {
        label: word,
        value: strength,
        color: emotionColor(word),
        tip: [
          `${word}　强度 ${strength.toFixed(2)}（0–1）`,
          point?.inner === undefined || point.inner === '' ? '' : point.inner,
          point?.because === undefined || point.because === ''
            ? '为什么这么高：这一条是升级前点起来的，当时没记下缘由。'
            : `为什么这么高：最近一次是「${point.because}」。`,
          point === undefined
            ? ''
            : `这一段被点起过 ${point.count ?? 0} 次${point.lastAt === undefined ? '' : `，最近一次 ${hhmm(point.lastAt)}`}。`,
        ].filter((line): line is string => line !== ''),
      }
    })
}

/** 时间戳 → `14:32`（不走 toLocaleTimeString：面板不该被运行环境的语言/时区设置改写格式）。 */
function hhmm(at: number | undefined): string {
  if (at === undefined || !Number.isFinite(at) || at <= 0) return ''
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 这个元素（或它内部真正做截断的那一块）**到底有没有被省略号吃掉**。
 *
 * 为什么要实测而不是看配置：`-webkit-line-clamp: 2` 挂在每个条目上，但短的那几条根本
 * 没被裁——配置在、省略没发生。那时还弹浮层，弹出来的是一模一样的内容，纯粹挡视线。
 *
 * 判据用 `scrollWidth/Height` 与 `clientWidth/Height` 的差（留 1px 容差，
 * 有些浏览器会因为舍入差一点点）。SVG 元素没有这两个属性，直接跳过——图表标签的
 * 说明是靠 `hoverTip` 无条件弹的，不归这条规则管。
 */
function isTruncated(root: Element): boolean {
  const nodes: Element[] = [root, ...Array.from(root.querySelectorAll('*'))]
  for (const node of nodes) {
    const box = node as { scrollWidth?: number; clientWidth?: number; scrollHeight?: number; clientHeight?: number }
    if (typeof box.scrollWidth !== 'number' || typeof box.clientWidth !== 'number') continue
    if (box.scrollWidth > box.clientWidth + 1) return true
    if (typeof box.scrollHeight === 'number' && typeof box.clientHeight === 'number') {
      if (box.scrollHeight > box.clientHeight + 1) return true
    }
  }
  return false
}

/**
 * 图表元素怎么"悬浮出说明"。
 *
 * 复用 `?` 徽标那套浮层（同一处渲染、同一套"移走立刻消失"），只是把触发点从图标换成
 * 图表元素本身：玫瑰的扇区、雷达的顶点、心境那几条都能挂。
 * 坐标取元素的实时视口位置，靠右往左让、靠下往上让，免得浮层被裁掉。
 */
function hoverTip(lines: string[]): { onMouseEnter: (event: unknown) => void; onMouseLeave: () => void } {
  return {
    onMouseEnter: (event: unknown) => {
      const target = (event as { currentTarget?: unknown })?.currentTarget
      const rect = (
        target as { getBoundingClientRect?: () => { left: number; top: number; bottom: number } }
      )?.getBoundingClientRect?.()
      if (rect === undefined) return
      setTip({
        lines,
        x: Math.max(8, Math.min(rect.left, window.innerWidth - 360)),
        y: Math.min(rect.bottom + 6, window.innerHeight - 140),
        pinned: false,
      })
    },
    onMouseLeave: () => {
      if (tipState !== undefined && !tipState.pinned) setTip(undefined)
    },
  }
}

/**
 * 只在**真的被裁掉**时才弹的悬浮（内容类条目用它）。
 *
 * 规则：配了 `line-clamp` 不等于被裁——短的条目本来就装得下，这时弹出来只是把同一段话
 * 再说一遍，还挡视线。所以进鼠标的那一刻实测一次（见 `isTruncated`），没裁就什么都不弹。
 * 说明类悬浮（图表标签、轴含义、徽标）仍然用 `hoverTip`：它们弹的不是重复内容。
 */
function hoverTipIfClamped(lines: string[]): { onMouseEnter: (event: unknown) => void; onMouseLeave: () => void } {
  const base = hoverTip(lines)
  return {
    onMouseEnter: (event: unknown) => {
      const target = (event as { currentTarget?: Element | null })?.currentTarget
      if (!target) return
      if (!isTruncated(target)) return
      base.onMouseEnter(event)
    },
    onMouseLeave: base.onMouseLeave,
  }
}

/**
 * 把 0–1 的刻度翻成一句人话：0.5 附近算"正常"，两侧各给一个方向词。
 *
 * 面板上光有 0.30 / 0.70 这些数字，读者判断不了"这是多还是少、偏哪边"——
 * 所以每根轴都要配一个词（偏长 / 偏冷 / 偏铺垫 / 只答所问）。
 */
function voiceWord(value: number, low: string, high: string): string {
  if (value >= 0.6) return high
  if (value <= 0.4) return low
  return '正常'
}

/** 带正负号的数值（效价那种 −1～1 的）。 */
function signed(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}`
}

/** 时间戳 → `2026-11-05`（不用 toLocaleDateString：面板不该被运行环境的语言设置影响）。 */
function dayOf(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  const date = new Date(at)
  const pad = (value: number): string => (value < 10 ? `0${value}` : String(value))
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 一根横条：`value` 落在 `[min, max]` 上的位置。
 *
 * `band` 是"允许漂移的带宽"（说话习惯那种 0.5±0.2）——它在轨道里画成一段半透明区间，
 * 于是"现在偏了多少、还能偏多远"一眼能看出来，不用读数字。
 */
function Bar(props: {
  name: string
  value: number
  min?: number
  max?: number
  band?: { center: number; half: number }
  /** 一条额外刻线（比如人设的"出厂 0.5"），画在条的最上层。 */
  tick?: number
  /** 悬浮说明：这一项是什么、这个值是怎么来的。 */
  tip?: string[]
  fmt?: (value: number) => string
}): unknown {
  const min = typeof props.min === 'number' ? props.min : 0
  const max = typeof props.max === 'number' ? props.max : 1
  const span = max - min === 0 ? 1 : max - min
  // 值 → [0,1] 的比例。图里所有位置都从这一个函数算，免得条和刻度各算一套。
  const ratio = (value: number): number => Math.max(0, Math.min(1, (value - min) / span))
  const at = (value: number): string => `${ratio(value) * 100}%`

  const layers: unknown[] = [h('div', { key: 'track', style: S.barTrack })]
  // 允许漂移的带宽**只画两条边界刻度**，不画成一段色块。
  // 画成色块时，带内（0.3–0.7）比带外更"实"，于是填充条看起来像延长到了 0.7，
  // 右边剩下的那点就觉得不够 0.33（用户就是照这个问的）；而「此刻」那四条没有带宽，
  // 两张卡于是像两套皮。现在两边共用同一条轨道、同一套填充，带宽只剩两道细刻度。
  if (props.band !== undefined) {
    const lo = ratio(props.band.center - props.band.half)
    const hi = ratio(props.band.center + props.band.half)
    layers.push(h('div', { key: 'lo', style: { ...S.bandTick, left: `${lo * 100}%` } }))
    layers.push(h('div', { key: 'hi', style: { ...S.bandTick, left: `${hi * 100}%` } }))
  }
  // 跨零的量（效价 −1～1）从**中间**往两边长，并画一条零刻度：
  // 否则 −1 那半截看着像"没走完的空档"，+0.06 也被画成半个条（用户就是照这个问"最大应该是 1 吧"）。
  if (min < 0 && max > 0) {
    const from = ratio(Math.min(0, props.value))
    const to = ratio(Math.max(0, props.value))
    // 值贴着 0 时宽度会小到看不见，给 1.2% 的下限，让它至少还是"零刻度旁边的一点"，而不是消失
    layers.push(h('div', { key: 'fill', style: { ...S.barFill, left: `${from * 100}%`, width: `${Math.max((to - from) * 100, 1.2)}%` } }))
    layers.push(h('div', { key: 'mid', style: { ...S.barMid, left: at(0) } }))
  } else {
    layers.push(h('div', { key: 'fill', style: { ...S.barFill, width: at(props.value) } }))
  }
  // 额外刻线画在最上层：它要说的是"出厂线在哪"，被填充条压住就没意义了
  if (typeof props.tick === 'number') {
    layers.push(
      h('div', { key: 'tick', style: { ...S.bandTick, left: at(props.tick), background: 'rgba(130,130,140,0.8)' } }),
    )
  }

  return h(
    'div',
    { style: S.barRow, ...(props.tip === undefined ? {} : hoverTip(props.tip)) },
    h(
      'div',
      { key: 'label', style: S.barLabel },
      h('span', { key: 'n' }, props.name),
      h('span', { key: 'v', style: S.barValue }, props.fmt === undefined ? props.value.toFixed(2) : props.fmt(props.value)),
    ),
    h('div', { key: 'wrap', style: S.barWrap }, ...layers),
  )
}

/**
 * 给视图补上缺的字段。
 *
 * 为什么需要：**宿主那半边改了、而会话还没重启**时，客户端拿到的仍是旧视图（没有 mood / longGroups 这些新字段），
 * 页面会直接崩在 `view.longGroups.map` 上。缺字段就按"没有"处理，比让整页白屏好得多。
 */
function normalizeView(view: MindView): MindView {
  return {
    ...view,
    emotions: Array.isArray(view.emotions) ? view.emotions : [],
    sections: Array.isArray(view.sections) ? view.sections : [],
    longGroups: Array.isArray(view.longGroups) ? view.longGroups : [],
    memoryKinds: Array.isArray(view.memoryKinds) ? view.memoryKinds : [],
    sessionMemory: Array.isArray(view.sessionMemory) ? view.sessionMemory : [],
    history: Array.isArray(view.history) ? view.history : [],
  }
}

/**
 * 旧视图的提示语。
 *
 * 此刻与人设那两张卡的数字来自**后加的**字段（`mood` / `voice`）。宿主那半边换了、而会话没重启时，
 * 客户端拿到的仍是旧视图：这几个字段根本不存在。
 *
 * 第一版在这里填了 0 和 0.5 当兜底，于是页面上出现了一排**看着很正常、其实是编出来的数字**——
 * 用户拿截图来问"这四条是什么"，我才发现它骗了人。宁可什么都不画，直说"重启这个会话之后才有"。
 */
const STALE_HOST = '页面还是旧版本，重启这个会话之后这里才会有数。'

/** 一条记忆：类型徽标 + 来源 + 正文 + 凭什么记着。 */
function MemoryRow(props: { entry: MemoryRowView }): unknown {
  const raw = props.entry
  /**
   * 缺字段按"没有"处理（旧宿主不送 `quote` / `orphaned`）。
   *
   * 这个文件和宿主不是同一个发布节奏：宿主改了、页面没刷新时，
   * 拿到的仍是旧视图。缺字段就崩在 `entry.quote.length` 上不值得——
   * 按"没有出处"画，比整页白屏好得多（`normalizeView` 那条说明是同一回事）。
   */
  const entry = { ...raw, quote: raw.quote ?? '', orphaned: raw.orphaned ?? false }
  const meta: unknown[] = []
  // "被翻到"而不是"取回"：后者是内部动词（recall 的直译），给人看不像话
  if (entry.hits > 0) meta.push(h('span', { key: 'hits', style: S.memMeta }, `被翻到 ${entry.hits} 次`))
  if (dayOf(entry.at) !== '') meta.push(h('span', { key: 'day', style: S.memMeta }, dayOf(entry.at)))

  // 三档来源：它自己记的 / 收尾时按规则拼的 / 听来的原话。拼的那一档**不能算它说的**，
  // 也不能混进"听来的原话"里——用户一眼就能认出机器味的句子（v2.2）。
  const src =
    entry.origin === 'self'
      ? { label: '它自己记的', style: S.srcSelf }
      : entry.origin === 'digest'
        ? { label: '收尾时拼的', style: S.srcHeard }
        : { label: '听来的原话', style: S.srcHeard }

  // "因为什么记着"从常显改成**悬浮**：面板上每条记忆都多一行「因为：它自己记下的」，
  // 四条就把一屏吃掉，而那行几乎从不提供新信息（"它自己记的"徽标已经说过一遍）。
  // 内容没删——鼠标移上去还在。
  const tip = [
    entry.text,
    entry.quote === '' ? '' : `出处：${entry.quote}`,
    entry.orphaned ? '出处已经找不到了（原文被压缩或归档）' : '',
    entry.because === '' ? '' : `因为：${entry.because}`,
    ...(entry.hits > 0 ? [`被翻到过 ${entry.hits} 次`] : []),
    ...(dayOf(entry.at) === '' ? [] : [`记于 ${dayOf(entry.at)}`]),
  ].filter((line): line is string => line !== '')

  /**
   * 出处那一行（2026-12-10）。
   *
   * ## 为什么只在**悬停**时给全文
   *
   * 出处是**证据**，不是内容。每条都摊开显示会把一屏吃掉，
   * 而九成时候用户只想知道"它记得什么"。
   *
   * ## 但**没有出处要说出来**
   *
   * 老条目（v2.x 及以前）和规则拼的 `digest` 都没有原话。老实标一句
   * 「早先记的，没有出处」，比什么都不说好——至少用户知道这条没法核对。
   *
   * ## 孤儿条目要显眼
   *
   * 出处失效了（原文被压缩/归档/清掉），这条记忆已经没法核对，
   * 而且**它不进召回**。标出来，用户才知道为什么它好像"不被用"。
   */
  const provenance =
    entry.orphaned === true
      ? h('div', { key: 'prov', style: S.memOrphan }, '出处找不到了——原文被压缩或归档，这条不会被翻出来用')
      : entry.quote === ''
        ? h('div', { key: 'prov', style: S.memNoQuote }, '早先记的，没有出处')
        : null

  return h(
    'li',
    // 正文不截断时不弹（弹出来只是把同一段话再说一遍）；将来若给它加 clamp，这条自动生效
    { style: S.memRow, ...hoverTipIfClamped(tip) },
    h(
      'div',
      { key: 'top', style: S.memTop },
      h('span', { key: 'kind', style: S.badge }, entry.label),
      h('span', { key: 'src', style: src.style }, src.label),
      // 次数与日期推到行尾：它们不该跟正文抢注意力
      h('span', { key: 'sp', style: { marginLeft: 'auto' } }),
      ...meta,
    ),
    h('div', { key: 'text', style: S.memText }, entry.text),
    provenance,
  )
}

/** 折叠组下面那句说明：同一档含义只在这里说一次。 */
// 这些是给人看的说明，不是字段解释：一律用"会话/这一段"这些日常说法，
// 不出现"工作区""老档案""scope"这种内部词。
const FOLD_NOTE: Record<MemoryGroupView['scope'], string> = {
  here: '这一段对话里记下的（只增不改）。',
  elsewhere: '别的会话里记下的，看得见，但不是这一段说过的话。',
}

/**
 * 一组记忆的组头该写什么。
 *
 * 2026-11-26：记忆只有一棵树（工作区 1:N 会话，会话 1:N 记忆），所以分组就是会话。
 * 组标题 = 把那个会话的名字查出来（`sessionTitle`），查不到就用短 id，**不编**。
 * 「早先的」那一组是迁移时归位的旧条目（它们没有会话可归属），如实标出来。
 */
function groupHeadOf(
  ctx: ClientCtx | undefined,
  group: MemoryGroupView,
): { title: string; badge?: string } {
  if (group.scope === 'here') return { title: '这一段', badge: '当前会话' }
  // 迁移时归到 `legacy` 会话的那批：标题由宿主给成「早先的」，这里只补徽标。
  if (group.key === 'legacy') return { title: group.label, badge: '早先的' }
  const title = sessionTitle(ctx, group.key) ?? `会话 ${group.label}`
  return { title, badge: '别的会话' }
}

/**
 * 可折叠的一段（「当前想法」按项目 / 按会话折叠就是用这个）。
 *
 * 为什么不用 `<details>`：页面每 2 秒重渲染一次，`open` 作为属性会被 React 每次写回原值，
 * 用户刚展开的那一组会被自动合上。折叠状态必须攥在自己手里。
 *
 * `badge` 与 `subtitle` 是给"这一组凭什么算一组"用的：绑了工作区的组，标题就是项目路径；
 * 未分组会话的组，标题是那个会话的名字，再用徽标说明"它是因为会话没选工作区才单独成组的"。
 */
function Fold(props: {
  id: string
  title: string
  count: number
  badge?: string
  subtitle?: string
  note?: string
  defaultOpen?: boolean
  children: unknown[]
}): unknown {
  const [open, setOpen] = react.useState<boolean>(props.defaultOpen === true)
  return h(
    'div',
    { key: props.id, style: S.fold },
    h(
      'div',
      { key: 'head', style: S.foldHead, onClick: () => setOpen(!open) },
      // 三角和标题必须在**同一个** span 里：`foldHead` 是两头布局（space-between），
      // 三个并列的孩子会把标题挤到正中间——用户看到的就是"工作区名字居中"。
      h(
        'span',
        { key: 'label', style: S.foldLabel },
        h('span', { key: 'caret', style: S.foldCaret }, open ? '▾' : '▸'),
        h('span', { key: 'title', style: S.foldTitle }, props.title),
        props.badge === undefined ? null : h('span', { key: 'badge', style: S.foldBadge }, props.badge),
      ),
      h('span', { key: 'count', style: S.foldCount }, `${props.count} 条`),
    ),
    props.subtitle === undefined ? null : h('p', { key: 'sub', style: S.foldSub }, props.subtitle),
    open ? h('div', { key: 'body', style: S.foldBody }, ...props.children) : null,
    props.note === undefined ? null : h('p', { key: 'note', style: S.foldNote }, props.note),
  )
}

/**
 * 数值怎么读。
 *
 * 这几行是**刻度说明**（UI 帮助文本），不是它的状态内容，所以放在客户端。
 *
 * 第一版是页面底部一张常驻的"数值怎么读"卡，太长、也没人愿意每次往下翻，
 * 现在改成标题右侧那个小问号，悬浮/点一下才展开，而且**分成两组**：
 * 看「此刻」的时候只解释心情那些数，看「人设」的时候只解释语气那些数。
 *
 * 以后要挪进 core 的视图模型里，让 `/mind` 命令和这个页面共用一份——现在是两处措辞，
 * 迟早会漂。
 */
/**
 * 「此刻」这块说的是什么。
 *
 * 用户在 m06561 点明过：这两块说明应该是**这个数值系统的介绍**（它由哪些项构成、
 * 每个数的区间与口径），不是评论。所以只写"是什么、有几项、区间多少"，
 * 评价性的句子一律不写。
 */
const TIP_NOW = [
  '「此刻」是变得快的两类：心境（三条进度条）和情绪（雷达图）。',
  '心境：效价（难受↔舒服）、唤醒（松↔紧）、支配感（使不使得上劲）——是这一整段过得怎么样，比单次情绪慢得多。',
  '情绪：每一根轴是一个情绪，刻度 0–1；只画此刻在的情绪，所以轴的数量会变；颜色固定，同一个词永远同一种颜色。',
  '「这一轮」那行不是新的数值，是此刻的情绪合成的档位（松 / 正常 / 紧）——也就是注入里会怎么说。',
]
const TIP_PERSONA = [
  '「人设」是变得慢的两类：性格（五条行为条）和说话习惯（六轴雷达图）。',
  '性格：不是它自己说的，是从实际做的事里数出来的；每条带证据数，不到 3 条就标"证据不足"。',
  '说话习惯：六根轴出厂都是 0.50，灰虚线＝出厂形状、蓝实线＝现在；按周慢慢漂。',
  '鼠标放到条、顶点或轴端文字上：这一项是什么、现在的值、它是被什么推动的。',
]

/**
 * 刻度说明浮层：状态提到**模块级**，浮层由页面根部统一画一次。
 *
 * 为什么不能画在卡片里面（第一版就是这样，被用户逮到"这个面板显示在饼状图下方了"）：
 * 浮层是 `position: fixed`，但卡片里只要有任何一个祖先建了层叠上下文（`opacity<1`、
 * `transform`、`will-change` 都算），`z-index: 9999` 就只在这个上下文里比大小 —— 于是它
 * 被卡片外面的饼图盖住。把浮层挂成页面根部的最后一个孩子，它就在所有卡片之上，
 * 也不再受滚动容器裁剪。
 */
interface TipState {
  lines: string[]
  x: number
  y: number
  /** 点开过就"钉住"：鼠标移开也不关，再点一下或按 Esc 才关（触屏上 tap 不会有 mouseenter）。 */
  pinned: boolean
}
let tipState: TipState | undefined
const tipWatchers = new Set<() => void>()

function setTip(state: TipState | undefined): void {
  tipState = state
  for (const notify of tipWatchers) notify()
}

function useTip(): TipState | undefined {
  // 客户端的 `react` 是运行时 require 来的，类型上只暴露了"直接给值"这一种 setter；
  // 这里要用更新函数（否则闭包里的旧值会让它永远停在 1），所以把类型放宽一下。
  const [, force] = react.useState<number>(0) as [number, (next: number | ((n: number) => number)) => void]
  react.useEffect(() => {
    const notify = (): void => force((n: number) => n + 1)
    tipWatchers.add(notify)
    return () => {
      tipWatchers.delete(notify)
    }
  }, [])
  return tipState
}

/**
 * 页面根部画一次：没有开着的说明就什么都不画。
 *
 * 参数是页面那边订阅到的值，而不是模块里的 `tipState`——因为**必须有人订阅**才会重画：
 * 第一版只让那张小问号图标订阅，于是鼠标移进/移出只是图标自己重画，浮层得等页面
 * 因为 2 秒轮询或会话事件重画时才跟上，看着就是"要等一会才出来、移走也不立刻消失"。
 */
function tipLayer(state: TipState | undefined): unknown {
  if (state === undefined) return null
  return h(
    'div',
    { key: 'tiplayer', style: { ...S.tipPanel, left: `${state.x}px`, top: `${state.y}px` } },
    ...state.lines.map((line, index) => h('div', { key: `t${index}`, style: S.tipLine }, line)),
  )
}

/** Esc 关掉钉住的说明。装一次即可，`apply` 里调。 */
function installTipEscape(): void {
  const doc = (globalThis as { document?: { addEventListener?: unknown } }).document
  const listen = doc?.addEventListener as ((type: string, fn: (event: unknown) => void) => void) | undefined
  listen?.('keydown', (event: unknown) => {
    if ((event as { key?: string })?.key === 'Escape' && tipState !== undefined) setTip(undefined)
  })
}

/**
 * 标题右侧那个小问号：悬浮（或点一下钉住）才把说明展开。
 *
 * 只负责图标本身 —— 浮层在 `tipLayer()` 里画。坐标用按钮的实时视口位置，
 * 靠右时往左让一点，免得浮层跑出屏幕。
 */
function Tip(props: { lines: string[] }): unknown {
  // 订阅一下，好让"钉住期间点第二次"能正确关掉
  useTip()
  const at = (event: unknown): { x: number; y: number } | undefined => {
    const target = (event as { currentTarget?: unknown })?.currentTarget
    const rect = (target as { getBoundingClientRect?: () => { left: number; bottom: number } })?.getBoundingClientRect?.()
    if (rect === undefined) return undefined
    return { x: Math.max(8, Math.min(rect.left, window.innerWidth - 350)), y: rect.bottom + 6 }
  }
  const open = (event: unknown, pinned: boolean): void => {
    const spot = at(event)
    if (spot === undefined) return
    const same = tipState !== undefined && tipState.pinned === pinned && tipState.lines === props.lines
    // 已经钉住时再点一次 = 关掉
    setTip(same && pinned ? undefined : { lines: props.lines, ...spot, pinned })
  }
  return h(
    'span',
    {
      key: 'tipWrap',
      style: S.tipWrap,
      onMouseLeave: () => {
        if (tipState !== undefined && !tipState.pinned) setTip(undefined)
      },
    },
    h(
      'span',
      {
        key: 'icon',
        style: S.tipIcon,
        onMouseEnter: (event: unknown) => open(event, false),
        // 点一下钉住（触屏上 tap 不一定先来 mouseenter；做成"点了就没了"反而更糟）
        onClick: (event: unknown) => open(event, true),
      },
      '?',
    ),
  )
}

/**
 * 分段切换（2026-12-22 新增，参考用户给的「单行滚动 / 多行显示」样式）。
 *
 * 这是**公共组件**：心念弹窗当前/历史用它，将来会话顶部的统计页也可复用。
 * 不在调用处各写一个两段按钮——那种复制品过两步就会各有各的圆角与字号。
 */
function Segmented<T extends string>(props: {
  options: readonly { value: T; label: string }[]
  value: T
  onChange: (value: T) => void
  ariaLabel?: string
}): unknown {
  return h(
    'div',
    { role: 'tablist', 'aria-label': props.ariaLabel, style: S.segmented },
    ...props.options.map((option) =>
      h(
        'button',
        {
          key: option.value,
          type: 'button',
          role: 'tab',
          'aria-selected': props.value === option.value,
          style: { ...S.segment, ...(props.value === option.value ? S.segmentOn : {}) },
          onClick: () => props.onChange(option.value),
        },
        option.label,
      ),
    ),
  )
}

/** 时间戳 → `MM-DD HH:mm` 或 `HH:mm`（不走 toLocale：面板不该被系统语言设置改写格式）。 */
function stampOf(at: number, withDate: boolean): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  return withDate ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hm}` : hm
}

/** 三类固定轴（心境 / 性格 / 说话习惯）的历史曲线配色：同一根轴永远同一个颜色。 */
const MOOD_AXIS_COLORS: Record<'valence' | 'arousal' | 'dominance', string> = {
  valence: '#5A78C8',
  arousal: '#D08A3C',
  dominance: '#3FA98B',
}
const CHARACTER_AXIS_COLORS: Record<string, string> = {
  conscientiousness: '#5A78C8',
  stability: '#3FA98B',
  openness: '#D08A3C',
  extraversion: '#B96BB4',
  agreeableness: '#C4603C',
}
const VOICE_AXIS_COLORS: Record<string, string> = {
  brevity: '#5A78C8',
  warmth: '#D08A3C',
  directness: '#3FA98B',
  initiative: '#B96BB4',
  rigor: '#C4603C',
  candor: '#6E5470',
}

interface TrendSeries {
  label: string
  color: string
  values: number[]
}

/**
 * 折线图（2026-12-22 新增）。**公共组件**：四类历史曲线与将来统计页的曲线都用这一份。
 *
 * - 输入是等长的「时间 + 来源 + 多条序列」；多于 `maxPoints` 时均匀抽稀（保留首尾）；
 * - x 轴是**真实时间**（不是"第几个点"）：隔得久的两次变化在图上就是隔得远；
 * - 每个采样列是一条透明热区，悬浮显示这一刻的**全部系列值**与**来源**；
 * - y 轴范围由调用方给（心境的效价 −1～1、其余 0～1 或 0.5±漂移），不自动缩放——
 *   人设每步只动 0.01，自动缩放会把微小的漂移画成过山车。
 */
function TrendChart(props: {
  times: number[]
  series: TrendSeries[]
  min: number
  max: number
  baseline?: number
  /** 与 times 对齐：每条记录的来源（为什么变）。 */
  sources?: string[]
  yFormat?: (value: number) => string
  emptyText?: string
  maxPoints?: number
}): unknown {
  const allTimes = props.times
  if (allTimes.length === 0 || props.series.length === 0) {
    return h('p', { key: 'empty', style: S.sub }, props.emptyText ?? '还没有历史记录。')
  }
  const total = allTimes.length
  const maxPoints = Math.max(2, props.maxPoints ?? 90)
  let indices = allTimes.map((_, index) => index)
  if (total > maxPoints) {
    const picked: number[] = []
    const step = (total - 1) / (maxPoints - 1)
    for (let i = 0; i < maxPoints; i += 1) picked.push(Math.round(i * step))
    picked[picked.length - 1] = total - 1
    indices = [...new Set(picked)]
  }
  const times = indices.map((index) => allTimes[index] as number)
  const series = props.series.map((item) => ({
    label: item.label,
    color: item.color,
    values: indices.map((index) => {
      const value = item.values[index]
      return typeof value === 'number' && Number.isFinite(value) ? value : 0
    }),
  }))
  const min = Number.isFinite(props.min) ? props.min : 0
  const max = Number.isFinite(props.max) && props.max > min ? props.max : min + 1
  const fmt = props.yFormat ?? ((value: number) => value.toFixed(2))

  const w = 440
  const hgt = 210
  const padL = 36
  const padR = 10
  const padT = 10
  const padB = 24
  const plotW = w - padL - padR
  const plotH = hgt - padT - padB
  const t0 = times[0] as number
  const t1 = times[times.length - 1] as number
  const span = t1 - t0
  const xAt = (index: number): number =>
    times.length === 1
      ? padL + plotW / 2
      : padL + (span > 0 ? (((times[index] as number) - t0) / span) * plotW : (index / (times.length - 1)) * plotW)
  const yAt = (value: number): number => {
    const clamped = Math.max(min, Math.min(max, value))
    return padT + (1 - (clamped - min) / (max - min)) * plotH
  }

  const parts: unknown[] = []
  const ticks = [min, (min + max) / 2, max]
  for (const value of ticks) {
    parts.push(
      h('line', {
        key: `grid${value}`,
        x1: padL,
        y1: yAt(value),
        x2: padL + plotW,
        y2: yAt(value),
        stroke: 'rgba(140,140,150,0.18)',
        strokeWidth: 1,
      }),
    )
    parts.push(
      h(
        'text',
        {
          key: `gy${value}`,
          x: padL - 6,
          y: yAt(value) + 3.5,
          fontSize: 10,
          fill: '#9ca3af',
          textAnchor: 'end',
        },
        fmt(value),
      ),
    )
  }
  if (typeof props.baseline === 'number' && props.baseline >= min && props.baseline <= max) {
    parts.push(
      h('line', {
        key: 'baseline',
        x1: padL,
        y1: yAt(props.baseline),
        x2: padL + plotW,
        y2: yAt(props.baseline),
        stroke: 'rgba(140,140,150,0.5)',
        strokeWidth: 1,
        strokeDasharray: '4 3',
      }),
    )
  }
  // x 轴只标首尾（中间留白）：时间格式跟着跨度走——超过一天带日期，一天内只写时刻。
  const withDate = span > 86_400_000
  parts.push(
    h(
      'text',
      { key: 'x0', x: times.length === 1 ? padL + plotW / 2 : padL, y: hgt - 6, fontSize: 10, fill: '#9ca3af', textAnchor: times.length === 1 ? 'middle' : 'start' },
      stampOf(t0, withDate),
    ),
  )
  if (times.length > 1) {
    parts.push(
      h(
        'text',
        { key: 'x1', x: padL + plotW, y: hgt - 6, fontSize: 10, fill: '#9ca3af', textAnchor: 'end' },
        stampOf(t1, withDate),
      ),
    )
  }

  series.forEach((item, si) => {
    const points = item.values.map((value, i) => `${xAt(i).toFixed(1)},${yAt(value).toFixed(1)}`).join(' ')
    parts.push(
      h('polyline', {
        key: `s${si}`,
        points,
        fill: 'none',
        stroke: item.color,
        strokeWidth: 1.7,
        strokeLinejoin: 'round',
        strokeLinecap: 'round',
      }),
    )
    item.values.forEach((value, i) => {
      parts.push(h('circle', { key: `p${si}-${i}`, cx: xAt(i), cy: yAt(value), r: 2, fill: item.color }))
    })
  })

  // 每一列一个透明热区：悬浮时把这一列的**所有值**和来源一起给出。
  // 边界取相邻点的中点——按等宽列铺会在间隔不等时互相盖住， hover 到后画的那列上。
  times.forEach((time, i) => {
    const left = i === 0 ? padL : (xAt(i - 1) + xAt(i)) / 2
    const right = i === times.length - 1 ? padL + plotW : (xAt(i) + xAt(i + 1)) / 2
    const x0 = times.length === 1 ? padL + plotW / 2 - 40 : left
    const colW = times.length === 1 ? 80 : Math.max(1, right - left)
    const source = props.sources?.[indices[i] as number] ?? ''
    const lines = [
      stampOf(time, true),
      `来源：${source === '' ? '这条记录没有来源' : source}`,
      ...series.map((item) => `${item.label} ${fmt(item.values[i] as number)}`),
    ]
    parts.push(
      h('rect', {
        key: `h${i}`,
        x: x0,
        y: padT,
        width: colW,
        height: plotH,
        fill: 'transparent',
        ...hoverTip(lines),
      }),
    )
  })

  const legend = h(
    'div',
    { key: 'legend', style: S.chartLegend },
    ...series.map((item, index) =>
      h(
        'span',
        { key: `lg${index}`, style: S.legendItem },
        h('span', { style: { ...S.legendDot, background: item.color } }),
        item.label,
      ),
    ),
  )
  return h(
    'div',
    { key: 'trend' },
    h(
      'div',
      { style: { width: '100%', aspectRatio: `${w} / ${hgt}`, margin: '2px 0 4px' } },
      h(
        'svg',
        {
          viewBox: `0 0 ${w} ${hgt}`,
          preserveAspectRatio: 'xMidYMid meet',
          style: { display: 'block', width: '100%', height: '100%' },
        },
        ...parts,
      ),
    ),
    legend,
  )
}

/** 中间那一栏的状态页：一句话现状 + 四区，外加"没话说"时的自查线索。 */
function MindPage(props: { sessionId?: string; ctx?: ClientCtx }): unknown {
  // 正常情况下来自座位注入（见 `apply` 里的 `inject`）；真拿不到就按"没有状态"如实显示，不编。
  const ctx = props?.ctx as ClientCtx
  const [found, setFound] = react.useState<{ sessionId: string; view: MindView } | undefined>(undefined)
  const [seen, setSeen] = react.useState(false)
  // 页面自己也订阅一遍说明浮层的状态：浮层是这一页画的，不订阅就得等下一次轮询才跟上
  // （用户原话："不是悬浮后立刻显示的，而是要等一会，而且鼠标移走也不会立刻消失"）。
  const tip = useTip()

  react.useEffect(() => {
    let alive = true
    const refresh = (): void => {
      if (!alive) return
      setFound(resolveSession(ctx, props?.sessionId))
      setSeen(true)
    }
    refresh()
    const off = subscribe(ctx, refresh)
    // 兜底轮询：万一套位的订阅口以后变了形状，页面也不会僵在那里（2 秒一次，纯本地读，零网络）。
    const timer = window.setInterval(refresh, 2000)
    return () => {
      alive = false
      off()
      window.clearInterval(timer)
    }
  }, [ctx, props?.sessionId])

  // 页面顶部只留标题：会话 id 前缀、折叠了多少事件、"不进对话"这类都是内部说明，
  // 不是给读者看的（用户点名删掉）。空状态的说明留在各卡片里，哪儿缺就说哪儿。
  const head = h('header', { key: 'head', style: S.head }, h('h1', { key: 't', style: S.title }, '心念'))

  /**
   * 页面按**用途**分三个 tab：此刻（状态）/ 想法（桌面 + 这段的流水账）/ 记忆（要自己查的那批）。
   *
   * 为什么分：内容一多，一屏同时挤着图表、记忆、日记、内心记录，既扫不出重点也不好找东西。
   * tab 先把用途分开，块内再折叠（`Fold`）——层级只有两级，不玩第三级。
   */
  const [tab, setTab] = react.useState<string>('now')
  // 「人设」页里当前值 / 历史曲线（2026-12-22）。默认看当前值——历史是补充视图。
  const [personaMode, setPersonaMode] = react.useState<'now' | 'history'>('now')
  // 两页（2026-11-25 用户："一个 tab 是数据统计类的，一个是文字类的记忆等数据"）
  const tabData: unknown[] = []
  const tabMemory: unknown[] = []
  const body: unknown[] = []
  if (!seen) {
    body.push(h('p', { key: 'reading', style: S.sub }, '正在读…'))
  } else if (found === undefined) {
    body.push(
      h(
        'section',
        { key: 'none', style: S.card },
        h('h2', { key: 'h', style: S.cardTitle }, '这个会话还没有状态'),
        h(
          'ul',
          { key: 'u', style: S.list },
          h('li', { key: 'a' }, '状态在事件提交之后才折叠出来——还没走完一个回合时它就是空的。'),
          h('li', { key: 'b' }, '插件刚装上、或者这个会话是装之前开的（旧会话不会补算）。'),
          h('li', { key: 'c' }, '会话投影没注册上（headless 里看 ~/.dsh/dsh-mind/mind.log 会有记录）。'),
        ),
      ),
    )
  } else {
    const view = normalizeView(found.view)
    // 四区的**文字**仍然来自中枢（措辞只有一处真相）；这里另外把结构化数据画成图。
    const linesOf = (title: string): string[] => {
      const section = view.sections.find((item) => item.title === title)
      return section === undefined ? [] : section.lines
    }
    const asLines = (lines: string[], prefix: string): unknown[] =>
      lines.map((line, index) => h('li', { key: `${prefix}${index}`, style: S.line }, line))

    // 顶部那行 `view.summary`（"焦虑(1.00)、疲惫(1.00)｜张力 0.00"）不画了：
    // 同样的信息在下面饼图与条里本来就有，重复一遍只是噪声（用户 m06561 点名删掉）。

    // 这里原来有个 `legend()`：饼图旁边那串"颜色 + 名字 + 数值"。
    // 情绪改气泡（标签画在泡泡旁边）、人设改刻度条之后，只剩记忆种类那块还有环图，
    // 那条图例已经没有调用点——留着就是一段走不到的代码，删掉。

    // ── ① 此刻：情绪环散点（位置＝哪种、面积＝多强）+ 心境与张力（条）──
    //
    // 这里原来是饼图。饼只能表达"份额"，而这些强度各自独立、加起来不等于 1——
    // 画成扇区等于编一份不存在的比例；而且环永远画满，"整体在变弱"这件事根本画不出来。
    // 把「此刻」的情绪转成雷达的轴：只含此刻有数据的词（在 points 里存在）；
    // 一根都没有时显示空状态，和以前一样。
    const emotionList = emotionAxes(view.emotionWords ?? [], view.emotions)
    const strongest = view.emotions.reduce<{ word: string; strength: number } | null>(
      (best, item) =>
        best === null || item.strength > best.strength ? { word: item.word, strength: item.strength } : best,
      null,
    )
    const nowCard = h(
      'section',
      { key: 'now', style: { ...S.card, marginTop: 0 } },
      h(
        'h2',
        { key: 'h', style: S.cardTitle },
        '此刻',
        h(Tip, { key: 'tip', lines: TIP_NOW }),
        strongest === null
          ? null
          : h(
              'span',
              { key: 'top', style: { ...S.sub, marginLeft: 'auto', fontSize: '11px' } },
              `最强 ${strongest.word} ${strongest.strength.toFixed(2)}`,
            ),
      ),
      // 2026-11-29：「行动卡」（它在做什么 / 下一步 / 卡在哪）删了——
      // 那三行来自思想层，而思想层整个砍掉（用户裁定：只留人设与记忆两块）。
      // 2026-12-18：顺序固定——**进度条在前、图在后**（用户：「两边的顺序都固定一下，
      // 进度条然后是图」）；人设那张卡本来就是条 → 图，两边同构。
      h(
        'h3',
        { key: 'mood-h', style: S.groupTitle },
        '心境',
        h(Tip, {
          key: 'tip',
          lines: [
            '心境：效价 / 唤醒 / 支配感三条进度条——是一整段过得怎么样，不是三种情绪。',
            '效价 −1～1（难受↔舒服），唤醒 0～1（松↔紧），支配感 0～1（使不使得上劲）。',
            '它比单次情绪慢得多（半衰期 12 小时），会自己回落到基线；下面那行「这一轮」是情绪合成的档位，不是它的一维。',
          ],
        }),
      ),
      view.mood === undefined
        ? h('p', { key: 'stale', style: S.hint }, STALE_HOST)
        : h(
            'div',
            { key: 'bars', style: S.bars },
            h(Bar, {
              key: 'v',
              name: '效价',
              value: view.mood.valence,
              min: -1,
              max: 1,
              fmt: signed,
              tip: [
                `效价（−1～1）：方向——左边难受、右边舒服。现在是 ${signed(view.mood.valence)}。`,
                '它不是单独记的：所有被点起的情绪各自往一个方向推，合成一个合力。',
                '负向情绪多，它就往左；正向多，往右。',
              ],
            }),
            h(Bar, {
              key: 'a',
              name: '唤醒',
              value: view.mood.arousal,
              tip: [
                `唤醒（0～1）：松 ↔ 紧。现在是 ${view.mood.arousal.toFixed(2)}。`,
                '事情在推着它走的程度：连着来的一串工具调用、报错、催促会把它顶高；',
                '安静下来（长时间没有新信号）会自己回落。',
              ],
            }),
            h(Bar, {
              key: 'd',
              name: '支配感',
              value: view.mood.dominance,
              tip: [
                `支配感（0～1）：使不使得上劲。现在是 ${view.mood.dominance.toFixed(2)}。`,
                '能不能推动局面：连着失败、被驳回会压低它；自己把问题修好、事情推进会抬高它。',
              ],
            }),
            // 2026-11-29：「张力」那条删了——它读的是思想层的 `tension`，那一层整个砍掉。
            // 2026-12-02：换成**这一轮的档位**。它不是思想层的张力，而是注入里那句话的来源
            // （`tensionOf` 算出来的紧/松），所以它才是"它现在会怎么跟我说话"的答案。
            h(
              'div',
              { key: 'tension', style: S.tensionRow },
              h('span', { key: 'l', style: S.tensionLabel }, '这一轮'),
              h(
                'span',
                { key: 'v', style: Object.assign({}, S.tensionValue, { opacity: view.tension === 'normal' ? 0.55 : 1 }) },
                tensionTextOf(view.tension),
              ),
            ),
          ),
      h(
        'h3',
        { key: 'emotion-h', style: { ...S.groupTitle, marginTop: '12px' } },
        '情绪',
        h(Tip, {
          key: 'tip',
          lines: [
            '情绪：雷达图；一根轴一个情绪词，刻度 0–1，离中心越远越强。',
            '只画此刻在的情绪：没有数据的那根轴不显示，所以轴的数量会变；颜色固定，同一个词永远同一种颜色。',
            '悬浮圆点或名字：它是什么意思、最近因为什么涨起来、这一段被点起过几次。',
          ],
        }),
      ),
      emotionList.length > 0
        ? h(RadarChart, { key: 'emotions', axes: emotionList })
        : h('p', { key: 'calm', style: S.sub }, '此刻没有情绪在。'),
    )

    // ── ② 人设：三条刻度条（当前值 + 出厂线 0.5 + 漂移带 ±drift）──
    //
    // 这里原来也是饼图。三个轴是**各自独立的刻度**（0.30 / 0.62 / 0.70，加起来不等于 1），
    // 画成扇区同样是在编比例。刻度条还多一层用处：能画出"离出厂线多远、还能漂多远"。
    // 出厂基线不进档案（见 types.ts：「出厂基线不在档案里」），所以画的是 0.5 这条出厂线
    // 加允许漂移带，**不编一个"档案基线"**。
    const voice = view.voice
    // 人格文档（2026-12-01 由 `selfPortrait` 换过来）。没写过就是 null——
    // 那时注入侧走六轴兜底，这里如实说"还没写过"，不编一段出来。
    const doc = view.document ?? null
    const docDays = doc === null ? 0 : Math.floor((Date.now() - doc.at) / 86_400_000)
    /**
     * 人设那节的文字行：分成"内核"（内核 / 内核变化历史 / 硬边界）与其余两类。
     *
     * 2026-12-18：用户要人设的另外两项单独成卡。内核三行归「内核」卡；
     * 「语气」那行在雷达已经画出来时不重复，「我是谁」搬到自己的卡。
     * 旧宿主没有 `voice`（没有雷达）时「语气」行仍留在人设卡里，作为唯一信息源。
     */
    const personaLines = linesOf('人设')
    const isKernelLine = (line: string): boolean => line.startsWith('内核') || line.startsWith('硬边界')
    const kernelLines = personaLines.filter(isKernelLine)
    const otherPersonaLines = personaLines.filter(
      (line) => !isKernelLine(line) && !(voice !== undefined && line.startsWith('语气')),
    )
    const personaCard = h(
      'section',
      { key: 'persona', style: { ...S.card, marginTop: 0 } },
      h(
        'h2',
        { key: 'h', style: S.cardTitle },
        '人设',
        h(Tip, { key: 'tip', lines: TIP_PERSONA }),
        voice === undefined
          ? null
          : h(
              'span',
              { key: 'drift', style: { ...S.sub, marginLeft: 'auto', fontSize: '11px' } },
              `出厂 0.50｜可漂 ±${voice.drift.toFixed(2)}`,
            ),
      ),
      voice === undefined
        ? h('p', { key: 'stale', style: S.hint }, STALE_HOST)
        : null,
      // ── 人格五维：**从行为算出来的**，不是它自己说的（2026-11-23）──
      // 每条带证据数：证据 <3 就标"证据不足"。一两次行为就定性，比不写更糟。
      (view.character ?? []).length === 0
        ? null
        : h(
            'div',
            { key: 'bigfive' },
            h(
              'h3',
              { key: 'bh', style: S.groupTitle },
              '性格',
              h(Tip, {
                key: 'tip',
                lines: [
                  '性格回答「它是个什么样的人」：五条都不是它自己说的，是从它实际做的事里数出来的。',
                  '比如"较真"看的是：说完成之前到底跑没跑测试。',
                  '证据不到 3 条就标"证据不足"——一两次行为定不了性，也不会进注入。',
                ],
              }),
            ),
            h(
              'div',
              { key: 'bars', style: S.bars },
              ...(view.character ?? []).map((axis) =>
                h(Bar, {
                  key: axis.key,
                  name: axis.label,
                  value: axis.value,
                  // 一条刻线在 0.5：那是"还不知道它是什么样的人"，不是"中等偏上"
                  tick: 0.5,
                  fmt: () => (axis.evidence < 3 ? '证据不足' : axis.evidence >= 10 ? '证据充足' : `${axis.evidence} 条证据`),
                  tip: [
                    `${axis.label}：${axis.value.toFixed(2)}（0.50 等于"还不知道"）。`,
                    axis.evidence < 3
                      ? `证据只有 ${axis.evidence} 条，还不够下结论——所以它不会出现在注入里。`
                      : `已经有 ${axis.evidence} 条证据，够定性了。`,
                  ],
                }),
              ),
            ),
          ),
      // ── 沟通风格：六根轴（各管一件事，没有"综合分"）──
      // 用雷达是因为这是**少数固定轴**；五维那条用条，因为要同时看证据数。
      voice === undefined
        ? null
        : h(
            'h3',
            { key: 'voice-h', style: { ...S.groupTitle, marginTop: '12px' } },
            '说话习惯',
            h(Tip, {
              key: 'tip',
              lines: [
                '说话习惯：说多少 / 什么口气 / 什么顺序 / 给多大范围 / 验不验 / 认不认错。',
                '六根轴固定，出厂都是 0.50；不是"综合分"，各管一件事。',
                '它按周慢慢漂：每根轴单次只动 0.01，最多离开出厂值 ±漂移半径。',
              ],
            }),
          ),
      voice === undefined
        ? null
        : h(RadarChart, {
            key: 'radar',
            axes: [
              {
                label: '简洁',
                value: voice.brevity,
                note: voiceWord(voice.brevity, '偏长', '偏短'),
                tip: [
                  `简洁：说话说多少。现在是 ${voice.brevity.toFixed(2)}（${voiceWord(voice.brevity, '偏长', '偏短')}）。`,
                  '低（0.3）：背景、权衡、例子都讲一遍；高（0.7）：能一句就一句。',
                  '谁在推它：它自己上一轮说了多少字——超过 1200 字往下压，不到 200 字往上抬。',
                ],
              },
              {
                label: '温度',
                value: voice.warmth,
                note: voiceWord(voice.warmth, '偏冷', '偏暖'),
                tip: [
                  `温度：说话什么口气。现在是 ${voice.warmth.toFixed(2)}（${voiceWord(voice.warmth, '偏冷', '偏暖')}）。`,
                  '低（0.3）：只给事实、不寒暄；高（0.7）：先接住你的情绪再说事。',
                  '谁在推它：你道谢/夸它会暖一点；你驳回或打断它会冷一点。',
                ],
              },
              {
                label: '直给',
                value: voice.directness,
                note: voiceWord(voice.directness, '偏铺垫', '偏直接'),
                tip: [
                  `直给：说话什么顺序。现在是 ${voice.directness.toFixed(2)}（${voiceWord(voice.directness, '偏铺垫', '偏直接')}）。`,
                  '低（0.3）：先铺垫、再给结论；高（0.7）：结论第一、理由随后。',
                  '谁在推它：被驳回 → 少绕弯直接改；同一件事被重复说 → 上一遍没讲清，得铺垫。',
                ],
              },
              {
                label: '主动',
                // 旧宿主没有这一根：按出厂 0.5 显示，而不是画一个 0
                value: voice.initiative ?? 0.5,
                note: voiceWord(voice.initiative ?? 0.5, '只答所问', '会多给一层'),
                tip: [
                  `主动：说话给多大范围。现在是 ${(voice.initiative ?? 0.5).toFixed(2)}（${voiceWord(voice.initiative ?? 0.5, '只答所问', '会多给一层')}）。`,
                  '低（0.3）：问什么答什么，不多嘴；高（0.7）：会多提一层——提醒、追问、给建议。',
                  '谁在推它：你追问 → 多给一层；你打断 → 说明多嘴了，收着点。',
                ],
              },
              {
                label: '较真',
                // 旧宿主没有这两根（2026-11-23 新增）：按出厂 0.5 显示
                value: voice.rigor ?? 0.5,
                note: voiceWord(voice.rigor ?? 0.5, '交付就算', '没验证不算完'),
                tip: [
                  `较真：交付就算，还是没验证不算完。现在是 ${(voice.rigor ?? 0.5).toFixed(2)}。`,
                  '低（0.3）：改完就说好了；高（0.7）：非跑一遍不算完。',
                  '谁在推它：它自己的行为——每次跑测试/校验往上抬一点；每次空口说"完成了"往下压一点。',
                  '所以这根轴跟"它说自己多认真"无关，只看它实际验没验。',
                ],
              },
              {
                label: '认错',
                value: voice.candor ?? 0.5,
                note: voiceWord(voice.candor ?? 0.5, '先解释', '立刻认'),
                tip: [
                  `认错速度：先解释，还是立刻认。现在是 ${(voice.candor ?? 0.5).toFixed(2)}。`,
                  '低（0.3）：先说明原委；高（0.7）：该认的直说，不解释过多。',
                  '谁在推它：你明确说"这是你弄错的" → 往上抬；被否之后还硬顶 → 往下压。',
                ],
              },
            ],
            // 人设六轴有出厂线 0.5；情绪那头没有（静息就是 0），所以这个开关是可选的。
            baseline: 0.5,
          }),
      // 六根轴各管一件不同的事，得写出来——否则看着像几个重复的东西
      voice === undefined
        ? null
        : h(
            'p',
            { key: 'voicenote', style: S.sub },
            '六条轴出厂都是 0.50：说多少 / 什么口气 / 什么顺序 / 给多大范围 / 验不验 / 认不认错。它们之间没有"综合分"。',
          ),
      // 2026-12-18：人设卡只留**进度条 + 雷达图**（用户：「两边的顺序都固定一下，
      // 进度条然后是图，人设的另外两项，单独开两个卡片」）。
      // 内核和「我是谁」搬到下面各自一张卡；这张卡只剩非内核、且雷达已画过语气的文字行
      // （正常是空的，旧宿主没有雷达时「语气」那行仍在这里显示）。
      otherPersonaLines.length === 0
        ? null
        : h('ul', { key: 'u', style: S.list }, ...asLines(otherPersonaLines, 'p')),
    )
    // ── 2026-12-18：「内核」与「我是谁」各自一张卡 ──
    // 用户：「人设的另外两项，单独开两个卡片」。原来它们在 personaCard 里跟在图后面，
    // 一长串文字把"数据"和"文字"混在一张卡里。
    const kernelCard = h(
      'section',
      { key: 'kernel', style: { ...S.card, marginTop: 0 } },
      h('h2', { key: 'h', style: S.cardTitle }, '内核'),
      kernelLines.length === 0
        ? h('p', { key: 'none', style: S.sub }, '还没有内核记录。')
        : h(
            'ul',
            { key: 'u', style: S.list },
            ...asLines(
              // 卡片标题已经是「内核」，行首那个「内核：」就重复了——去掉；
              // 别的行（内核变化历史 / 硬边界）照原样，前缀本身就是信息。
              kernelLines.map((line) => (line.startsWith('内核：') ? line.slice('内核：'.length) : line)),
              'k',
            ),
          ),
    )
    const whoCard = h(
      'section',
      { key: 'who', style: { ...S.card, marginTop: 0 } },
      h('h2', { key: 'h', style: S.cardTitle }, '我是谁'),
      // 人格文档全文（2026-12-01 由一段自述换成一份文档）。它一直是**人设**的东西
      // （变化以天/月计）。现在是分小节的 Markdown，必须 `pre-wrap`——HTML 默认把换行
      // 折成空格，那份文档一旦被折成一行，面板上就没法读了。
      doc === null
        ? h(
            'p',
            { key: 'doc-empty', style: S.sub },
            '它还没写过"我是谁"。注入里用的是按六条轴拼出来的兜底文案——敲 `/mind init` 可以让它问几个问题再写一份。',
          )
        : h('pre', { key: 'pt', style: S.doc }, doc.text),
      doc === null
        ? null
        : h(
            'p',
            { key: 'pn', style: S.sub },
            // 来源必须写出来：`user` 意味着模型改不动它，这是用户看得见的一处实际差别
            doc.source === 'user' ? '你定的' : doc.source === 'generated' ? '生成的' : '它自己写的',
            '｜',
            docDays <= 0 ? '今天' : `${docDays} 天前`,
            doc.evidence.length > 0 ? `｜依据 ${doc.evidence.length} 条记忆` : '',
          ),
    )

    // ⚠️ 这里原来有一块「候选自我认知」（`voiceTraits`）。
    // 2026-11-23 删掉：那批东西是**从它自己说的话里提炼**的（`observeSelfStatement`），
    // 于是列表里全是"用户看截图挑细节，说明要的是肉眼可验证的一致性"这种——
    // 那是它对某个任务的判断，不是性格。把它当成"自我认知"展示，等于把自评当成了证据。
    // 现在"它是个什么样的人"由上面的五维回答，证据来自**实际行为**。

    // ── 历史页（2026-12-22）────────────────────────────────────────────
    //
    // 用户要「这四个的曲线图」，且「每次的数值都要记录来源」。记录在 core 里
    // （`mind-core/src/history.ts`），这里只把 `view.history` 按四类铺成四条曲线。
    // 心念的「当前 / 历史」切换、四张曲线卡都在这一段；将来的会话顶部统计页
    // 读同一份 history，用同一张 `TrendChart`。
    const historyPoints = view.history ?? []
    const pointsOf = (kind: HistoryPointView['kind']): HistoryPointView[] =>
      historyPoints.filter((point) => point.kind === kind)
    const emotionHistory = pointsOf('emotion')
    const moodHistory = pointsOf('mood')
    const characterHistory = pointsOf('character')
    const voiceHistory = pointsOf('voice')

    /** 历史卡：标题 + 说明 + 曲线。说明里写出条数与最近一次来源，悬浮点看每次的来源。 */
    const historyCard = (props: {
      key: string
      title: string
      tips: string[]
      records: HistoryPointView[]
      chart: unknown
      note: string
    }): unknown => {
      const last = props.records[props.records.length - 1]
      const recent =
        last === undefined
          ? ''
          : `最近一次 ${stampOf(last.at, true)} · 来源：${last.source === '' ? '没记下来源' : last.source}。`
      return h(
        'section',
        { key: props.key, style: { ...S.card, marginTop: 0 } },
        h('h2', { key: 'h', style: S.cardTitle }, props.title, h(Tip, { key: 'tip', lines: props.tips })),
        h(
          'p',
          { key: 'sub', style: S.sub },
          props.records.length === 0
            ? '还没有记录。'
            : `${props.note}共 ${props.records.length} 条；${recent}悬浮曲线可看每条的来源。`,
        ),
        props.records.length === 0 ? null : props.chart,
      )
    }

    // 情绪：每个词一条线。只画最近这段里最明显的 6 个词——14 条线挤在一张图上分不清。
    const emotionPeaks = new Map<string, number>()
    for (const record of emotionHistory) {
      for (const item of record.emotions ?? []) {
        emotionPeaks.set(item.word, Math.max(emotionPeaks.get(item.word) ?? 0, item.strength))
      }
    }
    const topEmotionWords = [...emotionPeaks.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([word]) => word)
    const emotionOrder = view.emotionWords ?? []
    const orderedEmotionWords = [
      ...emotionOrder.filter((word) => topEmotionWords.includes(word)),
      ...topEmotionWords.filter((word) => !emotionOrder.includes(word)),
    ]
    const emotionChart = h(TrendChart, {
      times: emotionHistory.map((record) => record.at),
      series: orderedEmotionWords.map((word) => ({
        label: word,
        color: emotionColor(word),
        values: emotionHistory.map(
          (record) => (record.emotions ?? []).find((item) => item.word === word)?.strength ?? 0,
        ),
      })),
      min: 0,
      max: 1,
      sources: emotionHistory.map((record) => record.source),
      emptyText: '还没有情绪记录。',
    })

    // 心境：三条线（效价 −1～1，唤醒 / 支配感 0～1；统一按 −1～1 画，0 线是"平"）。
    const moodChart = h(TrendChart, {
      times: moodHistory.map((record) => record.at),
      series: [
        {
          label: '效价',
          color: MOOD_AXIS_COLORS.valence,
          values: moodHistory.map((record) => record.mood?.valence ?? 0),
        },
        {
          label: '唤醒',
          color: MOOD_AXIS_COLORS.arousal,
          values: moodHistory.map((record) => record.mood?.arousal ?? 0),
        },
        {
          label: '支配感',
          color: MOOD_AXIS_COLORS.dominance,
          values: moodHistory.map((record) => record.mood?.dominance ?? 0),
        },
      ],
      min: -1,
      max: 1,
      baseline: 0,
      sources: moodHistory.map((record) => record.source),
      emptyText: '还没有心境记录。',
    })

    // 性格：五条线，标签与顺序跟前一张卡一样取中枢给的 `view.character`（不另抄一份）。
    const characterAxes = view.character ?? []
    const characterChart = h(TrendChart, {
      times: characterHistory.map((record) => record.at),
      series: characterAxes.map((axis) => ({
        label: axis.label,
        color: CHARACTER_AXIS_COLORS[axis.key] ?? '#5A78C8',
        values: characterHistory.map((record) => {
          const values = record.character as unknown as
            | Record<string, { value: number } | undefined>
            | undefined
          return values?.[axis.key]?.value ?? 0.5
        }),
      })),
      min: 0,
      max: 1,
      baseline: 0.5,
      sources: characterHistory.map((record) => record.source),
      emptyText: '还没有性格记录。',
    })

    // 说话习惯：六条线；纵轴用 0.5 ± 漂移半径，跟雷达/进度条是同一个刻度（不自动缩放）。
    const voiceAxes: { key: keyof NonNullable<HistoryPointView['voice']>; label: string }[] = [
      { key: 'brevity', label: '简洁' },
      { key: 'warmth', label: '温度' },
      { key: 'directness', label: '直给' },
      { key: 'initiative', label: '主动' },
      { key: 'rigor', label: '较真' },
      { key: 'candor', label: '认错' },
    ]
    const voiceDrift = Math.max(0.05, Math.min(1, voice?.drift ?? 0.2))
    const voiceChart = h(TrendChart, {
      times: voiceHistory.map((record) => record.at),
      series: voiceAxes.map((axis) => ({
        label: axis.label,
        color: VOICE_AXIS_COLORS[axis.key] ?? '#5A78C8',
        values: voiceHistory.map((record) => record.voice?.[axis.key] ?? 0.5),
      })),
      min: 0.5 - voiceDrift,
      max: 0.5 + voiceDrift,
      baseline: 0.5,
      sources: voiceHistory.map((record) => record.source),
      emptyText: '还没有说话习惯记录。',
    })

    const historyCards = [
      historyCard({
        key: 'history-mood',
        title: '心境',
        tips: [
          '心境历史：效价 / 唤醒 / 支配感三条线。',
          '每次有信号（一次互动、一次工具结果）或时间过去造成变化，就记一条；来源写在每条记录里。',
          '纵轴是 −1～1；效价与另外两条共用这个刻度，0 线＝平。',
        ],
        records: moodHistory,
        chart: moodChart,
        note: '',
      }),
      historyCard({
        key: 'history-emotion',
        title: '情绪',
        tips: [
          '情绪历史：每个情绪词一条线；只画这段时间里最明显的 6 个词（最多）。',
          '没有在某个时刻出现的词按 0 画；悬浮任一列能看到那一刻每个词的值与来源。',
          '来源来自触发它的信号（「用户道谢」「这一轮出错了」之类）；时间造成的变淡记为「时间流逝」。',
        ],
        records: emotionHistory,
        chart: emotionChart,
        note: orderedEmotionWords.length > 0 ? `只画最明显的 ${orderedEmotionWords.length} 个词；` : '',
      }),
      historyCard({
        key: 'history-character',
        title: '性格',
        tips: [
          '性格历史：五条行为证据线，0～1，0.5 是"还不知道"。',
          '每轮结束时由这一轮做出来的事记一条；来源写的是这一轮的行为（验过、出错、被否……）。',
          '跟当前卡一样，证据不够 3 条时不会出现在注入里——曲线是给你看它怎么长出来的。',
        ],
        records: characterHistory,
        chart: characterChart,
        note: '',
      }),
      historyCard({
        key: 'history-voice',
        title: '说话习惯',
        tips: [
          '说话习惯历史：六条轴，0.5 是出厂值；虚线是出厂线。',
          '每次真的漂了一点才记一条；来源写的是是什么推了它（太长/太短、被道谢、被驳回、这一轮验过……）。',
          '纵轴与雷达同一个刻度：0.5 ± 漂移半径，不做自动缩放。',
        ],
        records: voiceHistory,
        chart: voiceChart,
        note: '',
      }),
    ]
    const historyGrid = h('div', { key: 'historyGrid', style: S.chartGrid }, ...historyCards)

    // 当前值 / 历史曲线：分段切换。放在「人设」页内容顶部。
    const personaModeBar = h(
      'div',
      { key: 'mode', style: S.modeBar },
      h(Segmented, {
        options: [
          { value: 'now', label: '当前' },
          { value: 'history', label: '历史' },
        ],
        value: personaMode,
        onChange: (value: string) => setPersonaMode(value === 'history' ? 'history' : 'now'),
        ariaLabel: '当前值还是历史曲线',
      }),
    )

    // 「数据」一页：**两张卡并排**（一行两个）。
    //
    // 2026-11-25 用户："图表直接铺满，就会很大，得改成一行两个或者是几个的样式才行"。
    // 之前每张图独占整行、缩放到卡片满宽，于是每张都撑到 300+px 高，一屏看不完两个数。
    // 现在用 `auto-fit` 网格：宽屏一行两个，窄屏自己折成一列。
    // 2026-12-18：加上「内核」「我是谁」两张独立的卡（用户：「人设的另外两项，
    // 单独开两个卡片」），同样遵守"一行两个"的网格。
    tabData.push(personaModeBar)
    tabData.push(
      personaMode === 'history'
        ? historyGrid
        : h('div', { key: 'grid', style: S.chartGrid }, nowCard, personaCard, kernelCard, whoCard),
    )


    // 2026-11-29：「内心记录」与「做过什么（动作日志）」两块删了——
    // 它们画的是思想层（intent / nextAction / blocker / metaNote）与动作日志，
    // 而这两层整个砍掉（用户裁定：只做人设与记忆两块）。
    // 「它怎么看自己」不属于这里，它搬去了「人设」页（自述本来就是人设的东西）。

    // 总数就算一下（不再为画饼准备颜色）。`memoryKinds` 仍然是中枢给的权威分类，
    // 面板只是这一版不再用它画图——哪天要在「数据」页画种类分布，直接拿它画就行。
    const kindTotal = view.memoryKinds.reduce((sum, item) => sum + item.count, 0)

    tabMemory.push(
      h(
        'section',
        { key: 'memory', style: S.card },
        h('h2', { key: 'h', style: S.cardTitle }, '记忆'),
        h(
          'p',
          { key: 'sub', style: S.sub },
          '一条记忆只属于写下它的那一段对话。这些不会自动带上，它想用会自己去翻。',
        ),
        // 记忆种类**不画成饼**（2026-11-28）。
        //
        // 原来这里是个环图：每类记忆占多少度。但它回答的问题是"各类各占多少"，
        // 而人看这一页问的是"它记得什么"——种类根本不是这一页的重点，
        // 而且"记忆"这一页按约定只放文字（图表都在「数据」页），
        // 一个饼摆在这里既占地方又破了规矩。
        //
        // 现在只留一句真话：一共几条、分在几段对话里。要数量就看 `/mind` 那些行，
        // 要内容就看下面——中间不再隔一张图。
        view.longGroups.length > 0
          ? h(
              'p',
              { key: 'stat', style: S.hint },
              `共 ${kindTotal} 条，分在 ${view.longGroups.length} 段对话里。`,
            )
          : h('p', { key: 'none', style: S.sub }, '它还没记下什么。'),
        // 每组一个折叠：
        //   · 这一段**全展开**——它是"这一段说过什么"，用户十有八九就是来看它；
        //   · 别处**只展开条数最多的那一个**，其余收起。全收起来会让人以为"别处没有"，
        //     全铺开又是一屏流水账。
        ...view.longGroups.map((group, index) => {
          const groupHead = groupHeadOf(ctx, group)
          const firstOther = view.longGroups.findIndex((item) => item.scope === 'elsewhere')
          return h(Fold, {
            key: `g${index}`,
            id: `lg${index}`,
            title: groupHead.title,
            count: group.count,
            ...(groupHead.badge === undefined ? {} : { badge: groupHead.badge }),
            note: FOLD_NOTE[group.scope],
            defaultOpen: group.scope === 'here' || index === firstOther,
            children: [
              ...(group.count > group.entries.length
                ? [h('p', { key: 'more', style: S.foldNote }, `下面只列了前 ${group.entries.length} 条`)]
                : []),
              h(
                'ul',
                { key: 'u', style: S.memList },
                ...group.entries.map((entry, i) => h(MemoryRow, { key: `e${i}`, entry })),
              ),
            ],
          })
        }),
      ),
    )
  }

  // 刻度说明改成标题右侧那个小问号了（常驻一张"数值怎么读"卡太长，也没人愿意每次往下翻）。
  // 浮层必须是**页面根部的最后一个孩子**：留在卡片里会被卡片的层叠上下文压住，
  // 于是"显示在饼状图下方"（真机上就是这样）。见 `tipLayer` 上面的说明。
  const TAB_LIST = [
    // 两页（2026-12-02 重定）：插件只有两块——人设与记忆，所以页面就按这两块分。
    //
    // 旧的「数据」页是"数值与图表"，那是按**格式**分页（数字一页、文字一页）；
    // 但用户打开面板问的是"它是谁""它记得什么"，那是按**内容**分页。格式分法会让
    // 「我是谁」这种纯文字的人设卡落在"数据"页里，读起来莫名其妙。
    //
    //   「人设」= 它现在什么样 + 它是谁 + 它是个什么样的人 + 它怎么说话
    //   「记忆」= 它记得什么
    { id: 'persona', label: '人设', items: tabData },
    { id: 'memory', label: '记忆', items: tabMemory },
  ]
  const current = TAB_LIST.find((item) => item.id === tab) ?? (TAB_LIST[0] as (typeof TAB_LIST)[number])

  return h(
    'div',
    { style: S.page },
    h(
      'div',
      { key: 'inner', style: S.inner },
      head,
      ...body,
      h(
        'div',
        { key: 'tabs', style: S.tabBar },
        ...TAB_LIST.map((item) =>
          h(
            'button',
            {
              key: item.id,
              style: { ...S.tab, ...(current.id === item.id ? S.tabOn : {}) },
              onClick: () => setTab(item.id),
            },
            item.label,
          ),
        ),
      ),
      ...current.items,
    ),
    tipLayer(tip),
  )
}

/** 样式：颜色一律走主题 token（写死的颜色在别的皮肤下会瞎）。 */
const S: Record<string, Record<string, unknown>> = {
  page: {
    // 这一页得**自己滚**。
    //
    // 宿主给面板的是一个固定高度的容器，父层并不负责滚动；页面自己不建滚动容器，
    // 超出的部分就永远看不到（第一版就是这样：内容比屏幕长，但页面滚不动）。
    // `height:100%` + `minHeight:0` + `overflowY:auto` 是"它自己能滚"的最小集合。
    height: '100%',
    minHeight: 0,
    boxSizing: 'border-box',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    padding: '22px 26px 40px',
    fontSize: '13px',
    lineHeight: 1.75,
    color: 'var(--dsw-alias-label-primary, inherit)',
  },
  // 滚动条挂在 page 上（贴着容器边），内容再居中，免得滚条压在文字上
  inner: { maxWidth: '760px', margin: '0 auto' },
  // ── 侧栏左下角那颗「心念」按钮 + 弹窗（2026-12-21）─────────────────
  //
  // 按钮照着宿主侧栏那几颗小图标按钮：36×36、透明底、悬停/打开时亮一个圆角底。
  // 颜色与圆角一律走主题 token——写死的颜色在别的皮肤下会瞎。
  entry: {
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '36px',
    height: '36px',
    padding: 0,
    border: 'none',
    borderRadius: 'var(--dsw-radius-md, 8px)',
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary, #666)',
    cursor: 'pointer',
    transition: 'background-color 120ms ease, color 120ms ease',
  },
  entryHot: {
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '36px',
    height: '36px',
    padding: 0,
    border: 'none',
    borderRadius: 'var(--dsw-radius-md, 8px)',
    background: 'var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12))',
    color: 'var(--dsw-alias-label-primary, #111)',
    cursor: 'pointer',
    transition: 'background-color 120ms ease, color 120ms ease',
  },
  // 弹窗：遮罩铺满视口，面板居中；尺寸按宿主 Modal 的 token 来，只是更宽（里面是两列图表）。
  modalRoot: {
    position: 'fixed',
    inset: 0,
    zIndex: 1000,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '24px',
  },
  modalMask: {
    position: 'absolute',
    inset: 0,
    background: 'var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.35))',
    backdropFilter: 'var(--dsw-mask-blur, blur(2px))',
  },
  modalDialog: {
    position: 'relative',
    zIndex: 1,
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    width: 'min(960px, 100%)',
    height: 'min(84vh, 840px)',
    overflow: 'hidden',
    borderRadius: 'var(--dsw-radius-panel, 16px)',
    background: 'var(--dsw-alias-bg-layer-2, #fff)',
    boxShadow: 'var(--dsw-elevation-prominent, 0 20px 60px rgba(0, 0, 0, 0.28))',
  },
  // MindPage 自己是 height:100% + overflowY:auto；这里给它一个确定高度的容器。
  modalBody: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' },
  modalClose: {
    position: 'absolute',
    top: '14px',
    right: '14px',
    zIndex: 2,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    border: 'none',
    borderRadius: 'var(--dsw-radius-sm, 8px)',
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary, #666)',
    cursor: 'pointer',
  },
  modalCloseHot: {
    position: 'absolute',
    top: '14px',
    right: '14px',
    zIndex: 2,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    border: 'none',
    borderRadius: 'var(--dsw-radius-sm, 8px)',
    background: 'var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12))',
    color: 'var(--dsw-alias-label-primary, #111)',
    cursor: 'pointer',
  },
  // ── 顶层 tab（此刻 / 想法 / 记忆）────────────────────────────────
  //
  // 一条**贯穿的细底线** + 选中项贴底的 2px 实线。第一版给每个 tab 都设了
  // `borderBottom: 2px solid transparent`，结果浏览器把它渲染成了三条断开的小灰线
  // （看着像三个各自带下划线的按钮）。现在改用 `boxShadow: inset` 画选中线：
  // 未选中项**根本不画线**，想画错也没得画。
  //
  // 左侧对齐也修了：tab 的左右 padding 改成 0、用 marginRight 拉开间距，
  // 第一个 tab 的文字才能和标题「心念」左对齐。
  tabBar: {
    display: 'flex',
    margin: '2px 0 16px',
    borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.18))',
  },
  tab: {
    appearance: 'none',
    background: 'transparent',
    border: 'none',
    padding: '7px 0',
    marginRight: '24px',
    marginBottom: '-1px',
    fontSize: '13px',
    fontFamily: 'inherit',
    color: 'inherit',
    opacity: 0.45,
    cursor: 'pointer',
    transition: 'opacity 120ms ease',
  },
  tabOn: { opacity: 1, boxShadow: 'inset 0 -2px 0 0 currentColor' },
  // 分段切换：当前 / 历史（公共组件 `Segmented`）。样式参考用户给的「单行滚动 / 多行显示」。
  modeBar: { display: 'flex', alignItems: 'center', margin: '-6px 0 10px' },
  segmented: {
    display: 'inline-flex',
    gap: '2px',
    padding: '2px',
    borderRadius: '8px',
    background: 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12))',
  },
  segment: {
    appearance: 'none',
    border: 'none',
    background: 'transparent',
    padding: '3px 12px',
    borderRadius: '6px',
    fontSize: '12px',
    fontFamily: 'inherit',
    color: 'var(--dsw-alias-label-secondary, inherit)',
    opacity: 0.72,
    cursor: 'pointer',
  },
  segmentOn: {
    background: 'var(--dsw-alias-bg-layer-1, #fff)',
    color: 'var(--dsw-alias-label-primary, inherit)',
    opacity: 1,
    fontWeight: 600,
    boxShadow: '0 1px 2px rgba(0, 0, 0, 0.08)',
  },
  chartLegend: { display: 'flex', flexWrap: 'wrap', gap: '4px 12px', margin: '2px 0', fontSize: '11px', opacity: 0.8 },
  legendItem: { display: 'inline-flex', alignItems: 'center', gap: '5px' },
  legendDot: { display: 'inline-block', width: '7px', height: '7px', borderRadius: '999px' },
  // ── 标题右侧的小问号（刻度说明）────────────────────────────────
  tipWrap: { display: 'inline-flex', verticalAlign: 'middle' },
  tipIcon: {
    marginLeft: '6px',
    width: '14px',
    height: '14px',
    lineHeight: '13px',
    textAlign: 'center',
    borderRadius: '50%',
    border: '1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.25))',
    fontSize: '10px',
    fontWeight: 400,
    opacity: 0.5,
    cursor: 'help',
    userSelect: 'none',
  },
  // 浮层用 fixed：面板根部是滚动容器，绝对定位会被裁掉
  tipPanel: {
    position: 'fixed',
    zIndex: 9999,
    width: '330px',
    maxWidth: 'calc(100vw - 40px)',
    padding: '9px 11px',
    borderRadius: '9px',
    // 浮层背景用 `bg-layer-2`（宿主自己弹面板用的就是这一档，见 dsh-better-sidebar 的
    // `cm-search.ts`：`layer-2` 背景 + `border-l1` 描边），边界用 `border-l1`。
    // 原先写过两个错的：`--dsw-alias-bg-elevated`（不存在，退回半透明兜底，深色下等于没背景）
    // 和 `--dsw-alias-bg-overlay`（存在，但那是**遮罩**那一档，压在卡片上颜色对不上，
    // 用户原话："背景色不对，和系统的主题色不一致"）。
    border: '1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.12))',
    background: 'var(--dsw-alias-bg-layer-2, #2a2a33)',
    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.28)',
    fontSize: '12px',
    lineHeight: 1.6,
    fontWeight: 400,
    opacity: 1,
    pointerEvents: 'none',
    textAlign: 'left',
  },
  tipLine: { marginBottom: '5px', opacity: 0.85 },
  head: { margin: '0 0 14px' },
  title: { margin: '0 0 4px', fontSize: '18px', fontWeight: 600 },
  sub: { margin: 0, opacity: 0.6, fontSize: '12px' },
  /**
   * 人格文档正文。
   *
   * 用 `<pre>` + `whiteSpace: pre-wrap`：那份文本是分小节写的，换行本身就是信息。
   * 用 `font: inherit` 是故意的——它不该被读成"代码"，只是需要保留换行。
   */
  doc: {
    margin: '6px 0 0',
    padding: 0,
    whiteSpace: 'pre-wrap',
    fontFamily: 'inherit',
    fontSize: '13px',
    lineHeight: 1.65,
    color: 'inherit',
    background: 'transparent',
    border: 'none',
  },
  card: {
    marginTop: '12px',
    padding: '14px 16px',
    borderRadius: '12px',
    border: '1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.08))',
    background: 'var(--dsw-alias-bg-layer-1, rgba(255, 255, 255, 0.02))',
  },
  cardTitle: { margin: '0 0 8px', fontSize: '13px', fontWeight: 600, opacity: 0.9 },
  // 两张卡并排：宽度够就一左一右，不够就自己折成上下（auto-fit，不用管窗口多宽）
  row: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '12px', marginTop: '12px' },
  /**
   * 「数据」页的图表网格：**一行两个**（窄屏自己折成一列）。
   *
   * 2026-11-25 用户："图表直接铺满，就会很大，得改成一行两个或者是几个的样式才行"。
   * 之前每张 SVG 都缩放到卡片满宽，一屏看不完两个数；现在 `minmax(300px, 1fr)`：
   * 容器够宽就并排两个，不够就一列——不用写断点，也不会挤成一条缝。
   */
  chartGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
    gap: '12px',
    marginTop: 0,
    alignItems: 'start',
  },
  hint: { margin: '12px 0 0', fontSize: '12px', opacity: 0.55 },
  list: { margin: 0, paddingLeft: '18px', display: 'grid', gap: '5px' },
  /**
   * 带圆点的列表。
   *
   * 必须用 `block` 而不是 `grid`：**grid 会把子项的 display 强制降级成 block**，
   * `li` 的 list-item 身份一没，圆点就消失了（用户盯着问"我说的无序列表要的是前面那个点"）。
   * 同理 `li` 自己也不能套 `S.line`（那是 `-webkit-box`，一样会杀掉圆点）。
   */
  bulletList: { margin: '2px 0 0', paddingLeft: '20px', display: 'block' },
  line: {
    // 两行收口：记忆条目常常很长，铺开来整个页面就没法看了
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
  },

  // ── 图表：条 ──────────────────────────────────────────────
  // 饼图那套样式（pieRow / donutWrap / donutCenter / pieLegend / pieLegendItem /
  // pieValue / dot）2026-11-28 一起删了：`Donut` 与唯一那处饼图（记忆种类）都撤掉，
  // 剩下的调用点为零。留着它们是"看不出门道的死代码"，下次谁改布局还得猜它们起不起作用。
  bars: { display: 'grid', gap: '9px', marginTop: '12px' },
  // 2026-12-17：环图换成雷达后，图例（色点 + 名称）跟着删了——
  // 雷达自己把名字标在每根轴端，图例成了重复的第二份。样式在这里只剩注释记录来历。
  // 行动卡：这是「此刻」最上面那块，读者先看"它在干什么"再看"它心情如何"
  actionCard: {
    display: 'grid',
    gridTemplateColumns: 'auto 1fr',
    gap: '10px',
    alignItems: 'start',
    marginTop: '10px',
    padding: '10px 12px',
    borderRadius: '8px',
    background: 'rgba(127,127,127,.08)',
  },
  actionLabel: { fontSize: '12px', opacity: 0.7, whiteSpace: 'nowrap' },
  actionBody: { display: 'grid', gap: '4px', fontSize: '13px' },
  actionBlocker: { color: 'var(--dsw-alias-warning, #d9a441)' },
  // 动作日志：一条四行（改了什么 / 为什么 / 怎么验 / 影响面）
  actionItem: {
    display: 'grid',
    gap: '3px',
    padding: '8px 0',
    borderTop: '1px solid rgba(127,127,127,.18)',
  },
  actionWhat: { fontWeight: 600, fontSize: '13px' },
  // 想法 tab 里的行动卡两行（下一步 / 卡在哪）
  actionLine: { margin: '6px 0 0', fontSize: '13px' },
  barRow: { display: 'grid', gap: '4px' },
  barLabel: { display: 'flex', justifyContent: 'space-between', fontSize: '12px', opacity: 0.85 },
  barValue: { opacity: 0.6, fontVariantNumeric: 'tabular-nums' },
  barWrap: {
    position: 'relative',
    height: '8px',
    borderRadius: '4px',
    // 轨道用边框色而不是"抬升面"：`bg-layer-2` 在浅色主题下几乎和卡片同色，
    // 于是"剩下的那部分"根本看不见，0.67 看着像 0.9。边框色两个主题都够清楚。
    background: 'var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.10))',
    // 不能 hidden：零刻度要上下探出轨道才看得见（用户点过一次"高度不够、不明显"）
    overflow: 'visible',
  },
  barTrack: { position: 'absolute', inset: 0 },
  // 允许漂移的带宽：只留两条边界刻度（0.3 与 0.7），不铺色块——
  // 铺色块会让带内比带外"更实"，填充条看起来被拉长，右边的空档就不够数了。
  bandTick: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: '1px',
    background: 'var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.28))',
  },
  barFill: { position: 'absolute', top: 0, bottom: 0, left: 0, borderRadius: '4px', background: 'var(--dsw-alias-brand-primary, #8ab4ff)' },
  // 零刻度：跨零的量（效价）从中间长出去，得让人看见那个 0 在哪儿。
  // 上下各探出轨道 3px、加宽到 2px、颜色提到 label-secondary —— 只在轨道内画一条
  // 1px 的淡线，用户在原尺寸下根本看不见（他点过一次"高度不够、不明显"）。
  barMid: {
    position: 'absolute',
    top: '-3px',
    bottom: '-3px',
    width: '2px',
    borderRadius: '1px',
    background: 'var(--dsw-alias-label-secondary, rgba(0, 0, 0, 0.55))',
  },

  // ── 记忆 ──────────────────────────────────────────────────────
  memList: { listStyle: 'none', margin: '6px 0 0', padding: 0, display: 'grid', gap: '9px' },
  memRow: {
    display: 'grid',
    gap: '3px',
    paddingBottom: '8px',
    borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.06))',
  },
  memTop: { display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' },
  badge: {
    fontSize: '11px',
    padding: '1px 6px',
    borderRadius: '999px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14))',
    opacity: 0.85,
  },
  memMeta: { fontSize: '11px', opacity: 0.5 },
  // 来源标签：它自己记的（品牌色，一眼看出这是它的话）/ 听来的原话（灰的，兜底）
  srcSelf: {
    fontSize: '10px',
    padding: '1px 6px',
    borderRadius: '999px',
    whiteSpace: 'nowrap',
    color: 'var(--dsw-alias-brand-primary, #8ab4ff)',
    border: '1px solid var(--dsw-alias-brand-primary, #8ab4ff)',
    opacity: 0.9,
  },
  srcHeard: {
    fontSize: '10px',
    padding: '1px 6px',
    borderRadius: '999px',
    whiteSpace: 'nowrap',
    color: 'var(--dsw-alias-label-secondary, inherit)',
    border: '1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.24))',
    opacity: 0.7,
  },
  // 折叠组头右侧的小徽标：说明"这一组凭什么算一组"（其他项目 / 会话未分组 / 跨项目…）
  foldBadge: {
    fontSize: '10px',
    lineHeight: '16px',
    padding: '0 6px',
    borderRadius: '999px',
    whiteSpace: 'nowrap',
    color: 'var(--dsw-alias-label-secondary, inherit)',
    border: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28))',
  },
  // 正文**不截断**：这是"它记着的事"，少一个字都可能变意思（用户点名过"怎么还截断了"）。
  // 面板本来就能滚，宁可让一条长一点，也不要让读者猜后半句。
  memText: { wordBreak: 'break-word', lineHeight: 1.6 },
  /**
   * 没有出处的一行（2026-12-10）。
   *
   * 用**灰色小字**而不是警告色：老条目没有出处是历史事实，不是错误。
   * 它照常召回、照常有用，只是"这条没法核对"。
   */
  memNoQuote: { fontSize: '11px', lineHeight: 1.5, marginTop: '3px', opacity: 0.4 },
  /**
   * 出处失效的一行。
   *
   * 这个要用**提醒色**：它已经不能用了（不进召回），而用户不知道原因时
   * 只会觉得"这条记忆没生效"。
   */
  memOrphan: {
    fontSize: '11px',
    lineHeight: 1.5,
    marginTop: '3px',
    color: 'var(--dsw-alias-label-warning, #b26a00)',
  },
  /**
   * 两行截断（`-webkit-box` 那套）。
   *
   * 用两行而不是一行：候选自我认知常是一整段话，压成一行只剩"用户看截图挑细节，说明要的是…"，
   * 读者根本看不出这条到底在说什么（用户就是这么以为"只有一条"的）。
   */
  clamp2: {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 2,
    overflow: 'hidden',
    wordBreak: 'break-word',
    lineHeight: 1.6,
  },
  groupTitle: { display: 'flex', alignItems: 'baseline', gap: '8px', margin: '0 0 2px', fontSize: '12px', fontWeight: 600, opacity: 0.9 },
  // 折叠组：标题行整行可点，左边一个小三角；展开后正文再往下排。
  fold: { margin: '10px 0 0' },
  // 折叠组的头：做成一张卡片（有底色、有边框、可悬停），这样它一眼就是"能点开的一块"，
  // 而不是一行看不出门道的文字。展开后正文缩进一点，才能看出它是这卡片的里面。
  foldHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '10px',
    cursor: 'pointer',
    userSelect: 'none',
    padding: '7px 10px',
    borderRadius: '6px',
    background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.06))',
    border: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.10))',
  },
  foldLabel: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 },
  foldCaret: { fontSize: '10px', opacity: 0.55, width: '14px', flex: '0 0 14px', textAlign: 'center' },
  foldTitle: { fontSize: '12px', fontWeight: 600, opacity: 0.92, wordBreak: 'break-all' },
  // 条数做成右侧的小胶囊，跟标题拉开，眼睛一扫就知道这组有多少
  foldCount: {
    fontSize: '11px',
    fontWeight: 400,
    opacity: 0.6,
    flex: '0 0 auto',
    padding: '1px 7px',
    borderRadius: '999px',
    background: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.10))',
  },
  foldNote: { margin: '4px 0 0 15px', fontSize: '11px', lineHeight: 1.6, opacity: 0.55 },
  foldBody: { margin: '2px 0 0 15px' },

  // ── 设置页（settings.section） ──
  // 页面比状态页宽一点：一行里要装下"字段名 + 说明 + 控件"，760px 会挤成一团
  setPage: { maxWidth: '860px', margin: '0 auto', padding: '4px 2px 40px' },
  setBanner: {
    marginTop: '12px',
    padding: '12px 14px',
    borderRadius: '10px',
    fontSize: '12.5px',
    lineHeight: 1.7,
    border: '1px solid var(--dsw-alias-state-warn-primary, rgba(200,140,0,0.45))',
    background: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.06))',
  },
  setBannerBad: {
    border: '1px solid var(--dsw-alias-state-error-primary, rgba(220,60,60,0.45))',
  },
  setBannerQuiet: {
    border: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.10))',
  },
  setBar: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginTop: '14px' },
  // 按钮条靠右：主动作（保存）在最右，破坏性的在它左边。设置面板的通用习惯。
  setBarRight: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '10px', flexWrap: 'wrap', marginTop: '14px' },
  /**
   * 危险操作的**原地确认**（2026-12-10 重做，2026-12-11 修配色）。
   *
   * ## 原来的做法错在哪
   *
   * 点「清空全部记忆」→ 按钮文字变成「确定要清空记忆？」，
   * 而那行解释被写进**页面最底部**的 `dangerNote`。
   *
   * 用户原话：
   *
   * > 清空按钮在 a 处，点清空二次确认是直接改按钮文字，
   * > 再点击提示在最底部，这谁知道是怎么样的
   *
   * 问题很清楚：**按钮在中段、提示在页脚，中间隔着好几屏**。
   *
   * ## 现在的做法
   *
   * 点下去 → **原地**换成一整条确认区（说明 + 两个按钮），位置不变。
   * 这是标准的 inline confirm：反馈永远出现在动作发生的地方。
   *
   * ## 配色（2026-12-11 用户第二次否掉）
   *
   * 第一版用了 `--dsw-alias-state-error-secondary` 当底色，结果**整块饱和红**——
   * 用户原话：「这个二次确认怎么这样」。
   *
   * `-secondary` 这个名字听起来像"淡红",实测是**很重的红**。
   * 所以底色**不碰主题的危险色**，改用中性透明：
   * 危险只靠**一道细边 + 确认按钮的文字色**表达。
   *
   * 这也是 GitHub / VSCode 那类 inline confirm 的做法：
   * 底色永远是页面底色，红只出现在该红的地方（按钮与边）。
   * 一整块红会让人以为"已经出事了"，而此刻只是"要不要做"。
   */
  setConfirmBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    /**
     * 宽度由**内容**决定，不横跨整页（2026-12-11 用户第三次指出）。
     *
     * 第一版写了 `width: '100%'`，于是这一条确认区横跨整个设置页——
     * 为两个按钮和一个短句铺了一整屏的框，看着很怪。
     *
     * 现在：不设 width，靠 `maxWidth` 兜住窄窗口，
     * 由父容器（`setDangerZone` / `setRowActions`）的 `align-items: flex-end` 右对齐。
     * 这也是宿主自己那些弹层的做法——确认区贴着触发它的按钮那一侧。
     */
    maxWidth: '100%',
    padding: '10px 12px',
    borderRadius: '8px',
    // 中性底 + 一次性细边：不要实心红块
    background: 'transparent',
    border: '1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.14))',
    borderLeft: '2px solid var(--dsw-alias-state-error-primary, #c0392b)',
  },
  setConfirmText: {
    fontSize: '12px',
    lineHeight: 1.6,
    // 正常字色：第一版用 secondary，在红底上灰得几乎读不出来
    color: 'var(--dsw-alias-label-primary, inherit)',
    /**
     * 说明文字负责撑出宽度（确认区不设 width 了）。
     *
     * `maxWidth: '52ch'` 是上限：句子再长也不拉成一整行——
     * 一行一百多字读起来比两行累。
     */
    maxWidth: '52ch',
  },
  setConfirmBtns: { display: 'flex', justifyContent: 'flex-end', gap: '8px' },
  // 危险按钮（重置 / 清空）：红字描边，不实心——实心红块在设置页里太重，
  // 而这两个按下去不可逆，用"描边"提示它和保存不是一类动作就够了。
  setBtnDanger: {
    background: 'transparent',
    color: 'var(--dsw-alias-state-error-primary, #c0392b)',
    border: '1px solid var(--dsw-alias-state-error-primary, rgba(192, 57, 43, 0.5))',
  },
  setBtn: {
    padding: '6px 14px',
    borderRadius: '8px',
    fontSize: '12.5px',
    fontFamily: 'inherit',
    cursor: 'pointer',
    // 这两个 token 是**实测过的**：`--dsw-alias-button-primary-label` / `-fill` 在主题里**不存在**，
    // 用了就会回落到 inherit 与半透明灰——深色方块上一个字都看不见（用户就是这么发现 bug 的）。
    // 主按钮用品牌色 + 白字，跟宿主自己的主按钮一个观感。
    color: '#fff',
    background: 'var(--dsw-alias-brand-primary, rgba(90, 120, 255, 0.9))',
    border: '1px solid transparent',
  },
  setBtnGhost: {
    background: 'transparent',
    color: 'var(--dsw-alias-label-primary, inherit)',
    border: '1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.14))',
  },
  setNote: { fontSize: '12px', lineHeight: 1.6, flex: '1 1 240px', minWidth: 0 },
  setNoteOk: { color: 'var(--dsw-alias-state-success-primary, inherit)' },
  setNoteWarn: { color: 'var(--dsw-alias-state-warn-primary, inherit)' },
  setNoteBad: { color: 'var(--dsw-alias-state-error-primary, inherit)' },
  // 分组不套卡片：卡片套卡片是"自己设计一套版式"，而用户要的是**和通用设置一样**——
  // 组标题 + 一行说明 + 若干行字段，行间一条细线就够了。
  setGroup: { marginTop: '22px' },
  // 总控制那一组没有标题：它只有一个开关，「总控制」三个字就是那一行自己的标签。
  // 所以间距比其它组紧一点——它该看起来像"这一页的门"，不像"一个分组"。
  setGroupBare: { marginTop: '4px' },
  // 底部重置区：不需要子标题（用户明确说过），所以这里只有一条分隔线 + 右对齐的按钮。
  // 分隔线是「走到这一页尽头了」的唯一信号——一个孤零零的红按钮本身就能读懂。
  setDangerZone: {
    marginTop: '34px',
    paddingTop: '18px',
    borderTop: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.14))',
    /**
     * 纵向排，子项**右对齐**（2026-12-11）。
     *
     * `align-items: flex-end` 是为确认区加的：它现在宽度由内容决定，
     * 不设这个就会贴在左边，而触发它的「重置」按钮在最右——
     * 确认区出现在按钮的另一头，眼睛得跑一趟。
     */
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-end',
  },
  // 组内动作行（例如记忆组末尾的「清空全部记忆」）：右对齐，跟字段行拉开一点。
  setRowActions: { display: 'flex', justifyContent: 'flex-end', marginTop: '12px' },
  // 字段的第 2 行（说明下面那一块）。
  setExtra: { marginTop: '6px' },
  // 日志路径 + 打开按钮：路径用等宽字、可选中、长了就省略（`title` 里有全文）。
  // 日志路径那一行：路径占满左侧（长了省略），按钮**贴右**。
  //
  // 2026-12-04 用户："这个打开文件夹按钮没有右对齐"。原来用了 `flexWrap: 'wrap'`，
  // 窗口一窄按钮就掉到第二行、左对齐——看着像没排版。
  // 现在不换行，路径靠省略号收，按钮永远在最右。
  setLogDirRow: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 },
  setLogDirPath: {
    flex: '1 1 auto',
    minWidth: 0,
    maxWidth: '100%',
    fontSize: '11.5px',
    lineHeight: 1.6,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    opacity: 0.62,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    // 路径要能选中复制：用户可能想自己去 grep，而不是每次点按钮
    userSelect: 'text',
  },
  // 「打开文件夹」按钮已删（2026-12-04）：嵌入 Electron 后能不能拉起资源管理器
  // 取决于部署形态，实测 spawn 会静默什么都不做。路径本身可选中复制，用户自己粘贴，
  // 那条路在哪都不会坏。
  setGroupTitle: {
    fontSize: '13px',
    fontWeight: 600,
    paddingBottom: '6px',
    borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.14))',
  },
  setGroupNote: { margin: '4px 0 2px', fontSize: '11.5px', lineHeight: 1.6, opacity: 0.6 },
  setRow: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '14px',
    padding: '9px 0',
    borderTop: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.08))',
  },
  setInfo: { flex: '1 1 auto', minWidth: 0 },
  // 禁用（还没做）的行：字淡一档。不加删除线、不标红——它不是错误，是"边界在这儿"。
  setRowLocked: { opacity: 0.55 },
  setLocked: { fontSize: '11px', opacity: 0.8, whiteSpace: 'nowrap' },
  setLabel: { fontSize: '12.5px', fontWeight: 600, lineHeight: 1.5 },
  setDesc: { marginTop: '2px', fontSize: '11.5px', lineHeight: 1.65, opacity: 0.62 },
  setCtrl: { flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: '7px', paddingTop: '1px' },
  setInput: {
    width: '136px',
    height: '30px',
    padding: '0 10px',
    borderRadius: '8px',
    fontSize: '13px',
    boxSizing: 'border-box',
    fontFamily: 'inherit',
    color: 'inherit',
    background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.10))',
    border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.14))',
  },
  setInputBad: { border: '1px solid var(--dsw-alias-state-error-primary, rgba(220,60,60,0.6))' },
  setInputText: { width: '100%', minWidth: '300px', height: '30px' },
  setRange: { fontSize: '11px', opacity: 0.5, whiteSpace: 'nowrap' },
  // 写盘中的转圈由 `Spinner` 组件画（内联 `<svg>` + `<animateTransform>`）。
  //
  // 为什么不用 CSS 动画：`@keyframes` 必须写在样式表里，而这个客户端插件的产物
  // 是 `window.__ModuleLoader__.load({...})` 的一个工厂函数——没有 CSS 入口，
  // 硬插 `document.head` 会在 HMR 时重复注入且清理不干净。
  // 一个纯装饰的小转圈不值得为此动全局 DOM。
  // 开关自己画：原生 `input[type=checkbox]` 是浏览器那个大方框，和设置面板里其它几页的 pill 开关
  // 放在一起像两个人做的界面。尺寸按通用设置的观感取（38×22，圆点 16）。
  setToggle: {
    position: 'relative',
    flex: '0 0 auto',
    width: '40px',
    height: '22px',
    padding: 0,
    margin: 0,
    borderRadius: '999px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.14))',
    background: 'var(--dsw-alias-state-idle-primary, rgba(127, 127, 127, 0.35))',
    cursor: 'pointer',
    appearance: 'none',
    boxSizing: 'border-box',
    lineHeight: 0,
    transition: 'background 120ms ease, border-color 120ms ease',
  },
  setToggleOn: {
    background: 'var(--dsw-alias-brand-primary, rgba(90, 120, 255, 0.9))',
    borderColor: 'transparent',
  },
  setToggleKnob: {
    position: 'absolute',
    top: '2px',
    left: '2px',
    width: '16px',
    height: '16px',
    borderRadius: '50%',
    background: '#fff',
    boxShadow: '0 1px 2px rgba(0, 0, 0, 0.30)',
    transition: 'left 120ms ease',
  },
  setToggleKnobOn: { left: '20px' },
  /**
   * 写盘时滑块原地变转圈（2026-12-11）。
   *
   * 尺寸和位置跟 `setToggleKnob` 一模一样（16px，跟着开关状态靠左或靠右），
   * 只把白底换成透明——这样转圈自己就是那个圆点，不再"底下一个白圆点 + 上面一个转圈"。
   *
   * `display: flex` 让里面的 svg 居中。
   */
  setToggleSpin: {
    background: 'transparent',
    boxShadow: 'none',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  /**
   * 输入框外面包一层，好让转圈定位在**框内右侧**（2026-12-11）。
   *
   * `position: relative` + `display: inline-flex`：
   * 不改变输入框原来的宽度行为（`setInput` 那些 width 仍然生效），
   * 只是给里面的绝对定位转圈一个坐标系。
   */
  setInputWrap: { position: 'relative', display: 'inline-flex', alignItems: 'center' },
  /** 输入框里有转圈时，右边多留一点——不然文字会钻到转圈底下。 */
  setInputWithSpin: { paddingRight: '30px' },
  /** 转圈本身：贴右内边距居中，不拦鼠标（点它应该点到输入框）。 */
  setInputSpin: {
    position: 'absolute',
    right: '10px',
    top: '50%',
    transform: 'translateY(-50%)',
    display: 'flex',
    alignItems: 'center',
    pointerEvents: 'none',
  },
  setFoot: { marginTop: '16px', fontSize: '11px', lineHeight: 1.7, opacity: 0.5 },
  // 人格文档的文本框：它是多行 Markdown，所以要能长、能滚、等宽不至于（用正文字体更好读）。
  // 「这一轮」那一行：它是「它现在会怎么说话」的直接答案，所以比读数更显眼一点。
  tensionRow: {
    marginTop: '12px',
    paddingTop: '10px',
    borderTop: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.08))',
    display: 'flex',
    alignItems: 'baseline',
    gap: '10px',
  },
  tensionLabel: { fontSize: '11.5px', opacity: 0.6, whiteSpace: 'nowrap' },
  tensionValue: { fontSize: '12.5px', lineHeight: 1.6 },
  setTextarea: {
    width: '100%',
    minHeight: '220px',
    marginTop: '10px',
    padding: '11px 13px',
    borderRadius: '10px',
    fontSize: '12.5px',
    lineHeight: 1.7,
    fontFamily: 'inherit',
    color: 'inherit',
    boxSizing: 'border-box',
    resize: 'vertical',
    background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.10))',
    border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.14))',
  },
}

/* ───────────────────────── 设置页（settings.section） ───────────────────────── */

/**
 * 设置页在设置面板里的排序。
 *
 * 实测到的邻居：better-sidebar 用 100、llm-retry-settings 用 15。取 40 → 排在它们中间，
 * 既不抢最前面，也不至于沉到看不见。
 */
const SETTINGS_SECTION_ORDER = 40

/**
 * 插件自己的路由前缀。**必须**与宿主半边 `src/settings-bridge.ts` 的 `SETTINGS_ROUTE_PREFIX` 一字不差。
 *
 * 两边写死同一个字符串是刻意的：宿主与客户端是两份独立产物（客户端连 `require` 都只有 `react` 可用），
 * 没有共享模块这条路可走。改一处就要改另一处——两边的注释里都写了这句。
 */
const SETTINGS_ROUTE = 'dsh-mind/api'

/** 目录里的一个字段（宿主从 `src/config.ts` 的 `CONFIG_FIELDS` 直接送过来）。 */
interface SettingsField {
  key: string
  label: string
  kind: 'boolean' | 'number' | 'string'
  fallback: unknown
  description: string
  group: string
  min?: number
  max?: number
  /** 摆出来但不许改（灰着、拨不动）。说明里要写清为什么。 */
  disabled?: boolean
}

/** 目录里的一组字段。 */
interface SettingsGroup {
  id: string
  title: string
  note: string
  keys: string[]
}

/** `settings.get` / `settings.update` / `persona.*` 的返回快照。 */
interface SettingsSnapshot {
  available: boolean
  /** 认出来的命名空间。它只是实现细节，**不展示给用户**（认错了印出来只会更糟）。 */
  namespace?: string
  /** 设置服务里有没有"我们这一条"。false 时这一页只能看、不能存，并且要如实说。 */
  namespaceFound?: boolean
  value?: unknown
  revision?: unknown
  reason?: string
  fields: SettingsField[]
  groups: SettingsGroup[]
  /**
   * 人格文档（2026-12-02 新增）。
   *
   * 它**不在** `value` 里，因为人格存在档案里、不是 profile 的 Config。
   * 宿主把两块一起送过来，是为了避免"配置是新的、人格是旧的"那种中间态。
   */
  persona?: PersonaPayload
  /**
   * 日志文件夹的绝对路径（2026-12-04）。
   *
   * 空串表示宿主没给（旧宿主 / 取不到）。**空的时候不画那一行**——
   * 画一个空白路径比不画更让人困惑。
   */
  logDir?: string
}

/** 人格文档的数据部分。 */
interface PersonaPayload {
  /** 还没写过。 */
  empty: boolean
  text: string
  at: number
  /** 谁最后写的：`user`（你改的）/ `generated`（初始化生成的）/ `self`（它自己改的）。 */
  source: 'self' | 'generated' | 'user' | null
  /** 生成时依据的记忆条数（"凭什么这样"）。 */
  evidence: string[]
}

/** 一次调用失败。`code` 原样来自宿主，用来分辨"没保存上"是哪种没保存上。 */
class SettingsCallError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SettingsCallError'
    this.code = code
  }
}

/** 页面底部的一句提示（成功 / 冲突 / 失败 / 提醒）。 */
interface SettingsNote {
  kind: 'ok' | 'warn' | 'bad'
  text: string
}

/**
 * HTTP 发到哪儿。
 *
 * 走**页面自己的 base**：桌面壳的页面是 `dsh-app://app/`，壳把非静态路径同源转发给宿主；
 * 而插件注册的路由**没有 `Access-Control-Allow-*` 头**，所以不能发到注入进来的
 * `__DSH_TRANSPORT__.streamBaseUrl`（那是宿主真实 origin，只适合 WebSocket，浏览器会按跨域拦掉）。
 * 这段等价实现是照 better-sidebar 的 `desktop-env.ts` + `host-route-url.ts` 写的——
 * 那两个文件在别人的包里，我们不能 import。
 */
function hostHttpBase(): string {
  const page = typeof document !== 'undefined' ? document.baseURI : undefined
  if (typeof page === 'string' && page !== '') return page
  const injected = (globalThis as { __DSH_TRANSPORT__?: { streamBaseUrl?: string } }).__DSH_TRANSPORT__
  const stream = injected?.streamBaseUrl
  return typeof stream === 'string' && stream !== '' ? stream : ''
}

/** 把 base 归一成"目录"（去掉 query/hash，结尾补 `/`），这样相对路径不会把最后一段吃掉。 */
function directoryBase(baseUrl: string): string {
  const placeholder = 'http://dsh.internal/'
  const url = new URL(baseUrl === '' ? placeholder : baseUrl, placeholder)
  url.search = ''
  url.hash = ''
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

/** `<插件前缀>/<方法名>` 的完整地址。 */
function settingsRouteUrl(method: string): string {
  return new URL(`${SETTINGS_ROUTE}/${method}`.replace(/^\/+/, ''), directoryBase(hostHttpBase())).href
}

/**
 * 调一次设置路由。
 *
 * 信封形状与宿主一致：成功 `{ok:true,value}`、失败 `{ok:false,error:{code,message}}`。
 * **没有 `value` 就算失败**——宁可报错，也不把"没值"当成"值是空的"画出去。
 */
async function callSettings(method: string, payload: Record<string, unknown>): Promise<SettingsSnapshot> {
  let response: Response
  try {
    response = await fetch(settingsRouteUrl(method), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch (error) {
    throw new SettingsCallError('network', error instanceof Error ? error.message : String(error))
  }
  const parsed = (await response.json().catch(() => null)) as
    | { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } }
    | null
  if (!response.ok || parsed === null || parsed.ok !== true || parsed.value === undefined) {
    throw new SettingsCallError(parsed?.error?.code ?? 'http', parsed?.error?.message ?? `HTTP ${response.status}`)
  }
  return parsed.value as SettingsSnapshot
}

/** 把一次调用失败翻成给用户看的中文。宿主的 message 已经是中文的，就原样用。 */
function describeSettingsError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  const message = (error as { message?: unknown } | null)?.message
  const text = typeof message === 'string' && message !== '' ? message : String(error)
  if (code === 'network') return `连不上宿主：${text}`
  if (code === 'unknown-method') {
    return '宿主没有这条设置路由（这一版 dsh-mind 或宿主需要重新加载）。'
  }
  return text
}

/** 从事件里取输入框的值（不用 DOM 类型，客户端只用得到这两种）。 */
function inputTextOf(event: unknown): string {
  const target = (event as { target?: { value?: unknown } } | null)?.target
  return typeof target?.value === 'string' ? target.value : ''
}

/** 某个字段当前显示什么值：**草稿优先**（用户刚敲的不能被一次刷新盖掉）。 */
/**
 * 这个字段现在应当显示什么值。
 *
 * **只读宿主给的值**（2026-12-04 起没有草稿了）。
 *
 * 这正是用户要的顺序：界面显示的是"配置现在是什么"，不是"我刚才点成了什么"。
 * 保存失败时界面一动不动，因为它本来就没被改过。
 */
function shownValue(snapshot: SettingsSnapshot | null, field: SettingsField): unknown {
  const value = snapshot?.value
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (Object.prototype.hasOwnProperty.call(record, field.key)) return record[field.key]
  }
  return field.fallback
}

/**
 * 这个值能不能交给宿主。
 *
 * 为什么在这里挡一道：宿主会把不合规的值退回来（400），但那句话是给开发者看的；
 * 用户在输入框里看到"不能小于 0"要直接得多。**两边都拦**，不是二选一。
 */
function issueOf(field: SettingsField, raw: unknown): string | undefined {
  if (field.kind === 'boolean') return typeof raw === 'boolean' ? undefined : '只能是开或关'
  if (field.kind === 'number') {
    const text = typeof raw === 'number' ? String(raw) : String(raw ?? '').trim()
    if (text === '') return '不能留空'
    const value = Number(text)
    if (!Number.isFinite(value)) return '要填一个数字'
    if (field.min !== undefined && value < field.min) return `不能小于 ${field.min}`
    if (field.max !== undefined && value > field.max) return `不能大于 ${field.max}`
    return undefined
  }
  return typeof raw === 'string' ? undefined : '要填一段文字'
}

/** 一行控件。 */
function SettingsRow(props: {
  field: SettingsField
  shown: unknown
  /** 这一项正在写盘：控件禁用 + 一个小转圈（用户要的"最多加个加载动画并禁用"）。 */
  pending: boolean
  issue: string | undefined
  disabled: boolean
  onEdit: (key: string, value: unknown) => void
  /**
   * 第 2 行（说明的下面）。只给"这一行需要附带一块操作"的字段用——
   * 目前只有调试日志（显示日志路径 + 打开文件夹）。
   */
  extra?: unknown
}): unknown {
  const { field, shown, pending, issue, disabled } = props
  // 写盘期间禁用：用户点第二下没有意义（而且会撞 revision 乐观锁）
  const locked = disabled || pending
  const control = ((): unknown => {
    if (field.kind === 'boolean') {
      const on = shown === true
      /**
       * 开关的加载动画画在**滑块里**（2026-12-11 用户指出）。
       *
       * 原来 `Spinner` 是 `setCtrl` 的一个兄弟节点，所以它出现在开关**左边**——
       * 用户原话：「开关的加载动画，按照标准的写法，不是滑块上显示吗，你这怎么显示到左侧了」。
       *
       * 标准做法是：转圈**替换滑块**。开关本身还在原地、还是那个尺寸，
       * 只是圆点变成一个小转圈——这就是"这一格正在写"的样子，
       * 不额外占地方、也不会让整行控件左右乱跳。
       */
      return h(
        'button',
        {
          key: 'c',
          type: 'button',
          role: 'switch',
          'aria-checked': on,
          'aria-busy': pending ? true : undefined,
          title: pending ? '正在保存……' : on ? '已开启' : '已关闭',
          style: Object.assign(
            {},
            S.setToggle,
            on ? S.setToggleOn : {},
            pending ? { cursor: 'default', opacity: 0.75 } : {},
          ),
          disabled: locked,
          onClick: () => props.onEdit(field.key, !on),
        },
        pending
          ? // 写盘时滑块原地变成转圈：位置跟着开关状态走（开在右、关在左）。
            h('span', {
              key: 'spin',
              style: Object.assign({}, S.setToggleKnob, on ? S.setToggleKnobOn : {}, S.setToggleSpin),
            }, h(Spinner, { size: 14, tone: 'onKnob' }))
          : h('span', { key: 'k', style: Object.assign({}, S.setToggleKnob, on ? S.setToggleKnobOn : {}) }),
      )
    }
    if (field.kind === 'number') {
      /**
       * 输入框的转圈在**框内右侧**（2026-12-11 用户指出）。
       *
       * 原来转圈在框外面（左边），于是"保存中"的反馈不在用户正在看的那个框里。
       * 现在包一层 `setInputWrap`，转圈绝对定位在右边，并给输入框加右内边距，
       * 文字不会钻到转圈底下。
       */
      return h(
        'span',
        { key: 'c', style: S.setInputWrap },
        h('input', {
          type: 'number',
          style: Object.assign(
            {},
            S.setInput,
            issue === undefined ? {} : S.setInputBad,
            pending ? S.setInputWithSpin : {},
          ),
          value: shown === undefined || shown === null ? '' : String(shown),
          min: field.min,
          max: field.max,
          disabled: locked,
          onChange: (event: unknown) => props.onEdit(field.key, inputTextOf(event)),
        }),
        pending ? h('span', { key: 'spin', style: S.setInputSpin }, h(Spinner, { size: 13 })) : null,
      )
    }
    return h(
      'span',
      { key: 'c', style: S.setInputWrap },
      h('input', {
        type: 'text',
        style: Object.assign(
          {},
          S.setInput,
          S.setInputText,
          pending ? Object.assign({}, S.setInputWithSpin, { width: '100%', minWidth: '300px' }) : {},
        ),
        value: shown === undefined || shown === null ? '' : String(shown),
        disabled: locked,
        onChange: (event: unknown) => props.onEdit(field.key, inputTextOf(event)),
      }),
      pending ? h('span', { key: 'spin', style: S.setInputSpin }, h(Spinner, { size: 13 })) : null,
    )
  })()

  const hint =
    field.kind === 'number' && !locked && field.min !== undefined && field.max !== undefined
      ? h('span', { key: 'h', style: S.setRange }, `${field.min} – ${field.max}`)
      : null

  return h(
    'div',
    // 灰着的行整体降一点对比度：让人一眼看出"这一行不是我现在能拨的东西"。
    { key: field.key, style: Object.assign({}, S.setRow, field.disabled === true ? S.setRowLocked : {}) },
    h(
      'div',
      { key: 'info', style: S.setInfo },
      h(
        'div',
        { key: 'label', style: S.setLabel },
        field.label,
        field.disabled === true ? h('span', { key: 'l', style: S.setLocked }, ' · 暂时不支持') : null,
      ),
      h('div', { key: 'desc', style: S.setDesc }, field.description),
      issue === undefined ? null : h('div', { key: 'issue', style: Object.assign({}, S.setDesc, S.setNoteBad) }, issue),
      props.extra === undefined ? null : h('div', { key: 'extra', style: S.setExtra }, props.extra),
    ),
    // 写盘的反馈在**控件自己身上**（2026-12-11 用户指出位置不对）：
    //   开关 → 滑块原地变成转圈；输入框 → 框内右侧一个转圈。
    // 不再在控件左边外挂一个节点——那会让"保存中"的提示离开用户正在看的那个控件，
    // 而且控件会左右跳一下。
    h('div', { key: 'ctrl', style: S.setCtrl }, hint, control),
  )
}

/**
 * 一个转圈。
 *
 * ## 为什么用 `animateTransform` 而不是 CSS 动画
 *
 * CSS `@keyframes` 必须写在样式表里，而这个客户端插件的产物是
 * `window.__ModuleLoader__.load({...})` 的一个工厂函数——没有 CSS 入口，
 * 也没有地方注入 `<style>`（硬插 `document.head` 会在 HMR 时重复注入、
 * 而且清理不干净）。
 *
 * 所以这里用内联 `<svg>` + `<animateTransform type="rotate">`——
 * SMIL 动画不依赖 CSS，在 Chromium 里是原生的。
 * 代价：SMIL 是较老的规范；但一个纯装饰的小转圈不值得为此去动 `document.head`。
 *
 * ## 两个用法（2026-12-11）
 *
 * - `size`：像素边长。滑块里用 14（正好盖住圆点），输入框里用 13。
 * - `tone: 'onKnob'`：画在**滑块内部**时用。滑块的底是品牌色或灰，
 *   转圈的底色环要在那上面看得见，所以换成半透明白，别用中性灰（那会糊成一片）。
 *
 * @param props.size 边长（默认 12）
 * @param props.tone `onKnob` = 画在滑块里
 */
function Spinner(props: { size?: number; tone?: 'onKnob' } = {}): unknown {
  const size = props.size ?? 12
  const onKnob = props.tone === 'onKnob'
  const center = size / 2
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: `0 0 ${size} ${size}`,
      style: { flex: '0 0 auto', display: 'block' },
    },
    h('circle', {
      cx: center,
      cy: center,
      r: center - 1.5,
      fill: 'none',
      // 底环：滑块里用半透明白，框里用中性灰
      stroke: onKnob
        ? 'rgba(255, 255, 255, 0.45)'
        : 'var(--dsw-alias-border-l2, rgba(0,0,0,0.18))',
      strokeWidth: 1.5,
    }),
    h(
      'circle',
      {
        cx: center,
        cy: center,
        r: center - 1.5,
        fill: 'none',
        // 转的那一弧：滑块里用白色（在品牌色/灰底上最清楚），框里用品牌色
        stroke: onKnob ? '#fff' : 'var(--dsw-alias-brand-primary, rgba(90,120,255,0.9))',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeDasharray: `${(center - 1.5) * 1.55} ${(center - 1.5) * 5.15}`,
      },
      h('animateTransform', {
        attributeName: 'transform',
        type: 'rotate',
        from: `0 ${center} ${center}`,
        to: `360 ${center} ${center}`,
        dur: '0.7s',
        repeatCount: 'indefinite',
      }),
    ),
  )
}

/**
 * 设置页最上面那块：**人格文档本身**。
 *
 * ## 为什么它不是普通的一行配置
 *
 * 人格存在档案里（`$DSH_HOME/dsh-mind/global/persona.jsonl.zst`），不在 profile 的 Config 里。
 * 两者生命周期完全不同：配置改了就定死，人格会随经历演化。所以它有自己的读写路由
 * （`persona.get` / `persona.update`），不走 `settings.update`。
 *
 * ## 三条行为约定
 *
 * 1. **保存前不动任何东西**——草稿只活在这个组件里，点保存才写档案。
 * 2. **写盘失败要说出来**：`ok:false` 就红字报，绝不写个"已保存"糊过去。
 * 3. **空着不给存**：人格不能是空的。真要清掉它有个明确的入口（`/mind reset-archive`），
 *    不该是"把文本框删空然后保存"——那太容易误操作了。
 */
function PersonaBlock(props: { snapshot: SettingsSnapshot | null }): unknown {
  const [text, setText] = react.useState<string>('')
  const [loaded, setLoaded] = react.useState<boolean>(false)
  const [note, setNote] = react.useState<SettingsNote | null>(null)
  const [busy, setBusy] = react.useState<boolean>(false)

  const payload = props.snapshot?.persona
  const serverText = payload?.text ?? ''

  // 首次拿到数据时灌一次草稿。之后**不跟着服务端刷新**——否则用户正在打字时被覆盖。
  react.useEffect(() => {
    if (loaded || payload === undefined) return
    setText(serverText)
    setLoaded(true)
  }, [payload, serverText, loaded])

  const dirty = loaded && text !== serverText
  const sourceLabel =
    payload === undefined || payload.source === null
      ? '还没有'
      : payload.source === 'user'
        ? '你定的'
        : payload.source === 'generated'
          ? '初始化生成的'
          : '它自己写的'

  const save = (): void => {
    if (busy || !dirty) return
    if (text.trim() === '') {
      setNote({ kind: 'bad', text: '人格不能是空的。真要把它整个清掉，用 `/mind reset-archive`。' })
      return
    }
    setBusy(true)
    setNote(null)
    void callSettings('persona.update', { text })
      .then((next) => {
        setText(next.persona?.text ?? text)
        setNote({ kind: 'ok', text: '已写进档案，下一个事件起生效（不用换会话）。' })
      })
      .catch((error: unknown) => {
        setNote({ kind: 'bad', text: `没存上：${describeSettingsError(error)}` })
      })
      .finally(() => setBusy(false))
  }

  return h(
    'section',
    { key: 'persona', style: S.setGroup },
    h(
      'div',
      { key: 't', style: S.setGroupTitle },
      '自我介绍',
      h(
        'span',
        { key: 'src', style: Object.assign({}, S.setDesc, { marginLeft: '8px' }) },
        `${sourceLabel}${payload === undefined || payload.at === 0 ? '' : `｜${agoTextOf(payload.at)}`}` +
          (payload !== undefined && payload.evidence.length > 0 ? `｜依据 ${payload.evidence.length} 条记忆` : ''),
      ),
    ),
    h(
      'div',
      { key: 'n', style: S.setGroupNote },
      '这段话会被原样放进系统提示词，决定它每一句话怎么说。按小节写（## 我怎么说话 之类），' +
        '每一条都要是"什么情况下怎么做"，不要写"我认真负责"这种形容词。' +
        '你改了之后它仍然可以自己调整——这本就是它自己的，你只是给个更好的起点。',
    ),
    h(
      'textarea',
      {
        key: 'box',
        style: S.setTextarea,
        value: text,
        spellcheck: false,
        placeholder:
          '## 我怎么想事\n- ...\n\n## 我怎么说话\n- 开口直接进事。"行"、"这个不行"都是我的开头。\n\n## 我不用这些词\n总之、希望对你有帮助',
        onInput: (event: unknown) => setText(inputTextOf(event)),
        onChange: (event: unknown) => setText(inputTextOf(event)),
      },
    ),
    // 按钮靠右：**主动作在最右**（保存），破坏性的在它左边。这是设置面板的通用习惯，
    // 也让人不会手滑——左右两侧的顺序和"读→改→存"的视线方向一致。
    h(
      'div',
      { key: 'bar', style: S.setBarRight },
      note === null
        ? null
        : h(
            'span',
            {
              key: 'note',
              style: Object.assign(
                {},
                S.setNote,
                note.kind === 'ok' ? S.setNoteOk : note.kind === 'warn' ? S.setNoteWarn : S.setNoteBad,
              ),
            },
            note.text,
          ),
      h(
        'button',
        {
          key: 'reload',
          type: 'button',
          style: Object.assign({}, S.setBtn, S.setBtnGhost),
          disabled: busy || !dirty,
          onClick: () => {
            setText(serverText)
            setNote({ kind: 'warn', text: '已丢弃还没保存的改动。' })
          },
        },
        '丢弃改动',
      ),
      h(
        'button',
        {
          key: 'save',
          type: 'button',
          style: Object.assign({}, S.setBtn, busy || !dirty ? { opacity: 0.55 } : {}),
          disabled: busy || !dirty,
          onClick: () => save(),
        },
        busy ? '保存中……' : dirty ? '保存' : '保存',
      ),
    ),
    h(
      'div',
      { key: 'hint', style: S.setFoot },
      '想让它自己写一份（会弹几个问题）：在会话里敲 `/mind init`；想让它按这些天的经历重写：`/mind init reset`。',
    ),
  )
}

/** 档位 → 一句人话。`normal` 也要说，因为"什么都没加"本身就是一种状态。 */
function tensionTextOf(t: 'tight' | 'normal' | 'loose' | undefined): string {
  if (t === 'tight') return '紧一点：短句、不寒暄、拿不准的标出来'
  if (t === 'loose') return '松一点：可以多给一句为什么，该下判断就下'
  return '正常：照人格文档说，没有额外加减'
}

/** 一个时间戳 → "3 天前"这种。0 表示没有。 */
function agoTextOf(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  const days = Math.floor((Date.now() - at) / 86_400_000)
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  if (days < 30) return `${days} 天前`
  return `${Math.floor(days / 30)} 个月前`
}

/**
 * 设置面板里的「心念」页。
 *
 * 三条自己在意的：
 *
 * 1. **值的真相在宿主**。这一页只存"用户改了但还没保存的草稿"，从不把配置存第二份——
 *    否则改完在别处一看还是旧的，那种错最难查。
 * 2. **拿不到就如实说**。宿主没提供设置服务时，页面照旧把字段和说明列出来（那是编译期就定下的知识），
 *    但控件是灰的，并在最上面写清为什么——**不编一份"看起来正常的默认值"当真的值**。
 * 3. **改的是改过的字段**。保存只发改过的那几个 key，不是把整份配置回写一遍。
 */
function SettingsSection(): unknown {
  const [snapshot, setSnapshot] = react.useState<SettingsSnapshot | null>(null)
  const [loadError, setLoadError] = react.useState<string | null>(null)
  const [note, setNote] = react.useState<SettingsNote | null>(null)
  const [busy, setBusy] = react.useState<boolean>(false)
  /**
   * 正在写盘的那一项（键名）。`null` = 没在写。
   *
   * 为什么按字段记而不是一个全局 busy：全局 busy 会让**所有**控件一起灰掉，
   * 而实际只在写一项。用户该看到的是"我改的这一项在存"，不是"整页在存"。
   */
  const [pendingKey, setPendingKey] = react.useState<string | null>(null)
  /** 「打开日志文件夹」正在执行。只用来把按钮换成转圈并防连点（用户要求不要文字反馈）。 */
  /**
   * 两个不可逆动作的"待确认"状态（2026-12-04）。
   *
   * 为什么不用 `window.confirm`：客户端 `require` 只有 `react`，
   * 而桌面壳里 `confirm` 是否可用不该赌——按钮原地变成"确定要……？"最稳，
   * 而且用户一眼看得出"我刚才点的是哪个"。
   */
  const [resetArmed, setResetArmed] = react.useState<boolean>(false)
  const [clearArmed, setClearArmed] = react.useState<boolean>(false)
  const [dangerNote, setDangerNote] = react.useState<SettingsNote | null>(null)
  /**
   * 「清空全部记忆」的**结果**（2026-12-11）。
   *
   * ## 为什么单独一个 state
   *
   * 用户原话：
   *
   * > 清空记忆必须要翻到底下才能看到
   *
   * 「清空」按钮在**记忆组末尾**（页面中段），而结果原来写进 `dangerNote`，
   * 那是**页脚**——中间隔着好几屏。点了按钮，反馈出现在眼睛看不到的地方。
   *
   * 和确认区同一个道理：**反馈必须出现在动作发生的地方**。
   * 所以清空的结果就地显示在记忆组里，不进页脚。
   *
   * 「重置」留在页脚：按钮本来就在页脚，那里就是它该出现的地方。
   */
  const [clearResult, setClearResult] = react.useState<SettingsNote | null>(null)

  // 挂载时读一次。
  //
  // `cancelled` 是必须的：这一页可能被用户很快切走，切走之后 setState 会警告（而且那份快照也没人看）。
  // 读回来的值**不碰草稿**：显示时草稿优先（见 `shownValue`），所以用户挂载后立刻敲的字不会被盖掉。
  react.useEffect(() => {
    let cancelled = false
    void callSettings('settings.get', {})
      .then((next) => {
        if (cancelled) return
        setSnapshot(next)
        setLoadError(null)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setLoadError(describeSettingsError(error))
      })
    return () => {
      cancelled = true
    }
  }, [])

  /**
   * 改一项：**立刻写，成功之后界面才变**。
   *
   * ## 2026-12-04 重做：从"乐观更新"改成"写完才算"
   *
   * 用户的原话点破了一件事：
   *
   * > 「所有的操作，顺序是改文件，改程序配置，最后再更新界面，
   * >  所以前面失败了，界面是不会有变化的，你最多就是在对应的地方加一个加载动画并禁用」
   *
   * 之前那套是**乐观更新**：先在本地草稿里改成新值、界面立刻显示新值，
   * 然后发请求。失败了再退回旧值——
   *
   * 问题是"退回"这一步在真机上根本没发生（`settings.update` 被拒时只弹了红字，
   * 控件上还是用户改后的样子）。于是用户看到的是**一个存进去了的假象**，
   * 而实际配置没动。这比"点了没反应"糟得多。
   *
   * 现在的顺序：
   *   ① 发请求（宿主去写 `cordis.patch.yml` + 改 live 配置）
   *   ② 成功 → 用**宿主返回的新值**刷新界面
   *   ③ 失败 → 界面**一动不动**（它显示的一直是宿主上的值），只弹红字说为什么
   *
   * 所以这一页**没有草稿**了：`shownValue` 直接读 `snapshot`。
   * "待保存"这个状态也就不存在了——没有草稿，哪来的待保存。
   */
  const savingRef = react.useRef<boolean>(false)
  const pendingRef = react.useRef<Record<string, unknown> | null>(null)
  /**
   * `save` 的引用：`edit` 定义在它前面，而数字框的防抖回调要调它。
   * 一个 ref 桥接比把半个组件重排安全。
   */
  const saveRef = react.useRef<(next?: Record<string, unknown>) => void>(() => {})
  /** 数字框的防抖计时器（只有它需要，见 `edit` 的说明）。 */
  const pendingTimer = react.useRef<ReturnType<typeof setTimeout> | null>(null)

  const edit = (key: string, value: unknown): void => {
    // 只有数字框需要防抖：打字中途的 `1` → `12` → `120` 会被当成三次改动。
    // 开关点一下就定了、文本框（路径）敲字也是逐字的，但它们都不是"中间值会错"的场景。
    const field = fields.find((candidate) => candidate.key === key)
    const one: Record<string, unknown> = { [key]: value }
    if (field?.kind !== 'number') {
      saveRef.current(one)
      return
    }
    pendingRef.current = pendingRef.current === null ? one : { ...pendingRef.current, ...one }
    if (pendingTimer.current !== null) clearTimeout(pendingTimer.current)
    pendingTimer.current = setTimeout(() => {
      pendingTimer.current = null
      const next = pendingRef.current
      pendingRef.current = null
      if (next !== null) saveRef.current(next)
    }, 500)
  }

  const fields: SettingsField[] = snapshot?.fields ?? []
  const available = snapshot?.available === true
  // 能写 = 有设置服务。**不**因为「暂时认不出自己那一条记录」就把整页禁掉：
  // 用户点了没反应，比明说"存不进去"更糟（这是真机上踩出来的）。
  const writable = available

  /**
   * 保存一版改动。
   *
   * ## 2026-12-04：从"乐观更新"改成"写完才算"
   *
   * 用户的原话点破了顺序：
   *
   * > 「所有的操作，顺序是改文件，改程序配置，最后再更新界面，
   * >  所以前面失败了，界面是不会有变化的，你最多就是在对应的地方加一个加载动画并禁用」
   *
   * 之前是先改本地草稿、界面立刻显示新值，再发请求——失败了"退回"这一步
   * 在真机上根本没发生，于是用户看到一个**存进去了的假象**。
   *
   * 现在：发请求 → 成功才用宿主回的新值刷新界面 → 失败界面一动不动。
   *
   * 两个仍然要处理的坑：
   *  1. 数字框打字中途（`1` → `12` → `120`）：`edit` 里做了防抖。
   *  2. 并发写撞 revision 乐观锁：`savingRef` 保证同一时刻只有一次在飞，
   *     途中来的改动排队等它完成。
   */
  const save = (changes?: Record<string, unknown>): void => {
    if (snapshot === null || !writable || changes === undefined) return
    const keys = fields.filter((field) => Object.prototype.hasOwnProperty.call(changes, field.key))
    if (keys.length === 0) return
    const broken = keys.filter((field) => issueOf(field, changes[field.key]) !== undefined)
    if (broken.length > 0) {
      const first = broken[0]
      setNote({ kind: 'bad', text: `${first.label}：${issueOf(first, changes[first.key])}` })
      return
    }
    // 同一时刻只允许一次写：宿主的 `update` 带 revision 乐观锁，
    // 第二次并发请求会拿着过期 revision 被拒（那是"我明明改了却没生效"的来源）。
    if (savingRef.current) {
      pendingRef.current = changes
      return
    }
    savingRef.current = true
    setBusy(true)
    setPendingKey(keys.length === 1 ? (keys[0] as SettingsField).key : null)
    setNote(null)
    const patch: Record<string, unknown> = {}
    for (const field of keys) {
      const raw = changes[field.key]
      patch[field.key] = field.kind === 'number' && typeof raw !== 'number' ? Number(String(raw).trim()) : raw
    }
    void callSettings('settings.update', { patch, expectedRevision: snapshot.revision })
      .then((next) => {
        // **只有到这里界面才变**：用的是宿主回给我们的新快照，不是我们猜的值。
        setSnapshot(next)
        setNote(null)
        setPendingKey(null)
        const queued = pendingRef.current
        if (queued !== null) {
          pendingRef.current = null
          savingRef.current = false
          setBusy(false)
          saveRef.current(queued)
        }
      })
      .catch((error: unknown) => {
        const code = (error as { code?: unknown } | null)?.code
        if (code === 'settings-conflict') {
          // 冲突 = 手上的 revision 过期。界面显示的本来就是宿主上的值，
          // 所以这里只重读一次让它回到真相，**不需要退回任何东西**。
          void callSettings('settings.get', {})
            .then((fresh) => setSnapshot(fresh))
            .catch(() => undefined)
          setNote({ kind: 'bad', text: '这些值刚在别处被改过，这次没写进去。界面已刷成最新值，再改一次即可。' })
        } else {
          // 失败 → 界面**一动不动**（它一直显示宿主上的值）。只把原因说出来。
          setNote({ kind: 'bad', text: describeSettingsError(error) })
        }
        setPendingKey(null)
        pendingRef.current = null
      })
      .finally(() => {
        savingRef.current = false
        setBusy(false)
        setPendingKey(null)
      })
  }

  // 让防抖回调拿到最新的 `save`（它闭包着 snapshot 这些会变的值）。
  saveRef.current = save

  /** 重置全部配置：**只动配置项**，记忆与自我介绍保留。 */
  const doResetConfig = (): void => {
    setBusy(true)
    setDangerNote({ kind: 'warn', text: '正在重置配置……' })
    void callSettings('settings.reset', { expectedRevision: snapshot?.revision })
      .then((next) => {
        setSnapshot(next)
        setNote(null)
        setNote(null)
        setDangerNote({ kind: 'ok', text: '所有配置已恢复默认值。记忆与自我介绍没动。' })
      })
      .catch((error: unknown) => {
        setDangerNote({ kind: 'bad', text: `重置失败：${describeSettingsError(error)}` })
      })
      .finally(() => setBusy(false))
  }

  /** 清空全部记忆：**只动记忆**，配置与自我介绍保留。 */
  const doClearMemory = (): void => {
    setBusy(true)
    setClearResult({ kind: 'warn', text: '正在清空记忆……' })
    void callSettings('memory.clear', {})
      .then((next) => {
        setSnapshot(next)
        const detail =
          typeof (next as { cleared?: unknown }).cleared === 'string'
            ? String((next as { cleared?: unknown }).cleared)
            : ''
        // 结果**就地在记忆组里显示**（见 `clearResult`）：不再写页脚。
        setClearResult({ kind: 'ok', text: detail === '' ? '记忆已清空。' : detail })
      })
      .catch((error: unknown) => {
        setClearResult({ kind: 'bad', text: `清空失败：${describeSettingsError(error)}` })
      })
      .finally(() => setBusy(false))
  }

  /* ── 页面骨架 ── */

  // 标题下**不印**命名空间与版本号：那是实现细节（命名空间名字还是宿主按挂载方式给的），
  // 对用户没有意义，印错了更糟。页面顶部那行内部信息被用户点名过一次了。
  const header = h(
    'div',
    { key: 'head', style: S.head },
    h(
      'div',
      { key: 't', style: { ...S.title, display: 'flex', alignItems: 'center', gap: '8px' } },
      // 左侧导航那一格的图标改不了：`settings.section` 的注册字段只有 id/order/label，
      // 宿主给每一页画统一的齿轮。所以把自己这枚"心 + 脉搏"画在页面标题旁边。
      h(MindIcon, { size: 18 }),
      '心念',
    ),
    h(
      'div',
      { key: 'sub', style: S.setFoot },
      '决定它开不开、脾气多大、记性多好、以及忘得多快。改完自动保存，不用重启。',
    ),
  )

  /**
   * 顶部提示：**只在真出错时出现**（2026-12-04 用户："前面的回复那行提示不对，去掉"）。
   *
   * 去掉的是「设置里还没有「心念」这一条记录」那一条。它说的是实现细节
   * （宿主按挂载方式给命名空间），用户拿它没办法，而它又常年挂在那儿当作"坏了"。
   *
   * 保留的是"读不到设置"这种**真错误**：那时控件确实不能用，非说不可。
   */
  const banners: unknown[] = []
  if (loadError !== null) {
    banners.push(
      h('div', { key: 'load', style: Object.assign({}, S.setBanner, S.setBannerBad) }, `读不到设置：${loadError}`),
    )
  } else if (snapshot === null) {
    banners.push(h('div', { key: 'loading', style: S.setBanner }, '正在读宿主上的配置……'))
  } else if (snapshot.available !== true) {
    // 拿不到设置服务时用的就是宿主给的那句话，外加一句"那怎么办"。
    banners.push(
      h(
        'div',
        { key: 'none', style: S.setBanner },
        snapshot.reason ?? '这台宿主没有提供设置服务，只能用配置文件改。',
        h('div', { key: 'x', style: S.setFoot }, '下面的字段与说明仍然列出来，但控件不可编辑。'),
      ),
    )
  }

  /* 顶部那排按钮（保存/丢弃/重新读取）在 2026-12-04 全删了，改成"改完自动保存"。
     这里只留一行状态：保存中 / 刚存好 / 出错了。看得见反馈，但不占位置。 */
  const saveBar =
    note === null
      ? null
      : h(
          'div',
          {
            key: 'note',
            style: Object.assign(
              { fontSize: '12px', lineHeight: 1.6, marginTop: '8px' },
              note.kind === 'ok' ? S.setNoteOk : note.kind === 'warn' ? S.setNoteWarn : S.setNoteBad,
            ),
          },
          note.text,
        )

  /**
   * 调试日志那一行的第 2 行：**只显示日志路径**（2026-12-04）。
   *
   * ## 为什么必须有它
   *
   * 打开「调试日志」之后，日志写进 `~/.dsh/dsh-mind/log/mind.log`——
   * 而这个路径用户**根本猜不到**。开关开了、日志写了，但人找不到，
   * 那这个开关等于没有。
   *
   * ## 为什么没有「打开文件夹」按钮了（2026-12-04 用户决定）
   *
   * 原话：「打开文件夹不做了，这个嵌入到 electron 后，逻辑上可能有些问题」。
   *
   * 判断是对的：插件跑在宿主 Node 进程里，用 `spawn` 去拉起资源管理器，
   * 中间隔着 Electron 的进程模型与沙箱。实测 `spawn('explorer', [dir])`
   * 会**静默什么都不做**（单实例程序把请求转给已有实例，而 detached 切断了那条通道），
   * 换成 `cmd /c start` 也依赖桌面会话能不能被这个进程碰到。
   * 一条"能不能打开窗口"取决于部署形态的功能，不值得留在插件里。
   *
   * 路径照旧显示，**可选中复制**——用户自己粘贴到资源管理器地址栏，一步的事，
   * 而且这条路在哪都不会坏。
   */
  const logDirExtra = (): unknown => {
    const dir = snapshot?.logDir ?? ''
    if (dir === '') return null
    return h(
      'div',
      { key: 'logdir', style: S.setLogDirRow },
      h('span', { key: 'p', style: S.setLogDirPath, title: dir }, dir),
    )
  }

  /**
   * 有没有写过自我介绍（人格文档）。
   *
   * 2026-12-20 用户：「这个说话习惯，一旦有自我介绍了，这个就不显示了」。
   * 「说话习惯（只在没写过自我介绍时用）」那一组是**兜底**：文档一旦存在，注入与面板
   * 用的都是文档，这组「漂移上限」就不再是现在生效的东西。所以有文档时整组不渲染。
   *
   * 判据用快照里的 `persona.empty`（服务端 `doc === null` 的结论），
   * 不在前端自己看文本长度——那是第二份真相。
   */
  const hasPersonaDoc = snapshot !== null && snapshot.persona !== undefined && snapshot.persona.empty === false
  const groups = (snapshot?.groups ?? []).map((group) => {
    // 有自我介绍了：「说话习惯」那组兜底整组不显示（2026-12-20 用户要求）。
    if (hasPersonaDoc && group.id === 'fallback') return null
    /**
     * 这一组装的是**记忆开关**吗？关着时其余记忆设置收起（2026-12-16 用户要求）。
     *
     * 用户原话：
     *
     * > 记忆关掉之后，记忆这块设置也应该是不显示的
     *
     * 判断看 `keys` 里有没有 `memoryEnabled`，不写死组名——
     * 和总控制那组的判据同一套（`holdsMaster` 看 `enabled`）。
     *
     * **只收其余项，不收开关本身**：和总控制死锁同一个道理——
     * 把开关一起藏了，用户就再也打不开记忆了（总控制那次已经栽过）。
     */
    const holdsMemorySwitch = group.keys.includes('memoryEnabled')
    const memoryOn =
      !holdsMemorySwitch ||
      shownValue(snapshot, { key: 'memoryEnabled', kind: 'boolean', fallback: false } as SettingsField) === true
    const rows: unknown[] = []
    for (const key of group.keys) {
      const field = fields.find((candidate) => candidate.key === key)
      if (field === undefined) continue
      // 记忆关着：这一组只留「开启记忆」那一行。
      if (!memoryOn && key !== 'memoryEnabled') continue
      const shown = shownValue(snapshot, field)
      rows.push(
        SettingsRow({
          field,
          shown,
          // 只有正在写的那一项转圈：其它项保持正常，因为它们显示的是真值、也没在动
          pending: busy && pendingKey === field.key,
          issue: undefined,
          disabled: !writable || field.disabled === true,
          onEdit: edit,
          extra: field.key === 'debugLog' ? logDirExtra() : undefined,
        }),
      )
    }
    // 总控制那一组没有标题（它只有一个开关，标题就是它自己的名字）
    //
    // 2026-12-04：**「清空全部记忆」按钮挂在记忆组末尾**（用户要求）。
    // 2026-12-10：二次确认改成**原地展开**（见 `S.setConfirmBox` 的说明）。
    const actions =
      !holdsMemorySwitch || !memoryOn
        ? null
        : h(
            'div',
            { key: 'mem-actions', style: S.setRowActions },
            clearArmed
              ? // 已按下：原地换成一整条确认区，位置不动。
                h(
                  'div',
                  { key: 'clear-confirm', style: S.setConfirmBox },
                  h(
                    'div',
                    { key: 't', style: S.setConfirmText },
                    '确认要清空全部记忆？这会删掉它记得的所有事（配置与自我介绍不动）。',
                  ),
                  h(
                    'div',
                    { key: 'b', style: S.setConfirmBtns },
                    h(
                      'button',
                      {
                        key: 'cancel',
                        type: 'button',
                        // 取消用**次要样式**：主按钮样式是品牌色实心，
                        // 放在确认区里比"确认"还显眼，等于故意引导人点错。
                        style: Object.assign({}, S.setBtn, S.setBtnGhost),
                        onClick: () => setClearArmed(false),
                      },
                      '取消',
                    ),
                    h(
                      'button',
                      {
                        key: 'ok',
                        type: 'button',
                        style: Object.assign({}, S.setBtn, S.setBtnDanger),
                        disabled: busy,
                        onClick: () => {
                          setClearArmed(false)
                          doClearMemory()
                        },
                      },
                      '清空',
                    ),
                  ),
                )
              : h(
                  'button',
                  {
                    key: 'clearMem',
                    type: 'button',
                    style: Object.assign({}, S.setBtn, S.setBtnDanger),
                    disabled: busy,
                    onClick: () => {
                      setClearArmed(true)
                      // 不再往页脚写提示（那是最初的错）：确认区自己带说明。
                      setDangerNote(null)
                    },
                  },
                  '清空全部记忆',
                ),
          )
    /**
     * 清空的**结果**就地显示（2026-12-11）。
     *
     * 放在 `actions` 下面，也就是按钮的正下方——点完眼睛不用动。
     * 只有记忆组才有这块（`clearResult` 只由 `doClearMemory` 写）。
     */
    const clearNote =
      !holdsMemorySwitch || !memoryOn || clearResult === null
        ? null
        : h(
            'div',
            {
              key: 'clear-note',
              style: Object.assign(
                {
                  marginTop: '8px',
                  padding: '8px 10px',
                  borderRadius: '8px',
                  fontSize: '12px',
                  lineHeight: 1.65,
                  whiteSpace: 'pre-wrap',
                  border: '1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.10))',
                },
                clearResult.kind === 'ok' ? S.setNoteOk : clearResult.kind === 'warn' ? S.setNoteWarn : S.setNoteBad,
              ),
            },
            clearResult.text,
          )
    /**
     * 记忆关着时，这一组只剩开关；原来的说明说的是"记忆是什么"，
     * 此刻更该说的是"其余去哪了"。和总控制那组收起时的那句说明同一口气。
     */
    const groupNote =
      holdsMemorySwitch && !memoryOn
        ? '记忆关着，其余记忆设置已收起。打开上面这个开关就都回来。'
        : group.note
    return h(
      'section',
      { key: group.id, style: group.title === '' ? S.setGroupBare : S.setGroup },
      group.title === '' ? null : h('div', { key: 't', style: S.setGroupTitle }, group.title),
      groupNote === '' ? null : h('div', { key: 'n', style: S.setGroupNote }, groupNote),
      rows,
      actions,
      clearNote,
    )
  })

  /**
   * 总控制关掉时，**下面全部收起**（2026-12-04 用户要求）。
   *
   * 关键是"不渲染"而不是"渲染成灰的"：灰着的几十行还在占版面，
   * 而"关掉总控制"的意思本来就是这个插件此刻不做事。
   *
   * ## 一个死锁（2026-12-11 用户实机撞上）
   *
   * 原来这里写的是 `...(masterOn ? groups : [])`——把**所有组**都藏了。
   * 而「总控制」那个开关本身就在 `master` 组里，于是：
   *
   * > 我把总开关关了，怎么就打不开了
   *
   * 关了之后开关也没了，页面上再没有任何东西能把它打开。**只能改配置文件才能救回来**，
   * 而这正是用户最不该被迫做的事。
   *
   * 修法：**装「总控制」的那一组永远渲染**，其余组关掉时收起。
   * 判据看 `keys` 里有没有 `enabled`，而不是写死组名——
   * 哪天 `enabled` 换到别的组，这里不用跟着改。
   */
  const masterOn =
    snapshot === null
      ? true
      : shownValue(snapshot, { key: 'enabled', kind: 'boolean', fallback: true } as SettingsField) === true

  /**
   * 总控制关着时还要渲染的组：只有装开关那一个。
   *
   * `groups` 是渲染后的节点，和 `snapshot.groups` 一一对应（同一个 map 出来的），
   * 所以这里按同一个下标筛。**不按 key 反查**——节点上没有 `keys` 可读。
   */
  const masterIndexes = new Set(
    (snapshot?.groups ?? [])
      .map((group, index) => (group.keys.includes('enabled') ? index : -1))
      .filter((index) => index >= 0),
  )

  /** 永远渲染的那几组（正常就一个：装总控制开关的那组）。 */
  const alwaysShown = groups.filter((_, index) => masterIndexes.has(index))
  /** 其余组：开着才渲染。 */
  const behindMaster = groups.filter((_, index) => !masterIndexes.has(index))

  const collapsed = masterOn
    ? null
    : h(
        'div',
        { key: 'off', style: S.setFoot },
        '总控制关着，下面全部收起了。它现在不说话、不记、不查——打开上面那个开关就都回来。',
      )

  /**
   * 页面最底部：**只剩一个「重置」**（2026-12-04 用户要求）。
   *
   * ## 为什么它在最底部、为什么是红描边
   *
   * 它把所有配置抹回出厂值，**没法撤销**。放在页面尽头，
   * 就是让人必须"走到最后才按得到"，而不是一进来就摆在手边。
   *
   * ## 两次确认是怎么做的
   *
   * 第一次点 → 按钮变成"确定要重置？"，再点一次才真做。
   * 为什么不用 `confirm()`：客户端的 `require` 只有 `react`，
   * 而 `window.confirm` 在桌面壳里是否可用不该赌——按钮原地变字最稳。
   *
   * ## 不带小标题
   *
   * 用户明确说"不需要加子标题"。一个孤零零的按钮本身就是意思，
   * 上面再加「重置」两个字等于同一句话说两遍。
   */
  const footer = h(
    'div',
    { key: 'danger', style: S.setDangerZone },
    /**
     * 底部只放「重置」，而且**确认也在原地**（2026-12-10 重做）。
     *
     * 原来点「重置」→ 按钮文字变「确定要重置？」，说明写到页脚上面那行黄字里。
     * 用户原话：“点重置，又是显示黄色的警告”。黄色不是这里该用的颜色——
     * 它读起来像"出了点问题"，而这里只是"请你再确认一下"。
     *
     * 现在：点下去原地展开一条确认区，用**危险色的浅底**（和清空记忆一致），
     * 两个按钮「取消 / 重置」。位置不动，反馈就在手指底下。
     *
     * `dangerNote` 现在只承担**结果**（成功 / 失败），不再承担"再确认一次"。
     * 那是两件事：确认是操作的一部分，结果是操作的回声。
     */
    resetArmed
      ? h(
          'div',
          { key: 'confirm', style: S.setConfirmBox },
          h(
            'div',
            { key: 't', style: S.setConfirmText },
            '确认要把所有配置恢复默认值？记忆与自我介绍不会动。',
          ),
          h(
            'div',
            { key: 'b', style: S.setConfirmBtns },
            h(
              'button',
              {
                key: 'cancel',
                type: 'button',
                style: Object.assign({}, S.setBtn, S.setBtnGhost),
                onClick: () => setResetArmed(false),
              },
              '取消',
            ),
            h(
              'button',
              {
                key: 'ok',
                type: 'button',
                style: Object.assign({}, S.setBtn, S.setBtnDanger),
                disabled: busy,
                onClick: () => {
                  setResetArmed(false)
                  doResetConfig()
                },
              },
              '重置',
            ),
          ),
        )
      : h(
          'div',
          { key: 'bar', style: S.setBarRight },
          h(
            'button',
            {
              key: 'resetCfg',
              type: 'button',
              style: Object.assign({}, S.setBtn, S.setBtnDanger),
              disabled: busy,
              onClick: () => {
                setResetArmed(true)
                setDangerNote(null)
              },
            },
            '重置',
          ),
        ),
    // 结果（成功 / 失败）还在这一行下方——那才是"回声"该在的位置。
    dangerNote === null
      ? null
      : h(
          'div',
          {
            key: 'note',
            style: Object.assign(
              { fontSize: '12px', lineHeight: 1.6, marginTop: '10px' },
              dangerNote.kind === 'ok' ? S.setNoteOk : dangerNote.kind === 'warn' ? S.setNoteWarn : S.setNoteBad,
            ),
          },
          dangerNote.text,
        ),
  )

  return h(
    'div',
    { style: S.setPage },
    header,
    banners,
    saveBar,
    /**
     * 人格文档那块也归"闸后面的东西"（2026-12-11）。
     *
     * 总控制关着时它一起收起：关掉总控制的意思是"这个插件此刻不做事"，
     * 而那块是"它此刻是什么样的人"——还摆在最上面，等于说关掉没关掉。
     * 只留那个开关本身 + 一句说明。
     */
    ...(masterOn ? [h(PersonaBlock, { snapshot })] : []),
    // 「总控制」那一组**永远在**（不然关了就没法再打开）；
    // 其余组只在开着的时候渲染。
    ...alwaysShown,
    ...(masterOn ? behindMaster : []),
    collapsed,
    /**
     * 底部「重置」也跟着收起（2026-12-11 用户指出）。
     *
     * > 而且总开关关了，重置也就不需要显示了
     *
     * 道理很直接：关掉总控制之后这一页只剩"这个开关 + 一句说明"，
     * 底部再杵一个红色「重置」既没有对应的内容可重置，又破了"收起"的干净。
     *
     * 更要紧的是**它危险**：整页只剩两样东西的时候，一个红按钮会显得很突出，
     * 而它按下去是把所有配置抹回出厂值。不该在"什么都收起了"的状态下摆着。
     */
    masterOn ? footer : null,
  )
}
