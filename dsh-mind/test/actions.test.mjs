/**
 * 动作日志的落盘：`global/actions.jsonl`。
 *
 * 跟其它几层最大的不同：**它是纯追加**。别的层用"顺序快照 + 读最后一行"来实现可修订，
 * 那是因为它们记的是**当前认知**（会变）；动作日志记的是**事实**（不会变）。
 *
 * 这一组守四件事：
 *   1. 只追加，不去重写旧内容——重放同一个事件不能写两遍；
 *   2. 读回来按时间升序，坏行跳过（一行读不动不该毁掉整份日志）；
 *   3. 空数组不创建文件（省得每次落盘都在磁盘上留一个空文件）；
 *   4. 写不进去不抛错（动作日志丢了不如对话丢了严重）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { makeAction } from '../../mind-core/lib/index.js'
import { actionsFile, appendActions, loadActions } from '../lib/index.js'

const FULL = {
  what: '改了 render.ts',
  why: '数值模型读不懂',
  verify: 'node --test 246 通过',
  impact: '要重启宿主',
}

function record(over, at) {
  const made = makeAction({ ...FULL, ...over }, at)
  assert.ok(made !== null, '测试样本自己必须四要素齐全')
  return made
}

test('动作日志：追加后读得回来，内容一字不差', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mind-actions-'))
  try {
    const one = record({ what: '改了 A' }, 1000)
    const two = record({ what: '改了 B' }, 2000)
    assert.equal(appendActions(dir, [one, two]), 2)

    const back = loadActions(dir)
    assert.equal(back.length, 2)
    assert.equal(back[0].what, '改了 A')
    assert.equal(back[0].why, FULL.why, '四要素都要原样落盘，不能只留 what')
    assert.equal(back[1].what, '改了 B')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('动作日志：同一个 id 写两次只有一份（落盘会被去抖地调很多次）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mind-actions-dup-'))
  try {
    const one = record({ what: '改了 A' }, 1000)
    assert.equal(appendActions(dir, [one]), 1)
    assert.equal(appendActions(dir, [one]), 0, '第二次不该再写')
    assert.equal(loadActions(dir).length, 1)
    // 文件里也只能有一行：不是"写了再删"，而是根本没写
    const lines = readFileSync(actionsFile(dir), 'utf8').trim().split('\n')
    assert.equal(lines.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('动作日志：只追加不重写——已有内容必须原样还在', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mind-actions-append-'))
  try {
    const one = record({ what: '第一件' }, 1000)
    appendActions(dir, [one])
    const before = readFileSync(actionsFile(dir), 'utf8')

    const two = record({ what: '第二件' }, 2000)
    appendActions(dir, [two])
    const after = readFileSync(actionsFile(dir), 'utf8')

    assert.ok(after.startsWith(before), '旧内容要原样保留在文件开头（纯追加）')
    assert.equal(loadActions(dir).length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('动作日志：空数组不创建文件', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mind-actions-empty-'))
  try {
    assert.equal(appendActions(dir, []), 0)
    assert.equal(existsSync(actionsFile(dir)), false, '没有动作就别留一个空文件')
    assert.deepEqual(loadActions(dir), [], '读不存在的文件要返回空数组，不抛错')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('动作日志：坏行跳过，不毁掉整份日志', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mind-actions-bad-'))
  try {
    const good = record({ what: '好的那条' }, 1000)
    appendActions(dir, [good])
    // 手动塞一行坏的（模拟被外部改坏 / 写到一半断电）
    const { appendFileSync } = await_import_fs()
    appendFileSync(actionsFile(dir), '这不是 JSON\n{"id":"act-x"}\n')

    const back = loadActions(dir)
    assert.equal(back.length, 1, '坏行与缺字段的都要跳过')
    assert.equal(back[0].what, '好的那条')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** 顶部静态 import 一份 fs 的 appendFileSync（测试里只在这一处用）。 */
function await_import_fs() {
  return { appendFileSync: fsAppendFileSync }
}

import { appendFileSync as fsAppendFileSync } from 'node:fs'

test('动作日志：读回来按时间升序（面板与工具都按时间讲）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mind-actions-order-'))
  try {
    const late = record({ what: '后发生的' }, 3000)
    const early = record({ what: '先发生的' }, 1000)
    appendActions(dir, [late])
    appendActions(dir, [early])
    assert.deepEqual(
      loadActions(dir).map((item) => item.what),
      ['先发生的', '后发生的'],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})