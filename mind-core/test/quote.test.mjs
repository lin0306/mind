import assert from 'node:assert/strict'
import test from 'node:test'

const core = await import('../lib/index.js')
const {
  checkQuote,
  userCorpus,
  textOfMessage,
  isLegacyEntry,
  makeEntry,
  DEFAULT_TUNABLES,
} = core

const NOW = 1_700_000_000_000

/* ───────────────── 出处校验（防编造的唯一闸门） ───────────────── */

/** 造一段消息历史：user 说两句，assistant 说一句，tool 一条。 */
const MESSAGES = [
  { role: 'user', content: [{ type: 'text', text: '这个项目以后一律用 pnpm，别用 npm 了。' }] },
  { role: 'assistant', content: [{ type: 'text', text: '行，我记下了，后面都用 pnpm。' }] },
  { role: 'tool', content: [{ type: 'text', text: 'pnpm 版本 9.1.0' }] },
  { role: 'user', content: [{ type: 'text', text: '还有，注释一律中文，别写英文。' }] },
]

test('出处校验：真实引用通过', () => {
  assert.equal(checkQuote({ quote: '这个项目以后一律用 pnpm' }, MESSAGES).ok, true)
  assert.equal(checkQuote({ quote: '注释一律中文' }, MESSAGES).ok, true)
})

test('出处校验：编造的引用拒收，并说清原因', () => {
  const result = checkQuote({ quote: '用户说他喜欢用 yarn' }, MESSAGES)
  assert.equal(result.ok, false, '编的出处必须拒收')
  assert.match(result.reason ?? '', /找不到/, '原因要能让人看懂，不能只说"失败了"')
})

test('出处校验：**只认用户说的话**，它自己和工具的话不能当证据', () => {
  // 这条最关键：否则它可以说一句"我决定用 npm"，下一轮引自己这句当事实
  assert.equal(
    checkQuote({ quote: '我记下了，后面都用 pnpm' }, MESSAGES).ok,
    false,
    'assistant 说的话不能当出处',
  )
  assert.equal(checkQuote({ quote: 'pnpm 版本 9.1.0' }, MESSAGES).ok, false, '工具输出不能当出处')
})

test('出处校验：太短的引用不算（防止撞上）', () => {
  const result = checkQuote({ quote: '的' }, MESSAGES)
  assert.equal(result.ok, false)
  assert.match(result.reason ?? '', /太短/)
})

test('出处校验：空出处拒收（不是默默放过）', () => {
  for (const empty of ['', '   ']) {
    const result = checkQuote({ quote: empty }, MESSAGES)
    assert.equal(result.ok, false, `空出处 ${JSON.stringify(empty)} 必须拒收`)
    assert.match(result.reason ?? '', /出处/)
  }
})

test('出处校验：历史为空时拒收，理由是"读不到"不是"编造"', () => {
  const result = checkQuote({ quote: '注释一律中文' }, [])
  assert.equal(result.ok, false)
  assert.match(result.reason ?? '', /读不到/, '两种失败要分得清，否则排查时会被误导')
})

test('userCorpus：只拼 user 的正文，content 两种形状都认', () => {
  assert.ok(userCorpus(MESSAGES).includes('pnpm'))
  assert.ok(!userCorpus(MESSAGES).includes('我记下了'), 'assistant 不进语料')
  assert.ok(!userCorpus(MESSAGES).includes('9.1.0'), 'tool 不进语料')
  // 裸字符串形状（老版本 / 别的 agent）
  assert.equal(textOfMessage({ role: 'user', content: '纯字符串' }), '纯字符串')
  assert.ok(userCorpus([{ role: 'user', content: '裸字符串也行' }]).includes('裸字符串'))
})

/* ───────────────── 老条目 ───────────────── */

test('老条目：没有 quote 就是 legacy，但**照常召回**（不废掉真数据）', () => {
  const legacy = makeEntry({
    kind: 'fact',
    text: '这个项目用 npm',
    at: NOW,
    maxChars: 200,
    sessionId: 's1',
  })
  assert.equal(isLegacyEntry(legacy), true)
  assert.equal(legacy.quote, undefined, '没有出处就不写这个字段，形状与老档案一致')

  const fresh = makeEntry({
    kind: 'fact',
    text: '这个项目用 pnpm',
    quote: '这个项目以后一律用 pnpm',
    at: NOW,
    maxChars: 200,
    sessionId: 's1',
  })
  assert.equal(isLegacyEntry(fresh), false)
  assert.equal(fresh.quote, '这个项目以后一律用 pnpm')
})

test('老条目：只由 digest（规则拼的）产生的条目也没有出处', () => {
  const digest = makeEntry({
    kind: 'fact',
    text: '规则拼的一句话',
    at: NOW,
    maxChars: 200,
    sessionId: 's1',
    origin: 'digest',
  })
  assert.equal(isLegacyEntry(digest), true, '规则拼的没有"原话"这回事')
})

/* ───────────────── 孤儿条目 ───────────────── */

test('孤儿条目：出处失效的不进召回', () => {
  const { emptyMemory } = core
  const base = emptyMemory(NOW)
  const alive = makeEntry({ kind: 'fact', text: '有效的一条', at: NOW, maxChars: 200, sessionId: 's1' })
  const orphan = {
    ...makeEntry({ kind: 'fact', text: '出处没了的一条', at: NOW, maxChars: 200, sessionId: 's1' }),
    orphaned: true,
  }
  const memory = { ...base, entries: [alive, orphan] }
  const hits = core.recall(memory, '一条', NOW, DEFAULT_TUNABLES, '', 'session', [], 's1')
  const texts = hits.map((h) => h.entry.text)
  assert.ok(!texts.includes('出处没了的一条'), '出处失效的条目不该被当真话说出去')
})
