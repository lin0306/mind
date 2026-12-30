/**
 * 适配层的工作区接线（v1.6，不需要宿主）：
 *
 *   1. 投影 `init` 从会话头 `cwd` 算出工作区键，放进状态（`STATE_VERSION` 升到 2）；
 *   2. 注入（`realtimeText`）只给「本工作区 + 全局」的手边记忆；
 *   3. 长期库非空时注入里多一行**数量索引**——这是"让它知道自己有记忆"的那一条；
 *   4. 召回结果里，来自别的项目的条目标「· 跨工作区」。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

// 注意路径：core 的东西在 mind-core 下，根包的 lib/ 只是 DSH 适配层
import { DEFAULT_TUNABLES as T, normalizeState, remember } from '../../mind-core/lib/index.js'
import { PROJECTION_KEY, STATE_VERSION, realtimeText, recallTool, registerProjection } from '../lib/index.js'

const HERE = 'E:/code/thought'
const OTHER = 'E:/code/others'

/** 挂一次投影，把 definition 抓出来（和 client.test.mjs 同一套假接线）。 */
function definitionOf() {
  let definition
  registerProjection(
    {
      register: (d) => {
        definition = d
        return () => {}
      },
      stateOf: () => undefined,
    },
    { tunables: () => T, adoptPersist: (state) => state },
  )
  return definition
}

test('投影：STATE_VERSION=8，工作区键从会话头 cwd 来、会话 id 从 id 来，没有就是空串', () => {
  // 3 → 4（2026-11-29）：`thought` 与 `actions` 两个顶层键删了，状态形状变了。
  // 4 → 5（2026-12-01）：`express` 顶层键删了（表达层整层不做），
  //   并且 `persona.selfPortrait` 换成了 `persona.document`（`PersonaDoc`）。
  // 形状一变就必须升版本——否则旧状态会被当成"同版本"直接 hydrate，
  // 折叠时读到不存在的字段，那种错是静默的（这一条当年就是那么来的）。
  // v7（2026-12-22）：加了四类变化历史 `history`。
  // v8（2026-12-28）：人格文档 → 自我介绍固定字段 + 四类说明。
  assert.equal(STATE_VERSION, 8, 'v8 加了自我介绍 + 四类说明')

  const definition = definitionOf()
  assert.equal(definition.key, PROJECTION_KEY)

  const state = definition.init({ cwd: 'E:\\code\\thought\\' })
  assert.equal(state.workspace, HERE, '反斜杠归一成正斜杠、去掉结尾的斜杠')

  assert.equal(definition.init({}).workspace, '')
  assert.equal(definition.init().workspace, '', '不带会话头也不能炸（测试与老调用方就是这样）')
  assert.equal(definition.init({ cwd: '   ' }).workspace, '')

  // 会话 id 跟工作区一路：都从会话头派生，apply 拿不到会话对象
  assert.equal(definition.init({ id: 'session-abc' }).session, 'session-abc')
  assert.equal(definition.init({}).session, '', '拿不到会话 id 就是空串，不编一个')
  assert.equal(definition.init().session, '')

  // workspace 必须被 schema 声明，否则会被校验剥掉（老档案读回来就丢了工作区）
  assert.equal(definition.stateSchema.parse(state).workspace, HERE)
  assert.equal(definition.stateSchema.parse(definition.init({ id: 'session-xyz' })).session, 'session-xyz')
})

test('注入：记忆**一条都不注入**，只报数量索引（它想用自己去查）', () => {
  const definition = definitionOf()
  const base = definition.init({ cwd: HERE })

  let memory = base.memory
  memory = remember(memory, { kind: 'agreement', text: '本工作区记得用 pnpm', at: 0, ws: HERE }, T)
  memory = remember(memory, { kind: 'lesson', text: '别的项目记得别用 npm', at: 1, ws: OTHER }, T)
  memory = remember(memory, { kind: 'preference', text: '用户记得要中文回复', at: 2 }, T)

  const text = realtimeText({ ...base, memory }, T, 1000)
  // 2026-11-25 改：短期层删掉之后，记忆**一个字都不进注入**（用户定死的规矩：
  // 长期记忆不注入上下文，只提供工具让它自己去查）。所以这里断言的是"不出现"。
  assert.ok(!text.includes('本工作区记得用 pnpm'), '记忆正文不许出现在注入里')
  assert.ok(!text.includes('别的项目记得别用 npm'), '别的项目的更不该出现')
  assert.ok(!text.includes('【手边记着的事】'), '短期层已经没了，那一节不该存在')
  assert.match(
    text,
    /【记忆】/,
    '但必须让它知道自己有地方可查——不然它一次都不会去查',
  )
  // 2026-11-26：报数按**会话**分档（这一段 / 同项目别的会话 / 别的项目 / 早先没标会话的），
  // 不再是"这个工作区几条、关于全局几条"。三条都写了 ws，其中两条属于 HERE：
  // 那两条落在这个会话（`sessionId` 空 → 与 `base.session` 空相等），算「这一段」；
  // 写 OTHER 的那条算「别的项目」。
  assert.match(text, /这一段 2 条/, '这一段自己的要报出来')
  assert.match(text, /别的项目 1 条/, '别的项目里有多少也如实说')
  assert.ok(!text.includes('关于全局'), '没有"全局"那一档了')
})

