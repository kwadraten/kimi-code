# Tower RTS 研究模块指南

`src/features/tower/rts/` 为 Tower 增加即时战略（RTS）游戏 AI 的研究能力。LLM worker 负责构思方法和转换，确定性搜索负责组合，发布门禁决定哪些组合可以升级。最终得到的游戏 AI 独立运行，不依赖本模块，也不依赖 LLM。

## 边界

1. **Tower 仍是控制面。** mission、branch、inbox、review、rebase 和 `tower.merge` 的行为不变。RTS 状态不写入 `.tower/comms/state.json`，而是保存在 `.tower/rts/registry.json`，使用单独的锁。
2. **不带 `role` 的 spawn 没有变化。** system prompt、任务说明、工具、roster 条目和日志都与原来相同，也不会创建 registry。`TowerSendInputSchema` 和 `evaluateMissionGate` 未改动。
3. **本模块从不启动引擎。** Tower 领取 job 后，在正常权限下通过 `Bash` 运行项目自己的引擎命令，再登记结果文件。这样审批、沙箱和后台任务仍由原有机制统一处理。
4. **发布门禁排在合并门禁之后。** 它不能合并 branch，也不会补写 Tower 已丢失的 mission 状态。

## 文件

| 文件 | 职责 |
| --- | --- |
| `contracts.ts` | schema 与哈希：内核、方法包、转换、方法库、genome、评测键、证据、发布快照 |
| `roles.ts` | 角色、各角色可发送的事件，以及要移除的工具 |
| `prompts/` | 核心规范、`claude-inspired-v1` 提示词包和组合器 |
| `events.ts`、`intake.ts` | `rts.*` 消息：严格解析、登记、路由和完成检查 |
| `registry.ts`、`registryState.ts` | 带锁和修订号的存储及其 schema |
| `runner.ts` | 评测 job：去重、租约、预算台账、重试 |
| `statistics.ts`、`aresAdapter.ts` | 配对差值、序贯停止、逐次减半，以及导入 Ares 结果行 |
| `l0.ts`、`genetic.ts` | 结构检查与修复、遗传 actor |
| `execution.ts`、`kernel.ts`、`conformance.ts` | 方法在运行时的含义、K0 参考内核，以及用同一套规则检查真实 bot 的 trace |
| `issues.ts` | 哪些问题会阻止完成或升级，以及谁可以关闭它们 |
| `engineModes.ts` | 快速引擎模式能否使用、能用于什么 |
| `releaseGate.ts` | 发布检查和不可变快照 |
| `recovery.ts`、`continuity.ts` | 中断后如何处理每个 agent，以及哪些派生和恢复会被拒绝 |
| `experiment.ts` | 提示词 A/B 实验的条件、预算和比较 |
| `service.ts`、`rts-api.md` | `TowerExec` 的 `tower.rts.*` 方法及其说明 |

## 提示词

RTS worker 的 system prompt 按以下顺序组合：Tower 执行层和协议层、核心规范、提示词包、角色。mission 内容和 Tower 的补充说明在后面的第一条用户消息中，并以优先级说明结尾。`prompt_profile` 可选 `claude-inspired-v1`（默认）或 `tower-core`，后者是不含提示词包的对照组。每次运行实际使用的提示词层和任务说明按哈希保存在 `.tower/rts/prompts/`，registry 的 `runs` 记录这些哈希、模型、实际生效的 thinking 级别、工具和接口版本。worker 完成时，Tower 会补上运行时统计的 token 用量。

修改提示词时，请在 `prompts/index.ts` 中新增版本，不要直接改已发布的版本，否则以前的运行无法复现。`prompt_version` 可以用旧版本派生 worker，每个已发布版本的文本都由快照测试固定。

版本 4 为 architecture 增加论文检索和可证伪的设计实验。可以自行设计 HTN 变体。没有双方对抗搜索时，应按实际机制描述。先检查原生寻路和公开接口，再单独测试局部战术。检索受父会话权限限制，无法读取的来源须标为未核实。

