/**
 * Flowship Global Memory System — Incremental Event Observation & Streaming Indexer
 *
 * - notifyTaskEventsDirty(taskId): O(1) 非阻塞脏通知，绝不在 appendEventLine 中 await
 * - 按 byte offset 流式读取 events.jsonl（支持半行跨块、4 MiB 超长行防护、坏行跳过）
 * - 首扫写入不可查询的 pendingGeneration，完整核对混合来源后再原子发布
 * - 防止记忆自我复制：会话首次准备投递私有记忆后，保守跳过该边界起的助手回声
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isScheduleBoilerplateText } from "@/lib/chat-stream-display";
import { parseScheduleClientItemId } from "@/lib/schedule";
import type { TaskEvent } from "@/lib/types";
import { EVENTS_FILE, readMetaV06, taskDir } from "../task-fs-core";
import { getTaskVisibility } from "../task-fs";
import {
  BACKFILL_BATCH_MAX_BYTES,
  BACKFILL_BATCH_MAX_RECORDS,
  MAX_EVENT_LINE_BYTES,
  MEMORY_TOKENIZER_VERSION,
  type SemanticProviderKind,
  type TaskMemoryExcludedRange,
} from "./contracts";
import { evaluateTaskMemoryEligibility, resolveScopeLocator } from "./policy";
import { chunkSanitizedText, sanitizeMemoryText } from "./sanitize";
import {
  clearEmbedderRuntimeFailure,
  recordEmbedderRuntimeFailure,
  resolveEmbedderFromPolicy,
} from "./semantic/embedder";
import { isMemoryPotentiallyEnabledSync, memoryStore } from "./store";
import {
  buildFtsTermsString,
  detectExplicitMemoryCommand,
  extractV2LearningSignals,
  type V2LearningSignal,
} from "./terms";

const DIRTY_STATE_KEY = "__flowshipMemoryDirtyQueueV1__";

interface DirtyQueueState {
  dirtyTasks: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  draining: boolean;
  consecutiveErrors: number;
}

function getDirtyQueueState(): DirtyQueueState {
  const g = globalThis as unknown as Record<string, DirtyQueueState | undefined>;
  if (!g[DIRTY_STATE_KEY]) {
    g[DIRTY_STATE_KEY] = { dirtyTasks: new Set(), timer: null, draining: false, consecutiveErrors: 0 };
  }
  return g[DIRTY_STATE_KEY]!;
}

/**
 * O(1) 非阻塞通知：仅记录 taskId 并延迟合并到后台处理。
 * 供 task-fs-core.ts 的 appendEventLine 成功回调调用，绝不阻塞 SSE 或写入返回。
 */
export function notifyTaskEventsDirty(taskId: string): void {
  if (!taskId) return;
  // 默认关闭或已禁用时零开销同步早退，绝不拉起 Worker 或创建 memory.sqlite
  if (!isMemoryPotentiallyEnabledSync()) return;
  const state = getDirtyQueueState();
  state.dirtyTasks.add(taskId);
  if (!state.timer && !state.draining) {
    state.timer = setTimeout(() => {
      state.timer = null;
      void drainDirtyTasks();
    }, 150);
    if (typeof state.timer.unref === "function") {
      state.timer.unref();
    }
  }
}

async function drainDirtyTasks(): Promise<void> {
  const state = getDirtyQueueState();
  if (state.draining) return;
  state.draining = true;
  let disabled = false;
  try {
    while (state.dirtyTasks.size > 0) {
      const batch = [...state.dirtyTasks];
      state.dirtyTasks.clear();
      // Check if memory & history indexing are enabled before doing disk reads
      let policy;
      try {
        policy = await memoryStore.getPolicy({ timeoutMs: 2000 });
        state.consecutiveErrors = 0;
      } catch {
        state.consecutiveErrors = Math.min(state.consecutiveErrors + 1, 6);
        break;
      }
      if (!policy.enabled || !policy.useHistory) {
        state.dirtyTasks.clear();
        disabled = true;
        break;
      }
      for (const taskId of batch) {
        try {
          await indexTaskIncremental(taskId, {
            semanticEnabled: policy.semanticEnabled,
            semanticProvider: policy.semanticProvider,
            semanticModelId: policy.semanticModelId,
            semanticBaseUrl: policy.semanticBaseUrl,
            semanticApiKey: policy.semanticApiKey,
            useSaved: policy.useSaved,
            autoExtract: policy.useSaved && policy.autoExtract && !policy.userOverrides?.explicitAutoExtractOff,
            includeLegacy: policy.includeLegacyBeforeEnable,
            enabledSince: policy.enabledSince,
            clearBoundaryTs: policy.clearBoundaryTs,
            policyExcludedRanges: policy.excludedTimeRanges,
          });
        } catch {
          // Best-effort background catchup; startup/periodic reconciliation retries
        }
      }
    }
  } finally {
    state.draining = false;
    if (!disabled && state.dirtyTasks.size > 0 && !state.timer) {
      const delayMs = state.consecutiveErrors > 0 ? Math.min(30_000, 500 * (2 ** state.consecutiveErrors)) : 300;
      state.timer = setTimeout(() => {
        state.timer = null;
        void drainDirtyTasks();
      }, delayMs);
      if (typeof state.timer.unref === "function") {
        state.timer.unref();
      }
    }
  }
}

