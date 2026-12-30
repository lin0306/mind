/**
 * 人格初始化（`persona-init.ts`）的机制测试。
 *
 * 这一组守四件事，每一件都对应一个**会让功能静默变差**的路径：
 *
 *  1. 校验要真的拦得住 —— 否则一份"我认真负责、乐于助人"的文档会直接进系统提示词
 *  2. 只重试一次 —— 无限重试是在烧钱，而且第三次大概率还是同一个错
 *  3. 素材只从**事实**来 —— 从自评提炼人格是当年删 `Trait` 的根本原因
 *  4. 兜底不能编 —— 宁可短、宁可糙
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  INIT_QUESTIONS,
  buildSystemPrompt,
  buildUserPrompt,
  checkDoc,
  fallbackDoc,
  gatherMaterial,
  generateDoc,
} from '../lib/index.js'

/** 一份合格样本：六小节里四个有内容，有一条原句，有取舍，有矛盾。 */
const GOOD_DOC = [
  '## 我怎么想事',
  '- 他给的要求我先信一半，另一半要看他是不是漏了什么。漏了我就说。',
  '- 没把握就说没把握，并说清是哪一段没把握。',
  '',
  '## 我怎么说话',
  '- 开口直接进事。"行"、"这个不行"都是我的开头。',
  '- 不知道就说"不知道"，不用"可能"、"应该"糊过去。',
  '',
  '## 我的脾气',
  '- 同一件事说第二遍，只说"上面说过了"，不复述。',
  '- 说完成了之前一定跑一遍。没验过就说"没验过"。',
  '',
  '## 我这儿有点矛盾',
  '- 嘴上说"这个随便"，但会默默把细节做完，然后不说。',
].join('\n')

/** 造一份素材。 */
const material = (over = {}) => ({
  answers: {},
  agreements: [],
  lessons: [],
  preferences: [],
  evidenceIds: [],
  days: 0,
  turns: 0,
  pushbacks: 0,
  previous: null,
  ...over,
})

/* ─────────────────── 校验 ─────────────────── */

test('校验：合格样本要通过（否则没人能生成出来）', () => {
  const check = checkDoc(GOOD_DOC)
  assert.equal(check.ok, true, `不该有意见，实际：${check.problems.join('；')}`)
})

test('校验：太短要拦——说明它没写几个小节', () => {
  const check = checkDoc('## 我怎么说话\n- 我很直。')
  assert.equal(check.ok, false)
  assert.ok(check.problems.some((p) => p.includes('太短')))
})

test('校验：太长要拦——那是灌水', () => {
  const check = checkDoc(`${GOOD_DOC}\n${'- 很长的废话。'.repeat(200)}`)
  assert.equal(check.ok, false)
  assert.ok(check.problems.some((p) => p.includes('太长')))
})

test('校验：小节太少要拦——少于三个说明它在应付', () => {
  const check = checkDoc(
    [
      '## 我怎么想事',
      '- 遇到不确定的事先去读代码，读完再下结论，不猜。',
      '- 没把握就说没把握，说清是哪一段。',
      '- 错了先认，后解释。',
      '- 宁可少给，不糊弄。',
    ].join('\n'),
  )
  assert.equal(check.ok, false)
  assert.ok(check.problems.some((p) => p.includes('小节')))
})

test('校验：一条原句都没有要拦——那是"描述"，推不出具体选择', () => {
  const noQuote = GOOD_DOC.replace(/"[^"]*"/g, '').replace(/"[^"]*"/g, '')
  const check = checkDoc(noQuote)
  assert.equal(check.ok, false)
  assert.ok(check.problems.some((p) => p.includes('原句')))
})

test('校验：形容词堆砌要拦——这是"没效果"最常见的形态', () => {
  const check = checkDoc(`${GOOD_DOC}\n- 我这个人认真负责、乐于助人、有温度。`)
  assert.equal(check.ok, false)
  assert.ok(check.problems.some((p) => p.includes('形容词堆砌')), check.problems.join('；'))
})

/* ─────────────────── 提示词 ─────────────────── */

