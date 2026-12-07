/**
 * v1 / v2 → v3.0 的一次性迁移。
 *
 * ## 为什么要有这个文件
 *
 * 老档案不能丢，也不能靠"下一次写入顺便修正"——那就等于让每个写入点都记着历史包袱。
 * 所以：**读进来、判一次、写成 v3 的快照文件，留一枚标记，之后不再管**。
 *
 * ## v2 的真实情况（读代码读出来的，别信文档）
 *
 * v2 的权威是根目录的 `state.json`（`savePersist` 每次 flush 都写它），
 * 而 `global/memory.json`、`short/*.json`、`sessions/<id>/memory.json` 是 `writeLandingFiles` 的落地副本。
 * 但 v2 运行期把 `stateFile(...)`（**文件**路径）当目录传给了 layout 的那些函数，
 * 于是落地副本被写到 `<stateDir>/state.json/global/…`——`state.json` 是个文件，那是 ENOTDIR，
 * 写入静默失败。**落地那条路在 v2 运行时其实是死的**，盘上那份停在迁移当时的样子。
 *
 * 所以转换**以聚合档案 `state.json` 为准**（它是活的），落地文件用来补它没有的东西
 * （各会话的日记文件、以及聚合档案读不出来时的兜底）。本机实测：`state.json` 20:32、
 * 落地文件 18:44，条数一样（全局 1 / 短期 6 / 会话 0）——用落地文件会白白退回两个小时前。
 *
 * ## 规矩
 *
 * - **不编造归属**：当年没记 ws 的老条目标 `legacy: true` 放进全局，并如实说明"当年没记归属"；
 *   `ws: ''` 是 v1 的显式全局；具体路径 → 工作区记忆并标出出处；`ws: null` 且有会话 id →
 *   那个会话的日记；其余进全局。
 * - **幂等**：跑完写 `migrated-to-v3` 标记；有标记就直接返回，不重复搬。
 * - **旧文件不删，改名进 `archive/`**：它们是源头，留着便于对账
 *   （`state.json` → `archive/state.v1.json`，v2 的落地文件按原相对路径放进 `archive/` 下）。
 */
import { readdirSync, rmdirSync } from 'node:fs'
import path from 'node:path'
import {
  archiveDir,
  archiveFile,
  fileExists,
  legacyMigrationFile,
  migrationFile,
  readJson,
  readZstdLines,
  rootDir,
  sessionSummaryFile,
  writeTextAtomic,
} from './layout.js'
import {
  parseSnapshotLine,
  parseStoredEntry,
  parseStoredFile,
  renderSessionSummary,
  type StoredEntry,
} from './entries.js'
import { savePersonaState, saveSession } from './store.js'
import { LEGACY_SESSION } from 'dsh-mind-core'

/** 老档案里我们真正要读的部分（其余字段忽略，不做校验——读不懂的条目会被丢掉并报数）。 */
interface LegacyArchive {
  format?: number
  mind?: LegacyMind
}

interface LegacyMind {
  persona?: unknown
  baseline?: unknown
  stats?: unknown
  memory?: {
    short?: unknown[]
    /** v1 的长期库。 */
    long?: unknown[]
    /** v2 把 `long` 改名叫 `global`，也读。 */
    global?: unknown[]
    /** v2 的本会话日记。 */
    session?: unknown[]
    forgotten?: unknown[]
    updatedAt?: number
  }
}

export interface MigrationCounts {
  /**
   * 落进各会话 `memory.jsonl.zst` 的条数（**全部**）。
   *
   * 2026-11-26 改型之后没有"全局层 / 短期层"了，所以早先那三个数
   * （`global` / `workspace` / `short`）合成了一个：所有记忆都在会话里。
   */
  session: number
  /** 其中归到 `legacy` 会话的条数（老档案里没有会话归属的那批）。 */
  legacy: number
  /** 建了记忆的会话 id。 */
  sessions: string[]
  /** 读不懂、被丢掉的条数（要报出来，不能悄悄少）。 */
  dropped: number
  /** 这次成功写下的快照文件数（不含简介 `.md` 与标记）。 */
  files: number
}

