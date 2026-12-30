/**
 * 说话习惯在 2026-12-28 后**始终独立注入**，不再被自我介绍顶掉。
 *
 * 旧断言守的是 2026-12-20 的行为："有自我介绍就整组隐藏说话习惯"。
 * 那个行为让说话习惯在真机上只剩展示、提示词里完全没它（用户 2026-12-28 点名）。
 * 现在两组各自存在，说话习惯那组不能再隐藏。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const client = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')
const config = readFileSync(path.join(ROOT, 'src/config.ts'), 'utf8')

test('设置页：说话习惯那组不再因为写了自我介绍而隐藏', () => {
  // 旧判据（`hasPersonaDoc` + 整组 return null）已经删掉；不能再回来。
  assert.ok(!client.includes('hasPersonaDoc'), '又把说话习惯那组按"有没有自我介绍"藏了')
  assert.ok(!/group\.id === 'fallback'\) return null/.test(client), 'fallback 组又被条件隐藏了')
})

test('说话习惯那组在配置里叫 fallback，且声明只用于没写过自我介绍时', () => {
  const group = config.slice(config.indexOf("id: 'fallback'") - 10, config.indexOf("id: 'fallback'") + 260)
  assert.match(group, /title: '说话习惯'/, '配置里的组名变了')
  assert.match(group, /keys: \['voiceDrift'\]/, '这组不再是只有 voiceDrift')
})
