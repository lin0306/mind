/**
 * v1.5 客户端半边 + 面板数据链路的自检。
 *
 * 这一份盯的是三件**只在真机上才会暴露、而且暴露得很晚**的事：
 *
 * 1. **manifest 声明**：`dsh.client` 少写、或者把 `betterSidebar` 这类服务写进 `inject`，
 *    表现都是"整个客户端 entry 不激活"（loader 对 inject 的服务是硬等待）；
 * 2. **产物形状**：客户端 bundle 必须是 `window.__ModuleLoader__.load({ id: 包名, factory })`
 *    的 CJS factory，不能有 ESM import / JSX —— 这些靠人眼盯不住，靠测试就能；
 * 3. **面板的数据链路**：`wire` 里 `viewSchema` 与 `view` 必须成对出现。
 *    早先这里只写了 `view`，于是投影对客户端**根本不成立**：面板永远拿不到数据，
 *    而插件表面上一切正常（这条是修完才补上的回归测试）。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DEFAULT_TUNABLES } from '../../mind-core/lib/index.js'
import { SETTINGS_ROUTE_PREFIX, registerProjection } from '../lib/index.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readText = (file) => readFileSync(file, 'utf8')

test('manifest：客户端半边声明齐全，且没把软依赖写进 inject', () => {
  const pkg = JSON.parse(readText(path.join(ROOT, 'package.json')))

  assert.ok(pkg.dsh.client, 'dsh.client 缺了客户端就不会被加载')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(Array.isArray(pkg.dsh.client.inject), 'inject 必须是数组')
  assert.ok(pkg.dsh.client.inject.includes('slots'), '侧栏与面板都要 slots')

  // 软依赖进 inject = 整个 entry 永远 pending（mneme issue #88 的实锤）
  for (const risky of ['betterSidebar', 'locale', 'theme', 'sessions']) {
    assert.ok(
      !pkg.dsh.client.inject.includes(risky),
      `${risky} 不该进客户端 inject：loader 会硬等待，它不在这个 entry 就永远不激活`,
    )
  }

  assert.equal(pkg.exports['./client'], './client/index.js')
  assert.ok(pkg.files.includes('client/index.js'), '客户端产物必须进发布白名单（否则上架后加载不到）')
})

test('产物：client/index.js 是合法的 CJS factory，id 等于包名', () => {
  const pkg = JSON.parse(readText(path.join(ROOT, 'package.json')))
  const bundle = readText(path.join(ROOT, 'client/index.js'))

  assert.match(bundle, /window\.__ModuleLoader__\.load\(/)
  assert.ok(
    bundle.includes(`id: ${JSON.stringify(pkg.name)}`),
    'id 必须**等于包名**（两个来源解析到同一包名会让组合直接失败）',
  )
  assert.match(bundle, /factory: \(require\) => \{/)
  assert.match(bundle, /return module\.exports;/)

  // 客户端 bundle 的环境里没有 ESM、没有 JSX
  assert.ok(!/^\s*import\s[\s\S]*?from\s/m.test(bundle), '不能有 ESM import')
  assert.ok(!/<[A-Z][A-Za-z]*[\s>]/.test(bundle), '不能有 JSX')
  assert.ok(/require\(["']react["']\)/.test(bundle), '只能 require(react)')
  assert.ok(bundle.includes('exports.apply'), '必须导出 apply')
  assert.ok(bundle.includes('exports.inject'), '必须导出 inject')
})

test('面板数据链路：wire 里 viewSchema 与 view 成对，且 view 给的是中枢格式化好的 sections', () => {
  const registered = []
  registerProjection(
    { register: (definition) => (registered.push(definition), () => {}), stateOf: () => undefined },
    { tunables: () => DEFAULT_TUNABLES, adoptPersist: (state) => state },
  )
  const definition = registered[0]
  assert.equal(definition.key, 'mind')
  assert.ok(definition.wire, 'wire 必须存在，否则这个投影对客户端不可见')
  assert.equal(typeof definition.wire.view, 'function')
  assert.equal(
    typeof definition.wire.viewSchema?.parse,
    'function',
    'viewSchema 必须与 view 成对：宿主把值交给客户端之前会先过 viewSchema',
  )

  // 折几条真事件：约定记忆 + 一次工具失败（挫败）+ 一条 inner_note（思想）
  let state = definition.init()
  const events = [
    { type: 'user/message', seq: 1, time: 1_000, data: { text: '记住：这个项目用 pnpm，不要用 npm' } },
    { type: 'tool/result', seq: 2, time: 2_000, data: { callId: 'c1', message: { isError: true } } },
    {
      type: 'tool/call',
      seq: 3,
      time: 3_000,
      data: {
        callId: 'c2',
        name: 'inner_note',
        arguments: JSON.stringify({
          // 2026-11-29：`intent` / `metaCheck` / `tension` 跟着思想层删了。
          // 现在这个工具能写的只剩人设自述与记忆，所以这里就写这两样。
          persona: '## 我怎么想事\n- 先确认需求再动手，不急着写。',
          // v2.3：记忆由它自己整理成一句话（用户的原话一概不入库）
          remember: '这个项目用 pnpm，不要用 npm',
          rememberKind: 'agreement',
        }),
      },
    },
  ]
  for (const event of events) state = definition.apply(state, event)

  const view = definition.wire.view(state)
  assert.ok(Array.isArray(view.sections) && view.sections.length >= 3, '面板至少要有人设/此刻/记忆几区')
  const titles = view.sections.map((section) => section.title)
  for (const want of ['此刻', '人设', '记忆']) {
    assert.ok(titles.includes(want), `面板缺「${want}」区（实际：${titles.join('、')}）`)
  }
  for (const section of view.sections) {
    assert.ok(Array.isArray(section.lines) && section.lines.length > 0, `「${section.title}」区不该是空的`)
    for (const line of section.lines) assert.equal(typeof line, 'string')
  }
  assert.equal(typeof view.summary, 'string')
  // 2026-12-02：这里换了一个同名但不同义的字段。
  //
  // 旧的 `tension` 是思想层的"心里搁着没解决的事"，随那一层删了；
  // 新的 `tension` 是**这一轮的档位**（`tight` / `normal` / `loose`）——
  // 它就是注入里那句话的来源，所以面板显示的和真发出去的必然一致。
  //
  // **原来的断言错在哪**：它守的是"张力不许下发"，而那是针对旧字段的；
  // 新字段必须下发，不下发面板就画不出"它现在会怎么跟我说话"。
  assert.ok(
    ['tight', 'normal', 'loose'].includes(view.tension),
    `档位必须是三值之一，实际：${String(view.tension)}`,
  )

  // 悬浮说明那条链路：内核得把"当时是什么情况"（`Signal.because`）带到情绪痕迹上，
  // 投影再把它和词表原话（`EmotionWord.inner`）一起送出来——面板才答得出"为什么这么高"。
  // 这条断言是防"测试全绿、链路断在中间"的：三样缺一样，悬浮框里就只剩一个数字。
  assert.ok(
    Array.isArray(view.emotionWords) && view.emotionWords.includes('焦虑'),
    '词表全序要送出来（扇区的固定槽位靠它）',
  )
  const lit = view.emotions.find((item) => item.strength > 0)
  assert.ok(lit !== undefined, 'tool/result 报错之后应该有情绪被点起来')
  assert.ok(typeof lit.inner === 'string' && lit.inner.length > 0, `情绪说明要从词表带出来（实际：${lit.inner}）`)
  assert.ok(
    typeof lit.because === 'string' && lit.because.length > 0,
    `触发缘由要随痕迹记下来（实际：「${lit.because}」）—— 这条空了，悬浮框就答不出"为什么这么高"`,
  )
  assert.ok(lit.count >= 1, '被点起的次数要记')
  assert.ok(lit.lastAt > 0, '最近一次被点起的时点要记')

  // 自己签发的视图必须能过自己的 schema：过不了的话，客户端收到的是"解析失败"而不是数据
  assert.deepEqual(definition.wire.viewSchema.parse(view), view)

  /**
   * 「这一段在做什么」已经删掉了（2026-12-10 用户裁定）。
   *
   * 用户原话：
   *
   * > "这段在做什么"，这个东西我看内容还以为是某个会话的，
   * > 这个心念的内容，全部都是全局的东西，不是局部的
   *
   * 那条功能的问题在于：它读的是「当前会话」，而心念页是**全局**的；
   * 而且"当前会话"靠三档兜底解析（座位给的 / 右栏挂着的 / 随便挑一个有投影的），
   * 第三档是随便挑的，界面上又看不出来——用户根本不知道那个摘要是哪个对话的。
   *
   * 要加也是加到会话里，不是心念页。所以这里反向钉住：**它不许回来**。
   */
  assert.ok(!('brief' in view), '心念页不许再出现「这一段在做什么」（那是会话的东西，不是全局的）')

  /**
   * 心念页的记忆必须读**全局**，不是"这一段接管的那些"（2026-12-10）。
   *
   * 这条防的是最恶劣的一类错：**页面骗人**。
   *
   * 场景：用户把「开启记忆」关掉（默认就是关），`adoptPersist` 一条记忆都不接管，
   * 于是 `state.memory.entries` 是空的。如果视图从它取数，面板就会显示
   * 「它还没记下什么」——而档案里明明躺着二十条。
   *
   * 用户对这一页的原话：「这个心念的内容，全部都是全局的东西，不是局部的」。
   */
  const globalMemory = {
    entries: [
      {
        id: 'g1',
        kind: 'fact',
        text: '来自别的会话的一条',
        importance: 0.8,
        hits: 1,
        createdAt: 1_000,
        lastAt: 1_000,
        because: '',
        sessionId: 'other-session',
      },
    ],
    pendingSignals: 0,
    forgotten: [],
    updatedAt: 1_000,
  }
  const registered2 = []
  registerProjection(
    { register: (definition) => (registered2.push(definition), () => {}), stateOf: () => undefined },
    { tunables: () => DEFAULT_TUNABLES, adoptPersist: (state) => state, allMemory: () => globalMemory },
  )
  const withGlobal = registered2[0]
  /**
   * 直接拿一个**记忆是空的**状态（模拟"记忆关着，一条都没接管"）。
   *
   * 不跑 `events`：那批事件里有 `inner_note` 的 remember，会往 state 里写一条，
   * 于是"这一段自己没记忆"这个前提就不成立了。这里要测的恰恰是
   * **state 里空、但档案里有**那种情况。
   */
  const bare = withGlobal.init()
  const globalView = withGlobal.wire.view(bare)
  // `bare` 这一段的状态里 `memory.entries` 是空的（模拟"记忆关着"），
  // 但视图必须照出全局那一份。
  assert.equal(bare.memory.entries.length, 0, '前提：这一段自己没有接管到记忆')
  const shown = globalView.longGroups.flatMap((group) => group.entries.map((entry) => entry.text))
  assert.ok(
    shown.includes('来自别的会话的一条'),
    `记忆关着时面板也要显示全局那些条（实际：${JSON.stringify(shown)}）——否则页面会说"还没记下什么"`,
  )

  // 视图缓存：同一个状态引用必须复用同一个视图引用（否则每步都通知客户端重画）
  assert.equal(definition.wire.view(state), view)
})