export interface MigrationResult {
  migrated: boolean
  note: string
  counts: MigrationCounts
  /** 这批老数据是从哪一代搬来的。 */
  from: 'v1' | 'v2' | 'none'
}

const EMPTY: MigrationCounts = { session: 0, legacy: 0, sessions: [], dropped: 0, files: 0 }

/** v2 落地文件的路径（v3 的 layout 已经不再产出它们，所以在这里就地算出来）。 */
function legacyPaths(dir: string): {
  globalMemory: string
  globalPersona: string
  short: string
  sessions: string
  mirror: string
  v1Mirror: string
} {
  const root = rootDir(dir)
  return {
    globalMemory: path.join(root, 'global', 'memory.json'),
    globalPersona: path.join(root, 'global', 'persona.json'),
    short: path.join(root, 'short'),
    sessions: path.join(root, 'sessions'),
    mirror: path.join(root, 'mirror', 'memory.md'),
    v1Mirror: path.join(root, 'memory.md'),
  }
}

/** 列出某个目录下的 `.json` 文件名（目录不在就空数组）。 */
function jsonNames(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return []
  }
}

/**
 * 列出某个目录下的 `.jsonl.zst` 文件名（目录不在就空数组）。
 *
 * 为什么还要这一条：`jsonNames` 只认 v2 states.json 时代的散落 `.json`，
 * 而 v3 已经把短期层写成了 zstd 快照（`short/<工作区键>.jsonl.zst`）。
 * 只看 `.json` 的话，**从 v3 升级上来的用户那批文件一个都读不到**。
 */
function zstdNames(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.jsonl.zst'))
  } catch {
    return []
  }
}

/** v2 的档案（`state.json`）是不是已经带上了 v2 的字段名。 */
function isV2Archive(mind: LegacyMind | undefined): boolean {
  return mind !== undefined && (Array.isArray(mind.memory?.global) || Array.isArray(mind.memory?.session))
}

/**
 * 把老档案拆到 v3 布局（一行一份快照），并把退休的旧文件搬进 `archive/`。
 *
 * `stateDir` 是配置里的 `stateDir`（**目录**，与 `layout.ts` 的一套函数一致），
 * `archiveFile` 是旧 `state.json` 的路径。
 *
 * 名字写清楚是有代价换来的：这个参数原来叫 `raw`，调用方顺手把**档案的 JSON 文本**传了进来，
 * 于是标记与文件全落在一个乱路径、写入静默失败，看起来「迁移成功」其实什么都没落地。
 */
