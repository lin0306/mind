/**
 * 「心念」入口从「侧栏一排里的格子 + 中间页」改成「左下角按钮 + 弹窗」（2026-12-21）。
 *
 * 用户原话：
 *
 * > 现在心念是打开一个新的界面，这个效果不是很好，我想改成弹窗的形式
 * > 位置，我想放到左下角，然后以按钮的形式，参考截图
 *
 * 位置走 `sidebar.footer.action`（宿主给的侧栏底部动作位），开关状态归自己；
 * 弹窗挂到 `document.body`（侧栏有 overflow 与层叠上下文，留在里面会被裁/被压）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')

test('入口是侧栏左下角按钮：注册 sidebar.footer.action，不再占 panellist + main', () => {
  assert.match(source, /ctx\.slots\.inject\('sidebar\.footer\.action'/, '没有注册侧栏底部按钮')
  assert.match(source, /\{ name: 'sidebar\.footer\.action', id: PANEL_ID, inject: \(\) => \(\{ ctx \}\) \}/, '按钮的注册定义不对')
  assert.ok(!/ctx\.slots\.inject\('sidebar\.panellist'/.test(source), '还在占侧栏那一排')
  assert.ok(!/ctx\.slots\.inject\('main'/.test(source), '还在注册中间页')
})

test('按钮是 36×36 的小图标按钮，图标用 MindIcon', () => {
  assert.match(source, /width: '36px',\s*height: '36px'/, '按钮不是 36×36')
  assert.match(source, /title: '心念',\s*'aria-label': '心念',\s*'aria-haspopup': 'dialog',\s*'aria-expanded': open/, '按钮的无障碍属性不全')
  assert.match(source, /h\(MindIcon, \{ key: 'icon', size: 16, active: open \}\)/, '按钮没有用 MindIcon（打开时要点亮）')
  assert.match(source, /onMouseEnter: \(\) => setHover\(true\)/, '按钮没有悬停态')
})

test('弹窗：portal 到 body、有遮罩、Esc 关、带 dialog 语义', () => {
  assert.match(source, /createPortal\(dialog, document\.body\)/, '弹窗没有挂到 document.body')
  assert.match(source, /role: 'dialog', 'aria-modal': 'true', 'aria-label': '心念'/, '弹窗缺少 dialog 语义')
  assert.match(source, /style: S\.modalMask,\s*'aria-hidden': 'true', onClick: \(\) => setOpen\(false\)/, '遮罩点了不关')
  assert.match(source, /if \(event\.key === 'Escape'\) setOpen\(false\)/, '按 Esc 不关')
  assert.match(source, /closeButton\?\.focus\?\.\(\)/, '打开时没有把焦点交给关闭按钮')
})

test('弹窗里面还是原来那个 MindPage（内容没变）', () => {
  assert.match(source, /h\('div', \{ key: 'body', style: S\.modalBody \}, h\(MindPage, \{ key: 'page', ctx \}\)\)/, '弹窗里没有挂 MindPage')
})

test('客户端不 require react-dom 以外的新模块（react-dom 已声明并兜底）', () => {
  assert.match(source, /require\('react-dom'\) as \{ createPortal\?: \(node: unknown, container: Element\) => unknown \}/, '没有声明 react-dom 的 require')
  assert.match(source, /const overlay =\s*typeof createPortal === 'function' && typeof document !== 'undefined' \? createPortal\(dialog, document\.body\) : dialog/, 'createPortal 没有兜底')
})
