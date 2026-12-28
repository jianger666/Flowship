"use client";

/**
 * 公共 hook：图片附件管理（V0.5.4 抽）
 *
 * 复用动机：`event-stream.tsx`（chat 输入框）和 `revise-dialog.tsx`（再聊聊弹窗）
 * 都需要「粘贴 / 拖拽 / 选文件 → 校验 → 缩略图 → 发送 → 清空」这一整套图附件交互。
 * 原本两处各写一遍、约 200 行重复逻辑。
 *
 * 本 hook 收敛：
 *   - state：附图列表 + 拖拽态 + 隐藏 input 的 ref
 *   - handler：粘贴 / 拖拽 / 选文件 / 移除 / 清空
 *   - 校验：mimeType 白名单 / 单图 size / 最大张数（约束跟后端 task-fs.ts 对齐）
 *   - 序列化：`toUploadPayload()` 转成 `ChatReplyImage[]`（直接 POST 用）
 *
 * 调用方只需要：
 *   1. `const { images, isDragging, fileInputRef, ...handlers } = useImageAttach({ disabled })`
 *   2. 把 `handlers.onPaste` 交给编辑器 PASTE_COMMAND、`onDragOver/onDragLeave/onDrop` 绑到包裹容器、
 *      `onFileInputChange` 绑到隐藏 input、`triggerFilePicker()` 给附图按钮
 *   3. 渲染 `images` 缩略图、`removeImage(id)` 处理移除
 *   4. 提交时 `toUploadPayload()` 拿 ChatReplyImage[]、发完调 `reset()`
 *
 * disabled 选项：调用方不可输入时（如 chat 的 task.status !== "awaiting_user"）传 true、
 * 所有 handler 内部短路、避免无效操作。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  beginAttachmentSubmitBatch,
  bumpAttachmentOfflineMergeSeq,
  getActiveImageAttachHost,
  getAttachmentBatchId,
  getAttachmentMinValidBatch,
  getAttachmentOfflineMergeSeq,
  getPendingAttachmentCount,
  getPendingAttachmentPromises,
  hasPendingAttachmentTasks,
  raiseAttachmentMinValidBatch,
  registerActiveImageAttachHost,
  registerPendingAttachmentTask,
  resetAttachmentBatch,
  subscribePendingAttachmentCount,
} from "@/lib/attachment-draft-sync";
import { hashImageData } from "@/lib/chat-payload-fingerprint";
import type { ImagePayload } from "@/lib/task-store";
import {
  loadAttachmentSnapshot,
  updateAttachmentSnapshot,
  type DraftScope,
  type SnapshotImage,
} from "@/lib/view-memory";

// 图片白名单（跟后端 task-fs.ts 的 ALLOWED_IMAGE_MIME 保持一致）
const DEFAULT_ALLOWED_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

// 单图上限 10MB（跟后端 task-fs.ts 保持一致、前端先拦防止白白上传）
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// 默认最多 12 张（跟 chat-reply / advance / question 后端常量对齐）
const DEFAULT_MAX_IMAGES = 12;

/**
 * 输入框待发送的图片附件、UI 内部状态、发送后清空。
 * - id: React key、本地随机
 * - dataUrl: 完整 data: URL（含 mime 前缀）、给 <img> src 预览用
 * - data: 纯 base64（不带前缀）、发送时塞 POST body
 */
interface PendingImage {
  id: string;
  file: File;
  dataUrl: string;
  data: string;
  mimeType: string;
  contentHash?: string;
  /** 提交批次号：区分「回车前附的图」与「等待读取期间新贴的图」（#6） */
  batchId?: number;
}

export interface UseImageAttachOptions {
  // 禁用时所有 handler 短路、用于「未到可输入态」场景（如 chat awaiting_user=false）
  disabled?: boolean;
  // 覆盖默认上限、不传走 DEFAULT_MAX_IMAGES（12）
  maxImages?: number;
  // 覆盖默认单图 size 上限
  maxBytesPerImage?: number;
  /**
   * 附件快照持久化（切页/切任务不丢图）。不传 = 不持久化——
   * 弹窗 / 答题卡这类「关掉就该没了」的输入不该留快照。
   */
  persist?: { scope: DraftScope; id: string } | null;
  /** 拖拽入非图片文件时的回调（启用路径附件的输入框用于直接挂载普通文件/文件夹） */
  onDropNonImageFiles?: (files: File[]) => void;
}