export function migrateToV3(args: { stateDir: string; archiveFile: string; now: number }): MigrationResult {
  const { stateDir, archiveFile: oldArchive, now } = args
  const marker = migrationFile(stateDir)
  const legacy = legacyPaths(stateDir)

  if (fileExists(marker)) {
    return { migrated: false, note: '迁移标记已在（migrated-to-v3），跳过', counts: EMPTY, from: 'none' }
  }

  const shortNames = jsonNames(legacy.short)
  // v3 留下的 zstd 快照也算"有旧档案要搬"——不算的话，一份只有 `short/*.jsonl.zst`
  // 的档案会在下面被判成"没有可读的旧档案"直接返回，那批条目就永远读不上来了。
  const zstdShortNames = zstdNames(legacy.short)
  const sessionNames = readdirSyncCatch(legacy.sessions)
  const v2Files =
    (fileExists(legacy.globalMemory) ? 1 : 0) +
    (fileExists(legacy.globalPersona) ? 1 : 0) +
    shortNames.length +
    zstdShortNames.length +
    sessionNames.length

  const archive = readJson<LegacyArchive>(oldArchive)
  const mind: LegacyMind | undefined =
    archive === undefined || archive === null ? undefined : (archive.mind ?? (archive as unknown as LegacyMind))

  if (mind === undefined && v2Files === 0) {
    return { migrated: false, note: '没有可读的旧档案，按空档案起步', counts: EMPTY, from: 'none' }
  }

  const from: 'v1' | 'v2' = v2Files > 0 || isV2Archive(mind) ? 'v2' : 'v1'
  const memory = mind?.memory ?? {}
  const counts: MigrationCounts = { ...EMPTY, sessions: [] }

  let failed = 0
  const ok = (wrote: boolean): void => {
    if (wrote) counts.files += 1
    else failed += 1
  }

  // ---------------------------------------------------------------- 归位：一条一条找到它的家
  //
  // 2026-11-26 改型：记忆只有一棵树（工作区 1:N 会话，会话 1:N 记忆）。
  // 所以这里只做一件事：把老数据里的每一条，**按它原本的会话归属**放进 `perSession`。
  // 找不到会话归属的一律进 `LEGACY_SESSION`——那是诚实的标注（"早先的"），
  // 不是编造，而且用户看得见、查得到、删得掉。
  const perSession = new Map<string, Map<string, StoredEntry>>()
  const addSession = (sessionId: string, entry: StoredEntry): void => {
    const bucket = perSession.get(sessionId) ?? new Map<string, StoredEntry>()
    // 同一个 id 先到先得：落地文件里那一份更接近"那个会话自己写下的样子"
    if (!bucket.has(entry.id)) bucket.set(entry.id, entry)
    perSession.set(sessionId, bucket)
  }
  /** 把一个条目归位：它自己说了算，说不出来就进 legacy。 */
  const place = (item: unknown, fallbackSession?: string): void => {
    const entry = parseStoredEntry(item, fallbackSession)
    if (entry === null) {
      counts.dropped += 1
      return
    }
    addSession(entry.sessionId, entry)
  }

  if (mind !== undefined) {
    // 旧档案是 v1 形状（`long`），但这份文件也可能已经是 v2 形状（`global`）——
    // 两种都读：一份「升级到一半」的档案不能在这一步丢掉记忆（本机就真发生过）。
    const longItems = [
      ...(Array.isArray(memory.long) ? memory.long : []),
      ...(Array.isArray(memory.global) ? memory.global : []),
    ]
    for (const item of longItems) {
      const o = (item ?? {}) as Record<string, unknown>
      const ws = o['ws']
      const own = typeof o['sessionId'] === 'string' ? o['sessionId'].trim() : ''
      // 这条是"某个会话写的"就归那个会话；否则归 legacy。
      // `ws` 只当工作区标记留着（它本身就是"那个会话绑在哪个项目"的冗余），不再决定归属。
      const entry = parseStoredEntry(item, own !== '' ? own : undefined)
      if (entry === null) {
        counts.dropped += 1
        continue
      }
      if (typeof ws === 'string' && ws !== '') entry.ws = ws
      // 老档案里 `ws` 缺省的那些：当年没有这个概念，如实标注，不替历史编
      if (ws === undefined) entry.legacy = true
      addSession(entry.sessionId, entry)
    }

    // v2 聚合档案里的本会话日记（v1 没有这一层）。
    for (const item of Array.isArray(memory.session) ? memory.session : []) {
      const o = (item ?? {}) as Record<string, unknown>
      const own = typeof o['sessionId'] === 'string' && o['sessionId'].trim() !== '' ? o['sessionId'].trim() : ''
      place(item, own !== '' ? own : undefined)
    }
  } else {
    // 聚合档案读不出来：退回 v2 的落地文件（那时它们是唯一的副本）
    const parsed = parseStoredFile(readJson<unknown>(legacy.globalMemory))
    for (const entry of parsed.entries) addSession(entry.sessionId, entry)
    counts.dropped += parsed.dropped
  }

  // v2 的会话日记文件：不管聚合档案在不在都读——它按会话分文件，聚合档案只装着最后那一段。
  for (const name of sessionNames) {
    const sessionId = name
    const parsed = parseStoredFile(readJson<unknown>(path.join(legacy.sessions, name, 'memory.json')), sessionId)
    counts.dropped += parsed.dropped
    for (const entry of parsed.entries) addSession(sessionId, entry)
  }

  // ---------------------------------------------------------------- 老短期层里的东西
  //
  // 那一层是按工作区分文件的，**条目本身不知道自己是哪个会话写的**。
  // 所以它们全部归到 `legacy` 会话：比塞进某个猜出来的会话诚实得多。
  // 工作区标记留着（`ws`），检索时仍然能按"这个项目"降权排序。
  const shortFallback: StoredEntry[] = []
  if (mind !== undefined) {
    for (const item of Array.isArray(memory.short) ? memory.short : []) {
      const o = (item ?? {}) as Record<string, unknown>
      const ws = typeof o['ws'] === 'string' ? o['ws'] : ''
      const entry = parseStoredEntry(item, LEGACY_SESSION)
      if (entry === null) {
        counts.dropped += 1
        continue
      }
      if (ws !== '') entry.ws = ws
      shortFallback.push(entry)
    }
  } else {
    for (const name of shortNames) {
      const raw = readJson<Record<string, unknown>>(path.join(legacy.short, name))
      const parsed = parseStoredFile(raw, LEGACY_SESSION)
      counts.dropped += parsed.dropped
      if (parsed.entries.length === 0) continue
      shortFallback.push(...parsed.entries)
    }
  }

  // v3 布局遗留的 `short/<工作区键>.jsonl.zst`：**上面那段一个都读不到**——
  // 它只找 v2 时代散落的 `*.json`，而 v3 把短期层写成了 zstd 快照。
  // 于是"从 0.1.x / 0.2.0 升级上来"的用户（正是绝大多数）那批老条目会一直躺在盘上没人读。
  // 2026-11-26 实测：升级之后 `/mind show` 里空空如也，文件却好端端在那儿。
  //
  // 这里按 zstd 快照再扫一遍，同样归到 `legacy` 会话——它们记的是"某个工作区手边的事"，
  // 没有会话归属，不能冒充是某一段对话说的。文件读不动就当没有（升级不因坏文件卡住）。
  for (const name of zstdShortNames) {
    const read = readZstdLines(path.join(legacy.short, name))
    if (read.error !== undefined) {
      counts.dropped += 1
      continue
    }
    // 每个文件是一串快照行，只认最后一行（跟运行时读盘同一条规矩）。
    const last = read.lines.at(-1)
    if (last === undefined) continue
    const parsed = parseSnapshotLine(last, LEGACY_SESSION)
    if (parsed.snapshot === null) {
      counts.dropped += 1
      continue
    }
    counts.dropped += parsed.dropped
    shortFallback.push(...parsed.snapshot.entries)
  }

  for (const entry of shortFallback) addSession(entry.sessionId, entry)
  // 人设 / 基线 / 统计 / 遗忘名单：聚合档案优先，其次是 v2 的落地副本
  const landedPersona = readJson<Record<string, unknown>>(legacy.globalPersona)
  const personaSource =
    mind !== undefined
      ? { persona: mind.persona ?? null, baseline: mind.baseline ?? null, stats: mind.stats ?? null, forgotten: memory.forgotten }
      : landedPersona !== undefined && landedPersona !== null
        ? {
            persona: landedPersona['persona'] ?? null,
            baseline: landedPersona['baseline'] ?? null,
            stats: landedPersona['stats'] ?? null,
            forgotten: landedPersona['forgotten'],
          }
        : { persona: null, baseline: null, stats: null, forgotten: undefined }

  // 遗忘名单必须跟着走：丢了它，被明确要求忘掉的东西下次就会自己冒出来。
  // 名字表在 v1 的档案里只见过字符串；但老档案是别人手也能改的东西，见过 `{ id }` 这种写法，
  // 所以两种都认——把 id 抠出来就行，认不出形状的那条丢掉（总比整份遗忘名单丢了强）。
  const forgotten = (Array.isArray(personaSource.forgotten) ? personaSource.forgotten : [])
    .map((item: unknown): string => {
      if (typeof item === 'string') return item.trim()
      if (typeof item === 'object' && item !== null) {
        const id = (item as { id?: unknown }).id
        if (typeof id === 'string') return id.trim()
      }
      return ''
    })
    .filter((id) => id !== '')

  // ---------------------------------------------------------------- 落盘
  // 写失败以前是静默的（`writeTextAtomic` 只返回 boolean，没人看），
  // 结果就是「迁移报告成功、一个文件都没落地」。这里把失败数记下来，写进 note 与标记文件。
  ok(
    savePersonaState(
      stateDir,
      { persona: personaSource.persona, baseline: personaSource.baseline, stats: personaSource.stats, memory: { forgotten } },
      now,
      { reason: 'migrate' },
      { migratedAt: now },
    ),
  )
  // 所有记忆都在会话里：一个会话一份文件，没有第二处落脚点。
  for (const [sessionId, bucket] of perSession) {
    const entries = [...bucket.values()]
    counts.session += entries.length
    if (sessionId === LEGACY_SESSION) counts.legacy += entries.length
    ok(saveSession(stateDir, sessionId, entries, now, { reason: 'migrate' }))
    if (!writeTextAtomic(sessionSummaryFile(stateDir, sessionId), renderSessionSummary(entries, now, sessionId))) failed += 1
    counts.sessions.push(sessionId)
  }
  counts.sessions.sort()

  // 短期层已删（2026-11-26）：`legacy.short` 里的东西按会话归位，
  // 归不到会话的一律进 `legacy` 会话（见上面 `perSession` 的兜底）。
  // 这里不再单独保存一份 `short/<工作区>`——那个落脚点在树里没有位置。

  // ---------------------------------------------------------------- 退休的旧文件
  // 只改名不删除：它们是源头，出问题还能翻回来对。目标已存在时不覆盖（`archiveFile` 的规矩）。
  const box = archiveDir(stateDir)
  const retire = (source: string, target: string): void => {
    if (!archiveFile(source, target)) failed += 1
  }
  retire(oldArchive, path.join(box, 'state.v1.json'))
  retire(legacy.globalMemory, path.join(box, 'global', 'memory.json'))
  retire(legacy.globalPersona, path.join(box, 'global', 'persona.json'))
  for (const name of shortNames) retire(path.join(legacy.short, name), path.join(box, 'short', name))
  for (const name of sessionNames) {
    retire(path.join(legacy.sessions, name, 'memory.json'), path.join(box, 'sessions', name, 'memory.json'))
  }
  retire(legacyMigrationFile(stateDir), path.join(box, 'migrated-to-v2'))
  // 两份"给人看的镜像"也退休：v3 只留 `global/summary.md` 与会话目录里的 `summary.md`
  retire(legacy.mirror, path.join(box, 'mirror', 'memory.md'))
  retire(legacy.v1Mirror, path.join(box, 'memory.v1.md'))

  // 镜像目录搬空之后只剩个空壳，顺手收掉：v3 的布局里压根没有 `mirror/` 这一层，
  // 留一个空目录会让人以为镜像还在。里面要是有用户自己放的东西就留着——不影响迁移结果。
  try {
    rmdirSync(path.dirname(legacy.mirror))
  } catch {
    // 目录不存在 / 非空 / 权限不够：都不算迁移失败
  }

  const note =
    `按 v3 布局写成快照：记忆 ${counts.session} 条，分在 ${counts.sessions.length} 个会话里` +
    (counts.legacy > 0 ? `（其中 ${counts.legacy} 条找不到原来的会话，归到「早先的」）` : '') +
    (counts.dropped > 0 ? `，另有 ${counts.dropped} 条读不懂被丢掉` : '') +
    (failed > 0 ? `，有 ${failed} 处没写进去（看看 stateDir 是不是可写）` : '') +
    `。旧档案已改名进 archive/，没有删。`

  if (!writeTextAtomic(marker, `${new Date(now).toISOString()}\n来源：${from}\n${note}\n`)) failed += 1
  return { migrated: true, note, counts, from }
}

/** 列出会话目录名（目录不在就空数组；不要让它把迁移整个炸掉）。 */
function readdirSyncCatch(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/**
 * 旧名字，保留给调用方与测试。
 *
 * 它现在搬的是 **v1/v2 → v3**（`migrateToV3`），不再是"→ v2"。
 */
export const migrateV1 = migrateToV3
