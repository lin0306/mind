/**
 * 改人格档案：把最后一行的 `persona.document` 换成指定文本，追加为新行。
 *
 * ## 为什么这样做是安全的
 *
 * 档案是 `persona.jsonl.zst`，**一行一份完整快照、读最后一行**
 * （见 `store.ts` 的说明）。所以"改人格"= 追加一行新的完整快照，
 * **原数据一个字节都不动**——真出事回滚就是"删掉最后一行"。
 *
 * ## 为什么改这个文件就能影响真实会话
 *
 * 投影的 `init()` 里调 `adoptPersist`，而 `init` 是**每个新会话**都会跑一次。
 * 所以改档案之后开一个新会话，它读到的就是新人格——不需要重启宿主。
 *
 * 用法：
 *   node scripts/persona-set.mjs --show          看当前人格
 *   node scripts/persona-set.mjs --clear         清空人格（恢复成"没设置"）
 *   node scripts/persona-set.mjs --file a.md     从文件读
 */

import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import zlib from 'node:zlib'

const FILE = path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh', 'dsh-mind', 'global', 'persona.jsonl.zst')

function readLines() {
  const raw = zlib.zstdDecompressSync(readFileSync(FILE)).toString('utf8')
  return raw.split(/\r?\n/).filter((line) => line.trim() !== '')
}

function writeLine(line) {
  const existing = readLines()
  // 追加而不是覆盖：原数据留在前面，出事删掉最后一行就回到原样。
  const next = [...existing, JSON.stringify(line)].join('\n') + '\n'
  writeFileSync(FILE, zlib.zstdCompressSync(Buffer.from(next, 'utf8')))
}

const args = process.argv.slice(2)

if (args[0] === '--show') {
  const last = JSON.parse(readLines().at(-1))
  const doc = last.persona?.document
  console.log(doc === null || doc === undefined ? '（还没有人格文档）' : doc.text)
  process.exit(0)
}

let text = null
if (args[0] === '--clear') {
  text = ''
} else if (args[0] === '--file') {
  text = readFileSync(args[1], 'utf8')
} else {
  console.error('用法：--show | --clear | --file <路径>')
  process.exit(1)
}

const lines = readLines()
const last = JSON.parse(lines.at(-1))
const now = Date.now()

const snapshot = {
  ...last,
  at: now,
  reason: 'manual',
  persona: {
    ...last.persona,
    updatedAt: now,
    document:
      text === null || text.trim() === ''
        ? null
        : { text: text.trim(), at: now, source: 'user', evidence: [] },
  },
}

writeLine(snapshot)
console.log(`已写入（第 ${lines.length + 1} 行）。当前人格：`)
console.log(snapshot.persona.document === null ? '（空）' : snapshot.persona.document.text)