/**
 * 适配层（Host 半边）的接线测试。
 *
 * ## 为什么必须有这一份
 *
 * feiyu-memory 的教训写在它自己的 AGENTS.md 里：**测试全绿 ≠ 插件能用**。
 * 内核的单元测试（mind-core/test）测的是"机制对不对"，而这里测的是
 * "**事件进得来、状态出得去、提示词真有那一段、档案真落盘**"——
 * 那是接线错误唯一能被抓到的地方。
 *
 * 这一份用**假宿主**：自己实现 `get/on/inject`、假 systemPrompt、假投影注册表，
 * 按 DSH 的事件形状投喂，再断言产物。不需要真的装进 DSH。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

const HOME = mkdtempSync(path.join(tmpdir(), 'dsh-mind-home-'))
process.env.DSH_HOME = HOME

const { apply, name, inject, safeKey, saveSession, loadSession, loadGlobal, loadShort, loadPersonaState, globalMemoryFile, readZstdLines, sessionMemoryFile, writeZstdLines } =
  await import('../lib/index.js')
const { LEGACY_SESSION } = await import('mind-core')
const { emptyState } = await import('mind-core')

/** 假宿主。 */
function makeHost() {
  const listeners = new Map()
  const services = new Map()
  const sections = []
  const contexts = []
  const tools = []
  const commands = []
  const logs = []
  const registry = new Map()
  const states = new Map()

  services.set('systemPrompt', {
    section(spec) {
      sections.push(spec)
      return () => {}
    },
    context(spec) {
      contexts.push(spec)
      return () => {}
    },
  })
  services.set('sessionProjections', {
    register(definition) {
      registry.set(definition.key, definition)
      return () => {}
    },
    stateOf(session, key) {
      return key === 'mind' ? states.get(session?.id) : undefined
    },
  })
  services.set('tools', {
    register(spec) {
      tools.push(spec)
      return () => {}
    },
  })
  services.set('commands', {
    register(spec) {
      commands.push(spec)
      return () => {}
    },
  })

  const ctx = {
    get: (n) => services.get(n),
    on(event, listener) {
      const arr = listeners.get(event) ?? []
      arr.push(listener)
      listeners.set(event, arr)
      return () => {}
    },
    inject(_names, cb) {
      cb(ctx)
      return () => {}
    },
    logger: {
      info: (...a) => logs.push(['info', ...a]),
      warn: (...a) => logs.push(['warn', ...a]),
      error: (...a) => logs.push(['error', ...a]),
      debug: () => {},
    },
  }

  const emit = (event, ...args) => {
    for (const fn of listeners.get(event) ?? []) fn(...args)
  }
  return { ctx, emit, sections, contexts, tools, commands, logs, registry, states, followups: [] }
}

let clock = 1_700_000_000_000
const nextTime = () => (clock += 1000)

/** 造一个会话，走完"agent 创建 → 起始状态"。
 *
 * `cwd` 决定这个会话绑哪个工作区：不给就是 `workspace: ''`（未分组会话，记忆会落进
 * 那个会话自己的日记层）。要验证跨会话库的行为，就必须给一个 cwd。
 */
function birth(host, id = 's1', cwd) {
  const session = { id }
  // `followup()` 是真 agent 身上的方法：主动开口最后就是靠它起新回合，所以这里必须能观察
  const agent = {
    id,
    ctx: host.ctx,
    session,
    // 真 followup 需要一条消息（不带参数会报 reading 'id'），所以这里把整条消息记下来
    followup: (message) => {
      host.followups.push(message)
    },
  }
  host.emit('agent/created', { agent, source: 'user', signal: undefined })
  const definition = host.registry.get('mind')
  host.states.set(id, definition.init(cwd === undefined ? undefined : { id, cwd }))
  return { session, agent }
}

/** 投喂一条会话事件：先折叠，再通知插件。 */
function feed(host, session, type, data) {
  const definition = host.registry.get('mind')
  const before = host.states.get(session.id)
  const after = definition.apply(before, { type, seq: 1, time: nextTime(), data })
  host.states.set(session.id, after)
  host.emit('session/event', session, { type, seq: 1, time: nextTime(), data })
  return { before, after }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 把状态推到"心里搁着事、情绪也真的在"：这是主动开口的前提。 */
function stirUp(host, session) {
  feed(host, session, 'tool/call', {
    callId: 'c-note',
    name: 'inner_note',
    arguments: JSON.stringify({ intent: '需求还没确认', tension: 0.9 }),
  })
  feed(host, session, 'tool/result', { callId: 'c-f1', message: { isError: true } })
  feed(host, session, 'tool/result', { callId: 'c-f2', message: { isError: true } })
}

test('接线：投影、人设段、实况段、工具、命令都挂上了', async () => {
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, debugLog: false })
  assert.equal(name, 'dsh-mind')
  assert.deepEqual(inject, ['systemPrompt', 'sessionProjections'])
  assert.ok(host.registry.get('mind'), '投影要注册')
  assert.equal(host.registry.get('mind').key, 'mind')
  // 3 → 4（2026-11-29）：思想层与动作日志删掉，`MindState` 的键少了两个。
  // 4 → 5（2026-12-01）：表达层删掉（少一个 `express`），且 `persona.selfPortrait`
  //   换成 `persona.document`（`PersonaDoc`）。
  // stateVersion 必须跟着走：不升的话旧状态会被当成"形状没变"继续 hydrate，
  // 于是 every event 都在一个缺字段的对象上折叠——那种错是静默的。
  // v6 加了记忆出处（`MemoryEntry.quote` / `orphaned`）。
  // v7（2026-12-22）：加了四类变化历史 `history`。
  assert.equal(host.registry.get('mind').stateVersion, 7, 'v7 加了变化历史 history')
  assert.equal(host.contexts.length, 1, '实况段注册一次')
  birth(host)
  assert.equal(host.sections.length, 1, '人设段按 agent 注册')
  assert.equal(host.tools.length, 3, 'inner_note（写人设/记忆）、recall_memory（查记忆）、forget_memory（划掉某条）都要挂上')
  assert.deepEqual(host.tools.map((tool) => tool.name).sort(), [
    'forget_memory',
    'inner_note',
    'recall_memory',
  ])
  assert.equal(host.commands.length, 1)
  assert.equal(host.commands[0].name, 'mind')
})

