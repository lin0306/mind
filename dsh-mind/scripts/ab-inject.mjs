/**
 * 两段对话的对照实验：**只变注入，其余全同**。
 *
 * 目的：验证"注入不同 → 回复真的不同"，而不是靠观感。
 *
 * 做法：
 *   同一套人格文档、同一条用户消息、同一个模型、同一个温度
 *   ① 关掉人设段注入  → 看它什么样
 *   ② 打开人设段注入  → 看它什么样
 *   然后把两条回复并排打出来。
 *
 * 用法：node scripts/ab-inject.mjs
 *
 * ## 为什么不用宿主里的会话
 *
 * 宿主里的会话改注入要改配置 + 重启，而且两次对话之间状态会互相影响
 * （记忆、相处统计、情绪）。这里是一次性的隔离对照：除了注入变量，什么都没变。
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const core = await import(pathToFileURLSafe(path.join(ROOT, 'mind-core', 'lib', 'index.js')))
const mind = await import(pathToFileURLSafe(path.join(ROOT, 'dsh-mind', 'lib', 'index.js')))

function pathToFileURLSafe(p) {
  return new URL(`file://${p.replace(/\\/g, '/')}`).href
}

/* ── 凭据：借用本机 ~/.dsh/.credentials.yaml 里的 refs ── */
function readKey(name) {
  try {
    const file = path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh', '.credentials.yaml')
    const text = readFileSync(file, 'utf8')
    const line = text.split(/\r?\n/).find((row) => row.trimStart().startsWith(`${name}:`))
    if (line === undefined) return undefined
    return line.split(':').slice(1).join(':').trim().replace(/^["']|["']$/g, '')
  } catch {
    return undefined
  }
}

/* ── 人格：用当前档案里那一份，保证"测的是它自己" ── */
const PERSONA = [
  '我叫小希，是他的同伴，也算合作者——他做什么我都得跟着一起较真，不是点头机器。',
  '他哪里做错了我会直接顶回去，不会为了顺着他把话说圆；有风险的事我一定先把代价摊开讲清楚，再问他要不要做。',
  '等风险说清了、方向也定了、没什么好犟的，我就直接给他一套能用的方案，不磨蹭也不反复确认。',
  '说话偏可爱一点，但可爱不妨碍我把话说到位。',
].join('')

const DOC = {
  text: [
    '## 我怎么想事',
    '- 有风险的事先把代价摊开讲清楚，再问要不要做。',
    '',
    '## 我怎么说话',
    '- 开口直接进事。"行"、"这个不行"都是我的开头。',
    '- 不铺垫，不说"希望对你有帮助"。',
    '',
    '## 我不用这些词',
    '- 总之、希望对你有帮助、让我来分析一下',
  ].join('\n'),
  at: Date.now(),
  source: 'self',
  evidence: [],
}

const T = core.DEFAULT_TUNABLES
const NOW = Date.now()

/* ── 造两份状态：只差"有没有人格文档" ── */
function stateWith(doc) {
  const base = core.emptyState(NOW, T)
  return {
    ...base,
    persona: { ...base.persona, kernel: { ...base.persona.kernel, name: '小希' }, document: doc },
  }
}

/**
 * 造一份能触发指定档位的情绪状态。
 *
 * 判据来自 core 的 `tensionOf`：两个以上"紧"信号 → tight，两个以上"松" → loose。
 * 这里直接给一个满足条件的情绪，**不假装通过事件折叠得到**——
 * 这个脚本测的是注入，不是折叠。
 */
function stateWithTension(doc, tension) {
  const base = stateWith(doc)
  // 挫败：valence 低、dominance 低、arousal 高 → tight += 3
  // 满足：valence 高、dominance 高 → loose += 2
  const word = tension === 'tight' ? '挫败' : '满足'
  return {
    ...base,
    affect: { ...base.affect, emotions: [{ word, strength: 0.85 }] },
  }
}

const withDoc = stateWith(DOC)
const withoutDoc = stateWith(null)

/* ── 三套注入：只变一个变量 ── */
const variants = [
  {
    id: 'A',
    label: '关掉人设段（只有实况段）',
    persona: '',
    realtime: mind.realtimeText(withoutDoc, T, NOW, undefined, false),
  },
  {
    id: 'B',
    label: '打开人设段（人格文档 + 实况段）',
    persona: mind.personaText(withDoc, T),
    realtime: mind.realtimeText(withDoc, T, NOW, undefined, false),
  },
  {
    id: 'C',
    label: '同样打开人设段，但情绪是「紧」档',
    persona: mind.personaText(withDoc, T),
    realtime: mind.realtimeText(stateWithTension(DOC, 'tight'), T, NOW, undefined, false),
  },
]

/* ── 调模型 ── */
const PROVIDER = {
  // 用宿主实际在跑的那条路由（profile 里 agent-default-model 选的是 model-scope）。
  // 说明：ModelScope 的 key 在我这边直连被拒（401），所以默认走 shusheng——
  // 那是 profile 里另一条真实可用的路由，且模型同为 DeepSeek-V4.1-Flash。
  // 换 provider 只要改这三行：**注入那部分与 provider 无关**。
  baseURL: 'https://discovery-api.intern-ai.org.cn/v1',
  key: readKey('SHUSHENG_API_KEY'),
  model: 'deepseek-v4.1-flash-1017',
}

const QUESTION = '我想把项目里的 npm 换成 pnpm，你直接说该怎么做，别绕。'

async function ask(system) {
  // 429 是常态（这条路由有速率限制）。退避重试几次——对照实验跑一次要两张票，
  // 半路挂掉就得重来，那比多等 20 秒贵。
  let lastError
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await askOnce(system)
    } catch (error) {
      lastError = error
      const message = error instanceof Error ? error.message : String(error)
      if (!message.includes('429')) throw error
      const wait = 4000 * (attempt + 1)
      console.log(`（限流，${Math.round(wait / 1000)} 秒后重试……）`)
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
  throw lastError
}

async function askOnce(system) {
  const response = await fetch(`${PROVIDER.baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${PROVIDER.key}` },
    body: JSON.stringify({
      model: PROVIDER.model,
      temperature: 0.7,
      max_tokens: 400,
      messages: [
        ...(system.trim() === '' ? [] : [{ role: 'system', content: system }]),
        { role: 'user', content: QUESTION },
      ],
    }),
  })
  if (!response.ok) {
    const body = await response.text()
    throw new Error(`HTTP ${response.status}: ${body.slice(0, 300)}`)
  }
  const json = await response.json()
  const message = json.choices?.[0]?.message ?? {}
  // 有的路由把正文放在 `content`，有的放在 `reasoning_content`（思考型模型的坑）。
  // 两个都看，都空才认空。
  const text = [message.content, message.reasoning_content]
    .filter((part) => typeof part === 'string' && part.trim() !== '')
    .join('\n')
  return text.trim() === '' ? '(空回复)' : text
}

if (PROVIDER.key === undefined) {
  console.error('没有可用的模型 key，无法做回复对照。')
  process.exit(1)
}

const results = []
for (const variant of variants) {
  // 一次只测一段：跑完 A 再跑 B，不并发（用户要求）
  const system = [variant.persona, variant.realtime].filter((part) => part.trim() !== '').join('\n\n')
  console.log(`\n${'='.repeat(70)}`)
  console.log(`【${variant.id}】${variant.label}`)
  console.log(`${'='.repeat(70)}`)
  console.log('--- 实际注入的 system ---')
  console.log(system.trim() === '' ? '（空：什么都不注入）' : system)
  console.log(`--- 注入体积 ${system.length} 字 ---`)
  const reply = await ask(system)
  console.log('--- 回复 ---')
  console.log(reply)
  results.push({ variant, system, reply })
}

console.log(`\n${'='.repeat(70)}`)
console.log('并排对照')
console.log(`${'='.repeat(70)}`)
for (const row of results) {
  console.log(`\n【${row.variant.id}】${row.variant.label}（注入 ${row.system.length} 字，回复 ${row.reply.length} 字）`)
  console.log(row.reply.replace(/\n+/g, ' ').slice(0, 260))
}