需要多轮研究时，让 Tower 读取 `tower.rts.help()`，按预算依次安排调研、单项改动、反例、独立配对验证和评审。每轮用 `tower.mission` 备注记录证据、否定结果、剩余预算和下一问题。达到目标或预算上限、用户叫停或缺少条件时停止。循环由提示词引导，未新增后台调度，也不绕过发布门禁。

## 时间和比赛材料

在任务开始时告诉 Tower 可用工作时长、带时区的交付时间，以及实际提供的文件路径。可以只给一个时间限制。下面的例子给了两小时和北京时间 18 点两个限制。

```js
await tower.init({
  workBudgetMs: 7_200_000,
  deadline: '2030-05-01T18:00:00+08:00',
  referencePaths: ['games/final.rep', 'notes/opening.md'],
})
console.log((await tower.status()).time)
```

工作时长从初始化开始，包含等待、构建和对局。并行代理共享一段时间。退出 Tower 后暂停，再进入时继续。未正常退出就重启时，离线时间计入工作时长。绝对截止时间一直有效。重复初始化保留已用时间及未指定字段，清除某个限制用 `null`，清除路径用 `[]`。完整清理已关闭任务后，下一个目标重新初始化。

Tower、worker 和 reviewer 在模型请求时收到提醒。新回合、上下文丢失、设置变化或超时会刷新提醒，连续工具调用期间约每 30 秒在下一次请求时刷新。精确余额见 `time.workRemainingMs`、`time.deadlineRemainingMs` 和取较小值的 `time.remainingMs`。提醒不会中断工具或强制切换阶段。Tower 根据实测的评审、构建和验证耗时自行安排集成。评测任务另用 `tower.rts.budget`。

默认提示词 v6 引导 Tower 从已结束、获准分析的训练局中选出强敌，下发回放路径、双方席位、关键帧和具体问题。对照双方的指令与实际结果，找出可以模仿或反制的决策。使用对局中合法可见的信号设计响应，换出生点复测。保留独立评测局，避免用于调参。旧版 v1 至 v5 仍可复现。

提示词也要求在提供人类录像、回放或经验文档时先查阅相关材料。Tower 向每个 worker 和 reviewer 明确下发路径、读取方式和已知时间点，并核对私有 worktree 能否访问。路径列表最多 32 项，大型资料集可以指向索引。路径不会授予额外权限。引用文件和帧号、时间戳或段落，区分事实和动机推测。打不开就报告，没提供就按现有证据继续。

## 消息

RTS 消息使用 `tower.send`。subject 是事件名，body 是 `{ "schemaVersion": 1, "eventId": "...", "payload": { ... } }`。格式错误或发送者角色无权发送的事件，会在保存和投递之前被拒绝。重复的事件不会再次登记或投递；同一个 `eventId` 携带不同内容时会被拒绝。`tower.rts.help({ event })` 的 `output` 是一个有效示例和 schema 无法表达的规则，`payloadSchema` 是 schema。payload 被拒绝时，会指出出错的字段并给出它们的有效写法。如果脚本没有处理被拒绝的 RTS 消息的返回值，`TowerExec` 也会输出拒绝原因。

`rts.discipline-report.v1` 携带核心规范的证据：数据来源与复用的 API、性能数据、画面检查。`tower.complete` 要求有针对当前 branch tip 的报告、该角色的交付物、（需要研究对局的角色）replay 分析，并且每个 blocker 级缺口都已得到答复。如果方法的子任务使用了 kernel 中不存在的任务，它也会拒绝完成。counter 可以在 `counterMethod` 中写明用来应对的方法，但该方法必须先登记，因此同样要经过这项检查。

## 评测

job ID 是评测键的哈希，评测键包括 genome、方法库、转换集、commit、构建、基线、接口版本、引擎版本、引擎模式、面板、地图、对手、seed、配对方式和保真度。其中任何一项改变，之前的证据就不再适用。