// 2026-12-01 改：这条原来断言"连续失败后请求末尾出现负向情绪词（挫败/烦躁）"。
// **那个断言错在哪**：情绪词是**描述**，删掉它模型说的话不会变——而这次改动正是把
// 描述全部撤出提示词。守的东西没变（"状态要影响这一轮怎么说"），换了形态：
// 现在断言的是**档位句**——连续失败要把它推向"紧一点"。
test('实况段：工具连续失败后，请求末尾给出"紧一点"（情绪只用来算档位）', async () => {
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true,})
  const { session, agent } = birth(host)

  feed(host, session, 'turn/start', { turn: 1 })
  feed(host, session, 'user/message', { source: { kind: 'user' }, text: '帮我把这个跑通' })
  feed(host, session, 'tool/call', { name: 'bash', arguments: '{"command":"pnpm test"}' })
  feed(host, session, 'tool/result', { name: 'bash', error: { name: 'ExitError' } })
  feed(host, session, 'tool/call', { name: 'bash', arguments: '{"command":"pnpm test"}' })
  feed(host, session, 'tool/result', { name: 'bash', error: { name: 'ExitError' } })

  const text = host.contexts[0].text({ agent })
  assert.match(text, /【这一轮】/, '实况段要有明确边界（真跑里没有边界时，模型会把状态行接在自己回复后面）')
  assert.match(text, /紧一点/, `连续失败要推向"紧一点"，实际：${text}`)
  // 反向锁：情绪词一个都不许回来
  assert.ok(!/挫败|烦躁|焦虑|主要是|合起来/.test(text), `实况段里不许再有情绪描述，实际：${text}`)
})

test('人设段：在系统提示词里，且记忆一个字都不进去（会毁前缀缓存，也违背"不注入"）', async () => {
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true,})
  const { session } = birth(host, 's1', 'E:/code/thought')
  const state = host.states.get(session.id)
  // 2026-11-26：没有"层"了，记忆只有一张表 `entries`。
  // 要守的规矩没变：记忆一条都不许进提示词。
  state.memory.entries.push({
    id: 'm1',
    kind: 'fact',
    text: '用户的工作区在 E 盘',
    importance: 0.9,
    hits: 1,
    createdAt: nextTime(),
    lastAt: nextTime(),
    because: '用户说的',
    ws: 'E:/code/thought',
    sessionId: 's1',
  })

  const text = host.sections[0].text()
  assert.match(text, /【我是谁】/)
  // 没有 selfPortrait 时走规则兜底，输出是"我说话：…"而不是老的"说话习惯：偏短、温度适中"
  assert.match(text, /我说话/)
  assert.ok(!text.includes('用户的工作区在 E 盘'), '记忆不能进系统提示词')
  assert.equal(host.sections[0].interpolate, false)
  assert.equal(host.sections[0].order, 132)
  assert.equal(host.contexts[0].order, 133)

  // 请求末尾也一样：只有"有多少条"的索引，没有正文（它想用自己去 recall_memory 查）
  const realtime = host.contexts[0].text({ agent: { session } })
  assert.ok(!realtime.includes('用户的工作区在 E 盘'), '正文不许出现在注入里')
  assert.ok(!realtime.includes('【手边记着的事】'), '短期层没了，那一节不该再出现')
  assert.match(realtime, /【记忆】/, '但要让它知道"有地方可查"——没这条它一次都不会去查')
})


// 2026-11-29 重写：原来这条测的是「inner_note 折成思想」——思想层整个删了。
// 同一个工具调用现在只剩两件正经事：写人格文档、记一条记忆。就测这两件。
//
// 2026-12-01 再改：参数名 `selfPortrait` → `persona`，字段 `persona.selfPortrait` → `persona.document`。
// **原来的断言错在哪**：它断言的是"一段自述"，而现在写进去的是"一份人格文档"
// （带 source 与 evidence，正文按小节组织、换行不再被压平）。
// 旧断言只对"一句话"成立，对结构化文档不成立——所以这里同时补了"换行要保住"这一条，
// 因为那正是这次改动要解决的第一个问题（旧 `applyNote` 会 `.replace(/\s+/g,' ')`）。
test('inner_note：人格进人设、记住的进记忆，两样都不进注入正文', async () => {
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, debugLog: false })
  const { session, agent } = birth(host)
  feed(host, session, 'turn/start', { turn: 1 })

  const DOC = [
    '## 我怎么说话',
    '- 开口就说结论。"行"、"这个不行"都是我的开头。',
  ].join('\n')

  feed(host, session, 'tool/call', {
    name: 'inner_note',
    arguments: JSON.stringify({
      persona: DOC,
      remember: '这个项目的测试要跑全量',
      rememberKind: 'agreement',
    }),
  })

  const state = host.states.get(session.id)
  // ① 人格落在人设里，正文**多行保持原样**（压平过一次的话这条会挂）
  assert.equal(state.persona.document?.text, DOC)
  assert.ok(state.persona.document?.text.includes('\n'), '换行必须保住——人格靠小节分结构')
  // 它自己写的那份，来源标 self
  assert.equal(state.persona.document?.source, 'self')
  // ② 记忆落在记忆表里，并且归这一段
  assert.equal(state.memory.entries.length, 1)
  assert.equal(state.memory.entries[0].text, '这个项目的测试要跑全量')
  assert.equal(state.memory.entries[0].sessionId, state.session)

  const realtime = host.contexts[0].text({ agent })
  // ③ 人格**进**注入，但进的是**人设段**（系统提示词），不是请求末尾的实况段。
  assert.match(host.sections[0].text(), /开口就说结论/)
  // ④ 记忆正文**不进**注入——这是用户定死的规矩（实况段只有数量索引，没有人设段以外的东西）
  assert.ok(!realtime.includes('这个项目的测试要跑全量'), '记忆正文不许进注入')
})