export interface UseImageAttachReturn {
  // 当前附图列表（用于渲染缩略图）
  images: PendingImage[];
  // 正在异步读取中的图片批次数（用于发送前等待就绪，避免粘贴后立即回车漏图）
  pendingCount: number;
  // 同步冻结当前提交批次并返回冻结批次号，后续新粘贴/拖拽的图片自动归入下一批次（#6）
  beginSubmitBatch: () => number;
  // 同步检查是否存在在途图片读取任务（可按 maxBatchId 只看本次提交批次）
  hasPending: (maxBatchId?: number) => boolean;
  // 等待调用时刻已在途的图片读取与合并完成（可按 maxBatchId 只等本次提交批次）；若存在校验/读取/上限失败返回 false
  waitForPending: (maxBatchId?: number) => Promise<boolean>;
  // 拖拽态、true 时输入区高亮提示
  isDragging: boolean;
  // 隐藏 <input type="file"> 的 ref、调用方挂到 input 上
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  // 上限值（调用方渲染「图 N/M」状态文案用）
  maxImages: number;

  // 移除指定 id 的图（点缩略图右上角 X 触发）
  removeImage: (id: string) => void;
  // 整单替换（切任务回来时从快照恢复用；默认同步写穿快照，restore() 传 skipPersist 做 0 写恢复）
  replaceAll: (images: PendingImage[], opts?: { skipPersist?: boolean }) => void;
  // 清空附图（传 maxBatchId / consumedData 时仅清已发送的图，保留下一批或未发出的超限图；restore() 传 skipPersist 只清 UI 不碰快照）
  reset: (opts?: {
    skipPersist?: boolean;
    maxBatchId?: number;
    consumedData?: ReadonlySet<string>;
  }) => void;
  // 统计当前（或指定批次及更早）去重后的图片张数，用于跨批次重试前校验上限（#6）
  getUniqueCount: (maxBatchId?: number) => number;
  // 触发隐藏 input file 的 click（绑附图按钮 onClick）
  triggerFilePicker: () => void;

  // 直接绑编辑器 PASTE_COMMAND / 容器 onDragOver/onDragLeave/onDrop / input onChange
  // ClipboardEvent 同时覆盖 React 合成事件与 Lexical 原生 paste（两者都有 clipboardData + preventDefault）
  onPaste: (e: {
    clipboardData: DataTransfer | null;
    preventDefault: () => void;
  }) => void;
  onDragOver: (e: React.DragEvent<HTMLDivElement>) => void;
  onDragLeave: (e: React.DragEvent<HTMLDivElement>) => void;
  onDrop: (e: React.DragEvent<HTMLDivElement>) => void;
  onFileInputChange: (e: React.ChangeEvent<HTMLInputElement>) => void;

  // 序列化成上传协议、给 fetch body 用、空列表返 undefined（传 maxBatchId 时仅取该批次及更早的图）
  toUploadPayload: (maxBatchId?: number) => ImagePayload[] | undefined;
}

// FileReader.readAsDataURL Promise 化、解出 dataUrl
const readFileAsDataUrl = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("读文件失败"));
    reader.readAsDataURL(file);
  });

// 从 dataUrl 切出纯 base64（"data:image/png;base64,xxx" → "xxx"）
const stripDataUrlPrefix = (dataUrl: string): string => {
  const idx = dataUrl.indexOf("base64,");
  return idx >= 0 ? dataUrl.slice(idx + "base64,".length) : dataUrl;
};

