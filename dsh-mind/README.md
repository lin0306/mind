# dsh-mind

让 DSH 里的 agent **有一个人格**——不是给回复贴情绪标签，是它自己说话的时候就像那个人。

## 它解决的问题

大多数"人设"插件的做法是往提示词里塞一段描述：

```
你现在是一个温柔、专业、有耐心的助手。
```

模型读到这句话不会变温柔。它只会被动地"知道自己应该温柔"，然后照样写原来那套话。

**dsh-mind 的判据只有一条：能不能改变下一句话。**
删掉这段注入——模型的下一句会变吗？不会，那它就不该在提示词里。

据此它只做两件事：

| 做什么 | 怎么做 |
|---|---|
| **人格文档**（系统提示词，变化极慢） | 一份**自己写的** Markdown，每条都是"什么情况下我怎么做"的判例，不是形容词 |
| **这一轮怎么调**（请求末尾，只有一句） | 紧一点 / 松一点 / 什么都不说 |

情绪**不进提示词**。它只决定那一句话的语气档位，以及慢慢影响人格往哪儿长。

> 演示：给同一句话配两套人格，回复长度差 4 倍、结构完全不同。
> 脚本在 `scripts/ab-persona.mjs`（`node scripts/ab-persona.mjs`）。

---

## 装法

```bash
dsh plugin --profile <profile> add @lin0306/dsh-mind
```

本地开发直接指目录（指向**插件包**这一层）：

```bash
dsh plugin --profile <profile> add file:E:/code/thought/dsh-mind
```

**零运行时依赖**：内核在构建时被内联进产物，装的时候不需要解析任何外部包。

## 第一次用：让它写一份人格

装好之后在会话里敲：

```
/mind init
```

它会问五个问题（名字、怎么称呼你、说话风格、受不了什么、要守什么规矩），
答完自己写一份人格文档。

**之后这份文档归它自己维护**——它可以自己改。你也能在设置页「心念 → 自我介绍」里直接改，
你的改动会盖掉它的，但它下次还可以再调。这是刻意的：冻住人格不叫保护，那它就只是一份配置文件。

不写也能跑，会按六轴性情给一个兜底风格。

## 命令

```
/mind               状态：情绪 / 记忆 / 人格 / 配置
/mind prompt        这一轮实际发出去的提示词（两段原文 + 体检）
/mind init          由它问几个问题，写一份人格
/mind init reset    按这些天的经历重写
/mind remember [词] 记忆里有什么；带词就只列相关的
/mind forget [词]   替它划掉一条
/mind restore <id>  从回收站捞回来
/mind purge <id>    真删——唯一不可逆的口子
/mind sessions      有哪些会话的记忆可读
/mind log           插件自己的日志
/mind reset         重置全部配置（不碰记忆与人格）
```

**删除一律是假删**：清掉的东西先进回收站，`restore` 捞得回。真删只有 `purge` 一个口子。

## 配置

全部在设置页「心念」里改，改完**即时生效**（位置：设置 → 心念）。

也可以在 profile 的 `cordis.patch.yml` 里给自己那条加 `config:`：

```yaml
- id: mind
  config:
    halfLifeMin: 45        # 情绪来得快去得也快（默认 90 分钟）
    memoryEnabled: true    # 打开记忆
    debugLog: true
```

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | **总控制**。关掉之后所有行为停用，两段注入停止，三个工具从工具列表里消失 |
| `injectPersona` / `injectRealtime` | `true` | 两段注入分别开关；全关即零提示词开销 |
| `baselineValence` / `baselineArousal` / `baselineDominance` | `0.05` / `0.25` / `0.5` | 静息性情（效价 / 唤醒 / 支配感） |
| `halfLifeMin` / `moodHalfLifeHours` | `90` / `12` | 即时情绪与心境的半衰期 |
| `gain` | `1` | 情绪有多容易被推起来 |
| `voiceDrift` / `kernelDrift` | `0.2` / `0.02` | 演化的漂移上限（说话习惯按周 / 内核按年） |
| `characterEvidenceFloor` | `3` | 一个性格维度要见过多少次行为才算数 |
| `memoryEnabled` | `false` | **开启记忆**。默认关——不打开就什么都不记，也不会去查 |
| `memoryCrossSession` | `true` | 允许跨会话读取 |
| `memoryLongMax` / `recallLimit` | `400` / `5` | 记忆额度 / 单次取回上限 |
| `memorySummarySteps` | `20` | 每走多少步提醒它回头总结一次 |
| `heavyTokens` / `longUserChars` | `8000` / `1200` | 什么算"这一轮很重" |
| `personaPath` / `stateDir` | 空 | 人设内核文件 / 档案目录（默认在 `$DSH_HOME/dsh-mind/`） |
| `debugLog` | `false` | 调试日志（写入 `$DSH_HOME/dsh-mind/log/mind.log`） |