test('system prompt：七条硬要求一条都不许少（漏一条就有一种坏文档会漏过去）', () => {
  const system = buildSystemPrompt()
  for (const keyword of ['什么情况下我怎么做', '语言指纹', '取舍', '矛盾', '只用我给的事实', 'Markdown 正文', '200-700']) {
    assert.ok(system.includes(keyword), `system prompt 里少了「${keyword}」这一条`)
  }
  // 六个小节名要都在（缺一个，模型就不知道该写哪一节）
  for (const title of ['我怎么想事', '我怎么说话', '我不用这些词', '我的脾气', '我喜欢什么', '我这儿有点矛盾']) {
    assert.ok(system.includes(title), `system prompt 里少了小节「${title}」`)
  }
})

test('system prompt：第一人称——写的是"我是谁"，不是"某个 agent 是谁"', () => {
  const system = buildSystemPrompt()
  // 2026-12-02：原来是"你在为一个 agent 生成'它是谁'的文档"，
  // 那句会让模型以第三方口吻写它，产出"这个 agent 倾向于……"这种谁也不像的东西。
  assert.ok(!/为一个 agent/.test(system), '不许再用"为一个 agent 生成"这种第三方口吻')
  assert.match(system, /你在写"我是谁"/)
  assert.match(system, /通篇用第一人称/)
})

test('user prompt：没有事实时如实说"刚装好，还没有"，不许假装有', () => {
  const user = buildUserPrompt(material())
  // 2026-12-02 改：措辞从"还没有足够的历史"换成"刚装好，还没有"。
  // 换的不是同义词，是**场景**：`init` 是安装后初始化，正常情况下本来就零经历，
  // 所以这里不该是"历史不够"（那听着像缺东西），而该是"这就是起点"。
  assert.match(user, /刚装好，还没有/)
  // 空素材时**连那几个小标题都不出现**——摆一排"还没有"既占地方又像在交作业。
  assert.ok(!/他明确要求我记住的做法/.test(user), '没有素材就不要摆空标题')
  assert.ok(!/我们踩过的坑/.test(user), '没有素材就不要摆空标题')
})

test('user prompt：问的是"他要什么"，不是"我做过什么"（这是 init 的语义）', () => {
  const user = buildUserPrompt(
    material({ answers: { style: '直接、简短', annoying: '客套废话', rules: '一律用中文\n不要动 .env' } }),
  )
  assert.match(user, /他装好之后交代的第一批事/)
  assert.match(user, /他希望的说话风格：直接、简短/)
  assert.match(user, /他最受不了我：客套废话/)
  // 规矩单独成段且标明"最硬"——它是用户唯一明确要求的东西
  assert.match(user, /他要求我一直守着的规矩/)
  assert.match(user, /最硬/)
  assert.match(user, /一律用中文/)
  assert.match(user, /不要动 \.env/)
  // 多行规矩要拆成条，不能糊成一行
  assert.match(user, /· 一律用中文\n· 不要动 \.env/)
})

test('user prompt：有上一版时要求"只改需要改的"（避免每次重生成都大变）', () => {
  const user = buildUserPrompt(material({ previous: '## 我怎么说话\n- 旧的。' }))
  assert.match(user, /上一版人格/)
  assert.match(user, /只改需要改的部分/)
})

/* ─────────────────── 素材 ─────────────────── */

test('素材：只按种类挑，且带 evidence（"凭什么"要可追）', () => {
  const entries = [
    { id: 'a1', kind: 'agreement', text: '这个项目用 pnpm', importance: 0.9, lastAt: 1 },
    { id: 'l1', kind: 'lesson', text: '没跑测试就说完工会翻车', importance: 0.8, lastAt: 2 },
    { id: 'p1', kind: 'preference', text: '他喜欢中文注释', importance: 0.7, lastAt: 3 },
    { id: 'f1', kind: 'fact', text: '这是个 monorepo', importance: 0.95, lastAt: 4 },
  ]
  const got = gatherMaterial({ entries, answers: {}, days: 3, turns: 10, pushbacks: 2, previous: null })
  assert.deepEqual(got.agreements, ['这个项目用 pnpm'])
  assert.deepEqual(got.lessons, ['没跑测试就说完工会翻车'])
  assert.deepEqual(got.preferences, ['他喜欢中文注释'])
  // fact 不进人格：它是"这个项目长什么样"，不是"我是什么样的人"
  assert.ok(!got.evidenceIds.includes('f1'), 'fact 类不该进人格依据')
  assert.deepEqual(got.evidenceIds, ['a1', 'l1', 'p1'])
})

