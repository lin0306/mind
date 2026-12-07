/**
 * 「记忆」这一页的形状（2026-11-28 重排之后）。
 *
 * 这一份测的是**页面结构**，不是数据——数据那一侧 `workspace.test.mjs` 已经在盯。
 * 为什么单独要一条：
 *
 * 2026-11-28 用户原话「记忆界面的内容，重新整理一下，现在还是乱七八糟的」。
 * 当时那一页一共六块，其中两块是**同一批条目**画了两遍——上面是 `longGroups` 的第一组
 * （这一段），下面又一张「本会话日记」（`sessionMemory`，也就是 `entries.filter(当前会话)`）。
 * 一处改、另一处没改，还会漂;而且谁加一张卡都不会发觉"哦这里重复了"。
 *
 * 所以把这一页的**规矩**钉在这里：
 *   1. 记忆只画一次（按会话分组的那个列表），不再另起一张"这一段的"卡；
 *   2. 图表只在「数据」页——「记忆」页放文字，不放饼；
 *   3. 这一段的记忆默认摊开、别处只摊开一组（全收会以为"别处没有"，全开是流水账）。
 *
 * 说明：这是对**客户端源码文本**的断言，不是渲染后的 DOM 断言。
 * 客户端 bundle 在宿主里跑、要 react 与投影现场才能渲染，测试不该去搭那套；
 * 而这里要防的错（重复一块、把饼搬回文字页）在源码里就看得见，文本够用。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(here, '..', 'client', 'src', 'index.ts'), 'utf8')

test('记忆页：这一段的条目只画一次（不再有「本会话日记」那张重复卡）', () => {
  assert.equal(
    source.includes("title: '本会话日记'"),
    false,
    '「本会话日记」和记忆第一组是同一批条目，两个都画 = 同一段出现两遍',
  )
  // 但 sessionMemory 这个字段还在：它是"这一段"的数据源，组头的条数还要用它。
  assert.ok(
    source.includes('sessionMemory'),
    'sessionMemory 不该连字段一起删——这一段的条目还靠它',
  )
})

test('记忆页：不画环图（图表归「数据」页，这一页只放文字）', () => {
  // `Donut` 组件本身已删；这里同时挡住"有人再 import 一个环图回来"。
  assert.equal(/function\s+Donut\s*\(/.test(source), false, 'Donut 组件该没了')
  assert.equal(srcIncludesWord(source, 'Donut'), false, '不该再引用 Donut')
  assert.equal(source.includes('PIE_COLORS'), false, '饼图配色表该没了')
  // 注意：注释里会提"pieRow 删了"，那是**说明**，不算定义。
  // 所以要找的是 `pieRow:` 这种样式定义，别用 `includes('pieRow')` 一棍子打死——
  // 那种写法逼着后人不敢在注释里提旧名字，等于把注释也一起删了。
  assert.equal(/^\s*pieRow\s*:/m.test(source), false, '饼图那套样式该没了')
})

test('记忆页：这一段全展开，别处只展开一组（不收起也不全铺）', () => {
  // defaultOpen 的算法必须同时认这两件事，缺一个就会变成"全收起"或"全铺开"
  assert.ok(
    source.includes("group.scope === 'here'") && source.includes('firstOther'),
    'defaultOpen 要同时看"是不是这一段"和"别处第一组"',
  )
  // 这一段排第一、且永远排第一（宿主那侧排序，`groupBySession`）
  assert.ok(
    source.includes("defaultOpen: group.scope === 'here' || index === firstOther"),
    'defaultOpen 的式子被改了？先说清为什么再改这一条',
  )
})

function srcIncludesWord(text, word) {
  // 按词边界找：注释里提到 `Donut` 是允许的（说明"当初为什么删"），调用它不行
  return new RegExp(`\\b${word}\\s*[({]`).test(text)
}
