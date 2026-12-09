import assert from 'node:assert/strict'
import test from 'node:test'

const core = await import('../lib/index.js')
const {
  FRESHNESS_PREFIX,
  freshnessOf,
  speakEntry,
  describeEntry,
} = core

const DAY = 86_400_000
const NOW = 1_700_000_000_000

/** 造一条记忆。`ageDays` 是"最后一次被翻到距今多少天"。 */
function entry(ageDays, extra = {}) {
  const lastAt = NOW - ageDays * DAY
  return {
    id: 'e1',
    kind: 'fact',
    text: '这个项目用 pnpm',
    importance: 0.6,
    hits: 2,
    createdAt: lastAt,
    lastAt,
    because: '用户说的',
    sessionId: 's1',
    origin: 'self',
    ...extra,
  }
}

/* ───────────────── 记忆淡忘（参考 dsh-agent-soul） ───────────────── */

test('新鲜度三档：7 天以内是新，60 天以内是模糊，再往上是旧', () => {
  assert.equal(freshnessOf(entry(1), NOW), 'fresh')
  assert.equal(freshnessOf(entry(7), NOW), 'fresh', '第 7 天还算新（含边界）')
  assert.equal(freshnessOf(entry(8), NOW), 'hazy')
  assert.equal(freshnessOf(entry(60), NOW), 'hazy', '第 60 天还算模糊（含边界）')
  assert.equal(freshnessOf(entry(61), NOW), 'old')
})

test('口径用 lastAt：昨天刚被确认过的旧事，就是新的', () => {
  // 三年前写的，但昨天刚被翻到并确认
  const revived = entry(1, { createdAt: NOW - 1000 * DAY })
  assert.equal(freshnessOf(revived, NOW), 'fresh', '旧事被重新确认过，就不该再标"记不清"')
})

test('新记忆不加前缀，旧的加', () => {
  assert.equal(FRESHNESS_PREFIX.fresh, '', '新的就正常说，不加任何前缀')
  assert.match(FRESHNESS_PREFIX.hazy, /记不太清/)
  assert.match(FRESHNESS_PREFIX.old, /很早/)
})

test('speakEntry：把不确定说出来，而不是把正文改短', () => {
  const old = entry(100)
  const said = speakEntry(old, NOW)
  assert.ok(said.endsWith(old.text), '正文一个字不改——数据不动，只改念出来的措辞')
  assert.notEqual(said, old.text, '旧的必须带上前缀')
  assert.equal(speakEntry(entry(1), NOW), '这个项目用 pnpm', '新的原样')
})

test('数据一个字不动：speakEntry 不返回新对象，只返回一句话', () => {
  const e = entry(100)
  const before = JSON.stringify(e)
  speakEntry(e, NOW)
  assert.equal(JSON.stringify(e), before, 'speakEntry 不许改传入的条目')
})

test('describeEntry（给人看的那份）与 speakEntry 口径一致', () => {
  // 模型 recall 时看到的和用户在 /mind remember 看到的是同一句话。
  // 各写一份必然分叉，而分叉的样子是"它说的和我看到的不一样"。
  const old = entry(100)
  assert.ok(describeEntry(old, 1, NOW).includes(speakEntry(old, NOW)), '两份输出必须含同一句正文')
})

/* ───────────────── 人格回声（参考 dsh-agent-soul） ───────────────── */

const { personaEchoLine, PERSONA_SECTIONS } = core

function docWith(text) {
  return { text, at: NOW, source: 'self', evidence: [] }
}

test('人格回声：从「我怎么说话」抽第一条原句', () => {
  const doc = docWith(
    [
      '## 我怎么想事',
      '- 先确认需求再动手。',
      '',
      '## 我怎么说话',
      '- 开口直接进事。"行"、"这个不行"都是我的开头。',
      '- 不说"希望对你有帮助"。',
    ].join('\n'),
  )
  const echo = personaEchoLine(doc)
  assert.ok(echo !== null)
  assert.ok(echo.includes('开口直接进事'), '要取「我怎么说话」的第一条，不是「我怎么想事」')
  assert.ok(!echo.includes('先确认需求'), '不许串到别的小节')
})

test('人格回声：只给一句，长句截断（注入里不该出现长段）', () => {
  const long = '这一条特别长，' + '啰嗦'.repeat(40) + '。'
  const echo = personaEchoLine(docWith(['## 我怎么说话', `- ${long}`].join('\n')))
  assert.ok(echo !== null)
  assert.ok(echo.length <= 42, `回声要短，实际 ${echo.length} 字`)
})

test('人格回声：抽不到就返回 null（不是空串、不编一句）', () => {
  assert.equal(personaEchoLine(null), null, '没有文档')
  assert.equal(personaEchoLine(docWith('')), null, '空文档')
  assert.equal(personaEchoLine(docWith('   \n  ')), null, '只有空白')
  // 那一节存在但空的，且后面没有可用正文 → 抽不到
  assert.equal(personaEchoLine(docWith('## 我怎么说话\n\n## 我的脾气\n- 别催。')), null)
})

