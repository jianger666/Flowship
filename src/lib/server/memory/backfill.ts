/**
 * Flowship Global Memory System — Idempotent Backfill & Cleanup Scheduler
 *
 * - 启动就绪后幂等调度（绝不阻塞启动关键路径）
 * - 先执行 pending cleanup_job（确保重启后失效先于召回），再交替回填最近、较老与归档任务
 * - 支持 pause / resume / retry / rebuild / prioritize(taskId)
 */

import { listTasks } from "../task-fs";
import { indexTaskIncremental } from "./observe";
import { isMemoryPotentiallyEnabledSync, memoryStore } from "./store";

export interface BackfillRuntimeState {
  state: "idle" | "running" | "paused" | "error";
  indexed: number;
  total: number;
  failed: number;
  lastErrorCode?: string;
  priorityTaskIds: string[];
  abortRequested: boolean;
  runningPromise: Promise<void> | null;
}

const BACKFILL_STATE_KEY = "__flowshipMemoryBackfillStateV1__";

function getBackfillState(): BackfillRuntimeState {
  const g = globalThis as unknown as Record<string, BackfillRuntimeState | undefined>;
  if (!g[BACKFILL_STATE_KEY]) {
    g[BACKFILL_STATE_KEY] = {
      state: "idle",
      indexed: 0,
      total: 0,
      failed: 0,
      priorityTaskIds: [],
      abortRequested: false,
      runningPromise: null,
    };
  }
  return g[BACKFILL_STATE_KEY]!;
}

export function getBackfillProgress(): {
  state: "idle" | "running" | "paused" | "error";
  indexed: number;
  total: number;
  failed: number;
  lastErrorCode?: string;
} {
  const s = getBackfillState();
  return {
    state: s.state,
    indexed: s.indexed,
    total: s.total,
    failed: s.failed,
    lastErrorCode: s.lastErrorCode,
  };
}

/** 启动或继续清理挂起的失效作业 */
export async function runPendingCleanupJobs(explicitDataRoot?: string): Promise<number> {
  let processed = 0;
  const jobs = await memoryStore.listPendingCleanupJobs({ dataRoot: explicitDataRoot }).catch(() => []);
  for (const job of jobs) {
    try {
      const taskId = typeof job.cursor.taskId === "string" ? job.cursor.taskId : undefined;
      if (job.jobType === "invalidate_task" && taskId) {
        await memoryStore.invalidateTaskEvidence(
          { taskId, reason: "cleanup_job_retry", removeSavedSources: true },
          { dataRoot: explicitDataRoot },
        );
      }
      await memoryStore.completeCleanupJob(job.jobId, { dataRoot: explicitDataRoot });
      processed++;
    } catch (err) {
      await memoryStore
        .failCleanupJob(
          job.jobId,
          err instanceof Error ? err.message.slice(0, 100) : "cleanup_failed",
          { dataRoot: explicitDataRoot },
        )
        .catch(() => {});
    }
  }
  return processed;
}

/** 交替排序任务：最近活跃、较老活跃、归档轮流处理，保证很早的对话也能及时被找到 */
function interleaveTasks<T extends { id: string; updatedAt: number; archived?: boolean }>(
  tasks: T[],
  priorityIds: string[],
): T[] {
  const prioritySet = new Set(priorityIds);
  const prioritized = tasks.filter((t) => prioritySet.has(t.id));
  const rest = tasks.filter((t) => !prioritySet.has(t.id));

  const archived = rest.filter((t) => t.archived).sort((a, b) => b.updatedAt - a.updatedAt);
  const active = rest.filter((t) => !t.archived).sort((a, b) => b.updatedAt - a.updatedAt);
  const mid = Math.ceil(active.length / 2);
  const recent = active.slice(0, mid);
  const older = active.slice(mid).reverse(); // 最老的优先交替

  const out: T[] = [...prioritized];
  const maxLen = Math.max(recent.length, older.length, archived.length);
  for (let i = 0; i < maxLen; i++) {
    if (i < recent.length) out.push(recent[i]!);
    if (i < older.length) out.push(older[i]!);
    if (i < archived.length) out.push(archived[i]!);
  }
  return out;
}

