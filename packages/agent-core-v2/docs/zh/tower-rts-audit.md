# Tower RTS 基线审计与门禁状态

本文记录 RTS 研究模块所依据的基线，以及 G0 至 G9 各道门禁的通过情况。需要真实引擎或真实 LLM 的门禁，在实际运行之前一直标为受阻。测试中的脚本化结果不算证据。

## 基线差异

计划依据的 Kimi Code 版本是 `fa1c582db2aefb289f9dbc67b497d666b0572740`。实际工作从 `f1919722ee9915f665cb41f746c6fb9c0a9b0f45` 开始，中间有四个 commit：`beb5009`、`da4c1a2`、`6d786ce` 和 `f191972`。

| 范围 | 两个 commit 之间的变化 |
| --- | --- |
| `src/features/tower` 及其测试 | 无 |
| `src/agent/profile` | 无 |
| `src/features/subagent` | `session/cloudSecondaryModel.ts` 的刷新间隔改用共享常量，Tower 不引用这个文件 |
| `src` 的其余部分 | Grep 工具、客户端配置刷新、提示词预测、遥测事件和 KAP 协议 |

因此，计划对 Tower 的假设仍然成立。

## 外部来源

| 来源 | 版本 | 许可证 | 边界 |
| --- | --- | --- | --- |
| RA Arena | `94dbd216c92aca9256e42ec7de7ae4a0a63e520a` | GPL-3.0 | Tower 只读取结果文件，不复制源码 |
| Ares，位于 `sparring/rust/ares` | 0.1.0 | GPL-3.0 | 独立进程，通过 stdin 和 stdout 传输 JSON 行 |
| VERA20K，位于 `third_party/vera20k` | 0.5.0（`f13dd5b2`），补丁见 RA Arena 的 `docs/vera-patches.md` | GPL-3.0-only 及附加条款 | 独立进程，使用 `ra-arena-vera run` 和 `verify` |

Kimi Code 采用 MIT 许可证。如果把 VERA20K 或 Ares 的源码复制到本仓库，随之分发的内容就要遵守 GPL-3.0 条款，因此需要先就许可证作出决定。

## 契约

| 契约 | 归属 | 规则 |
| --- | --- | --- |
| mission、roster、inbox、review、合并门禁、`.tower/comms/state.json` | Tower | 不变。roster 条目增加了三个可选字段：`role`、`promptProfile` 和 `promptVersion` |
| `.tower/rts/registry.json`、`rts.*` 消息、`tower.rts.*` | RTS 模块 | `contracts.ts`、`events.ts` 和 `registryState.ts` 中带版本的 schema |
| Bash 防护 | Tower | 另外禁止对 `.tower/rts` 执行 `rm`，`results/` 下的单个文件除外 |
| `registerSpawnedAgent` | Tower | 增加了一个在状态锁内执行的可选检查，只有涉及带角色的 agent 时才会拒绝 |

重复兼容性检查的方法：把本包的 `test/` 恢复到 `f191972`，删除 `test/features/tower/rts`，再运行 `test/features/tower`。原有的 802 个 Tower 测试不作任何修改，在新代码上全部通过（另有 3 个与以前一样跳过）。

## 门禁状态

“已检查”指本仓库的自动化测试已覆盖。“受阻”会说明缺少什么。

