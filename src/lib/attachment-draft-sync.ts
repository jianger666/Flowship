import type { DraftScope, SnapshotImage } from "@/lib/view-memory";

export type AttachmentSyncKind = "image" | "path";

export const attachmentSyncKey = (scope: DraftScope, id: string): string =>
  `${scope}:${id}`;

const attachmentKindKey = (
  scope: DraftScope,
  id: string,
  kind: AttachmentSyncKind,
): string => `${scope}:${id}:${kind}`;

/**
 * 每个持久化草稿位（按 scope + taskId + kind 隔离）的共享批次状态：
 * - `batchId`：当前活跃草稿批次号；`beginSubmitBatch` 冻结旧批次并递增，
 *   全量/非按批 `reset` 同样递增并推进 `minValidBatch`。
 * - `minValidBatch`：已消费/已清空的批次下界；任何 `capturedBatch < minValidBatch` 的
 *   跨实例或同实例迟到回调一律丢弃，彻底消除「不同附件组合触发不同清空语义」的漏洞（#6）。
 * - `pendingTasks`：按 (scope, taskId, kind) 共享的在途异步读取集合；
 *   切走重挂后新实例的 `hasPending` / `waitForPending` / `pendingCount` 能直接感知旧实例尚未读完的任务。
 */
const batchIds = new Map<string, number>();
const minValidBatches = new Map<string, number>();

export const getAttachmentBatchId = (
  scope: DraftScope,
  id: string,
  kind: AttachmentSyncKind,
): number => batchIds.get(attachmentKindKey(scope, id, kind)) ?? 0;

/** 冻结当前批次并返回冻结批次号，同时推进当前草稿位进入下一批次 */
export const beginAttachmentSubmitBatch = (
  scope: DraftScope,
  id: string,
  kind: AttachmentSyncKind,
): number => {
  const key = attachmentKindKey(scope, id, kind);
  const frozen = batchIds.get(key) ?? 0;
  batchIds.set(key, frozen + 1);
  return frozen;
};

/** 无 maxBatchId 的清空/提交重置：推进批次号并同步抬高 minValidBatch，作废并清理更早批次的在途读取与迟到回调 */
export const resetAttachmentBatch = (
  scope: DraftScope,
  id: string,
  kind: AttachmentSyncKind,
): number => {
  const key = attachmentKindKey(scope, id, kind);
  const next = (batchIds.get(key) ?? 0) + 1;
  batchIds.set(key, next);
  const curMin = minValidBatches.get(key) ?? 0;
  const effectiveMin = next > curMin ? next : curMin;
  if (effectiveMin > curMin) minValidBatches.set(key, effectiveMin);
  pruneInvalidPendingTasks(key, effectiveMin);
  return next;
};

export const getAttachmentMinValidBatch = (
  scope: DraftScope,
  id: string,
  kind: AttachmentSyncKind,
): number => minValidBatches.get(attachmentKindKey(scope, id, kind)) ?? 0;

/** 按 maxBatchId 部分清理时，仅将 minValidBatch 抬高到 maxBatchId + 1，清理已作废批次的在途任务并保留更新批次 */
export const raiseAttachmentMinValidBatch = (
  scope: DraftScope,
  id: string,
  kind: AttachmentSyncKind,
  minBatch: number,
): number => {
  const key = attachmentKindKey(scope, id, kind);
  const next = Math.max(minValidBatches.get(key) ?? 0, minBatch);
  minValidBatches.set(key, next);
  const curBatch = batchIds.get(key) ?? 0;
  if (next > curBatch) batchIds.set(key, next);
  pruneInvalidPendingTasks(key, next);
  return next;
};

export interface PendingAttachmentTask {
  batchId: number;
  promise: Promise<boolean>;
}

const pendingTaskRegistry = new Map<string, Set<PendingAttachmentTask>>();
const pendingCountListeners = new Map<string, Set<(count: number) => void>>();

const countValidPendingTasks = (key: string): number => {
  const set = pendingTaskRegistry.get(key);
  if (!set || set.size === 0) return 0;
  const minValid = minValidBatches.get(key) ?? 0;
  let count = 0;
  for (const entry of set) {
    if (entry.batchId >= minValid) count++;
  }
  return count;
};

const notifyPendingCount = (key: string): void => {
  const listeners = pendingCountListeners.get(key);
  if (!listeners || listeners.size === 0) return;
  const count = countValidPendingTasks(key);
  for (const fn of listeners) fn(count);
};

const pruneInvalidPendingTasks = (key: string, minValid: number): void => {
  const set = pendingTaskRegistry.get(key);
  if (!set || set.size === 0) return;
  let removed = false;
  for (const entry of [...set]) {
    if (entry.batchId < minValid) {
      set.delete(entry);
      removed = true;
    }
  }
  if (set.size === 0) pendingTaskRegistry.delete(key);
  if (removed) notifyPendingCount(key);
};