/**
 * 设置页这一条**真把 bundle 跑起来**再断言（前面那条只是文本匹配）。
 *
 * 文本匹配挡不住的是：注册的 id / label 写错、`inject` 忘了给、组件没挂上——
 * 这些在真机上的表现都是"设置面板里就是看不到这一页"，而测试全绿。
 * 所以这里给一个假的宿主 ctx，把 `apply` 真的跑一遍，看它到底注册了什么。
 */
test('客户端：设置页注册 settings.section，侧栏左下角注册 sidebar.footer.action（弹窗入口）', async () => {
  const pkg = JSON.parse(readText(path.join(ROOT, 'package.json')))
  const loaded = []
  const previousWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load: (spec) => loaded.push(spec) } }
  try {
    // 加个查询串：同一个文件之前可能已经被 import 过，模块缓存会让"再跑一次"变成空转
    await import(`${pathToFileURL(path.join(ROOT, 'client/index.js')).href}?t=${Date.now()}`)
  } finally {
    globalThis.window = previousWindow
  }

  assert.equal(loaded.length, 1, 'bundle 应当只调一次 __ModuleLoader__.load')
  assert.equal(loaded[0].id, pkg.name)

  const injected = []
  const registered = []
  const ctx = {
    slots: {
      inject: (key, callback) => {
        injected.push(key)
        callback()
        return () => {}
      },
      register: (definition, component) => {
        registered.push({ definition, component })
        return () => {}
      },
    },
    get: () => undefined,
  }

  const factoryExports = loaded[0].factory((name) => {
    if (name === 'react') {
      return {
        createElement: () => null,
        useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
        useEffect: () => {},
        useRef: (initial) => ({ current: initial }),
        Fragment: Symbol('Fragment'),
      }
    }
    if (name === 'react-dom') return { createPortal: (node) => node }
    throw new Error(`客户端不该 require 别的模块：${name}`)
  })
  factoryExports.apply(ctx)

  const section = registered.find((entry) => entry.definition.name === 'settings.section')
  assert.ok(section, '必须注册 settings.section —— 不注册的话，DSH 设置面板里就没有这一页')
  assert.equal(section.definition.id, pkg.name, '这一页的 id 要与包名一致')
  assert.equal(section.definition.label(), '心念', '导航里显示的名字')
  assert.equal(typeof section.definition.inject, 'function', '注册时要给出注入函数')
  assert.equal(typeof section.component, 'function', '这一页必须挂组件，否则点进去是空白')

  // 2026-12-21：心念入口从「侧栏一排」挪到「侧栏左下角按钮」，点开是弹窗。
  const footer = registered.find((entry) => entry.definition.name === 'sidebar.footer.action')
  assert.ok(footer, '必须注册 sidebar.footer.action —— 不注册的话左下角就没有心念按钮')
  assert.equal(footer.definition.id, pkg.name, '按钮的 id 要与包名一致')
  assert.equal(typeof footer.definition.inject, 'function', '按钮要注入 ctx（弹窗里的页面要用）')
  assert.equal(typeof footer.component, 'function', '按钮必须挂组件')
  assert.ok('ctx' in footer.definition.inject(), '按钮的注入里要有 ctx')

  assert.ok(injected.includes('sidebar.footer.action'), '侧栏底部按钮那个座位要在')
  assert.ok(injected.includes('settings.section'), '设置那一页要在')
  assert.ok(!injected.includes('sidebar.panellist'), '不再占侧栏那一排（那里只能开中间页）')
  assert.ok(!injected.includes('main'), '不再注册中间页（改弹窗了）')

  // 客户端与宿主各写了一份路由前缀常量（客户端 bundle 连 require('./x') 都解析不到，没有共享模块这条路）。
  // 两边漂开的表现是"设置页永远是空的"——这条断言就是把它钉住。
  // 2026-12-23：客户端改成 ECharts 后加了 minify；`/dsh-mind/api` 因为后面会
  // `.replace(/^\/+/, '')` 被压缩器折成 `dsh-mind/api`（前导斜杠已事实无用）。
  // 所以这里比对去掉前导斜杠后的那段；要守的是"包名/前缀一致"，不是斜杠写在哪。
  const bundle = readText(path.join(ROOT, 'client/index.js'))
  assert.ok(
    bundle.includes(SETTINGS_ROUTE_PREFIX.replace(/^\/+/, '')),
    `客户端要打到宿主的路由前缀 ${SETTINGS_ROUTE_PREFIX} 上（两边各写一份，容易悄悄漂开）`,
  )
})