test('无关的高频事件必须原样返回同一个引用（否则每一步都白干活）', async () => {
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true,})
  const { session } = birth(host)
  const before = host.states.get(session.id)
  const { after } = feed(host, session, 'assistant/stream', { frame: {} })
  assert.equal(after, before, '引用必须不变')
})

test('状态 schema 不吞字段：emptyState 解析后与原来深相等', async () => {
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true,})
  const definition = host.registry.get('mind')
  const state = emptyState(undefined, clock)
  const parsed = definition.stateSchema.parse(state)
  assert.deepEqual(parsed, state, 'zod 若剥掉未声明的键，状态会每轮悄悄丢字段')
})

test('/mind 只读：面板能出，且不动状态', async () => {
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true,})
  const { session, agent } = birth(host)
  feed(host, session, 'turn/start', { turn: 1 })
  feed(host, session, 'user/message', { text: '谢谢，这个思路对' })

  const before = host.states.get(session.id)
  const panel = host.commands[0].handler({ agent, rawInput: '' })
  // 命令必须返回 CommandResult **对象**：裸字符串会让宿主报 reading 'layers'（真机实测）
  assert.equal(panel.kind, 'success')
  assert.match(panel.text, /# dsh-mind 状态/)
  assert.match(panel.text, /## 情感/)
  assert.equal(host.states.get(session.id), before, '命令不许改状态')

  const why = host.commands[0].handler({ agent, rawInput: 'why' })
  assert.equal(why.kind, 'success')
  assert.ok(why.text.length > 0)
  const explain = host.commands[0].handler({ agent, rawInput: 'reset' })
  assert.equal(explain.kind, 'success')
  assert.match(explain.text, /不能重置/)
})

test('/mind rollback：没有快照就如实说没有，并给出用法', async () => {
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true,})
  const { session, agent } = birth(host, 's-rollback')
  feed(host, session, 'turn/start', { turn: 1 })

  // 不合法参数 → 给用法，而不是装作回滚了
  const bad = host.commands[0].handler({ agent, rawInput: 'rollback' })
  assert.equal(bad.kind, 'success')
  assert.match(bad.text, /用法：\/mind rollback/)

  // 合法序号但还没有任何快照 → 如实说没有（内核走年尺度闸门，刚认识不会有）
  const none = host.commands[0].handler({ agent, rawInput: 'rollback 1' })
  assert.equal(none.kind, 'success')
  assert.match(none.text, /没有快照可回滚/)
})

test('人设内核文件：首次运行生成模板，写进去的内核能进人设段', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-persona-'))
  const file = path.join(dir, 'persona.md')
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, ['名字: 小和', '价值观:', '  - 诚实: 0.9', '边界:', '  - 不做破坏性操作'].join('\n'), 'utf8')

  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, personaPath: file, stateDir: dir })
  const { session } = birth(host, 's-persona')

  const text = host.sections[0].text()
  assert.match(text, /自称：小和/)
  assert.match(text, /诚实/)
  assert.match(text, /不做破坏性操作/)
  assert.ok(host.states.get(session.id).persona.kernel.boundaries.includes('不做破坏性操作'))
})

test('存档写回：跨会话的人设与统计落到 stateDir 的 v3 快照里', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-save-'))
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })
  const { session } = birth(host, 's2')

  feed(host, session, 'turn/start', { turn: 1 })
  feed(host, session, 'user/message', { text: '记住：这个项目一律用中文写注释' })
  feed(host, session, 'turn/end', { turn: 1, reason: 'completed' })

  await sleep(1500)
  // v3 不再有"一个 state.json 装完"：人设与统计是 global/persona.jsonl.zst 里的**一行快照**
  const stateFile = path.join(dir, 'global', 'persona.jsonl.zst')
  assert.ok(existsSync(stateFile), '去抖到点后应当落盘（global/persona.jsonl.zst）')
  const lines = readZstdLines(stateFile).lines
  assert.ok(lines.length >= 1, '至少写下一份快照')
  const last = JSON.parse(lines.at(-1))
  assert.equal(last.version, 3)
  assert.ok(last.stats.turns >= 1, '回合数要累计')
  assert.ok(existsSync(path.join(dir, 'persona.md')), '首次运行应当生成人设模板')
  assert.equal(existsSync(path.join(dir, 'state.json')), false, 'state.json 已退休：不再写它')
})

/** 命令的返回值是适配后的 `{kind:'success', text}`，测试里统一取文本。 */
const textOf = (result) => (typeof result === 'string' ? result : String(result?.text ?? ''))

