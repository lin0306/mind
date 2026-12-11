/**
 * 跨会话持久层：人设 / 长期记忆 / 累计统计。
 *
 * ## 为什么这里可以自己写文件，而会话状态不行
 *
 * 会话内状态（此刻的情绪、张力、脉冲）**必须**由会话投影承载：它是日志的派生量，
 * 才能重放、才能随会话销毁而回收。被查的 5 家竞品全部拿自持 JSON 当会话状态，
 * 于是状态不是日志派生、无法重放、注册挂在 root ctx 上不回收——那是最大的架构缺口。
 *
 * 但"人设跨会话保留同一份""长期记忆库"在定义上就**不在**任何单个会话日志里，
 * 投影的 `apply` 是纯函数、装不下跨会话写入。宿主确实有 `storageDomain`，
 * 但它需要 zod record schema + 与 `@deepseek-ai/dsh-*` 的依赖关系（会触发安装期硬校验），
 * 代价与收益不匹配（feiyu-memory 也是同样的结论）。
 *
 * 所以：**自己的档案文件 + 原子写 + 规范化读**。文件坏了只是"这次想不起来"，不影响聊天。
 *
 * ## v3 起：这里不再有"一个 state.json 装完"
 *
 * v2 的权威是根目录那个 `state.json`（`{format:1, mind}`），`global/`、`short/` 只是它的落地副本；
 * v3 把 `global/persona.jsonl.zst`（人设快照 + 性情基线 + 统计 + 遗忘名单）和三层记忆的快照文件
 * 变成**唯一真相**，`state.json` 只活在迁移那一次（改名进 `archive/state.v1.json`）。
 * 所以本文件现在只做三件事：算路径、给"值得写盘吗"的签名、把散在各文件里的东西**拼回一份 `MindPersist`**。
 */

import path from 'node:path'
import {
  normalizePersist,
  toPersist,
  type MindPersist,
  type MindState,
  type MindStats,
  type MemoryEntry,
  type MemoryState,
} from 'dsh-mind-core'
import { dshHome } from './host.js'
import { listSessionIds } from './layout.js'
import { loadGlobal, loadPersonaState, loadSession } from './store.js'

/**
 * 档案目录：`$DSH_HOME/dsh-mind/`。
 *
 * 返回**规范化**过的路径（斜杠风格统一、去掉结尾分隔符、去掉两头的空白）：
 * 它是"根在哪里"的唯一答案，而调用方经常拿它做包含判断
 * （`file.startsWith(rootDir(raw) + path.sep)`）。原样回传用户配置的字符串时，
 * `E:/tmp/mind` 与 `E:\tmp\mind` 会被当成两个根，包含判断就会漏。
 */
export function stateDir(raw: string): string {
  const trimmed = raw.trim()
  const base = trimmed !== '' ? trimmed : path.join(dshHome(), 'dsh-mind')
  // 统一成**平台无关**的写法：反斜杠一律转成正斜杠。
  //
  // `path.normalize` 只管当前平台的风格——Windows 上它把 `/` 改成 `\`，Linux 上它把 `\`
  // 当普通字符原样保留。所以光靠它，同一个工作区在开发机（Windows）和 CI（Linux）上会算出
  // 两个不同的根，档案分桶和 `startsWith(root + sep)` 的包含判断都会错。
  // 这段的注释一直写着"斜杠风格统一"，实现却依赖了平台——2026-11-19 被 CI 抓到（layout.test.mjs）。
  return path.normalize(base).replace(/\\/g, '/')
}

/** 人设内核文件路径（用户可编辑）。 */
export function personaFile(raw: string): string {
  return raw.trim() !== '' ? raw : path.join(stateDir(''), 'persona.md')
}

/**
 * 把 v3 的几份文件拼回一份档案。任何异常都当成"全新的"处理——
 * **不许因为某份文件坏了挡住聊天**。
 *
 * 2026-11-26 改型：记忆只有一棵树（工作区 1:N 会话，会话 1:N 记忆），
 * 所以这里要带回的是**全部会话的条目**，一张平表。
 * 每条自己带 `sessionId` 与 `ws`，读的时候不用猜它在哪一层。
 */
export function loadArchive(raw: string, now: number): { persist: MindPersist; note: string } {
  const state = loadPersonaState(raw)
  const base = normalizePersist(
    state === undefined
      ? undefined
      : {
          persona: state.persona,
          baseline: state.baseline,
          stats: state.stats,
          memory: { forgotten: state.forgotten },
        },
    now,
  )
  // 老版本的 `global/memory.jsonl.zst`：迁移之后它是"没有会话归属的那批"的家，
  // 仍然要读（迁移只跑一次，但第一跑之前它可能就有东西）。
  const global = loadGlobal(raw)
  // 每个有目录的会话各一份：这是记忆的主干。
  const entries: MemoryEntry[] = [...global.entries]
  for (const sessionId of listSessionIds(raw)) {
    try {
      for (const entry of loadSession(raw, sessionId).entries) entries.push(entry)
    } catch {
      // 读不动就跳过这一段：宁可少给几条，也不要毁掉整次接管。
    }
  }
  const persist: MindPersist = {
    ...base,
    memory: { ...base.memory, entries },
    savedAt: now,
  }
  const bits = [
    state === undefined ? '首次运行，还没有存档' : '已读存档',
    `记忆 ${entries.length} 条（分在 ${listSessionIds(raw).length} 个会话里）`,
  ]
  if (global.dropped > 0) bits.push(`另有 ${global.dropped} 条读不懂被丢掉`)
  return { persist, note: bits.join('｜') }
}

