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

/* ───────────────── 自我介绍回声 ───────────────── */

// 2026-12-28：人格文档拆成自我介绍固定字段后，回声从字段抽（名字/我是谁/关系），
// 不再从「我怎么说话」那一节抠原句。原来的 `personaEchoLine` 断言守的是文档结构，
// 文档结构已经不存在了，旧断言不能原样保留。
const { introEchoLine } = core

function introWith(fields) {
  return { name: '', identity: '', relationship: '', origin: '', appearance: '', at: NOW, source: 'self', evidence: [], ...fields }
}

test('自我介绍回声：从名字 / 身份 / 关系抽一句', () => {
  const echo = introEchoLine({
    selfIntro: introWith({ name: '小希', identity: '同伴', relationship: '合作者' }),
  })
  assert.equal(echo, '小希，同伴，合作者')
})

test('自我介绍回声：只给一句，长句截断', () => {
  const echo = introEchoLine({
    selfIntro: introWith({ name: '小希', identity: '啰嗦'.repeat(40) }),
  })
  assert.ok(echo !== null)
  assert.ok(echo.length <= 42, `回声要短，实际 ${echo.length} 字`)
})

test('自我介绍回声：没有自我介绍 / 字段全空就返回 null', () => {
  assert.equal(introEchoLine({ selfIntro: null }), null)
  assert.equal(introEchoLine({ selfIntro: introWith({}) }), null)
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

/** 造一份只差名字的自我介绍状态。 */
function stateWithName(name) {
  const base = core.emptyState(NOW, DEFAULT_TUNABLES)
  return {
    ...base,
    persona: {
      ...base.persona,
      selfIntro: {
        name,
        identity: '',
        relationship: '',
        origin: '',
        appearance: '',
        at: NOW,
        source: 'user',
        evidence: [],
      },
    },
  }
}

test('自我介绍：字段写进固定那段，说话习惯也始终在', () => {
  // 旧版的名字走 `自称：` 单独一行；现在名字属于自我介绍固定字段。
  // 旧版有人格文档时说话习惯整段被跳过；现在两段各自独立，永远都在。
  const text = renderPersonaSection(
    stateWithName('小希').persona,
    { entries: [], pendingSignals: 0, forgotten: [], updatedAt: 0 },
    DEFAULT_TUNABLES,
  )
  assert.match(text, /【自我介绍】/)
  assert.match(text, /名字：小希/)
  assert.match(text, /【说话习惯】/)
  assert.match(text, /我说话：/)
})
