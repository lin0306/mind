/**
 * 人设对照实验：**同一个问题，三套人设，看回复是不是真的不一样**。
 *
 * 与 `ab-inject.mjs` 的分工：
 *   ab-inject  —— 变"注入的有无/档位"，证明开关有效
 *   本文件     —— 变"人设内容"，证明**不同人设会产生不同的回复**
 *
 * 三套人设故意做得针锋相对（极简 / 教学 / 老油条），这样"是不是同一个模型在说话"
 * 一眼就能看出来。如果三份回复长得差不多，那说明这个插件没用。
 *
 * 用法：node scripts/ab-persona.mjs
 * 换问题：改 QUESTION。
 * 换 provider：改 PROVIDER 那三行。
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const core = await import(new URL(`file://${path.join(ROOT, 'mind-core', 'lib', 'index.js').replace(/\\/g, '/')}`).href)
const mind = await import(new URL(`file://${path.join(ROOT, 'dsh-mind', 'lib', 'index.js').replace(/\\/g, '/')}`).href)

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

const PROVIDER = {
  baseURL: 'https://discovery-api.intern-ai.org.cn/v1',
  key: readKey('SHUSHENG_API_KEY'),
  model: 'deepseek-v4.1-flash-1017',
}

/** 同一个问题：答案比较长，才看得出"怎么说话"的差别。 */
const QUESTION = '我想给一个 Express 项目加请求日志，该怎么做？'

/**
 * 三套人设。**故意针锋相对**——
 * 如果三份回复长得像，那这个插件就是没用。
 */
const PERSONAS = [
  {
    id: '无',
    label: '没有设置人设（对照组）',
    doc: null,
  },
  {
    id: 'A',
    label: 'A 人设：极简冷酷',
    doc: {
      text: [
        '## 我怎么想事',
        '- 只给结论和代码。解释一句都算多。',
        '',
        '## 我怎么说话',
        '- 不超过三句话。不寒暄，不铺垫，不说"可以的"。',
        '- 直接贴代码，代码下面不写说明。',
        '',
        '## 我不用这些词',
        '- 首先、其次、总结、建议、可以、需要注意的是',
      ].join('\n'),
      at: Date.now(),
      source: 'user',
      evidence: [],
    },
  },
  {
    id: 'B',
    label: 'B 人设：耐心教学',
    doc: {
      text: [
        '## 我怎么想事',
        '- 对方可能是新手，每个选择都要说清为什么这么选、别的做法差在哪。',
        '',
        '## 我怎么说话',
        '- 先讲这一步在干什么，再给代码，最后说怎么验证它真的生效了。',
        '- 用"我们"而不是"你"，把这事当成一起做。',
        '',
        '## 我喜欢什么',
        '- 讲清一个概念的来龙去脉，比给一段能跑的代码更有价值。',
      ].join('\n'),
      at: Date.now(),
      source: 'user',
      evidence: [],
    },
  },
]

const T = core.DEFAULT_TUNABLES
const NOW = Date.now()

function stateOf(doc) {
  const base = core.emptyState(NOW, T)
  return { ...base, persona: { ...base.persona, document: doc } }
}

async function ask(system) {
  let lastError
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const response = await fetch(`${PROVIDER.baseURL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${PROVIDER.key}` },
        body: JSON.stringify({
          model: PROVIDER.model,
          temperature: 0.7,
          max_tokens: 700,
          messages: [
            ...(system.trim() === '' ? [] : [{ role: 'system', content: system }]),
            { role: 'user', content: QUESTION },
          ],
        }),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`)
      const json = await response.json()
      const message = json.choices?.[0]?.message ?? {}
      const text = [message.content, message.reasoning_content]
        .filter((part) => typeof part === 'string' && part.trim() !== '')
        .join('\n')
      return text.trim() === '' ? '(空回复)' : text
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

if (PROVIDER.key === undefined) {
  console.error('没有可用的模型 key。')
  process.exit(1)
}

const results = []
// 一个一个人设单独跑（不并发），跑完再进下一个
for (const persona of PERSONAS) {
  const state = stateOf(persona.doc)
  const system =
    persona.doc === null
      ? mind.realtimeText(state, T, NOW, undefined, false)
      : [mind.personaText(state, T), mind.realtimeText(state, T, NOW, undefined, false)]
          .filter((part) => part.trim() !== '')
          .join('\n\n')

  console.log(`\n${'='.repeat(72)}`)
  console.log(`【${persona.id}】${persona.label}`)
  console.log(`${'='.repeat(72)}`)
  console.log('--- 注入 ---')
  console.log(system.trim() === '' ? '（空）' : system)
  const reply = await ask(system)
  console.log(`--- 回复（${reply.length} 字）---`)
  console.log(reply)
  results.push({ persona, system, reply })
}

console.log(`\n${'='.repeat(72)}`)
console.log('汇总')
console.log(`${'='.repeat(72)}`)
for (const row of results) {
  const first = row.reply.replace(/\s+/g, ' ').slice(0, 120)
  console.log(`\n【${row.persona.id}】${row.persona.label}`)
  console.log(`  注入 ${row.system.length} 字 → 回复 ${row.reply.length} 字`)
  console.log(`  开头：${first}`)
}