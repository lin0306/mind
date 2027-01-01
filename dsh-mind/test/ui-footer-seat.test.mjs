/**
 * 侧栏心念按钮的落位（2026-12-31 用户要求）。
 *
 * DSH 0.4 的 `sidebar.footer.action` 被宿主堆在设置行上方；用户要把按钮放到
 * 最底部账号行右侧。宿主没有给底栏右侧留 slot，只能借稳定的
 * `data-slot="settings.launcher"` 找到父行、挂自己的容器，再用 portal 渲染；
 * 宽展开时才挪，rail 折叠仍回原 slot；卸载/切换时容器要移除。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const client = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')

test('心念按钮：宽展开时 portal 到底栏账号行，窄栏回原 slot', () => {
  assert.match(client, /ctx\.slots\.inject\('sidebar\.footer\.action'/)
  assert.match(client, /data-slot="settings\.launcher"/, '没有找到宿主底栏的稳定 seat 标记')
  assert.match(client, /props\?\.wide !== true/, '没有区分宽展开与 rail')
  assert.match(client, /createPortal\(trigger, seat\)/, '心念按钮没有 portal 到底栏')
  assert.match(client, /data-dsh-mind-footer-seat/, '没有自己的容器标记')
  assert.match(client, /mount\.remove\(\)/, '卸载时没有移除容器')
  assert.match(client, /MutationObserver/, '宿主行晚挂载时没有重新落位')
  assert.match(client, /mount\.style\.order = '2'/, '心念没有排到最后（旁边插件可能占用 order 1）')
  assert.ok(!client.includes('marginInlineStart'), '又给底栏容器加了自动外边距（会把一行拆成左中右）')
})
