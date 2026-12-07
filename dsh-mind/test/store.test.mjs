// v3.0 存储层的读写语义，守三条最容易写错的规矩：
//   · 一个记忆文件 = 一行一份**完整快照**，读取只认最后一行（旧快照留着可追溯，但不参与读取）
//   · 会话记忆**可修订**（后一次把前一次没说清、没做完的改掉或删掉，而不是并排留着两句矛盾的）
//   · 短期与全局是**全量**（每次整份重算，旧条目该消失就消失）
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  SNAPSHOT_KEEP,
  asWorkspaceEntry,
  globalPersonaFile,
  globalSummaryFile,
  loadGlobal,
  loadPersonaState,
  loadSession,
  readZstdLines,
  savePersonaState,
  saveSession,
  sessionMemoryFile,
  toStored,
  writeZstdLines,
} from '../lib/index.js'

const HERE = 'E:/code/thought'
const SESSION = 'session-store'

function entry(over) {
  return {
    id: over.id,
    kind: over.kind ?? 'fact',
    text: over.text,
    importance: over.importance ?? 0.5,
    hits: over.hits ?? 0,
    createdAt: over.createdAt ?? 1_700_000_000_000,
    lastAt: over.lastAt ?? 1_700_000_000_000,
    because: over.because,
    origin: over.origin,
    ws: over.ws,
    sessionId: over.sessionId,
    seq: over.seq,
  }
}

test('会话记忆：每次写一整份完整快照——可改写、可删除，读的永远是最后一行', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mind-store-session-'))
  try {
    const a = toStored(entry({ id: 'j1', kind: 'lesson', text: '定下：先定需求再动手', sessionId: SESSION, seq: 12 }))
    const b = toStored(
      entry({ id: 'j2', kind: 'fact', text: '试过用脚本改文件，被采样噪声写坏了', sessionId: SESSION, seq: 40 }),
    )

    saveSession(dir, SESSION, [a], 1_800_000_000_000, { reason: 'steps' })
    saveSession(dir, SESSION, [a, b], 1_800_000_000_001, { reason: 'steps' })
    assert.equal(loadSession(dir, SESSION).entries.length, 2, '快照是整份的，不是增量')

    // 后一次"做完了"：改掉旧正文、删掉那条已经不作数的
    const fixed = toStored(
      entry({ id: 'j2', kind: 'fact', text: '后来确认：是采样噪声写坏的，已改用原子写', sessionId: SESSION, seq: 40 }),
    )
    const c = toStored(entry({ id: 'j3', kind: 'agreement', text: '以后改文件一律走 edit 工具', sessionId: SESSION, seq: 88 }))
    saveSession(dir, SESSION, [fixed, c], 1_800_000_000_002, { reason: 'final' })

    const now = loadSession(dir, SESSION)
    assert.equal(now.entries.length, 2, '旧快照还留在文件里，但读取只认最后一行')
    assert.deepEqual(
      now.entries.map((e) => e.id),
      ['j2', 'j3'],
      'j1 在新快照里没出现，就等于删了（v2 是"永不改写"，这里必须能删）',
    )
    assert.match(now.entries[0].text, /已改用原子写/, '改过的正文要生效')
    assert.equal(now.entries[0].seq, 40, '出处（seq）要留住，能追回会话日志')
    assert.equal(now.entries[0].sessionId, SESSION)

    // 文件里确实留着三份快照（可追溯），但"当前内容"只有最后一行
    const lines = readZstdLines(sessionMemoryFile(dir, SESSION)).lines
    assert.equal(lines.length, 3, '旧快照不删，能追溯')
    const last = JSON.parse(lines.at(-1))
    assert.equal(last.version, 3)
    assert.equal(last.reason, 'final')
    assert.equal(last.owner, SESSION)
    assert.equal(last.entries.length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('人设快照：一行一份，读最后一个；内容与来由都没变时不重复追加', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mind-store-persona-'))
  try {
    assert.equal(loadPersonaState(dir), undefined, '还没有这份文件')

    const source = (turns, forgotten) => ({
      persona: { voice: { brevity: 0.3 } },
      baseline: { valence: 0.01, arousal: 0.25, dominance: 0.5 },
      stats: { turns },
      memory: { forgotten },
    })

    assert.equal(savePersonaState(dir, source(1, ['gone-1']), 1_800_000_000_000, { reason: 'manual' }), true)
    const first = loadPersonaState(dir)
    assert.equal(first.baseline.arousal, 0.25)
    assert.deepEqual(first.forgotten, ['gone-1'], '遗忘名单必须跟着走：丢了它被划掉的东西会自己冒出来')

    // 同内容 + 同理由：不追加（否则统计一变就会堆一串一模一样的行）
    savePersonaState(dir, source(1, ['gone-1']), 1_800_000_000_001, { reason: 'manual' })
    assert.equal(readZstdLines(globalPersonaFile(dir)).lines.length, 1, '一样的快照不重复写')

    // 内容变了就写；理由变了也写（那是"这次为什么又看了一遍"的痕迹）
    savePersonaState(dir, source(2, []), 1_800_000_000_002, { reason: 'steps' })
    savePersonaState(dir, source(2, []), 1_800_000_000_003, { reason: 'final' })
    const back = loadPersonaState(dir)
    assert.equal(back.stats.turns, 2, '读最后一个快照')
    assert.deepEqual(back.forgotten, [])
    assert.equal(readZstdLines(globalPersonaFile(dir)).lines.length, 3)
    assert.equal(JSON.parse(readZstdLines(globalPersonaFile(dir)).lines.at(-1)).reason, 'final')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