export const registerPendingAttachmentTask = (
  scope: DraftScope,
  id: string,
  kind: AttachmentSyncKind,
  entry: PendingAttachmentTask,
): (() => void) => {
  const key = attachmentKindKey(scope, id, kind);
  if (entry.batchId < (minValidBatches.get(key) ?? 0)) {
    return () => {};
  }
  let set = pendingTaskRegistry.get(key);
  if (!set) {
    set = new Set();
    pendingTaskRegistry.set(key, set);
  }
  set.add(entry);
  notifyPendingCount(key);
  return () => {
    const cur = pendingTaskRegistry.get(key);
    if (!cur) return;
    const deleted = cur.delete(entry);
    if (cur.size === 0) pendingTaskRegistry.delete(key);
    if (deleted) notifyPendingCount(key);
  };
};

export const getPendingAttachmentCount = (
  scope: DraftScope,
  id: string,
  kind: AttachmentSyncKind,
): number => countValidPendingTasks(attachmentKindKey(scope, id, kind));

export const hasPendingAttachmentTasks = (
  scope: DraftScope,
  id: string,
  kind: AttachmentSyncKind,
  maxBatchId?: number,
): boolean => {
  const key = attachmentKindKey(scope, id, kind);
  const set = pendingTaskRegistry.get(key);
  if (!set || set.size === 0) return false;
  const minValid = minValidBatches.get(key) ?? 0;
  for (const entry of set) {
    if (entry.batchId < minValid) continue;
    if (maxBatchId === undefined || entry.batchId <= maxBatchId) return true;
  }
  return false;
};

export const getPendingAttachmentPromises = (
  scope: DraftScope,
  id: string,
  kind: AttachmentSyncKind,
  maxBatchId?: number,
): Promise<boolean>[] => {
  const key = attachmentKindKey(scope, id, kind);
  const set = pendingTaskRegistry.get(key);
  if (!set || set.size === 0) return [];
  const minValid = minValidBatches.get(key) ?? 0;
  const out: Promise<boolean>[] = [];
  for (const entry of set) {
    if (entry.batchId < minValid) continue;
    if (maxBatchId === undefined || entry.batchId <= maxBatchId) {
      out.push(entry.promise);
    }
  }
  return out;
};

export const subscribePendingAttachmentCount = (
  scope: DraftScope,
  id: string,
  kind: AttachmentSyncKind,
  listener: (count: number) => void,
): (() => void) => {
  const key = attachmentKindKey(scope, id, kind);
  let listeners = pendingCountListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    pendingCountListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const cur = pendingCountListeners.get(key);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) pendingCountListeners.delete(key);
  };
};

/**
 * 离屏合并序号：当无活跃宿主时由 mergeImagesOffline / mergePathsOffline 递增，
 * 供新挂载实例在 useEffect 注册活跃宿主时检测「useState 初始化 → useEffect 注册」微任务空隙里是否发生过离屏写入。
 */
const offlineMergeSeqs = new Map<string, number>();

export const getAttachmentOfflineMergeSeq = (
  scope: DraftScope,
  id: string,
): number => offlineMergeSeqs.get(attachmentSyncKey(scope, id)) ?? 0;

export const bumpAttachmentOfflineMergeSeq = (
  scope: DraftScope,
  id: string,
): number => {
  const key = attachmentSyncKey(scope, id);
  const next = (offlineMergeSeqs.get(key) ?? 0) + 1;
  offlineMergeSeqs.set(key, next);
  return next;
};

export interface ActiveImageMergeResult {
  handled: boolean;
  ok: boolean;
}

export type ActiveImageAttachHandler = (
  incoming: SnapshotImage[],
  capturedBatch: number,
) => Promise<ActiveImageMergeResult>;

export interface ActivePathMergeResult {
  handled: boolean;
  ok: boolean;
}

export type ActivePathAttachHandler = (
  incoming: string[],
  capturedBatch: number,
) => ActivePathMergeResult;

const activeImageHosts = new Map<string, ActiveImageAttachHandler>();
const activePathHosts = new Map<string, ActivePathAttachHandler>();

export const registerActiveImageAttachHost = (
  scope: DraftScope,
  id: string,
  handler: ActiveImageAttachHandler,
): (() => void) => {
  const key = attachmentSyncKey(scope, id);
  activeImageHosts.set(key, handler);
  return () => {
    if (activeImageHosts.get(key) === handler) {
      activeImageHosts.delete(key);
    }
  };
};

export const getActiveImageAttachHost = (
  scope: DraftScope,
  id: string,
): ActiveImageAttachHandler | undefined =>
  activeImageHosts.get(attachmentSyncKey(scope, id));

export const registerActivePathAttachHost = (
  scope: DraftScope,
  id: string,
  handler: ActivePathAttachHandler,
): (() => void) => {
  const key = attachmentSyncKey(scope, id);
  activePathHosts.set(key, handler);
  return () => {
    if (activePathHosts.get(key) === handler) {
      activePathHosts.delete(key);
    }
  };
};

export const getActivePathAttachHost = (
  scope: DraftScope,
  id: string,
): ActivePathAttachHandler | undefined =>
  activePathHosts.get(attachmentSyncKey(scope, id));