**开关的语义是硬闸**，不是"内部逻辑失效"：

| 开关 | `inner_note` | `recall_memory` | `forget_memory` | 两段注入 |
|---|---|---|---|---|
| 全开 | ✅ | ✅ | ✅ | ✅ |
| 关闭记忆 | ✅ | ❌ | ❌ | ✅ |
| 总控关闭 | ❌ | ❌ | ❌ | ❌ |

关掉一个功能，它的**入口也会消失**——模型看不见就不会去调，不会白查一次然后怀疑自己记错了。

## 记忆

**一条记忆的家 = 写下它的那个会话。** 工作区是会话的属性，不是记忆的第二层家。

```
工作区 ─── 会话 ─── 记忆
```

于是「这一段」「本项目的别的会话」「别的项目」不是三份数据，而是同一张表的三个过滤——
不需要"升格""搬家""去重副本"那一整套补丁。

- **记忆不注入上下文**，只在请求末尾给一行数量索引（这一段 N 条、同项目别的会话 M 条）。
  它想用得自己调 `recall_memory`——像人回想，想不起来就说想不起来。
- **会淡忘**：按最后一次被翻到的时间分三档，只在念出来时改措辞——
  7 天内原样、7–60 天加「（记不太清了）」、更早加「（很早以前的事，细节可能不准）」。
  **数据一个字不动**，改的只是它说出口时的措辞。
- **划掉是假删**：进回收站，`/mind restore` 捞得回。指认不明时（片段对不上、同时对上好几条）
  **什么都不删**——宁可没删掉，不可删错。

> 检索按**字面重合**算分，所以工具描述里要求写关键词而不是整句问句。
> 问法差太远就会真的想不起来——这是刻意的：宁可说"记不清"，也不要硬凑一条答非所问的。

## 人格

人格文档按小节写，每条都是判例：

```markdown
## 我怎么想事
- 有风险的事先把代价摊开讲清楚，再问要不要做。

## 我怎么说话
- 开口直接进事。"行"、"这个不行"都是我的开头。

## 我不用这些词
- 总之、希望对你有帮助、让我来分析一下
```

| 小节 | 写什么 |
|---|---|
| 我怎么想事 | 判断顺序：先信谁、不确定时问还是做、错了先认还是先解释 |
| 我怎么说话 | 语言指纹：怎么开头、怎么转折、怎么说"不知道"。**要给原句** |
| 我不用这些词 | 禁用词表 |
| 我的脾气 | 什么时候不耐烦、什么时候认真，各给具体行为 |
| 我喜欢什么 | 什么愿意多做一点 |
| 我这儿有点矛盾 | 一处自相矛盾但真实的描述 |

**长对话里它会把自己找回来**：每隔 25 步，实况段末尾会多一句
「还是那个我：…」（从「我怎么说话」里抽的第一句，约 25 字）。
防的是上下文压缩之后"记得聊过什么，但不记得自己是谁"那种无声退化。

## 数据在哪

全部在本地，**不发任何网络请求**：

```
$DSH_HOME/dsh-mind/
├── persona.md                       人设内核，**你可以直接改**（首次运行给一份带注释的模板）
├── global/
│   ├── persona.jsonl.zst            人格 + 内核 + 累计统计（一行一份完整快照，读最后一行）
│   ├── memory.jsonl.zst             跨会话记忆
│   └── summary.md                   给 `recall_memory` 用的会话简介
├── sessions/<会话 id>/
│   ├── memory.jsonl.zst             这一段对话的记忆
│   └── summary.md
├── trash/memory.jsonl.zst           回收站（假删的都在这里）
└── log/mind.log                     调试日志（打开 `debugLog` 才有）
```