test('空记忆时不报数；只有别处有货时照样报——不然它不知道去哪儿找', () => {
  const definition = definitionOf()
  const empty = definition.init({ cwd: HERE })
  assert.ok(!realtimeText(empty, T, 1000).includes('【记忆】'), '一条都没有就不该说"你有记忆"')

  let memory = empty.memory
  memory = remember(memory, { kind: 'fact', text: '别的项目的长期记忆', importance: 0.9, at: 0, ws: OTHER }, T)
  const text = realtimeText({ ...empty, memory }, T, 1000)
  // 2026-11-26 改：早先这里断言"不报数"，因为那时只报"本工作区 / 关于全局"两档，
  // 别处的库存不在报数范围内。改成按会话分档之后，"别处有货"正是它最该知道的事——
  // 不报的话它会以为"我没有记忆可查"，一次都不去查（这一条在真机上就是这么坏的）。
  //
  // 「这一段 0 条」是要说的：它得知道自己这一段是空的，才会往别处找。
  assert.match(text, /这一段 0 条/, '这一段是空就如实说 0 条')
  assert.match(text, /别的项目 1 条/, '别处有货要说出来')
})

test('recall_memory：跨工作区的命中标出来源，拿不到工作区时不判跨区', async () => {
  let memory = normalizeState({}, T, 0).memory
  // 两条文本要足够不像，否则 remember 会当重复条目直接跳过
  memory = remember(memory, { kind: 'agreement', text: '本工作区用 pnpm 管包', importance: 0.9, at: 0, ws: HERE }, T)
  memory = remember(memory, { kind: 'agreement', text: '另一个项目也提过 pnpm', importance: 0.7, at: 0, ws: OTHER }, T)

  const scoped = recallTool({ memory: () => memory, tunables: () => T, workspace: () => HERE })
  const hit = await scoped.execute({ query: 'pnpm' })
  assert.match(hit.ok, /本工作区用 pnpm 管包/)
  assert.match(hit.ok, /跨工作区/, '来自别的项目的条目要标出来源')

  // 老调用方（不传 workspace）：既不标跨区，也不炸
  const plain = recallTool({ memory: () => memory, tunables: () => T })
  const noWs = await plain.execute({ query: 'pnpm' })
  assert.ok(!noWs.ok.includes('跨工作区'))

  // 工具的第二参（真机是 { agent, signal, deferContext }）要能一路传到 workspace 取值处
  let seen
  const viaContext = recallTool({
    memory: () => memory,
    tunables: () => T,
    workspace: (context) => {
      seen = context?.agent?.session
      return ''
    },
  })
  await viaContext.execute({ query: 'pnpm 管包' }, { agent: { id: 'a1', session: { id: 's1' } } })
  assert.deepEqual(seen, { id: 's1' }, 'recallTool 要把执行上下文交给 workspace 取值函数')
})

test('面板分组：按**会话**各成一档，这一段排第一，组里带得出条目与来源', () => {
  const definition = definitionOf()
  const ME = 'session-aaaa1111-1'
  const OTHER_SESSION = 'session-bbbb2222-2'
  const base = definition.init({ id: ME, cwd: HERE })

  // 2026-11-26：分组维度从"工作区"换成了"会话"——树的形状是
  // 工作区 1:N 会话、会话 1:N 记忆，所以面板上每一组就是一段对话。
  // 这里直接构造条目（不经 `remember`），要测的是**视图层怎么分组**。
  const baseEntry = { importance: 0.6, hits: 0, createdAt: 0, lastAt: 0, because: '记的' }
  const memory = {
    ...base.memory,
    entries: [
      { ...baseEntry, id: 'e1', kind: 'agreement', text: '这个项目用 pnpm 装依赖', sessionId: ME, ws: HERE, origin: 'self' },
      { ...baseEntry, id: 'e2', kind: 'lesson', text: '提交之前要跑全量测试', sessionId: ME, ws: HERE, origin: 'self' },
      { ...baseEntry, id: 'e3', kind: 'preference', text: '回复要先给结论', sessionId: OTHER_SESSION, ws: HERE },
      { ...baseEntry, id: 'e4', kind: 'fact', text: '当年没有会话归属的老条目', sessionId: 'legacy' },
    ],
  }

  const view = definition.wire.view({ ...base, memory })
  const groups = view.longGroups
  assert.equal(groups.length, 3, `三段对话要各成一组：${JSON.stringify(groups.map((g) => g.key))}`)

  // 这一段排第一
  const here = groups[0]
  assert.equal(here.scope, 'here')
  assert.equal(here.key, ME)
  assert.equal(here.count, 2, '这一段两条')

  // 别的会话各一组，标成 elsewhere
  const others = groups.filter((group) => group.scope === 'elsewhere')
  assert.equal(others.length, 2, '别的会话与「早先的」各一组')
  assert.ok(
    others.some((group) => group.key === OTHER_SESSION),
    '同一项目的另一个会话也要单独成组（它说的话不是这一段说的）',
  )
  const legacyGroup = others.find((group) => group.key === 'legacy')
  assert.ok(legacyGroup !== undefined, '「早先的」自己一组')
  assert.equal(legacyGroup.label, '早先的', '它的组标题要如实说"早先的"')

  // 每条记忆自己也要带 scope：客户端按它决定要点哪种说明
  const all = groups.flatMap((group) => group.entries)
  const scopes = new Set(all.map((entry) => entry.scope))
  assert.deepEqual([...scopes].sort(), ['elsewhere', 'here'], '只有两档了：这一段 / 别处')

  // 来源也要带出来：面板靠它把"它自己记的"和"听来的原话"分开画
  assert.equal(all.find((entry) => /pnpm/.test(entry.text))?.origin, 'self')
  assert.equal(all.find((entry) => /pnpm/.test(entry.text))?.scope, 'here')

  // 这一段自己的明细单独一份（面板上不用从组里再捞一遍）
  assert.equal(view.sessionMemory.length, 2, 'sessionMemory 就是这一段的条目')
})