test('记忆管理：/mind remember 逐条说明凭什么记着，/mind forget 划掉后不会长回来', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-forget-'))
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })
  const { session, agent } = birth(host, 's-forget', 'E:/code/thought')
  const cmd = (rawInput) => textOf(host.commands[0].handler({ agent, rawInput }))

  feed(host, session, 'turn/start', { turn: 1 })
  feed(host, session, 'user/message', { text: '记住：这个项目用 pnpm，不要用 npm' })
  // v2.3：记忆只能由它自己写下来（用户的原话一概不入库），所以这里要投一条 inner_note。
  feed(host, session, 'tool/call', {
    name: 'inner_note',
    callId: 'c-note',
    arguments: JSON.stringify({ remember: '这个项目用 pnpm，不要用 npm', rememberKind: 'agreement' }),
  })
  feed(host, session, 'turn/end', { turn: 1, reason: 'completed' })
  await sleep(1500) // 等它落盘，好验证"改的是档案"

  // 「凭什么记着它」必须能答上来：类型、重要度、次数、时间、缘由
  const all = cmd('remember')
  assert.match(all, /\[约定\]/, `要写清类型，实际：${all}`)
  assert.match(all, /pnpm/)
  assert.match(all, /凭什么|因为|重要度/, `要说明为什么记着，实际：${all}`)

  // 带关键词只列相关的
  const one = cmd('remember pnpm')
  assert.match(one, /pnpm/)
  assert.ok(!one.includes('注释一律用中文'), '带词时不该把不相干的也列出来')

  // 划掉它（改的是档案），并如实说明本会话内还在
  const forgotten = cmd('forget 1')
  assert.match(forgotten, /忘|划/, `要如实说做了什么，实际：${forgotten}`)
  assert.match(forgotten, /本会话|forget_memory/, '要告诉用户"本会话内它还在"以及怎么立刻删')

  // 关键：新会话接管档案时要按名单过滤，否则下次落盘它又长回来
  const second = birth(host, 's-forget-2')
  const adopted = host.states.get(second.session.id)
  assert.ok(!adopted.memory.entries.some((e) => /pnpm/.test(e.text)), '被划掉的条目不许再被接管')
  assert.ok(adopted.memory.forgotten.length >= 1, '遗忘名单要跟着档案走')
})

test('forget_memory 工具：折叠时删掉（可重放），并对不上时什么都不删', async () => {
  const host = makeHost()
  // 独立 stateDir：`loadArchive` 会读**所有**会话的记忆文件（跨会话检索要它），
  // 所以共用目录时，前一条测试写下的条目会以"别处的记忆"身份出现在这里，
  // 让下面每一步的条数都多 1。这条测的是本会话内的删除，得从一张白纸开始。
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-forget-tool-'))
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })
  const { session } = birth(host, 's-forget-tool', 'E:/code/thought')

  feed(host, session, 'turn/start', { turn: 1 })
  feed(host, session, 'tool/call', {
    name: 'inner_note',
    callId: 'c-note',
    // 用 lesson（0.65）而不是 agreement（0.85）：这条测试要的是"手边有一条可供工具删"，
    // 而 agreement 会在收束时被**搬进**跨会话库（升格＝搬走，不留副本）。
    arguments: JSON.stringify({ remember: '这个项目用 pnpm，不要用 npm', rememberKind: 'lesson' }),
  })
  assert.equal(host.states.get(session.id).memory.entries.length, 1, '它写下的这一条立刻进短期池')
  feed(host, session, 'turn/end', { turn: 1, reason: 'completed' })
  assert.equal(host.states.get(session.id).memory.entries.length, 1, '收束之后照样在（不够固化门槛）')

  // 先来一条对不上的：什么都没删
  feed(host, session, 'tool/call', {
    name: 'forget_memory',
    callId: 'c-miss',
    arguments: JSON.stringify({ text: '完全不相干的一句话' }),
  })
  assert.equal(host.states.get(session.id).memory.entries.length, 1, '对不上就该什么都不删')

  // 再用原文片段指认：删掉，并记进名单
  feed(host, session, 'tool/call', {
    name: 'forget_memory',
    callId: 'c-hit',
    arguments: JSON.stringify({ text: '这个项目用 pnpm' }),
  })
  const after = host.states.get(session.id)
  assert.equal(after.memory.entries.length, 0, '折叠时删掉')
  assert.equal(after.memory.forgotten.length, 1, '名单里记一笔')
})

test('reset-once 标记：下次启动从空档案开始，且只清一次', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-reset-'))
  const file = path.join(dir, 'state.json')
  mkdirSync(dir, { recursive: true })
  // 先捏一份"有内容"的档案：一条长期记忆
  writeFileSync(
    file,
    JSON.stringify({
      format: 1,
      mind: {
        memory: {
          short: [],
          long: [
            {
              id: 'old-1',
              kind: 'agreement',
              text: '这个项目用 pnpm',
              importance: 0.9,
              hits: 3,
              createdAt: 1,
              lastAt: 1,
              because: '测试',
            },
          ],
          forgotten: [],
          updatedAt: 1,
        },
      },
    }),
    'utf8',
  )
  writeFileSync(path.join(dir, 'reset-once'), 'test\n', 'utf8')

  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })

  // v3 的"清空"是在每个会话追加一份**空快照**，读取只认最后一行
  assert.equal(loadGlobal(dir).entries.length, 0, '标记在，就该按空存档起步')
  // 2026-11-26：短期层删掉之后没有"那几份短期文件"要清了，这一条随之删除。
  assert.ok(existsSync(path.join(dir, 'archive', 'state.v1.json')), '旧 state.json 退休进 archive/')
  assert.equal(existsSync(path.join(dir, 'reset-once')), false, '标记是一次性的：吃完就删')
})


