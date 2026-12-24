/**
 * Flowship Global Memory System — Main-Thread Store Client & Sync Invalidation Snapshot
 *
 * - 按绝对 dataRoot() 在 globalThis 维护单一 Worker 实例（防 HMR 多开、跨目录绝不串库）
 * - 维护进程内同步失效快照，供 checkBeforeSend() 零 DB IO 同步校验
 * - 查询优先于后台回填，支持超时与 AbortSignal 取消
 */

import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { dataRoot } from "../data-root";
import {
  MemoryApiError,
  type ForgetPreviewResult,
  type ForgetTarget,
  type MemoryDeliveryRef,
  type MemoryHealthStatus,
  type MemoryPolicy,
  type MemoryScopeKind,
  type MemoryScopeRecord,
  type SavedMemoryItem,
  type TaskMemoryPolicy,
} from "./contracts";
import { V2_BUILTIN_RECIPIENT_KEYS } from "./policy";

export interface WorkerHealthInfo {
  health: MemoryHealthStatus;
  healthMessage: string;
  sqliteSupported: boolean;
  fts5Supported: boolean;
  secureDeleteSupported: boolean;
  profileId: string;
  schemaVersion: number;
}

export interface EvidenceRow {
  rid: number;
  scopeId: string;
  taskId: string;
  eventId: string;
  part: number;
  role: "user" | "assistant";
  ts: number;
  byteStart: number;
  byteEnd: number;
  sourceDigest: string;
  generation: number;
  isLegacy: boolean;
  terms?: string;
  cost?: number;
  similarity?: number;
}

export interface SyncInvalidationSnapshot {
  policyEpoch: number;
  enabled: boolean;
  allowedRecipientKeys: Set<string>;
  taskSourceEpochs: Map<string, number>;
  excludedTaskIds: Set<string>;
  invalidatedInstances: Set<string>; // `${taskId}:${instanceKey}`
  invalidatedTaskAllInstances: Set<string>; // taskId
  freshlyReservedInstances: Set<string>; // `${taskId}:${instanceKey}` newly reserved after invalidation
  tasksWithPendingExposureCheck: Set<string>; // taskId restored from invalidation; verify old instances even on empty plan
  suppressedEventKeys: Set<string>; // `${taskId}:${eventId}`
  hardBlockedInProcess: boolean;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface WorkerSlot {
  dataRootAbs: string;
  worker: Worker | null;
  pending: Map<number, PendingRpc>;
  nextId: number;
  closed: boolean;
  snapshot: SyncInvalidationSnapshot;
  lastHealth: WorkerHealthInfo | null;
}

const STORE_REGISTRY_KEY = "__flowshipMemoryStoreRegistryV1__";

function getStoreRegistry(): Map<string, WorkerSlot> {
  const g = globalThis as unknown as Record<string, Map<string, WorkerSlot> | undefined>;
  if (!g[STORE_REGISTRY_KEY]) {
    g[STORE_REGISTRY_KEY] = new Map();
  }
  return g[STORE_REGISTRY_KEY]!;
}

function resolveWorkerScriptPath(): string {
  const candidates = [
    path.join(process.cwd(), "scripts", "memory-worker.mjs"),
    path.resolve(__dirname, "../../../../scripts/memory-worker.mjs"),
    path.resolve(__dirname, "../../../../../scripts/memory-worker.mjs"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0]!;
}

function createEmptySnapshot(): SyncInvalidationSnapshot {
  return {
    policyEpoch: 0,
    enabled: false,
    allowedRecipientKeys: new Set(),
    taskSourceEpochs: new Map(),
    excludedTaskIds: new Set(),
    invalidatedInstances: new Set(),
    invalidatedTaskAllInstances: new Set(),
    freshlyReservedInstances: new Set(),
    tasksWithPendingExposureCheck: new Set(),
    suppressedEventKeys: new Set(),
    hardBlockedInProcess: false,
  };
}

function createWorkerSlot(dataRootAbs: string): WorkerSlot {
  const slot: WorkerSlot = {
    dataRootAbs,
    worker: null,
    pending: new Map(),
    nextId: 1,
    closed: false,
    snapshot: createEmptySnapshot(),
    lastHealth: null,
  };
  spawnWorker(slot);
  return slot;
}

function spawnWorker(slot: WorkerSlot): void {
  if (slot.closed) return;
  const scriptPath = resolveWorkerScriptPath();
  const worker = new Worker(scriptPath, {
    workerData: { dataRoot: slot.dataRootAbs },
  });
  worker.unref();
  slot.worker = worker;

  worker.on("message", (msg: { id: number; ok: boolean; data?: unknown; error?: { code?: string; status?: number; message?: string } }) => {
    const entry = slot.pending.get(msg.id);
    if (!entry) return;
    slot.pending.delete(msg.id);
    if (entry.timer) clearTimeout(entry.timer);
    if (msg.ok) {
      entry.resolve(msg.data);
    } else {
      const code = msg.error?.code || "worker_error";
      const status = msg.error?.status || (code === "conflict" ? 409 : code === "not_found" ? 404 : 500);
      entry.reject(
        new MemoryApiError(
          status,
          code,
          msg.error?.message || "记忆服务操作失败",
          code === "timeout" || code === "worker_error",
        ),
      );
    }
  });

  worker.on("error", (err) => {
    slot.lastHealth = {
      health: "unavailable",
      healthMessage: `记忆 Worker 异常: ${err.message}`,
      sqliteSupported: false,
      fts5Supported: false,
      secureDeleteSupported: false,
      profileId: "",
      schemaVersion: 0,
    };
    for (const [, entry] of slot.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new MemoryApiError(503, "worker_crashed", "记忆服务暂不可用", true));
    }
    slot.pending.clear();
    slot.worker = null;
  });

  worker.on("exit", () => {
    for (const [, entry] of slot.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new MemoryApiError(503, "worker_exited", "记忆服务已退出", true));
    }
    slot.pending.clear();
    slot.worker = null;
  });
}