/** 幂等触发后台回填（返回是否已启动/运行中） */
export function scheduleBackfill(opts: {
  prioritizeTaskId?: string;
  forceResume?: boolean;
  dataRoot?: string;
} = {}): Promise<void> {
  const s = getBackfillState();
  if (opts.prioritizeTaskId && !s.priorityTaskIds.includes(opts.prioritizeTaskId)) {
    s.priorityTaskIds.unshift(opts.prioritizeTaskId);
  }
  if (opts.forceResume) {
    s.abortRequested = false;
    if (s.state === "paused" || s.state === "error") {
      s.state = "idle";
    }
  }
  if (s.state === "paused" && !opts.forceResume) {
    return Promise.resolve();
  }
  if (s.runningPromise) {
    return s.runningPromise;
  }

  s.runningPromise = runBackfillLoop(opts.dataRoot).finally(() => {
    s.runningPromise = null;
  });
  return s.runningPromise;
}

export function pauseBackfill(): void {
  const s = getBackfillState();
  s.abortRequested = true;
  s.state = "paused";
}

export async function triggerIndexRebuild(explicitDataRoot?: string): Promise<void> {
  const s = getBackfillState();
  s.abortRequested = true;
  if (s.runningPromise) {
    await s.runningPromise.catch(() => {});
  }
  await memoryStore.rebuildDerivedIndex({ dataRoot: explicitDataRoot });
  s.indexed = 0;
  s.failed = 0;
  s.lastErrorCode = undefined;
  s.abortRequested = false;
  s.state = "idle";
  await scheduleBackfill({ forceResume: true, dataRoot: explicitDataRoot });
}

async function runBackfillLoop(explicitDataRoot?: string): Promise<void> {
  const s = getBackfillState();
  // 若当前数据目录已明确停用或处于导入/丢库重置态，零开销早退；新安装 V2 自动模式则正常建库并启动后台整理
  if (!isMemoryPotentiallyEnabledSync(explicitDataRoot)) {
    s.state = "idle";
    return;
  }
  try {
    await runPendingCleanupJobs(explicitDataRoot);

    const policy = await memoryStore.getPolicy({ dataRoot: explicitDataRoot });
    if (!policy.enabled || !policy.useHistory) {
      s.state = "idle";
      return;
    }

    s.state = "running";
    s.failed = 0;
    s.lastErrorCode = undefined;

    const allTasks = await listTasks();
    const ordered = interleaveTasks(allTasks, s.priorityTaskIds);
    s.priorityTaskIds = [];
    s.total = ordered.length;

    let doneCount = 0;
    for (const task of ordered) {
      if (s.abortRequested) {
        s.state = "paused";
        return;
      }
      // Re-check policy so disabling immediately halts backfill
      const latestPolicy = await memoryStore.getPolicy({ dataRoot: explicitDataRoot });
      if (!latestPolicy.enabled || !latestPolicy.useHistory) {
        s.state = "idle";
        return;
      }

      const res = await indexTaskIncremental(task.id, {
        semanticEnabled: latestPolicy.semanticEnabled,
        semanticProvider: latestPolicy.semanticProvider,
        semanticModelId: latestPolicy.semanticModelId,
        semanticBaseUrl: latestPolicy.semanticBaseUrl,
        semanticApiKey: latestPolicy.semanticApiKey,
        autoExtract: false, // 历史回填绝不自动跑提炼模型
        includeLegacy: latestPolicy.includeLegacyBeforeEnable,
        enabledSince: latestPolicy.enabledSince,
        clearBoundaryTs: latestPolicy.clearBoundaryTs,
        policyExcludedRanges: latestPolicy.excludedTimeRanges,
        dataRoot: explicitDataRoot,
      });

      if (res.status === "error") {
        s.failed++;
        s.lastErrorCode = res.reason;
      }
      doneCount++;
      s.indexed = doneCount;

      // 让出事件循环，保持查询优先
      await new Promise((r) => setImmediate(r));
    }

    s.state = s.failed > 0 && doneCount === 0 ? "error" : "idle";
  } catch (err) {
    s.state = "error";
    s.lastErrorCode = err instanceof Error ? err.message.slice(0, 64) : "backfill_error";
  }
}