test('素材：每种最多 8 条，按重要度排（多了会稀释重点，也会撑爆 prompt）', () => {
  const entries = Array.from({ length: 20 }, (_, i) => ({
    id: `a${i}`,
    kind: 'agreement',
    text: `约定 ${i}`,
    importance: i / 20,
    lastAt: i,
  }))
  const got = gatherMaterial({ entries, answers: {}, days: 0, turns: 0, pushbacks: 0, previous: null })
  assert.equal(got.agreements.length, 8)
  assert.equal(got.agreements[0], '约定 19', '重要的排前面')
})

/* ─────────────────── 生成与重试 ─────────────────── */

const deps = (outputs, materialOver = {}) => {
  const calls = []
  let index = 0
  return {
    calls,
    deps: {
      generate: async (system, user) => {
        calls.push({ system, user })
        const out = outputs[Math.min(index, outputs.length - 1)]
        index += 1
        if (out instanceof Error) throw out
        return out
      },
      material: () => material({ agreements: ['这个项目用 pnpm'], evidenceIds: ['a1'], ...materialOver }),
      note: () => {},
    },
  }
}

test('生成：第一次就合格 → 直接采用，来源标 generated，带 evidence', async () => {
  const { deps: d, calls } = deps([GOOD_DOC])
  const outcome = await generateDoc(d)
  assert.equal(outcome.ok, true)
  assert.equal(calls.length, 1, '合格就不要重试')
  assert.equal(outcome.doc?.source, 'generated')
  assert.deepEqual(outcome.doc?.evidence, ['a1'])
})

test('生成：第一次不合格 → 带着失败原因重试一次', async () => {
  const { deps: d, calls } = deps(['太短了。', GOOD_DOC])
  const outcome = await generateDoc(d)
  assert.equal(outcome.ok, true)
  assert.equal(calls.length, 2, '要重试一次')
  // 第二次的 user prompt 里必须带着"上一次哪里不合格"——否则重试只是掷骰子
  assert.match(calls[1].user, /上一次生成不合格/)
  assert.match(calls[1].user, /太短/)
})

test('生成：两次都不合格 → 放弃，并说清为什么（不返回一份坏文档）', async () => {
  const { deps: d, calls } = deps(['太短。', '还是很短。'])
  const outcome = await generateDoc(d)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.doc, undefined, '宁可没有，也不要一份推不出任何选择的人格')
  assert.equal(calls.length, 2, '只重试一次——第三次大概率还是同一个错')
  assert.match(outcome.reason ?? '', /什么都没改/)
})

test('生成：调用本身抛错 → 立刻失败，不重试', async () => {
  const { deps: d, calls } = deps([new Error('provider 401')])
  const outcome = await generateDoc(d)
  assert.equal(outcome.ok, false)
  assert.equal(calls.length, 1, '调用失败再试一次大概率同样失败，先把原因报出去')
  assert.match(outcome.reason ?? '', /provider 401/)
})

test('生成：被中止 → 明确说"什么都没改"，当成用户取消而不是错误', async () => {
  const controller = new AbortController()
  controller.abort()
  const { deps: d } = deps([new Error('aborted')])
  const outcome = await generateDoc(d, controller.signal)
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason ?? '', /已中止/)
})

/* ─────────────────── 兜底 ─────────────────── */

test('兜底：有素材就能拼一份，来源标 user（它拼的是原话，不是模型写的）', () => {
  const doc = fallbackDoc(
    material({
      // 2026-12-02 换 id（`tone`/`stop` → `style`/`rules`）：初始化问的是"他想要什么"，
      // 所以兜底拼的是"他想要的风格"和"他要我守的规矩"，而不是"我们过去的摩擦"。
      answers: { style: '像个老同事：直、短、不客套', rules: '一律用中文\n同一个方案别反复提' },
      agreements: ['这个项目用 pnpm'],
      lessons: ['没跑测试就说完工会翻车'],
      evidenceIds: ['a1', 'l1'],
    }),
    1000,
  )
  assert.ok(doc !== null)
  assert.match(doc.text, /这个项目用 pnpm/)
  assert.match(doc.text, /没跑测试就说完工会翻车/)
  // 2026-12-02：兜底文案改成第一人称（"说话按这个来"），不再写"他想要的风格"——
  // 人格文档本身就是"我"在交代自己，混进第三人称会读成别人给我填的表。
  assert.match(doc.text, /说话按这个来/)
  assert.match(doc.text, /一律用中文/)
  assert.match(doc.text, /别反复提/)
  // 规矩要进「我怎么想事」——那是它的正确位置（用户明确要求的东西优先级最高）
  const thinkSection = doc.text.split('## ').find((part) => part.startsWith('我怎么想事'))
  assert.ok(thinkSection !== undefined && thinkSection.includes('一律用中文'), '规矩要进「我怎么想事」')
  // 关键：来源必须是 user。标 generated 会是谎话，而且会让下一次生成把它当"上一版"去改写。
  assert.equal(doc.source, 'user')
  assert.equal(doc.at, 1000)
  assert.deepEqual(doc.evidence, ['a1', 'l1'])
})