function getSlot(explicitDataRoot?: string): WorkerSlot {
  const abs = path.resolve(explicitDataRoot ?? dataRoot());
  const reg = getStoreRegistry();
  let slot = reg.get(abs);
  if (!slot || slot.closed) {
    slot = createWorkerSlot(abs);
    reg.set(abs, slot);
  } else if (!slot.worker) {
    spawnWorker(slot);
  }
  return slot;
}

async function callWorker<T>(
  method: string,
  params: Record<string, unknown> = {},
  opts: { timeoutMs?: number; signal?: AbortSignal; dataRoot?: string } = {},
): Promise<T> {
  const slot = getSlot(opts.dataRoot);
  if (slot.snapshot.hardBlockedInProcess && method !== "health" && method !== "close") {
    throw new MemoryApiError(503, "hard_blocked", "记忆删除未完成，已在当前进程暂停记忆服务", true);
  }
  if (!slot.worker) {
    throw new MemoryApiError(503, "unavailable", "记忆 Worker 未运行", true);
  }
  if (opts.signal?.aborted) {
    throw new MemoryApiError(499, "aborted", "操作已取消", true);
  }

  const id = slot.nextId++;
  const timeoutMs = opts.timeoutMs ?? 10_000;

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (slot.pending.delete(id)) {
        if (entry.timer) clearTimeout(entry.timer);
        reject(new MemoryApiError(499, "aborted", "操作已取消", true));
      }
    };

    const entry: PendingRpc = {
      resolve: (val) => {
        opts.signal?.removeEventListener("abort", onAbort);
        resolve(val as T);
      },
      reject: (err) => {
        opts.signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    };

    if (timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        if (slot.pending.delete(id)) {
          opts.signal?.removeEventListener("abort", onAbort);
          reject(new MemoryApiError(504, "timeout", "记忆操作超时", true));
        }
      }, timeoutMs);
    }

    if (opts.signal) {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    slot.pending.set(id, entry);
    slot.worker!.postMessage({ id, method, params });
  });
}

function syncPolicyToSnapshot(slot: WorkerSlot, policy: MemoryPolicy): void {
  if (policy.policyEpoch > slot.snapshot.policyEpoch) {
    if (slot.snapshot.invalidatedInstances.size > 1000) slot.snapshot.invalidatedInstances.clear();
    if (slot.snapshot.suppressedEventKeys.size > 2000) slot.snapshot.suppressedEventKeys.clear();
  }
  slot.snapshot.policyEpoch = policy.policyEpoch;
  slot.snapshot.enabled = policy.enabled;
  const allowed = new Set(policy.allowedRecipients.map((r) => r.recipientKey));
  if (policy.configMode === "auto") {
    const revoked = new Set(policy.userOverrides?.revokedRecipients ?? []);
    for (const key of V2_BUILTIN_RECIPIENT_KEYS) {
      if (!revoked.has(key)) allowed.add(key);
    }
  }
  slot.snapshot.allowedRecipientKeys = allowed;
}

/** 同步读取当前数据根的进程内失效快照（零 DB IO，专供 checkBeforeSend 使用） */
export function getSyncInvalidationSnapshot(explicitDataRoot?: string): SyncInvalidationSnapshot {
  const abs = path.resolve(explicitDataRoot ?? dataRoot());
  const slot = getStoreRegistry().get(abs);
  return slot ? slot.snapshot : createEmptySnapshot();
}

