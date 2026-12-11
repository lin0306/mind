/**
 * 写盘的加载动画必须画在**控件自己身上**（2026-12-11）。
 *
 * ## 用户两次指出的位置错
 *
 * > 开关的加载动画，按照标准的写法，不是滑块上显示吗，你这怎么显示到左侧了
 * > 输入框的修改应该是显示输入框内部的右侧
 *
 * ## 原来的错
 *
 * `Spinner` 被当成 `setCtrl` 的一个**兄弟节点**排在控件前面：
 *
 * ```js
 * h('div', { style: S.setCtrl }, hint, pending ? h(Spinner) : null, control)
 * ```
 *
 * 于是"保存中"的转圈出现在控件**左边**，而且一出转圈整个控件就往右挤一下。
 *
 * ## 标准做法（两个控件各有一套）
 *
 * | 控件 | 加载动画在哪 | 为什么 |
 * |---|---|---|
 * | 开关 | **滑块里**（圆点变转圈） | 开关本身没有"文字区"，能承载反馈的只有那个滑块；换成一个悬浮在旁边的圈是多余的第二个指示器 |
 * | 输入框 | **框内右侧** | 用户正盯着那个框，反馈要在框里；放外面就离开了视线中心 |
 *
 * ## 这份测试盯什么
 *
 * 它只能盯"代码结构"（是不是把 Spinner 放在控件里、有没有加右内边距），
 * 盯不了肉眼观感。但**结构错正是那两次的根因**——位置对不对，先看它挂在哪。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')

test('开关的转圈在滑块里，不在控件左边', () => {
  // 找 `setToggleSpin` 那一处：它是"滑块变转圈"的样式，必须和 `setToggleKnob` 一起用。
  assert.match(
    source,
    /S\.setToggleKnob[^)]*S\.setToggleSpin|S\.setToggleSpin|setToggleKnob,\s*on\s*\?\s*S\.setToggleKnobOn/,
    '滑块变转圈的写法不见了',
  )
  // 关键点：转圈带 `tone: 'onKnob'`——那是"画在滑块里"的标志。
  assert.match(source, /h\(Spinner,\s*\{\s*size:\s*14,\s*tone:\s*'onKnob'\s*\}\)/, '开关里的转圈没标 onKnob')
})

test('输入框的转圈在框内右侧：有内边距，且不再并排挂在控件外面', () => {
  // 右内边距：文字不钻到转圈底下
  assert.match(source, /setInputWithSpin:\s*\{\s*paddingRight:/, '输入框没有给转圈留右内边距')
  // 转圈绝对定位在右侧
  assert.match(source, /right:\s*'10px'/, '转圈没定位在框内右侧')
  // 旧的写法（转圈当兄弟节点排在控件前）不许回来
  assert.ok(
    !/S\.setCtrl\s*\}\s*,\s*hint\s*,\s*pending\s*\?/.test(source),
    '转圈又跑到控件左边了：它是并列在 `setCtrl` 里的兄弟节点',
  )
})

test('转圈的尺寸与旋转中心跟着 size 走，不是写死的 12', () => {
  // 写死的话，`size: 14` 传进去会被裁掉一角（viewBox 还是 12）。
  assert.match(source, /viewBox:\s*`0 0 \$\{size\} \$\{size\}`/, 'viewBox 没跟着 size 走')
  assert.match(source, /from:\s*`0 \$\{center\} \$\{center\}`/, '旋转中心没跟着 size 走')
})