/** 判断单条事件是否为系统自动触发的定时任务消息（绝不当作用户原话入库） */
export function isScheduledSystemEvent(ev: TaskEvent): boolean {
  if (typeof ev.text === "string" && isScheduleBoilerplateText(ev.text)) {
    return true;
  }
  const meta = ev.meta as Record<string, unknown> | undefined;
  if (!meta) return false;
  const src = meta.source ?? meta.trigger ?? (meta.memoryOrigin as Record<string, unknown> | undefined)?.source;
  if (src === "scheduled" || src === "schedule") {
    return true;
  }
  if (meta.isScheduled === true) {
    return true;
  }
  if (typeof meta.queueItemId === "string" && parseScheduleClientItemId(meta.queueItemId) !== null) {
    return true;
  }
  if (ev.kind === "user_reply" && typeof meta.scheduleId === "string" && meta.scheduleId.length > 0) {
    return true;
  }
  return false;
}

/** 判断单条事件是否暴露了群聊、飞书私聊/桥接或外部混合来源（命中后整任务隔离排除） */
export function isForeignOrMixedEvent(ev: TaskEvent): boolean {
  const meta = ev.meta as Record<string, unknown> | undefined;
  if (!meta) return false;
  const src = meta.source ?? meta.trigger ?? (meta.memoryOrigin as Record<string, unknown> | undefined)?.source;
  if (
    typeof src === "string" &&
    (src === "feishu" ||
      src.startsWith("feishu_") ||
      src === "browser_handback" ||
      src === "foreign")
  ) {
    return true;
  }
  if (
    meta.feishuGroup === true ||
    meta.fromFeishu === true ||
    meta.groupNonOwnerTurn === true ||
    meta.groupSenderIsBot === true ||
    (typeof meta.feishuMessageId === "string" && meta.feishuMessageId.length > 0) ||
    (typeof meta.feishuChatId === "string" && meta.feishuChatId.length > 0) ||
    (typeof meta.feishuOpenId === "string" && meta.feishuOpenId.length > 0) ||
    (typeof meta.groupChatId === "string" && meta.groupChatId.length > 0) ||
    (typeof meta.groupSenderOpenId === "string" && meta.groupSenderOpenId.length > 0)
  ) {
    return true;
  }
  return false;
}

/** 判断单条事件是否在无记忆模式期间产生（产生时显式标记 memoryExcluded / memoryTemporary / quotable: false） */
export function isMemoryExcludedEvent(ev: TaskEvent): boolean {
  const meta = ev.meta as Record<string, unknown> | undefined;
  if (!meta) return false;
  if (meta.memoryExcluded === true || meta.memoryTemporary === true) {
    return true;
  }
  const origin = meta.memoryOrigin as Record<string, unknown> | undefined;
  if (origin && origin.quotable === false) {
    return true;
  }
  return false;
}

/** 判断事件时间戳是否落入窗口的历史无记忆排除区间（永久隔离，切回正常模式或全量重建也不得回填） */
function isTimestampInExcludedRanges(
  ts: number,
  ranges?: TaskMemoryExcludedRange[],
): boolean {
  if (!ranges || ranges.length === 0 || !Number.isFinite(ts) || ts <= 0) {
    return false;
  }
  for (const r of ranges) {
    if (ts >= r.from && (r.to === null || ts <= r.to)) {
      return true;
    }
  }
  return false;
}

