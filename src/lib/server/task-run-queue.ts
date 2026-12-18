/**
 * Per-task 串行队列（从 task-runner.ts 拆分，纯搬家零逻辑变更）。
 *
 * - `runWithTaskSendSerial`：同一 task 的并发 send 串行排队，避免后发者误判会话失效
 * - `runAdvanceExclusive`：同一 task 的 advance / restart / prewarm 互斥串行，挂 globalThis 跨 Next route chunk 共享
 */

/** 路由文案单一来源（question / ask-reply 409） */
export const TASK_OP_STALE_HTTP_MESSAGE = "正在停止/任务已变更、请重发";

/**
 * V2：per-task send 串行化（check-and-chain 同步入队）。
 * 第二个并发 send 排在第一个之后，再自己 waitForRunToDrain——绝不能「第二个直接返 false」，
 * 否则 advance 的 reuse 路径会误判会话失效走 force-new，误杀第一个正在用的会话。
 * export 供单测钉扎队列契约。
 */
interface TaskSendQueueState {
  tails: Map<string, Promise<unknown>>;
}
const TASK_SEND_QUEUE_KEY = "__flowshipTaskSendQueueV1__";
const getTaskSendQueue = (): TaskSendQueueState => {
  const g = globalThis as unknown as Record<
    string,
    TaskSendQueueState | undefined
  >;
  if (!g[TASK_SEND_QUEUE_KEY]) {
    g[TASK_SEND_QUEUE_KEY] = { tails: new Map() };
  }
  return g[TASK_SEND_QUEUE_KEY]!;
};

export const runWithTaskSendSerial = <T>(
  taskId: string,
  fn: () => Promise<T>,
): Promise<T> => {
  const map = getTaskSendQueue().tails;
  const prev = map.get(taskId) ?? Promise.resolve();
  // 前一个失败也要继续跑自己（语义：串行，不是「前任失败则全体取消」）
  const mine = prev.catch(() => {}).then(() => fn());
  const stored = mine.catch(() => {});
  map.set(taskId, stored);
  return mine.finally(() => {
    if (map.get(taskId) === stored) map.delete(taskId);
  });
};

// advanceTask 全程 async（appendAction → 路由决策 → internalStartAgent 里 Agent.create/send）、
// 中间多个 await。并发触发（双击「推进」/ 多标签页同时推进同一 task）会踩两个坑：
//   ① appendAction 各追加一条 action（凭空多出一条）；
//   ② 决策时都读到「runningTasks 无 entry」→ 各起一个 agent、后 set 的把前一个覆盖 → 旧 agent 泄漏。
// 解法：按 taskId 把 advanceTask 串起来——同 task 排队执行、不同 task 互不阻塞。
//
// V0.6.27 改挂 globalThis：advance route 和 restart-action route 是不同 chunk、
// module-level Map 各持一份会让这道串行化跨 route 失效（同 runningTasks 的老坑）。
const ADVANCE_CHAINS_KEY = "__flowshipAdvanceChainsV1__";
const getAdvanceChains = (): Map<string, Promise<void>> => {
  const g = globalThis as unknown as Record<
    string,
    Map<string, Promise<void>> | undefined
  >;
  if (!g[ADVANCE_CHAINS_KEY]) g[ADVANCE_CHAINS_KEY] = new Map();
  return g[ADVANCE_CHAINS_KEY]!;
};
const advanceChains = getAdvanceChains();

export const runAdvanceExclusive = async <T>(
  taskId: string,
  fn: () => Promise<T>,
): Promise<T> => {
  const prev = advanceChains.get(taskId) ?? Promise.resolve();
  // 本次的「门」：跑完后 release() 放行下一个排队者
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  // 新链尾 = 等前驱跑完 + 等本次 gate 打开（吞前驱错、不让前一个失败把后续永久卡死）
  const tail = prev.then(() => gate);
  advanceChains.set(taskId, tail);
  await prev.catch(() => {}); // 排队：阻塞到上一个 advance 结束
  try {
    return await fn();
  } finally {
    release();
    // 我是当前链尾 → 删 key、避免 Map 随 task 数无限增长（identity 比对、有人排在后面则保留）
    if (advanceChains.get(taskId) === tail) {
      advanceChains.delete(taskId);
    }
  }
};