| 级别 | 能证明什么 |
| --- | --- |
| L0 | 结构合法，不进行对局 |
| L1 | 用基线和候选分别重放已记录的状态，指令发生了变化；只有检查通过的结果会被拒绝 |
| L2 | 在抽象模型或已通过校准的近似引擎上的初筛 |
| L3 | 从同一个引擎 checkpoint 分支 |
| L4 | 仅限正式引擎，也是唯一能支持发布的级别 |

每份证据都绑定候选 commit、构建、方法库、转换集、接口版本和引擎版本。发布门禁对 L1 至 L4 都检查这项绑定，遗传 actor 也只读取绑定相同的训练证据，并按排名从最优前沿中抽取亲本。

统计方法遵循 Ares 使用的定义：按地图、阵营、对手和 seed 配对；区间按 seed 聚类；序贯判定使用 empirical Bernstein 界。这里根据定义重新实现，没有复制 Ares 的源码。

默认发布策略（64 个 seed 聚类、alpha 0.05、最差对手不低于 -0.1、无效格不超过 2%、决策耗时 p95 为 200 ms、不允许超时）只是起点，尚未用真实对局校准。可以传入 `policy` 覆盖。

## 引擎

`third_party/ra-arena` 是进行正式对局的引擎，包括 RA Arena 的无头主机、对局裁判，以及两者依赖的 VERA20K 修改版。它是一个 git subtree，只包含 `third_party/ra-arena.keep.json` 列出的路径。不要手工修改其中的文件；应在 RA Arena 中修改，再导入新的 commit：

```sh
node scripts/sync-ra-arena.mjs <仓库> <commit>
```

脚本先筛选文件再导入，因此 VERA20K 法律声明中保留权利的图像不会进入 Git 历史。

构建引擎需要 Rust 和 .NET 8 SDK。构建后即可执行一个已领取的 job：

```sh
node scripts/rts-engine/build.mjs
node scripts/rts-engine/run-matches.mjs --job .tower/rts/jobs/<jobId>.json --bots bots.json
```

- `RA2_DIR` 或 `--game` 指定你自己的 Yuri's Revenge 数据目录。本仓库不包含任何游戏数据。
- `bots.json` 给出两组各自的启动命令和固定的对局设置。[`engine.test.ts`](../../test/features/tower/rts/engine.test.ts) 是完整示例，使用 `scripts/rts-engine/example-bot.mjs` 中的小型 bot；构建好引擎并设置 `RA2_DIR` 后，这项测试才会运行。bot 使用的协议见 `third_party/ra-arena/docs/bot-protocol.md`。
- 如果 job 的引擎版本、基线或 bot 构建与实际要运行的不一致，命令会拒绝执行。`--describe` 输出评测键所需的引擎版本。
- 命令把结果写入 job 的 `resultsDir`，到达预留时长即停止，重新模拟每份 replay，并生成供 `tower.rts.settle` 使用的 `result.json`。一对对局的最终状态如果相同，就不能说明候选有任何效果；所有配对都如此时，检查项 `arms-differ` 不通过。

Tower 本身仍不启动任何引擎。引擎是独立的程序，只通过文件与它交换数据。

## 方法的运行时含义

`execution.ts` 用一个状态机处理资源、所有权、前置条件、持续条件、中断点、退出状态、桥接和到达状态。`kernel.ts` 用它规划，`conformance.ts` 用它检查 trace，因此两者不会产生偏差。`rts.conform` 检查真实 bot 导出的 trace。发布门禁要求同一构建有一份无违规的 trace，并且用到所选的每个方法和转换。

## 提示词实验

`rts.experiment` 固定实验条件，`rts.compare` 评判各次运行。A 组是 `tower-core`，B 组是 `claude-inspired-v1`。模型、thinking 级别、工具、提示词、token 和对局数都从 registry 读取，不采用调用方填写的值。固定对局预算和固定 token 预算分开报告。

## 恢复

agent ID 只在一个会话内唯一，因此用会话加 agent ID 来标识一次运行。

