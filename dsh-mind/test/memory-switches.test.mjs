/**
 * 记忆的开关（2026-11-26 建立，2026-12-10 改）。
 *
 * ## 改了什么，为什么
 *
 * 原来有**四个**：两个真管用（关闭就不记 / 关闭就不跨会话），
 * 两个是**占位**（未分组会话的记忆），恒为关且标成禁用。
 *
 * 2026-12-10 把那两个占位删了。它们问的问题不成立：
 *
 *   · 「要不要记」本来只有 `memoryEnabled` 一个答案。按"有没有工作区"再分一次，
 *     等于说"没打开项目的会话记忆能力不一样"——用户会以为插件坏了，不会想到是配置。
 *   · 未分组会话的记忆 `ws` 为空，那是一个**合法值**，不是另一种记忆。
 *   · 跨会话读取只有 `memoryCrossSession` 一条，工作区未知的条目照样被它管。
 *
 * 这一份测试现在守两件事：
 *   ① 剩下两个开关能拨、默认值对；
 *   ② 那两个占位**不许回来**——它们最容易被人顺手加回来，
 *     然后用户以为开了就有效，而背后根本没有实现。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { CONFIG_FIELDS, CONFIG_GROUPS, flag, configCatalog } = await import('../lib/index.js')

const fieldOf = (key) => CONFIG_FIELDS.find((field) => field.key === key)

test('记忆的两个开关都在设置页的「记忆」组里', () => {
  const keys = ['memoryEnabled', 'memoryCrossSession']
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

test('那两个未分组占位开关**已经删掉**，不许回来', () => {
  // 为什么这条要留着：占位开关是最容易被"顺手接上"的东西。
  // 接上之后它看起来能用，而背后没有实现——那比没有这个开关更糟。
  // 哪天真要按工作区有无分档，先在这里改说明并给出实现，别再摆空壳。
  for (const key of ['memoryUngrouped', 'memoryUngroupedCrossSession']) {
    assert.equal(fieldOf(key), undefined, `${key} 应该已经删掉（未分组记忆不需要独立开关）`)
    const memoryGroup = CONFIG_GROUPS.find((group) => group.id === 'memory')
    assert.ok(!memoryGroup.keys.includes(key), `「记忆」组里不许再出现 ${key}`)
    assert.equal(
      configCatalog().fields.find((field) => field.key === key),
      undefined,
      `${key} 不许出现在下发的字段里（界面上就会出现一个灰开关）`,
    )
  }
})

test('两个开关都能拨，默认值是刻意定的', () => {
  for (const key of ['memoryEnabled', 'memoryCrossSession']) {
    const field = fieldOf(key)
    assert.ok(field !== undefined, `缺字段：${key}`)
    assert.notEqual(field.disabled, true, `${key} 是给用户用的开关，不许标成禁用`)
  }
  // 默认关 / 默认开，是刻意定的：记忆会长期保存它对这个人的判断，该由用户决定开不开。
  assert.equal(fieldOf('memoryEnabled').fallback, false, '「开启记忆」默认关')
  assert.equal(fieldOf('memoryCrossSession').fallback, true, '「允许跨会话读取」默认开')
})

test('读取层：两个开关写什么读什么', () => {
  assert.equal(flag({}, 'memoryEnabled'), false, '「开启记忆」不传默认关')
  assert.equal(flag({ memoryEnabled: true }, 'memoryEnabled'), true, '「开启记忆」要能打开')
  assert.equal(flag({ memoryEnabled: false }, 'memoryEnabled'), false, '也能关掉')
  assert.equal(flag({}, 'memoryCrossSession'), true, '「允许跨会话读取」不传默认开')
  assert.equal(flag({ memoryCrossSession: false }, 'memoryCrossSession'), false, '它能关掉')
})

test('未分组会话的记忆**不需要开关**：工作区未知是合法值', () => {
  // 这一条守的是"删掉那两个开关"背后的那个判断：
  // 记忆的家是会话，工作区只是会话的属性。没有工作区 → `ws` 为空串，
  // 条目照样入库、照样召回，什么都不缺。所以不需要为它单开一个开关。
  //
  // 行为层面的验证在 `recall.test.mjs`（`ws: ''` 的条目照样能被本会话查到）。
  // 这里只钉住"没有额外的配置项"这一点。
  const memoryFields = CONFIG_FIELDS.filter((field) => field.key.startsWith('memory'))
  assert.ok(
    !memoryFields.some((field) => /Ungrouped|ungrouped/.test(field.key)),
    '记忆相关字段里不许再有"未分组"那一档',
  )
})
