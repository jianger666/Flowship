"use client";

/**
 * 公共 hook：文件 / 目录路径附件（v1.1.x 抽、chat 输入岛 + task「跟 AI 说」条共用）
 *
 * 跟 use-image-attach 平行的一套：原生 picker（pickNativePaths）选绝对路径、
 * 去重 + 上限截断（带 toast、两个调用方行为统一）、发送后 reset。
 * 路径本身就是字符串、不上传内容——server 侧 stat 校验后拼 [ATTACHED_PATHS] 给 agent read。
 *
 * 另：粘贴超长文本走 addPastedText（POST paste-text → absPath → addAbsPath），
 * 与 picker 共用同一 paths 列表 / pill 展示。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  beginAttachmentSubmitBatch,
  bumpAttachmentOfflineMergeSeq,
  getActivePathAttachHost,
  getAttachmentBatchId,
  getAttachmentMinValidBatch,
  getAttachmentOfflineMergeSeq,
  getPendingAttachmentCount,
  getPendingAttachmentPromises,
  hasPendingAttachmentTasks,
  raiseAttachmentMinValidBatch,
  registerActivePathAttachHost,
  registerPendingAttachmentTask,
  resetAttachmentBatch,
  subscribePendingAttachmentCount,
} from "@/lib/attachment-draft-sync";
import { pickNativePaths } from "@/lib/native-picker";
import {
  loadAttachmentSnapshot,
  updateAttachmentSnapshot,
  type DraftScope,
} from "@/lib/view-memory";

// 单次最多附几条路径（跟 chat-reply / question 路由的上限对齐）
/** 路径附件上限（导出给失败恢复合并用：恢复项与新附的合并后同样要守这个上限） */
export const MAX_PATHS = 10;

// 读快照恢复路径列表；无快照 / 无 persist 返回空（跟以前行为一致）
const restorePaths = (
  persist: { scope: DraftScope; id: string } | null,
): string[] => {
  if (!persist) return [];
  return (
    loadAttachmentSnapshot(persist.scope, persist.id)?.paths ?? []
  );
};

// 快照写穿：只换 paths、images 原样保留（走原子更新，跟 images 侧互不覆盖）
const persistPaths = (
  persist: { scope: DraftScope; id: string } | null,
  paths: string[],
): void => {
  if (!persist) return;
  updateAttachmentSnapshot(persist.scope, persist.id, (prev) => ({
    images: prev?.images ?? [],
    paths,
  }));
};

// 离屏/卸载后原子合并路径到附件快照（无活跃宿主时走这里，不覆盖快照里已有的路径和图片；
// 离屏不做静默截断，保留所有去重项，由下次提交前 validateAttachmentLimits 统一拦截提示，#6）
const mergePathsOffline = (
  scope: DraftScope,
  id: string,
  incoming: string[],
): void => {
  const cleaned = incoming.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length === 0) return;
  let addedCount = 0;
  updateAttachmentSnapshot(scope, id, (prev) => {
    const prevPaths = prev?.paths ?? [];
    const set = new Set(prevPaths);
    for (const p of cleaned) set.add(p);
    const merged = Array.from(set);
    addedCount = merged.length - prevPaths.length;
    return {
      images: prev?.images ?? [],
      paths: merged,
    };
  });
  if (addedCount > 0) bumpAttachmentOfflineMergeSeq(scope, id);
};

