/**
 * 人格文档（`PersonaDoc`）的契约测试。
 *
 * 这一组守的是 2026-12-01 那次换血的四条硬约束。每一条都对应一个**真实会坏的路径**，
 * 不是"补个覆盖率"：
 *
 *  1. 换行必须保住 —— 旧 `applyNote` 里 `.replace(/\s+/g,' ')` 会把整份文档压成一行
 *  2. `source: 'user'` 时模型改不动 —— 否则用户调好的人格会被它一句自述冲掉
 *  3. 老的 `persona.selfPortrait` 能搬过来 —— 否则升级之后人格凭空消失
 *  4. 更老的 `thought.selfPortrait` 也能搬 —— 那是 2026-11-29 之前的家
 *
 * 第 3、4 条看着像"兼容包袱"，但它们守的是同一件事：**用户的文本不许因为换字段而消失**。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_TUNABLES as T } from '../lib/config.js'
import { applyNote, documentSourceOf } from '../lib/persona.js'
import { emptyPersona, normalizeDocText, normalizePersonaDoc, normalizeState } from '../lib/state.js'

const DOC = ['## 我怎么说话', '- 开口就说结论。', '- 不说"希望对你有帮助"。'].join('\n')

test('换行必须保住：多行文档不许被压平成一行', () => {
  const at = 1_000_000
  const next = applyNote(emptyPersona(at), { persona: DOC }, at + 1, T)

  assert.equal(next.document?.text, DOC, '正文原样保存')
  assert.ok(next.document?.text.includes('\n'), '换行是结构，压平之后面板和注入都读不出小节')
  // 反过来把旧行为钉死：一旦有人把 `.replace(/\s+/g,' ')` 加回来，这条会挂
  assert.notEqual(next.document?.text, DOC.replace(/\s+/g, ' '), '不许退回压平的老写法')
})

test('连续空行归一成一个（防模型排版浪费预算），但段落之间的空行留着', () => {
  const messy = '## 甲\n\n\n\n- 一\n\n- 二\n'
  assert.equal(normalizeDocText(messy), '## 甲\n\n- 一\n\n- 二')
})

test('它自己写的文档：source 是 self，模型可以再改', () => {
  const at = 1_000_000
  const first = applyNote(emptyPersona(at), { persona: DOC }, at + 1, T)
  assert.equal(first.document?.source, 'self')
  assert.equal(documentSourceOf(first), 'self')

  const second = applyNote(first, { persona: '## 我怎么说话\n- 换了。' }, at + 2, T)
  assert.equal(second.document?.text, '## 我怎么说话\n- 换了。', 'source=self 时可以被改写')
})

test('用户定过的人格，**模型照样能改**（2026-12-02 取消了那道闸门）', () => {
  // 原来的断言是「用户定的文档：模型改不动（这是唯一能拦住它的地方）」——
  // **那个断言错在哪**：用户的原话是「人格用户初始化，然后后续大模型自己调整，
  // 而不是只能用户自己调整」。冻住人格不叫保护，那它就只是一份配置文件。
  //
  // 现在：谁最后改的，source 就是谁。user 只用来在面板上标明"这份现在归谁"。
  const at = 1_000_000
  const mine = applyNote(emptyPersona(at), { persona: DOC }, at + 1, T)
  const userDoc = { ...mine, document: { text: '## 用户写的\n- 就按这个来。', at: at + 2, source: 'user', evidence: [] } }

  assert.equal(documentSourceOf(userDoc), 'user', '用户改过的标 user')

  const tried = applyNote(userDoc, { persona: '## 我怎么说话\n- 我自己改成这个。' }, at + 3, T)
  assert.equal(tried.document?.text, '## 我怎么说话\n- 我自己改成这个。', '模型能改——人格是它自己的')
  assert.equal(tried.document?.source, 'self', '改完来源就变成它自己写的')
  assert.equal(tried.document?.at, at + 3, '时间也要更新（adoptPersona 靠它判重）')

  // 内核那条腿一直不受影响
  const withKernel = applyNote(userDoc, { kernel: { name: '小希', why: '想清楚了' } }, at + 4, T)
  assert.equal(withKernel.kernel.name, '小希', '内核走另一条路')
})

test('规范化：正文空 / 时间不合法 → 当成"没写过"', () => {
  assert.equal(normalizePersonaDoc(null), null)
  assert.equal(normalizePersonaDoc({}), null)
  assert.equal(normalizePersonaDoc({ text: '   ', at: 1 }), null)
  assert.equal(normalizePersonaDoc({ text: '有内容', at: 0 }), null, '时间不是正数算没写过')
  const ok = normalizePersonaDoc({ text: '有内容', at: 5 })
  assert.equal(ok?.source, 'self', '缺 source 时算 self——老档案里那份确实是它自己写的')
  assert.deepEqual(ok?.evidence, [])
})

test('evidence 只收字符串、有上限（它是"凭什么这样"的凭据，不许灌垃圾）', () => {
  const ids = Array.from({ length: 100 }, (_, i) => `m${i}`)
  const doc = normalizePersonaDoc({ text: '有内容', at: 5, source: 'generated', evidence: [...ids, 42, '', null] })
  assert.equal(doc?.source, 'generated')
  assert.ok((doc?.evidence.length ?? 0) <= 60, '上限 60 条')
  assert.ok((doc?.evidence ?? []).every((id) => typeof id === 'string' && id !== ''), '非字符串与非空值都被滤掉')
})

test('老档案搬家：persona.selfPortrait → persona.document', () => {
  const legacy = {
    persona: {
      selfPortrait: { text: '我是个较真的人。', at: 1_700_000_000_000 },
      voice: {},
      relation: {},
      kernel: {},
      kernelHistory: [],
    },
  }
  const state = normalizeState(legacy, T, 1_700_000_000_000)
  assert.equal(state.persona.document?.text, '我是个较真的人。')
  assert.equal(state.persona.document?.source, 'self')
})

test('更老的档案搬家：thought.selfPortrait → persona.document', () => {
  const veryLegacy = {
    persona: { voice: {}, relation: {}, kernel: {}, kernelHistory: [] },
    thought: { selfPortrait: { text: '更早的那份。', at: 1_700_000_000_000 } },
  }
  const state = normalizeState(veryLegacy, T, 1_700_000_000_000)
  assert.equal(state.persona.document?.text, '更早的那份。', '2026-11-29 之前的家也要搬')
})

test('两个位置都有时以新为准（重放不许用旧文本盖掉它后来改的话）', () => {
  const both = {
    persona: {
      document: { text: '新的这份。', at: 1_700_000_000_500 },
      selfPortrait: { text: '旧的那份。', at: 1_700_000_000_000 },
      voice: {},
      relation: {},
      kernel: {},
      kernelHistory: [],
    },
  }
  const state = normalizeState(both, T, 1_700_000_000_500)
  assert.equal(state.persona.document?.text, '新的这份。')
})
