/**
 * 记忆的四个开关（2026-11-26）。
 *
 * 前两个真管用（关闭就不记 / 关闭就不跨会话），后两个是**占位**：
 * 未分组会话的记忆还没做，所以它们必须**恒为关、且不许被打开**。
 *
 * 为什么要为"占位"写测试：一个灰着的开关最容易被后来的人顺手接上，
 * 然后用户以为开了就有效——而背后根本没有实现。这一份测试就是那道锁。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { CONFIG_FIELDS, CONFIG_GROUPS, flag, configCatalog } = await import('../lib/index.js')

const fieldOf = (key) => CONFIG_FIELDS.find((field) => field.key === key)

test('四个记忆开关都在设置页的「记忆」组里', () => {
  const keys = ['memoryEnabled', 'memoryCrossSession', 'memoryUngrouped', 'memoryUngroupedCrossSession']
  for (const key of keys) {
    const field = fieldOf(key)
    assert.ok(field !== undefined, `缺字段：${key}`)
    assert.equal(field.exposed, undefined, `${key} 要摆在设置页上（别设 exposed: false）`)
  }
  const memoryGroup = CONFIG_GROUPS.find((group) => group.id === 'memory')
  assert.ok(memoryGroup !== undefined, '缺「记忆」组')
  for (const key of keys) {
    assert.ok(memoryGroup.keys.includes(key), `「记忆」组里缺 ${key}`)
  }
})

test('未分组那两项：恒为关、标记禁用、说明里写清暂时不支持', () => {
  for (const key of ['memoryUngrouped', 'memoryUngroupedCrossSession']) {
    const field = fieldOf(key)
    assert.ok(field !== undefined, `缺字段：${key}`)
    assert.equal(field.kind, 'boolean', `${key} 是开关`)
    assert.equal(field.fallback, false, `${key} 的默认值必须是 false（关）`)
    assert.equal(field.disabled, true, `${key} 必须标成禁用（不许开启）`)
    assert.match(field.description, /暂时不支持/, `${key} 的说明要写清"暂时不支持"`)
  }
})

test('前两项没有被误标成禁用（它们是能拨的）', () => {
  for (const key of ['memoryEnabled', 'memoryCrossSession']) {
    const field = fieldOf(key)
    assert.ok(field !== undefined, `缺字段：${key}`)
    assert.notEqual(field.disabled, true, `${key} 是给用户用的开关，不许标成禁用`)
  }
  // 默认关 / 默认开，是刻意定的：记忆会长期保存它对这个人的判断，该由用户决定开不开。
  assert.equal(fieldOf('memoryEnabled').fallback, false, '「开启记忆」默认关')
  assert.equal(fieldOf('memoryCrossSession').fallback, true, '「允许跨会话读取」默认开')
})

test('configCatalog 把 disabled 发给客户端（不然界面画成可拨的假开关）', () => {
  const catalog = configCatalog()
  const byKey = new Map(catalog.fields.map((field) => [field.key, field]))
  for (const key of ['memoryUngrouped', 'memoryUngroupedCrossSession']) {
    assert.equal(byKey.get(key)?.disabled, true, `${key} 要在下发的字段里带 disabled: true`)
  }
  for (const key of ['memoryEnabled', 'memoryCrossSession']) {
    assert.equal(byKey.get(key)?.disabled, undefined, `${key} 不该带 disabled`)
  }
})

test('读取层把它们锁死：配置里写 true 也只会读回 false', () => {
  // 这一步才是"不允许开启"的执行点。
  //
  // 为什么不测 `Config['~standard'].validate`：那是 schemastery 自己的只读 getter，
  // 我们的 `attachStandardSchema` 刻意不碰它（碰了设置页整页 unsupported），
  // 所以挡不住 `true` 的地方不在那儿，在这儿——所有读配置的代码都走 `flag()`。
  for (const key of ['memoryUngrouped', 'memoryUngroupedCrossSession']) {
    assert.equal(flag({}, key), false, `${key}：不传就是关`)
    assert.equal(flag({ [key]: false }, key), false, `${key}：写 false 读回 false`)
    assert.equal(flag({ [key]: true }, key), false, `${key}：写 true 也读回 false（锁死）`)
  }

  // 另外两个开关是能拨的，别把它们一起锁死了
  assert.equal(flag({}, 'memoryEnabled'), false, '「开启记忆」不传默认关')
  assert.equal(flag({ memoryEnabled: true }, 'memoryEnabled'), true, '「开启记忆」要能打开')
  assert.equal(flag({}, 'memoryCrossSession'), true, '「允许跨会话读取」不传默认开')
  assert.equal(flag({ memoryCrossSession: false }, 'memoryCrossSession'), false, '它能关掉')
})