export interface UsePathAttachReturn {
  /** 待发送的绝对路径列表 */
  paths: string[];
  /** 原生 picker 调用中（防双击连开系统对话框、被点的按钮转 spinner） */
  picking: false | "file" | "folder";
  /** 打开原生 picker 选文件 / 目录、选完合并进列表 */
  pickPaths: (mode: "file" | "folder") => Promise<void>;
  removePath: (p: string) => void;
  /**
   * 追加一条已落盘的绝对路径（粘贴超长文本 API 返回的 absPath）。
   * 去重 + 上限；已满 / 重复时 toast 并返回 false。
   */
  addAbsPath: (p: string, batchId?: number) => boolean;
  /**
   * 粘贴超长文本：POST /api/tasks/:id/paste-text → 成功则 push absPath。
   * 返 true = 已转附件（或当前草稿已切换/已发送，无需回填原文）；false = 失败（调用方应把原文插回编辑器，别丢内容）。
   */
  addPastedText: (taskId: string, content: string) => Promise<boolean>;
  /** 正在异步转附件的粘贴长文本数量 */
  pendingCount: number;
  /** 同步冻结当前提交批次并返回冻结批次号，后续新粘贴的长文本自动归入下一批次（#6） */
  beginSubmitBatch: () => number;
  /** 同步检查是否存在在途长文本转附件任务（可按 maxBatchId 只看本次提交批次） */
  hasPending: (maxBatchId?: number) => boolean;
  /** 等待调用时刻已在途的长文本转附件完成（可按 maxBatchId 只等本次提交批次）；若有任一项失败返回 false */
  waitForPending: (maxBatchId?: number) => Promise<boolean>;
  /** 读取同步最新的路径列表（传 maxBatchId 时仅返回该批次及更早的路径） */
  getLatestPaths: (maxBatchId?: number) => string[];
  /** 统计当前（或指定批次及更早）去重后的路径条数，用于跨批次重试前校验上限（#6） */
  getUniqueCount: (maxBatchId?: number) => number;
  /** 发送成功 / 切上下文时清空（传 maxBatchId / consumedPaths 时仅清已发送的路径，保留下一批或未发出的超限路径；restore() 传 skipPersist 只清 UI 不碰快照） */
  reset: (opts?: {
    skipPersist?: boolean;
    maxBatchId?: number;
    consumedPaths?: ReadonlySet<string>;
  }) => void;
  /** 整单替换（切任务回来时从快照恢复用；默认同步写穿快照，restore() 传 skipPersist 做 0 写恢复） */
  replaceAll: (paths: string[], opts?: { skipPersist?: boolean }) => void;
}

export interface UsePathAttachOptions {
  /**
   * 路径快照持久化（切页/切任务不丢）。不传 = 不持久化——
   * 弹窗 / 答题卡这类「关掉就该没了」的输入不该留快照。
   */
  persist?: { scope: DraftScope; id: string } | null;
}

