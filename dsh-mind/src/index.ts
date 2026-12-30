/**
 * dsh-mind · Host 半边
 *
 * 把内核（`mind-core`，与 agent 无关的纯逻辑）接到 DSH 上。这一层只做四件事：
 *
 * 1. **接线**：把宿主服务取出来，把投影 / 提示词 / 工具 / 命令挂上去；
 * 2. **翻译**：把 DSH 的事件形状翻成内核认的 `SessionEventLike`（其实形状一致，主要是类型）；
 * 3. **跨会话**：会话起点接管人设与长期记忆，会话过程中把变化写回档案；
 * 4. **容错**：任何一步失败都只降级——**少一个情感插件，不能影响用户聊天**。
 *
 * 三条不可破的纪律：
 * - 所有事件回调与注入函数都包 try/catch，绝不向上抛；
 * - 状态只由会话日志派生（`applyEvent` 纯函数），这一层**不许**直接改状态；
 * - 不在 `agent/turn-stopping` 这类 serial 且会被 await 的地方做任何慢事。
 */

import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  KIND_LABEL,
  LEGACY_SESSION,
  SEGMENT_LIMITS,
  adoptKernel,
  applyNote,
  describeEntry,
  finalize,
  findEntries,
  forgetEntries,
  legacyProfileFromDoc,
  normalizePersist,
  rollbackKernel,
  toPersist,
  userCorpus,
  type MemoryEntry,
  type MemoryState,
  type CategoryNotes,
  type MindPersist,
  type MindState,
  type MindStats,
  type SelfIntro,
} from 'mind-core'
import { Config, describeConfig, flag, str, toTunables, type MindConfig } from './config.js'
import { mindCommand, type CommandDeps } from './commands.js'
import { personaText, realtimeText, registerPersonaSection, registerRealtimeContext } from './inject.js'
import { configureLogger, logger } from './log.js'
import { loadArchive, memoryForPersist, personaFile, signature, stateDir } from './persist.js'
import { readPersonaKernel, writePersonaTemplate } from './persona-md.js'
import { hasZod, registerProjection, stateOfVia } from './projection.js'
import { registerSettingsBridge } from './settings-bridge.js'
import { INNER_NOTE_TOOL, forgetTool, innerNoteTool, recallTool } from './tools.js'
import type { CrossSessionResult } from './tools.js'
import {
  service,
  warn,
  type CommandsService,
  type HostEvent,
  type MindContext,
  type SessionProjectionsService,
  type SystemPromptService,
  type ToolsService,
} from './host.js'

/** Cordis 插件身份：模块上只有 name / inject / Config / apply 会被读。 */
export const name = 'dsh-mind'

/**
 * 硬依赖：缺任何一个就静默不激活。
 *
 * 这是刻意的——**少一个情感插件，不能影响用户聊天**。
 * 只声明"稳定服务"，后注册的服务（如 `remote.xxx`）一律用 `ctx.get()` 取，
 * 否则守卫会永久停在 pending（`@deepseek-ai/dsh-agent-loop` 的已知陷阱）。
 */
export const inject = ['systemPrompt', 'sessionProjections']

export { Config }
export type { MindConfig }

// ─────────────────────────────────────────────────────────
// 给测试与工具用的再导出
//
// 打包之后 `lib/` 里只剩这一个文件（内核与依赖都内联进来了），测试没法再按内部路径
// `import '../lib/tools.js'`。这些符号本来就是"写第二个 adapter 会用到的东西"，
// 所以放在公共出口是合理的——顺手也让 adapter 作者少翻源码。
// ─────────────────────────────────────────────────────────
export { CONFIG_FIELDS, CONFIG_GROUPS, configCatalog, derefConfigValues, describeConfig, flag, num, str, toTunables } from './config.js'
export {
  MIND_PACKAGE_NAME,
  MISSING_SETTINGS_REASON,
  SETTINGS_ROUTE_PREFIX,
  RouteFailure,
  createSettingsApi,
  entryIdCandidates,
  fenceWith,
  handleSettingsRequest,
  isSettingsConflict,
  makeSettingsFace,
  methodOfPath,
  ownEntryId,
  registerSettingsBridge,
  resolveSettingsNamespace,
  serviceVia,
} from './settings-bridge.js'
export { PROJECTION_KEY, STATE_KEYS, STATE_VERSION, registerProjection, stateOf } from './projection.js'
// 2026-11-29：`decide`（决策通道）与 `proactive`（主动开口）两个模块整个删了，不再对外导出。
export { FORGET_TOOL, INNER_NOTE_TOOL, RECALL_TOOL, forgetTool, innerNoteTool, recallTool } from './tools.js'
export type { CrossSessionOptions, CrossSessionRecall, CrossSessionResult } from './tools.js'
export { parsePersonaText, readPersonaKernel, writePersonaTemplate } from './persona-md.js'
export { personaText, realtimeText, registerPersonaSection, registerRealtimeContext } from './inject.js'
// 人格初始化的纯逻辑：全部是无副作用的函数（问什么、怎么拼提示词、怎么校验、兜底怎么拼）。
// 导出是为了两件事：测试能单独验它们，以及换 adapter 时能复用同一份口径。
export {
  INIT_QUESTIONS,
  buildSystemPrompt,
  buildUserPrompt,
  checkDoc,
  fallbackDoc,
  gatherMaterial,
  generateDoc,
} from './persona-init.js'
export { extract, loadArchive, memoryForPersist, personaFile, signature, stateDir } from './persist.js'
export {
  archiveDir,
  archiveFile,
  ensureDirFor,
  fileExists,
  globalDir,
  globalMemoryFile,
  globalPersonaFile,
  globalSummaryFile,
  legacyMigrationFile,
  listSessionIds,
  logFile,
  migrationFile,
  readJson,
  readText,
  readZstdLines,
  rootDir,
  safeKey,
  sessionDir,
  sessionMemoryFile,
  sessionSummaryFile,
  sessionsDir,
  trashDir,
  trashFile,
  writeJsonAtomic,
  writeTextAtomic,
  writeZstdLines,
  type ZstdLinesResult,
} from './layout.js'
// 上面那一段是**再导出**（测试要从包入口拿到它们），名字并不在本文件作用域里；
// 这里才是本文件自己要用的那几个。
import { listSessionIds, migrationFile, readText, sessionSummaryFile, sessionsDir } from './layout.js'
// 同样是"再导出 + 自己还要用"：`migrateV1` 要在启动时跑一次。
import { migrateToV3 } from './migrate.js'
// 运行期把三层记忆写成快照（`global/`、`short/`、`sessions/`）。
import {
  clearSessions,
  collectMemoryIds,
  loadSession,
  loadTrash,
  markTrashRestored,
  purgeTrash,
  trashGone,
  type TrashedEntry,
  savePersonaState,
  saveSession,
  selectSessionsBySummary,
  toStored,
} from './store.js'
// 2026-12-04：`logFile` 上面那段虽然 re-export 了它，但**名字不在本文件作用域里**。
// 「打开日志文件夹」要真算路径，所以这里单独 import 一次。
import { logFile } from './layout.js'
import { type SnapshotReason, type StoredEntry } from './entries.js'
import {
  INIT_QUESTIONS,
  fallbackDoc,
  gatherMaterial,
  generateDoc,
  type InitAnswers,
} from './persona-init.js'
export { migrateToV3, migrateV1, type MigrationCounts, type MigrationResult } from './migrate.js'
// "回收站留多少条"这个常数：测试要拿它断言，别在测试里写死数字（写死了就会跟实现漂）
// （`SNAPSHOT_KEEP` 早就在上面那一组再导出里了，别再来一条。）
export { TRASH_KEEP } from './store.js'
// 2026-11-29：`appendActions` / `loadActions` / `actionsFile` 不再导出——动作日志不做了。
// `actionsFile` 留在 `layout.ts` 里（路径函数本身没错，留着给迁移/清理认老文件用），
// 只是不再从包入口暴露。
export {
  asWorkspaceEntry,
  clearSessions,
  collectMemoryIds,
  loadGlobal,
  loadPersonaState,
  loadSession,
  loadTrash,
  markTrashRestored,
  purgeTrash,
  savePersonaState,
  saveSession,
  saveTrash,
  selectSessionsBySummary,
  toStored,
  trashGone,
  type PersonaSnapshotSource,
  type SessionSelection,
  type SnapshotWriteOptions,
  type WritableEntry,
} from './store.js'
export {
  SNAPSHOT_KEEP,
  SNAPSHOT_REASONS,
  STORE_VERSION,
  entryLine,
  parseSnapshotLine,
  parseStoredEntry,
  parseStoredFile,
  renderGlobalSummary,
  renderSessionSummary,
  wrapSnapshot,
  type SnapshotReason,
  type StoredEntry,
  type StoredFile,
  type StoredSnapshot,
} from './entries.js'

/**
 * 两段式跨会话检索的适配层实现：先按简介选会话，再只进选中的那几个读最后一份快照。
 *
 * 抽成不依赖 Cordis 的纯函数（只要数据目录与当前会话 id），是为了能直接测；
 * 它不改任何状态，也不写盘。
 *
 * 分页**不在这里做**：要先 `recall` 打分才知道"共几条命中"，所以 `page`/`pageSize`
 * 只回显（`page` 用于排查，`pageSize` 留给工具切命中）。`total` 是搬来的候选条目数，
 * 不是命中数。
 */
/**
 * 把用户/模型给的会话 id 归一成磁盘上真实存在的那一个。
 *
 * 为什么要容错：工具结果里显示的是**短 id**（`shortSessionId` 只露 8 位），用户从输出里
 * 复制的就是那 8 位，直接拿去查会查不到。所以这里先精确匹配，再退回前缀匹配。
 * 前缀命中多个就如实报"有歧义"，不猜——猜错等于读错了别人的会话。
 */
export function resolveSessionId(
  raw: string,
  asked: string,
): { id: string; reason?: never } | { id?: never; reason: 'not-found' | 'ambiguous' | 'empty' } {
  const trimmed = asked.trim()
  if (trimmed === '') return { reason: 'empty' }
  const ids = listSessionIds(raw)
  if (ids.includes(trimmed)) return { id: trimmed }
  // 短 id：`abc12345` 能匹配 `session-abc12345-…`
  const hits = ids.filter((id) => id.includes(trimmed) || shortId(id) === trimmed)
  if (hits.length === 1) return { id: hits[0] as string }
  if (hits.length === 0) return { reason: 'not-found' }
  return { reason: 'ambiguous' }
}

/** 会话 id 去掉固定前缀后的前 8 位（跟工具输出里显示的一致）。 */
function shortId(id: string): string {
  const bare = id.startsWith('session-') ? id.slice('session-'.length) : id
  return bare.slice(0, 8)
}

/**
 * 列出有哪些会话记忆可读：id、条目数、简介的第一句。
 *
 * 这是给**模型**用的（`/mind sessions` 是给人看的命令，模型调不到）。
 * 它不知道有哪些会话，就没法自己挑着读——这是"跨会话读取"缺的另一半。
 */
export function listSessionMemories(
  raw: string,
  currentSessionId: string,
): { id: string; short: string; count: number; gist: string; isCurrent: boolean }[] {
  const out: { id: string; short: string; count: number; gist: string; isCurrent: boolean }[] = []
  for (const id of listSessionIds(raw)) {
    let count = 0
    try {
      count = loadSession(raw, id).entries.length
    } catch {
      // 读不动就报 0 条，但会话本身仍列出来（简介可能还能读）
    }
    const summary = (readText(sessionSummaryFile(raw, id)) ?? '').trim()
    // 简介第一句就够指认了，整份塞进去会把工具结果撑爆
    const gist = summary.split('\n').find((line) => line.trim() !== '' && !line.startsWith('#'))?.trim() ?? ''
    out.push({ id, short: shortId(id), count, gist, isCurrent: id === currentSessionId })
  }
  return out
}

/**
 * 跨会话检索（纯函数：只要数据目录与当前会话 id，方便直接测）。
 *
 * 两种模式：
 * - **指定会话**（`sessionId` 给了）：直接读那一份，不走"先看简介再猜"。这是用户明确要的
 *   场景——他贴一个会话 id 过来，它就能去读那个会话。
 * - **两段式**（默认）：先按简介挑最像的几个，再进去查。
 *
 * 分页不在这里做：要先打分才知道"共几条命中"，所以 `page` 只用回显。
 */
export function crossSessionRecall(
  raw: string,
  currentSessionId: string,
  query: string,
  page: number,
  pageSize: number,
  sessionLimit = 5,
  sessionId?: string,
): CrossSessionResult {
  // ── 指到具体某个会话：直接读，不猜 ──
  if (sessionId !== undefined && sessionId.trim() !== '') {
    const resolved = resolveSessionId(raw, sessionId)
    if (resolved.id === undefined) {
      return {
        entries: [],
        lookedAt: 0,
        entered: [],
        page,
        total: 0,
        reason: resolved.reason === 'ambiguous' ? 'ambiguous-session' : 'no-such-session',
      }
    }
    const entries: MemoryEntry[] = []
    try {
      // 只看最后一行快照：会话记忆可修订，早先的快照是历史。
      for (const entry of loadSession(raw, resolved.id).entries) entries.push(entry)
    } catch {
      // 读不动就返回空，让调用方如实说"读不到"
    }
    void pageSize
    return { entries, lookedAt: 1, entered: [resolved.id], page, total: entries.length }
  }

  if (currentSessionId === '') {
    return { entries: [], lookedAt: 0, entered: [], page, total: 0, reason: 'no-session' }
  }
  const selection = selectSessionsBySummary(raw, query, sessionLimit, currentSessionId)
  const entries: MemoryEntry[] = []
  for (const id of selection.entered) {
    try {
      // 只看最后一行快照：会话记忆可修订，早先的快照是历史，不是"现在的内容"。
      for (const entry of loadSession(raw, id).entries) entries.push(entry)
    } catch {
      // 读不动就跳过这个会话：宁可少给几条，也不要毁掉整次检索。
    }
  }
  // 命中分页在工具里（打完分才切），这里不按 pageSize 切条目。
  void pageSize
  return { entries, lookedAt: selection.lookedAt, entered: selection.entered, page, total: entries.length }
}

/** 落盘去抖窗口（毫秒）。状态变化很频繁，写盘不能跟着走。 */
const SAVE_DEBOUNCE_MS = 1200

interface AgentLike {
  id?: string
  ctx?: MindContext
  session?: unknown
}

/** 会话标识：优先 `session.id`，实在没有就退到一个固定键（单会话场景够用）。 */
function sessionKey(session: unknown): string {
  const id = (session as { id?: unknown } | null)?.id
  return typeof id === 'string' && id !== '' ? id : 'default'
}

/**
 * 按遗忘名单过一遍。
 *
 * 名单是"划掉过什么"的权威记录，而且**必须两边都照它过滤**：
 * - 会话起点（`adoptPersist`）：不然刚被划掉的条目会在这段对话里复活；
 * - 写档案前（`rebuild`）：不然下一次落盘又把它写回去。
 *
 * 为什么不能只靠"删掉"：手工遗忘（`/mind forget`）是宿主侧动作，不经过会话日志，
 * 而会话状态只能由日志派生——名单是这两种遗忘（人替它忘 / 它自己忘）的交汇点。
 */
