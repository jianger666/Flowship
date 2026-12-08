/**
 * Next.js instrumentation：server 进程启动时跑一次（register 钩子、Next 15 默认加载）
 *
 * V0.6.12 用途：给 unhandledRejection 加进程级兜底。
 *
 * # 背景
 *
 * @cursor/sdk 在认证失败（unauthenticated）/ 连接中断时、内部后台 promise
 *（不是我们 await 的 run.stream / run.wait 主链、而是 SDK 自己挂的 status / keepalive 流）
 * 会 reject 并逃逸 task-runner 的 try/catch、变成 unhandledRejection。
 * Node 对未处理 rejection 默认直接退出进程——长跑 dev / 生产 server 不能因为
 * 一次 SDK 认证抖动整个挂掉。
 *
 * # 行为
 *
 * 兜底：记日志、不 re-throw、保进程存活。业务态（task 标 error）由 task-runner
 * 自己的 catch 处理、不依赖这里；这层只防「进程被一个逃逸的 rejection 带走」。
 *
 * 注意：全局兜底会吞掉所有 unhandledRejection（含潜在真 bug）、所以 handler 里
 * 打全量 reason 方便排查、不是无脑静默。uncaughtException 不在这兜——它是同步未捕获、
 * 兜了反而可能让进程带着脏状态硬撑、语义上该崩重启、不一刀切。
 *
 * Node 侧实现在 `instrumentation-node.ts`：turbo 会把本文件编进 Edge graph，
 * 静态 import 会把 `process.on` / `node:*` 一起拖进去刷警告。只在 nodejs
 * runtime 动态 import，Edge 编译顶层看不到那些 API。
 */
export const register = async (): Promise<void> => {
  // 只在 nodejs runtime 装：edge runtime 没有完整 process、也不跑 SDK
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  // 数据导入的待生效替换（设置页「数据」卡安排的）必须赶在 registerNode 的任何启动读取之前：
  // 它一加载就会读 config.json / 任务数据。替换只是两次改名很快；失败只记日志、用原数据启动。
  // 逻辑在 data-import-apply（只用 Node 内置模块，不把打包库拖进启动图）；registerNode
  // 保持同步实现（启动测试钉着它的同步契约），所以替换放在这里 await、它随后同步执行。
  try {
    const boot = await import("./lib/server/data-import-apply");
    const applied = await boot.applyPendingImportOnBoot();
    if (applied.applied) {
      console.log(`[instrumentation] 数据导入已生效（导入前的旧数据备份在 ${applied.backupPath}）`);
    }
  } catch (err) {
    console.error(
      "[instrumentation] 数据导入生效检查失败（不阻断启动）：",
      err instanceof Error ? err.message : err,
    );
  }
  const m = await import("./instrumentation-node");
  m.registerNode();
};