/**
 * 零开销同步快判：当前数据目录是否可能启用了全局记忆。
 * - 若进程内已同步过策略（policyEpoch > 0），直接读快照，关闭态零 Worker IPC；
 * - 若尚未启动 Worker，则仅检查 memory.sqlite 是否存在（默认关闭，不存在必为未启用），避免热路径无谓拉起 Worker。
 */
export function isMemoryPotentiallyEnabledSync(explicitDataRoot?: string): boolean {
  const abs = path.resolve(explicitDataRoot ?? dataRoot());
  const slot = getStoreRegistry().get(abs);
  if (slot && slot.snapshot.policyEpoch > 0) {
    return slot.snapshot.enabled && !slot.snapshot.hardBlockedInProcess;
  }
  try {
    const memDir = path.join(abs, "memory");
    const hasDb = fs.existsSync(path.join(memDir, "memory.sqlite"));
    if (hasDb) return true;
    // 导入重置或丢库（仅有 memory.key 无库）时默认不自动开启
    if (
      fs.existsSync(path.join(memDir, ".import-reset.json")) ||
      fs.existsSync(path.join(abs, "flowship-data.json")) ||
      fs.existsSync(path.join(memDir, "memory.key"))
    ) {
      return false;
    }
    // V2 新安装默认开启：首次对话无需访问设置页即可自动建库并启用
    return true;
  } catch {
    return false;
  }
}

/** 同步判断当前数据目录是否已初始化过记忆库（即使当前已关闭记忆，仍用于校验旧会话 needs_rebuild） */
export function hasMemoryDbSync(explicitDataRoot?: string): boolean {
  const abs = path.resolve(explicitDataRoot ?? dataRoot());
  const slot = getStoreRegistry().get(abs);
  if (slot && slot.worker && !slot.closed) return true;
  try {
    return fs.existsSync(path.join(abs, "memory", "memory.sqlite"));
  } catch {
    return false;
  }
}

/** 同步封锁某个任务或事件（在控制写操作进入 DB 前立即生效） */
export function syncBlockInProcess(
  action:
    | { kind: "policy_bump" }
    | { kind: "task_exclude"; taskId: string }
    | { kind: "task_epoch_bump"; taskId: string }
    | { kind: "event_suppress"; taskId: string; eventId: string }
    | { kind: "invalidate_instance"; taskId: string; instanceKey?: string }
    | { kind: "hard_block" },
  explicitDataRoot?: string,
): void {
  const slot = getSlot(explicitDataRoot);
  const snap = slot.snapshot;
  const clearFreshForTask = (tid: string) => {
    const prefix = `${tid}:`;
    for (const k of snap.freshlyReservedInstances) {
      if (k.startsWith(prefix)) snap.freshlyReservedInstances.delete(k);
    }
  };
  if (action.kind === "policy_bump") {
    snap.policyEpoch++;
  } else if (action.kind === "task_exclude") {
    snap.excludedTaskIds.add(action.taskId);
    snap.invalidatedTaskAllInstances.add(action.taskId);
    clearFreshForTask(action.taskId);
    snap.taskSourceEpochs.set(action.taskId, (snap.taskSourceEpochs.get(action.taskId) ?? 1) + 1);
  } else if (action.kind === "task_epoch_bump") {
    snap.taskSourceEpochs.set(action.taskId, (snap.taskSourceEpochs.get(action.taskId) ?? 1) + 1);
    snap.invalidatedTaskAllInstances.add(action.taskId);
    clearFreshForTask(action.taskId);
  } else if (action.kind === "event_suppress") {
    snap.suppressedEventKeys.add(`${action.taskId}:${action.eventId}`);
  } else if (action.kind === "invalidate_instance") {
    if (action.instanceKey) {
      const instId = `${action.taskId}:${action.instanceKey}`;
      snap.invalidatedInstances.add(instId);
      snap.freshlyReservedInstances.delete(instId);
    } else {
      snap.invalidatedTaskAllInstances.add(action.taskId);
      clearFreshForTask(action.taskId);
    }
  } else if (action.kind === "hard_block") {
    snap.hardBlockedInProcess = true;
    snap.enabled = false;
    snap.freshlyReservedInstances.clear();
  }
}

