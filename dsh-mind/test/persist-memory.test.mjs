/**
 * 落盘时「用哪份记忆」——**这条守的是数据不丢**（2026-12-10）。
 *
 * ## 真机事故
 *
 * 面板日志抓到：
 *
 * ```
 * 10:05:55  allMemory=6 条｜state.memory=0 条
 * 10:06:03  allMemory=0 条｜state.memory=0 条     ← 八秒后，六条没了
 * ```
 *
 * 六条记忆被写空了。档案文件里还有（`memory.jsonl.zst` 的第 49 份快照仍是 6 条），
 * 但内存里那份 persist 已经被空表盖掉——**下一次落盘就会把档案也写成空**。
 *
 * ## 根因
 *
 * `toPersist(state, …)` 直接拿 `state.memory` 当档案记忆。而 `state.memory` 是
 * **这一段会话接管的那些**：
 *
 * - 「开启记忆」关着时，`adoptPersist` 一条都不接管 → 空的；
 * - 新会话还没 hydrate → 也是空的。
 *
 * 于是任何一次落盘（去抖到点 / 会话结束）都拿空表盖掉整个档案，
 * 而且**一声不响**：用户只会发现"打开记忆之后怎么什么都不记得了"。
 *
 * ## 为什么这份测试必须存在
 *
 * 这个 bug 不看日志根本发现不了：页面显示"它还没记下什么"，
 * 看起来就像"本来就没记过"。**页面会说谎，而数据已经没了。**
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { memoryForPersist, guardAgainstWipe } = await import('../lib/index.js')
const { makeEntry, emptyMemory } = await import('../../mind-core/lib/index.js')

const NOW = 1_700_000_000_000

/** 造一份记忆状态：给几条文本就是几条。 */
function memoryOf(texts) {
  const base = emptyMemory(NOW)
  return {
    ...base,
    entries: texts.map((text, index) =>
      makeEntry({ kind: 'fact', text, at: NOW + index, maxChars: 200, sessionId: 's1' }),
    ),
  }
}

test('没接管过：**绝不用空表覆盖档案**（事故本体）', () => {
  // 真机丢了两次，两次都是这张空表写进档案。
  const stored = memoryOf(['第一条', '第二条', '第三条'])
  const result = memoryForPersist(emptyMemory(NOW), stored, false)
  assert.equal(result.entries.length, 3, '没接管过时不许动档案')
  assert.deepEqual(
    result.entries.map((entry) => entry.text),
    ['第一条', '第二条', '第三条'],
    '内容也要原样，不许只保住条数',
  )
})

test('没接管过、但这一段刚写了新条目：合并，两边都不丢', () => {
  // 重载之后的老会话没接管过，可它照样能写新记忆。
  // 整份丢掉的话那条就落不了盘——那是另一种数据丢失。
  const stored = memoryOf(['早先的'])
  const fresh = memoryOf(['刚写的'])
  const result = memoryForPersist(fresh, stored, false)
  assert.deepEqual(
    result.entries.map((entry) => entry.text),
    ['早先的', '刚写的'],
    '档案的保住、新写的也要落盘',
  )
})

test('没接管过且档案本来就空：照实（不凭空造东西）', () => {
  const result = memoryForPersist(emptyMemory(NOW), emptyMemory(NOW), false)
  assert.equal(result.entries.length, 0)
})

test('接管过：用 state，那是折叠出来的权威', () => {
  const stored = memoryOf(['旧说法'])
  const fresh = memoryOf(['旧说法', '这一段新写的'])
  const result = memoryForPersist(fresh, stored, true)
  assert.deepEqual(
    result.entries.map((entry) => entry.text),
    ['旧说法', '这一段新写的'],
    '新写的条目要能落盘',
  )
})

test('接管过、用户划掉一条：划掉的必须真的消失', () => {
  // 守住另一个方向：不能为了"别丢数据"就永远偏向档案，
  // 那样"划掉"成了摆设——用户划了，下次落盘又长回来。
  const stored = memoryOf(['留下的', '划掉的'])
  const fresh = memoryOf(['留下的'])
  const result = memoryForPersist(fresh, stored, true)
  assert.deepEqual(
    result.entries.map((entry) => entry.text),
    ['留下的'],
    '这一段划掉的条目不许从档案里复活',
  )
})

test('接管过、划光了：就是空的（删除不许被"保护"挡住）', () => {
  const stored = memoryOf(['旧的一条'])
  const result = memoryForPersist(emptyMemory(NOW), stored, true)
  assert.equal(result.entries.length, 0, '接管过之后划光，就该是空的')
})

test('返回引用有讲究：沿用档案时原样返回，省一次无意义的落盘', () => {
  // 上层拿它做签名比较（`signature()`），造个值相同的新对象会白白多写一次盘。
  const stored = memoryOf(['甲'])
  assert.equal(memoryForPersist(emptyMemory(NOW), stored, false), stored, '没接管时原样返回档案')
  const fresh = memoryOf(['乙'])
  assert.equal(memoryForPersist(fresh, stored, true), fresh, '接管过时原样返回 state')
})

/* ───────────────── 试过、但故意不做的那道兜底 ───────────────── */

test('「靠形状兜底」是错的，所以没有那道闸——留个记号免得有人再加', () => {
  // 事故之后我加过一道 `guardAgainstWipe`：非空档案绝不被写成空，在写盘口再兜一次。
  // 写了，又删了。这条测试就是那个"删"的记号——免得下次有人觉得"加道闸更安全"。
  //
  // 它错在**靠形状猜意图**："用户划掉最后一条"和"落盘拿到不该用的空表"形状一样。
  // 于是它把合法删除也挡了：划掉的条目下次落盘又长回来，回收站永远捕获不到"消失"。
  //
  // 真正的修法是把**判据统一**（`adoptPersist` 与 `rebuild` 读同一个实时开关），
  // 而不是在伤口上贴一张形状不对的创可贴。
  //
  // 这一条同时钉住"它不该存在"：真有朝一日有人把它加回来，这里会红。
  assert.equal(
    typeof guardAgainstWipe,
    'undefined',
    'guardAgainstWipe 故意不存在：靠形状兜底会把合法删除当成 bug 拦下来',
  )
})

test('记忆划光之后，落盘就该是空的（删除不许被"保护"挡住）', () => {
  // 这是上一条的正面表述：这是**合法**结果，不能被任何"看起来危险"的规则拦下。
  const stored = memoryOf(['旧的一条'])
  const result = memoryForPersist(emptyMemory(NOW), stored, true)
  assert.equal(result.entries.length, 0, '记忆开着、用户划光了，就是空的')
})