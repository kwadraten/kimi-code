## 命令

- 跑一个测试文件：`pnpm exec vitest run --reporter=agent <文件>`
- 检查一个包或应用的类型：`pnpm -C <目录> run typecheck`
- 检查 lint：`pnpm lint`

本地优先跑与改动相关的测试，全量测试可以交给 CI。

## 约定

- 唯一的对话界面是终端 TUI，哪些入口要保留见 [边界约定](contributing/tui-only.md)。
- 提交不加共同作者署名。
