# 只保留终端界面：边界约定

这个仓库唯一的对话界面是本机终端里的 TUI（`kimi`）。这里写清楚哪些东西因此删掉，哪些不受影响。入口清单由 [surface-contract.test.ts](../apps/kimi-code/test/cli/surface-contract.test.ts) 固定，增减入口要同时改那个测试和本文。

## 已经删掉，不再恢复

- 桌面应用（Electron）、浏览器界面（`kimi web`）、VS Code 扩展、会话可视化页面（`kimi vis`）。
- 给编辑器用的 ACP 服务（`kimi acp`）。
- 远程控制（`kimi remote-control`、`/remote-control`）和从终端转到浏览器的 `/web`。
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

## 暂时保留，等单独决定

下面几块和启动、配置、文件系统后端连在一起，不和界面一起删。动它们之前先写清范围，并单独提交：

- 远程执行：`kimi exec-server`、SSH askpass、`--environment`、`--environment-cwd`、`packages/agent-core-v2/src/remote`、`os/backends/remote`。
- 旧版数据迁移：`kimi migrate`、`packages/migration-legacy`、启动时的迁移检查。
- 外部会话导入：`kimi import-sessions`、`/import-sessions`、`packages/session-import`。

## 遥测与文档

- `packages/telemetry` 由 CLI、TUI 和引擎共用，不直接删。要完全停止对外发送，就注入空实现，并用测试证明没有网络请求。
- Tower 和 RTS 的协议、迁移步骤、许可证与审计文档一律保留。
