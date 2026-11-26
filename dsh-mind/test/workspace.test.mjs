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
import { DEFAULT_TUNABLES as T, normalizeState, rememberLong } from '../../mind-core/lib/index.js'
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

test('投影：STATE_VERSION=3，工作区键从会话头 cwd 来、会话 id 从 id 来，没有就是空串', () => {
  assert.equal(STATE_VERSION, 3, 'v3 多了 session：不升版本，zod 的 object() 会把它剥掉')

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
  memory = rememberLong(memory, { kind: 'agreement', text: '本工作区记得用 pnpm', at: 0, ws: HERE }, T)
  memory = rememberLong(memory, { kind: 'lesson', text: '别的项目记得别用 npm', at: 1, ws: OTHER }, T)
  memory = rememberLong(memory, { kind: 'preference', text: '用户记得要中文回复', at: 2 }, T)

  const text = realtimeText({ ...base, memory }, T, 1000)
  // 2026-11-25 改：短期层删掉之后，记忆**一个字都不进注入**（用户定死的规矩：
  // 长期记忆不注入上下文，只提供工具让它自己去查）。所以这里断言的是"不出现"。
  assert.ok(!text.includes('本工作区记得用 pnpm'), '记忆正文不许出现在注入里')
  assert.ok(!text.includes('别的项目记得别用 npm'), '别的项目的更不该出现')
  assert.ok(!text.includes('【手边记着的事】'), '短期层已经没了，那一节不该存在')
  assert.match(
    text,
    /【记忆】.*这个工作区 1 条、关于全局 0 条、另有 1 条没标工作区/,
    '但必须让它知道自己有地方可查——不然它一次都不会去查',
  )
})

test('跨会话库为空（或只有别的工作区的库存）时，注入里不报数', () => {
  const definition = definitionOf()
  const empty = definition.init({ cwd: HERE })
  assert.ok(!realtimeText(empty, T, 1000).includes('【记忆】'), '库是空的就不该说"你有记忆"')

  let memory = empty.memory
  memory = rememberLong(memory, { kind: 'fact', text: '别的项目的长期记忆', importance: 0.9, at: 0, ws: OTHER }, T)
  assert.ok(
    !realtimeText({ ...empty, memory }, T, 1000).includes('【记忆】'),
    '只有别的工作区的库存时，本工作区/全局都是 0 条，不该报数',
  )
})

test('recall_memory：跨工作区的命中标出来源，拿不到工作区时不判跨区', async () => {
  let memory = normalizeState({}, T, 0).memory
  // 两条文本要足够不像，否则 rememberLong 会当重复条目直接跳过
  memory = rememberLong(memory, { kind: 'agreement', text: '本工作区用 pnpm 管包', importance: 0.9, at: 0, ws: HERE }, T)
  memory = rememberLong(memory, { kind: 'agreement', text: '另一个项目也提过 pnpm', importance: 0.7, at: 0, ws: OTHER }, T)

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

test('面板分组：库里按工作区/全局/未标注各成一档，组里带得出条目与来源', () => {
  const definition = definitionOf()
  // `cwd` 必须是 HERE，否则"本项目"那一档认不出来（`here` 为空时所有路径都算"别的项目"）
  const base = definition.init({ id: 'session-a', cwd: HERE })

  // 直接构造库里的条目（不经 `rememberLong`）。
  //
  // ⚠️ 2026-11-25 复核后的结论：原来自这里测的"未分组会话各成一组"**已经不可达**了。
  // 短期层删掉之后，`locationOf` 把"没绑工作区"的条目送进**本会话日记**（`scope: 'session'`），
  // 而规范化层会把这类条目归回 `memory.session`——它们再也不会以"落在库里、带 sessionId"
  // 的形状出现。所以这一版只测**真的会发生**的那几档：本项目 / 别的项目 / 显式全局 / 未标注。
  const baseEntry = { importance: 0.6, hits: 0, createdAt: 0, lastAt: 0, because: '记的' }
  const memory = {
    ...base.memory,
    global: [
      { ...baseEntry, id: 'g1', kind: 'agreement', text: '这个项目用 pnpm 装依赖', scope: 'workspace', ws: HERE, origin: 'self' },
      { ...baseEntry, id: 'g2', kind: 'agreement', text: '提交之前要跑全量测试', scope: 'workspace', ws: OTHER },
      { ...baseEntry, id: 'g3', kind: 'preference', text: '回复要先给结论', scope: 'global', ws: '' },
      { ...baseEntry, id: 'g4', kind: 'fact', text: '这条是当年还没有工作区字段的老条目', scope: 'global' },
    ],
  }

  const view = definition.wire.view({ ...base, memory })
  const groups = view.longGroups
  assert.equal(groups.length, 4, `四档都要在：${JSON.stringify(groups.map((g) => g.scope))}`)

  // 本项目那一档要带出条目，且标题写路径
  const here = groups.find((group) => group.key === HERE)
  assert.ok(here !== undefined, '本项目那一档要单独成组')
  assert.equal(here.count, 1)
  assert.match(here.label, /thought/, '组标题要写路径，别只说"这个项目"')

  assert.equal(groups.filter((group) => group.scope === 'global').length, 1, '显式全局（偏好）自己一档')
  assert.equal(groups.filter((group) => group.scope === 'unknown').length, 1, '没有 ws 的老条目算"未标注"')
  assert.equal(groups.filter((group) => group.scope === 'other').length, 1, '别的项目单独一档')

  // 每条记忆自己也要带 scope：客户端按它决定要点哪种说明
  const all = groups.flatMap((group) => group.entries)
  const scopes = new Set(all.map((entry) => entry.scope))
  assert.ok(scopes.has('here') && scopes.has('other') && scopes.has('global') && scopes.has('unknown'))

  // 来源也要带出来：面板靠它把"它自己记的"和"听来的原话"分开画
  // （缺省 = 听来的：老档案和兜底摘句都是这一档，不能冒领成它自己写的）
  assert.equal(all.find((entry) => /pnpm/.test(entry.text))?.origin, 'self')
  assert.equal(all.find((entry) => /pnpm/.test(entry.text))?.scope, 'here')
})