test('迁移调用点：apply() 真的把 v1 档案拆到新布局（标记与文件都要出现）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-migrate-'))
  mkdirSync(dir, { recursive: true })
  // 一份 v1 档案：一条长期 + 一条短期 + 一条被忘掉的
  writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({
      format: 1,
      mind: {
        memory: {
          short: [
            {
              id: 's-1',
              kind: 'fact',
              text: '这个项目的测试要跑全量',
              importance: 0.5,
              hits: 0,
              createdAt: 1,
              lastAt: 1,
              because: '测试',
              ws: 'E:/code/thought',
            },
          ],
          long: [
            {
              id: 'l-1',
              kind: 'agreement',
              text: '这个项目用 pnpm',
              importance: 0.9,
              hits: 3,
              createdAt: 1,
              lastAt: 1,
              because: '测试',
            },
          ],
          forgotten: ['忘掉的那条'],
          updatedAt: 1,
        },
      },
    }),
    'utf8',
  )

  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })

  // 这条测的是**调用点**。以前这里把档案的 JSON 文本当成 stateDir 传进 migrateV1，
  // 于是标记与文件全落到一个乱路径、写入静默失败，日志却报「迁移成功」——
  // `test/migrate.test.mjs` 测的是函数本身（传的是真目录），所以漏了整条链路。
  assert.ok(existsSync(path.join(dir, 'migrated-to-v3')), '迁移标记要出现，否则每次启动都重跑')
  // 2026-11-26：不再有 `global/memory.jsonl.zst` 与 `short/<工作区>.jsonl.zst`——
  // 记忆按会话落到 `sessions/<会话 id>/memory.jsonl.zst`。老档案里那条没有会话归属的
  // 条目归「早先的」会话，所以这里断言的是 legacy 那个会话目录有没有落地。
  assert.ok(
    existsSync(path.join(dir, 'sessions', 'legacy', 'memory.jsonl.zst')),
    '归不到会话的老条目要落进 legacy 会话目录',
  )
  // `global/` 那份现在只是"升级前的遗留文件"，迁移之后不再写它，
  // 所以"拆过去了没有"要看 legacy 会话目录，不能再读那个文件。
  const carried = JSON.parse(readZstdLines(path.join(dir, 'sessions', 'legacy', 'memory.jsonl.zst')).lines.at(-1))
  // 两条都进 legacy：`l-1` 是老的长期库（没有会话归属），`s-1` 是老的短期层
  // （按工作区存的，同样不知道是哪一段对话说的）。**一条都不许丢。**
  assert.deepEqual(
    carried.entries.map((entry) => entry.id).sort(),
    ['l-1', 's-1'],
    '老档案里的两条都要真的拆过去',
  )
  assert.equal(loadSession(dir, LEGACY_SESSION).entries.length, 2, 'legacy 会话要读得回来')
  assert.deepEqual(loadPersonaState(dir).forgotten, ['忘掉的那条'], '遗忘名单必须跟着走')
  assert.ok(existsSync(path.join(dir, 'archive', 'state.v1.json')), '旧 state.json 改名进 archive/')
})

test('老短期文件（盘上遗留的 short/）里的话不许丢：收进「早先的」那个会话', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-short-'))
  mkdirSync(dir, { recursive: true })
  const ws = 'E:/code/thought'
  // 写一份**老版本**留下的短期文件（那一层 2026-11-25 删掉了，但盘上还有）。
  // 2026-11-26：`saveShort` 这个写法本身也删了，所以这里直接按老布局手写文件——
  // 这正是"升级上来的用户，盘上躺着老文件"的真实形状。
  const shortDir = path.join(dir, 'short')
  mkdirSync(shortDir, { recursive: true })
  assert.equal(
    writeZstdLines(path.join(shortDir, `${safeKey(ws)}.jsonl.zst`), [
      JSON.stringify({
        version: 3,
        at: 1_700_000_000_000,
        reason: 'manual',
        entries: [
          {
            id: 'short-1',
            kind: 'lesson',
            text: '不许为了让测试变绿而放宽断言',
            importance: 0.9,
            hits: 0,
            createdAt: 1,
            lastAt: 1,
            because: '我自己记下的',
            origin: 'self',
            ws,
          },
        ],
      }),
    ]),
    true,
  )

  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })
  const { session } = birth(host, 's-short', ws)

  const state = host.states.get(session.id)
  // 用户攒了半年的东西不该因为我删了一层就静默消失——
  // 但它也不知道自己是哪一段对话说的（老短期层是按工作区存的），
  // 所以只能进「早先的」那个会话，不能冒充是这一段说的。
  const carried = state.memory.entries.find((e) => e.text === '不许为了让测试变绿而放宽断言')
  assert.ok(carried, '老短期条目要进记忆，不许丢')
  assert.equal(carried.sessionId, LEGACY_SESSION, '它归「早先的」，不是这一段')
})

// ── 清库（v2.4）：三层全清、人设保留，而且划掉的不会被正在跑的会话写回来 ──────────

/**
 * 最后一份快照里的条目（三层都用它看"盘上现在是什么"）。
 *
 * 文件不存在也算空：升格是"搬走"，所以"那条已经不在手边这一层了"这件事
 * 会表现为 short 文件根本没被创建过（不是"有个文件但里面空"）。
 */
const lastEntries = (file) => {
  const lines = readZstdLines(file).lines
  const last = lines?.[lines.length - 1]
  return last === undefined ? [] : JSON.parse(last).entries
}

