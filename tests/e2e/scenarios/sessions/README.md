# 多个会话

对一个会话的操作（归档、删除、分叉、移除项目）只影响它自己，其他会话的历史和后续对话不受影响，重启之后结果仍然成立。后台会话的状态（有未读、等审批）在列表上看得到。另一个终端里的 kimi 正在跑这个会话时，产品说清楚会话被谁占着，等它退出后重试，消息带着它写下的内容发出去。对方不退出时可以接管：对方在回复或等审批就拒绝并说明原因，有后台命令要先确认，交出之后两边的历史都完整，消息只发一次。

这组场景大多是 #5623 从旧 Desktop journey 迁来的；搜索打开由 #6069 加入。

三类断言（契约、现状、造景）的含义见 [`tests/e2e/README.md`](../../README.md)。

## 用例

| 场景 | 保障什么 | 来源 | 改动须知 |
|---|---|---|---|
| `leaving-the-session-list-shows-the-conversation-as-it-was` | 用户打开会话列表时会话标题正好到达，按 Esc 退出后，对话画面和之前逐行一样，包括上一回合的用时小结；接着能继续对话 | #6818 | 契约：退出列表不丢画面内容。造景：压住标题请求，等列表打开后再放行。只在 TUI 上跑，其他面的会话列表一直在旁边 |
| `terminal-renames-the-selected-session` | 终端用 /title 改名再读回，重启后按新标题打开原对话，另一会话不受影响 | #6154 功能地图缺口，CLI 2.10.1 会话标题命令 | 契约：标题、列表和实际重开的对话一致。造景：两条路线与不同回答 |
| `terminal-shows-the-same-modes-after-restart` | 重启终端后，底栏仍显示会话的权限模式、计划模式和 Swarm | #6892 弄坏产品后没有测试发现 | 契约：底栏显示的模式就是会话真正的模式。计划模式和 Swarm 不能同时开，所以分两次重启 |
| `each-session-keeps-its-summary-and-later-replies` | 两个会话各自压缩、补充要求。重启后分别追问，模型只带本会话的摘要和后续问答 | 延伸 #5423 的手动压缩与重开 | 契约。摘要和原回答使用不同文字，核对压缩输入、界面和追问的上下文 |
| `fork-keeps-its-own-file-results-after-restart` | 分叉前后读取不同文件，重启后分别回到原会话和分叉追问 | 延伸 #5623 的分叉隔离 | 契约。读文件的卡片、结果和调用标识要与所属分支一致，共同历史只保留一次 |
| `long-conversations-stay-on-screen-while-the-user-switches-between-them` | 两个长对话来回切换、看着长回复一段段输出、重启后接着问，对话一直留在屏幕上，位置不乱跳 | 延伸 #6696、#6698 的画面检查 | 契约。造景：章节数和输出间隔 |
| `session-in-use-by-a-terminal-sends-once-the-terminal-exits` | 另一个终端里的 kimi 正在跑一个会话的回合（模型回复卡住），用户这时打开产品（`restart()` 后进入最近的会话，也就是这个会话）发一条消息：产品不发，弹出 `Session in use`，说会话正被另一个 Kimi Code CLI 实例使用；终端那边回合结束、用户退出它之后，用户选 Retry，消息发出去，产品载入终端那边后来写下的回答，模型收到的请求里有终端的两条提问和两条回答、这条新消息只有一次，对话里也看得到终端写完的回答 | #4910（会话在另一个客户端里开着时打不开）之后的整条路：占用时不许写、对方退出后接着写、写之前载入对方的改动。根因的各个分支在 `packages/agent-core-v2/test/session/sessionActivity/sessionRunGate.test.ts`、`tests/scenarios/two-clients.test.ts` 守着，E2E 补的是两个面各自的提示和重试 | 契约：占用时不发、说清楚占用方；重试后的请求和对话都带上对方写下的内容。造景：`secondTerminal()` 起另一个 `kimi` 进程；它先聊完一轮再发第二条，卡在回复前，这时它一直持有会话锁，产品打开会话只能只读，结果是确定的（引擎在回合结束后还要再持有锁 3 秒，所以不能让产品在终端空闲时去发）。回注：去掉 `sessionLockService.ts` 里「被占用就拒绝」那一句，报没说会话正被使用；`sessionRunGateService.ts` 不检查会话被别的进程改过，两个面报对话里没有 `Build finished.`（产品照着打开时的旧内容接着写，模型也收不到终端写完的回答） |
| `busy-terminal-refuses-to-hand-over-its-session` | 另一个终端正在回复时，用户选 Take over：产品说对方正在跑一个回合，消息回到输入框；终端的回复照常写完，接着还能聊，历史完整 | #6908 重做了接管流程；引擎的各个分支在 `packages/agent-core-v2` 的单测里守着，E2E 补的是两个进程之间真的交接一次，以及各个面上的提示和按钮 | 契约：对方在回复时不交出会话，被拒的消息不发给模型。回注：去掉接管时的 `busy` 检查，报消息发了出去 |
| `session-taken-over-from-a-terminal-sends-the-message-once` | 对方的回复写完、会话空出来之后，用户选 Take over：等着的那条消息发出去一次，请求和对话里都有对方刚写完的回答，接着还能聊 | 同上，#6908 | 契约：接管后先载入对方写下的内容再发，消息只发一次。造景：产品先打开会话，终端再接着聊，这样产品手里的是旧内容；打开会话也会占住约 3 秒，`idleSessionsReleased()` 等它放开，终端才能接着聊。接管前不等，对方刚空闲就去接管。回注：`sessionRunGateService.ts` 不检查会话被别的进程改过，TUI 报对话里没有对方的回答；TUI 接管后重试两次，报没有收到回复 |
| `message-goes-out-on-the-takeover-after-a-refused-one` | 第一次接管被拒之后，用户不改消息再试一次，这次接管成功，消息只发一次 | 同上，#6908 | 契约：被拒一次不影响下一次。造景：产品在对方回复时打开会话，一开始就是只读的。TUI 曾在这里报 `[session.not_found]`：只读打开的会话接管时被关掉，没有重新打开。回注：去掉 `busy` 检查，报消息发了出去 |
| `cancelled-takeover-leaves-the-other-terminals-command-running` | 另一个终端有后台命令时，用户选 Take over：产品先列出这条命令，用户取消后命令继续跑，跑完由原终端报告，消息回到输入框 | 同上，#6908 | 契约：没有用户确认就不停对方的命令。回注：对方不再因为后台命令拒绝、直接停掉交出，变红 |
| `confirmed-takeover-stops-the-other-terminals-command` | 同上，但用户确认停掉：命令停了（它等的文件出现也不再写结果），会话交出，消息发出去一次 | 同上，#6908 | 契约：确认之后才停，停完才交出。原终端停掉命令后不再问模型、也不转圈，能正常退出。回注：不问就停，变红；TUI 接管后重试两次，报没有收到回复；停命令的几处同时改坏（接管时不停、关会话时也留着），报命令写出了结果，只改坏接管时那处不会红，因为默认设置下关会话也会停掉命令 |
| `takeover-succeeds-while-a-stopped-command-is-slow-to-exit` | 同上，但命令停掉后还有一个进程迟迟不消失：用户确认一次，会话就交出，消息发出去一次，原来的终端不另外问模型 | #7168 的 Windows 网页作业里红过一次 | 契约：用户同意停掉的任务停了，接管就不能再以“还有后台任务”为由失败。造景：命令里的一个子进程离开了进程组，又不回收自己的子进程，所以这个进程组在强制结束后仍然存在。Windows 没有进程组，这个造景在那里不起作用，只当普通的接管来跑；Windows 上的原因是机器太忙，`taskkill` 超时，由 `sessionTakeoverService.test.ts` 守着 |
| `deleted-session-stays-gone-and-others-keep-theirs` | 删掉一个会话后，其他会话还在、能接着聊，模型收不到被删会话的内容；重启后被删的仍然不在 | #5623 | 契约：其他会话的历史不受影响 |
| `fork-and-source-continue-apart` | 分叉出的会话和原会话共享分叉前的历史，之后各说各的，互不出现对方的消息 | #5623 | 契约：两边的请求互不包含。列表里的 `Fork: <标题>` 命名是现状 |
| `search-after-a-restart-opens-the-matching-session` | 重启之后用搜索找到更早的一个会话并打开，接着聊时请求里只有它自己的历史，三个会话都还在 | #6069 | 契约：搜索打开的就是结果里那个会话，不串到别的会话。现状：按标题模糊匹配。标题和搜索词用中文：中文词之间没有空格，搜索若改成按单词匹配，英文内容照样能搜到，中文就搜不到了。 |
| `session-an-older-release-wrote-carries-on` | 用户升级后打开上一个发布版本写下的会话：界面回放出它最后的回答，接着聊的请求带着旧版本留下的历史 | #6004 在 KAP 层回放旧版本会话，这里补用户界面一侧；旅程 J3（`feature-map/journeys.json`） | 契约：打开本身不发请求；接着聊的请求里有旧版本最后的回答和这次的消息。现状：只在 TUI 上跑。语料是 `kimi -p` 写的会话，没有标题和最后一条提示，TUI 的会话面板用会话 ID 当标题；旧版本之后工具描述变了，产品会在请求里附一条提醒，所以只查这次的消息在不在。造景：场景选项 `releasedSession` 装入 testkit 里最新的旧版本语料，会话目录按测试工作区的路径改名 |
| `an-older-release-session-with-tool-calls-carries-on` | 打开 2.4.1 和 2.7.2 写的会话，里面有一次不带参数的工具调用和一张读过的图片；换到 Kimi、Anthropic 或 Google 模型后继续提问，请求被接受，图片还在 | 守 #6625（#5288 的旧会话）、#5986（#4915 的旧会话） | 契约：请求被接受，模型看得到图片。造景：语料由这两个发布版自己写出；2.4.1 把图片存成 `blobref:`，2.7.2 把空参数存成空字符串 |
| `session-with-retired-waitfor-and-old-bash-args-carries-on` | 从会话列表打开 2.10.2 写下的 1.5 会话（历史含已退役 WaitFor、旧 TaskOutput 参数、Bash disable_timeout、审批与提问结果、计划与子代理等）：旧回复和旧 Bash 卡（含 `output` 输出文本）正常回放；续跑退役 WaitFor、输出特定文本的命令与读写文件，命令卡显示对应 `output` 且磁盘内容更新；切到新会话再从列表重开，新旧回复和命令卡输出仍在并能继续回复 | #6645 的 WaitFor 旧会话兼容承诺，延伸 #6201 的旧会话旅程 | 契约：打开只回放历史；旧会话恢复后仍能调用退役工具和处理文件。断言只走界面与行为（product / workspace 动词），不断言事件类型或模型请求计数；审批、提问、undo、compact、崩溃重启等变体放在 KAP 层 `tests/scenarios/session-compat.test.ts`。造景：`releasedSession: '2.10.2'` 装入 `interactive-tools` 配方真实发布版语料（协议 1.5） |
| `an-older-release-session-can-read-and-edit-files` | 从会话列表打开 2.9.1 留下的对话，回放旧历史。继续读一个文件、批准改另一个文件，模型收到实际工具结果，磁盘只在批准后变化 | #6201、#6255 后补旅程 J2、J3 | 发布版的 KAP 服务写出带标题和最后提示的会话，TUI 从会话列表打开。当前版本的测试工作区另备两个文件 |
| `an-older-release-session-can-steer-queue-and-stop` | 打开同一份 2.9.1 语料，插话、排队、停止。重启后保留旧历史、已完成回复和停止前的部分回复，追问只发送一次 | #6201、#6255 后补旅程 J5 | 验证完整组合。 |
| `session-reopened-from-the-command-line-carries-on` | 用户退出 TUI 后照着打印的「To resume this session」命令（`kimi -r <ID>`，和 `-S <ID>` 同一条路）回到退出前打开的会话，再用不带 ID 的 `kimi -S` 在选择器里选另一个会话；两次接着聊的请求都只带各自会话的历史 | 功能 C13；启动时重开会话的路由由 #5293 改过，之前 TUI 驱动重开只用 `--continue` | 契约：按 ID 重开的是那个会话，不是最近的会话；选择器选中的会话接着聊，不串历史。只在 TUI 跑：只有 TUI 从用户敲的命令启动。造景：退出前先回到较早的会话，按 ID 重开和 `--continue` 才会落在不同的会话上 |
| `session-picked-with-a-model-flag-uses-that-model` | `kimi -S -m <模型>` 在选择器里选中会话后，接着聊的请求发给 `-m` 指定的模型，带着这个会话之前的历史 | 写场景时发现选择器这条路不认 `-m`（`-S <ID>` 和 `--continue` 都认），修在同一个 PR，单测在 `apps/kimi-code/test/tui/kimi-tui-startup.test.ts`；选择器选中后应用启动选项的代码由 #5293 改过。功能 C13、C17 | 契约：`-m` 对这次启动打开的会话生效，不管会话是怎么选的。只在 TUI 跑。换了模型，下一个请求有自己的缓存，所以写了 `noRequestAfterRebuild` |
| `session-a-newer-release-wrote-says-why-it-cannot-open` | 用户打开一条更新的版本写下的会话：产品说明这个版本读不了它、要升级，界面不卡住，开新会话照常聊；打不开的会话不发请求 | #4927 | 契约：给出原因（`newerReleaseSession.problem`，要用户升级），之后能接着用；打不开的会话不发请求。造景：选项 `newerReleaseSession` 装入的会话 wire 文件头要求协议 99.0。 |

## 不在这里

- 回到之前的会话后缓存前缀不变：`cache/going-back-to-an-earlier-session-keeps-its-prefix`。
- 置顶会话：`sidebar/`。

## 红了先看

- 别的会话的内容出现在请求里，或者删掉、移除之后文件丢了：这是数据安全问题，按产品回归查，不要改断言。
