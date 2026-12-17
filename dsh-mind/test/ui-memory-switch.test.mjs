/**
 * 记忆关着时，记忆组的其余设置收起（2026-12-16）。
 *
 * ## 用户原话
 *
 * > 记忆关掉之后，记忆这块设置也应该是不显示的
 *
 * 图里「开启记忆」关着，但「允许跨会话读取」「总结间隔」「单次取回上限」
 * 和「清空全部记忆」按钮还摆在下面——关掉记忆之后这些都没有意义了。
 *
 * ## 只收其余项，**不收开关本身**
 *
 * 和总控制那次死锁同一个道理：把「开启记忆」也藏了，用户就再也打不开记忆，
 * 只能改配置文件（总控制那次已经栽过）。所以只留那一行开关 + 一句说明。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')

test('记忆关着时：记忆组里只留「开启记忆」这一行', () => {
  // 判据看 keys 里有没有 memoryEnabled（不写死组名）
  assert.match(source, /holdsMemorySwitch\s*=\s*group\.keys\.includes\('memoryEnabled'\)/, '判据不是看 memoryEnabled')
  // 其余 key 跳过
  assert.match(source, /if \(!memoryOn && key !== 'memoryEnabled'\) continue/, '记忆关着时其余行没有跳过')
})

test('记忆关着时：「清空全部记忆」按钮也收起', () => {
  assert.match(source, /!holdsMemorySwitch \|\| !memoryOn\s*\n?\s*\? null/, 'actions 没跟着收起')
  // 清空后的结果提示同样不该出现
  assert.match(source, /!holdsMemorySwitch \|\| !memoryOn \|\| clearResult === null/, '清空结果提示没跟着收起')
})

test('记忆关着时：组说明换成"其余已收起"（不是原来的介绍）', () => {
  assert.match(source, /记忆关着，其余记忆设置已收起/, '没有关着时的说明')
})

test('开关本身不能被藏掉（关了就打不开了）', () => {
  // 这一条与总控制那条并列：跳过条件是 `key !== 'memoryEnabled'`，
  // 也就是说 memoryEnabled 自己不被跳过。
  const skip = source.match(/if \(!memoryOn && key !== 'memoryEnabled'\) continue/)
  assert.ok(skip, '跳过规则不见了')
  assert.ok(!/if \(!memoryOn\) continue/.test(source), '写成了整组跳过：那会把开关一起藏掉，关了再也打不开')
})

test('设置页文案里不许再有 markdown 星号（记忆组的说明就是这么露出来的）', () => {
  // 2026-12-16 用户截图：`**「开启记忆」默认是关的**` 原样露在设置页上。
  // 那两条在 `config.ts` 的 group note 里，前两份文案检查没扫到 config.ts。
  const config = readFileSync(path.join(ROOT, 'src/config.ts'), 'utf8')
  const leaks = []
  for (const line of config.split('\n')) {
    if (!/\b(note|description|label):/.test(line)) continue
    if (line.includes('**')) leaks.push(line.trim().slice(0, 80))
  }
  assert.deepEqual(leaks, [], `这些设置页文案里的 ** 会原样显示：\n  ${leaks.join('\n  ')}`)
})