test('清库命令：/mind reset-memory 清记忆两层，人设与统计保留', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-resetmem-'))
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })
  const { session, agent } = birth(host, 's-reset', 'E:/code/thought')
  const cmd = (rawInput) => textOf(host.commands[0].handler({ agent, rawInput }))

  feed(host, session, 'turn/start', { turn: 1 })
  feed(host, session, 'tool/call', {
    name: 'inner_note',
    callId: 'c-note',
    arguments: JSON.stringify({ remember: '这个项目用 pnpm', rememberKind: 'agreement' }),
  })
  // 再写一条**只住在手边**的（lesson 0.65 永不固化）：2026-11-13 的漏就是漏在它身上——
  // 清库只从档案里收 id，而档案里没有手边这一层。
  feed(host, session, 'tool/call', {
    name: 'inner_note',
    callId: 'c-note2',
    arguments: JSON.stringify({ remember: '大文件不要一次全读进来', rememberKind: 'lesson' }),
  })
  feed(host, session, 'turn/end', { turn: 1, reason: 'completed' })
  await sleep(1500) // 等去抖落盘
  // 2026-11-26：记忆按会话落到 `sessions/<会话 id>/memory.jsonl.zst`，
  // 不再有 `global/memory.jsonl.zst` 那份"跨会话库"。所以"盘上有几条"要看会话文件。
  assert.ok(loadSession(dir, session.id).entries.length >= 1, '先得有一条落盘的记忆，才谈得上清')
  const live = host.states.get(session.id)
  // 2026-11-25：短期层删掉之后，两条都**直接进跨会话库**（没有"升格"这一步了）
  assert.equal(live.memory.entries.length, 2, '两条都在库里')
  const lessonId = live.memory.entries.find((e) => e.kind === 'lesson').id
  const personaBefore = loadPersonaState(dir)
  assert.ok(personaBefore.forgotten.length === 0, '清之前名单是空的')

  const out = cmd('reset-memory')
  assert.match(out, /记忆已清空/, `要如实说清做了什么，实际：${out}`)
  assert.match(out, /人设、性情基线、相处统计原样保留/, '要说明"我还是我"')

  assert.equal(loadGlobal(dir).entries.length, 0, '跨会话库要清空')
  // 短期层不落盘了（2026-11-25 删掉），所以盘上没有"手边"这份要清；老文件由 clearShort 兜底
  const personaAfter = loadPersonaState(dir)
  assert.ok(personaAfter.forgotten.length >= 1, '清掉的 id 要进遗忘名单（这是"不会长回来"的保证）')
  assert.ok(personaAfter.persona !== null && personaAfter.stats !== null, '人设与统计原样保留')
  assert.ok(
    personaAfter.forgotten.includes(lessonId),
    '库里每一条都要进名单——漏一条，下一次落盘就会把面板上的残留写回盘（2026-11-13 的漏）',
  )

  // 活状态也要照名单过滤：清完之后**下一个事件**起，面板与注入里就不该再看得见它们。
  feed(host, session, 'turn/start', { turn: 2 })
  assert.equal(host.states.get(session.id).memory.entries.length, 0, '活状态得当场自愈（不然用户看到的就是"命令没生效"）')
  feed(host, session, 'turn/end', { turn: 2, reason: 'completed' })
  await sleep(1500)
  // 只有一个落点了：下一次落盘再写这个会话的文件，那批 id 在名单上，写不回来。
  assert.deepEqual(loadSession(dir, session.id).entries, [], '接着落一次盘，盘上也不许长回来')
})

test('清完之后，会话的**下一次落盘**不许把记忆写回来（名单比对写回更权威）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-resetback-'))
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })
  const { session, agent } = birth(host, 's-back', 'E:/code/thought')
  const cmd = (rawInput) => textOf(host.commands[0].handler({ agent, rawInput }))

  feed(host, session, 'turn/start', { turn: 1 })
  feed(host, session, 'tool/call', {
    name: 'inner_note',
    callId: 'c-note',
    arguments: JSON.stringify({ remember: '这个项目用 pnpm', rememberKind: 'agreement' }),
  })
  feed(host, session, 'turn/end', { turn: 1, reason: 'completed' })
  await sleep(1500)
  // 升格搬走之后，这条住在跨会话库里（手边已经没有了）
  assert.equal(loadSession(dir, session.id).entries.length, 1, '清之前盘上确实有一条（否则这个测试是空转）')
  cmd('reset-memory')

  // 关键回归：活状态里那条还在（命令改不了它），所以**下一次落盘**才是真考验。
  // 2026-11-13 真机现场：清完面板依旧是 3 条，一查盘面也被写回来了——因为写盘时用的是
  // 活状态自己的名单，宿主侧那份（hostForgotten）没并进去。这里必须喂一个**真的会触发落盘**
  // 的事件（turn/end 会 scheduleSave），不能拿 step/end 空转。
  feed(host, session, 'turn/start', { turn: 2 })
  feed(host, session, 'turn/end', { turn: 2, reason: 'completed' })
  await sleep(1500)
  assert.equal(loadSession(dir, session.id).entries.length, 0, '盘上也不许长回来')
})

test('手工 /mind forget 之后，会话落盘既不许覆盖名单也不许把它写回来', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-forget-keep-'))
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })
  const { session, agent } = birth(host, 's-keep', 'E:/code/thought')
  const cmd = (rawInput) => textOf(host.commands[0].handler({ agent, rawInput }))

  feed(host, session, 'turn/start', { turn: 1 })
  feed(host, session, 'tool/call', {
    name: 'inner_note',
    callId: 'c-note',
    arguments: JSON.stringify({ remember: '这个项目用 pnpm', rememberKind: 'agreement' }),
  })
  feed(host, session, 'turn/end', { turn: 1, reason: 'completed' })
  await sleep(1500)

  assert.match(cmd('forget 1'), /已划掉/, '先划掉一条')
  const kept = loadPersonaState(dir).forgotten.length
  assert.ok(kept >= 1, '划掉之后名单里要有它')
  assert.equal(loadSession(dir, session.id).entries.length, 0, '被划掉的那份不许被写回')

  feed(host, session, 'turn/start', { turn: 2 })
  feed(host, session, 'turn/end', { turn: 2, reason: 'completed' })
  await sleep(1500)
  assert.ok(
    loadPersonaState(dir).forgotten.length >= kept,
    '会话落盘不许把宿主侧的名单覆盖掉（覆盖了的话，重启后那条会复活）',
  )
  assert.equal(loadSession(dir, session.id).entries.length, 0, '被划掉的那份不许被写回来')
})

