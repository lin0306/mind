/**
 * 内核包名钉死（2026-12-21 用户纠正）。
 *
 * 用户原话：
 *
 * > mind-core 的包名就是 mind-core，而不是 dsh-mind-core，core 管逻辑，
 * > dsh-mind 管怎么接入到 dsh，界面怎么展示，数据存在什么地方，
 * > 因为我想做的不仅仅是接入到 dsh，我还想接入到其他的 agent 里面去
 *
 * 所以 namespace 不再带 `dsh-` 前缀：core 是独立于宿主的逻辑层，dsh-mind 才是 DSH 接入层。
 * 这条防的是"手滑改回去"或某次重构把旧名又带回 import。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))

test('内核的包名是 mind-core，不再带 dsh- 前缀', () => {
  const core = readJson(path.join(ROOT, '../mind-core/package.json'))
  assert.equal(core.name, 'mind-core', 'mind-core/package.json 的 name 被改回旧名了')
})

test('dsh-mind 用 workspace 协议依赖 mind-core', () => {
  const pkg = readJson(path.join(ROOT, 'package.json'))
  assert.ok(
    String(pkg.devDependencies?.['mind-core'] ?? '').startsWith('workspace:'),
    'devDependencies 里的 mind-core 丢了 / 不再是 workspace 协议',
  )
  assert.equal(pkg.devDependencies?.['dsh-mind-core'], undefined, '又出现了旧的 dsh-mind-core 依赖')
})

test('源码里不许再 from 旧的 dsh-mind-core', () => {
  const files = readdirSync(path.join(ROOT, 'src')).filter((name) => name.endsWith('.ts'))
  const bad = []
  for (const name of files) {
    const text = readFileSync(path.join(ROOT, 'src', name), 'utf8')
    if (/from\s+['"]dsh-mind-core['"]/.test(text)) bad.push(name)
  }
  assert.deepEqual(bad, [], `这些文件还在 import 旧的 dsh-mind-core：${bad.join(', ')}`)
})