const newPendingId = (): string =>
  `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

// 快照存的是无 File 的精简形态（File 不可序列化、且发送只用得到 name）；
// dataUrl 不存、用时现拼（跟 data 是同一份 base64，存双份最坏翻倍）。
// 恢复时合成空 File 占位（content 从不用它、只读 name/type）。
const toStored = (p: PendingImage): SnapshotImage => ({
  id: p.id,
  data: p.data,
  mimeType: p.mimeType,
  filename: p.file?.name ?? "",
});

const fromStored = (s: SnapshotImage): PendingImage => {
  const dataUrl = `data:${s.mimeType};base64,${s.data}`;
  return {
    id: s.id,
    file: new File([], s.filename, { type: s.mimeType }),
    dataUrl,
    data: s.data,
    mimeType: s.mimeType,
    contentHash: hashImageData(s.data),
  };
};

/** 快照形态转回 PendingImage（useRichInput.restore 用；File 合成空占位即可） */
export const snapshotImagesToPending = (
  images: SnapshotImage[],
): PendingImage[] => images.map(fromStored);

// 读快照恢复图片列表；无快照 / 无 persist 返回空（跟以前行为一致）
const restoreImages = (
  persist: { scope: DraftScope; id: string } | null,
): PendingImage[] => {
  if (!persist) return [];
  const snap = loadAttachmentSnapshot(persist.scope, persist.id);
  if (!snap || snap.images.length === 0) return [];
  const curBatch = getAttachmentBatchId(persist.scope, persist.id, "image");
  return snap.images.map((s) => ({ ...fromStored(s), batchId: curBatch }));
};

// 快照写穿：只换 images、paths 原样保留（走原子更新，跟 paths 侧互不覆盖）
const persistImages = (
  persist: { scope: DraftScope; id: string } | null,
  images: PendingImage[],
): void => {
  if (!persist) return;
  updateAttachmentSnapshot(persist.scope, persist.id, (prev) => ({
    images: images.map(toStored),
    paths: prev?.paths ?? [],
  }));
};

// 离屏/卸载后原子合并到附件快照（无活跃宿主时走这里，不覆盖快照里已有的图片和路径；
// 离屏不做静默截断，保留所有去重项，由下次提交前 validateAttachmentLimits 统一拦截提示，#6）
const mergeImagesOffline = (
  scope: DraftScope,
  id: string,
  additions: PendingImage[],
  maxImages: number,
): { overLimit: boolean } => {
  let overLimit = false;
  let addedCount = 0;
  updateAttachmentSnapshot(scope, id, (prev) => {
    const prevImages = prev?.images ?? [];
    const existing = new Set(prevImages.map((img) => img.data));
    const fresh = additions.filter((a) => !existing.has(a.data));
    addedCount = fresh.length;
    const merged = prevImages.concat(fresh.map(toStored));
    if (merged.length > maxImages) overLimit = true;
    return {
      images: merged,
      paths: prev?.paths ?? [],
    };
  });
  if (addedCount > 0) bumpAttachmentOfflineMergeSeq(scope, id);
  return { overLimit };
};

export const useImageAttach = (
  options?: UseImageAttachOptions,
): UseImageAttachReturn => {
  const maxImages = options?.maxImages ?? DEFAULT_MAX_IMAGES;
  const maxBytesPerImage = options?.maxBytesPerImage ?? DEFAULT_MAX_IMAGE_BYTES;
  const persist = options?.persist ?? null;
  // 当前快照 key 的同步镜像：addFiles 跨 await（读文件）后回来可能已切任务——
  // 用调用时刻的 key 写快照、用「key 没变且实例仍挂载」守 setState，迟到的图绝不用过期 ref 覆盖新实例
  const persistRef = useRef(persist);
  persistRef.current = persist;
  const persistKey = persist ? `${persist.scope}:${persist.id}` : "";
  const persistKeyRef = useRef(persistKey);
  // 同实例 A→B→A 切回时递增，避免旧 A 请求误判为当前同实例同批次并被 B 的 reset 误杀（#6）
  const persistGenRef = useRef(0);
  // 记录初始化/切 key 时刻的离屏合并序号，供 effect 注册宿主时追平挂载窗口期写入快照的迟到附件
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

  // 待发送的图片附件列表（粘贴 / 拖拽 / 选文件三种途径添进来）；
  // 有 persist 时初值从快照恢复（切页/切任务回来图还在）
  const [images, setImages] = useState<PendingImage[]>(() =>
    restoreImages(persist),
  );
  // images 的同步镜像：addFiles 异步读文件、合并前读 ref 拿最新列表（闭包里的 images 可能陈旧）；
  // 也让 toast 副作用留在回调里、不进 setState updater（updater 必须纯、StrictMode 双调会弹两次，
  // 同 use-path-attach 的 pathsRef 套路）
  const imagesRef = useRef<PendingImage[]>([]);
  imagesRef.current = images;
  // 非持久化实例（弹窗等）的本地批次状态；有 persist 时统一走 attachment-draft-sync 的按 (scope, id, "image") 共享状态（#6）
  const localBatchIdRef = useRef(0);
  const localMinValidBatchRef = useRef(0);
  const localPendingTasksRef = useRef(
    new Set<{ batchId: number; promise: Promise<boolean> }>(),
  );
  const [pendingCount, setPendingCount] = useState(() =>
    persist ? getPendingAttachmentCount(persist.scope, persist.id, "image") : 0,
  );
  // 合并串行闸：粘贴 / 拖拽 / 选文件几乎同时完成时，防止「都基于同一份 ref 快照合并」互相覆盖
  const mergeLockRef = useRef<Promise<void>>(Promise.resolve());
  // 拖拽状态：drag over 时整片输入区高亮、给用户视觉反馈
  const [isDragging, setIsDragging] = useState(false);
  // 隐藏 <input type="file">、点击附图按钮触发它
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const getCurrentBatchId = useCallback((): number => {
    const p = persistRef.current;
    return p ? getAttachmentBatchId(p.scope, p.id, "image") : localBatchIdRef.current;
  }, []);

  // 订阅同草稿位跨实例在途图片任务计数（切走重挂后新实例立刻感知旧实例未读完的图片）
  useEffect(() => {
    const scope = persist?.scope;
    const id = persist?.id;
    if (!scope || !id) {
      setPendingCount(localPendingTasksRef.current.size);
      return;
    }
    setPendingCount(getPendingAttachmentCount(scope, id, "image"));
    return subscribePendingAttachmentCount(scope, id, "image", (count) => {
      if (mountedRef.current) setPendingCount(count);
    });
  }, [persist?.scope, persist?.id]);

  // 注册当前持久化草稿位的活跃宿主：旧实例卸载后迟到的 FileReader 回调会路由到这里，
  // 与新实例的 live state 合并，避免旧实例用过期 imagesRef 覆盖新草稿（#6）
  useEffect(() => {
    const scope = persist?.scope;
    const id = persist?.id;
    if (!scope || !id) return;
    const unregister = registerActiveImageAttachHost(scope, id, async (incoming, capturedBatch) => {
      if (incoming.length === 0) return { handled: true, ok: true };
      let handled = false;
      let ok = true;
      const mergePromise = mergeLockRef.current.then(() => {
        if (
          !mountedRef.current ||
          persistRef.current?.scope !== scope ||
          persistRef.current?.id !== id
        ) {
          return;
        }
        if (capturedBatch < getAttachmentMinValidBatch(scope, id, "image")) {
          handled = true;
          return;
        }
        const current = imagesRef.current;
        const peerImages = current.filter((p) => (p.batchId ?? 0) === capturedBatch);
        const existing = new Set(peerImages.map((p) => p.data));
        const fresh = incoming
          .map((s) => ({ ...fromStored(s), batchId: capturedBatch }))
          .filter((a) => !existing.has(a.data));
        const dup = incoming.length - fresh.length;
        const room = maxImages - peerImages.length;
        handled = true;
        if (room <= 0) {
          ok = false;
          toast.error(`最多附 ${maxImages} 张图、先发送 / 移除几张再加`);
          return;
        }
        const kept = fresh.slice(0, room);
        if (kept.length === 0) {
          if (dup > 0) toast.info(`已忽略 ${dup} 张重复图片`);
          return;
        }
        const next = current.concat(kept);
        imagesRef.current = next;
        setImages(next);
        persistImages({ scope, id }, next);
        if (fresh.length > room) {
          ok = false;
          toast.warning(
            `图太多、超出上限 ${maxImages} 张、已截断到 ${kept.length} 张`,
          );
        } else if (dup > 0) {
          toast.info(`已忽略 ${dup} 张重复图片`);
        }
      });
      mergeLockRef.current = mergePromise.catch(() => {});
      await mergePromise;
      return { handled, ok };
    });
    // 追平「useState 读快照 → effect 注册宿主」挂载窗口期间由旧实例离屏写入快照的迟到图片
    const latestOfflineSeq = getAttachmentOfflineMergeSeq(scope, id);
    if (latestOfflineSeq !== offlineSeqRef.current) {
      offlineSeqRef.current = latestOfflineSeq;
      const reconcilePromise = mergeLockRef.current.then(() => {
        if (
          !mountedRef.current ||
          persistRef.current?.scope !== scope ||
          persistRef.current?.id !== id
        ) {
          return;
        }
        const snap = loadAttachmentSnapshot(scope, id);
        if (!snap || snap.images.length === 0) return;
        const current = imagesRef.current;
        const existing = new Set(current.map((p) => p.data));
        const curBatch = getAttachmentBatchId(scope, id, "image");
        const missing = snap.images
          .filter((s) => !existing.has(s.data))
          .map((s) => ({ ...fromStored(s), batchId: curBatch }));
        if (missing.length === 0) return;
        const next = current.concat(missing);
        imagesRef.current = next;
        setImages(next);
        persistImages({ scope, id }, next);
      });
      mergeLockRef.current = reconcilePromise.catch(() => {});
    }
    return unregister;
  }, [persist?.scope, persist?.id, maxImages]);

  const beginSubmitBatch = useCallback((): number => {
    const p = persistRef.current;
    if (p) return beginAttachmentSubmitBatch(p.scope, p.id, "image");
    const frozenBatch = localBatchIdRef.current;
    localBatchIdRef.current += 1;
    return frozenBatch;
  }, []);

  const hasPending = useCallback((maxBatchId?: number) => {
    const p = persistRef.current;
    if (p) return hasPendingAttachmentTasks(p.scope, p.id, "image", maxBatchId);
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
    // 只等待调用时刻已在途（且属于本次提交批次）的任务快照，包含旧实例尚未读完的同草稿位任务（#6）
    const snapshot = p
      ? getPendingAttachmentPromises(p.scope, p.id, "image", maxBatchId)
      : [...localPendingTasksRef.current]
          .filter(
            (entry) =>
              entry.batchId >= minValid &&
              (maxBatchId === undefined || entry.batchId <= maxBatchId),
          )
          .map((entry) => entry.promise);
    if (snapshot.length > 0) {
      const settled = await Promise.allSettled(snapshot);
      for (const r of settled) {
        if (r.status === "rejected" || r.value === false) {
          allOk = false;
        }
      }
    }
    // 同步等待已入队的合并微任务（含挂载窗口期的离线追平）落盘，不阻塞新的异步 FileReader 读取
    await mergeLockRef.current.catch(() => {
      allOk = false;
    });
    return allOk;
  }, []);

  // 把 File[] 转成 PendingImage[] 加进 images
  // 校验：mimeType 白名单 / 单图 size / 总张数上限（任何一项失败 → toast + 跳过该图）
  // 去重（#bugfix）：同一次粘贴在剪贴板里常有同图多条 item（Electron / 截图工具常同时带
  // image/png + image/x-png + image/bitmap…）、或同一张图被重复粘贴——这些都必须只算一张，
  // 否则一张图占掉 2~N 个名额、列表被「幽灵重复图」塞满，之后明明只贴了一张却弹「最多附 6 张图」。
  const addFiles = (files: File[]): Promise<boolean> => {
    if (options?.disabled) return Promise.resolve(true);
    if (files.length === 0) return Promise.resolve(true);
    // 调用时刻的快照 key 与共享批次号：读文件是 async，回来时用户可能已发送、已按回车冻结批次或切任务重挂
    const snapScope = persistRef.current?.scope;
    const snapId = persistRef.current?.id;
    const hasSharedKey = !!snapScope && !!snapId;
    const capturedBatch = hasSharedKey
      ? getAttachmentBatchId(snapScope, snapId, "image")
      : localBatchIdRef.current;
    const capturedPersistGen = persistGenRef.current;
    const entry = { batchId: capturedBatch, promise: null as unknown as Promise<boolean> };
    let unregisterPending: (() => void) | null = null;
    const task: Promise<boolean> = (async (): Promise<boolean> => {
    let hadError = false;
    const sameBatchAtStart = imagesRef.current.filter(
      (img) => (img.batchId ?? 0) === capturedBatch,
    );
    const remainingAtStart = Math.max(0, maxImages - sameBatchAtStart.length);
    if (remainingAtStart === 0) {
      toast.error(`最多附 ${maxImages} 张图`);
      return false;
    }
    const additions: PendingImage[] = [];
    // 本次输入内的去重键（base64 内容）：仅相对同批次/更新批次去重，不把上一条待发消息的图算成重复
    const batchSeen = new Set<string>(sameBatchAtStart.map((img) => img.data));
    let skippedByLimit = 0;
    for (const file of files) {
      if (additions.length >= remainingAtStart) {
        skippedByLimit += 1;
        continue;
      }
      if (!DEFAULT_ALLOWED_MIMES.has(file.type)) {
        hadError = true;
        toast.error(
          `${file.name || "(未命名)"} 不是支持的图片格式（${file.type || "未知"}）`,
        );
        continue;
      }
      if (file.size > maxBytesPerImage) {
        hadError = true;
        toast.error(
          `${file.name || "(未命名)"} 太大（${(file.size / 1024 / 1024).toFixed(2)} MB > ${maxBytesPerImage / 1024 / 1024} MB）`,
        );
        continue;
      }
      try {
        const dataUrl = await readFileAsDataUrl(file);
        const data = stripDataUrlPrefix(dataUrl);
        if (batchSeen.has(data)) continue;
        batchSeen.add(data);
        additions.push({
          id: newPendingId(),
          file,
          dataUrl,
          data,
          mimeType: file.type,
          contentHash: hashImageData(data),
          batchId: capturedBatch,
        });
      } catch (err) {
        hadError = true;
        toast.error(
          `读 ${file.name || "(未命名)"} 失败：${(err as Error).message}`,
        );
      }
    }
    if (skippedByLimit > 0) {
      hadError = true;
      toast.error(`最多附 ${maxImages} 张图，已跳过超出上限的 ${skippedByLimit} 张`);
    }
    if (additions.length === 0) return !hadError;

    // 合并串行化：同一时刻只有一个合并读/写 imagesRef、再 setImages 绝对列表——
    // 既保并发粘贴不互相覆盖，又不把副作用写进 setState updater；
    // 跨实例/同实例切回路由放到 mergeLockRef 之外执行，避免同实例 A→B→A 切回时 activeHost 再等同一把 mergeLockRef 死锁（#6）
    let routeCrossInstance = false;
    const mergePromise = mergeLockRef.current.then(() => {
      const hasSnapKey = !!snapScope && !!snapId;
      const sameKey =
        !hasSnapKey ||
        (persistRef.current?.scope === snapScope &&
          persistRef.current?.id === snapId);
      const isActiveSameInstance =
        mountedRef.current && sameKey && capturedPersistGen === persistGenRef.current;

      if (!isActiveSameInstance) {
        routeCrossInstance = true;
        return;
      }

      // 若同一实例内草稿已全量重置/已清完该批次（capturedBatch < minValidBatch），丢弃迟到图片
      const minValid = hasSnapKey && snapScope && snapId
        ? getAttachmentMinValidBatch(snapScope, snapId, "image")
        : localMinValidBatchRef.current;
      if (capturedBatch < minValid) {
        return;
      }
      const current = imagesRef.current;
      // 去重与上限仅按同批次计算：避免等待旧批次发送期间，新批次与旧批次互相误判重复或互抢上限
      const peerImages = current.filter((p) => (p.batchId ?? 0) === capturedBatch);
      const existing = new Set(peerImages.map((p) => p.data));
      const fresh = additions.filter((a) => !existing.has(a.data));
      const dup = additions.length - fresh.length;
      const room = maxImages - peerImages.length;
      if (room <= 0) {
        hadError = true;
        toast.error(`最多附 ${maxImages} 张图、先发送 / 移除几张再加`);
        return;
      }
      const kept = fresh.slice(0, room);
      if (kept.length === 0) {
        toast.info(`已忽略 ${dup} 张重复图片`);
        return;
      }
      const next = current.concat(kept);
      imagesRef.current = next;
      setImages(next);
      if (hasSnapKey && snapScope && snapId) {
        persistImages({ scope: snapScope, id: snapId }, next);
      }
      if (fresh.length > room) {
        hadError = true;
        toast.warning(
          `图太多、超出上限 ${maxImages} 张、已截断到 ${kept.length} 张`,
        );
      } else if (dup > 0) {
        toast.info(`已忽略 ${dup} 张重复图片`);
      }
    });
    mergeLockRef.current = mergePromise.catch(() => {});
    try {
      await mergePromise;
      if (routeCrossInstance && snapScope && snapId) {
        // 实例已卸载或已切换任务：绝不使用过期 imagesRef 覆盖快照（#6）
        // 目标草稿在此期间已被提交或主动清空：丢弃旧实例迟到图片，避免复活已清空草稿
        if (capturedBatch < getAttachmentMinValidBatch(snapScope, snapId, "image")) {
          return !hadError;
        }
        const activeHost = getActiveImageAttachHost(snapScope, snapId);
        if (activeHost) {
          const res = await activeHost(additions.map(toStored), capturedBatch);
          if (res.handled) {
            if (!res.ok) hadError = true;
            return !hadError;
          }
        }
        if (capturedBatch < getAttachmentMinValidBatch(snapScope, snapId, "image")) {
          return !hadError;
        }
        const offline = mergeImagesOffline(snapScope, snapId, additions, maxImages);
        if (offline.overLimit) {
          hadError = true;
        }
      }
    } catch (err) {
      hadError = true;
      toast.error(`合并图片失败：${(err as Error).message}`);
    }
    return !hadError;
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
    if (hasSharedKey && snapScope && snapId) {
      unregisterPending = registerPendingAttachmentTask(
        snapScope,
        snapId,
        "image",
        entry,
      );
    } else if (capturedBatch >= localMinValidBatchRef.current) {
      localPendingTasksRef.current.add(entry);
      if (mountedRef.current) {
        setPendingCount(localPendingTasksRef.current.size);
      }
    }
    return task;
  };

  const removeImage = (id: string) => {
    const next = imagesRef.current.filter((p) => p.id !== id);
    imagesRef.current = next;
    setImages(next);
    const p = persistRef.current;
    if (p) persistImages(p, next);
  };

  // 整单替换（切任务回来时从快照恢复用；默认同步写穿快照，restore() 传 skipPersist 做 0 写恢复）
  const replaceAll = useCallback(
    (images: PendingImage[], opts?: { skipPersist?: boolean }) => {
      const p = persistRef.current;
      const curBatch = getCurrentBatchId();
      const tagged = images.map((img) =>
        img.batchId !== undefined ? img : { ...img, batchId: curBatch },
      );
      imagesRef.current = tagged;
      setImages(tagged);
      if (!opts?.skipPersist && p) persistImages(p, tagged);
    },
    [getCurrentBatchId],
  );

  // useCallback（稳定引用）：调用方要把它放进 useEffect 依赖（切 task 时清附件），
  // 每次 render 换个新函数会让那个 effect 每帧都跑一遍、把用户正在打的内容清掉
  //（use-path-attach 的回调同理，全是稳定引用）。
  // 有 persist 时同步写穿快照（保留 paths 那半）：快照==state 的不变式由本 hook 自己保证，
  // 不依赖调用方“记得调 rich.reset”。restore() 恢复时传 skipPersist、只清 UI 不碰快照
  //（快照已提前读出来了，写穿是多余的 0 写优化 + 不污染 LRU）。
  const reset = useCallback((opts?: {
    skipPersist?: boolean;
    maxBatchId?: number;
    consumedData?: ReadonlySet<string>;
  }) => {
    const p = persistRef.current;
    if (opts?.maxBatchId !== undefined) {
      const maxBatch = opts.maxBatchId;
      const consumed = opts.consumedData;
      if (!opts?.skipPersist && p) {
        raiseAttachmentMinValidBatch(p.scope, p.id, "image", maxBatch + 1);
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
      const remaining = imagesRef.current.filter(
        (img) =>
          (img.batchId ?? 0) > maxBatch ||
          (consumed !== undefined && !consumed.has(img.data)),
      );
      imagesRef.current = remaining;
      setImages(remaining);
      setIsDragging(false);
      if (!opts?.skipPersist && p) persistImages(p, remaining);
      return;
    }
    // 非按批清空/提交（无论是否传 consumedData）：统一推进批次号并抬高 minValidBatch，
    // 确保「纯文字 / 纯图 / 纯路径 / 图+路径」四种提交形态都同样作废更早批次的跨实例迟到回调（#6）
    let nextBatch: number;
    if (!opts?.skipPersist && p) {
      nextBatch = resetAttachmentBatch(p.scope, p.id, "image");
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
      nextBatch = getAttachmentBatchId(p.scope, p.id, "image");
    }
    if (opts?.consumedData !== undefined) {
      const consumed = opts.consumedData;
      const remaining = imagesRef.current
        .filter((img) => !consumed.has(img.data))
        .map((img) => ({ ...img, batchId: nextBatch }));
      imagesRef.current = remaining;
      setImages(remaining);
      setIsDragging(false);
      if (!opts?.skipPersist && p) persistImages(p, remaining);
      return;
    }
    imagesRef.current = [];
    setImages([]);
    setIsDragging(false);
    if (!opts?.skipPersist && p) persistImages(p, []);
  }, []);

  const triggerFilePicker = () => {
    if (options?.disabled) return;
    fileInputRef.current?.click();
  };

  // 粘贴：clipboardData.items 里可能含 image（截图工具粘贴 / 浏览器右键复制图片）
  // 有 image → 阻止默认 + addFiles。纯文本粘贴不拦、走编辑器默认行为
  const onPaste = (e: {
    clipboardData: DataTransfer | null;
    preventDefault: () => void;
  }) => {
    if (options?.disabled) return;
    const items = e.clipboardData?.items;
    if (!items || items.length === 0) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item) continue;
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void addFiles(files);
    }
  };

  // 拖拽：dragenter / dragover 标 isDragging + preventDefault（不然 drop 不触发）
  const onDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (options?.disabled) return;
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      setIsDragging(true);
    }
  };
  const onDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    // 子元素 dragleave 会冒泡、用 relatedTarget 判断「真离开了输入区」才置 false
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDragging(false);
  };
  const onDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (options?.disabled) return;
    e.preventDefault();
    setIsDragging(false);
    const allFiles = Array.from(e.dataTransfer.files ?? []);
    const files = allFiles.filter((f) => f.type.startsWith("image/"));
    const nonImageFiles = allFiles.filter((f) => !f.type.startsWith("image/"));
    if (nonImageFiles.length > 0) {
      if (options?.onDropNonImageFiles) {
        options.onDropNonImageFiles(nonImageFiles);
      } else {
        toast.info(
          `当前输入区仅支持拖拽图片，已跳过 ${nonImageFiles.length} 个非图片文件`,
        );
      }
    }
    if (files.length > 0) void addFiles(files);
  };

  // 隐藏 input 选完文件回调
  const onFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    void addFiles(files);
    // 清掉 input value、不然连选同一张图不触发 onChange
    e.target.value = "";
  };

  const getUniqueCount = useCallback((maxBatchId?: number): number => {
    const raw =
      maxBatchId === undefined
        ? imagesRef.current
        : imagesRef.current.filter((p) => (p.batchId ?? 0) <= maxBatchId);
    const seen = new Set<string>();
    for (const item of raw) seen.add(item.data);
    return seen.size;
  }, []);

  const toUploadPayload = (maxBatchId?: number): ImagePayload[] | undefined => {
    const raw =
      maxBatchId === undefined
        ? imagesRef.current
        : imagesRef.current.filter((p) => (p.batchId ?? 0) <= maxBatchId);
    if (raw.length === 0) return undefined;
    // 防御性去重与上限截断：若上一批次等待失败中止且草稿内已并存新批次图片，
    // 下次合并发送仍严格保证不重复、不超 maxImages 上限（#6）
    const seen = new Set<string>();
    const deduped: PendingImage[] = [];
    for (const item of raw) {
      if (seen.has(item.data)) continue;
      seen.add(item.data);
      deduped.push(item);
      if (deduped.length >= maxImages) break;
    }
    return deduped.map((p) => ({
      data: p.data,
      mimeType: p.mimeType,
      filename: p.file.name,
      ...(p.contentHash ? { contentHash: p.contentHash } : {}),
    }));
  };

  return {
    images,
    pendingCount,
    beginSubmitBatch,
    hasPending,
    waitForPending,
    isDragging,
    fileInputRef,
    maxImages,
    removeImage,
    replaceAll,
    reset,
    getUniqueCount,
    triggerFilePicker,
    onPaste,
    onDragOver,
    onDragLeave,
    onDrop,
    onFileInputChange,
    toUploadPayload,
  };
};