| 情况 | 处理方式 |
| --- | --- |
| 同一会话，worker 正在运行 | 让它继续运行，用消息沟通 |
| 同一会话，worker 已终止或提前空闲 | 先诊断，再恢复同一个 agent ID |
| 同一会话，reviewer 已终止 | 先诊断，仍需要时派生新的 reviewer |
| mission 由另一个会话运行过 | 派生新的 worker，角色从 registry 继承 |
| Tower 状态丢失 | 核对 Git、日志和 registry，不虚构完成记录 |
| 用户停止了 agent | 询问用户，之后的会话也一样 |
| survey 已完成，worker 也已结束 | 用 `tower.merge` 关闭；reconcile 监视会为此唤醒空闲的 tower |

只要存在 `.tower/rts/registry.json`，`tower.init()` 和 `tower.status()` 就会显示待处理的步骤，因此只调用这两个方法的 tower 也能看到。没有该文件时，两者的行为不变。

重新创建丢失的状态时，`tower.init()` 会清空活动日志。在此之前，日志中显示已合并或被用户停止的运行会先在 registry 中标记。丢失状态中的运行会一直列在步骤中，直到其分支已合并，或新状态有了自己的运行。被用户停止的运行则保留到出现相同角色的新运行为止，或者保留到用户答复之后有 worker 启动为止。

停止原因是 `isUserStopReason` 认可的两种之一时，视为用户停止：核心的取消文本，或终端中 `/tasks` 发送的 `USER_STOP_REASON`。这适用于所有 Tower agent，无论是否带角色。

对于带角色的 agent，其中三条规则由代码强制执行，不只写在提示词里：

- reviewer 永远不会被恢复。
- 用户停止的 agent，在用户再次发送消息之前，既不能恢复，也不能由别的 agent 替代。代码无法判断那条消息是否同意恢复，因此提示词仍要求先询问用户。
- 如果停止发生在打开会话之前，用户的消息必须晚于 tower 得知这次停止的时间。得知的途径是 `tower.init()`、`tower.status()`、`tower.rts.status()` 或被拒绝的派生。否则，新会话中的第一句“继续工作”就会被当成答复。这条规则保护被停止 agent 的 mission。Tower 状态丢失后，mission ID 不再对应，因此所有新 worker 都要等待，无论是否带角色。所以，即使用户在第一条消息中就要求重新启动，也会再被询问一次。
- 一个 mission 不会有两个同时存活的 worker。这包括在已有 worker 运行时恢复另一个，以及两次派生同时准备的情况。

除了能识别来自 `/tasks` 的停止之外，不带角色的 agent 行为与以前相同。

## 基线

| 来源 | commit | 许可证 | 用途 |
| --- | --- | --- | --- |
| [Kimi Code](https://github.com/kwadraten/kimi-code) | `f1919722ee9915f665cb41f746c6fb9c0a9b0f45` | MIT；从本仓库起为 GPL-3.0-only | 直接扩展 |
| [RA Arena](https://github.com/kwadraten/ra-arena) | `54611fa2c662e100f9633c92f912af234fdfaed0` | GPL-3.0 | 无头主机、裁判、协议及 C++ SDK 源文件位于 `third_party/ra-arena`。不包含 Ares，只读取它的结果文件 |
| VERA20K 0.5.0，位于 RA Arena 的 `third_party/vera20k` | 同上 | GPL-3.0-only 及附加条款 | RA Arena 中的修改版属于同一个 subtree，作为独立进程运行 |

## 不包含的内容

- 快速引擎模式和 checkpoint：Exact Fast、Approx Fast，以及从保存的状态分支（L3）。引擎核心能够保存和恢复模拟状态（`sim/snapshot.rs`），但对局主机还没有提供相应的命令。`rts.qualify` 只评判这些模式的测量结果。发布门禁只接受正式引擎的 L4 结果，因此快速模式不能支持发布。
- 游戏 bot。`kernel.ts` 是一个小型参考实现。bot 需要在自己的运行时中实现相同语义，并用 trace 证明。
- 实验结果。目前来自真实对局的证据只涉及一组 bot 参数，也没有用本模块跑过提示词实验或 K1 发布。[审计文档](tower-rts-audit.md)列出了已验证和受阻的内容。