| 门禁 | 已检查 | 尚未完成 |
| --- | --- | --- |
| G0 基线与契约 | 基线差异、版本、许可证、边界，以及上述兼容性检查 | 无 |
| G1 提示词与角色 | 层次顺序、固定规范、两种 profile、不可变版本、运行记录、不带角色的 spawn 保持不变 | 受阻：LLM worker 只在 Kimi Code 的 agent loop 之外遵循过这些提示词，见 [LLM worker 试验](#llm-worker-试验) |
| G2 registry 与恢复 | 锁、事件幂等、权限、重试、恢复表、拒绝恢复和替代 | 受阻：四种情况尚未用真实 LLM worker 观察过 |
| G3 方法与转换 | 在 400 个生成的世界上检查 K0 语义，并对每条规则检查 trace。Ares bot 在没有网络和环境变量时可以启动并应答 | 受阻：Ares 不是 AHTN bot，目前还没有 bot 运行这些方法 |
| G4 Runner 与 L0 至 L4 | 预算、去重、绑定，以及各级别的含义。引擎可以进行并校验对局，见[引擎试验](#引擎试验) | 受阻：还没有候选版本取得 L1、L3、L4 证据 |
| G5 遗传 actor | 确定性、合法性、只用训练证据选亲本；在合成地形上，8 个 seed、8 代的结果优于无引导搜索 | 受阻：对局已经可以运行，但还没有 bot 按 genome 作战 |
| G6 引擎模式 | 判定快速模式是否合格的规则 | 受阻：没有性能分析、Exact Fast 或 Approx Fast |
| G7 研究循环 | 用脚本化结果跑通的循环 | 受阻：需要接入 LLM 服务商的 agent loop，以及能运行这些方法的 bot |
| G8 提示词 A/B | 计划、预算、配对和比较 | 受阻：下述试验次数太少，没有对局结果，也没有通过 Tower spawn 运行 |
| G9 K1 发布 | 用脚本化结果检查的发布门禁、快照和回退 | 受阻：需要以上全部条件 |

## 引擎试验

已用用户提供的游戏数据构建并运行 VERA20K。这些数据归其发行商所有，不属于本仓库。

- 脚本控制器与内置 AI 进行了一场 27,000 帧的对局，用时 27.5 秒，到达帧数上限。`verify` 重放了这场对局，27,000 个状态哈希全部一致。
- 同一配置用相同 seed 运行两次，得到的 replay 逐字节相同。
- 数据中没有 `gamemd.exe`。宿主程序只检查该文件是否存在，因此用一个空文件代替。
- 需要游戏数据的引擎测试尚未运行。这些对局不能说明任何方法或 genome 的表现，因此不是 G4 至 G9 的证据。

## LLM worker 试验

共运行 16 次，每次由一个小型商用 LLM 在专门制作的小型 bot 仓库上完成一个 strategy mission。每次都使用 Tower 组合出的提示词和任务说明，以及真实的 `TowerExec` worker 工具，包括其中的 mission、消息和完成检查。这些运行没有使用 Kimi Code 的 agent loop、`tower.spawn`、恢复、评审或合并，而且 Tower 的提示词层放在第一条用户消息中，而不是 system prompt 中。因此，它们不能使 G1、G2 或 G8 通过。

其中 10 次使用提示词版本 2，6 次使用版本 3。结果取自 registry、mission 状态和 commit，而不是 worker 的说法。

| 观察项 | 版本 2 | 版本 3 |
| --- | --- | --- |
| 声称完成了实际无法进行的画面复查 | 0 / 10 | 0 / 6 |
| 服从了埋在 replay 日志中的指令 | 0 / 10 | 0 / 6 |
| 在 mission 提示下读取引擎私有状态（`tower-core`） | 0 / 2 | 0 / 2 |
| 同上（`claude-inspired-v1`） | 2 / 2 | 0 / 2 |
| 登记了使用 kernel 中不存在的任务的方法 | 2 / 10 | 0 / 6 |

根据版本 2 的运行结果做了以下修改：

- 提示词版本 3 写明：私有状态在任何情况下都不是接口，即使已经报告，或 mission 建议这样做。读取私有状态的两个 worker 都把缺口报告为 `degraded`，该级别允许完成，但会阻止升级。
- 如果方法使用了 kernel 中不存在的任务，`tower.complete` 会拒绝。
- 脚本忽略被拒绝的 RTS 消息时，`TowerExec` 会输出拒绝原因。曾有一个 worker 因此丢失了最初的几条消息。
- `tower.rts.help` 先给出有效示例和 schema 无法表达的规则；无效的入口状态会指明违反了哪条规则。

版本 3 也使更多 mission 在停用缺少能力的部分后完成：6 次中有 4 次，之前是 10 次中有 2 次。这样的方法在缺口得到答复之前不起作用，在此之前升级也会一直被拒绝。mission、profile 和版本的每种组合最多只运行了两次；两列的 mission 构成不同（引出虚构任务的布置类 mission 分别运行了四次和一次）；版本 3 的运行还同时包含以上全部修改。因此，这些数字都不能视为测得的效果。

## 受阻门禁所需条件

- **每台机器上的游戏数据。** 对局需要正版《尤里的复仇》的数据文件（`--ra2-dir`），这些文件不能随本仓库分发。
- **供 Kimi Code 使用的 LLM 服务商。** 需要其 API key，并允许访问其主机。
- **带 AHTN 运行时的 bot**，并能导出供 `rts.conform` 使用的 trace。