function withoutForgotten(memory: MemoryState): MemoryState {
  const ids = new Set(memory.forgotten)
  if (ids.size === 0) return memory
  const entries = memory.entries.filter((entry) => !ids.has(entry.id))
  if (entries.length === memory.entries.length) return memory
  // 名单是权威：一条被划掉的记忆不许在任何地方复活。
  // （只有一张表了，所以不存在"漏了某一层"这种事——那类事故在这个文件里出过两次。）
  return { ...memory, entries }
}

/**
 * 只留"别处"的记忆视图，给命令层用。
 *
 * `/mind remember|forget` 面对的是**别处那些会话**：这一段自己的记忆要删，
 * 得让它自己走 `forget_memory`（那次调用会落进日志，折叠时才算数）。
 * 所以列表与检索都只看别处；删依然按 id 删（id 来自别处，只影响它自己）。
 */
function globalOnly(memory: MemoryState, currentSession = ''): MemoryState {
  return { ...memory, entries: memory.entries.filter((entry) => entry.sessionId !== currentSession) }
}

/**
 * 把盘上**所有会话**的记忆读成一张表。
 *
 * 命令层（`/mind show`、`/mind forget`、`/mind remember`…）面对的是"别的会话说过什么"，
 * 而记忆是按会话分文件存的：只读启动时接管进来的那一份，看到的永远是旧快照——
 * 别的会话刚写下的东西它一无所知（2026-11-26 实测：`/mind forget elsewhere 1` 报 0 条）。
 * 所以命令层每次现读：一个会话一份，按 id 排序保证结果可复现。
 *
 * 读不动的文件跳过——一个坏文件不该让整条命令报错。
 */
function allSessionsMemory(archive: MemoryState, raw: string): MemoryState {
  const merged = new Map<string, MemoryEntry>()
  for (const entry of archive.entries) merged.set(entry.id, entry)
  for (const sessionId of listSessionIds(raw)) {
    try {
      for (const entry of loadSession(raw, sessionId).entries) {
        if (!merged.has(entry.id)) merged.set(entry.id, entry)
      }
    } catch {
      /* 读不动就跳过这一份：命令要能用，不能因为一个坏文件整条失败 */
    }
  }
  return {
    entries: [...merged.values()].filter((entry) => !archive.forgotten.includes(entry.id)),
    digested: archive.digested ?? [],
    pendingSignals: archive.pendingSignals,
    forgotten: archive.forgotten,
    updatedAt: archive.updatedAt,
  }
}

/**
 * 插件入口。
 *
 * @param ctx 插件作用域（root）。每-agent 的东西一律在 `agent/created` 里用 `agent.ctx` 注册。
 * @param config patch 里给的配置（可能是 `{}`、可能缺键，按默认补齐）
 */
