# 新 E2E

一端是模拟的用户输入，另一端是真实的产品进程，中间只有 testkit 的假模型是假的。交互场景驱动真实终端里的 TUI，命令行场景驱动 `kimi -p`。每个场景查三样：模型收到了什么、界面显示了什么、磁盘变成了什么样。

这份 README 给人看：这些场景保障什么、从哪来、红了能不能改。写场景、写驱动的规则在 [`AGENTS.md`](AGENTS.md)，怎么跑也在那里。

## 怎么读一个场景

- **标题就是行为。** `scenario()` 的第一个参数用英文写一个用户行为，文件名是它的缩写。
- **本体里的断言只是一部分。** 收尾时还有几项每个场景都查、不写在本体里的检查：工作区快照（没声明的磁盘改动算失败）、`model.verify()`（剧本用完、没有多出的请求）、缓存账本（请求要延续前一个，见 [`scenarios/cache/README.md`](scenarios/cache/README.md)）、产品空闲且能正常退出、退出后它拉起的进程都退出了（重启前的关闭也查）、除了假模型不连别的地址。
- **哪些面不跑写在代码里。** `onlyOn`、`exceptVariants`、`exceptPlatforms` 都带理由，README 只在理由属于「现状」时提一句。只在 TUI 新全屏渲染器上成立的场景列在 `playwright.config.ts` 的 `NEW_RENDERER_ONLY`，其他 TUI 工程不跑。

## 剪贴板

带 `clipboard` 或 `windowsClipboard` 的操作会使用系统剪贴板，只在 GitHub 托管的临时机器上运行。本地和自托管机器跳过这些用例，避免读写个人剪贴板。Windows 终端在独立的作业里粘贴夹具图片，退出后清空该剪贴板。成功粘贴 PNG 后，收尾检查按本次请求中的引用读取实际上传的图片，解码后核对尺寸和像素，不依赖文件名或编码后的 PNG 字节是否相同。

终端里用鼠标拖选，产品默认会马上复制，覆盖本机的系统剪贴板。这类用例带 `copyOnSelect: false`，产品改为只在按 Ctrl+C 时复制；没有这个选项，`selectInComposer` 拒绝拖动鼠标。驱动按 Ctrl+C 之前先取消选中，所以本机也能跑。

## 失败时先看哪一步

先在作业日志里搜 `[E2E 失败定位]`。CI 首跑会给出分片归档名和包内路径，例如 `e2e-records-tui-1 → tui/…json`。在包里打开同名 Markdown 看步骤，或用 JSON 查原始记录。源码行号指向用例内的失败步骤；如果标了「已通过」，行号指的是出错前完成的那一步。

本地记录默认在 `tests/e2e/run-records` 下。没有分片信息时（包括夜跑失败后的自动复跑），日志显示 `records/<项目>/<文件>.json`。在 CI 上打开原分片的 `e2e-records-*`，查包内路径时去掉 `records/`。每轮复跑单独记账。

