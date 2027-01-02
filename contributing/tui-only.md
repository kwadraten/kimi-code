# 只保留终端界面：边界约定

这个仓库唯一的对话界面是本机终端里的 TUI（`kimi`）。这里写清楚哪些东西因此删掉，哪些不受影响。入口清单由 [surface-contract.test.ts](../apps/kimi-code/test/cli/surface-contract.test.ts) 固定，增减入口要同时改那个测试和本文。

## 已经删掉，不再恢复

- 桌面应用（Electron）、浏览器界面（`kimi web`）、VS Code 扩展、会话可视化页面（`kimi vis`）。
- 给编辑器用的 ACP 服务（`kimi acp`）。
- 远程控制（`kimi remote-control`、`/remote-control`）和从终端转到浏览器的 `/web`。
- 只为上面这些界面服务的本地 HTTP / WebSocket 服务（KAP，`packages/kap-server`）和远程控制客户端（`packages/remote-control`）。
- 在另一台机器或容器里执行工具的远程执行：`kimi exec-server`、SSH 连接和密码输入、`--environment`、`--environment-cwd`、`config.toml` 的 `[environments]`，以及引擎里的 `remote/` 和 `os/backends/remote/`。
- 旧版 kimi-cli 数据迁移（`kimi migrate`、启动时的迁移检查和迁移界面、`packages/migration-legacy`）和外部会话导入（`kimi import-sessions`、`/import-sessions`、`packages/session-import`）。
- 随 CLI 分发的网页资源，以及上面这些产品的构建、发布和端到端测试。

## 必须保留

“只有一个界面”说的是给人用的对话界面，不能当作删除自动化入口的理由。

| 入口 | 说明 |
| --- | --- |
| `kimi -p`、`--output-format stream-json`、`--stdin`、`--file` | 脚本、CI 和其他 Agent 使用的非交互入口 |
| `export`、`fork`、`provider`、`session`、`login`、`doctor`、`upgrade` | 非交互管理命令 |
| `packages/node-sdk` | CLI 自己的主路径，也是自动评测的编程接口 |
| `packages/klient` | SDK 的客户端契约，和已删除的 ACP 服务无关 |
| Tower | 多 Agent 的运行时、权限、恢复、审查和合并门禁 |
| RTS Runner 与评测接口 | 建立在 Tower 上，不依赖任何被删的界面 |
| `packages/testkit`、`packages/tree-sitter-bash`、native 单文件构建 | 测试、命令解析和终端版发布 |

`packages/agent-core-v2/src/agent/acp` 是 Kimi Code 调用外部 Agent 的客户端，不是界面，也保留。

## 迁移和导入删掉之后留下的东西

- 以前迁移或导入的会话是普通会话，照常打开、改名、派生和导出。会话列表继续用 `[imported]`、`[Claude Code]` 或 `[Codex]` 标出来源，代码在 `apps/kimi-code/src/tui/utils/session-label.ts`。
- `~/.kimi/`、`~/.claude` 和 `~/.codex` 里的原始会话不受影响，只是不再读取。
- 从 Claude Code 或 Codex 搬规则、技能和 MCP 设置的内置技能（`import-from-cc-codex`）不导入会话，也保留。
- npm 安装脚本把 Python 版的 `kimi` 命令换成新版，这和数据迁移无关，也保留。

## 远程执行删掉之后留下的东西

文件和命令只在本机执行，但引擎里“执行环境”这层抽象还在，不要当成残留删掉：

- `EnvironmentRegistry` 现在只登记 `local`。文件系统、进程、工作区检查和 worktree 的固定目录都经过它，Tower 的恢复也依赖它。
- 会话元数据里的 `environmentId` 和 `environmentCwd` 要继续读写。本机会话用它们记住固定的工作目录。
- 以前在别的机器上建的会话，不能悄悄改成在本机执行。打开、改名和派生会报 `environment.not_found`；列出、导出、归档和删除照常可用。
- `config.toml` 里留着的 `[environments]` 会被忽略，并在启动和 `kimi doctor` 里给出警告。脚本里留着的 `--environment` 会直接报错，不会改在本机运行。

## 遥测与文档

- `packages/telemetry` 由 CLI、TUI 和引擎共用，不直接删。要完全停止对外发送，就注入空实现，并用测试证明没有网络请求。
- Tower 和 RTS 的协议、迁移步骤、许可证与审计文档一律保留。

## 集成验证放在哪

删掉 KAP 之后，跨进程和跨层的行为由下面几处继续守着，增减时不要只删不补：

| 要守的行为 | 位置 |
| --- | --- |
| 会话恢复、旧版本会话、压缩、提示缓存、后台任务、钩子 | [`tests/scenarios`](../tests/scenarios/AGENTS.md)，走 SDK 和真实的 `kimi` 进程 |
| Tower 的派出、消息、审查、合并门禁，以及进程被杀后的接手 | `tests/scenarios/tower.test.ts`，细节在 `packages/agent-core-v2/test/features/tower/` |
| 终端界面 | [`tests/e2e`](../tests/e2e/README.md) |
| RTS 评测任务在真实引擎上打完对局并登记证据 | `packages/agent-core-v2/test/features/tower/rts/engine.test.ts`。需要先构建引擎并设置 `RA2_DIR`，CI 没有游戏数据，所以那里会跳过。`.github/workflows/rts-engine.yml` 只构建引擎并跑不需要游戏数据的测试 |
| 从引擎 checkpoint 分支（L3） | 还没有。引擎核心能保存和恢复状态（`sim/snapshot.rs`），但对局主机没有提供对应的命令 |
| 原地升级、启动耗时、长会话耗时 | `tests/scenarios/nightly`、`tests/scenarios/perf`，只在每晚的工作流里跑 |