/** 从会话状态里抽出要跨会话带走的部分。 */
export function extract(state: MindState, stats: MindStats, now: number): MindPersist {
  return toPersist(state, stats, now)
}

/**
 * 落盘时该用哪份记忆——**以"这一段接管过没有"为准**（2026-12-11）。
 *
 * ## 事故
 *
 * 真机抓到两次，都是**八秒内六条记忆归零**：
 *
 * ```
 * 05:34:55  all=6｜longGroups=1
 * 05:35:00  all=0｜longGroups=0
 * ```
 *
 * ## 根因
 *
 * `toPersist(state, …)` 直接拿 `state.memory` 当档案记忆。而 `state.memory` 是
 * **这一段会话接管的那些**，不是全局真相。它什么时候会跟全局不一致？
 *
 * - 「开启记忆」关着：`adoptPersist` 一条都不接管 → 空；
 * - **HMR 重载之后**：已存在的会话不会重新跑 `init()`，`state.memory` 还是
 *   重载前那张表（重载前记忆是关的，所以是空的）；
 * - 新会话还没 hydrate。
 *
 * 三种情况叠加起来，任何一次落盘（去抖到点 / 会话结束）都能拿空表盖掉整个档案。
 * 它**一声不响**：用户只会发现"打开记忆之后怎么什么都不记得了"。
 *
 * ## 判据：`takenOver`
 *
 * **不是**看开关，而是看「这一段到底有没有把档案里的记忆接进来过」。
 * 按开关判过，真机上照样丢——开关和"接管"根本不是一回事（上面第二条就是反例）。
 *
 * | takenOver | 用哪份 | 为什么 |
 * |---|---|---|
 * | 是 | `fresh` | 折叠出来的权威：这段新写的、这段划掉的都在里面 |
 * | 否 | `stored` **合并** `fresh` | 没接管过，`fresh` 不是全局真相；但它可能含刚写的 |
 *
 * ### 为什么"没接管"要合并，不能直接用档案
 *
 * 重载后的老会话没接管过，可它照样能写新记忆（折叠进 `state.memory`）。
 * 整份丢掉就**新写的那条落不了盘**。合并能两头保住：别处的记忆不丢，刚写的也留得下。
 *
 * ### 为什么这不会挡住"划光"
 *
 * 划光发生在**接管过**的会话里（用户正常用着），那时 `takenOver` 为真，
 * 直接用 `fresh`（空）——删除照常生效，回收站也照常捕获"消失了"。
 *
 * ### 为什么不用"state 空就不覆盖"当判据
 *
 * 试过，是错的：**"这一段划掉了最后一条"和"没接管到"形状完全一样**（都是空表）。
 * 按形状判会把合法删除也挡住——划掉的条目下次落盘又长回来，回收站永远捕获不到。
 * （加过一道 `guardAgainstWipe` 兜底闸，就是这个毛病，写了又删。）
 *
 * @param fresh 从这一段状态折叠出来的记忆
 * @param stored 档案里那份（跨会话的全部）
 * @param takenOver 这一段接管过记忆吗（由 `adoptPersist` 记的标记）
 */
export function memoryForPersist(
  fresh: MemoryState,
  stored: MemoryState,
  takenOver: boolean,
): MemoryState {
  if (takenOver) return fresh
  // 没接管过：档案是底，这一段刚写的新条目并进来（按 id 去重，档案那份优先）。
  if (fresh.entries.length === 0) return stored
  const have = new Set(stored.entries.map((entry) => entry.id))
  const extra = fresh.entries.filter((entry) => !have.has(entry.id))
  if (extra.length === 0) return stored
  return { ...stored, entries: [...stored.entries, ...extra] }
}


/**
 * ## 试过、但**故意不做**的兜底：`guardAgainstWipe`
 *
 * 事故之后我想加一道闸——"非空档案绝不被写成空"，在写盘口再兜一次。写了，又删了。
 *
 * ### 它为什么是错的
 *
 * 它靠**形状**判断（`chosen` 空 + `stored` 非空 → 拦下）。而"用户划掉了最后一条记忆"
 * 和"落盘时拿到一张不该用的空表"**形状完全一样**。
 *
 * 于是它把合法的删除也挡了：用户划掉的条目下次落盘又长回来，
 * 回收站永远捕获不到"消失了"这件事。真机上直接体现为一条测试红了
 * （`模型自己划掉的（工具走日志）也会进回收站`）。
 *
 * ### 为什么不需要它了
 *
 * 事故的根因不是"少了一道闸"，而是**两个地方读了不同的开关**：
 * `adoptPersist` 读启动快照，`rebuild` 读实时值。接管时判「关」不接管，
 * 落盘时判「开」就用空表覆盖——两边一致之后这件事就不成立了。
 *
 * ### 记在这里的原因
 *
 * 「加一道兜底更安全」是错觉。**靠形状猜意图的兜底，会把真的删除当成 bug 拦下来**，
 * 而那种坏法比原 bug 更难查：数据不会丢，但"删不掉"没有任何报错。
 * 所以这里留一段说明，而不是留一行代码。
 */

/**
 * 判断"值得写盘吗"。
 *
 * 每次会话事件都写盘是不可接受的（一个回合几十个事件）。所以只比一个**签名**：
 * 人设/记忆/统计变了才写。签名本身很便宜（都是小对象）。
 */
export function signature(persist: MindPersist): string {
  return JSON.stringify({
    persona: persist.persona,
    // 记忆是一张表，整张都要算：少算了哪一段，那一段的变化就写不进盘。
    memory: persist.memory.entries,
    stats: persist.stats,
  })
}