/** 会话日记那一层也要能清（清库三层里它最容易被漏掉）。 */
test('清库把会话日记也清了，连它的 summary.md 一起重生成', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-resetdiary-'))
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })
  const { agent } = birth(host, 's-diary')

  // 预置一份"旧会话日记"：不依赖去抖落盘的时机，测的就是"清那一层"
  saveSession(
    dir,
    's-diary',
    [
      {
        id: 'm-diary-1',
        kind: 'lesson',
        text: '大文件不要一次全读进来',
        importance: 0.65,
        hits: 0,
        createdAt: 1,
        lastAt: 1,
        scope: 'session',
        seq: 1,
      },
    ],
    Date.now(),
    { reason: 'manual' },
  )
  const diary = sessionMemoryFile(dir, 's-diary')
  assert.equal(lastEntries(diary).length, 1, '先得有一份记忆在那儿，才谈得上清')

  const cmd = (rawInput) => textOf(host.commands[0].handler({ agent, rawInput }))
  const out = cmd('reset-memory')
  assert.match(out, /会话记忆文件清了 1 份/, `要如实报清了几份，实际：${out}`)
  assert.deepEqual(lastEntries(diary), [], '会话日记也要清空（不然它是最脏的一层）')
})

// ── 按层看 / 按层清 / 按层划（v2.4.x：show / clear / forget <层>）──────────────

test('show：两层各自成段、序号可用；裸 clear 只列条数不真清', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-show-'))
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })
  const { session, agent } = birth(host, 's-show', 'E:/code/thought')
  const cmd = (rawInput) => textOf(host.commands[0].handler({ agent, rawInput }))

  feed(host, session, 'turn/start', { turn: 1 })
  feed(host, session, 'tool/call', {
    name: 'inner_note',
    callId: 'c1',
    arguments: JSON.stringify({ remember: '这个项目用 pnpm', rememberKind: 'agreement' }),
  })
  feed(host, session, 'tool/call', {
    name: 'inner_note',
    callId: 'c2',
    arguments: JSON.stringify({ remember: '大文件不要一次全读进来', rememberKind: 'lesson' }),
  })
  feed(host, session, 'turn/end', { turn: 1, reason: 'completed' })
  await sleep(1500)

  // 2026-11-25：短期层删掉之后，两条**都直接进库**（没有"升格"这一步）。
  // "手边"这个层名会回一句实话（那一层已经不存在了），而不是当成拼错的层名。
  const shortView = cmd('show short')
  assert.match(shortView, /短期记忆那一层已经删掉了/, `要如实说这一层没了：${shortView}`)

  // 2026-11-26：记忆写在哪个会话就归哪个会话。这两条是**这个会话**写的，
  // 所以它们在「这一段」，不在「别处」——这正是改型要的效果（不再有那么一个公共库）。
  const hereView = cmd('show here')
  assert.match(hereView, /# 这一段/)
  assert.match(hereView, /pnpm/, '约定在这一段里')
  assert.match(hereView, /大文件/, 'lesson 也在')
  const elsewhereView = cmd('show elsewhere')
  assert.ok(!elsewhereView.includes('pnpm'), '别处不该有这一段写的东西')
  assert.match(hereView, /forget here/, '要告诉人怎么划掉这一条')

  const allView = cmd('show')
  for (const title of ['# 这一段', '# 别处']) {
    assert.ok(allView.includes(title), `不带范围名要两处都列：缺 ${title}`)
  }
  assert.ok(!allView.includes('# 手边'), '手边这一档不该再出现')

  const bare = cmd('clear')
  assert.match(bare, /用法：\/mind clear/)
  assert.match(bare, /这一段 2 条/, '裸 clear 要如实报当前有几条')
  assert.equal(loadSession(dir, session.id).entries.length, 2, '裸 clear 不许真清')
  assert.equal(host.states.get(session.id).memory.entries.length, 2, '裸 clear 不动活状态')
})

// 2026-11-25：「clear short」整块删掉——短期层不存在了，这条命令现在会回一句
// 「短期记忆那一层已经删掉了」（`show short` 那条测试已经覆盖了这句实话）。

test('clear global：只清跨会话库，本会话日记不动', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-clearglobal-'))
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })
  const { session, agent } = birth(host, 's-cg', 'E:/code/thought')
  const cmd = (rawInput) => textOf(host.commands[0].handler({ agent, rawInput }))

  feed(host, session, 'turn/start', { turn: 1 })
  feed(host, session, 'tool/call', {
    name: 'inner_note',
    callId: 'c1',
    arguments: JSON.stringify({ remember: '这个项目用 pnpm', rememberKind: 'agreement' }),
  })
  feed(host, session, 'turn/end', { turn: 1, reason: 'completed' })
  await sleep(1500)

  const out = cmd('clear here')
  assert.match(out, /已清掉这一段：1 条/, `实际：${out}`)
  assert.equal(loadSession(dir, session.id).entries.length, 0, '那个会话的文件空了')
  // 活状态由日志派生、命令改不了它——名单在**下一个事件**起生效（这条本来就有文档说明）
  feed(host, session, 'turn/start', { turn: 2 })
  assert.equal(host.states.get(session.id).memory.entries.length, 0, '下一个事件起活状态也干净了')
})

