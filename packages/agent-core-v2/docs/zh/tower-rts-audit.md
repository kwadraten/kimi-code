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
| G1 提示词与角色 | 层次顺序、固定规范、两种 profile、不可变版本、运行记录、不带角色的 spawn 保持不变 | 受阻：没有真实 LLM 的运行 |
| G2 registry 与恢复 | 锁、事件幂等、权限、重试、恢复表、拒绝恢复和替代 | 受阻：四种情况尚未用真实 LLM worker 观察过 |
| G3 方法与转换 | 在 400 个生成的世界上检查 K0 语义，并对每条规则检查 trace。Ares bot 在没有网络和环境变量时可以启动并应答 | 受阻：Ares 不是 AHTN bot，目前还没有 bot 运行这些方法 |
| G4 Runner 与 L0 至 L4 | 预算、去重、绑定，以及各级别的含义 | 受阻：没有来自真实引擎的 L1、L3、L4 证据 |
| G5 遗传 actor | 确定性、合法性、只用训练证据选亲本；在合成地形上，8 个 seed、8 代的结果优于无引导搜索 | 受阻：没有真实对局证据 |
| G6 引擎模式 | 判定快速模式是否合格的规则 | 受阻：没有性能分析、Exact Fast 或 Approx Fast |
| G7 研究循环 | 用脚本化结果跑通的循环 | 受阻：需要真实引擎和真实 LLM |
| G8 提示词 A/B | 计划、预算、配对和比较 | 受阻：需要真实 LLM |
| G9 K1 发布 | 用脚本化结果检查的发布门禁、快照和回退 | 受阻：需要以上全部条件 |

## 受阻门禁所需条件

- **游戏数据。** VERA20K 可以构建，不需要素材的 47 个测试已通过。对局需要正版《尤里的复仇》的数据文件（`--ra2-dir`），这些文件不能随本仓库分发。
- **LLM。** 需要指定服务商、提供 API key，并允许访问其主机。
- **带 AHTN 运行时的 bot**，并能导出供 `rts.conform` 使用的 trace。