/** 计算文件前 min(4096, byteLen) 字节的 SHA-256 截断摘要，用于准确校验增量追加前的头部是否未变 */
async function computeHeadDigest(filePath: string, byteLen: number): Promise<string | null> {
  const sampleSize = Math.min(4096, Math.max(0, byteLen));
  if (sampleSize === 0) return "";
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const buf = Buffer.allocUnsafe(sampleSize);
    const hr = await handle.read(buf, 0, sampleSize, 0);
    return createHash("sha256").update(buf.subarray(0, hr.bytesRead)).digest("hex").slice(0, 16);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** 计算文件头尾快速指纹，检测文件重写、截断或替换 */
async function computeFileFingerprint(
  filePath: string,
): Promise<{
  size: number;
  identity: string;
  headDigest: string;
  tailDigest: string;
} | null> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const st = await handle.stat();
    const size = st.size;
    const identity = `${st.dev}:${st.ino}`;
    const sampleSize = Math.min(4096, size);
    let headDigest = "";
    let tailDigest = "";
    if (sampleSize > 0) {
      const headBuf = Buffer.allocUnsafe(sampleSize);
      const hr = await handle.read(headBuf, 0, sampleSize, 0);
      headDigest = createHash("sha256").update(headBuf.subarray(0, hr.bytesRead)).digest("hex").slice(0, 16);

      const tailOffset = Math.max(0, size - sampleSize);
      const tailBuf = Buffer.allocUnsafe(sampleSize);
      const tr = await handle.read(tailBuf, 0, sampleSize, tailOffset);
      tailDigest = createHash("sha256").update(tailBuf.subarray(0, tr.bytesRead)).digest("hex").slice(0, 16);
    }
    return { size, identity, headDigest, tailDigest };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export interface IndexTaskOptions {
  semanticEnabled?: boolean;
  semanticProvider?: SemanticProviderKind;
  semanticModelId?: string;
  semanticBaseUrl?: string;
  semanticApiKey?: string;
  useSaved?: boolean;
  autoExtract?: boolean;
  includeLegacy?: boolean;
  enabledSince?: number | null;
  clearBoundaryTs?: number | null;
  policyExcludedRanges?: TaskMemoryExcludedRange[];
  dataRoot?: string;
  /** 每次调用最多处理的批次数（默认无限直至追平；大文件回填可设为 1 以让出队列） */
  maxBatches?: number;
}

export interface IndexTaskResult {
  status: "done" | "more" | "skipped" | "excluded" | "error";
  inserted: number;
  badLines: number;
  reason?: string;
}

/**
 * 增量或全量索引单个任务的 events.jsonl。
 * 支持跨块半行、4 MiB 超长行防护、文件截断/重写重建、混合来源整任务丢弃与语义向量化。
 */
const INDEX_LOCKS_KEY = "__flowshipMemoryIndexLocksV1__";

function getIndexLocks(): Map<string, Promise<unknown>> {
  const g = globalThis as unknown as Record<string, Map<string, Promise<unknown>> | undefined>;
  if (!g[INDEX_LOCKS_KEY]) g[INDEX_LOCKS_KEY] = new Map();
  return g[INDEX_LOCKS_KEY]!;
}

export async function indexTaskIncremental(
  taskId: string,
  rawOpts: IndexTaskOptions = {},
): Promise<IndexTaskResult> {
  const locks = getIndexLocks();
  const lockKey = `${rawOpts.dataRoot ?? ""}:${taskId}`;
  const prev = locks.get(lockKey);
  const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(() =>
    indexTaskIncrementalInner(taskId, rawOpts),
  );
  locks.set(lockKey, run);
  try {
    return await run;
  } finally {
    if (locks.get(lockKey) === run) {
      locks.delete(lockKey);
    }
  }
}

async function indexTaskIncrementalInner(
  taskId: string,
  rawOpts: IndexTaskOptions = {},
): Promise<IndexTaskResult> {
  const needsPolicy =
    rawOpts.semanticEnabled === undefined ||
    rawOpts.semanticProvider === undefined ||
    rawOpts.semanticBaseUrl === undefined ||
    rawOpts.useSaved === undefined ||
    rawOpts.autoExtract === undefined ||
    rawOpts.autoExtract === true ||
    rawOpts.includeLegacy === undefined ||
    rawOpts.enabledSince === undefined ||
    rawOpts.clearBoundaryTs === undefined ||
    rawOpts.policyExcludedRanges === undefined;
  const livePolicy = needsPolicy
    ? await memoryStore.getPolicy({ dataRoot: rawOpts.dataRoot }).catch(() => null)
    : null;
  const useSaved = rawOpts.useSaved ?? livePolicy?.useSaved ?? false;
  const policyVerifiedForAutoExtract =
    livePolicy !== null && !livePolicy.userOverrides?.explicitAutoExtractOff;
  const autoExtractAllowed =
    useSaved &&
    (rawOpts.autoExtract ?? livePolicy?.autoExtract ?? false) &&
    policyVerifiedForAutoExtract;
  const opts = {
    semanticEnabled: rawOpts.semanticEnabled ?? livePolicy?.semanticEnabled ?? false,
    semanticProvider: rawOpts.semanticProvider ?? livePolicy?.semanticProvider,
    semanticModelId: rawOpts.semanticModelId ?? livePolicy?.semanticModelId,
    semanticBaseUrl: rawOpts.semanticBaseUrl ?? livePolicy?.semanticBaseUrl,
    semanticApiKey: rawOpts.semanticApiKey ?? livePolicy?.semanticApiKey,
    autoExtract: autoExtractAllowed,
    includeLegacy: rawOpts.includeLegacy ?? livePolicy?.includeLegacyBeforeEnable ?? false,
    enabledSince: rawOpts.enabledSince !== undefined ? rawOpts.enabledSince : (livePolicy?.enabledSince ?? null),
    clearBoundaryTs: rawOpts.clearBoundaryTs !== undefined ? rawOpts.clearBoundaryTs : (livePolicy?.clearBoundaryTs ?? null),
    policyExcludedRanges: rawOpts.policyExcludedRanges ?? livePolicy?.excludedTimeRanges ?? [],
    dataRoot: rawOpts.dataRoot,
    maxBatches: rawOpts.maxBatches,
  };
  const visibility = getTaskVisibility(taskId);
  if (visibility !== "readable") {
    await memoryStore
      .invalidateTaskEvidence({ taskId, reason: "task_not_active", removeSavedSources: true }, { dataRoot: opts.dataRoot })
      .catch(() => {});
    return { status: "skipped", inserted: 0, badLines: 0, reason: "not_active" };
  }

  const meta = await readMetaV06(taskId).catch(() => null);
  if (!meta) {
    return { status: "skipped", inserted: 0, badLines: 0, reason: "no_meta" };
  }

  const taskPolicy = await memoryStore.getTaskPolicy(taskId, { dataRoot: opts.dataRoot });
  const elig = evaluateTaskMemoryEligibility(meta, taskPolicy);
  if (elig.isExcluded || !elig.canWriteHistory) {
    // 若任务后来被绑定飞书群或切为排除/临时，而 SQLite 中尚未落排除位，立即清理旧索引并持久化排除状态
    if (elig.isExcluded && !taskPolicy?.isExcluded) {
      await memoryStore
        .invalidateTaskEvidence(
          { taskId, reason: elig.denyReason ?? "excluded", removeSavedSources: true },
          { dataRoot: opts.dataRoot },
        )
        .catch(() => {});
      await memoryStore
        .upsertTaskPolicy(
          taskId,
          { isExcluded: true, excludeReason: elig.denyReason ?? "excluded" },
          { dataRoot: opts.dataRoot },
        )
        .catch(() => {});
    }
    return { status: "excluded", inserted: 0, badLines: 0, reason: elig.denyReason };
  }

  const taskSup = await memoryStore.isSuppressed("task", taskId, { dataRoot: opts.dataRoot });
  if (taskSup.suppressed) {
    return { status: "excluded", inserted: 0, badLines: 0, reason: "task_suppressed" };
  }

  // 解析并确保 Scope 存在（路径非法时不降级成 personal）
  const scopeInfo = resolveScopeLocator(meta.repoPaths);
  if (!scopeInfo.ok) {
    return { status: "skipped", inserted: 0, badLines: 0, reason: scopeInfo.reason };
  }
  const scopeRecord = await memoryStore.ensureScope(
    {
      kind: scopeInfo.kind,
      locator: scopeInfo.locator,
      displayName: scopeInfo.displayName,
    },
    { dataRoot: opts.dataRoot },
  );

  // 确保 task_policy 记录了 scopeId，并追踪当前有效的 sourceEpoch
  let expectedSourceEpoch = taskPolicy?.sourceEpoch;
  if (!taskPolicy || taskPolicy.scopeId !== scopeRecord.id) {
    const updatedPolicy = await memoryStore.upsertTaskPolicy(
      taskId,
      {
        scopeId: scopeRecord.id,
        isPrivate: Boolean(meta.memoryPrivate || taskPolicy?.isPrivate),
      },
      { dataRoot: opts.dataRoot },
    );
    expectedSourceEpoch = updatedPolicy.sourceEpoch;
  }

  const filePath = path.join(taskDir(taskId), EVENTS_FILE);
  const fp = await computeFileFingerprint(filePath);
  if (!fp) {
    return { status: "done", inserted: 0, badLines: 0, reason: "no_events_file" };
  }

  const prevScan = (await memoryStore.getScanState(taskId, { dataRoot: opts.dataRoot })) as {
    file_identity?: string;
    byte_offset?: number;
    head_digest?: string;
    tail_digest?: string;
    tokenizer_version?: number;
    published_generation?: number;
    pending_generation?: number;
    pause_assistant_pairing?: number;
  } | null;

  const prevOffset = Number(prevScan?.byte_offset ?? 0);
  const prevPublishedGen = Number(prevScan?.published_generation ?? 0);
  const prevPendingGen = Number(prevScan?.pending_generation ?? 0);
  const prevTokenizerVer = Number(prevScan?.tokenizer_version ?? 0);

  // 校验之前已索引前缀的头部摘要：短文件 (< 4096B) 追加新行时应只比对前 prevOffset 字节，避免误判为文件重写
  let headChanged = false;
  if (prevScan && prevOffset > 0 && prevOffset <= fp.size && prevScan.head_digest) {
    const prefixDigest =
      prevOffset >= 4096 ? fp.headDigest : await computeHeadDigest(filePath, prevOffset);
    headChanged = prefixDigest === null || prefixDigest !== prevScan.head_digest;
  }
  // 同长度原地覆盖后半段检测：offset 未增长但尾部摘要变化即视为重写
  const tailChanged = Boolean(
    prevScan &&
      prevOffset > 0 &&
      prevOffset === fp.size &&
      prevScan.tail_digest &&
      prevScan.tail_digest !== fp.tailDigest,
  );

  // 检测文件是否被替换、截断、头尾变化（回退/原地覆盖）或分词器升级
  const fileChanged =
    !prevScan ||
    prevOffset > fp.size ||
    (prevScan.file_identity && prevScan.file_identity !== fp.identity) ||
    headChanged ||
    tailChanged ||
    prevTokenizerVer !== MEMORY_TOKENIZER_VERSION;

  // 不在任务级直接跳过旧窗口：关闭历史回填后，旧窗口中 enabledSince 之后的新消息仍需按事件时间戳逐条索引
  const isLegacyTask = Boolean(opts.enabledSince !== null && meta.createdAt < opts.enabledSince);

  let startOffset = fileChanged ? 0 : prevOffset;
  // 若已全部追平且未变化，直接返回
  if (!fileChanged && prevPublishedGen > 0 && prevPendingGen === 0 && startOffset === fp.size) {
    return { status: "done", inserted: 0, badLines: 0 };
  }

  // 新建待建代或复用增量代
  const isFullRebuild = fileChanged || prevPublishedGen === 0;
  const targetGen = isFullRebuild
    ? Math.max(prevPublishedGen, prevPendingGen) + 1
    : prevPublishedGen;

  if (fileChanged && prevPublishedGen > 0) {
    // 文件发生回退或替换，旧代立即退出可见集；同步刷新 expectedSourceEpoch，防止后续重建批次被旧 epoch 拒写
    await memoryStore.invalidateTaskEvidence(
      { taskId, reason: "file_rewritten_or_truncated" },
      { dataRoot: opts.dataRoot },
    );
    const refreshedPolicy = await memoryStore.getTaskPolicy(taskId, { dataRoot: opts.dataRoot });
    expectedSourceEpoch = refreshedPolicy?.sourceEpoch;
  }

  const resolvedEmbedder = opts.semanticEnabled
    ? resolveEmbedderFromPolicy({
        semanticEnabled: opts.semanticEnabled,
        semanticProvider: opts.semanticProvider,
        semanticModelId: opts.semanticModelId,
        semanticBaseUrl: opts.semanticBaseUrl,
        semanticApiKey: opts.semanticApiKey,
      })
    : null;
  const embedder = resolvedEmbedder?.embedder ?? null;
  const firstPrivateBoundary = taskPolicy?.firstPrivateDeliveryTs ?? null;
  const excludedRanges = taskPolicy?.excludedRanges ?? [];

  let handle: fs.FileHandle | null = null;
  let totalInserted = 0;
  let badLines = 0;
  let batchesDone = 0;
  // 跨增量批次持久化定时消息/坏行引发的助手配对暂停状态，防止下一批次误索引定时任务回复
  let pauseAssistantPairing = !fileChanged && Boolean(prevScan?.pause_assistant_pairing);

  try {
    handle = await fs.open(filePath, "r");

    while (startOffset < fp.size) {
      if (opts.maxBatches && batchesDone >= opts.maxBatches) {
        return { status: "more", inserted: totalInserted, badLines };
      }

      // 若单行超过 1 MiB 但小于 MAX_EVENT_LINE_BYTES (4 MiB)，逐步扩大读缓冲以定位换行符，避免永久卡死
      let readSize = Math.min(BACKFILL_BATCH_MAX_BYTES, fp.size - startOffset);
      let buf = Buffer.allocUnsafe(readSize);
      let { bytesRead } = await handle.read(buf, 0, readSize, startOffset);
      if (bytesRead <= 0) break;
      let slice = buf.subarray(0, bytesRead);
      while (slice.indexOf(0x0a) === -1 && bytesRead < fp.size - startOffset && readSize < MAX_EVENT_LINE_BYTES) {
        readSize = Math.min(MAX_EVENT_LINE_BYTES, readSize * 2, fp.size - startOffset);
        buf = Buffer.allocUnsafe(readSize);
        const r = await handle.read(buf, 0, readSize, startOffset);
        bytesRead = r.bytesRead;
        slice = buf.subarray(0, bytesRead);
      }

      // 只提交换行符结束的完整记录，跨块保留半行
      let lineStart = 0;
      let consumedBytes = 0;
      const batchItems: Array<{
        eventId: string;
        part: number;
        role: "user" | "assistant";
        ts: number;
        byteStart: number;
        byteEnd: number;
        sanitizedText: string;
        terms: string;
        isLegacy?: boolean;
        vector?: Float32Array;
        vectorModelId?: string;
        vectorRevision?: string;
      }> = [];
      const extractedSignals: Array<{
        signal: V2LearningSignal;
        eventId: string;
        ts: number;
      }> = [];

      let recordsProcessed = 0;
      let foundMixed = false;

      while (lineStart < slice.length) {
        const nlIdx = slice.indexOf(0x0a, lineStart);
        if (nlIdx === -1) {
          // 仅当单行实际达到或超过 4 MiB 仍无换行时，视为超长坏行跳过
          if (slice.length - lineStart >= MAX_EVENT_LINE_BYTES) {
            badLines++;
            pauseAssistantPairing = true;
            consumedBytes = slice.length;
          }
          break;
        }

        const absByteStart = startOffset + lineStart;
        const absByteEnd = startOffset + nlIdx + 1;
        const lineBuf = slice.subarray(lineStart, nlIdx);
        lineStart = nlIdx + 1;
        consumedBytes = lineStart;

        if (lineBuf.length === 0) continue;
        if (lineBuf.length > MAX_EVENT_LINE_BYTES) {
          badLines++;
          pauseAssistantPairing = true;
          continue;
        }

        let ev: TaskEvent;
        try {
          ev = JSON.parse(lineBuf.toString("utf-8")) as TaskEvent;
        } catch {
          badLines++;
          pauseAssistantPairing = true;
          continue;
        }

        if (!ev || typeof ev.id !== "string" || typeof ev.kind !== "string") {
          badLines++;
          continue;
        }

        // 检测群聊/飞书私聊/外部混合来源：整任务放弃并标记排除
        if (isForeignOrMixedEvent(ev)) {
          foundMixed = true;
          break;
        }

        // 只索引本人 user_reply 与符合条件的 assistant_message
        if (ev.kind !== "user_reply" && ev.kind !== "assistant_message") {
          continue;
        }

        // 定时任务系统触发消息绝不当作用户原话，同时暂停其紧随的自动化助手回复配对
        if (ev.kind === "user_reply" && isScheduledSystemEvent(ev)) {
          pauseAssistantPairing = true;
          continue;
        }

        const eventTs = typeof ev.ts === "number" && ev.ts > 0 ? ev.ts : (meta.createdAt || 0);
        // 无记忆模式期间或全局记忆暂停期间产生的消息永久隔离，切回正常模式或全量重建均不索引
        if (
          isMemoryExcludedEvent(ev) ||
          isTimestampInExcludedRanges(eventTs, excludedRanges) ||
          isTimestampInExcludedRanges(eventTs, opts.policyExcludedRanges)
        ) {
          if (ev.kind === "user_reply") {
            pauseAssistantPairing = true;
          }
          continue;
        }

        // 关闭历史回填时，仅按事件时间跳过 enabledSince 之前的旧消息，旧窗口的新消息继续正常索引
        const isLegacyEvent = Boolean(
          opts.enabledSince !== null && (eventTs === 0 || eventTs < opts.enabledSince),
        );
        if (isLegacyEvent && !opts.includeLegacy) {
          if (ev.kind === "user_reply") {
            pauseAssistantPairing = true;
          }
          continue;
        }

        const role: "user" | "assistant" = ev.kind === "user_reply" ? "user" : "assistant";
        if (role === "user") {
          pauseAssistantPairing = false;
        } else {
          // 坏行或无记忆/定时消息导致角色归属不明时暂停助手配对
          if (pauseAssistantPairing) continue;
          // 防止记忆自我复制：会话已注入过记忆后，保守跳过该边界起的助手回复
          if (firstPrivateBoundary !== null && ev.ts >= firstPrivateBoundary) {
            continue;
          }
        }

        // 全局清空边界前的事件（含无时间戳的旧事件）绝不纳入，防止清空后复活
        if (opts.clearBoundaryTs !== null && (eventTs === 0 || eventTs <= opts.clearBoundaryTs)) {
          continue;
        }

        const rawText = typeof ev.text === "string" ? ev.text : "";
        // 记忆控制指令原文不入历史索引，防止删除后复活
        if (role === "user" && detectExplicitMemoryCommand(rawText)) {
          continue;
        }

        const sanitized = sanitizeMemoryText(rawText, { stripForeign: true });
        if (!sanitized.ok) continue;

        const chunks = chunkSanitizedText(sanitized.text);
        for (let part = 0; part < chunks.length; part++) {
          const chunkText = chunks[part]!;
          const terms = buildFtsTermsString(chunkText);
          if (!terms) continue;
          batchItems.push({
            eventId: ev.id,
            part,
            role,
            ts: eventTs || Date.now(),
            byteStart: absByteStart,
            byteEnd: absByteEnd,
            sanitizedText: chunkText,
            terms,
            isLegacy: isLegacyEvent,
          });
        }

        // V2 静默自动学习（§3.2：旧对话只建 evidence 索引供回忆检索，回填本身不批量创建长期画像；仅对新对话静默学习）
        if (opts.autoExtract && role === "user" && !isLegacyEvent) {
          const sigs = extractV2LearningSignals(sanitized.text, {
            hasProjectScope: scopeRecord.kind === "project",
            nowMs: eventTs || Date.now(),
          });
          for (const signal of sigs) {
            extractedSignals.push({ signal, eventId: ev.id, ts: eventTs || Date.now() });
          }
        }

        recordsProcessed++;
        if (recordsProcessed >= BACKFILL_BATCH_MAX_RECORDS) {
          break;
        }
      }

      if (foundMixed) {
        await memoryStore.dropTaskGeneration(
          { taskId, generation: targetGen, status: "excluded", errorCode: "mixed_source" },
          { dataRoot: opts.dataRoot },
        );
        await memoryStore.upsertTaskPolicy(
          taskId,
          { isExcluded: true, excludeReason: "mixed_source_detected" },
          { dataRoot: opts.dataRoot },
        );
        return { status: "excluded", inserted: 0, badLines, reason: "mixed_source_detected" };
      }

      if (consumedBytes === 0) {
        // 半行未闭合，等待下次完整写入
        break;
      }

      // 本地向量化（如启用语义检索）
      if (embedder && batchItems.length > 0) {
        const failureKey = embedder.cacheKey || embedder.modelId;
        try {
          const vecs = await embedder.embedBatch(
            batchItems.map((i) => i.sanitizedText),
            "document",
          );
          clearEmbedderRuntimeFailure(failureKey);
          for (let i = 0; i < batchItems.length; i++) {
            batchItems[i]!.vector = vecs[i];
            batchItems[i]!.vectorModelId = embedder.modelId;
            batchItems[i]!.vectorRevision = embedder.revision;
          }
        } catch (err) {
          if (embedder.backend !== "local-fallback") {
            recordEmbedderRuntimeFailure(
              failureKey,
              `索引向量化失败（${err instanceof Error ? err.message : String(err)}），已降级为本地 n-gram`,
            );
          }
        }
      }

      const nextOffset = startOffset + consumedBytes;
      const committedHeadDigest =
        nextOffset >= 4096
          ? fp.headDigest
          : ((await computeHeadDigest(filePath, nextOffset)) ?? fp.headDigest);
      const upsertRes = await memoryStore.upsertEvidenceBatch(
        {
          taskId,
          scopeId: scopeRecord.id,
          generation: targetGen,
          isLegacy: isLegacyTask,
          expectedSourceEpoch,
          items: batchItems,
          scanState: {
            fileIdentity: fp.identity,
            byteOffset: nextOffset,
            headDigest: committedHeadDigest,
            tailDigest: fp.tailDigest,
            tokenizerVersion: MEMORY_TOKENIZER_VERSION,
            publishedGeneration: isFullRebuild ? prevPublishedGen : targetGen,
            pendingGeneration: isFullRebuild ? targetGen : 0,
            status: nextOffset >= fp.size ? "done" : "indexing",
            pauseAssistantPairing,
          },
        },
        { dataRoot: opts.dataRoot },
      );

      if (!upsertRes.committed) {
        return { status: "skipped", inserted: totalInserted, badLines, reason: upsertRes.reason };
      }
      totalInserted += upsertRes.inserted ?? 0;

      // V2 静默自动学习落库：强信号直接 active，弱信号入 weak_signal（30 天内 2 个独立对话重复后才转正），绝不生成 pending
      if (extractedSignals.length > 0) {
        let personalScopeId: string | null = scopeRecord.kind === "personal" ? scopeRecord.id : null;
        const resolveTargetScopeId = async (hint: "personal" | "project"): Promise<string> => {
          if (hint === "project" && scopeRecord.kind === "project") return scopeRecord.id;
          if (!personalScopeId) {
            const ps = await memoryStore.ensureScope(
              { kind: "personal", locator: "personal", displayName: "个人" },
              { dataRoot: opts.dataRoot },
            );
            personalScopeId = ps.id;
          }
          return personalScopeId;
        };
        for (const item of extractedSignals) {
          const targetScopeId = await resolveTargetScopeId(item.signal.scopeHint).catch(
            () => scopeRecord.id,
          );
          if (item.signal.tier === "strong") {
            await memoryStore
              .createSaved(
                {
                  requestId: `v2auto:${taskId}:${item.eventId}:${item.signal.slot || item.signal.kind}:${item.signal.body.slice(0, 24)}`,
                  scopeId: targetScopeId,
                  slot: item.signal.slot,
                  kind: item.signal.kind,
                  body: item.signal.body,
                  state: "active",
                  origin: "suggested",
                  effectiveAt: item.ts,
                  sources: [{ taskId, eventId: item.eventId }],
                },
                { dataRoot: opts.dataRoot },
              )
              .catch(() => {});
          } else {
            await memoryStore
              .recordWeakSignal(
                {
                  scopeId: targetScopeId,
                  slot: item.signal.slot,
                  valueKey: item.signal.valueKey,
                  body: item.signal.body,
                  kind: item.signal.kind,
                  taskId,
                  eventId: item.eventId,
                  nowMs: item.ts,
                },
                { dataRoot: opts.dataRoot },
              )
              .catch(() => {});
          }
        }
      }

      startOffset = nextOffset;
      batchesDone++;
    }

    // 整任务扫完，如果是待建代则原子发布（携带 expectedSourceEpoch 防并发回退竞态）
    if (isFullRebuild && startOffset >= fp.size) {
      const finalHeadDigest =
        startOffset >= 4096
          ? fp.headDigest
          : ((await computeHeadDigest(filePath, startOffset)) ?? fp.headDigest);
      const pubRes = await memoryStore.publishTaskGeneration(
        {
          taskId,
          generation: targetGen,
          expectedSourceEpoch,
          scanState: {
            fileIdentity: fp.identity,
            byteOffset: startOffset,
            headDigest: finalHeadDigest,
            tailDigest: fp.tailDigest,
            tokenizerVersion: MEMORY_TOKENIZER_VERSION,
            pauseAssistantPairing,
          },
        },
        { dataRoot: opts.dataRoot },
      );
      if (!pubRes.published) {
        return { status: "skipped", inserted: 0, badLines, reason: pubRes.reason };
      }
    }

    return {
      status: startOffset >= fp.size ? "done" : "more",
      inserted: totalInserted,
      badLines,
    };
  } catch (err) {
    await memoryStore
      .dropTaskGeneration(
        {
          taskId,
          generation: isFullRebuild ? targetGen : undefined,
          status: "error",
          errorCode: err instanceof Error ? err.message.slice(0, 64) : "index_error",
        },
        { dataRoot: opts.dataRoot },
      )
      .catch(() => {});
    return { status: "error", inserted: totalInserted, badLines, reason: "read_or_write_failed" };
  } finally {
    await handle?.close().catch(() => {});
  }
}