test('投影下发六轴与四类变化历史：rigor/candor 不再被漏掉，history 过 viewSchema', () => {
  const registered = []
  registerProjection(
    { register: (definition) => (registered.push(definition), () => {}), stateOf: () => undefined },
    { tunables: () => DEFAULT_TUNABLES, adoptPersist: (state) => state },
  )
  const definition = registered[0]
  assert.ok(definition !== undefined, '投影没注册上')

  // 2026-12-22 真 bug：投影的 voice 一直只送四轴，客户端 `?? 0.5` 兜底，
  // 于是雷达上的「较真」「认错」永远显示 0.50（假数字）。这里钉住六轴都下发。
  const initial = definition.init()
  const forced = {
    ...initial,
    persona: { ...initial.persona, voice: { ...initial.persona.voice, rigor: 0.63, candor: 0.37 } },
  }
  const forcedView = definition.wire.view(forced)
  assert.equal(forcedView.voice.rigor, 0.63, '较真轴没下发（面板会永远显示 0.50）')
  assert.equal(forcedView.voice.candor, 0.37, '认错轴没下发（面板会永远显示 0.50）')

  // 折一次用户道谢：情绪 / 心境 / 说话习惯都会留下带来源的历史。
  const next = definition.apply(initial, {
    type: 'user/message',
    seq: 1,
    time: 1_000,
    data: { text: '谢谢，这个不错' },
  })
  const view = definition.wire.view(next)
  assert.ok(Array.isArray(view.history), '投影必须把 history 送出来（漏字段 = 历史页永远空）')
  assert.ok(view.history.length > 0, '用户道谢之后应该有历史记录')
  assert.ok(
    view.history.some((record) => record.kind === 'voice' && typeof record.source === 'string' && record.source !== ''),
    '每条历史都必须带来源',
  )
  assert.deepEqual(definition.wire.viewSchema.parse(view), view, 'history 必须能过 viewSchema')
})
