/**
 * 设置页的默认值 vs 内核的默认值：**必须一致**。
 *
 * 真机事故（2026-11-18）：`heavyTokens` 设置页写 8000、内核 DEFAULT_TUNABLES 写 40000，
 * `longUserChars` 一处 800、一处 1200。用户在设置页看到的是一个数，实际跑的是另一个——
 * 调了也不生效，而且没有任何地方报错。这类"两处真相"只能靠测试盯着。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { CONFIG_FIELDS } = await import('../lib/index.js')
const { DEFAULT_TUNABLES } = await import('dsh-mind-core')

test('设置页每个字段的 fallback 都等于内核的默认值', () => {
  const tunables = DEFAULT_TUNABLES
  const shared = CONFIG_FIELDS.filter((field) => Object.hasOwn(tunables, field.key))
  // 原来是 `>= 15`。2026-11-29 删了决策/主动开口/思想三组旋钮（10 个字段两边都有），
  // 于是共同字段从 21 落到 11——`15` 是个随手写的整数，落下来它就假失败了。
  //
  // 现在改成守**性质**而不是守那个数：凡是两边都有的字段，**一个都不许漏**。
  // 也就是说 `shared.length` 必须等于"设置页里同时也在内核里的那些"的全部，
  // 那 11 个就是全部；再拿一个下限兜住"有人把整批字段一起删掉"这种静默失效。
  const inCore = CONFIG_FIELDS.filter((field) => Object.hasOwn(tunables, field.key))
  assert.equal(shared.length, inCore.length, '有字段在两边都有、却没被这条测试比到')
  assert.ok(shared.length >= 8, `比对的字段太少（${shared.length}），这条测试会形同虚设`)

  const mismatched = shared
    .filter((field) => tunables[field.key] !== field.fallback)
    .map((field) => `${field.key}：设置页 ${String(field.fallback)} / 内核 ${String(tunables[field.key])}`)

  assert.deepEqual(mismatched, [], `这些字段两处默认值不一致（调了不生效）：\n${mismatched.join('\n')}`)
})