// 2026-11-25：「forget short 1」整块删掉。短期层不存在了，`forget short …`
// 现在回的是「短期记忆那一层已经删掉了」；而"按序号划掉库里某一条"已经由
// 上面那条 `clear global` 与下面的回收站测试覆盖。

test('清掉的东西进回收站，能捞回来并当场复活；真删是另一回事', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-trashloop-'))
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })
  const { session, agent } = birth(host, 's-trash', 'E:/code/thought')
  const cmd = (rawInput) => textOf(host.commands[0].handler({ agent, rawInput }))

  feed(host, session, 'turn/start', { turn: 1 })
  feed(host, session, 'tool/call', {
    name: 'inner_note',
    callId: 'c1',
    // 2026-11-25：短期层删了，`remember` 直接进库（不再"看它够不够格固化"）
    arguments: JSON.stringify({ remember: '这个项目用 pnpm', rememberKind: 'lesson' }),
  })
  feed(host, session, 'turn/end', { turn: 1, reason: 'completed' })
  await sleep(1500)

  assert.match(cmd('clear here'), /已清掉/)
  const listed = cmd('show trash')
  assert.match(listed, /# 回收站（\d+ 条/, `清单要列出来：${listed}`)
  assert.match(listed, /pnpm/, '正文要留在回收站里（这就是假删）')
  assert.match(listed, /会话|早先的原因|原层/, '要写明它原来在哪儿')
  assert.match(listed, /为什么/, '要写明为什么掉的')

  // 捞回来：写回库 + 撤销遗忘 + 下一个事件补回活状态
  assert.match(cmd('restore 1'), /恢复了 1 条/, '第一条应当能恢复')
  feed(host, session, 'turn/start', { turn: 2 })
  feed(host, session, 'turn/end', { turn: 2, reason: 'completed' })
  await sleep(1500)
  assert.ok(
    host.states.get(session.id).memory.entries.some((e) => e.text.includes('pnpm')),
    '恢复之后活状态里要真的有它（面板与查询立刻可见）',
  )
  assert.equal(
    loadSession(dir, session.id).entries.filter((e) => e.text.includes('pnpm')).length,
    1,
    '盘上也写回去了',
  )

  // 再清一次，这回真删
  cmd('clear here')
  assert.match(cmd('purge 1'), /已真删/, '真删要如实说不可逆')
  assert.equal(
    cmd('show trash').includes('pnpm'),
    false,
    '真删之后正文就没了（这是唯一不可逆的地方）',
  )
})

test('模型自己划掉的（工具走日志）也会进回收站——捕获只看"落盘时消失了"', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-trashlog-'))
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })
  const { session, agent } = birth(host, 's-trashlog', 'E:/code/thought')
  const cmd = (rawInput) => textOf(host.commands[0].handler({ agent, rawInput }))

  feed(host, session, 'turn/start', { turn: 1 })
  feed(host, session, 'tool/call', {
    name: 'inner_note',
    callId: 'c1',
    // lesson 留在手边，这样"工具划掉手边那条"才有的划
    arguments: JSON.stringify({ remember: '这个项目用 pnpm', rememberKind: 'lesson' }),
  })
  feed(host, session, 'turn/end', { turn: 1, reason: 'completed' })
  await sleep(1500)

  const id = host.states.get(session.id).memory.entries[0].id
  feed(host, session, 'tool/call', {
    name: 'forget_memory',
    callId: 'cf',
    arguments: JSON.stringify({ id }),
  })
  feed(host, session, 'turn/end', { turn: 2, reason: 'completed' })
  await sleep(1500)

  const listed = cmd('show trash')
  assert.match(listed, /pnpm/, '工具划掉的正文也要留在回收站里（用户照样能捞回来）')
})

test('撤销遗忘 + 捞回来：划错了能完整撤回', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-mind-unforget-'))
  const host = makeHost()
  await apply(host.ctx, { memoryEnabled: true, stateDir: dir, personaPath: path.join(dir, 'persona.md') })
  const { session, agent } = birth(host, 's-unforget', 'E:/code/thought')
  const cmd = (rawInput) => textOf(host.commands[0].handler({ agent, rawInput }))

  feed(host, session, 'turn/start', { turn: 1 })
  feed(host, session, 'tool/call', {
    name: 'inner_note',
    callId: 'c1',
    // 2026-11-25：短期层删了，这条直接进库——所以划的是 `forget global`
    arguments: JSON.stringify({ remember: '这个项目用 pnpm', rememberKind: 'lesson' }),
  })
  feed(host, session, 'turn/end', { turn: 1, reason: 'completed' })
  await sleep(1500)

  assert.match(cmd('forget here 1'), /已划掉（这一段）/)
  assert.match(cmd('show forgotten'), /遗忘名单/, '划掉之后名单里能看到')
  assert.match(cmd('unforget 1'), /已从遗忘名单里撤掉/)
  assert.match(
    cmd('show forgotten'),
    /遗忘名单是空的/,
    '撤销之后名单里不该再有它（序号按 show forgotten 的当前顺序）',
  )

  // 撤销遗忘之后，正文还得从回收站捞回来才算真的回来
  assert.match(cmd('restore 1'), /恢复了 1 条/)
  feed(host, session, 'turn/start', { turn: 2 })
  feed(host, session, 'turn/end', { turn: 2, reason: 'completed' })
  await sleep(1500)
  assert.ok(
    host.states.get(session.id).memory.entries.some((e) => e.text.includes('pnpm')),
    '撤销遗忘 + 捞回来之后，它真的回到库里了',
  )
})