export async function apply(ctx: MindContext, config?: MindConfig): Promise<void> {
  const now0 = Date.now()

  /**
   * 这几个是**可变的**（2026-12-04 起）。
   *
   * 原来都是 `const`：配置只在启动那一刻读一次。那对"改设置立即生效"是够的——
   * 值的变化由宿主自己广播；但「重置全部配置」会一次改掉很多项，
   * 而 `tunables` 是**算出来的快照**，不重算就会"重置了但行为没变"。
   */
  let enabled = flag(config, 'enabled')
  // 「开启记忆」（2026-11-26）：关掉就完全不记——不写入、不检索、注入里也不报数。
  // 默认**关**：记忆会长期保存它对你的判断，该由用户自己决定开不开，而不是装上就开始记。
  let memoryOn = flag(config, 'memoryEnabled')
  // 「允许跨会话读取」：关掉时 `recall_memory` 只看得到当前这一段。
  let crossSessionOn = flag(config, 'memoryCrossSession')
  let tunables = toTunables(config)

  /**
   * 把一份**新的配置值**重新灌进上面那几个变量。
   *
   * `raw` 是设置服务里那条记录的值（可能是 `{}`、可能缺键）。
   * 只在「重置全部配置」之后调一次——平时单项改动由宿主广播，不用走到这里。
   */
  const applyConfigFrom = (raw: unknown): void => {
    const next = (raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as MindConfig
    enabled = flag(next, 'enabled')
    memoryOn = flag(next, 'memoryEnabled')
    crossSessionOn = flag(next, 'memoryCrossSession')
    tunables = toTunables(next)
  }

  /** 命令层的依赖面（`/mind` 与设置页的「清空所有记忆」共用，见下面赋值的说明）。 */
  let commandDeps: CommandDeps | undefined
  // **根目录**（不是某个文件）。v2 这里给的是 `stateFile(...)`，也就是 `state.json` 的**文件路径**，
  // 而 `layout.ts` 的那套函数又把它当目录拼了一层，于是落地文件全落到 `<根>/state.json/global/…`——
  // `state.json` 本身是个文件，ENOTDIR，原子写静默返回 false。结果：v2 的"落地那份"在运行期
  // **一份都没更新过**，只有 `state.json` 与 md 镜像是活的——"前后不一致"就是这么来的。
  // v3 一律只传根目录，一个都不例外。
  const root = str(config, 'stateDir')
  const kernelPath = personaFile(str(config, 'personaPath'))
  /** 旧聚合档案（v2/v1 的 `state.json`）：只在迁移那一次读它，之后它会被改名进 `archive/`。 */
  const legacyArchive = path.join(stateDir(root), 'state.json')
  // 「下次启动清空」标记。
  //
  // 为什么清档案要留一个标记而不是当场删文件：正在跑的会话**会把状态写回档案**
  // （记忆是从日志折叠出来的，`flush` 一有机会就落盘），所以中途删文件、清档案，
  // 都会被它当场写回来。只有在**进程刚起来、还没有任何会话状态**的那一刻清，才作数。
  const resetMarker = path.join(stateDir(root), 'reset-once')
  // 调试日志同时落一份文件：headless 下 `ctx.logger` 通常没人接，
  // 光靠宿主日志就没法验证"注入到底有没有发生"。这份文件是**可验证性**的一部分。
  const debugOn = flag(config, 'debugLog')
  configureLogger(ctx, {
    verbose: debugOn,
    // **文件日志始终开**（`info`/`warn` 一定落盘），只有 `debug` 那档由 `debugLog` 控制。
    // 这条是踩出来的：原来 `file` 跟着 `debugLog` 走，而它默认 false，
    // 于是"日志看起来消失了"（`log/mind.log` 停在好几天前）——排查问题时最需要的那份证据没了。
    // 日志单独放 `log/` 子目录：和 state.json、persona.md 平铺在一起时它太不显眼。
    file: path.join(stateDir(root), 'log', 'mind.log'),
  })

  // ── 旧档案 → v3 布局（一次性、幂等）───────────────────────────
  //
  // 顺序很要紧：**先迁移，再读存档，最后才理 reset-once 标记**。
  // v2 的顺序是"先读、再清、最后迁移"，放到 v3 会出事：reset-once 刚把快照清空，
  // 紧接着迁移又把 `state.json` 里的旧记忆搬回来——那次"清空"当场失效。
  //
  // 迁移这一步**只读旧档案、只写新文件**，读完把旧文件改名进 `archive/`（不是删掉）。
  // 跑过一次就留下 `migrated-to-v3` 标记，之后不再进来。
  let loadNote = ''
  try {
    if (!existsSync(migrationFile(root))) {
      const migrated = migrateToV3({ stateDir: root, archiveFile: legacyArchive, now: now0 })
      loadNote = migrated.note
    }
  } catch (error) {
    // 迁移失败只降级：旧档案还在，新布局先当空的用，下次启动再试。
    warn(ctx, '[dsh-mind] 旧档案→v3 迁移失败（旧档案未动，下次启动再试）', error)
  }

  // ── 跨会话存档（v3：`global/persona.jsonl.zst` + `global/memory.jsonl.zst`）──
  const loaded = loadArchive(root, now0)
  let persist: MindPersist = loaded.persist
  loadNote = loadNote === '' ? loaded.note : `${loadNote}｜${loaded.note}`

  // reset-once 标记：按"没有存档"起步，并**立刻把空的快照写下去**。
  // 这一刻是**唯一**能清干净的时刻：还没有任何会话状态，也就没有东西会写回来。
  if (existsSync(resetMarker)) {
    const before = persist.memory.entries.length
    try {
      unlinkSync(resetMarker)
    } catch (error) {
      // 删不掉不是坏事：下次启动还会再清一次。
      warn(ctx, '[dsh-mind] 清不掉 reset-once 标记（下次启动会再清一次）', error)
    }
    persist = normalizePersist(undefined, now0)
    // 清空 = 往每个会话**追加一份空快照**（读取只认最后一行，所以这就是"从空开始"），
    // 旧记忆仍留在文件里可以翻回来对。
    const ok =
      clearSessions(root, now0) >= 0 &&
      savePersonaState(
        root,
        {
          persona: persist.persona,
          baseline: persist.baseline,
          stats: persist.stats,
          memory: { forgotten: [] },
        },
        now0,
        { reason: 'manual' },
      )
    loadNote = ok
      ? `按 reset-once 标记清空存档（原有 ${before} 条记忆；人设与记忆从空开始）`
      : 'reset-once 标记在，但空快照写不进去（原文件保留未动）'
  }

  let stats: MindStats = { ...persist.stats, sessions: persist.stats.sessions + 1 }

  // ── 人设内核文件（用户可编辑；首次运行给一份模板）────────────────
  const createdTemplate = writePersonaTemplate(kernelPath)
  const kernelFile = readPersonaKernel(kernelPath)
  if (kernelFile !== null && kernelFile.nonEmpty) {
    persist = { ...persist, persona: adoptKernel(persist.persona, kernelFile.patch, now0) }
  }

  logger.info(
    `[dsh-mind] 启动｜${loadNote}｜人设内核${kernelFile !== null && kernelFile.nonEmpty ? '已载入' : '为空（只用性情）'}${
      createdTemplate ? '｜已生成人设模板' : ''
    }｜${describeConfig(config, ctx.logger)}`,
  )

  const projections = service<SessionProjectionsService>(ctx, 'sessionProjections')
  if (projections === undefined) {
    warn(ctx, '[dsh-mind] 拿不到 sessionProjections，插件不激活（聊天不受影响）')
    return
  }

  /**
   * 刚生成 / 刚被用户改过的人格文档：等下一个投影事件接进活状态。
   *
   * ## 为什么要这么绕
   *
   * 会话状态由会话日志派生、**没有写入 API**（宿主只给 register / stateOf /
   * snapshot / checkpoint / restore / hydrate）。而人格是用户主动触发生成的
   * （`/mind init` 或设置页），他敲完就要看见效果。
   *
   * `adoptPersist` 只在投影 `init` 跑一次，所以"只写档案"等于告诉用户
   * "下个会话才生效"——他会以为坏了。所以走 `revive` 那条已经验证过的路子：
   * **文件写回 + 这里记一笔 + 投影的下一个事件把它并进活状态**。
   *
   * 这不算破坏可回放：磁盘影响状态，但同一个输入同一个输出，与 `/mind restore` 同性质。
   */
  interface PendingProfile {
    selfIntro: SelfIntro | null
    categoryNotes: CategoryNotes
    profileAt: number
  }
  let pendingDoc: { value: PendingProfile | null } = { value: null }

  /**
   * 设置桥的引用（`apply` 末尾才赋值，见 `registerSettingsBridge` 那一行）。
   *
   * 提前声明是因为**注入开关要实时读**：`config` 是 `apply()` 收到的启动快照，
   * 用户在设置页把它一关、宿主把值写进了 `cordis.patch.yml`，而我们的 `config`
   * 变量纹丝不动——于是"关掉了却还在注入"，且没有任何报错。
   *
   * 2026-12-07 实测抓到：设置页关掉「注入人设段」之后，
   * `cordis.patch.yml` 里明明写着 `injectPersona: false`，
   * 而插件日志照样打「人设段 220 字」。设置页那行"改完自动保存，不用重启"
   * 在那一刻是**假的**。
   */
  let bridgeRef: ReturnType<typeof registerSettingsBridge> | undefined

  /**
   * 「按当前开关同步工具清单」的句柄。
   *
   * 工具注册在 `ctx.inject(['tools'])` 的回调里，而 `agent/pre-step` 在外层——
   * 外层拿不到那个闭包，用这个盒子把函数递出来。
   */
  let syncToolsRef: (() => void) | undefined

  /**
   * 「最近活跃的那个会话」（2026-12-10）。
   *
   * 为什么需要它：投影的 `apply` 是**纯折叠**，拿不到会话对象（这是刻意的，
   * 状态必须只由日志派生）。而出处校验要读会话日志——那是宿主侧的东西。
   *
   * 做法与 `cachedModelSelection` 一致：在 `agent/pre-step` 上顺手记一笔。
   * 它不是"第二份状态"——它只是"最后碰过哪个会话"的指针，丢了就退回"校验不了就放行"。
   */
  let activeSession: { deriveMessages?: () => unknown } | undefined
  const currentSessionOf = (): { deriveMessages: () => unknown } | undefined => {
    const session = activeSession
    return session !== undefined && typeof session.deriveMessages === 'function'
      ? (session as { deriveMessages: () => unknown })
      : undefined
  }

  /**
   * 读一个布尔配置项的**当前值**。
   *
   * 顺序：设置服务里的实时值 → 启动快照。设置服务读不到（旧宿主 / 没接上）时
   * 退回快照，保证"没有设置服务也照常可用"，这是这个插件一直的降级原则。
   *
   * ## 为什么必须实时读（2026-12-07）
   *
   * 我们给所有配置字段标了 `.volatile()`（那是设置页能保存它的前提），
   * 而宿主对"只有 volatile 改动"的处理是**原地提交**——它会更新给插件的配置值，
   * 但**不重启插件**。于是 `apply(ctx, config)` 收到的那个 `config` 永远是启动时那份，
   * 用户改了开关、文件里写着 `false`，而插件照旧按 `true` 干活，一声不响。
   *
   * 所以凡是要"现在就按这个开关决定行为"的地方，一律走这个函数。
   */
  const switchOf = (key: string): boolean => {
    try {
      const value = bridgeRef?.face()?.get()?.value as Record<string, unknown> | undefined
      if (value !== undefined && typeof value[key] === 'boolean') return value[key]
    } catch {
      /* 读不到就走下面的快照 */
    }
    return flag(config, key)
  }

  /**
   * 新会话的起点：**接管**人设与记忆（整张表）；情感一律从零开始——
   * 它永远是"这一段对话内"的东西。
   */
  /**
   * **宿主侧遗忘名单**（权威）：`/mind forget` 与 `/mind reset-memory` 划掉的 id 都在这里。
   *
   * 为什么要单独留一份：会话状态是**从会话日志折叠出来的**，它不知道宿主侧做过什么；
   * 而每次落盘都会写一份人设快照，`forgotten` 就在里面。只改档案的话，正在跑的会话
   * 下一次落盘就把它覆盖回自己那份（2026-11-12 实测：手工清库 + 名单，几秒后全被写回旧值）。
   * 所以这份名单在 `rebuild`（写档案前）与 `adoptPersist`（接管时）都要并进去。
   */
  const hostForgotten = new Set<string>(persist.memory.forgotten)

  /**
   * 哪些会话**接管过**档案里的记忆（2026-12-11）。
   *
   * 落盘时靠它区分两种形状完全一样的情况（都是空表）：
   *   接管过 + 空 = 用户把记忆划光了 → 照实落空
   *   没接管 + 空 = state 不是全局真相 → 不许拿它覆盖档案
   *
   * 为什么不能用开关代替：HMR 重载后已存在的会话**不会重新跑 `init()`**，
   * 它的 `state.memory` 还是重载前那张空表，而那时开关已经是开的。
   * 靠开关判会把它当成"接管过"，空表一路写进档案——真机上丢了两次。
   */
  const memoryTakenOver = new Set<string>()

  const adoptPersist = (state: MindState, now: number): MindState => {
    try {
      // 静息状态就是"我的性情基线"：新会话从**漂移后**的基线开始，而不是从出厂设定开始。
      // （出厂基线仍在配置里，它是漂移的锚点，永远保留。）
      const baseline = persist.baseline
      // 自检留痕：档案里带着漂移过的基线才算闭环（`/mind log` 能看见）
      const drifted = Math.max(
        Math.abs(baseline.valence - tunables.baseline.valence),
        Math.abs(baseline.arousal - tunables.baseline.arousal),
        Math.abs(baseline.dominance - tunables.baseline.dominance),
      )
      logger.debug(
        `[affect] 接管性情基线 效价=${baseline.valence.toFixed(2)} 唤醒=${baseline.arousal.toFixed(2)} ` +
          `支配=${baseline.dominance.toFixed(2)}｜离出厂基线 ${drifted.toFixed(3)}` +
          (drifted > 0.001 ? '（已漂移）' : '（未漂移）'),
      )
      // 接管记忆：**整张表都带过来**（含别的会话）。理由：
      // 跨会话检索要能在任何一段对话里查到别处的记忆——那是这棵树的意义。
      // 这一段自己写下的条目，靠 `sessionId` 区分，不需要在这里筛。
      //
      // 早先这里还搬过"老短期层"：那批文件现在由 `migrateToV3` 归到 `legacy` 会话，
      // 归位之后 `short/` 不再被读（文件留在盘上，不删用户的数据）。
      // 名单要合并过去——手工遗忘只改了档案，会话这边不跟着过滤的话，
      // 刚划掉的那条会在这一段对话里复活。宿主侧那份（`hostForgotten`）也要算上：
      // 档案上的名单可能刚被别的会话的落盘覆盖过，而它是权威。
      const merged = new Map<string, MemoryEntry>()
      // 「开启记忆」关着就**一条都不接管**：不接管等于这一段的记忆是空的，
      // 于是折叠时不会有材料、收尾兜底也没东西可拼、`recall_memory` 也查不到。
      // 一处开关管住整条链路，比在每个写入点各判一次可靠（那种写法漏一处就静默失效）。
      //
      // 2026-12-11：这里原先读的是 `memoryOn`（**启动快照**）。
      // 那和 `rebuild` 里的判定不一致，而两边不一致就是数据丢失：
      //
      //   接管时判「关」→ 一条都不接；
      //   落盘时判「开」→ 拿这张空表盖掉档案  ← 六条记忆八秒内消失，真机抓到过
      //
      // 所以两处**必须读同一个实时值**：`switchOf('memoryEnabled')`。
      if (switchOf('memoryEnabled')) {
        for (const entry of [...state.memory.entries, ...persist.memory.entries]) {
          // 先到先得：会话状态里那一份更接近"此刻真的记着什么"。
          if (!merged.has(entry.id)) merged.set(entry.id, entry)
        }
        /**
         * 记下「这一段接管过记忆」（2026-12-11）。
         *
         * 落盘时靠它区分两种情况——它们的形状完全一样（都是空表），只能靠标记认：
         *
         *   接管过 + 空  = 用户在这个会话里把记忆划光了 → 照实落空
         *   没接管 + 空  = state 压根不是全局真相 → 不许拿它覆盖档案
         *
         * 为什么不能用开关代替：HMR 重载后已存在的会话**不会重新跑 init()**，
         * 它的 `state.memory` 还是重载前那张空表；那时开关已经是开的。
         * 靠开关判会把它当成"接管过"，于是空表一路写进档案——真机上丢了两次。
         */
        memoryTakenOver.add(state.session)
      }
      return {
        ...state,
        affect: {
          ...state.affect,
          baseline: { ...baseline },
          current: { ...baseline },
          mood: { ...baseline },
          updatedAt: now,
        },
        persona: persist.persona,
        // 性格跟说话习惯一样是慢变量：跨会话带走，不让新会话从"五根 0.5、零证据"重新开始。
        character: persist.character,
        memory: withoutForgotten({
          ...state.memory,
          entries: [...merged.values()],
          forgotten: [...new Set([...state.memory.forgotten, ...persist.memory.forgotten, ...hostForgotten])].slice(-500),
        }),
        updatedAt: now,
      }
    } catch (error) {
      warn(ctx, '[dsh-mind] 接管档案失败，本会话从零开始', error)
      return state
    }
  }

  // 注册投影：DSH 0.2.x 的 `register` 是可调用的 thenable，await 它拿到句柄；
  // 句柄的 `stateOf(session)` 是推荐的状态读取入口（注册表级读取从 0.2.1-rc.2 起已弃用）。
  const registration = await registerProjection(projections, {
    tunables: () => tunables,
    adoptPersist,
    // 内核不写日志，只把"发生了什么"递出来；落点就是 mind.log
    note: (message) => logger.info(message),
    /**
     * 心念页读**全局记忆**（2026-12-10）。
     *
     * 面板的视图原来从 `state.memory` 取记忆，那是"这一段接管的那些"——
     * 而「开启记忆」关着时 `adoptPersist` 一条都不接管，于是面板显示
     * 「它还没记下什么」，可库里躺着二十条。**页面在骗人。**
     *
     * 用户对这一页的要求原话：「这个心念的内容，全部都是全局的东西，不是局部的」。
     * 所以这里直接把档案里那份递过去：不管这一段接没接管，页面上看到的就是库里真实的东西。
     */
    allMemory: () => persist.memory,
    /**
     * 出处校验（2026-12-10）：这句话真的在这一段对话里出现过吗？
     *
     * ## 为什么在适配层做
     *
     * 「什么是原话」是宿主那边的事实，core 拿不到消息历史——
     * 而它必须仍然与 agent 无关。
     *
     * ## 为什么每次都现取，不缓存
     *
     * `session.deriveMessages()` 是增量派生的（宿主内部按 generation 推进），
     * 调用本身就是 O(新增)。缓存反而要维护"缓存到哪了"，那又是一份会漂的真相。
     *
     * ## 拿不到会话时**放行**
     *
     * 拿不到就没法校验。这时放行而不是拒收：拒收会让"换了个宿主就什么都记不下"，
     * 而放行至少保留原有行为。代价是那条路没有闸门——所以它记一条日志，
     * 不能悄悄变成默认。
     */
    quoteOk: (quote) => {
      const session = currentSessionOf()
      if (session === undefined) {
        logger.warn('[记忆] 拿不到会话，这一条没法校验出处（放行）')
        return true
      }
      try {
        const messages = session.deriveMessages() as readonly { role?: unknown; content?: unknown }[]
        return userCorpus(messages).includes(quote)
      } catch (error) {
        logger.warn(`[记忆] 校验出处时出错（放行）：${error instanceof Error ? error.message : String(error)}`)
        return true
      }
    },
    // 活状态也照名单过滤（每个事件之后）：宿主侧划掉的条目要在**本会话里也立刻消失**。
    // 并成一份名单再交给内核的 `withoutForgotten`——名单只有这一处真相。
    // 「开启记忆」：关着时每个事件之后把记忆清空（投影那边一处管住所有写入路）
    memoryEnabled: () => memoryOn,
    pruneForgotten: (memory) => {
      const extra = [...hostForgotten].filter((id) => !memory.forgotten.includes(id))
      const merged = extra.length === 0 ? memory : { ...memory, forgotten: [...memory.forgotten, ...extra] }
      return withoutForgotten(merged)
    },
    // 反向：刚被 `/mind restore` 捞回来的条目，在下一个事件补回活状态
    //（活状态没有写入 API，只能这么补；没捞过东西时**原样返回**，不动引用纪律）。
    revive: (memory) => {
      if (revived.length === 0) return memory
      // 只有一张表：捞回来就是往表里补，它自己带的 `sessionId` 说明该回哪一段。
      const known = new Set(memory.entries.map((entry) => entry.id))
      const add = revived.filter((entry) => !known.has(entry.id))
      if (add.length === 0) return memory
      return { ...memory, entries: [...memory.entries, ...add] }
    },
    // 自我介绍/四类说明：刚生成/刚被用户改过的那份，下一个事件起就进活状态。
    // 与 `revive` 同性质——磁盘影响状态，但同输入同输出，可回放不受损。
    adoptPersona: (persona) => {
      // 用一个可变盒子而不是裸的 `let`：裸 `let` 在没有赋值点时会被 TS 收窄成 `null`，
      // 于是后面 `incoming.at` 变成 `never.at` —— 那是编译器在替我们指出"没人给它赋值"。
      // 这个盒子的写入点在第 5 步（`/mind init` 与设置页保存）。
      const incoming = pendingDoc.value
      if (incoming === null) return persona
      // 只接管**比当前新的**那份。
      //
      // 为什么比时间而不是"有没有"：这一条同时要挡住两种情况——
      //   ① 会话里模型刚写了人格（`at` = 事件时间），它的时间比待接管那份更晚，
      //      不该被外面那份覆盖回去；
      //   ② 同一份已经接过一次了，重复接管会让每个事件都换引用，把 `Object.is` 闸门打掉。
      // 比 `at` 一次解决两件事。
      if (persona.profileAt >= incoming.profileAt) return persona
      return {
        ...persona,
        selfIntro: incoming.selfIntro,
        categoryNotes: incoming.categoryNotes,
        profileAt: incoming.profileAt,
      }
    },
    // 会话 id 不从这里传：它由投影的 `init` 从会话头读（`SessionHeader.id`），
    // 放进状态里跟 `workspace` 一路。这条路由过两次弯路（作用域里没有 agent、
    // 进程内多条会话会互相覆盖），别再把它做成"注册方给的盒子"。
  })

  const stateOfSession = (session: unknown): MindState | undefined =>
    stateOfVia(registration, projections, session)

  // ── 提示词注入 ────────────────────────────────────────────────
  const systemPrompt = service<SystemPromptService>(ctx, 'systemPrompt')
  /**
   * 这里**不判 `enabled`**（2026-12-07 用户指出）。
   *
   * `enabled` 是 `apply()` 收到的启动快照，而总控是可以在运行中开关的。
   * 按启动值决定"要不要注册注入"，就等于：启动时关着 → 后来打开也永远不注入，
   * 而且没有任何报错，只是它一声不响地不生效。
   *
   * 要不要注入，交给每一段自己的 `text()` 在渲染那一刻按实时开关判。
   */
  if (systemPrompt !== undefined) {
    if (switchOf('enabled') && switchOf('injectRealtime')) {
      registerRealtimeContext(systemPrompt, {
        tunables: () => tunables,
        stateOfSession,
        // 「允许外露情绪」2026-12-01 已删：它控制的是旧版那句情绪味道，
        // 而整块味道已经不进提示词（设置页那一项也一起摘掉了）。
        // 「开启记忆」关着就不报数：对着一个一条记忆都没有的库说"你有 5 条"是骗人，
        // 模型会去查，然后什么也查不到。
        memoryOn: () => switchOf('memoryEnabled'),
        // 渲染那一刻再问一次（2026-12-07）：注册只跑一次，而开关随时能拨。
        masterOn: () => switchOf('enabled'),
        liveOn: () => switchOf('injectRealtime'),
      })
    }

    // 每个 agent 的注册都集中在这一处。
    //
    // 为什么必须在这里：`agent/created` 是 scope-filtered 的，payload 里只有
    // `agent.id`，**会话对象只能从这个 payload 上拿**；而人设段、决策通道、主动开口
    // 全都要"按会话取状态"，所以它们只能在这里注册（不能挂在外层的 root ctx 上）。
    ctx.on?.('agent/created', ((...args: unknown[]) => {
      const payload = args[0] as { agent?: AgentLike } | undefined
      const agent = payload?.agent
      if (agent === undefined) return
      const session = agent.session
      const agentCtx = agent.ctx ?? ctx

      // 人设段：`section` 的 text() 是同步无参的，拿不到会话，只能靠闭包抓住这个 agent。
      if (switchOf('injectPersona')) {
        if (session === undefined) {
          // 拿不到会话就不注册 section：实况段会把人设兜进请求末尾（降级，但不缺席）
          logger.debug('[dsh-mind] agent 没有 session，人设段退回请求末尾')
        } else {
          try {
            const scoped = service<SystemPromptService>(agentCtx, 'systemPrompt') ?? systemPrompt
            registerPersonaSection(scoped, session, agent, {
              tunables: () => tunables,
              stateOfSession,
              // 渲染那一刻再问一次（2026-12-07）：注册只跑一次，而开关随时能拨。
              masterOn: () => switchOf('enabled'),
              personaOn: () => switchOf('injectPersona'),
            })
          } catch (error) {
            warn(ctx, '[dsh-mind] 注册人设段失败（退回请求末尾兜底）', error)
          }
        }
      }

      if (session === undefined) return

      // 2026-11-29：这里原来注册两个东西——「决策通道」（情绪参与 temperature /
      // reasoningEffort）和「主动开口」（它自己起一个回合）。
      //
      // 两个都删了：
      //  · 决策通道的输入是 `thought.tension` + `thought.metaCheck`，思想层删掉之后它没有输入；
      //  · 主动开口的判据同样是张力与"未落地的事"，同理。
      // 用户要的是"只做人设和记忆两块"，这两个都是多出来的东西——
      // 而且它们的代价不小：情绪在背后偷偷改模型的温度和推理强度，用户从界面上看不出发生了什么。
    }) as (...args: unknown[]) => unknown)
  } else if (systemPrompt === undefined) {
    warn(ctx, '[dsh-mind] 拿不到 systemPrompt，提示词注入全部跳过')
  }

  // ── 记住"当前会话到底用的哪个模型" ───────────────────────────
  //
  // 人格生成要调一次模型（`/mind init`），必须用**这个会话真的在用的**那个：
  // `agentDefaultModel.currentSelection()` 只是默认值，用户切过模型它不会跟着变，
  // 用它去生成可能用错 provider / 用错 key。
  //
  // `agent/pre-step` 的 payload 带着 `modelSelection`，就是这次真的要用的那个。
  // 它是 **waterfall**：必须原样把 `next()` 的结果递回去——这里只观察，不干预。
  //
  // **不套 `if (enabled)`**（2026-12-07）：这个监听器还兼着"按开关同步工具清单"。
  // 如果总控关着就不注册它，那总控一关就再没人能把工具开回来——用户把开关拨回去，
  // 什么都不会发生，还得重启。这就是典型的"关闭入口把自己也关掉了"。
  {
    ctx.on?.('agent/pre-step', ((...args: unknown[]) => {
      const payload = args[0] as { modelSelection?: { provider?: unknown; model?: unknown } } | undefined
      const next = args[1] as (() => unknown) | undefined
      const selection = payload?.modelSelection
      if (selection !== undefined && typeof selection.provider === 'string' && typeof selection.model === 'string') {
        cachedModelSelection = { provider: selection.provider, model: selection.model }
      }
      /**
       * 每一步都按当前开关校一次工具清单（2026-12-07）。
       *
       * 为什么要绑在这里，而不是只在启动时算一次：用户中途关掉「开启记忆」，
       * `recall_memory` 必须**那一刻就从工具列表里消失**，而不是等下一个会话。
       * 一步一次 `face.get()` 的开销可以忽略，而"关掉了入口还在"会让模型白调一次、
       * 然后以为是自己记错了。
       */
      try {
        syncToolsRef?.()
      } catch (error) {
        logger.warn(`[tool] 同步工具清单失败：${error instanceof Error ? error.message : String(error)}`)
      }
      // 记下"最近碰过的会话"：出处校验要读会话日志，而投影拿不到会话对象。
      // 这一步本来就是每步都跑的观察点，顺手记一笔不额外花钱。
      try {
        const agent = (payload as { agent?: { session?: unknown } } | undefined)?.agent
        const session = agent?.session as { deriveMessages?: unknown } | undefined
        if (session !== undefined && typeof session.deriveMessages === 'function') {
          activeSession = session as { deriveMessages: () => unknown }
        }
      } catch {
        /* 记不下来就退回"校验不了放行"，不影响别的 */
      }
      return next?.()
    }) as (...args: unknown[]) => unknown)
  }

  // ── 工具 ─────────────────────────────────────────────────────
  // **不套 `if (enabled)`**（2026-12-07）：总控是可以在运行中开关的，
  // 如果这里按启动时的值决定要不要注入，那"启动时关着、后来打开"就永远注册不上——
  // 而且不会有任何报错，只是工具一直不出现。要不要注册，交给 `syncTools()` 每一步判。
  {
    ctx.inject?.(['tools'], (scope) => {
      const tools = service<ToolsService>(scope, 'tools')
      /**
       * 注册一个工具。
       *
       * ⚠️ 两层保护都是**真机教出来的**：
       * ①必须挂到作用域上（`scope.effect`）——对照能跑通的第三方插件（feiyu-memory
       *   的 `ctx.inject(['tools'], scope => scope.effect(() => scope.tools.register(...)))`），
       *   直接调 `register` 不包 effect 时，工具不会出现在模型面前；
       * ②失败必须留下**看得见**的痕迹——这里以前只 `warn(ctx, …)` 走宿主日志，
       *   而 headless 下那条日志被 CLI 输出吞掉，结果"工具没注册上"这件事完全静默。
       */
      /**
       * 已注册工具的**注销句柄**（`label → dispose`）。
       *
       * 有它才能在运行中把工具从模型面前摘掉。没有它的时候，关掉一个开关只是
       * 让工具内部逻辑失效，**入口仍然挂在工具列表里**——模型看得见就会去调，
       * 然后拿到"这个功能关了"，转而怀疑自己记错了。
       */
      const toolDisposers = new Map<string, (() => void) | undefined>()
      /** 工具的造法（`label → () => spec`）。关掉再打开时要重新造一份新的。 */
      const toolSpecs = new Map<string, () => unknown>()

      const registerTool = (spec: unknown, label: string): void => {
        if (tools === undefined) return
        // ⚠️ 绝不能把方法取出来再用：`const f = tools.register; f(spec)` 会丢掉 `this`，
        // 真机报 `Cannot read properties of undefined (reading 'layers')`（注册表内部要靠 this）。
        const run = (): unknown => (tools.register as unknown as (s: unknown) => unknown).call(tools, spec)
        try {
          // `scope.effect` 返回**注销函数**（cordis 的 effect 语义）。收着它，
          // 开关变化时才能真正把工具从模型面前摘掉——见下面的 `syncTools`。
          const dispose =
            typeof scope.effect === 'function' ? (scope.effect(run) as unknown) : (run(), undefined)
          toolDisposers.set(label, typeof dispose === 'function' ? (dispose as () => void) : undefined)
          logger.debug(`[tool] 已注册 ${label}`)
        } catch (error) {
          logger.warn(`[tool] 注册 ${label} 失败：${error instanceof Error ? error.message : String(error)}`)
          warn(ctx, `[dsh-mind] 注册工具 ${label} 失败`, error)
        }
      }

      /**
       * 按**当前开关**决定哪些工具该在模型面前。
       *
       * ## 为什么必须有这个（2026-12-07 用户指出）
       *
       * 原来三个工具是在 `apply()` 里按 `if (enabled)` 注册一次的：
       * 用户在运行中关掉「开启记忆」，`recall_memory` 和 `forget_memory` **还挂在工具列表里**——
       * 模型照样看得见、照样会去调，然后查一个"已经关掉的库"。
       * 关掉一个功能却留着它的入口，比关不掉更糟：模型会怀疑自己记错了。
       *
       * ## 档位
       *
       * | 开关 | inner_note | recall_memory | forget_memory |
       * |---|---|---|---|
       * | 全开 | ✅ | ✅ | ✅ |
       * | 关闭记忆 | ✅ | ❌ | ❌ |
       * | 总控关闭 | ❌ | ❌ | ❌ |
       *
       * `inner_note` 不跟记忆走：它是写人格的那支笔，跟"记不记事"是两回事。
       */
      const syncTools = (): void => {
        const wantAll = switchOf('enabled')
        const wantMemory = wantAll && switchOf('memoryEnabled')
        const plan: Array<[string, boolean]> = [
          ['inner_note', wantAll],
          ['recall_memory', wantMemory],
          ['forget_memory', wantMemory],
        ]
        for (const [label, want] of plan) {
          const registered = toolDisposers.has(label)
          if (want && !registered) registerTool(toolSpecs.get(label)?.( ), label)
          if (!want && registered) {
            try {
              toolDisposers.get(label)?.()
            } catch (error) {
              logger.warn(`[tool] 注销 ${label} 失败：${error instanceof Error ? error.message : String(error)}`)
            }
            toolDisposers.delete(label)
            logger.debug(`[tool] 已注销 ${label}`)
          }
        }
      }
      if (tools === undefined) {
        warn(ctx, '[dsh-mind] 拿不到 tools，inner_note 不注册')
        return
      }
      /**
       * 别的会话的日记。只有 `scope="all"` 时才需要，所以默认不读。
       *
       * 为什么在适配层：core 不碰磁盘。**要不要看别的会话、看得到什么**是"这个宿主上
       * 记忆存在哪"的问题，内核只负责给结论排序。读不动就少给几条，绝不让它毁掉整次检索。
       */
      try {
        /**
         * 三个工具的**造法**先攒起来，由 `syncTools()` 按当前开关决定注册哪些。
         *
         * 存工厂而不是存 spec：`syncTools` 可能在中途把工具注销掉、之后又打开
         * （用户来回拨开关），那时需要一份**新的** spec 重新注册。
         */
        toolSpecs.set('inner_note', () => innerNoteTool())
        // 长期记忆要**主动查**（短期记忆已经注进上下文了）。读的是跨会话档案：
        // 那是同一份"笔记本"，所有会话共用——语义上就该这样，也不必绑某个会话。
        toolSpecs.set('recall_memory', () =>
          recallTool({
            memory: () => persist.memory,
            tunables: () => tunables,
            // 跨工作区判定要知道"这次调用在哪个工作区"：从宿主给的 agent 会话上取
            // （工具是根作用域注册的，只能靠 execute 的上下文回到会话）。
            // 取不到会话就返回空串（未知），这时不降权——不知道自己在哪时宁可当全局。
            workspace: (context) => {
              try {
                const session = context?.agent?.session
                return session === undefined ? '' : stateOfSession(session)?.workspace ?? ''
              } catch {
                return ''
              }
            },
            // 跨会话：第一段看简介挑会话，第二段只进选中的会话。分页由工具切命中。
            // 拿不到"当前是哪个会话"就如实返回 no-session——宁可明说查不了，不要查错人。
            //
            // 「允许跨会话读取」关着时直接**不接这条依赖**：工具那边会如实回
            // "跨会话查不了"，而不是偷偷给一份只有这一段的空结果让模型以为"别处没东西"。
            crossSession: crossSessionOn ? (query, page, pageSize, options) => {
              try {
                const session = options?.context?.agent?.session
                const current = session === undefined ? '' : stateOfSession(session)?.session ?? ''
                return crossSessionRecall(
                  root,
                  current,
                  query,
                  page,
                  pageSize,
                  options?.sessionLimit,
                  options?.sessionId,
                )
              } catch (error) {
                warn(ctx, '[dsh-mind] 跨会话检索失败（这次只查这一段）', error)
                return { entries: [], lookedAt: 0, entered: [], page, total: 0 }
              }
            } : undefined,
            // 会话清单：模型不知道有哪些会话就没法挑着读（`/mind sessions` 是给人看的命令，它调不到）。
            listSessions: (context) => {
              try {
                const session = context?.agent?.session
                const current = session === undefined ? '' : stateOfSession(session)?.session ?? ''
                return listSessionMemories(root, current)
              } catch (error) {
                warn(ctx, '[dsh-mind] 列会话失败', error)
                return []
              }
            },
            // 2026-11-29：`actions` 这个依赖删了（动作日志不做了）。
          }),
        )
        // 遗忘：**只在用户明确要求忘掉时**才该调（描述里写死了这条纪律）。
        // 工具负责回答"能不能删"，真正的删除在折叠那一步完成——所以它一样可重放。
        toolSpecs.set('forget_memory', () => forgetTool({ memory: () => persist.memory, tunables: () => tunables }))
        syncTools()
        // 把同步函数交给 `agent/pre-step`：那一步会按最新开关再校一遍清单。
        syncToolsRef = syncTools
        logger.info(
          `[dsh-mind] 工具已按当前开关接上（${[...toolDisposers.keys()].join(' / ') || '一个都没有'}）`,
        )
      } catch (error) {
        warn(ctx, `[dsh-mind] 注册 ${INNER_NOTE_TOOL} 失败`, error)
      }
    })
  }

  // ── 命令 ─────────────────────────────────────────────────────
  const flushSessions = new Map<string, { session: unknown; state: MindState }>()
  const pulseCursor = new Map<string, number>()
  let savedSignature = signature(persist)

  /**
   * 上一次真正落盘时档案里的记忆（**回收站的 diff 基线**）。
   *
   * 为什么基线放在这儿：删除的路不止一条——命令 `/mind clear|forget`、模型自己的
   * `forget_memory` 工具（走会话日志折叠）、遗忘名单过滤、短期池淘汰。挨个调用点去记
   * 必然漏一处，而"上一次落盘时有、这一次落盘时没有了"是**唯一能覆盖全部**的判据，
   * 所以捕获只放在 `writeArchive` 这一个门口。
   */
  let committed = persist.memory

  /**
   * 被 `/mind restore` 捞回来的条目（内容缓存）：投影每走一步都会把它们补回活状态。
   *
   * 为什么必须这样：会话状态由日志派生、**没有写入 API**，所以"捞回来一条"没法直接改活状态。
   * 做法是"文件里写回 + 这里记一笔"，由 `revive` 依赖在下一个事件补上——与 `adoptPersist`
   * 同性质（磁盘影响状态，但同输入同输出，可回放这条纪律不受损）。
   *
   * 声明放在这一层：命令闭包要往里写（`restore`），投影依赖要读它（`revive`）。
   */
  const revived: MindState['memory']['entries'] = []

  const rebuild = (state: MindState, now: number): MindPersist => {
    const next = toPersist(state, stats, now)
    /**
     * ## 记忆：**不许拿一段会话的空表覆盖整个档案**（2026-12-10，数据丢失级事故）
     *
     * 真机抓到过：面板显示 `allMemory=6 条`，八秒后变成 `0 条`。
     * 六条记忆就这么没了（档案还在，但内存里那份被写成空的）。
     *
     * 根因：`toPersist(state, …)` 直接拿 `state.memory` 当档案记忆。而
     * `state.memory` 是**这一段接管的那些**——
     *
     * - 「开启记忆」关着时 `adoptPersist` 一条都不接管，它是空的；
     * - 新会话还没 hydrate 时也是空的。
     *
     * 于是任何一次落盘都拿空表盖掉档案。而且它一声不响：用户只会发现
     * "打开记忆之后怎么什么都不记得了"。
     *
     * ## 判据
     *
     * **不是**看开关，而是看「这一段到底接管过记忆没有」——`memoryTakenOver`。
     *
     * 按开关判试过，真机上照样丢：HMR 重载之后**已存在的会话不会重新跑 `init()`**，
     * 它的 `state.memory` 还是重载前那张空表；这时用户把开关打开，
     * 落盘判「开」→ 拿空表覆盖档案。日志：`05:34:55 all=6` → `05:35:00 all=0`。
     *
     * 判定逻辑本身抽在 `persist.ts` 的 `memoryForPersistV2()` 里——
     * **能测的东西才修得死**。写在这儿的是一个闭包，测试够不着。
     */
    const memoryPart = memoryForPersist(
      next.memory,
      persist.memory,
      memoryTakenOver.has(state.session),
    )
    const hostOnly = [...hostForgotten].filter((id) => !memoryPart.forgotten.includes(id))
    const merged =
      hostOnly.length === 0 ? memoryPart : { ...memoryPart, forgotten: [...memoryPart.forgotten, ...hostOnly] }
    // 写档案前再过一遍名单：这是"划掉的东西不会自己长回来"的最后一道保证
    const memory = withoutForgotten(merged)
    return { ...next, memory }
  }

  /**
   * 把记忆 + 人设快照写成 v3 的快照文件：`global/persona.jsonl.zst`、
   * `sessions/<会话 id>/memory.jsonl.zst`。
   *
   * 2026-11-26 改型：记忆只有一棵树，所以落盘只剩一件事——**按会话分家**。
   * 一张平表按 `sessionId` 分组，每组写进它自己那个会话目录，写一整份（可修订）。
   *
   * `state` 缺省时只写人设快照：命令层手里只有存档、没有会话状态，
   * 它不该替任何一段对话编造它自己的记忆。
   *
   * `reason` 说明这一次为什么写（到点总结 / 压缩后 / 收尾 / 人工 / 迁移）。
   */
  const writeLayers = (next: MindPersist, state: MindState | undefined, reason: SnapshotReason, seq?: number): boolean => {
    const now = Date.now()
    const opts = { reason, ...(seq === undefined ? {} : { seq }) }
    let ok = savePersonaState(
      root,
      { persona: next.persona, baseline: next.baseline, stats: next.stats, memory: { forgotten: next.memory.forgotten } },
      now,
      opts,
    )
    if (state === undefined) {
      // 命令层手里只有存档、没有会话状态。这时按**每条自己的 sessionId** 写：
      // 同会话的合到一起，一次一份完整快照。
      //
      // 为什么不能再直接 `return ok`（早先就是这么写的）：那样命令改完 `persist.memory`
      // 等于没改——`/mind clear here` 说清了、盘上一条没少；`/mind restore` 捞回来的
      // 也没回到文件里。。2026-11-26 这一版才露出来，是因为分层删掉之后**命令层是唯一
      // 的记忆写入口**，以前它还指望会话落盘顺带把改动带下去。
      const bySession = new Map<string, StoredEntry[]>()
      for (const entry of next.memory.entries) {
        const stored = toStored(entry, entry.ws === undefined ? { legacy: true } : {})
        const list = bySession.get(stored.sessionId)
        if (list === undefined) bySession.set(stored.sessionId, [stored])
        else list.push(stored)
      }
      // 关键：**清空也要写**。只遍历 `bySession` 的话，一个会话被删到一条不剩时
      // 它就不在表里了，文件一次都不会重写——盘上那些条目原地不动，
      // `/mind forget` 说"已划掉"、`/mind show` 也说没了，可重启之后又全回来了。
      // （2026-11-26 实测踩到；跟当年"空快照也是内容"是同一类事故。）
      const touched = new Set<string>([...bySession.keys(), ...listSessionIds(root)])
      for (const sessionId of touched) {
        const previous = loadSession(root, sessionId).entries.filter((entry) => !hostForgotten.has(entry.id))
        const known = new Set(previous.map((entry) => entry.id))
        for (const entry of bySession.get(sessionId) ?? []) {
          if (!known.has(entry.id)) previous.push(entry)
        }
        ok = saveSession(root, sessionId, previous, now, opts) && ok
      }
      return ok
    }
    // 名单是权威：档案那份已滤过一道，可这里取的是**活状态**，而活状态由会话日志派生、
    // 不知道宿主侧划过什么（`/mind forget`、`/mind reset-memory`）。
    // 不在这儿再滤一遍，手工清掉的条目下一次落盘就回来了。
    const forgotten = [...new Set([...state.memory.forgotten, ...hostForgotten])]
    const live = withoutForgotten({ ...state.memory, forgotten })
    // 按会话分家：一个会话一份文件，没有第二处落脚点。
    const bySession = new Map<string, StoredEntry[]>()
    for (const entry of live.entries) {
      const stored = toStored(entry, entry.ws === undefined ? { legacy: true } : {})
      const list = bySession.get(stored.sessionId)
      if (list === undefined) bySession.set(stored.sessionId, [stored])
      else list.push(stored)
    }
    for (const [sessionId, entries] of bySession) {
      ok = saveSession(root, sessionId, entries, now, opts) && ok
    }
    // 2026-11-29：动作日志那一段删了（原来在这里 append 进 `global/actions.jsonl`）。
    return ok
  }

  /**
   * 写存档：人设快照 + 三层记忆各追加一份新快照。
   *
   * 所有写入点都走这里。v3 没有"副本"了——这些文件**就是**记忆本身，
   * 所以任何一份没写进去都要如实地报出来，不能像 v2 那样"聚合档案写成了就算成功"。
   */
  const writeArchive = (
    next: MindPersist,
    state?: MindState,
    reason: SnapshotReason = 'manual',
    seq?: number,
  ): boolean => {
    try {
      // 假删的唯一入口：跟上一份落盘的档案比，"消失的条目"记进回收站（正文留着，随时能捞回来）。
      // 覆盖命令 / 工具 / 遗忘过滤 / 池子淘汰四条路；真删只有 `/mind purge` 一处。
      const layers = (memory: MindState['memory']) => memory.entries
      const why = reason === 'manual' ? '人工操作（命令或清库）' : `会话落盘（${reason}）`
      trashGone(root, layers(committed), layers(next.memory), Date.now(), why)
      const ok = writeLayers(next, state, reason, seq)
      if (ok) committed = next.memory
      if (!ok) warn(ctx, '[dsh-mind] 有记忆快照没写进去（看看 stateDir 是不是可写）')
      return ok
    } catch (error) {
      warn(ctx, '[dsh-mind] 记忆快照写入失败（这次不落盘）', error)
      return false
    }
  }

  /**
   * 记住"这条会话刚动过"，并把它挪到 Map 的末尾。
   *
   * `Map.set` 对一个**已有**的键不会改变顺序，而 `flush` 取的是最后一个——
   * 多会话同时跑时，那就会拿着这条会话的由头去写另一条会话的状态。先删后放，最后那个一定是刚动过的。
   */
  const remember = (key: string, entry: { session: unknown; state: MindState }): void => {
    flushSessions.delete(key)
    flushSessions.set(key, entry)
  }

  /** 把"最后动过的那条会话"落盘。`reason` 会写进快照，说明这一次为什么写。 */
  const flush = (why: string, reason: SnapshotReason): void => {
    const latest = [...flushSessions.values()].at(-1)
    if (latest === undefined) return
    const next = rebuild(latest.state, Date.now())
    const nextSignature = signature(next)
    if (nextSignature === savedSignature) return
    savedSignature = nextSignature
    persist = next
    const key = [...flushSessions.keys()].at(-1)
    const seq = key === undefined ? undefined : lastSeq.get(key)
    if (writeArchive(next, latest.state, reason, seq)) logger.debug(`[dsh-mind] 存档已写回（${why}）`)
  }

  /**
   * 当前会话用的 provider / model。
   *
   * 为什么不能只用 `agentDefaultModel.currentSelection()`：那是**默认值**，
   * 用户在会话里切过模型之后它不会跟着变。拿它去生成人格，可能用错 provider、
   * 用错 key，轻则失败重则花钱在别的账号上。
   *
   * 所以主路是 `agent/pre-step` 的 payload（那次真的要用的那个），
   * 备路才是默认值——新会话第一次 pre-step 之前就要生成时才用得上。
   */
  let cachedModelSelection: { provider: string; model: string } | null = null

  /** 备路：读默认模型。拿不到返回 null（不编一个）。 */
  const defaultModelSelection = (): { provider: string; model: string } | null => {
    const svc = service<{ currentSelection(): unknown }>(ctx, 'agentDefaultModel')
    if (svc === undefined) return null
    try {
      const selection = svc.currentSelection() as { provider?: unknown; model?: unknown } | null
      if (selection === null || typeof selection !== 'object') return null
      if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') return null
      return { provider: selection.provider, model: selection.model }
    } catch {
      return null
    }
  }

  /**
   * 用当前模型调一次，拿纯文本回来。
   *
   * ## 为什么这里不需要绕回合锁
   *
   * 它**只在命令路径上调**（`/mind init`），而宿主的命令执行是
   * 「direct log-only appends — no turn wraps them」——**不持有回合锁**。
   * 那个"在 `agent/turn-stopping` 回调栈里嵌套调模型会死等"的坑（别家插件踩出来的）
   * 在这里够不着。
   *
   * ⚠️ 将来若要在 `agent/turn-stopping` / `agent/pre-step` / 工具 execute 的栈里
   * 调它，必须先把调用推出那个栈（`setImmediate`），否则会卡住整个回合。
   */
  const generateWithModel = async (system: string, user: string, signal?: AbortSignal): Promise<string> => {
    const llm = service<{ stream(options: unknown): AsyncIterable<unknown> }>(ctx, 'llm')
    if (llm === undefined) throw new Error('这台宿主没有模型服务（llm），生成不了')
    const selection = cachedModelSelection ?? defaultModelSelection()
    if (selection === null) throw new Error('拿不到当前用的模型（provider / model）')

    let text = ''
    const stream = llm.stream({
      provider: selection.provider,
      model: selection.model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      // 上限卡住：人格文档 200-700 字，1500 token 足够，超了说明它在灌水。
      maxTokens: 1500,
      ...(signal === undefined ? {} : { signal }),
    })
    for await (const raw of stream) {
      const chunk = raw as {
        type?: string
        text?: string
        reason?: { kind?: string; failure?: { message?: string } }
      }
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
      } else if (chunk.type === 'finish') {
        const kind = chunk.reason?.kind
        if (kind === 'error' || kind === 'aborted') {
          throw new Error(chunk.reason?.failure?.message ?? `模型调用结束于 ${kind}`)
        }
      }
    }
    return text
  }

  /**
   * 插件的自我体检：初始化报告的第一段。
   *
   * 为什么这一段必须放进 `/mind init`：**记忆默认是关的**（`memoryEnabled: false`）。
   * 装完不打开，它什么都不记，而用户完全看不出来——他会以为"记忆坏了"。
   * 初始化是唯一一个"用户愿意读几行字"的时刻，把这件事说清楚比什么都值。
   */
  const initReport = (): string[] => {
    const existing = persist.persona.selfIntro
    return [
      '# 插件状态',
      '',
      `· 总开关：${switchOf('enabled') ? '开' : '**关着**（关了它不做任何事）'}`,
      `· 注入：人设段 ${switchOf('enabled') && switchOf('injectPersona') ? '开' : '关'}｜实况段 ${switchOf('enabled') && switchOf('injectRealtime') ? '开' : '关'}`,
      `· 记忆：${switchOf('memoryEnabled') ? '开' : '**关着** —— 不打开就什么都不记，也不会去查'}`,
      `· 跨会话读取：${crossSessionOn ? '允许' : '不允许'}`,
      `· 档案目录：${root}`,
      `· 人设内核：${kernelPath}`,
      `· 自我介绍：${existing === null ? '还没有' : `已有一份（${existing.source === 'user' ? '你定的' : existing.source === 'generated' ? '生成的' : '它自己写的'}）`}`,
    ]
  }

  /**
   * 把它自己问出来：弹提问卡 → 收集素材 → 调一次模型 → 校验 → 写档案 → 交出待接管。
   *
   * 返回的是**给用户看的一段话**（命令层直接把它当命令结果）。
   *
   * 每一处失败都如实说、并且**什么都不改**——人格是最不该"凑一个"的东西。
   *
   * @param tail `/mind init` 后面那半个词。`reset` = 重写已有的人格。
   */
  const initPersona = async (agent: unknown, signal: AbortSignal, tail: string): Promise<string> => {
    const liveAgent = agent as Parameters<typeof stateOfVia>[2]

    // ① 已经有一个人格了，而且没说要重写 → 只做体检并告诉它怎么重写。
    //
    // 为什么不当场覆盖：人格是最不该"手滑改掉"的东西，而 `/mind init` 是个很容易
    // 被顺手敲的命令。这条纪律和 `/mind clear`（裸写只列不真清）是同一个道理。
    const existing = persist.persona.selfIntro
    const wantsReset = /^(reset|重写|重新|重置)$/.test(tail.trim())
    if (existing !== null && !wantsReset) {
      return [
        ...initReport(),
        '',
        '---',
        '',
        '自我介绍已经有一份了。',
        '要重写它：`/mind init reset`。',
        '只想看它现在写了什么：`/mind prompt`。',
      ].join('\n')
    }

    // ② 问用户。没有这个服务就如实说，别退化成"让模型在对话里猜"。
    const userQuestions = service<{
      ask(request: unknown): Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }>
    }>(ctx, 'userQuestions')
    if (userQuestions === undefined) {
      return [
        '# 这台宿主没有提问服务',
        '',
        '`/mind init` 要弹一张提问卡，需要 `userQuestions` 服务（DSH 0.2+ 才有）。',
        '没有它的旧版本上，可以自己在设置页「人格」那一栏写——或者让我用 `inner_note` 的 persona 参数写一份。',
      ].join('\n')
    }

    let answered: { answers: { id: string; selected: string[]; custom?: string }[] }
    try {
      answered = await userQuestions.ask({
        questions: INIT_QUESTIONS.map((q) => ({
          id: q.id,
          header: q.header,
          question: q.question,
          ...(q.detail === undefined ? {} : { detail: q.detail }),
          ...(q.options === undefined ? {} : { options: q.options }),
          ...(q.multiSelect === undefined ? {} : { multiSelect: q.multiSelect }),
        })),
        agent: liveAgent,
        signal,
      })
    } catch (error) {
      // `CALLER_NOT_LIVE` / `DELEGATED_CALLER` / `ASK_ABORTED` 都会落到这里。
      // 不区分得太细：用户看到的都是"这一次没问成"，原因放后面。
      const message = error instanceof Error ? error.message : String(error)
      logger.warn(`[人格] 提问失败：${message}`)
      return [
        '# 没问成',
        '',
        `原因：${message}`,
        '',
        '常见情况：这个会话不是普通会话（子 agent 里不能问），或者提问卡被关掉了。',
        '什么都没改。',
      ].join('\n')
    }

    // ② 把结构化答案合成"一句话答案"。选项与自由输入都要：用户可能两个都填。
    const answers: InitAnswers = {}
    for (const item of answered.answers) {
      const custom = (item.custom ?? '').trim()
      const selected = item.selected.join('、').trim()
      const merged = custom !== '' && selected !== '' ? `${selected}（${custom}）` : custom !== '' ? custom : selected
      if (merged !== '') answers[item.id] = merged
    }

    // ③ 收集素材：用户答案 + 记忆里的事实 + 行为统计。
    const now = Date.now()
    const material = gatherMaterial({
      entries: persist.memory.entries,
      answers,
      days: Math.max(0, Math.floor((now - persist.persona.relation.firstSeenAt) / 86_400_000)),
      turns: persist.persona.relation.turns,
      pushbacks: persist.persona.relation.pushbacks,
      previous: JSON.stringify(
        { selfIntro: persist.persona.selfIntro, categoryNotes: persist.persona.categoryNotes },
        null,
        2,
      ),
    })

    // ④ 生成。失败就退到规则兜底——宁可短、宁可糙，不许编。
    const outcome = await generateDoc(
      {
        generate: async (system, user, sig) => generateWithModel(system, user, sig),
        material: () => material,
        note: (message) => logger.info(message),
      },
      signal,
    )

    let doc = outcome.doc ?? null
    let fellBack = false
    if (doc === null) {
      doc = fallbackDoc(material, now)
      fellBack = doc !== null
    }
    if (doc === null) {
      return [
        '# 没生成出来',
        '',
        outcome.reason ?? '模型这次没写出能用的东西，而且素材也不够拼一份兜底。',
        '',
        '什么都没改。可以再试一次，或者直接在设置页「人格」那一栏自己写。',
      ].join('\n')
    }

    // ⑤ 写档案 + 交给投影，下一个事件进活状态。
    // 走 `persist` 而不是活状态：人格是**档案级**数据（跨会话带走），
    // 活状态由日志派生、没有写入 API。`pendingDoc` 负责让它当前就生效。
    const profile = legacyProfileFromDoc(doc, persist.persona.selfIntro?.name ?? '', now)
    // 自我介绍固定字段由初始化提问直接落下来；旧生成器继续负责四类说明。
    const picked = (id: string): string => (answers[id] ?? '').trim()
    const legacyIntro = profile.selfIntro
    const introFields = {
      name: picked('name') || legacyIntro?.name || '',
      identity: picked('identity') || legacyIntro?.identity || '',
      relationship: picked('relationship') || legacyIntro?.relationship || '',
      origin: picked('origin') || legacyIntro?.origin || '',
      appearance: picked('appearance') || legacyIntro?.appearance || '',
    }
    const selfIntro = Object.values(introFields).some((value) => value !== '')
      ? {
          ...introFields,
          at: now,
          source: (fellBack ? 'user' : 'generated') as 'user' | 'generated',
          evidence: [...(legacyIntro?.evidence ?? [])],
        }
      : null
    persist = {
      ...persist,
      persona: {
        ...persist.persona,
        selfIntro,
        categoryNotes: profile.notes,
        profileAt: now,
        updatedAt: now,
      },
    }
    const saved = writeArchive(persist)
    pendingDoc.value = { selfIntro, categoryNotes: profile.notes, profileAt: now }

    const head = fellBack
      ? '# 生成没成功，用素材拼了一份（如实标注来源）'
      : '# 初始化完成，人格已经写好'
    const lines = [
      head,
      '',
      ...initReport(),
      '',
      '---',
      '',
      doc.text,
      '',
      '---',
      '',
      ...(fellBack && outcome.reason !== undefined ? [`（${outcome.reason}）`, ''] : []),
      `依据：${doc.evidence.length} 条记忆${doc.evidence.length === 0 ? '（刚装好，还没积累——这一份全靠你刚才答的）' : ''}。`,
      saved ? '已写进档案，**下一个事件起就在注入里生效**（不用换会话）。' : '⚠️ 档案写入失败，这一份只在当前进程里。',
      '',
      '## 接下来',
      '',
      // 2026-12-02：这一段也改第一人称——`/mind init` 是它自己在报告自己的初始化结果，
      // 用"它会"读起来像第三方在介绍它做什么。
      memoryOn
        ? '· 我会一边干活一边把值得留下的东西记下来，用 `/mind remember` 查我记得什么。'
        : '· **记忆现在是关的**（上面那一行）。不打开我什么都不记——装完第一件事建议先去设置页「心念 → 记忆」把「开启记忆」打开。',
      '· 过一段时间我积累够了，再敲 `/mind init reset` 重写一次：那时候我能从真实经历里提炼，比现在这份准。',
      '· 想看现在到底往提示词里塞了什么：`/mind prompt`。',
    ]
    return lines.filter((line) => line !== '').join('\n')
  }

  let timer: NodeJS.Timeout | null = null
  const scheduleSave = (): void => {
    if (timer !== null) return
    timer = setTimeout(() => {
      timer = null
      try {
        flush('去抖到点', 'steps')
      } catch (error) {
        warn(ctx, '[dsh-mind] 写回档案失败（这次不落盘）', error)
      }
    }, SAVE_DEBOUNCE_MS)
  }

  if (enabled) {
    ctx.inject?.(['commands'], (scope) => {
      const commands = service<CommandsService>(scope, 'commands')
      /** 同上：命令注册也要挂在作用域上，失败要留痕。 */
      const registerCommand = (spec: unknown): void => {
        if (commands === undefined) return
        // 契约翻译（真机教出来的）：
        // 宿主 `CommandDefinition.handler` 必须返回 CommandResult **对象**（`{kind:'success', text}`），
        // 而命令层为了可读性直接返回字符串。翻译是适配层的活，不该污染命令层。
        // 不翻译时真机报 `Cannot read properties of undefined (reading 'layers')`，注册即失败。
        const source = spec as Record<string, unknown>
        const inner = source['handler'] as (invocation: unknown) => unknown
        /** 把命令层的返回值翻成宿主认识的 `CommandResult`。 */
        const toResult = (result: unknown): unknown =>
          typeof result === 'string' ? { kind: 'success', text: result } : result
        const adapted: Record<string, unknown> = {
          ...source,
          /**
           * 契约翻译：宿主要的是 `CommandResult` 对象，命令层为了可读性返回字符串。
           * 不翻译时真机报 `Cannot read properties of undefined (reading 'layers')`。
           *
           * ## 为什么要区分同步/异步两种返回（2026-12-01）
           *
           * 宿主的签名是 `handler: (invocation) => CommandResult | Promise<CommandResult>`，
           * **两种都合法**。而 `/mind init` 会一路 `await`（问用户 → 调模型 → 写档案）。
           *
           * 这里**按返回值判断**，而不是把整条路改成 async——理由很实际：
           * 绝大多数命令是纯同步的（看一眼状态），把它们全变成 Promise 会逼着
           * 19 处调用点全部加 `await`，而收益是零。**改契约要改得值。**
           */
          handler: (invocation: unknown) => {
            const result = inner(invocation)
            if (result !== null && typeof result === 'object' && typeof (result as Promise<unknown>).then === 'function') {
              return (result as Promise<unknown>).then(toResult)
            }
            return toResult(result)
          },
        }
        // 同上：不能丢 this
        const run = (): unknown =>
          (commands.register as unknown as (s: unknown) => unknown).call(commands, adapted)
        try {
          run()
          logger.debug('[command] 已注册 /mind')
        } catch (error) {
          logger.warn(`[command] 注册 /mind 失败：${error instanceof Error ? error.message : String(error)}`)
          warn(ctx, '[dsh-mind] 注册 /mind 失败', error)
        }
      }
      if (commands === undefined) {
        warn(ctx, '[dsh-mind] 拿不到 commands，/mind 不注册')
        return
      }
      /**
       * `/mind sessions`：有哪些会话记忆、各写了些什么（只读）。
       *
       * 为什么要有它：跨会话读取是"它主动去读"，那就得先让人（和它）看得出**有哪些会话**。
       * 只读 `summary.md`（那是给人看的简介）；简介还没生成就只报条数，不替它编。
       */
      const sessionsText = (): string => {
        let ids: string[] = []
        try {
          ids = listSessionIds(root)
        } catch (error) {
          return `读不到会话目录：${String(error)}`
        }
        if (ids.length === 0) {
          return [
            '# 还没有会话记忆',
            '',
            '会话记忆是在回合收束 / 到点总结 / 上下文压缩之后写的（一个会话一份，每次写一整份、可以修订），',
            '所以刚换上新布局的这段时间这里是空的。',
            `位置：${sessionsDir(root)}`,
          ].join('\n')
        }
        const lines: string[] = [`# 会话记忆 ${ids.length} 份`, '']
        for (const id of ids) {
          // 只看最后一行快照（`loadSession` 就是这么读的）：早先那些快照是历史，不算"现在有几条"
          const count = loadSession(root, id).entries.length
          const summary = readText(sessionSummaryFile(root, id))
          lines.push(`· ${id}　${count} 条`)
          if (summary === undefined || summary.trim() === '') {
            lines.push('　　简介还没生成。')
          } else {
            for (const line of summary.trim().split('\n')) lines.push(`　　${line}`)
          }
          lines.push('')
        }
        lines.push(`存放位置：${sessionsDir(root)}`)
        lines.push('　它默认只读**本会话 + 全局**；要看上面某一份，得让它显式指定（`recall_memory` 的 scope 参数）。')
        return lines.join('\n')
      }

      /**
       * 把一批 id 记进**宿主侧名单**并返回到记忆上（清/划的公共收尾）。
       *
       * 名单是权威：写档案前（`rebuild`）与每次状态更新（投影的 `pruneForgotten`）都要并它，
       * 所以"清了就真的清"靠的是这一步，不是靠删文件。
       */
      const markForgotten = (ids: readonly string[], memory: MindState['memory']): MindState['memory'] => {
        for (const id of ids) hostForgotten.add(id)
        return { ...memory, forgotten: [...hostForgotten].slice(-500) }
      }

      /**
       * `clear <层>`：只清那一层，另外两层一个字不动。
       *
       * 与 `reset-memory`（＝ `clear all`）的分工：这个是"把这一层擦掉"，那个是"三层一起擦"。
       * 两个都**不动人设与统计**（那不是记忆条目，连人设一起归零是 `/mind reset-archive`）。
       *
       * 手边是**按项目**一份的：`clear short` 清"当前项目那一份 + 『关于人』那一档"（也就是面板上
       * 当前想法显示的那些），别的项目的手边不动。
       */
      const clearLayer = (layer: string, live: MindState | undefined): string => {
        const now = Date.now()
        // 现读盘上所有会话（见 `allSessionsMemory`）：用启动时接管的那份快照去清，
        // 会漏掉"这次启动之后别人才写下的"条目，等于清了假的。
        const memory = allSessionsMemory(persist.memory, root)
        const sessionId = live?.session ?? ''
        const here = memory.entries.filter((entry) => entry.sessionId === sessionId)
        const elsewhere = memory.entries.filter((entry) => entry.sessionId !== sessionId)
        if (layer === '' || layer === 'forgotten') {
          return [
            '用法：/mind clear <here|elsewhere|all>',
            '',
            `现在：这一段 ${here.length} 条｜别处 ${elsewhere.length} 条`,
            '',
            '　· clear here　　　只清这一段（当前会话的记忆）',
            '　· clear elsewhere　只清别处（别的会话的记忆；命令碰不到它们的活状态）',
            '　· clear all　　　　两处一起清（＝ reset-memory；人设与统计不动）',
            '',
            '清是不可逆的：这些 id 会进遗忘名单，之后不会被重新接管回来。要真清，把范围写上。',
          ].join('\n')
        }

        const ids: string[] = []
        if (layer === 'here') {
          if (sessionId === '') return '这个会话还没有 id，记忆无从清起。'
          for (const entry of here) ids.push(entry.id)
          for (const entry of loadSession(root, sessionId).entries) ids.push(entry.id)
          saveSession(root, sessionId, [], now, { reason: 'manual' })
        } else if (layer === 'elsewhere') {
          for (const entry of elsewhere) ids.push(entry.id)
          // 别处的记忆分散在各自的会话文件里：逐个会话清空（只清那些真有东西的）。
          for (const other of new Set(elsewhere.map((entry) => entry.sessionId))) {
            const onDisk = loadSession(root, other).entries
            saveSession(root, other, [], now, { reason: 'manual' })
            for (const entry of onDisk) ids.push(entry.id)
          }
        } else {
          return '用法：/mind clear <here|elsewhere|all>'
        }

        const unique = [...new Set(ids)]
        // 档案那一份也要真的少了这批条目：回收站的捕获是"跟上一份落盘比，谁不见了"，
        // 命令自己不动这一份的话，清记忆就一条都记不进回收站（2026-11-16 实测）。
        const gone = new Set(unique)
        const kept = memory.entries.filter((entry) => !gone.has(entry.id))
        persist = { ...persist, memory: markForgotten(unique, { ...memory, entries: kept }), savedAt: now }
        savedSignature = signature(persist)
        const ok = writeArchive(persist)
        const what = layer === 'here' ? '这一段' : '别处'
        return [
          `已清掉${what}：${unique.length} 条。`,
          ok ? '名单与档案已经写下去（人设与统计没动）。' : '档案写入失败（原文件保留未动），但记忆已经写过空快照。',
          '',
          layer === 'here'
            ? '别的会话的记忆命令碰不到它们的活状态——要清得停机删文件，或者用 clear elsewhere。'
            : '正在跑的会话里它可能还看得见（状态由日志派生，命令改不了它）——**下一个事件起就干净**（名单每一步都会过滤）。',
        ].join('\n')
      }

      /** `forget <范围> <序号|片段>`：只在那个范围里找（序号来自 `show <范围>`，各范围各自从 1 开始）。 */
      const forgetInLayer = (layer: string, target: string, live: MindState | undefined): string => {
        const now = Date.now()
        const sessionId = live?.session ?? ''
        // 与 `showMemory` 同一分工：这一段看活状态，别处看盘（`allSessionsMemory`）。
        // 混用会让 `forget elsewhere 1` 在"这一段"的序号表上找人——删错的正是这一条。
        const all = allSessionsMemory(persist.memory, root)
        const entries: readonly MemoryEntry[] =
          layer === 'elsewhere'
            ? all.entries.filter((entry) => entry.sessionId !== sessionId)
            : (live?.memory ?? persist.memory).entries.filter((entry) => entry.sessionId === sessionId)
        const label = layer === 'elsewhere' ? '别处' : '这一段'
        if (entries.length === 0) return `${label}里现在是空的，没什么可划。`
        if (target === '') return `用法：/mind forget ${layer} <序号|片段>（序号看 \`/mind show ${layer}\`）`

        let chosen: MemoryEntry | undefined
        const asIndex = Number.parseInt(target, 10)
        if (String(asIndex) === target && asIndex >= 1 && asIndex <= entries.length) {
          chosen = entries[asIndex - 1]
        } else {
          // 检索范围就是**这一批**：别处的记忆不能因为在这里说过的某句话被误删。
          const pool: MindState['memory'] = { ...all, entries: [...entries] }
          const hits = findEntries(pool, target, 5).filter((hit) => hit.score >= 0.3)
          const first = hits[0]
          const second = hits[1]
          if (first === undefined) return `在${label}里没找到和「${target}」对得上的条目——什么都没删。`
          if (second !== undefined && second.score >= first.score - 0.02) {
            return [
              `「${target}」在${label}里对上了 ${hits.length} 条，我不替你猜：`,
              '',
              ...hits.map((hit, index) => describeEntry(hit.entry, index + 1, now)),
              '',
              `用序号（\`/mind forget ${layer} <序号>\`），或者给一段更长的原文。`,
            ].join('\n')
          }
          chosen = first.entry
        }
        if (chosen === undefined) return '没定位到要划掉的条目，什么都没删。'

        hostForgotten.add(chosen.id)
        const after = forgetEntries(
          { ...persist.memory, forgotten: [...new Set([...persist.memory.forgotten, ...hostForgotten])].slice(-500) },
          [chosen.id],
          now,
        )
        persist = { ...persist, memory: after, savedAt: now }
        savedSignature = signature(persist)
        const ok = writeArchive(persist)
        return [
          ok ? `已划掉（${label}）：[${KIND_LABEL[chosen.kind]}] ${chosen.text}` : '存档写入失败（原文件保留未动）。',
          '',
          '正在跑的会话里它可能还看得见（状态由日志派生）——**下一个事件起就干净**（名单每一步都会过滤）。',
        ].join('\n')
      }

      // ── 回收站：假删的挽回路径（恢复 / 撤销遗忘 / 真删）─────────────────────

      /** 回收站里的一条 → 内核能用的记忆条目（补回活状态时用）。 */
      const asMemoryEntry = (entry: TrashedEntry): MemoryEntry => ({
        id: entry.id,
        kind: entry.kind,
        text: entry.text,
        importance: entry.importance,
        hits: entry.hits,
        createdAt: entry.createdAt,
        lastAt: entry.lastAt,
        because: entry.because,
        origin: entry.origin,
        // 一条记忆必有家：回收站里的老条目没带会话 id 就归 `legacy`（"早先的"）。
        sessionId: entry.sessionId !== undefined && entry.sessionId !== '' ? entry.sessionId : LEGACY_SESSION,
        ...(entry.ws === undefined ? {} : { ws: entry.ws }),
        ...(entry.seq === undefined ? {} : { seq: entry.seq }),
      })

      /** 回收站里"等恢复"的那些（最近的在前）；已恢复的不再列。 */
      const pendingTrash = (): TrashedEntry[] =>
        loadTrash(root)
          .filter((entry) => entry.restoredAt === undefined)
          .sort((a, b) => b.trashedAt - a.trashedAt)

      /** 回收站里的条目"原来在哪儿"——现在只有会话这一个维度。 */
      const layerLabel = (sessionId: string): string =>
        sessionId === LEGACY_SESSION ? '早先的' : `会话 ${shortId(sessionId)}`

      /** `show trash`：把回收站摊开给人看（序号与 `restore` / `purge` 对齐）。 */
      const trashList = (): string => {
        const entries = pendingTrash()
        if (entries.length === 0) {
          return [
            '# 回收站是空的',
            '',
            '清 / 划都是**假删**：条目会先落到这里，正文留着，随时能捞回来。',
            '什么会进这儿：清空、划掉、遗忘名单过滤、手边池子淘汰——只要从三层里消失，都留一份。',
          ].join('\n')
        }
        return [
          `# 回收站（${entries.length} 条；正文还在，随时能捞回来）`,
          '',
          ...entries.map((entry, index) =>
            [
              `${index + 1}. [${KIND_LABEL[entry.kind]}] ${entry.text}`,
              `　原层：${layerLabel(entry.trashedFrom)}｜进回收站：${new Date(entry.trashedAt).toLocaleString('zh-CN')}｜为什么：${entry.trashedReason}`,
            ].join('\n'),
          ),
          '',
          '恢复：`/mind restore <序号>`（默认回原来的层，也可以 `/mind restore <序号> global` 换层）；全部恢复：`/mind restore all`。',
          '**真删**（不可逆）：`/mind purge <序号>`，或 `/mind purge trash` 清空回收站。',
        ].join('\n')
      }

      /**
       * `restore`：把回收站里的条目送回它原来那个会话。三件事必须一起做，少一件都是"恢复了但没用"：
       *   ① **撤销遗忘**——不摘名单，捞回来也会在下一个事件被过滤掉；
       *   ② **写回那个会话的文件**——立刻生效；
       *   ③ **记进 `revived`**——活状态由日志派生、命令改不了它，下一个事件由 `revive` 补上。
       *
       * 2026-11-26：没有"送回哪一层"这个问题了。一条记忆只有一个家（`sessionId`），
       * 恢复就是回它自己那个会话；`/mind restore <n> <范围>` 那个可选参数随之取消。
       */
      const restoreTarget = (target: string, layerArg?: string): string => {
        void layerArg
        const entries = pendingTrash()
        if (target === '' || target === 'trash' || target === '回收站') return trashList()
        const wantsAll = target === 'all' || target === '全部'
        const index = Number.parseInt(target, 10)
        const picked = wantsAll
          ? entries
          : String(index) === target && index >= 1 && index <= entries.length
            ? [entries[index - 1] as TrashedEntry]
            : entries.filter((entry) => entry.id === target || entry.id.startsWith(target))
        if (picked.length === 0) {
          return entries.length === 0
            ? '回收站是空的，没有可恢复的。'
            : `没对上要恢复的条目（「${target}」）——序号看 \`/mind show trash\`。什么都没做。`
        }

        const now = Date.now()
        const moved: string[] = []
        for (const entry of picked) {
          const revivedEntry = asMemoryEntry(entry)
          const sessionId = revivedEntry.sessionId
          hostForgotten.delete(entry.id)
          const stored = loadSession(root, sessionId).entries
          if (!stored.some((e) => e.id === entry.id)) {
            saveSession(root, sessionId, [...stored, toStored(revivedEntry)], now, { reason: 'manual' })
          }
          // 档案那一份也补上（`writeArchive` 只写人设与名单，记忆按会话写在上面了）。
          if (!persist.memory.entries.some((e) => e.id === entry.id)) {
            persist = { ...persist, memory: { ...persist.memory, entries: [...persist.memory.entries, revivedEntry] }, savedAt: now }
          }
          revived.push(revivedEntry)
          markTrashRestored(root, [entry.id], now)
          moved.push(`[${KIND_LABEL[entry.kind]}] ${entry.text.slice(0, 20)}…→ ${layerLabel(sessionId)}`)
        }

        persist = {
          ...persist,
          memory: { ...persist.memory, forgotten: [...hostForgotten].slice(-500) },
          savedAt: now,
        }
        savedSignature = signature(persist)
        const ok = writeArchive(persist)
        return [
          moved.length === 0 ? '一条都没恢复成功。' : `恢复了 ${moved.length} 条：`,
          ...moved.map((line) => `　· ${line}`),
          ok ? '名单也撤了（不再被遗忘挡着），档案已经写下去。' : '档案写入失败（原文件保留未动）。',
          '',
          '它会在**下一个事件**起出现在面板与注入里（状态由日志派生，这一步只能这么补）。',
        ].join('\n')
      }

      /** `unforget`：把 id 从遗忘名单里摘掉（划错了能撤回）。 */
      const unforgetTarget = (target: string): string => {
        const ids = [...new Set([...hostForgotten, ...persist.memory.forgotten])]
        if (ids.length === 0) return '遗忘名单是空的，没得撤。'
        const index = Number.parseInt(target, 10)
        const id =
          String(index) === target && index >= 1 && index <= ids.length
            ? ids[index - 1]
            : ids.find((candidate) => candidate === target || candidate.startsWith(target))
        if (id === undefined) return `没对上「${target}」（序号看 \`/mind show forgotten\`）。什么都没做。`
        const now = Date.now()
        hostForgotten.delete(id)
        persist = {
          ...persist,
          memory: { ...persist.memory, forgotten: [...hostForgotten].slice(-500) },
          savedAt: now,
        }
        savedSignature = signature(persist)
        const ok = writeArchive(persist)
        const alive = persist.memory.entries.some((entry) => entry.id === id)
        return [
          `已从遗忘名单里撤掉：${id}`,
          ok ? '名单已经写下去。' : '档案写入失败（原文件保留未动）。',
          alive
            ? '它本来就在记忆里（只是被名单挡着），现在回来了——下一个事件起出现在面板与注入里。'
            : '它已经不在记忆里了。正文在回收站：`/mind show trash` 之后 `/mind restore <序号>`。',
        ].join('\n')
      }

      /** `purge`：**真删**（唯一不可逆的地方，所以只由它来做）。 */
      const purgeTarget = (target: string): string => {
        const now = Date.now()
        if (target === '') {
          return '用法：`/mind purge <序号>`（序号看 `/mind show trash`），或 `/mind purge trash`（清空回收站）。'
        }
        if (target === 'trash' || target === 'all' || target === '回收站' || target === '全部') {
          const count = purgeTrash(root, 'all', now)
          return `回收站清空了：真删 ${count} 条，**不可逆**。以后想要后悔药就别用这条。`
        }
        const entries = pendingTrash()
        const index = Number.parseInt(target, 10)
        const picked =
          String(index) === target && index >= 1 && index <= entries.length
            ? entries[index - 1]
            : entries.find((entry) => entry.id === target || entry.id.startsWith(target))
        if (picked === undefined) return `没对上「${target}」——什么都没删（序号看 \`/mind show trash\`）。`
        const count = purgeTrash(root, [picked.id], now)
        return count === 0
          ? '它已经不在回收站里了。'
          : `已真删：[${KIND_LABEL[picked.kind]}] ${picked.text}（**不可逆**）`
      }

      try {
        /**
         * 命令层的依赖面。
         *
         * **提成变量是为了复用**：设置页的「清空所有记忆」要用同一个 `resetMemory`
         * （2026-12-04）。规则只有一处——按钮和 `/mind reset-memory` 干的事必须完全一样，
         * 各写一份必然分叉，而分叉的样子是"命令清干净了、按钮没清干净"，最难查。
         */
        commandDeps = {
            tunables: () => tunables,
            stateOfSession,
            // 命令层看到的"全部记忆"必须包括**别的会话刚写下的**（它们各在自己的文件里）。
            // 只给 `persist`（启动时那份快照）的话，`/mind show elsewhere` 永远是空的，
            // `clear elsewhere` 报"清了 0 条"——命令看着没坏，其实什么也没做（2026-11-26 实测）。
            persist: () => ({ ...persist, memory: allSessionsMemory(persist.memory, root) }),
            stats: () => stats,
            trashList: () => trashList(),
            restore: (target, layerArg) => restoreTarget(target, layerArg),
            unforget: (target) => unforgetTarget(target),
            purge: (target) => purgeTarget(target),
            forgotten: () => [...new Set([...hostForgotten, ...persist.memory.forgotten])],
            clear: (layer, live) => clearLayer(layer, live),
            remember: (query) => {
              const now = Date.now()
              // 命令层看**别处**那些会话：这一段自己的记忆要动，得让它自己走 `forget_memory`。
              const elsewhere = globalOnly(persist.memory)
              if (elsewhere.entries.length === 0) {
                return [
                  '# 别处还没有记忆',
                  '',
                  '记忆是它自己写下的（`inner_note` 的 remember 参数），每一条都归写下它的那个会话。',
                  '这一段自己的记忆：`/mind show here`。',
                ].join('\n')
              }
              const hits = findEntries(elsewhere, query, 20)
              const head =
                query === ''
                  ? `# 别处的记忆 ${elsewhere.entries.length} 条（按重要度倒序）`
                  : `# 记得「${query}」的有 ${hits.length} 条`
              if (hits.length === 0) {
                return [
                  head,
                  '',
                  '没找到。它只收"值得长期留着"的东西（明确的约定 / 偏好 / 教训），查不到不代表忘了。',
                  '不带词看一眼里面都有什么：`/mind remember`。',
                ].join('\n')
              }
              const lines = hits.map((hit, index) => describeEntry(hit.entry, index + 1, now))
              const tail =
                persist.memory.forgotten.length > 0
                  ? `已遗忘（不会再被查出来）：${persist.memory.forgotten.length} 条`
                  : ''
              return [head, '', ...lines, '', '划掉哪条：`/mind forget <序号>`。', tail]
                .filter((line) => line !== '')
                .join('\n')
            },
            forget: (target, layer, live) => {
              // 带范围的用法：`forget here 3` / `forget elsewhere 片段` —— 只在那个范围里找
              if (layer === 'here' || layer === 'elsewhere') {
                return forgetInLayer(layer, target, live)
              }
              const now = Date.now()
              if (target === '') {
                return [
                  '用法：/mind forget [here|elsewhere] <序号|片段>',
                  '',
                  '序号看 `/mind show <范围>` 的输出（各范围各自从 1 开始）；不带范围时按"别处"算（老习惯）。',
                  '关键词要够像原文——对上多条时它不会替你猜，会把候选列出来。',
                ].join('\n')
              }
              const listed = findEntries(globalOnly(persist.memory), '', 20)
              const asIndex = Number.parseInt(target, 10)
              let picked: { id: string; kind: keyof typeof KIND_LABEL; text: string } | null = null

              if (String(asIndex) === target && asIndex >= 1 && asIndex <= listed.length) {
                const hit = listed[asIndex - 1]
                if (hit !== undefined) picked = { id: hit.entry.id, kind: hit.entry.kind, text: hit.entry.text }
              } else {
                const hits = findEntries(globalOnly(persist.memory), target, 5).filter((hit) => hit.score >= 0.3)
                const first = hits[0]
                const second = hits[1]
                if (first === undefined) {
                  return `没找到和「${target}」对得上的条目——什么都没删（遗忘了就找不回来，宁可不动）。`
                }
                if (second !== undefined && second.score >= first.score - 0.02) {
                  return [
                    `「${target}」对上了 ${hits.length} 条，我不替你猜：`,
                    '',
                    ...hits.map((hit, index) => describeEntry(hit.entry, index + 1, now)),
                    '',
                    '用序号，或者给一段更长的原文。',
                  ].join('\n')
                }
                picked = { id: first.entry.id, kind: first.entry.kind, text: first.entry.text }
              }

              if (picked === null) return '没定位到要划掉的条目，什么都没删。'
              const before = persist.memory
              const after = forgetEntries(before, [picked.id], now)
              if (after === before) return '这一条已经不在长期库里了。'
              // 记进**宿主侧名单**：档案上的 `forgotten` 会被正在跑的会话下一次落盘覆盖，
              // 名单才是权威（`rebuild` 写档案前、`adoptPersist` 接管时都并它）。
              // 少了这一步，重启之后被划掉的条目会自己长回来。
              hostForgotten.add(picked.id)
              persist = {
                ...persist,
                memory: { ...after, forgotten: [...new Set([...after.forgotten, ...hostForgotten])].slice(-500) },
                savedAt: now,
              }
              savedSignature = signature(persist)
              const ok = writeArchive(persist)
              return [
                ok ? `已划掉：[${KIND_LABEL[picked.kind]}] ${picked.text}` : '存档写入失败（原文件保留未动），什么都没变。',
                '',
                '生效范围：',
                '　· 跨会话的长期库：立即生效，已经写进存档；',
                '　· 本会话内：它可能还在短期记忆里（短期由会话日志派生，命令改不了）。',
                '　　要它立刻消失，让模型调 `forget_memory` 工具——那次调用会落进日志，折叠时就删了。',
              ].join('\n')
            },
            sessions: sessionsText,
            initPersona,
            promptPreview: (live) => {
              // 「这一轮到底发出去什么」——把两段注入按**真实调用顺序**重新算一遍。
              //
              // 为什么重算而不是缓存上次结果：缓存要多维护一份"上次发了什么"的状态，
              // 而那个状态本身就可能与真相不符（这正是本命令要消除的东西）。
              // 重算是纯函数调用，没有副作用，算出来的就是下一次请求会用的那份。
              if (live === undefined) {
                return [
                  '# 这一轮发出去的提示词',
                  '',
                  '拿不到这个会话的状态，所以两段都是空的（新会话、或者投影还没走到第一步）。',
                  '先随便说一句话，再敲一次。',
                ].join('\n')
              }
              // 这里也要算上总控：否则总控关着时 `/mind prompt` 会显示「人设段 开」，
              // 而实际上一个字都没发出去——诊断自己说谎比没有诊断更坏（2026-12-07）。
              const masterOn = switchOf('enabled')
              const personaOn = masterOn && switchOf('injectPersona')
              const realtimeOn = masterOn && switchOf('injectRealtime')
              const personaBody = personaOn ? personaText(live, tunables) : ''
              const realtimeBody = realtimeOn
                ? realtimeText(live, tunables, Date.now(), undefined, switchOf('memoryEnabled'))
                : ''

              /** 一段的体检结论：开了没有、多长、撞没撞上限、撞了截在哪。 */
              const audit = (
                title: string,
                on: boolean,
                text: string,
                limit: number,
                where: string,
              ): string[] => {
                if (!on) return [`## ${title}`, '', `**没开**（设置里的开关关着）→ 这一段整段不出现。`]
                if (text.trim() === '') {
                  return [
                    `## ${title}`,
                    '',
                    `**空**。放在 ${where}，但这一轮没有任何可写的东西。`,
                    '（空是合法状态：没有素材时这一段的正确形式就是不存在，不要用废话填满它。）',
                  ]
                }
                const hitLimit = text.length >= limit - 20
                return [
                  `## ${title}`,
                  '',
                  `放在 ${where}｜**${text.length} 字**（上限 ${limit}）` +
                    (hitLimit ? `｜⚠️ **撞到上限，尾巴被截掉了**` : ''),
                  '',
                  '```text',
                  text,
                  '```',
                ]
              }

              const lines: string[] = [
                '# 这一轮真的会发出去的两段',
                '',
                '这是按**当前状态**重算出来的，不是上次发过的缓存——它就是下一次请求会用的那一份。',
                '（`/mind` 这个命令本身不进模型上下文，所以这里多长都不会撑爆什么。）',
                '',
                ...audit('人设段（系统提示词）', personaOn, personaBody, SEGMENT_LIMITS.persona, '`systemPrompt.section`，order 132'),
                '',
                ...audit('实况段（请求末尾）', realtimeOn, realtimeBody, SEGMENT_LIMITS.realtime, '`systemPrompt.context`，order 133'),
                '',
                '---',
                '',
                '## 怎么看这个输出',
                '',
                `· 两段都空 → 先看总开关（现在是 ${flag(config, 'enabled') ? '开着的' : '**关着的**'}）`,
                '· 人设段里全是"我说话：…"这种叙述句 → 那是六轴兜底文案，说明**它还没写过人格**',
                '· 实况段里全是"主要是挫败——…""合起来：…" → 那是**状态描述**，不是给人执行的指令',
                '· 存在但你觉得没用 → 先看这段话里有没有一句是"我该怎么说"，没有就是形态不对',
              ]
              return lines.join('\n')
            },
            personaFile: () => kernelPath,
            diagnose: () => {
              // 全部走实时读（2026-12-07）：这里报的是"现在是什么状态"，
              // 用启动快照报就是骗人——用户刚关了开关，它会说还开着。
              const masterOn = switchOf('enabled')
              const lines = [
                `总开关：${masterOn ? '开' : '关'}`,
                `注入：人设段 ${masterOn && switchOf('injectPersona') ? '开' : '关'}｜实况段 ${masterOn && switchOf('injectRealtime') ? '开' : '关'}`,
                `记忆：${switchOf('memoryEnabled') ? '开' : '关'}｜跨会话读取：${switchOf('memoryCrossSession') ? '允许' : '不允许'}`,
                `状态 schema：${hasZod ? 'zod（宿主自带）' : 'zod 不可用，已降级为浅校验'}`,
                `存储目录：${root}（跨会话库 global/memory.jsonl.zst｜人设与统计 global/persona.jsonl.zst）`,
                `人设内核：${kernelPath}`,
                `跨会话：会话 ${stats.sessions} 次｜回合 ${stats.turns}｜脉冲 ${stats.pulses}｜思想 ${stats.notes}｜取回 ${stats.recalls}｜遗忘 ${persist.memory.forgotten.length}`,
                describeConfig(config, ctx.logger),
              ]
              return lines.join('\n')
            },
            logTail: (limit) => logger.tail(limit),
            resetArchive: () => {
              const fresh = normalizePersist(undefined, Date.now())
              const before = persist.memory.entries.length
              persist = fresh
              savedSignature = signature(fresh)
              // 清空 = 人设层追加一份空快照 + 每个会话的记忆都清掉（读取只认最后一行）。
              const ok = writeArchive(fresh, undefined, 'manual')
              const cleared = clearSessions(root, Date.now())
              // 再留一个「下次启动清空」标记：正在跑的会话会把状态写回存档，
              // 所以真正清干净要等下一次启动（那一刻还没有会话状态，没人能写回来）。
              let marked = false
              try {
                mkdirSync(path.dirname(resetMarker), { recursive: true })
                writeFileSync(resetMarker, `${new Date().toISOString()}\n`, 'utf8')
                marked = true
              } catch (error) {
                warn(ctx, '[dsh-mind] 留不下 reset-once 标记', error)
              }
              if (!ok) return `存档清空失败（写入出错），原文件保留未动：${root}`
              return [
                `存档已清空（原有 ${before} 条记忆、${cleared} 个会话的记忆文件）：人设自我认知 + 记忆从空开始。`,
                `目录：${root}`,
                '',
                '**要彻底干净，请重启一次 DSH。** 正在跑的会话，状态是从它自己的日志折叠出来的，',
                '一有机会就会把记忆写回存档（这是当初为了可重放刻意定的规矩），所以光清存档会被它写回来。',
                marked
                  ? '标记已留下：下次启动时以空存档开始，并把这个标记吃掉。'
                  : '（标记没留下：重启后可能又被写回来，再敲一次这个命令即可。）',
                '',
                '另外：**旧会话自己的记忆，删文件删不掉**——它由那份会话日志派生。要测新数据，开一个新会话。',
              ].join('\n')
            },
            /**
             * 清记忆：手边 + 本会话日记 + 跨会话库三层全清，**人设与统计原样保留**。
             *
             * 与 `resetArchive` 的分工：那个是"从零开始的自己"（自我认知、相处统计一起归零），
             * 这个是"把记得的事忘掉，我还是我"。用户 2026-11-12 要的是后者。
             *
             * 三层都划进名单之后就**不会再回来**：写档案前（`rebuild`）与写短期/日记时
             * （`writeLayers` 里那道 `withoutForgotten`）都按名单过滤，所以正在跑的会话
             * 也写不回旧的记忆——这一条以前是做不到的（手工清盘会被会话的落盘覆盖）。
             */
            resetMemory: () => {
              const now = Date.now()
              const before = persist.memory
              // id 要从**磁盘**上收：档案里是全部会话的条目，但盘上可能还有更旧的（归档过的）。
              // 只从 `persist.memory` 收会漏——2026-11-13 真机就是这么漏的
              // （有两条没被划掉，随后又被写回盘上）。
              const ids = [...new Set([...collectMemoryIds(root), ...before.entries.map((entry) => entry.id)])]
              for (const id of ids) hostForgotten.add(id)
              persist = {
                ...persist,
                memory: {
                  ...before,
                  entries: [],
                  forgotten: [...hostForgotten].slice(-500),
                },
                savedAt: now,
              }
              savedSignature = signature(persist)
              const ok = writeArchive(persist)
              const diaries = clearSessions(root, now)
              if (!ok) return `清记忆失败（写入出错），原文件保留未动：${root}`
              return [
                `记忆已清空：原有 ${ids.length} 条。`,
                `人设、性情基线、相处统计原样保留（要连它们一起归零，用 /mind reset-archive）。`,
                `会话记忆文件清了 ${diaries} 份；那批 id 进了遗忘名单（共 ${persist.memory.forgotten.length} 条），不会被重新接管回来。`,
                '',
                '刚被划掉的条目在正在跑的会话里可能还看得见（它的状态由日志派生，命令改不了它），',
                '但盘上已经是空的、名单也挡着：重启一次 DSH 就彻底干净了。',
              ].join('\n')
            },
            /**
             * 内核回滚（v1.2 的另一半：能变，也要能退回去）。
             *
             * 为什么是**档案级**操作：当前会话的状态由日志派生，投影没有写入 API，
             * 所以改不了正在跑的会话。命令如实说明"下一个会话生效"，不装作用。
             */
            rollbackKernel: (index) => {
              const history = persist.persona.kernelHistory
              if (history.length === 0) {
                return [
                  '内核还没有变过，没有快照可回滚。',
                  '',
                  '这是正常的：内核走的是年尺度闸门（证据 ≥8 次、跨 ≥60 天）。',
                  '刚认识的这段时间里，动的应该是说话习惯（最快）和自我认知（次快）。',
                ].join('\n')
              }
              if (!Number.isInteger(index) || index < 1 || index > history.length) {
                return `快照序号要在 1..${history.length} 之间（/mind history 看序号）。`
              }
              const restored = rollbackKernel(persist.persona, index, Date.now())
              persist = { ...persist, persona: restored, savedAt: Date.now() }
              savedSignature = signature(persist)
              const ok = writeArchive(persist)
              return [
                ok ? `已回滚：内核恢复为第 ${index} 份快照之前的那一版。` : '回滚写入失败（原文件保留未动）。',
                '',
                '**生效范围：下一个会话。** 当前会话的状态由会话日志派生，投影没有写入 API，改不了正在跑的这一段。',
                `你写的 persona.md 不受影响：${kernelPath}`,
              ].join('\n')
            },
        }
        registerCommand(mindCommand(commandDeps))
        logger.info('[dsh-mind] 已注册命令 /mind')
      } catch (error) {
        warn(ctx, '[dsh-mind] 注册 /mind 失败', error)
      }
    })
  }

  // 每条会话日志走到哪个事件了。会话收尾时给日记条目写 `seq` 要用它——
  // 日记要能回答"这件事是在第几个事件上记下来的"，而这个数字只有事件里带着。
  const lastSeq = new Map<string, number>()

  // ── 会话事件 → 统计与写回 ─────────────────────────────────────
  ctx.on?.('session/event', ((...args: unknown[]) => {
    try {
      const session = args[0]
      const event = args[1] as HostEvent | undefined
      const state = stateOfSession(session)
      if (state === undefined) return
      const key = sessionKey(session)
      const seq = (event as { seq?: unknown } | undefined)?.seq
      if (typeof seq === 'number') lastSeq.set(key, seq)
      const data = event?.data as { name?: unknown } | undefined

      if (event?.type === 'turn/end') {
        stats = { ...stats, turns: stats.turns + 1 }
      } else if (event?.type === 'tool/call') {
        if (data?.name === INNER_NOTE_TOOL) stats = { ...stats, notes: stats.notes + 1 }
      }

      // 脉冲计数用**时间游标**，不能用数组长度：脉冲数组有上限，会被截断。
      const cursor = pulseCursor.get(key) ?? 0
      const fresh = state.pulses.filter((pulse) => pulse.at > cursor)
      if (fresh.length > 0) {
        const last = fresh[fresh.length - 1]
        if (last !== undefined) {
          pulseCursor.set(key, last.at)
          stats = { ...stats, pulses: stats.pulses + fresh.length }
        }
      }

      if (state.persona.kernelHistory.length > stats.kernelChanges) {
        stats = { ...stats, kernelChanges: state.persona.kernelHistory.length }
      }

      remember(key, { session, state })
      // 上下文刚被压缩过：宿主把 `surfaceOp.op === 'replace'` 挂在事件上（mind-core 的
      // `withSurfaceOp` 就是照它置 `summaryReason = 'compaction'` 的）。这是"到点总结"的
      // 第二个触发点，也是快照该记下 `reason: 'compaction'` 的时刻——中间那一段的账要在这里结掉，
      // 不能等去抖窗口：压缩把上下文换掉之后，那些账就再也追不回来了。
      const surfaceOp = (event as { surfaceOp?: { op?: unknown } } | undefined)?.surfaceOp
      if (surfaceOp !== undefined && surfaceOp.op === 'replace') {
        flush('上下文压缩', 'compaction')
        return
      }
      scheduleSave()
    } catch (error) {
      warn(ctx, '[dsh-mind] 处理会话事件失败（这一条跳过）', error)
    }
  }) as (...args: unknown[]) => unknown)

  // agent 销毁 = 这段会话要收尾了：先把"到点了"这件事走完（**规则兜底拼一段日记，不调模型**），
  // 再立刻落盘，不等去抖窗口。
  ctx.on?.('agent/disposed', ((...args: unknown[]) => {
    try {
      const payload = args[0] as { agent?: { session?: unknown } } | undefined
      const session = payload?.agent?.session
      const key = session === undefined ? '' : sessionKey(session)
      const state = session === undefined ? undefined : stateOfSession(session)
      if (key !== '' && state !== undefined) {
        // `finalize` 是纯函数：它给的是"如果就此收尾，这一段日记会长成什么样"，
        // 用来写落地文件。投影状态仍然只由日志派生，这里不（也无法）改它。
        const closed = finalize(state, Date.now(), {
          tunables,
          ...(state.session === '' ? {} : { sessionId: state.session }),
        }, lastSeq.get(key))
        remember(key, { session, state: closed })
      }
      // 会话收尾：这是这一段对话最后一份快照，理由记 `final`
      flush('agent 销毁', 'final')
    } catch (error) {
      warn(ctx, '[dsh-mind] agent 销毁时写回失败', error)
    }
  }) as (...args: unknown[]) => unknown)

  // 设置页半边：把配置接到宿主的 `settings` 服务上，再开一条受围栏的路由给客户端读写。
  // 三个服务（settings / webServer / connection）全是动态可选注入——没有它们，
  // 聊天照旧，只是设置页里没有可编辑的入口（页面会如实说明原因）。
  const bridge = registerSettingsBridge(
    ctx,
    {
      get: () => ({
        selfIntro: persist.persona.selfIntro,
        categoryNotes: persist.persona.categoryNotes,
        profileAt: persist.persona.profileAt,
      }),
      update: (fields) => {
        const hasAny = Object.values(fields).some((value) => value.trim() !== '')
        if (!hasAny) {
          return {
            ok: false,
            reason: '自我介绍不能全是空的。真要把它整个清掉，用 `/mind reset-archive`。',
          }
        }
        const now = Date.now()
        const nextPersona = applyNote(persist.persona, { persona: fields }, now, tunables, 'user')
        persist = { ...persist, persona: nextPersona }
        const ok = writeArchive(persist)
        if (ok) {
          pendingDoc.value = {
            selfIntro: nextPersona.selfIntro,
            categoryNotes: nextPersona.categoryNotes,
            profileAt: nextPersona.profileAt,
          }
        }
        return { ok, reason: ok ? undefined : '写档案失败，什么都没改。' }
      },
    },
    {
      /**
       * 重置全部配置：把设置服务里这一条的 live 字段全部回到出厂值。
       *
       * **不碰记忆、不碰自我介绍**——那两样各有自己的按钮，混在一起用户就
       * 不知道自己按的到底是哪一个了。
       */
      resetConfig: async () => {
        const face = bridge.face()
        if (face === undefined) throw new Error('这台宿主没有提供设置服务，只能在配置文件里改。')
        const current = face.get()
        await face.reset(current.revision)
        // 配置变了要重新读一遍 tunables：`config` 是启动时算出来的快照，
        // 不刷新的话"重置了但行为没变"——那是最难查的一类错。
        applyConfigFrom(face.get().value)
      },
      /** 清空所有记忆：**复用命令那条路**，规则只有一处。 */
      clearMemory: async () => {
        if (commandDeps === undefined) throw new Error('/mind 命令没注册上，清记忆暂时不可用。')
        return commandDeps.resetMemory()
      },
      /** 日志文件夹：与 `configureLogger` 给的是同一个位置（口径只此一处）。 */
      logDir: () => path.dirname(logFile(root)),
      // `openLogDir`（打开日志文件夹）已删（2026-12-04 用户决定）。
      // 原因：插件跑在宿主的 Node 进程里，拉起资源管理器要穿过 Electron 的进程模型
      // 与沙箱。实测 `spawn('explorer', [dir])` **静默什么都不做**——explorer 是单实例
      // 程序，新起的那个把请求转给已有实例就以 1 退出，而 detached 恰好切断了那条通道；
      // 换 `cmd /c start` 又依赖这个进程能不能碰到桌面会话。
      // 一条"能不能打开窗口"取决于部署形态的功能，不该留在插件里。
      // 路径照旧显示（`logDir`），可选中复制，用户自己粘贴到资源管理器地址栏。
    },
  )
  // 让前面那些 `switchOf(...)` 从这里起能读到实时配置。
  // 赋值放在 `registerSettingsBridge` 返回之后——之前调用的那些（`apply` 前半段）
  // 会退回启动快照，那条路本来就是对的：没有设置服务时也该能跑。
  bridgeRef = bridge

  logger.info('[dsh-mind] 接线完成')
}
