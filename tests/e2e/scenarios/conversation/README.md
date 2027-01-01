# 对话的延续

一段对话在各种打断之后还能接着聊，而且模型收到的上下文是对的：重启（一次、两次、回合进行到一半）、手动压缩、撤销、用上键调回旧提示、重启时还有后台任务没跑完。重点查两件事：界面上回来的是原来的对话；下一次请求里该有的都在、不该有的不在、没有重复。

三类断言（契约、现状、造景）的含义见 [`tests/e2e/README.md`](../../README.md)。

## 用例

| 场景 | 保障什么 | 来源 | 改动须知 |
|---|---|---|---|
| `terminal-history-sends-the-selected-prompt` | 在同一终端用上下键选回中间一条提示，仅发送选中的原文 | #6154 功能地图缺口，CLI 2.10.1 输入历史 | 契约：浏览不发送，提交保留原文。重启后的目录历史由 [TUI 启动测试](../../../../apps/kimi-code/test/tui/kimi-tui-startup.test.ts)核对。造景：三条提示只差货件号 |
| `chinese-prompt-and-reply` | 中文提示原样发出，中文回复完整显示、只出现一次 | #5423，迁自 P0 journey | 契约。造景：回复分两段流式输出，内容随意 |
| `markdown-reply-is-rendered` | 回复里的标题、粗体、列表、表格和代码块显示成排好版的样子，不露出 Markdown 原文 | #6154 功能地图缺口 | 契约：正文都看得到，标记符号不出现。终端保留代码围栏是现状，不检查。造景：具体文字随意。 |
| `multi-line-prompt-reaches-the-model-as-typed` | 多行提示（含空行、行首空格）原样发给模型，重启后下一次请求里也原样只出现一次 | #5981，迁自旧 Desktop journey `composer-writing` | 契约。造景：提示的具体行和回复内容随意 |
| `long-conversation-stays-on-screen` | 好几屏的长对话重启后接着发消息、压缩、再发消息，对话一直留在屏幕上，发出的消息一直看得到 | 守 #6696、#6698、#6719 修的 bug（压缩时历史下跳、发送时跳到旧内容、发出的消息晚出现） | 契约。造景：轮数和回复长短，前面要有没画过的长回复，重启后第一条回复要是很多短行，否则不会触发高度重估 |
| `pasted-log-reaches-the-model-in-full` | 用户往终端里粘贴一段报错和一段更长的日志，接着打一句问题：两次都把全文连同空行、缩进和连续空格交给模型，折叠显示的也不例外；重启后仍是全文 | #6818 | 契约：一行不少。现状：制表符展开成 4 个空格，超过 10 行会折叠显示。逐键输入由 `send()` 守，这里守粘贴 |
| `continues-after-restart` | 重启后对话回到界面上，下一次请求带着之前的用户消息、回复和工具结果 | #5373 | 契约 |
| `tools-work-after-two-restarts` | 连续重启两次后，编辑和命令照常审批、照常执行 | #5423，迁自 P0 journey | 契约 |
| `quit-during-turn-keeps-the-prompt` | 模型回答到一半时用户退出，重开后提示还在；下一条消息里它只出现一次 | #5512 | 契约：被打断的提示只发一次 |
| `older-session-keeps-the-summary-and-new-file-result-after-restart` | 从真实 2.9.1 会话继续，自动压缩后再读文件，重启并追问，核对旧版问答、压缩输入、摘要及新工具结果 | 延伸 #6256 的旧会话与 #6310 的压缩边界 | 用模型报告的用量跨过阈值。检查触发压缩的工具之前已有的完整结果，末尾工具在摘要输入中的占位规则由引擎测试覆盖 |
| `compact-builds-the-next-turn-from-the-summary` | 手动压缩后重启，下一回合从摘要开始，不再带压缩前的回复 | #5423，迁自 P0 journey | 契约 |
| `compact-with-an-instruction-tells-the-summary-what-to-keep` | `/compact` 后面附加的要求交给写摘要的模型，不混入下一回合的提示 | 补 #5423，#5079 | 契约：压缩请求带着用户的原话。原话放在哪一段提示里不固定 |
| `compact-during-a-reply-runs-before-the-queued-message` | 回答写到一半，用户排了一条消息，又用 `/compact` 加了一句要求。这段回答照常写完，接着压缩，摘要请求带着完整的回答和那句要求；排队的消息等压缩完才发，只发一次，模型从摘要接着答；重启后还在 | #6042，补「回答进行中」这一段 | 契约：先答完，再压缩，最后发排队的消息。现状：等待时显示的那一行字。 |
| `compact-after-an-mcp-server-added-a-tool` | MCP 服务刚加了工具时手动压缩不失败，下一回合从摘要开始；新工具只提醒一次 | #5582；守 #4822（老会话手动压缩必然失败，摘要被丢）、#5454 | 契约：压缩成功、提醒恰好一次。和 `cache/mcp-tool-change-keeps-the-tool-list` 分工：那边查缓存前缀，这里查压缩没被取消 |
| `side-question-stays-out-of-the-conversation` | 用 `/btw` 问的旁路问题按到目前为止的对话回答；问题和回答不进主对话，之后的主请求里没有它们，重启后也是 | #5981，迁自旧 Desktop journey `agents-side-chat-compaction`；守侧聊内容漏进主对话和之后请求的回归 | 契约：旁路问答不进主对话和之后的主请求；旁路请求带着主对话的历史和 side-channel 提醒。 |
| `side-question-during-a-reply-leaves-it-running` | 回答写到一半，用户用 `/btw` 问旁路问题：不用等主回答写完就得到答案，关掉旁路后主回答接着写完；问答不进主对话，重启后也是 | #5981，补「回答进行中」这一段 | 契约：旁路问题不等、不打断进行中的回合。引擎里怎么分出旁路对话由 `btw.test.ts` 守。 |
| `undo-puts-the-prompt-back` | 撤销把提示退回输入框，下一次请求不带被撤销的回合 | #5530 | 契约：被撤销的回复不进下一次请求。撤销不回滚文件是现状，产品加了回滚就改。缓存断点声明的规矩见 `tests/e2e/scenarios/cache/README.md`。 |
| `undo-an-earlier-prompt-withdraws-every-later-turn` | 用户在列表里选较早的一条撤回，那一条退回输入框，之后的回合全部离开对话，重发和重启后都不再出现；显示的上下文用量也回到那一条之前 | #615、#5079 | 契约：模型只收到所选提示之前的回合。缓存断点声明同 `undo-puts-the-prompt-back` |
| `recalls-the-prompt-that-started-the-conversation` | 新对话的第一条提示也进输入历史，回复之后在空输入框里按上键能调回它 | 修 bug #5600 | 契约。 |
| `reopening-with-an-unfinished-background-task-waits-for-the-user` | 重开一个后台子 agent 还在跑的会话时，产品不自己调模型；用户再发消息时，模型只收到一次「任务已停止」的通知 | 修 bug #5583（会话关闭时后台子 agent 没停干净）；守 #4949（恢复时擅自调模型，花用户的钱）、#4836（通知重复） | 契约：用户发消息前不发请求；通知恰好一次；不出现 `[object Object]` |

## 不在这里

- 2.9.1 样本验证旧格式与压缩后的上下文。连续 25 回合、两次压缩再重启见 `tests/scenarios/session-lifecycle.test.ts`。400 回合的重开性能见 `tests/scenarios/perf/long-session.perf.ts`。
- 重启、压缩、撤销对缓存前缀的影响：`cache/`。
- 失败的回合在重启之后：`errors/`。
- 重启之后各种工具卡片的显示：`files/file-tool-cards-survive-restart`、`shell/command-card-survives-restart`。
- 用旧版本写的会话恢复：KAP 层的 `tests/scenarios/released-sessions.test.ts`（接着跑）和 `tests/scenarios/cold-recovery.test.ts`（冷恢复）。

## 红了先看

- 只在重启之后的那次请求上断言失败：多半是恢复会话时重建的历史和运行时的不一样，对比重启前后两次请求的 `texts('user')` 和 `texts('tool')`。
- 消息出现两次：先看恢复或重发时有没有把同一条消息又追加了一次，这是要防的回归，不要放宽成 `toContain`。