test('兜底：一条素材都没有 → 返回 null（不许编一份空的出来）', () => {
  assert.equal(fallbackDoc(material(), 1000), null)
})

/* ─────────────────── 问题 ─────────────────── */

test('九道题：都有 id 与问句，且**不问"你希望我什么样"**（那会得到平均态人格）', () => {
  // 2026-12-28：自我介绍拆成固定字段后，初始化多了身份/关系/来历/形象四问。
  // 旧断言是 5；现在必须把固定字段问齐，否则初始化的自我介绍会空着。
  assert.equal(INIT_QUESTIONS.length, 9)
  const ids = INIT_QUESTIONS.map((q) => q.id)
  assert.equal(new Set(ids).size, ids.length, 'id 不许重复')
  for (const q of INIT_QUESTIONS) {
    assert.ok(q.question.length > 0, `${q.id} 缺问句`)
  }
  // 主问题必须落在"受不了什么"这类摩擦上
  const joined = INIT_QUESTIONS.map((q) => q.question).join('')
  assert.match(joined, /受不了|毛病/, '要问摩擦，不要只问期待')
})

test('视角：提问的主体是"我"——它自己在问关于自己的事，不许用"它"', () => {
  // 2026-12-02 用户指出的第二个错误：
  // 「提问的它改成我，提问题的主体是大模型，所以不能是它，这种情况，应该是站在大模型的角度才对」
  //
  // 为什么这不只是措辞洁癖：人格文档本来就是第一人称写的（「我怎么说话」）。
  // 提问用第三人称、文档用第一人称，用户答起来会不自觉地用第三人称描述它，
  // 而那些答案又会被喂给生成器——**视角一错，生成出来的东西就带着错**。
  for (const q of INIT_QUESTIONS) {
    assert.ok(!/它/.test(q.question), `「${q.question}」里出现了"它"——提问的主体应该是"我"`)
    assert.ok(!/它/.test(q.detail ?? ''), `「${q.header}」的说明里出现了"它"`)
    assert.ok(!/它/.test(q.header), `「${q.header}」这个标题里出现了"它"`)
  }
  // 正例：关键几问都要以"我"当主语
  const questions = INIT_QUESTIONS.map((q) => q.question)
  assert.ok(questions.some((q) => q.startsWith('我叫什么')), '名字那一问要是"我叫什么"')
  assert.ok(questions.some((q) => q.includes('我是什么身份')), '身份那一问要落进固定字段')
  assert.ok(questions.some((q) => q.includes('我和你的关系')), '关系那一问要落进固定字段')
  assert.ok(questions.some((q) => q.includes('我该怎么称呼你')), '称谓那一问要是"我该怎么称呼你"')
  assert.ok(questions.some((q) => q.includes('我怎么说话')), '风格那一问要是"你希望我怎么说话"')
  assert.ok(questions.some((q) => q.includes('要我') || q.includes('我得')), '规矩那一问要是"要我守着"')
})

test('九道题都能立刻答上——不许出现需要"回忆共同经历"的问题', () => {
  // 第一版问「我上次说错话是哪一次」，用户的原话是「有些都回答不上来」。
  // 这类问题的共同特征是：指向一次具体的历史事件，而刚装好时不存在那个事件。
  for (const q of INIT_QUESTIONS) {
    const text = `${q.question}${q.detail ?? ''}`
    assert.ok(!/上次|上一次|之前那次|那次我|我们经历过/.test(text), `「${q.question}」需要回忆，刚装好的人答不上来`)
  }
})
