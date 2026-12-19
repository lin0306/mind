/**
 * 写了自我介绍（人格文档）之后，「说话习惯」那组兜底不显示（2026-12-20 用户要求）。
 *
 * 用户原话：
 *
 * > 这个说话习惯，一旦有自我介绍了，这个就不显示了
 *
 * 那一组的标题自己就写着「只在没写过自我介绍时用」。文档一旦存在，注入与面板用的
 * 都是文档，这组「说话习惯漂移上限」就不再是现在生效的东西，整组收起。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const client = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')
const config = readFileSync(path.join(ROOT, 'src/config.ts'), 'utf8')

test('设置页：有人格文档时整组跳过「说话习惯」', () => {
  // 判据用快照里的 persona.empty（服务端 doc === null 的结论），不在前端自己数文本。
  assert.match(
    client,
    /const hasPersonaDoc = snapshot !== null && snapshot\.persona !== undefined && snapshot\.persona\.empty === false/,
    '没有从 persona.empty 判「有没有自我介绍」',
  )
  assert.match(
    client,
    /if \(hasPersonaDoc && group\.id === 'fallback'\) return null/,
    '没有把说话习惯那组（fallback）藏掉',
  )
})

test('说话习惯那组在配置里叫 fallback，且声明只用于没写过自我介绍时', () => {
  const group = config.slice(config.indexOf("id: 'fallback'") - 10, config.indexOf("id: 'fallback'") + 260)
  assert.match(group, /title: '说话习惯（只在没写过自我介绍时用）'/, '配置里的组名变了')
  assert.match(group, /keys: \['voiceDrift'\]/, '这组不再是只有 voiceDrift')
})
