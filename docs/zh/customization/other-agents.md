# 与其他 Agent 协作

Claude Code、Codex、Cursor 等其他 AI Agent 可以通过 [print 模式](../reference/kimi-command.md#print-模式)把任务交给本机的 Kimi Code。`kimi -p` 执行一条提示词，中途不提问，输出结果后退出。它创建的会话会留在本机，之后任何一方都能接着用。

## 前置准备

先用 `kimi login` 登录，或配置模型供应商，见[开始使用](../guides/getting-started.md)。

## 安装 Skill

`use-kimi-code` Skill 告诉 Agent 怎么调用 Kimi Code。把本仓库的 `skills/use-kimi-code/SKILL.md` 复制到你的 Agent 的 skills 目录，或者让它自己保存：

> 把 Kimi Code 仓库里的 `skills/use-kimi-code/SKILL.md` 保存为本地 `use-kimi-code` skill。

官方网站上的那一份还介绍了本地服务，这个版本不包含它，所以请用本仓库里的。

之后直接用自然语言告诉你的 Agent 想做什么。

## 把任务交给 Kimi Code

> 把我们当前的目标、已改文件和下一步计划整理成一份交接文档，交给本机 Kimi Code 继续推进，并告诉我会话 ID。

Agent 会在项目目录里运行这样的命令：

```sh
kimi -p "$(cat handoff.md)" --output-format stream-json
```

输出里有会话 ID。在终端里用 `kimi -r <会话 ID>` 打开这个会话，就能查看进度或接手。

## 分几轮讨论方案

> 用 `use-kimi-code` skill 和 Kimi 讨论这个方案，最多 5 轮，然后告诉我结论。

每一轮都续接同一个会话，Kimi Code 会保留上下文：

```sh
kimi -p "关于你说的第二点，我的回答是：……" -S <会话 ID>
```

## 相关文档

- [print 模式](../reference/kimi-command.md#print-模式)：单次执行、结构化输出与退出码
- [会话与上下文](../guides/sessions.md)：查找、恢复和导出会话
