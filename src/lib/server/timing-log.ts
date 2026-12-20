/**
 * 发送耗时取证的文件镜像（dev 终端 agent 够不着，落盘后直接读文件）。
 *
 * - chat-reply → `logs/chat-reply-timings.log`
 * - question   → `logs/question-timings.log`
 * 只记慢发送（调用方定阈值）；写失败永不影响主流程；超 512KB 只留尾部 300 行。
 */
import path from "node:path";
import { appendFile, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";

import { dataRoot } from "./data-root";

const TIMING_LOG_QUEUES_KEY = "__flowshipTimingLogQueuesV1__";
const MAX_TIMING_LOG_BYTES = 512 * 1024;
const KEEP_TIMING_LOG_LINES = 300;

const getTimingLogQueues = (): Map<string, Promise<void>> => {
  const g = globalThis as unknown as Record<string, Map<string, Promise<void>> | undefined>;
  if (!g[TIMING_LOG_QUEUES_KEY]) {
    g[TIMING_LOG_QUEUES_KEY] = new Map();
  }
  return g[TIMING_LOG_QUEUES_KEY]!;
};

const enqueueForFile = (fullPath: string, task: () => Promise<void>): Promise<void> => {
  const queues = getTimingLogQueues();
  const prev = queues.get(fullPath) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  const tracked = next.finally(() => {
    if (queues.get(fullPath) === tracked) {
      queues.delete(fullPath);
    }
  });
  queues.set(fullPath, tracked);
  return tracked;
};

/**
 * 串行追加写入指定日志文件，并在超过 512KB 时安全原子轮转（只留尾部 300 行）。
 * 导出供单测验证并发写与轮转安全性；业务侧请用 appendTimingLog。
 */
export const appendTimingLogToFile = async (
  fullPath: string,
  lines: string[],
  maxBytes = MAX_TIMING_LOG_BYTES,
): Promise<void> => {
  if (lines.length === 0) return;
  await enqueueForFile(fullPath, async () => {
    await mkdir(path.dirname(fullPath), { recursive: true });
    await appendFile(fullPath, lines.join("\n") + "\n", "utf-8");
    const st = await stat(fullPath).catch(() => null);
    if (!st || st.size <= maxBytes) return;

    let content: string;
    try {
      content = await readFile(fullPath, "utf-8");
    } catch {
      // 读失败时直接放弃本次轮转，绝不用空串覆写已有日志
      return;
    }

    const tail = content.replace(/\r?\n$/, "").split("\n").slice(-KEEP_TIMING_LOG_LINES).join("\n") + "\n";
    const tmp = `${fullPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    try {
      await writeFile(tmp, tail, "utf-8");
      await rename(tmp, fullPath);
    } catch {
      await unlink(tmp).catch(() => {});
    }
  });
};

export const appendTimingLog = (file: string, lines: string[]): void => {
  if (lines.length === 0) return;
  // 单测内不落盘：防 data/ 污染 + 并行 worker 互扰（vitest 置 NODE_ENV=test）。
  if (process.env.NODE_ENV === "test" || process.env.VITEST) return;
  const full = path.join(dataRoot(), "logs", file);
  void appendTimingLogToFile(full, lines).catch((err) => {
    // 写失败给声（review 意见）：吞了以后查“我发了怎么没日志”无从下手。
    // debug 级别——正常路径零噪音；主流程不受影响。
    console.debug(`[timing-log] 写入 ${file} 失败:`, err);
  });
};