- **发送后还在等什么。** 启动后直接发送的用例，在逐例 JSON 的 `firstSend` 里核对发送返回、首请求收件和模型开始回复的时刻。批准动作开始后，驱动可能还在等界面显示批准框。这段时间与首问等待会重叠。见[普通首问的等待](../../scripts/test-infra/README.md#普通首问的等待)。
- **目标动作用没用到。** 例如 `expectReply` 自测可能在第二次 `queue` 就失败。未见目标调用时，不能用这条失败判断回复是否匹配。负例里的动作报错可能是预期行为，先查整条用例和关联的 `expect`。同位置且时间重叠只说明两者可能相关。
- **实际发生了什么。** `case.selfTest` 记录声明的动词和正反例。用 `steps[].callId` 关联 `calls[].step`。客户端 0 为主端，其他客户端按打开顺序编号。进入驱动、发出输入和看到结果分开记录。`queue`、`stop`、`expectReply` 只记录驱动已有的输入和观察。看到排队消息不代表下一次提交已开放。
- **还有哪些影响。** `diagnosis` 包含本次失败的定位和核对信号。停止期间新增的主通道请求应结合 `steps[].requests` 与 `model` 核查，最终中止也可能已经送达。收尾核对会检查图片、模型、工作区等内容，随后清理失败另看 `cleanupError`。

- **等待模型挂起点超时。** `failure.hold` 记录等待、超时、开始收尾和最后观察的时刻，单位为从用例开始算起的毫秒。用 `requestIndex` 去 `model` 查收件时间。收到请求和输出到指定位置是两件事，`reachedMs` 记录后者。没有匹配请求只说明记录结束时仍未观察到。收尾期间中止也不代表请求丢失。旧报告没有这个字段，不能只凭错误文字或最后一次请求推断。

- **终端批准提示是否出现过。** TUI 单次批准等待 `Approved:` 超时时，报告器才会从现有 `.cast` 录制中查找按键后的完整画面。`tuiApproval` 记录步骤号、首次出现与当时 Bash 命令文字相符的批准行的帧序号，以及观察区间末帧是否还显示该行。帧序号从按键后第 1 帧开始。录制不能证明人看清了提示或命令已正确执行。录制缺失、截断、目标不明确或回执不完整时不下结论。

- **产品是不是停住了。** 等待超时、又有 `product-log-stall-*.log` 附件时，先对一下时间，按这个顺序看：
  - `kind=whole-process`：这台机器没有调度到产品进程。
  - `kind=main-thread`：产品主线程没有响应。主线程停住时，已经结束的 git 也会被多报一条，所以两种同时出现时先看这一种。
  - `kind=thread-pool`：4 个读写线程都被占住。
  - `kind=git`：写着哪个 git 命令。`phase=running` 是 git 还没退出，`phase=output-open` 是 git 已退出、还有别的进程占着它的输出，产品会接着等。
  - `kind=disk-flush`：测试进程往临时目录落盘很慢。`testProcessLateMs` 也很大时，是测试进程自己忙；测试进程的读写线程被占满时也会多报，不能只凭它断定磁盘慢。

  没有这个附件不等于没有停顿。这几种都不会有日志：只堵住 3 个以内的读写线程、某一个文件读得慢、一次次不满 1 秒的停顿、启动后约 1 秒内开始的停顿，以及 git 以外的子进程。

新增字段可缺省。老记录用自测标题和文件名交叉识别目标。归属不唯一时保留原始错误，记录里的候选步骤不能直接当作责任位置。诊断不改变原断言、等待条件、重试或退出码。

## 三类断言：什么时候能改

每个目录的 README 在「改动须知」一列里，把不显而易见的断言归到这三类：

| 类 | 是什么 | 能不能改 |
|---|---|---|
| 契约 | 来自修过的 bug、负责人的决定、已发布的行为，或者发给模型的文字（工具结果、提醒的原文就是提示词） | 改了就是改产品行为。PR 里写明为什么改；不能为了让自己的改动通过而改 |
| 现状 | 产品目前的做法或已登记的缺口，例如理由以 `Product gap` 开头的、暂时没有的功能、界面上的措辞和间距 | 产品有意改变这项行为时，在同一个 PR 里同步改断言，并写进 PR 的“产品行为变更”一节 |
| 造景 | 只为把场景造出来的取值：重试次数上限、退避秒数、文件内容、示例文案 | 随便改，只要场景仍然在测同一件事 |

一条断言没写在「改动须知」里，就按契约对待。

## Windows 上和别的平台不一样的地方

驱动在 Windows 上有几处和别的平台不同，各自的原因如下。改之前先看原因还成不成立。

- **等待上限。** 驱动的等待上限来自 testkit 的 `TIMEOUTS`：等屏幕出现某个结果最多 30 秒，等进程退出、等某一行这类单项等待最多 10 秒，Windows 上默认都乘 2。CI 里设了 `TESTKIT_TIMEOUT_FACTOR=1`，用和别的平台一样的上限：2026-12-19 到 12-24 六晚夜跑里，终端和 ACP 两个入口在 Windows 上约 6.4 万步，最长的一步 8.6 秒，最慢的几步在 Linux 上一样慢。本地在 Windows 上跑，想和 CI 一致就自己设这个变量。
- **终端里“这个键有没有起作用”。** 别的平台等产品画完下一帧再下结论，Windows 上只看有没有收到新输出。Windows 的控制台会把产品写的帧首尾标记立刻转发，画面内容由控制台重排后另行发出：一次 Windows 运行留下的 78 份终端录制里，570 帧有 492 帧的首尾标记之间是空的；macOS 上 163 帧没有一帧是空的。所以在 Windows 上，“一帧结束”不代表这一帧的内容已经到了。
- **不进全屏时，改窗口大小后的清屏序列。** 产品连着写“清屏、回到左上角、清掉回滚”。Windows 控制台把“回到左上角”挪到这一帧的后面，所以驱动在 Windows 上认前后两个连在一起。一次 Windows 运行里改了 25 次大小，每次都是这个顺序。
- **路径里的分隔符。** 断言比较界面上显示的路径、发给模型的路径时，先把 `\` 换成 `/`。服务协议只承诺工作区和会话的目录字段在 Windows 上用 `/`，并要求使用方按目录比较、忽略分隔符方向（[Local paths](../../packages/kap-server/docs/kap.md)）。比较这几个字段时只转换期望值（testkit 的 `slashPathOf`），产品那一侧保持原样。
- **输入框里的光标。** 别的平台读终端光标的位置，Windows 上读输入框里画成反色的那一格。默认全屏把终端光标藏起来，Windows 控制台不报告它在哪：照别的平台那样读，12 条用例各跑 3 次全红，光标都停在屏幕最右边。
- **退出后有没有留下进程。** 别的平台靠进程组找，父进程已经退出、改挂到别处的子进程也找得到。Windows 没有进程组，只能顺着父子关系找，查漏的范围小一些：中间的父进程先退出、之后才启动的进程，测试看不到。
- **`surfaces/tui-pty.spec.ts` 不在 Windows 上跑。** 它数 `/dev/fd` 里打开的描述符，查测试自己有没有漏关终端，Windows 没有这个目录。

## 场景从哪来

「来源」可以留空。为某个 bug 加的场景写「修 bug #xxxx」，事后补来防复发的写「守 #xxxx」。这两类场景红了，先当产品回归查。

## 目录

| 目录 | 保障什么 |
|---|---|
| [`account/`](scenarios/account/README.md) | 用 Kimi 账号登录后用账号的模型聊天，重启、令牌过期、退出再登录之后对话接得上 |
| [`agents/`](scenarios/agents/README.md) | 后台子 agent 并行、等审批、各自交回结果 |
| [`approval/`](scenarios/approval/README.md) | 审批前看得到要做什么，批准、拒绝、停止的结果和用户选的一样，权限模式生效且保留 |
| [`cache/`](scenarios/cache/README.md) | 用户操作之后，请求仍然延续 prompt 缓存前缀 |
| [`composer/`](scenarios/composer/README.md) | 在终端输入框里选中、删除、粘贴、写长草稿，光标在看得见的地方，发出去的就是改完的那段话 |
| [`config/`](scenarios/config/README.md) | 用户配置都生效，写错时不挡会话、看得到哪里错 |
| [`conversation/`](scenarios/conversation/README.md) | 重启、压缩、撤销之后对话接得上，模型收到的上下文对 |
| [`errors/`](scenarios/errors/README.md) | 模型服务出错时重试或明确失败，失败后能接着用 |
| [`files/`](scenarios/files/README.md) | 读写文件的内容进了请求、落到了磁盘，卡片重启后还在；提到、附上、粘贴进提示的文件和图片，模型收到的就是用户选的那个 |
| [`flags/`](scenarios/flags/README.md) | 用户启动 TUI 时给的参数在会话里真的生效 |
| [`goal/`](scenarios/goal/README.md) | 目标一轮接一轮续跑到完成，暂停、恢复、取消的结果和界面一致 |
| [`layout/`](scenarios/layout/README.md) | 窄窗口里内容不丢、不重复 |
| [`model/`](scenarios/model/README.md) | 切换的模型和思考强度进了请求 |
| [`plugins/`](scenarios/plugins/README.md) | 从插件市场装的插件，它的技能在之后的新会话里给到模型，关掉、卸载之后不再给 |
| [`plan/`](scenarios/plan/README.md) | 批准、修改、拒绝计划和选方案的结果跟用户的选择一致，计划模式该关就关、该留就留 |
| [`print/`](scenarios/print/README.md) | `kimi -p` 放进管道和脚本里用：回答完整到位，退出码说实话，会话接得上，中断后不留下正在跑的命令 |
| [`providers/`](scenarios/providers/README.md) | 换成 Anthropic 或 Google 协议的模型后，带工具的对话、重启、压缩和中途换模型照常进行，发出的请求都被服务接受 |
| [`question/`](scenarios/question/README.md) | 模型提问时用户的回答原样交给模型 |
| [`sessions/`](scenarios/sessions/README.md) | 对一个会话的操作不影响其他会话 |
| [`shell-mode/`](scenarios/shell-mode/README.md) | TUI 里用 `!` 运行的命令在工作区里执行，命令和输出随下一条消息到达模型，重启后还在 |
| [`shell/`](scenarios/shell/README.md) | 命令只跑一次、输出和退出码交给模型，后台命令跑完会报告 |
| [`startup/`](scenarios/startup/README.md) | MCP 服务、Kimi 账号服务一直不响应时，产品照样启动、答完消息、正常退出 |
| [`terminal/`](scenarios/terminal/README.md) | TUI 退出后用户的终端正常 |
| [`todos/`](scenarios/todos/README.md) | agent 记下的待办清单跟着更新，重启、撤销之后对得上，新会话里没有旧清单 |
| [`tools/`](scenarios/tools/README.md) | 模型替用户上网查资料、定时提醒、临时加载工具：内容完整地交给模型，重启之后还在，删掉就不再触发 |
| [`turn/`](scenarios/turn/README.md) | 回合进行中的停止、排队、插话，以及产品自己开的回合 |
| [`workspace/`](scenarios/workspace/README.md) | 信任文件夹之后才读它的项目指令 |
| [`worktrees/`](scenarios/worktrees/README.md) | 删除 worktree 之前说清会丢多少未提交的文件，取消时一个不丢，删掉之后主检出和两个会话都还在 |

`self-test/`（驱动自测）、`surfaces/`（终端和 `kimi -p` 的驱动）、`support/` 是基建，不写 README，规则见 [`AGENTS.md`](AGENTS.md)。

## 维护

- 新增、删除场景，或者改了它的断言、排除的范围，在同一个改动里更新所在目录的 README：用例表的第一列是去掉 `.spec.ts` 的文件名。
- 新开业务目录时建一份 README，并在上面的目录表里加一行。
- `pnpm lint` 里的 `scripts/checks/e2e-readme.mjs` 守住结构：每个场景目录都有 README，用例表和场景文件一一对应，上面的目录表链接了每个目录。说明写得对不对，靠评审。