test('人格回声：**纯文本大段**也要能抽（2026-12-06 真机抓到的漏）', () => {
  // 用户当前那份人格是一大段手写文本，没有任何 `##` 小节。
  // 旧实现只认六小节结构，于是回声一次都没出现过，而且没有任何报错。
  // 六小节是 `/mind init` 生成的格式，手写的是另一回事——两种都得支持。
  const plain = docWith(
    '我叫小希，是他的同伴，也算合作者——他做什么我都得跟着一起较真，不是点头机器。他哪里做错了我会直接顶回去。',
  )
  const echo = personaEchoLine(plain)
  assert.ok(echo !== null, '纯文本文档必须也能抽出回声')
  assert.ok(echo.startsWith('我叫小希'), '取正文第一句')
  assert.ok(echo.length <= 42, `回声要短，实际 ${echo.length} 字`)
  // 第一句在第一个句号结束
  assert.ok(echo.endsWith('。'), '截在句号上，不是半句')
})

test('人格回声：小节名从 PERSONA_SECTIONS 取，不写死字符串', () => {
  // 写死会在改小节名时静默失效——回声永远抽不到，而没有任何报错。
  const voice = PERSONA_SECTIONS.find((s) => s.key === 'voice')
  assert.ok(voice !== undefined)
  const echo = personaEchoLine(docWith([`## ${voice.title}`, '- 短句。'].join('\n')))
  assert.equal(echo, '短句。')
})

/* ───────────────── 实况段里的回声 ───────────────── */

const { renderRealtimeSection, emptyState } = core
const { DEFAULT_TUNABLES } = await import('../lib/config.js')

test('实况段：给了回声就单独成句，不跟档位挤在一起', () => {
  const state = emptyState(NOW, DEFAULT_TUNABLES)
  const withEcho = renderRealtimeSection(state, NOW, undefined, '开口直接进事。')
  const without = renderRealtimeSection(state, NOW)
  assert.ok(withEcho.includes('还是那个我：开口直接进事。'), '回声要单独有一句引导语')
  assert.notEqual(withEcho, without)
})

test('实况段：回声为空/null 时整句不出现（不补占位）', () => {
  const state = emptyState(NOW, DEFAULT_TUNABLES)
  const base = renderRealtimeSection(state, NOW)
  assert.equal(renderRealtimeSection(state, NOW, undefined, null), base)
  assert.equal(renderRealtimeSection(state, NOW, undefined, ''), base)
  assert.equal(renderRealtimeSection(state, NOW, undefined, '   '), base)
})

test('实况段：一个数字都不出现（回声也不许带数字）', () => {
  // 这条是老断言，回声是新加的入口——新入口不能把读数漏进来。
  const state = emptyState(NOW, DEFAULT_TUNABLES)
  const text = renderRealtimeSection(state, NOW, undefined, '开口直接进事。')
  assert.ok(!/\d/.test(text), `实况段里不许有数字，实际：${text}`)
})

/* ───────────────── 「自称」为空时不许编 ───────────────── */

const { renderPersonaSection } = core

/** 造一份只差 `name` 的人格状态。 */
function stateWithName(name, doc) {
  const base = core.emptyState(NOW, DEFAULT_TUNABLES)
  return {
    ...base,
    persona: {
      ...base.persona,
      kernel: { ...base.persona.kernel, name },
      document: doc,
    },
  }
}

test('自称：没写名字时**整行不出现**，不许填占位', () => {
  // 参考 dsh-agent-soul 的做法：`ownerName` 空着就整句省略，不猜、不编。
  // 原来这条只靠实现自觉（`if (persona.kernel.name)`），没有断言守着，
  // 下次重构很容易变成"填个默认名"——而一个默认名会让人以为它认错人。
  const doc = docWith('## 我怎么说话\n- 开口直接进事。')
  for (const empty of ['', '   ', '\n']) {
    const text = renderPersonaSection(stateWithName(empty, doc).persona, { entries: [], pendingSignals: 0, forgotten: [], updatedAt: 0 }, DEFAULT_TUNABLES)
    assert.ok(!text.includes('自称'), `名字是 ${JSON.stringify(empty)} 时不许出现「自称」，实际：${text.slice(0, 80)}`)
  }
})

test('自称：写了名字就进人设段，而且单独一行在前', () => {
  const doc = docWith('## 我怎么说话\n- 开口直接进事。')
  const text = renderPersonaSection(stateWithName('小希', doc).persona, { entries: [], pendingSignals: 0, forgotten: [], updatedAt: 0 }, DEFAULT_TUNABLES)
  assert.ok(text.includes('自称：小希'), `写了名字必须进人设段，实际：${text.slice(0, 80)}`)
  // 名字丢了，它就不叫那个名字了——这条 2026-12-01 漏过一次
  assert.ok(text.startsWith('自称：小希'), '自称永远在最前')
})