/** 清理单个测试或服务关闭时的 Worker 实例 */
export async function closeMemoryStore(explicitDataRoot?: string): Promise<void> {
  const abs = path.resolve(explicitDataRoot ?? dataRoot());
  const reg = getStoreRegistry();
  const slot = reg.get(abs);
  if (!slot) return;
  slot.closed = true;
  if (slot.worker) {
    try {
      await callWorker("close", {}, { timeoutMs: 2000, dataRoot: abs });
    } catch {
      // ignore
    }
    try {
      await slot.worker.terminate();
    } catch {
      // ignore
    }
    slot.worker = null;
  }
  reg.delete(abs);
}

/** 统一 Store API */
export const memoryStore = {
  async health(opts?: { dataRoot?: string; timeoutMs?: number }): Promise<WorkerHealthInfo> {
    const info = await callWorker<WorkerHealthInfo>("health", {}, opts);
    const slot = getSlot(opts?.dataRoot);
    slot.lastHealth = info;
    return info;
  },

  async computeDigest(
    purpose: string,
    payload: string,
    opts?: { dataRoot?: string },
  ): Promise<string> {
    const res = await callWorker<{ digest: string }>("computeDigest", { purpose, payload }, opts);
    return res.digest;
  },

  async getPolicy(opts?: { dataRoot?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<MemoryPolicy> {
    const policy = await callWorker<MemoryPolicy>("getPolicy", {}, opts);
    syncPolicyToSnapshot(getSlot(opts?.dataRoot), policy);
    return policy;
  },

  async updatePolicy(
    params: {
      expectedEpoch?: number;
      patch: Partial<MemoryPolicy> & { resetToAuto?: boolean };
      nowMs?: number;
    },
    opts?: { dataRoot?: string },
  ): Promise<{ policy: MemoryPolicy; affectedSessions: number }> {
    const res = await callWorker<{ policy: MemoryPolicy; affectedSessions: number }>(
      "updatePolicy",
      params,
      opts,
    );
    syncPolicyToSnapshot(getSlot(opts?.dataRoot), res.policy);
    return res;
  },

  async ensureScope(
    params: { kind: MemoryScopeKind; locator: string; displayName?: string },
    opts?: { dataRoot?: string },
  ): Promise<MemoryScopeRecord> {
    return callWorker<MemoryScopeRecord>("ensureScope", params, opts);
  },

  async listScopes(opts?: { dataRoot?: string }): Promise<
    Array<{
      id: string;
      kind: MemoryScopeKind;
      locator: string;
      displayName: string;
      savedCount: number;
      evidenceCount: number;
    }>
  > {
    return callWorker("listScopes", {}, opts);
  },

  async getTaskPolicy(
    taskId: string,
    opts?: { dataRoot?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<TaskMemoryPolicy | null> {
    const tp = await callWorker<TaskMemoryPolicy | null>("getTaskPolicy", { taskId }, opts);
    if (tp) {
      const snap = getSlot(opts?.dataRoot).snapshot;
      snap.taskSourceEpochs.set(taskId, tp.sourceEpoch);
      if (tp.isExcluded || tp.isTemporary) snap.excludedTaskIds.add(taskId);
      else snap.excludedTaskIds.delete(taskId);
    }
    return tp;
  },

  async upsertTaskPolicy(
    taskId: string,
    patch: Partial<TaskMemoryPolicy> & { bumpSourceEpoch?: boolean },
    opts?: { dataRoot?: string },
  ): Promise<TaskMemoryPolicy> {
    if (patch.isExcluded || patch.isTemporary) {
      syncBlockInProcess({ kind: "task_exclude", taskId }, opts?.dataRoot);
    }
    const tp = await callWorker<TaskMemoryPolicy>("upsertTaskPolicy", { taskId, patch }, opts);
    const snap = getSlot(opts?.dataRoot).snapshot;
    snap.taskSourceEpochs.set(taskId, tp.sourceEpoch);
    if (tp.isExcluded || tp.isTemporary) {
      snap.excludedTaskIds.add(taskId);
    } else {
      snap.excludedTaskIds.delete(taskId);
      // 仅当显式将窗口从排除/临时切回正常时才解除全实例封锁，并登记兜底校验确保旧污染实例在空计划轮次也被拦截
      if (patch.isExcluded === false || patch.isTemporary === false) {
        if (snap.invalidatedTaskAllInstances.delete(taskId)) {
          snap.tasksWithPendingExposureCheck.add(taskId);
        }
      }
    }
    return tp;
  },

  async listExcludedTasks(opts?: { dataRoot?: string }): Promise<TaskMemoryPolicy[]> {
    return callWorker("listExcludedTasks", {}, opts);
  },

  async getScanState(taskId: string, opts?: { dataRoot?: string }): Promise<Record<string, unknown> | null> {
    return callWorker("getScanState", { taskId }, opts);
  },

  async listScanStates(opts?: { dataRoot?: string }): Promise<Array<Record<string, unknown>>> {
    return callWorker("listScanStates", {}, opts);
  },

  async upsertEvidenceBatch(
    params: {
      taskId: string;
      scopeId: string;
      generation: number;
      isLegacy: boolean;
      expectedSourceEpoch?: number;
      items: Array<{
        eventId: string;
        part: number;
        role: "user" | "assistant";
        ts: number;
        byteStart: number;
        byteEnd: number;
        sanitizedText: string;
        terms: string;
        isLegacy?: boolean;
        vector?: Float32Array | number[];
        vectorModelId?: string;
        vectorRevision?: string;
      }>;
      scanState?: Record<string, unknown>;
    },
    opts?: { dataRoot?: string },
  ): Promise<{ committed: boolean; inserted?: number; reason?: string }> {
    return callWorker("upsertEvidenceBatch", params, opts);
  },

  async publishTaskGeneration(
    params: { taskId: string; generation: number; expectedSourceEpoch?: number; scanState: Record<string, unknown> },
    opts?: { dataRoot?: string },
  ): Promise<{ published: boolean; reason?: string }> {
    return callWorker("publishTaskGeneration", params, opts);
  },

  async dropTaskGeneration(
    params: { taskId: string; generation?: number; status?: string; errorCode?: string },
    opts?: { dataRoot?: string },
  ): Promise<{ ok: boolean }> {
    return callWorker("dropTaskGeneration", params, opts);
  },

  async invalidateTaskEvidence(
    params: { taskId: string; reason: string; removeSavedSources?: boolean },
    opts?: { dataRoot?: string },
  ): Promise<{ ok: boolean; affectedTaskIds?: string[] }> {
    syncBlockInProcess({ kind: "task_epoch_bump", taskId: params.taskId }, opts?.dataRoot);
    const res = await callWorker<{ ok: boolean; affectedTaskIds?: string[] }>(
      "invalidateTaskEvidence",
      params,
      opts,
    );
    const snap = getSlot(opts?.dataRoot).snapshot;
    for (const tid of res.affectedTaskIds ?? []) {
      snap.invalidatedTaskAllInstances.add(tid);
      snap.tasksWithPendingExposureCheck.add(tid);
      const prefix = `${tid}:`;
      for (const k of snap.freshlyReservedInstances) {
        if (k.startsWith(prefix)) snap.freshlyReservedInstances.delete(k);
      }
    }
    return res;
  },

  async invalidateTruncatedEvents(
    params: { taskId: string; truncatedEventIds: string[]; reason?: string },
    opts?: { dataRoot?: string },
  ): Promise<{ ok: boolean; deletedSaved: number; affectedTaskIds: string[] }> {
    syncBlockInProcess({ kind: "task_epoch_bump", taskId: params.taskId }, opts?.dataRoot);
    const res = await callWorker<{ ok: boolean; deletedSaved: number; affectedTaskIds: string[] }>(
      "invalidateTruncatedEvents",
      params,
      opts,
    );
    const snap = getSlot(opts?.dataRoot).snapshot;
    for (const tid of res.affectedTaskIds ?? []) {
      snap.invalidatedTaskAllInstances.add(tid);
      snap.tasksWithPendingExposureCheck.add(tid);
      const prefix = `${tid}:`;
      for (const k of snap.freshlyReservedInstances) {
        if (k.startsWith(prefix)) snap.freshlyReservedInstances.delete(k);
      }
    }
    return res;
  },

  async searchEvidenceFts(
    params: {
      matchQuery: string;
      scopeId: string;
      excludeTaskId?: string;
      afterTs?: number;
      beforeTs?: number;
      limit?: number;
    },
    opts?: { dataRoot?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<EvidenceRow[]> {
    return callWorker<EvidenceRow[]>("searchEvidenceFts", params, opts);
  },

  async searchEvidenceVec(
    params: {
      queryVec: number[] | Float32Array;
      modelId: string;
      modelRevision: string;
      scopeId: string;
      excludeTaskId?: string;
      afterTs?: number;
      beforeTs?: number;
      limit?: number;
    },
    opts?: { dataRoot?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<EvidenceRow[]> {
    const vec = params.queryVec instanceof Float32Array ? params.queryVec : new Float32Array(params.queryVec);
    return callWorker<EvidenceRow[]>(
      "searchEvidenceVec",
      { ...params, queryVec: vec },
      opts,
    );
  },

  async getRecentEvidence(
    params: {
      scopeId: string;
      excludeTaskId?: string;
      afterTs?: number;
      beforeTs?: number;
      limit?: number;
    },
    opts?: { dataRoot?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<EvidenceRow[]> {
    return callWorker<EvidenceRow[]>("getRecentEvidence", params, opts);
  },

  async getDocumentFrequencies(
    params: { scopeId: string; terms: string[] },
    opts?: { dataRoot?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ totalDocs: number; df: Record<string, number> }> {
    return callWorker("getDocumentFrequencies", params, opts);
  },

  async createSaved(
    params: {
      requestId?: string;
      scopeId: string;
      slot?: string | null;
      kind: "preference" | "fact" | "decision" | "convention";
      body: string;
      state?: "pending" | "active";
      origin: "manual" | "explicit" | "suggested";
      effectiveAt?: number;
      sources?: Array<{ taskId: string; eventId: string; sourceDigest?: string }>;
    },
    opts?: { dataRoot?: string },
  ): Promise<{
    committed: boolean;
    merged?: boolean;
    reason?: string;
    item?: SavedMemoryItem;
    affectedTaskIds?: string[];
  }> {
    const res = await callWorker<{
      committed: boolean;
      merged?: boolean;
      reason?: string;
      item?: SavedMemoryItem;
      affectedTaskIds?: string[];
    }>("createSaved", params, opts);
    if (res.affectedTaskIds && res.affectedTaskIds.length > 0) {
      const snap = getSlot(opts?.dataRoot).snapshot;
      for (const tid of res.affectedTaskIds) {
        snap.invalidatedTaskAllInstances.add(tid);
        snap.tasksWithPendingExposureCheck.add(tid);
        const prefix = `${tid}:`;
        for (const k of snap.freshlyReservedInstances) {
          if (k.startsWith(prefix)) snap.freshlyReservedInstances.delete(k);
        }
      }
    }
    return res;
  },

  async updateSaved(
    params: {
      id: string;
      requestId?: string;
      expectedRevision?: number;
      body?: string;
      kind?: "preference" | "fact" | "decision" | "convention";
      slot?: string | null;
      scopeId?: string;
    },
    opts?: { dataRoot?: string },
  ): Promise<{ committed: boolean; item: SavedMemoryItem; affectedTaskIds?: string[] }> {
    const res = await callWorker<{ committed: boolean; item: SavedMemoryItem; affectedTaskIds?: string[] }>(
      "updateSaved",
      params,
      opts,
    );
    if (res.affectedTaskIds && res.affectedTaskIds.length > 0) {
      const snap = getSlot(opts?.dataRoot).snapshot;
      for (const tid of res.affectedTaskIds) {
        snap.invalidatedTaskAllInstances.add(tid);
        snap.tasksWithPendingExposureCheck.add(tid);
        const prefix = `${tid}:`;
        for (const k of snap.freshlyReservedInstances) {
          if (k.startsWith(prefix)) snap.freshlyReservedInstances.delete(k);
        }
      }
    }
    return res;
  },

  async decideSaved(
    params: {
      id: string;
      requestId?: string;
      expectedRevision?: number;
      decision: "accept" | "dismiss";
      body?: string;
    },
    opts?: { dataRoot?: string },
  ): Promise<{ committed: boolean; item: SavedMemoryItem; affectedTaskIds?: string[] }> {
    const res = await callWorker<{
      committed: boolean;
      item: SavedMemoryItem;
      affectedTaskIds?: string[];
    }>("decideSaved", params, opts);
    if (res.affectedTaskIds && res.affectedTaskIds.length > 0) {
      const snap = getSlot(opts?.dataRoot).snapshot;
      for (const tid of res.affectedTaskIds) {
        snap.invalidatedTaskAllInstances.add(tid);
        snap.tasksWithPendingExposureCheck.add(tid);
        const prefix = `${tid}:`;
        for (const k of snap.freshlyReservedInstances) {
          if (k.startsWith(prefix)) snap.freshlyReservedInstances.delete(k);
        }
      }
    }
    return res;
  },

  async getSavedById(
    id: string,
    opts?: { dataRoot?: string },
  ): Promise<SavedMemoryItem | null> {
    return callWorker("getSavedById", { id }, opts);
  },

  async listSaved(
    params: { scopeId?: string; state?: string; kind?: string; query?: string; limit?: number; offset?: number },
    opts?: { dataRoot?: string },
  ): Promise<{ items: SavedMemoryItem[]; total: number }> {
    return callWorker("listSaved", params, opts);
  },

  async getActiveSavedForScopes(
    params: { scopeIds: string[]; asOfTs?: number | null },
    opts?: { dataRoot?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<SavedMemoryItem[]> {
    return callWorker("getActiveSavedForScopes", params, opts);
  },

  async previewForget(
    target: ForgetTarget,
    opts?: { dataRoot?: string },
  ): Promise<ForgetPreviewResult> {
    return callWorker("previewForget", { target }, opts);
  },

  async commitForget(
    params: { confirmToken: string; requestId?: string; nowMs?: number },
    opts?: { dataRoot?: string },
  ): Promise<{
    committed: boolean;
    deletedSaved: number;
    deletedEvidence: number;
    affectedTaskIds: string[];
    policyEpoch: number;
    enabled: boolean;
  }> {
    try {
      const res = await callWorker<{
        committed: boolean;
        deletedSaved: number;
        deletedEvidence: number;
        affectedTaskIds: string[];
        policyEpoch: number;
        enabled: boolean;
      }>("commitForget", params, opts);
      const snap = getSlot(opts?.dataRoot).snapshot;
      snap.policyEpoch = res.policyEpoch;
      snap.enabled = res.enabled;
      for (const tid of res.affectedTaskIds) {
        snap.invalidatedTaskAllInstances.add(tid);
        snap.tasksWithPendingExposureCheck.add(tid);
        const prefix = `${tid}:`;
        for (const k of snap.freshlyReservedInstances) {
          if (k.startsWith(prefix)) snap.freshlyReservedInstances.delete(k);
        }
      }
      return res;
    } catch (err) {
      // 仅对不可恢复的存储损坏/版本不兼容/磁盘满触发进程内 hard_block，瞬时超时或 worker 重启不永久锁死进程
      const code = err instanceof MemoryApiError ? err.code : "";
      if (code === "corrupted" || code === "schema_incompatible" || code === "disk_full") {
        syncBlockInProcess({ kind: "hard_block" }, opts?.dataRoot);
      }
      throw err;
    }
  },

  async isSuppressed(
    kind: "task" | "event" | "slot" | "text",
    rawKey: string,
    opts?: { dataRoot?: string },
  ): Promise<{ suppressed: boolean; throughTs: number | null }> {
    return callWorker("isSuppressed", { kind, rawKey }, opts);
  },

  async reserveExposure(
    params: {
      taskId: string;
      instanceKey: string;
      recipientKey: string;
      audience?: string;
      policyEpoch: number;
      agentAnchor?: string;
    },
    opts?: { dataRoot?: string; timeoutMs?: number },
  ): Promise<{ ok: boolean; needsRebuild?: boolean }> {
    const res = await callWorker<{ ok: boolean; needsRebuild?: boolean }>("reserveExposure", params, opts);
    const snap = getSlot(opts?.dataRoot).snapshot;
    const instId = `${params.taskId}:${params.instanceKey}`;
    if (res.needsRebuild) {
      snap.invalidatedInstances.add(instId);
      snap.freshlyReservedInstances.delete(instId);
    } else {
      snap.invalidatedInstances.delete(instId);
      snap.freshlyReservedInstances.add(instId);
    }
    return res;
  },

  async bindExposureAgentId(
    params: { taskId: string; instanceKey: string; agentId: string },
    opts?: { dataRoot?: string },
  ): Promise<{ ok: boolean }> {
    return callWorker("bindExposureAgentId", params, opts);
  },

  async getExposure(
    params: { taskId: string; instanceKey?: string; agentAnchor?: string },
    opts?: { dataRoot?: string; timeoutMs?: number },
  ): Promise<Record<string, unknown> | null> {
    return callWorker("getExposure", params, opts);
  },

  async markExposureNeedsRebuild(
    params: { taskId?: string; instanceKey?: string },
    opts?: { dataRoot?: string },
  ): Promise<{ ok: boolean }> {
    if (params.taskId) {
      syncBlockInProcess(
        { kind: "invalidate_instance", taskId: params.taskId, instanceKey: params.instanceKey },
        opts?.dataRoot,
      );
    }
    return callWorker("markExposureNeedsRebuild", params, opts);
  },

  async recordDeliveryRefs(
    params: {
      turnId: string;
      taskId: string;
      instanceKey?: string;
      refs: Array<{
        refId: string;
        sourceKey: string;
        sourceType: "saved" | "evidence";
        sourceTaskId?: string;
        sourceEventId?: string;
        savedId?: string;
        role: "user" | "assistant" | "saved";
        scopeLabel: string;
        at: number;
        revision: string;
      }>;
    },
    opts?: { dataRoot?: string },
  ): Promise<{ ok: boolean }> {
    return callWorker("recordDeliveryRefs", params, opts);
  },

  async getDeliveryRefsByTurn(
    turnId: string,
    opts?: { dataRoot?: string },
  ): Promise<MemoryDeliveryRef[]> {
    return callWorker("getDeliveryRefsByTurn", { turnId }, opts);
  },

  async getRecentDeliveryRefsForTask(
    taskId: string,
    limit = 10,
    opts?: { dataRoot?: string },
  ): Promise<MemoryDeliveryRef[]> {
    return callWorker("getRecentDeliveryRefsForTask", { taskId, limit }, opts);
  },

  async recordWeakSignal(
    params: {
      scopeId: string;
      slot: string;
      valueKey: string;
      body: string;
      kind: "preference" | "fact" | "decision" | "convention";
      taskId: string;
      eventId: string;
      nowMs?: number;
    },
    opts?: { dataRoot?: string },
  ): Promise<{
    promoted: boolean;
    merged?: boolean;
    conflicted?: boolean;
    count?: number;
    reason?: string;
    affectedTaskIds?: string[];
    item?: SavedMemoryItem;
  }> {
    const res = await callWorker<{
      promoted: boolean;
      merged?: boolean;
      conflicted?: boolean;
      count?: number;
      reason?: string;
      affectedTaskIds?: string[];
      item?: SavedMemoryItem;
    }>("recordWeakSignal", params, opts);
    if (res.affectedTaskIds && res.affectedTaskIds.length > 0) {
      const snap = getSlot(opts?.dataRoot).snapshot;
      for (const tid of res.affectedTaskIds) {
        snap.invalidatedTaskAllInstances.add(tid);
        snap.tasksWithPendingExposureCheck.add(tid);
        const prefix = `${tid}:`;
        for (const k of snap.freshlyReservedInstances) {
          if (k.startsWith(prefix)) snap.freshlyReservedInstances.delete(k);
        }
      }
    }
    return res;
  },

  async enqueueCleanupJob(
    params: { jobType: string; cursor: Record<string, unknown> },
    opts?: { dataRoot?: string },
  ): Promise<{ jobId: string }> {
    return callWorker("enqueueCleanupJob", params, opts);
  },

  async listPendingCleanupJobs(opts?: { dataRoot?: string }): Promise<
    Array<{
      jobId: string;
      jobType: string;
      cursor: Record<string, unknown>;
      status: string;
      attempts: number;
      lastError?: string;
    }>
  > {
    return callWorker("listPendingCleanupJobs", {}, opts);
  },

  async completeCleanupJob(jobId: string, opts?: { dataRoot?: string }): Promise<{ ok: boolean }> {
    return callWorker("completeCleanupJob", { jobId }, opts);
  },

  async failCleanupJob(jobId: string, error: string, opts?: { dataRoot?: string }): Promise<{ ok: boolean }> {
    return callWorker("failCleanupJob", { jobId, error }, opts);
  },

  async rebuildDerivedIndex(opts?: { dataRoot?: string }): Promise<{ ok: boolean }> {
    return callWorker("rebuildDerivedIndex", {}, opts);
  },

  async upsertTopicSummary(
    params: {
      id: string;
      scopeId: string;
      taskId: string;
      topic: string;
      summary: Record<string, unknown>;
      sourceRefs: string[];
    },
    opts?: { dataRoot?: string },
  ): Promise<{ ok: boolean }> {
    return callWorker("upsertTopicSummary", params, opts);
  },

  async getTopicSummaries(
    params: { scopeId: string; limit?: number },
    opts?: { dataRoot?: string },
  ): Promise<
    Array<{
      id: string;
      scopeId: string;
      taskId: string;
      topic: string;
      summary: Record<string, unknown>;
      sourceRefs: string[];
      lastVerifiedAt: number;
    }>
  > {
    return callWorker("getTopicSummaries", params, opts);
  },

  async getStatusCounts(opts?: { dataRoot?: string }): Promise<{
    savedActive: number;
    savedPending: number;
    indexedTasks: number;
    excludedTasks: number;
    evidenceChunks: number;
    semanticVectors: number;
  }> {
    return callWorker("getStatusCounts", {}, opts);
  },

  async exportLogicalSnapshot(
    params: { includeSavedBodies: boolean; taskIds?: string[] },
    opts?: { dataRoot?: string },
  ): Promise<Record<string, unknown>> {
    return callWorker("exportLogicalSnapshot", params, opts);
  },

  async importLogicalSnapshot(
    snapshot: Record<string, unknown>,
    opts?: { dataRoot?: string },
  ): Promise<{ ok: boolean }> {
    return callWorker("importLogicalSnapshot", { snapshot }, opts);
  },
};
