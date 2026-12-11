/**
 * 总控制关掉之后，**必须还能打开它**（2026-12-11 真机死锁）。
 *
 * ## 用户撞上的事
 *
 * > 我把总开关关了，怎么就打不开了
 *
 * 原因：关掉总控制时客户端把**所有组**都不渲染了——
 *
 * ```js
 * ...(masterOn ? groups : [])
 * ```
 *
 * 而「总控制」那个开关本身就在 `master` 组里。于是关掉它之后，
 * 开关自己也从页面上消失，再没有任何入口能把它打开。
 * **只能去改配置文件才救得回来**，而那是用户最不该被迫做的事。
 *
 * ## 现在的要求
 *
 * 装总控制开关的那一组**永远渲染**，其余组关掉时收起。
 * 判据是"组里有 `enabled` 这个 key"，不是写死组名——
 * 哪天 `enabled` 换到别的组，这里不用跟着改。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')

test('总控制那一组永远渲染，不进 masterOn 的判断', () => {
  // 旧的写法必须已经删掉：它把 `groups` 整个包在条件里。
  //
  // 这里查源码时先去掉注释——注释里解释"旧写法长什么样"是应该的，
  // 但不去掉的话那条说明自己就会被当成违规代码（第一次跑就栽在这儿）。
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.ok(
    !/\.\.\.\(masterOn\s*\?\s*groups\s*:\s*\[\]\)/.test(code),
    '又用 `...(masterOn ? groups : [])` 了：那会把总控制开关一起藏掉，关了就打不开',
  )
  // 新的写法：把"装总控制的那一组"与"其余"分开。
  assert.match(code, /masterIndexes/, '缺 masterIndexes（标记哪些组装总控制）')
  assert.match(code, /alwaysShown\s*=\s*groups\.filter/, '缺 alwaysShown（永远渲染的那组）')
  assert.match(code, /behindMaster\s*=\s*groups\.filter/, '缺 behindMaster（关掉时收起的那批）')
})

test('判据是"组里有 enabled"，不是写死组名', () => {
  // 写死 `group.id === 'master'` 的话，`enabled` 一换组就静默失效——
  // 那种错只在"关了打不开"那一刻才暴露，而那时用户已经进不去了。
  assert.match(source, /keys\.includes\('enabled'\)/, '没按 keys 判')
  assert.ok(!/group\.id\s*===\s*'master'/.test(source), '别再写死组名 master')
})

test('配置里确实有那一组装着 enabled（前置事实）', async () => {
  // 上一条测的是客户端怎么判；这一条确认宿主那边真的给了这样一组。
  // 两处都成立，死锁才算真的修掉。
  const { CONFIG_GROUPS } = await import('../lib/index.js')
  const holder = CONFIG_GROUPS.filter((group) => group.keys.includes('enabled'))
  assert.equal(holder.length, 1, '有且只有一组装 enabled，否则"永远渲染"会有歧义')
  assert.equal(holder[0].id, 'master')
})

test('总控制关着时，「重置」和人格文档也一起收起', () => {
  // 用户原话：
  //
  // > 而且总开关关了，重置也就不需要显示了
  //
  // 关掉之后这一页只剩"那个开关 + 一句说明"，底部再杵一个红色「重置」
  // 既没有对应的内容可重置，又破了"收起"的干净。
  //
  // 更要紧的是它危险：整页只剩两样东西的时候一个红按钮很突出，
  // 而它按下去是把所有配置抹回出厂值。
  const tail = source.slice(source.lastIndexOf('return h(\n    \'div\','))
  assert.match(tail, /masterOn\s*\?\s*footer\s*:\s*null/, '「重置」没跟着总控制收起')
  assert.match(
    tail,
    /\.\.\.\(masterOn\s*\?\s*\[h\(PersonaBlock/,
    '人格文档没跟着总控制收起（关了还摆着它，等于说关掉没关掉）',
  )
  // 但**开关那一组**必须还在——那是唯一的出口。
  assert.match(tail, /\.\.\.alwaysShown/, '开关那一组被一起收掉了：关了就打不开')
})
