# 性能套件

这里量的是产品自己的开销：假模型立刻回复，所以耗时只来自产品从收到输入到发出请求、从启动到可用、打开会话这几段，不含服务商那一段。

套件只在 E2E 工作流的 `Performance (optional)` 作业里跑，也就是每晚定时运行和手动运行，PR 上不跑：墙钟耗时随机器波动，不能决定 PR 能不能合。PR 上照常做类型检查和 lint；长会话的驱动 `runTurns` 由 [`long-session.test.ts`](../long-session.test.ts) 在 PR 上用三轮会话检查。

## 量什么，什么时候报警

报警只看同一次运行里的比值，比值越过上限时用例失败，进飞书卡片的【性能】部分。原始毫秒数不报警，作业把所有指标交给每晚记分卡看趋势（artifact `nightly-metrics-perf`），日志里也打成一张表。

| 文件 | 指标 | 怎么量 | 报警 |
|---|---|---|---|
| `startup.perf.ts` | `startup.<路径>.ms`、`startup.<路径>` | 当前构建和 npm 上最新的正式版在同一台机器上各预热一次，再交替启动，各取中位数。两条路径：`--version` 到进程退出；`-p` 到假模型收到第一个请求 | 当前构建是正式版的 `STARTUP_LIMIT` 倍以上 |
| | `cli.bundle_bytes` | `dist/main.mjs` 加 `dist/app.mjs` 的字节数，基线是正式版的 | 不报警 |
| `long-session.perf.ts` | `long_session.request.*` | 通过 SDK 在一个引擎里把会话跑到 400 轮：每轮读一遍约 1 KB 的笔记再回答，发两次模型请求。从发出消息到假模型收到这一轮第一个请求，第 11 到 30 轮和最后 20 轮各取中位数 | 后段是前段的 `REQUEST_GROWTH_LIMIT` 倍以上 |
| | `long_session.turn.*` | 同样两段，从发出消息到这一轮结束 | 不报警 |
| | `long_session.reopen.*` | 另建 1 轮和 200 轮的会话。关掉引擎再启动 12 次，每次先打开一个预热会话，再依次恢复三个会话（每次换一个先后顺序），量 `resumeSession` 返回要多久，并核对最后一条消息。每次重启里，400 轮和 200 轮会话各减去同一次打开 1 轮会话的耗时，取中位数，再除以多出的轮数，得到每轮的成本 | 400 轮的每轮成本是 200 轮的 `REOPEN_GROWTH_LIMIT` 倍以上 |
| | `long_session.size.*` | 400 轮会话 `wire.jsonl` 的字节数和行数，最后一个请求的字节数 | 不报警 |

长会话把上下文窗口调到 8,000,000，免得自动压缩改变每轮的工作量；会话存储用产品默认的读模型。轮数是 `long-session.perf.ts` 里的常量 `TURNS`，两个上限都是在 400 轮下定的，改了轮数要重新校准：

- 请求体随历史线性变大，后段本来就比前段慢，所以 `REQUEST_GROWTH_LIMIT` 是 400 轮这个规模下的预算，按下面「上限从哪来」的规则，从 runner 上实测的比值定。它要抓的是平方级增长和每轮成本成倍变大，轮数不同，线性增长的比值也不同。
- 重开的每轮成本之比，线性增长约为 1，平方级约为 2。200 轮会话多出的耗时不到 1 轮会话重开耗时的 `REOPEN_NOISE_FLOOR`（1/4）时，按这个下限算：重开耗时和历史长度无关时，多出的耗时只剩噪声，直接相除会让比值乱跳，甚至除以负数。

## 上限从哪来

上限取在「没有回归时见到的最高比值」和「植入回归后见到的最低比值」之间，两边都要留出余量。三个数值来自 #6152 在 Linux runner 上的校准，当时长会话经本地 HTTP 服务来量；改成经 SDK 来量之后，在一台 4 核 Linux 开发机上重新核对了长会话的两个上限（400 轮，机器上同时有 2 到 4 个作业，比单独跑更吵）：

| 比值 | 没有回归时 | 植入回归后 | 上限 |
|---|---|---|---|
| 长会话请求增长 | 8 次，3.70 到 4.61 | 请求构建随历史条数的平方变慢（`turnProjection.ts` 里忙等），4 次，8.50 到 11.51 | `REQUEST_GROWTH_LIMIT` = 6.7 |
| 重开每轮成本之比 | 8 次，0.85 到 1.10 | 重开随会话长度的平方变慢（`wireService.ts` 读每条记录时按序号多等一点），3 次，1.72 到 1.75 | `REOPEN_GROWTH_LIMIT` = 1.24 |

- 没有回归的都通过，植入的回归都让对应的那一项越过上限，所以沿用原来的数值。植入请求回归时重开的比值也会越线，因为恢复会话同样要构建历史。
- 这些数不是在每晚作业的 runner 上量的。在 runner 上攒够几晚的比值之后，要照下面的办法再核对一次。
- 启动的上限 `STARTUP_LIMIT` = 1.12 沿用 #6152：没有回归时最高 1.049，启动多等 300 ms 时最低 1.203。量法没有变，只是少了两条路径。
- 原始毫秒数随机器差很多，同一次运行里的比值稳得多，这是只按比值报警的依据。

改了量法、轮数（`TURNS`）、重开的重启次数（`REOPEN_ROUNDS`）或每晚的启动轮数（`PERF_STARTUP_ROUNDS`），比值的分布会变，要重新校准：跑这套测试，看没有回归时的比值，再植入回归，看它报不报。

## 本地运行

先构建 CLI，再把要比的正式版装到单独的目录：

```sh
pnpm --filter @moonshot-ai/kimi-code run build
npm install --prefix /tmp/kimi-perf-release --ignore-scripts --no-audit --no-fund @moonshot-ai/kimi-code@latest
```

然后在仓库根目录运行：

```sh
TESTKIT_CLI_BUILD=dist \
PERF_RELEASE_ENTRY=/tmp/kimi-perf-release/node_modules/@moonshot-ai/kimi-code/dist/main.mjs \
pnpm exec vitest run --config tests/scenarios/perf/vitest.config.ts
```

- `PERF_RELEASE_ENTRY` 是要比的正式版 `dist/main.mjs` 的绝对路径，版本号从它上两层的 `package.json` 读。指向当前构建自己的 `apps/kimi-code/dist/main.mjs`，就是同一个构建自己和自己比，可以看本机的噪声。
- `PERF_STARTUP_ROUNDS` 默认 5，每晚 15。长会话固定跑 `TURNS` 轮，不能用环境变量改。
- 设了 `PERF_METRICS_DIR`，每个文件再写一份 schema 1 的指标文件，`commit` 取 `GITHUB_SHA`，没有就取本地的 `git rev-parse HEAD`。
- 只跑一个文件，就在命令后面加 `startup` 或 `long-session`。
