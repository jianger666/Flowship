/**
 * task-runner 与 chat-runner 共用的基础运行原语：
 * - 自动重连退避参数（RECONNECT_MAX / RECONNECT_BACKOFF_MS）
 * - 可中断退避等待（sleepWithCancel）
 * - 解耦 task-fs ↔ task-runner 循环依赖的会话关闭注册表（registerCloseTaskSessionHandler）
 */

export const RECONNECT_MAX = 5;

/** 指数退避（毫秒）：网络波动多在几秒内恢复、前两次快试、后面拉长 */
export const RECONNECT_BACKOFF_MS: readonly number[] = [
  2_000, 4_000, 8_000, 15_000, 30_000,
];

/**
 * 可中断 sleep（1s 分片）：退避期间用户停止 / 取消时最多 1s 内感知并退出。
 * 返回 true 表示已被取消，false 表示自然睡满。
 */
export const sleepWithCancel = async (
  ms: number,
  isCancelled: () => boolean,
): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (isCancelled()) return true;
    await new Promise((r) => setTimeout(r, Math.min(1_000, deadline - Date.now())));
  }
  return isCancelled();
};

// ----------------- 会话关闭注册表（打破 task-fs → task-runner 循环依赖） -----------------

type CloseTaskSessionFn = (taskId: string, expectedAgentId?: string) => void;

const CLOSE_SESSION_KEY = Symbol.for("flowship.runner.closeTaskSessionHandler");
type GlobalWithCloseHandler = typeof globalThis & {
  [CLOSE_SESSION_KEY]?: CloseTaskSessionFn;
};

/** 由 task-runner 在模块加载时注册 closeTaskSession 实现 */
export const registerCloseTaskSessionHandler = (fn: CloseTaskSessionFn): void => {
  (globalThis as GlobalWithCloseHandler)[CLOSE_SESSION_KEY] = fn;
};

/** 供 task-fs 在切换提供方时关闭内存旧会话，无需动态 import("./task-runner") */
export const invokeCloseTaskSession = (
  taskId: string,
  expectedAgentId?: string,
): void => {
  const fn = (globalThis as GlobalWithCloseHandler)[CLOSE_SESSION_KEY];
  if (!fn) return;
  try {
    fn(taskId, expectedAgentId);
  } catch {
    /* 内存本就没会话时忽略，下轮按 fresh 处理 */
  }
};
