# 集成场景

通过 SDK 或真实的 `kimi` 进程启动引擎，从公开事件、会话历史和模型请求验证调用方依赖的结果。进程内用 `support/engine.ts` 的 `engineFixtures()`，跨进程用同一文件的 `startKimi()`。需要测审批时显式使用手动权限模式。

崩溃恢复测试应先观察到待恢复回合的 wire 记录（`untilStepIsOnDisk`）；调用方收到 `turn.ended` 时落盘可能尚未完成。进程内模拟崩溃时，先复制数据目录，关掉引擎后再换回副本，不复制本进程的锁。

场景结束前停止自己启动的后台命令。必须比较耗时的场景放到[性能套件](perf/README.md)。验证已发布版本原地升级时，旧版和新版共用同一个测试 home，见 [nightly](nightly/upgrade-in-place.test.ts)。