export const usePathAttach = (
  options?: UsePathAttachOptions,
): UsePathAttachReturn => {
  const persist = options?.persist ?? null;
  // 当前快照 key 的同步镜像：pickPaths / addPastedText 跨 await 后回来可能已切任务——
  // 跟 use-image-attach 同套路：用「key 没变且实例仍挂载」守 setState，卸载后迟到回调路由给新活跃宿主
  const persistRef = useRef(persist);
  persistRef.current = persist;
  const persistKey = persist ? `${persist.scope}:${persist.id}` : "";
  const persistKeyRef = useRef(persistKey);
  // 同实例 A→B→A 切回时递增，避免旧 A 请求误判为当前同实例同批次并被 B 的 reset 误杀（#6）
  const persistGenRef = useRef(0);
  const offlineSeqRef = useRef(
    persist ? getAttachmentOfflineMergeSeq(persist.scope, persist.id) : 0,
  );
  if (persistKeyRef.current !== persistKey) {
    persistKeyRef.current = persistKey;
    persistGenRef.current += 1;
    offlineSeqRef.current = persist
      ? getAttachmentOfflineMergeSeq(persist.scope, persist.id)
      : 0;
  }
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // 待发送的文件 / 目录绝对路径列表（原生 picker 选的 / 粘贴文本落盘的）；
  // 有 persist 时初值从快照恢复（切页/切任务回来路径还在）
  const [paths, setPaths] = useState<string[]>(() =>
    restorePaths(persist),
  );
  // paths 的同步镜像：pickPaths / addPastedText 是 async 回调、闭包里的 paths 可能陈旧——合并前读 ref；
  // 也让 toast 副作用留在事件回调里、不进 setState updater（updater 必须纯、StrictMode 双调会弹两次）
  const pathsRef = useRef<string[]>([]);
  pathsRef.current = paths;
  // 非持久化实例（弹窗等）的本地批次状态；有 persist 时统一走 attachment-draft-sync 的按 (scope, id, "path") 共享状态（#6）
  const localBatchIdRef = useRef(0);
  const localMinValidBatchRef = useRef(0);
  const localPendingTasksRef = useRef(
    new Set<{ batchId: number; promise: Promise<boolean> }>(),
  );
  // 记录每条路径归属的批次集合（支持同一路径跨批次重复附加而不互相覆盖或漏发，#6）
  const pathBatchMapRef = useRef<Map<string, Set<number>>>(new Map());
  const pathBatchInitRef = useRef(false);
  if (!pathBatchInitRef.current) {
    pathBatchInitRef.current = true;
    const initBatch = persist ? getAttachmentBatchId(persist.scope, persist.id, "path") : 0;
    for (const p of paths) {
      pathBatchMapRef.current.set(p, new Set([initBatch]));
    }
  }
  const [pendingCount, setPendingCount] = useState(() =>
    persist ? getPendingAttachmentCount(persist.scope, persist.id, "path") : 0,
  );
  // picker 飞行中标记（存 mode 让被点的那颗按钮转 spinner——mac osascript 有 ~1s 冷启动）
  const [picking, setPicking] = useState<false | "file" | "folder">(false);

  const getCurrentBatchId = useCallback((): number => {
    const p = persistRef.current;
    return p ? getAttachmentBatchId(p.scope, p.id, "path") : localBatchIdRef.current;
  }, []);

  // 订阅同草稿位跨实例在途路径任务计数（切走重挂后新实例立刻感知旧实例未完成的长文本转附件）
  useEffect(() => {
    const scope = persist?.scope;
    const id = persist?.id;
    if (!scope || !id) {
      setPendingCount(localPendingTasksRef.current.size);
      return;
    }
    setPendingCount(getPendingAttachmentCount(scope, id, "path"));
    return subscribePendingAttachmentCount(scope, id, "path", (count) => {
      if (mountedRef.current) setPendingCount(count);
    });
  }, [persist?.scope, persist?.id]);

  const beginSubmitBatch = useCallback((): number => {
    const p = persistRef.current;
    if (p) return beginAttachmentSubmitBatch(p.scope, p.id, "path");
    const frozenBatch = localBatchIdRef.current;
    localBatchIdRef.current += 1;
    return frozenBatch;
  }, []);

  const hasPending = useCallback((maxBatchId?: number) => {
    const p = persistRef.current;
    if (p) return hasPendingAttachmentTasks(p.scope, p.id, "path", maxBatchId);
    const minValid = localMinValidBatchRef.current;
    for (const entry of localPendingTasksRef.current) {
      if (entry.batchId < minValid) continue;
      if (maxBatchId === undefined || entry.batchId <= maxBatchId) return true;
    }
    return false;
  }, []);

  const waitForPending = useCallback(async (maxBatchId?: number): Promise<boolean> => {
    let allOk = true;
    const p = persistRef.current;
    const minValid = localMinValidBatchRef.current;
    const snapshot = p
      ? getPendingAttachmentPromises(p.scope, p.id, "path", maxBatchId)
      : [...localPendingTasksRef.current]
          .filter(
            (entry) =>
              entry.batchId >= minValid &&
              (maxBatchId === undefined || entry.batchId <= maxBatchId),
          )
          .map((entry) => entry.promise);
    if (snapshot.length > 0) {
      const results = await Promise.allSettled(snapshot);
      for (const r of results) {
        if (r.status === "rejected" || r.value === false) {
          allOk = false;
        }
      }
    }
    return allOk;
  }, []);

  const filterPathsByBatch = useCallback((maxBatchId?: number) => {
    if (maxBatchId === undefined) return pathsRef.current;
    return pathsRef.current.filter((p) => {
      const batches = pathBatchMapRef.current.get(p);
      if (!batches || batches.size === 0) return 0 <= maxBatchId;
      for (const b of batches) {
        if (b <= maxBatchId) return true;
      }
      return false;
    });
  }, []);

  const getUniqueCount = useCallback(
    (maxBatchId?: number) => filterPathsByBatch(maxBatchId).length,
    [filterPathsByBatch],
  );

  const getLatestPaths = useCallback(
    (maxBatchId?: number) => filterPathsByBatch(maxBatchId).slice(0, MAX_PATHS),
    [filterPathsByBatch],
  );

  // 统一落盘：setState 只在快照 key 没变（或无 key）时做，切任务后回来的迟到
  // 合并只写旧任务快照、不碰当前屏幕（防路径串任务，跟 use-image-attach 同套路）
  const applyPaths = useCallback(
    (next: string[], snapScope?: DraftScope, snapId?: string) => {
      const cur = persistRef.current;
      const stillCurrent =
        !snapScope ||
        !snapId ||
        (cur?.scope === snapScope && cur?.id === snapId);
      if (stillCurrent) {
        pathsRef.current = next;
        setPaths(next);
      }
      if (snapScope && snapId) {
        persistPaths({ scope: snapScope, id: snapId }, next);
      }
    },
    [],
  );

  // 调用时刻的合并基准：有 key 时以那份快照为准（切任务后 ref 可能已是新任务的）
  const mergeBase = useCallback(
    (snapScope?: DraftScope, snapId?: string): string[] => {
      if (snapScope && snapId) {
        return (
          loadAttachmentSnapshot(snapScope, snapId)?.paths ?? []
        );
      }
      return pathsRef.current;
    },
    [],
  );

  // 回调全部 useCallback（稳定引用）：调用方可安全放进 useEffect 依赖（如切 task 时 reset）
  const addAbsPath = useCallback(
    (p: string, batchId?: number): boolean => {
      const trimmed = p.trim();
      if (!trimmed) return false;
      const cap = persistRef.current;
      const effectiveBatch = batchId ?? getCurrentBatchId();
      const base = pathsRef.current;
      const peerCount = base.filter((x) => {
        const batches = pathBatchMapRef.current.get(x);
        return batches ? batches.has(effectiveBatch) : effectiveBatch === 0;
      }).length;
      if (base.includes(trimmed)) {
        const existingBatches =
          pathBatchMapRef.current.get(trimmed) ?? new Set<number>([0]);
        if (existingBatches.has(effectiveBatch)) {
          toast.info("路径已在附件列表");
          return false;
        }
        if (peerCount >= MAX_PATHS) {
          toast.warning(`路径数超上限 ${MAX_PATHS}、无法再附加`);
          return false;
        }
        // 跨批次重复附加同一路径：保留旧批次归属，同时登记到新批次（既不漏发旧批次，也不在旧批次 reset 时误删）
        existingBatches.add(effectiveBatch);
        pathBatchMapRef.current.set(trimmed, existingBatches);
        return true;
      }
      if (peerCount >= MAX_PATHS) {
        toast.warning(`路径数超上限 ${MAX_PATHS}、无法再附加`);
        return false;
      }
      pathBatchMapRef.current.set(trimmed, new Set([effectiveBatch]));
      applyPaths([...base, trimmed], cap?.scope, cap?.id);
      return true;
    },
    [applyPaths, getCurrentBatchId],
  );

  // 按目标批次计算已占名额与去重，供活跃宿主跨实例合并与同实例 pickPaths 共用：
  // 1) 下一条草稿（其他批次）的新路径不占用上一条消息的名额；
  // 2) 同一路径新增归属到目标批次时同样计入该批次限额；
  // 3) 已有超限草稿（如失败恢复的 11 条）绝不被静默截断（#6）
  const mergeBatchPaths = useCallback(
    (
      basePaths: string[],
      incoming: string[],
      targetBatch: number,
    ): { merged: string[]; ok: boolean } => {
      const cleaned: string[] = [];
      const seenIncoming = new Set<string>();
      let dup = 0;
      for (const raw of incoming) {
        const p = raw.trim();
        if (!p) continue;
        if (seenIncoming.has(p)) {
          dup++;
          continue;
        }
        seenIncoming.add(p);
        cleaned.push(p);
      }
      if (cleaned.length === 0) return { merged: basePaths, ok: true };

      const baseSet = new Set(basePaths);
      let peerCount = 0;
      for (const x of basePaths) {
        const batches = pathBatchMapRef.current.get(x);
        if (batches ? batches.has(targetBatch) : targetBatch === 0) {
          peerCount++;
        }
      }
      const initialRoom = Math.max(0, MAX_PATHS - peerCount);
      let remaining = initialRoom;
      let overflow = 0;
      const keptNew: string[] = [];

      for (const p of cleaned) {
        if (baseSet.has(p)) {
          const existingBatches =
            pathBatchMapRef.current.get(p) ?? new Set<number>([0]);
          if (existingBatches.has(targetBatch)) {
            dup++;
          } else if (remaining <= 0) {
            overflow++;
          } else {
            existingBatches.add(targetBatch);
            pathBatchMapRef.current.set(p, existingBatches);
            remaining--;
          }
        } else if (remaining <= 0) {
          overflow++;
        } else {
          keptNew.push(p);
          pathBatchMapRef.current.set(p, new Set([targetBatch]));
          remaining--;
        }
      }

      const merged = keptNew.length > 0 ? [...basePaths, ...keptNew] : basePaths;
      let ok = true;
      if (overflow > 0) {
        ok = false;
        toast.warning(
          initialRoom <= 0
            ? `路径数超上限 ${MAX_PATHS}、无法再附加`
            : `路径数超上限 ${MAX_PATHS}、已截断到前 ${MAX_PATHS} 条`,
        );
      } else if (dup > 0) {
        toast.info(`已忽略 ${dup} 条重复路径`);
      }
      return { merged, ok };
    },
    [],
  );

  // 注册当前持久化草稿位的活跃宿主：旧实例卸载后迟到的 paste-text / pickPaths 回调会路由到这里，
  // 与新实例的 live state 合并，避免旧实例用过期 pathsRef 覆盖新草稿（#6）
  useEffect(() => {
    const scope = persist?.scope;
    const id = persist?.id;
    if (!scope || !id) return;
    const unregister = registerActivePathAttachHost(scope, id, (incoming, capturedBatch) => {
      if (
        !mountedRef.current ||
        persistRef.current?.scope !== scope ||
        persistRef.current?.id !== id
      ) {
        return { handled: false, ok: true };
      }
      if (capturedBatch < getAttachmentMinValidBatch(scope, id, "path")) {
        return { handled: true, ok: true };
      }
      const { merged, ok } = mergeBatchPaths(pathsRef.current, incoming, capturedBatch);
      pathsRef.current = merged;
      setPaths(merged);
      persistPaths({ scope, id }, merged);
      return { handled: true, ok };
    });
    // 追平「useState 读快照 → effect 注册宿主」挂载窗口期间由旧实例离屏写入快照的迟到路径（不静默截断，#6）
    const latestOfflineSeq = getAttachmentOfflineMergeSeq(scope, id);
    if (latestOfflineSeq !== offlineSeqRef.current) {
      offlineSeqRef.current = latestOfflineSeq;
      const snap = loadAttachmentSnapshot(scope, id);
      if (snap && snap.paths.length > 0) {
        const set = new Set(pathsRef.current);
        const curBatch = getAttachmentBatchId(scope, id, "path");
        const newlyAdded: string[] = [];
        for (const p of snap.paths) {
          if (!set.has(p)) {
            set.add(p);
            newlyAdded.push(p);
          }
        }
        if (newlyAdded.length > 0) {
          const merged = Array.from(set);
          for (const p of newlyAdded) {
            pathBatchMapRef.current.set(p, new Set([curBatch]));
          }
          pathsRef.current = merged;
          setPaths(merged);
          persistPaths({ scope, id }, merged);
        }
      }
    }
    return unregister;
  }, [persist?.scope, persist?.id, mergeBatchPaths]);

  const addPastedText = useCallback(
    (taskId: string, content: string): Promise<boolean> => {
      if (!taskId || !content) return Promise.resolve(false);
      const capScope = persistRef.current?.scope;
      const capId = persistRef.current?.id;
      const hasSharedKey = !!capScope && !!capId;
      const capturedBatch = hasSharedKey
        ? getAttachmentBatchId(capScope, capId, "path")
        : localBatchIdRef.current;
      const capturedPersistGen = persistGenRef.current;
      const entry = { batchId: capturedBatch, promise: null as unknown as Promise<boolean> };
      let unregisterPending: (() => void) | null = null;
      const task = (async (): Promise<boolean> => {
        try {
          const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/paste-text`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ content }),
          });
          let data: { error?: string; absPath?: string; ok?: boolean } = {};
          try {
            data = (await res.json()) as typeof data;
          } catch {
            // body 非 JSON 时仍走下方统一失败文案
          }
          const sameKey =
            !hasSharedKey ||
            (persistRef.current?.scope === capScope &&
              persistRef.current?.id === capId);
          const isActiveSameInstance =
            mountedRef.current && sameKey && capturedPersistGen === persistGenRef.current;
          const minValid =
            hasSharedKey && capScope && capId
              ? getAttachmentMinValidBatch(capScope, capId, "path")
              : localMinValidBatchRef.current;
          if (isActiveSameInstance) {
            if (capturedBatch < minValid) {
              // 同实例内草稿已发送或已清空：丢弃迟到结果，返回 true 阻止把旧文本插回新草稿
              return true;
            }
            if (!res.ok || !data.absPath) {
              toast.error(
                `粘贴转附件失败：${data.error ?? `HTTP ${res.status}`}`,
              );
              return false;
            }
            return addAbsPath(data.absPath, capturedBatch);
          }
          // 已卸载或已切换任务：绝不用旧实例的 pathsRef 覆盖快照（#6）
          if (!hasSharedKey || !capScope || !capId) return true;
          if (capturedBatch < minValid) {
            return true;
          }
          if (!res.ok || !data.absPath) {
            toast.error(
              `粘贴转附件失败：${data.error ?? `HTTP ${res.status}`}`,
            );
            return false;
          }
          const activeHost = getActivePathAttachHost(capScope, capId);
          if (activeHost) {
            const handled = activeHost([data.absPath], capturedBatch);
            if (handled.handled) return handled.ok;
          }
          if (capturedBatch < getAttachmentMinValidBatch(capScope, capId, "path")) {
            return true;
          }
          mergePathsOffline(capScope, capId, [data.absPath]);
          return true;
        } catch (err) {
          const minValid =
            hasSharedKey && capScope && capId
              ? getAttachmentMinValidBatch(capScope, capId, "path")
              : localMinValidBatchRef.current;
          if (capturedBatch < minValid) return true;
          toast.error(
            `粘贴转附件失败：${err instanceof Error ? err.message : String(err)}`,
          );
          return false;
        }
      })().finally(() => {
        if (unregisterPending) {
          unregisterPending();
        } else {
          const deleted = localPendingTasksRef.current.delete(entry);
          if (deleted && mountedRef.current) {
            setPendingCount(localPendingTasksRef.current.size);
          }
        }
      });
      entry.promise = task;
      if (hasSharedKey && capScope && capId) {
        unregisterPending = registerPendingAttachmentTask(
          capScope,
          capId,
          "path",
          entry,
        );
      } else if (capturedBatch >= localMinValidBatchRef.current) {
        localPendingTasksRef.current.add(entry);
        if (mountedRef.current) {
          setPendingCount(localPendingTasksRef.current.size);
        }
      }
      return task;
    },
    [addAbsPath],
  );

  const pickPaths = useCallback(async (mode: "file" | "folder") => {
    setPicking(mode);
    // 调用时刻的 key 与共享批次号：原生 picker 有 ~1s 冷启动，回来时用户可能已切任务或已发送
    const cap = persistRef.current;
    const capturedBatch = cap
      ? getAttachmentBatchId(cap.scope, cap.id, "path")
      : localBatchIdRef.current;
    const capturedPersistGen = persistGenRef.current;
    try {
      const got = await pickNativePaths({
        mode,
        multiple: true,
        prompt:
          mode === "folder"
            ? "附加目录（agent 用 read 工具看）"
            : "附加文件（agent 用 read 工具看）",
      });
      if (!got || got.length === 0) return;
      const sameKey =
        !cap ||
        (persistRef.current?.scope === cap.scope &&
          persistRef.current?.id === cap.id);
      const minValid = cap
        ? getAttachmentMinValidBatch(cap.scope, cap.id, "path")
        : localMinValidBatchRef.current;
      if (mountedRef.current && sameKey && capturedPersistGen === persistGenRef.current) {
        if (capturedBatch < minValid) {
          return;
        }
        const { merged } = mergeBatchPaths(
          mergeBase(cap?.scope, cap?.id),
          got,
          capturedBatch,
        );
        applyPaths(merged, cap?.scope, cap?.id);
        return;
      }
      if (!cap) return;
      if (capturedBatch < minValid) {
        return;
      }
      const activeHost = getActivePathAttachHost(cap.scope, cap.id);
      if (activeHost) {
        const handled = activeHost(got, capturedBatch);
        if (handled.handled) return;
      }
      if (capturedBatch < getAttachmentMinValidBatch(cap.scope, cap.id, "path")) {
        return;
      }
      mergePathsOffline(cap.scope, cap.id, got);
    } finally {
      if (mountedRef.current) {
        setPicking(false);
      }
    }
  }, [applyPaths, mergeBase, mergeBatchPaths]);

  const removePath = useCallback(
    (p: string) => {
      // 同步 ref：之前只 setPaths 不动 ref，后续合并会基于过期 ref 把删掉的路径复活
      pathBatchMapRef.current.delete(p);
      const next = pathsRef.current.filter((x) => x !== p);
      const cap = persistRef.current;
      applyPaths(next, cap?.scope, cap?.id);
    },
    [applyPaths],
  );

  // 整单替换（切任务回来时从快照恢复用；默认同步写穿快照，restore() 传 skipPersist 做 0 写恢复）。
  // 调用方永远是“装回当前 key 的内容”，直接落 UI 即可（不需要 applyPaths 的 stillCurrent 分支）。
  const replaceAll = useCallback(
    (paths: string[], opts?: { skipPersist?: boolean }) => {
      const cap = persistRef.current;
      const curBatch = getCurrentBatchId();
      const next = [...paths];
      pathBatchMapRef.current.clear();
      for (const p of next) {
        pathBatchMapRef.current.set(p, new Set([curBatch]));
      }
      pathsRef.current = next;
      setPaths(next);
      if (!opts?.skipPersist && cap?.scope && cap?.id) {
        persistPaths({ scope: cap.scope, id: cap.id }, next);
      }
    },
    [getCurrentBatchId],
  );

  const reset = useCallback((opts?: {
    skipPersist?: boolean;
    maxBatchId?: number;
    consumedPaths?: ReadonlySet<string>;
  }) => {
    const p = persistRef.current;
    if (opts?.maxBatchId !== undefined) {
      const maxBatch = opts.maxBatchId;
      const consumed = opts.consumedPaths;
      if (!opts?.skipPersist && p) {
        raiseAttachmentMinValidBatch(p.scope, p.id, "path", maxBatch + 1);
      } else if (!p) {
        localMinValidBatchRef.current = Math.max(
          localMinValidBatchRef.current,
          maxBatch + 1,
        );
        for (const entry of [...localPendingTasksRef.current]) {
          if (entry.batchId < localMinValidBatchRef.current) {
            localPendingTasksRef.current.delete(entry);
          }
        }
        setPendingCount(localPendingTasksRef.current.size);
      }
      const remaining: string[] = [];
      for (const item of pathsRef.current) {
        if (consumed !== undefined && !consumed.has(item)) {
          remaining.push(item);
          continue;
        }
        const batches = pathBatchMapRef.current.get(item);
        if (batches) {
          for (const b of [...batches]) {
            if (b <= maxBatch) batches.delete(b);
          }
          if (batches.size > 0) {
            remaining.push(item);
          } else {
            pathBatchMapRef.current.delete(item);
          }
        } else if (0 > maxBatch) {
          remaining.push(item);
        }
      }
      if (!opts?.skipPersist && p) persistPaths(p, remaining);
      pathsRef.current = remaining;
      setPaths(remaining);
      return;
    }
    // 非按批清空/提交（无论是否传 consumedPaths）：统一推进批次号并抬高 minValidBatch，
    // 确保「纯文字 / 纯图 / 纯路径 / 图+路径」四种提交形态都同样作废更早批次的跨实例迟到回调（#6）
    let nextBatch: number;
    if (!opts?.skipPersist && p) {
      nextBatch = resetAttachmentBatch(p.scope, p.id, "path");
    } else if (!p) {
      localBatchIdRef.current += 1;
      localMinValidBatchRef.current = localBatchIdRef.current;
      for (const entry of [...localPendingTasksRef.current]) {
        if (entry.batchId < localMinValidBatchRef.current) {
          localPendingTasksRef.current.delete(entry);
        }
      }
      setPendingCount(localPendingTasksRef.current.size);
      nextBatch = localBatchIdRef.current;
    } else {
      // restore() 传 skipPersist：只清当前 UI，不推进持久化草稿位的共享批次
      nextBatch = getAttachmentBatchId(p.scope, p.id, "path");
    }
    if (opts?.consumedPaths !== undefined) {
      const consumed = opts.consumedPaths;
      const remaining = pathsRef.current.filter((item) => !consumed.has(item));
      pathBatchMapRef.current.clear();
      for (const item of remaining) {
        pathBatchMapRef.current.set(item, new Set([nextBatch]));
      }
      if (!opts?.skipPersist && p) persistPaths(p, remaining);
      pathsRef.current = remaining;
      setPaths(remaining);
      return;
    }
    pathBatchMapRef.current.clear();
    // 有 persist 时同步写穿空快照（保留 images 那半）：跟 use-image-attach 同理；
    // restore() 传 skipPersist 只清 UI（0 写恢复、不污染 LRU）。空即删由 view-memory 兜底。
    if (!opts?.skipPersist && p) persistPaths(p, []);
    pathsRef.current = [];
    setPaths([]);
  }, []);

  return {
    paths,
    pendingCount,
    beginSubmitBatch,
    hasPending,
    waitForPending,
    getLatestPaths,
    getUniqueCount,
    picking,
    pickPaths,
    removePath,
    addAbsPath,
    addPastedText,
    reset,
    replaceAll,
  };
};