**为什么一行一份完整快照**：追加写、读最后一行 = 天然可修订，而且原数据一个字节都不删。
库坏了只当"这次想不起来"，不会让插件崩掉。

## 架构

```
mind/（仓库）
├── mind-core/       内核（包名 mind-core，与 agent 无关的逻辑）：人格 / 情感 / 记忆的纯逻辑
│                    纯函数、零 DSH 依赖、可回放
└── dsh-mind/        插件包（仓库里唯一发布的那个）
    ├── src/         DSH 适配层：只做接线 / 翻译 / 容错
    ├── client/      左侧栏面板（ECharts 按需打包进单文件；运行时依赖仍为空）
    └── adapters/cli/  第二个 adapter：零 DSH 依赖，跑同一份 core
```

**开发时是两个包，发布出去的是一个包。** 构建时 `tsdown` 把内核（连同依赖）内联进
`lib/index.js`，所以 `dependencies` 是空的、零运行时依赖——

客户端图表用 ECharts：只引 `echarts/core`、`echarts/charts`、`echarts/components`、
`echarts/renderers` 里用到的模块（折线 / 雷达 / 横条 + 网格 / 图例 / 提示 / 刻线），
由 `tsdown.client.config.ts` 打进 `client/index.js`。ECharts 只放在 `devDependencies`，
不留在发布包的运行时依赖里；安装后不需要额外解析任何依赖。

> 插件是被 `dsh plugin add` 装进 profile 的，依赖不一定被解析，
> 产物里留着外部 import 就是"装上了但不激活"。

两道边界靠包边界强制，不靠自觉：`mind-core` 的 `dependencies` 为空、不依赖任何
`@deepseek-ai/*`、连 `tsconfig` 的 `types` 都是空的——在 core 里 import 宿主的东西，构建就会失败。

想接别的 agent：`createMind()` 拿门面，`observe(事件)` 喂折叠，`assemble()` 取两段文本，
`recall()` / `panel()` / `persist()` 按需用。**core 一行不用改。**

```bash
node adapters/cli/mind-cli.mjs --demo
```

## 开发

在仓库根跑（根 `package.json` 只是 workspace 根）：

```bash
pnpm install
pnpm build      # 内核 → tsdown（内联进 lib/index.js）→ 客户端信封
pnpm test       # 全量测试
pnpm validate   # 发布前自检（53 项）
pnpm demo       # 第二个 adapter（不碰 DSH）
```

测试分三层：

| 层 | 文件 | 管什么 |
|---|---|---|
| 机制 | `mind-core/test/` | 半衰期、证据制、漂移上限、记忆召回、记忆淡化措辞、人格回声 |
| 接线 | `test/adapter.test.mjs` | 用**假宿主**：事件进得来、状态出得去、提示词真有那一段、档案真落盘、工具真注册上 |
| 契约 | `test/manifest.test.mjs` `test/client.test.mjs` | 配置清单形状、volatile 引用能解开、客户端产物链路 |

**测试全绿不等于插件能用。** 这个项目踩过的坑里，有一类是"全绿状态下真机完全不工作"：
`Config` 缺 `~standard`、登记工具时丢了 `this`、配置字段没标 `volatile`（设置页连记录都找不到，
存不进去还不报错）。只有真跑一次才会露出来。

## 发布

发到 npm 走 GitHub Actions（tag 驱动，Trusted Publishing / OIDC），本机不登录 npm、不跑 publish：

1. `dsh-mind/package.json` 与 `mind-core/package.json` 的 `version` 一起改（自检要求两包一致）
2. 提交、推送
3. 打同名 tag 推上去：`git tag v<版本号> && git push origin v<版本号>`
4. CI 校验 tag 与 `package.json` 的一致后，构建 → 测试 → 自检 → `npm publish --provenance`

**只发一个包**：内核已内联，`dependencies` 为空；`mind-core` 是 `private: true`。
`lib/` 与 `client/index.js` 不进 git，产物由 CI 现场构建。

## 许可

MIT。客户端内联了 ECharts（Apache-2.0）、zrender（BSD-3-Clause）与 tslib（0BSD），
见 `THIRD_PARTY_NOTICES.md`。
