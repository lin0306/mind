/**
 * 自我介绍与四类说明的契约测试（2026-12-28 重做）。
 *
 * 旧版这一组守的是 `PersonaDoc`（一份六小节自由文档）的换行、来源和迁移。
 * 那套结构已经按用户要求拆掉：身份 → 固定字段；性格/说话/脾气/喜好 → 四类说明。
 * 仍然要守的是同一件事：**用户写过的文本不许因为换结构而消失或变味**。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_TUNABLES as T } from '../lib/config.js'
import { applyNote } from '../lib/persona.js'
import { emptyPersona, normalizeSelfIntro, normalizeState } from '../lib/state.js'

const AT = 1_700_000_000_000

function personaWithNotes(selfIntro, categoryNotes) {
  const base = emptyPersona(AT)
  return { ...base, selfIntro, categoryNotes }
}

test('改自我介绍：固定字段合并，来源标 self', () => {
  const next = applyNote(
    emptyPersona(AT),
    { persona: { name: '小希', identity: '同伴', relationship: '合作者' } },
    AT + 1,
    T,
  )
  assert.equal(next.selfIntro?.name, '小希')
  assert.equal(next.selfIntro?.identity, '同伴')
  assert.equal(next.selfIntro?.relationship, '合作者')
  assert.equal(next.selfIntro?.origin, '', '没传的字段留空，不从别处编')
  assert.equal(next.selfIntro?.source, 'self')
  assert.equal(next.profileAt, AT + 1, '自我介绍与四类说明共用同一个更新时间')
})

test('改四类说明：各进各的类，不串栏', () => {
  const next = applyNote(
    emptyPersona(AT),
    {
      persona: {
        notes: {
          emotion: '被一直催会烦。',
          mood: '这一阵偏稳。',
          character: '先确认再动手。',
          voice: '说话不绕弯。',
        },
      },
    },
    AT + 1,
    T,
  )
  assert.deepEqual(next.categoryNotes, {
    emotion: '被一直催会烦。',
    mood: '这一阵偏稳。',
    character: '先确认再动手。',
    voice: '说话不绕弯。',
  })
})

test('旧 inner_note 字符串还能迁移：六小节分别归到四类和身份字段', () => {
  const legacy = [
    '我叫小希，是他的同伴，也是合作者。',
    '',
    '## 我怎么想事',
    '- 先确认需求再动手。',
    '## 我怎么说话',
    '- 开口直接进事。',
    '## 我不用这些词',
    '- "希望对你有帮助"',
    '## 我的脾气',
    '- 被一直催会烦。',
    '## 我喜欢什么',
    '- 把事说清楚。',
  ].join('\n')
  const next = applyNote(emptyPersona(AT), { persona: legacy }, AT + 1, T)
  assert.equal(next.selfIntro?.name, '小希')
  assert.equal(next.selfIntro?.relationship, '同伴、合作者')
  assert.match(next.categoryNotes.character, /先确认需求/)
  assert.match(next.categoryNotes.character, /把事说清楚/)
  assert.match(next.categoryNotes.voice, /开口直接进事/)
  assert.match(next.categoryNotes.voice, /希望对你有帮助/)
  assert.match(next.categoryNotes.emotion, /被一直催会烦/)
})

test('旧档案迁移：persona.document → 自我介绍 + 四类说明，不再保留 document', () => {
  const legacy = {
    persona: {
      document: {
        text: [
          '我叫小希，是他的同伴，也算合作者。',
          '说话偏可爱一点，但可爱不妨碍把话说到位。',
          '较真，不是点头机器，做错了会顶回去。',
        ].join(''),
        at: AT,
        source: 'user',
        evidence: ['m1'],
      },
      voice: {},
      relation: {},
      kernel: {},
      kernelHistory: [],
    },
  }
  const state = normalizeState(legacy, T, AT)
  assert.equal(state.persona.selfIntro?.name, '小希')
  assert.equal(state.persona.selfIntro?.relationship, '同伴、合作者')
  assert.match(state.persona.categoryNotes.voice, /说话偏可爱/)
  assert.match(state.persona.categoryNotes.character, /较真/)
  assert.equal(state.persona.document, undefined, '旧字段不再留在活状态里')
  assert.equal(state.persona.selfIntro?.source, 'user', '原来是谁写的要如实带过来')
  assert.deepEqual(state.persona.selfIntro?.evidence, ['m1'])
})

test('更老的 thought.selfPortrait 也能搬进自我介绍', () => {
  const state = normalizeState(
    {
      persona: { voice: {}, relation: {}, kernel: {}, kernelHistory: [] },
      thought: { selfPortrait: { text: '我叫小希。', at: AT } },
    },
    T,
    AT,
  )
  assert.equal(state.persona.selfIntro?.name, '小希')
})

test('只有旧 kernel.name 时，名字迁进自我介绍（不能凭空丢掉）', () => {
  const state = normalizeState(
    { persona: { voice: {}, relation: {}, kernel: { name: '小希' }, kernelHistory: [] } },
    T,
    AT,
  )
  assert.equal(state.persona.selfIntro?.name, '小希')
  assert.equal(state.persona.selfIntro?.source, 'user')
})

test('自我介绍规范化：字段空 / 时间不合法就当作没写过；source 缺省 self', () => {
  assert.equal(normalizeSelfIntro(null, AT), null)
  assert.equal(normalizeSelfIntro({}, AT), null)
  assert.equal(normalizeSelfIntro({ name: '   ' }, AT), null)
  const ok = normalizeSelfIntro({ name: ' 小希 ', identity: '同伴' }, AT)
  assert.equal(ok?.name, '小希')
  assert.equal(ok?.identity, '同伴')
  assert.equal(ok?.source, 'self')
})

test('新字段优先：已经写过 selfIntro 时，不再用旧 document 盖掉它', () => {
  const state = normalizeState(
    {
      persona: {
        voice: {},
        relation: {},
        kernel: {},
        kernelHistory: [],
        selfIntro: { name: '新名字', at: AT + 1 },
        document: { text: '我叫旧名字。', at: AT },
      },
    },
    T,
    AT + 1,
  )
  assert.equal(state.persona.selfIntro?.name, '新名字')
})
