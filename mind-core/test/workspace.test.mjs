/**
 * 记忆的**家**（2026-11-26 改型之后）。
 *
 * 早先这个文件叫"归属"，测的是 `scope` 那三档怎么分：手边 / 日记 / 跨会话库。
 * 那是分层年代的形状。分层删掉之后（「记忆只做一块，每个会话单独记录记忆，
 * 记忆关联到会话」），这里要守住的东西只剩一件：
 *
 *   **一条记忆的家 = 写下它的那个会话。** 工作区是会话的属性，不是记忆的第二层家。
 *
 * 具体四条：
 *   ① 写进来的条目一定带会话 id（调用方没给时也有个诚实的 `legacy` 兜底）；
 *   ② 同一个会话里说两遍 → 只加固；不同会话里说 → 各留一份（不是同一件事）；
 *   ③ 计数按**会话**分：这一段 / 同项目别的会话 / 别的项目 / 早先没标会话的；
 *   ④ 老档案（没有会话 id）进城时不丢，一律归到 `legacy` 会话。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_TUNABLES,
  LEGACY_SESSION,
  applyEvent,
  memoryCounts,
  normalizeMemory,
  normalizePersist,
  normalizeState,
  remember,
  toPersist,
} from '../lib/index.js'

const T = DEFAULT_TUNABLES
const HERE = 'E:/code/thought'
const OTHER = 'E:/code/others'
const ME = 'session-aaaa1111-1'
const NEIGHBOR = 'session-bbbb2222-2'

const fresh = () => normalizeState({}, T, 0)
const fold = (state, event) => applyEvent(state, event, { tunables: T })
const note = (args, seq, time) => ({
  type: 'tool/call',
  seq,
  time,
  data: { name: 'inner_note', arguments: JSON.stringify(args) },
})

// ── ① 家的位置 ───────────────────────────────────────────

test('它写下的那条，家在**写下它的那个会话**里', () => {
  let state = { ...fresh(), workspace: HERE, session: ME }
  state = fold(state, note({ remember: '这个项目用 pnpm，不要用 npm', rememberKind: 'agreement' }, 1, 100))

  assert.equal(state.memory.entries.length, 1, '它写了一条')
  const entry = state.memory.entries[0]
  assert.equal(entry.sessionId, ME, '家就是写下它的那个会话')
  assert.equal(entry.ws, HERE, '工作区只是那个会话的属性，顺手冗余在条目上')
  // 2026-11-26：`scope` 这个字段整个没了。层没了之后"这条属于哪一层"不再是问题，
  // 留着它只会让人以为还有第二处能决定一条记忆住哪儿。
  assert.equal(entry.scope, undefined, '没有 scope 了——层的概念不存在')
})

test('关于"人"的偏好不再被搬进某个全局档：在哪儿说的就归哪儿', () => {
  // 早先偏好会被塞成 `ws: ''`（显式全局），意思是"跨项目成立"。
  // 现在没有那种抽屉了：偏好也是在某一段对话里说的，那它就归那一段。
  // 别的会话要看，走跨会话检索——不是靠它被搬到公共档案里。
  let state = { ...fresh(), workspace: '', session: ME }
  state = fold(state, note({ remember: '回复先给结论，不要长篇铺垫', rememberKind: 'preference' }, 1, 100))

  assert.equal(state.memory.entries.length, 1)
  assert.equal(state.memory.entries[0].sessionId, ME, '偏好也有家，而且就是这一段')
})

// ── ② 同一个家才算"同一件事" ───────────────────────────────

test('同一个会话里说两遍 → 只加固；不同会话里说 → 各留一份', () => {
  const memory = fresh().memory
  const once = remember(
    memory,
    { kind: 'agreement', text: '这个项目用 pnpm，不要用 npm', importance: 0.85, at: 100, sessionId: ME, ws: HERE },
    T,
  )
  // 同一个会话 + 同一个工作区，几乎一样的话：这是它自己重复了，只加固。
  const twice = remember(
    once,
    { kind: 'agreement', text: '这个项目用 pnpm，不要用 npm', importance: 0.85, at: 200, sessionId: ME, ws: HERE },
    T,
  )
  assert.equal(twice.entries.length, 1, '同一个家里说两遍，还是那一条')
  assert.ok(twice.entries[0].hits > once.entries[0].hits, '加固要看得到')

  // 同一个项目，**另一个会话**里说了差不多的话：那是另一个家。
  // 早先这两条会被判成重复而合并——合并之后其中一个会话就"没说过"这句话了，
  // 它自己的日记里缺一条，而这是用户明确不许的（每个会话单独记录）。
  const other = remember(
    twice,
    { kind: 'agreement', text: '这个项目用 pnpm，不要用 npm', importance: 0.85, at: 300, sessionId: NEIGHBOR, ws: HERE },
    T,
  )
  assert.equal(other.entries.length, 2, '不同会话里说的，各留一份')
  assert.deepEqual(
    other.entries.map((entry) => entry.sessionId).sort(),
    [ME, NEIGHBOR].sort(),
  )
})

// ── ③ 计数按会话分 ─────────────────────────────────────────

test('计数按会话分：这一段 / 同项目别的会话 / 别的项目 / 早先没标会话的', () => {
  let memory = fresh().memory
  const add = (text, kind, sessionIdRouter) => {
    memory = remember(memory, { kind, text, importance: 0.7, at: 100, ...sessionIdRouter }, T)
  }
  // 这四条要**互不相似**：去重是按"同一个会话 + 同一个工作区 + 二元组重合 ≥0.6"判的，
  // 主题相同的两句话会被正确地判成一条（那是它自己重复了），这里就数不出 5 了。
  add('依赖管理用 pnpm，别用 npm', 'fact', { sessionId: ME, ws: HERE })
  add('提交前跑一遍全量测试', 'lesson', { sessionId: ME, ws: HERE })
  add('注释一律写中文', 'agreement', { sessionId: NEIGHBOR, ws: HERE })
  add('部署走 GitHub Actions 的 release 流水线', 'fact', { sessionId: 'session-cccc3333-3', ws: OTHER })
  // 没有工作区的会话：`ws` 传 null（"当时确实不在任何项目里"），不是缺省。
  add('回复要先给结论再展开', 'preference', { sessionId: 'session-dddd4444-4', ws: null })

  assert.deepEqual(memoryCounts(memory, HERE, ME), {
    here: 2,
    sameWs: 1,
    other: 1,
    unknown: 1,
    total: 5,
  })
})
