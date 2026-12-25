/**
 * Server-side 任务持久化层（V0.6）
 *
 * 数据布局：
 *
 *   data/
 *     tasks/
 *       <taskId>/
 *         meta.json ← 任务元信息、含 actions[] / mrs[] / gitBranches[]（写入 = tmp + fsync + 滚 .bak + rename）
 *         meta.json.bak ← 上一版有效 meta（只存通过 schema 校验的版本；启动时 meta.json 内容损坏则用它恢复）
 *         meta.json.invalid ← 恢复时被替换掉的坏原件（单槽、仅留给人工排查）
 *         events.jsonl ← 事件流、每行一条 JSON、追加写
 *         actions/ ← 每条 action 一个 artifact
 *           1-plan.md
 *           2-build.md
 *           3-review.md
 *           4-ship.md
 *           5-build.md ← 测试报 bug 后再次 build
 *           ...
 *           .revisions/ ← V0.5.12 「再聊聊」前的 snapshot、V0.6 按 actionId 分目录
 *             act_2/
 *               2026-05-25.md
 *         uploads/ ← 用户粘贴 / 拖的图片
 *           att_xxx.png
 *
 * V0.5 → V0.6 关键变化（不写 migration、老数据直接清空）：
 * - phase chain → action history（plan/build/review/ship/dev 自由触发；chat 走独立 mode、不在 actions[] 里）
 * - `phases` 三段位 → `actions[]` 数组（按时间正序、N 累计）
 * - artifact 命名 `01-plan.md` → `N-plan.md`（不前导 0、N 是 ActionRecord.n）
 * - `currentPhase` → `currentActionId`
 * - `TaskStatus` → `runStatus` + `repoStatus`（运行时 vs 业务）
 * - V0.5 的 `WorkflowId` 概念删除；`TaskMode` V0.6.0 砍了 / V0.6.0.1 又拉回来（chat 走独立通路、不复用 action 体系）
 *
 * V0.9.x 拆分（纯搬家零逻辑变更）：
 * - `task-fs-core.ts`：路径 / id / meta schema + 原子读写 / withTaskLock / 事件流 IO / hydrate（本文件与 task-artifacts 共用底座）
 * - `task-artifacts.ts`：上传图片 / artifact 读 / revisions 快照
 * - 本文件保留：boot recovery + 公开 CRUD（list / get / create / delete）+ 各类 meta patch API
 */

import { LruTtlMap } from "./lru-ttl-map";
import { createLogger } from "./logger";
import { invokeCloseTaskSession } from "./runner-shared";
import { accessSync, readFileSync, promises as fs } from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";

import type {
  ActionRecord,
  ActionStatus,
  ActionType,
  DevPushMode,
  GitBranchInfo,
  LastRewind,
  ModelSelection,
  MRRecord,
  NewTaskInput,
  RepoStatus,
  RunStatus,
  Task,
  TaskContextDoc,
  TaskContextDocType,
  TaskEvent,
  TaskSummary,
  TurnTokenUsage,
} from "@/lib/types";
import { OWNER_NOTE_TITLE, ownerNoteOverflow } from "@/lib/owner-note";
import { accumulateTokenUsage, shouldAttributeTurnToAction } from "@/lib/token-usage";
import { settleActiveTime } from "@/lib/action-active-time";
import { normalizeReqId } from "@/lib/req-id";
import { isPlaceholderChatTitle, mrTargetBranchOf } from "@/lib/task-display";
import {
  modelForProviderSwitch,
  isProviderSwitchLocked,
  providerRestsOnAnchorOnly,
  sessionAgentIdLooksAntigravity,
  sessionAgentIdLooksCustom,
} from "@/lib/agent-provider";
import { ANTIGRAVITY_PROVIDER_ID } from "@/lib/types";
import { stampActionsProviderForSwitch, LEGACY_UNKNOWN_PROVIDER } from "@/lib/task-model";
import {
  cleanupOrphanTaskWorktrees,
  computeNonGitRepoPaths,
  computeReadonlyRepoPaths,
  computeScriptRepoPaths,
  getTaskCwd,
  getTaskWorkRepoPaths,
  isWorktreeTask,
  removeTaskWorktrees,
  resolveTaskIsolateWorktree,
  syncTaskWorktreesToRepoPaths,
  type WorktreeTaskLike,
} from "./task-worktrees";
import { collectWorktreeRemoval, type DeleteWorktreeReport } from "@/lib/worktree-report";
import { sameRepoPathList } from "@/lib/path-utils";
import {
  BOOT_RECOVERY_ACTION_WAS_RUNNING_KEY,
  BOOT_RECOVERY_SUBKIND,
  BOOT_RECOVERY_TEXT,
} from "@/lib/stop-copy";
import { reapTaskOrphans } from "./kill-orphans";
import { maybeFireMidRunRotation, rotationUsageOf } from "./session-rotate";
import { maybeGcSdkStore } from "./sdk-store-gc";
import {
  cleanupCheckpointRefsForTask,
  cleanupCheckpointRefsFromManifest,
  filterCheckpointRepoPaths,
  resolveCheckpointRefManifestForDelete,
  type CheckpointRefManifest,
} from "./chat-checkpoint";
import { isAppUserDataPath } from "./app-data-dir";
import { dataRoot, writeFileFsynced } from "./data-root";
import { readSettingsFile } from "./settings-fs";
import { getEventRedactionReplacements } from "./event-secret-redact";
import {
  killStalePreview,
  stopPreviewsForTask,
} from "./preview-manager";
import type { CorruptTaskInfo } from "@/lib/corrupt-task";
import {
  DATA_DIR,
  DELETED_TOMBSTONE_FILE,
  META_BACKUP_FILE,
  META_FILE,
  META_INVALID_FILE,
  actionArtifactRelPath,
  appendEventLine,
  assembleTask,
  clearEventSeqCounter,
  ensureDataDir,
  exists,
  getTaskWorkspaceDir,
  hydrateTask,
  hydrateTaskSummary,
  hydrateTaskWithTailEvents,
  inspectMetaCorruptionSync,
  isValidMetaShape,
  newActionId,
  newContextDocId,
  newEventId,
  newTaskId,
  readEventsBefore,
  readMetaRaw,
  readMetaV06,
  readMetaV06EvidenceSync,
  restoreMetaFromBackup,
  sweepStaleMetaTmpFiles,
  taskDir,
  withTaskLock,
  prepareMetaWrite,
  readSessionAgentIdSync,
  sanitizeId,
  writeMeta,
  type TaskMetaV06,
} from "./task-fs-core";
import { failpoint } from "./failpoints";
import { readEventsOutline, type OutlineResult } from "./events-outline";
import { readRewindPoints } from "./chat-checkpoint";

const log = createLogger("task-fs");

/** 终态 task 上任何旧链的 action/runStatus 条件写都非法（finalize 走裸 set） */
const isTerminalRepoStatus = (repoStatus: RepoStatus): boolean =>
  repoStatus === "merged" || repoStatus === "abandoned";

/** Windows 长期句柄锁：fs.rm 的 maxRetries 扛不住，deleteTask 降级走 tombstone */
const isDeleteBusyError = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException)?.code;
  return (
    code === "EBUSY" ||
    code === "EPERM" ||
    code === "ENOTEMPTY" ||
    code === "EACCES"
  );
};

// ----------------- 仓库 flag 快照（只读 / 脚本仓）-----------------

type RepoFlagPaths = {
  readonly: string[] | undefined;
  script: string[] | undefined;
};

/**
 * 读 settings.repos 算「只读 / 脚本仓」快照。
 *
 * 返回三种结果：
 * - 对象：读到了（含 config.json 不存在 = 没配过仓）→ 无匹配时各自 undefined，表示「确认没有只读 / 脚本仓」；
 * - `null`：**读取出错**（Windows 杀软占用 / 手改 JSON 没写完 / 权限）。这不等于「没有只读仓」——
 *   以前把读失败转成空配置、`readonlyRepoPaths` 被写成 undefined 落进 meta，且快照之后不再重算，
 *   下游 submit-mr-guard / task-worktrees / task-changes 就永远当它是可写仓、「只读仓」标记被永久清掉。
 *   调用方必须区分处理（建任务重试、更新仓库保留 meta 里原值），参照 company-env-fs 对 error 状态「保留现状、不覆盖」的口径。
 */
const snapshotRepoFlagPaths = async (
  repoPaths: string[],
): Promise<RepoFlagPaths | null> => {
  // 没有仓库就没有「只读 / 脚本仓」可言：结果与 config 内容无关，不必读（config 读失败也不该挡住无仓的 chat）
  if (repoPaths.length === 0) return { readonly: undefined, script: undefined };
  const result = await readSettingsFile().catch(() => null);
  if (!result || result.status === "error") return null;
  const settings = result.status === "ok" ? result.settings : null;
  const repos = Array.isArray(settings?.repos) ? settings.repos : [];
  // config.json 里 repos 是宽松 JSON、只收带 path 的条目
  const entries = (repos as unknown[]).filter(
    (r): r is { path?: string; readonly?: boolean; scriptRepo?: boolean } =>
      !!r && typeof r === "object" && !Array.isArray(r),
  );
  return {
    readonly: computeReadonlyRepoPaths(repoPaths, entries),
    script: computeScriptRepoPaths(repoPaths, entries),
  };
};

/** 建任务读 config 失败后的重试间隔：杀软 / 同步盘的瞬时占用通常几十毫秒内释放 */
const REPO_FLAG_RETRY_DELAY_MS = 100;

/** 读快照；出错（null）→ 等一下重试一次（杀软 / 同步盘的瞬时占用通常几十毫秒内释放），仍失败返回 null */
const snapshotRepoFlagPathsWithRetry = async (
  repoPaths: string[],
): Promise<RepoFlagPaths | null> => {
  const first = await snapshotRepoFlagPaths(repoPaths);
  if (first) return first;
  await new Promise<void>((resolve) =>
    setTimeout(resolve, REPO_FLAG_RETRY_DELAY_MS),
  );
  return snapshotRepoFlagPaths(repoPaths);
};

/**
 * 建任务用：读 config 出错（null）→ 等一下重试一次；仍失败就抛 {@link SettingsUnreadableError}、不建任务。
 * 带着「空快照」建出的任务，只读仓标记会被永久清掉（快照之后不再重算），宁可让用户重试一次。
 */
const snapshotRepoFlagPathsForCreate = async (
  repoPaths: string[],
): Promise<RepoFlagPaths> => {
  const flags = await snapshotRepoFlagPathsWithRetry(repoPaths);
  if (!flags) throw new SettingsUnreadableError("创建任务");
  return flags;
};

/**
 * 更新仓库用（updateTaskFields 阶段 1 / setTaskRepoPaths）：**新加**的仓必须能确认只读标记。
 *
 * 为什么：读 config 失败时 {@link applyRepoFlagSnapshot} 只能「保留 meta 里原值」，而新加的仓在原值里没有记录——
 * 它会被当成可写仓，只读保护在不知情下被绕过（建任务那条路已经为此拒绝，更新这条路要同口径）。
 * 取舍：选「拒绝」而不是「新仓默认只读」——默认只读会让 agent 在用户刚选的目录里静默改不了文件，
 * 且快照之后不再重算、用户无从自行纠正；拒绝只让这一次修改失败（提示稍后重试），重试即恢复，影响更小。
 * 范围：只在确有新仓时才拒绝；只删 / 只换序没有「未知标记」，读不出来仍保留原值（不为此挡住用户的解绑操作）。
 *
 * @returns 有新仓 → 读到的快照（非 null，读不到已抛错；updateTaskFields 阶段 2 重读失败时拿它兜底）；无新仓 → null（不读 config）
 */
const requireRepoFlagsForAddedRepos = async (
  oldPaths: string[],
  nextPaths: string[],
): Promise<RepoFlagPaths | null> => {
  if (!nextPaths.some((p) => !oldPaths.includes(p))) return null;
  const flags = await snapshotRepoFlagPathsWithRetry(nextPaths);
  if (!flags) throw new SettingsUnreadableError("修改仓库");
  return flags;
};

/**
 * 更新仓库路径时应用快照：读到了（对象）→ 照常覆盖；读取出错（null）→ **保留 meta 里原值、不覆盖**
 * （只剔除已不在新 repoPaths 里的仓——仓都解绑了，它的标记留着没意义，也避免提示词里提到已解绑的仓）。
 * 与 company-env-fs 对 error 状态的口径一致：读不出来 ≠ 没配，不能拿空配置覆盖现状。
 * 仅适用于**没有新加仓**的更新：有新仓时调用方已先过 {@link requireRepoFlagsForAddedRepos}，读不出来在那里就拒绝了。
 * 调用前 `meta.repoPaths` 必须已是新值。
 */
const applyRepoFlagSnapshot = (
  meta: TaskMetaV06,
  flags: RepoFlagPaths | null,
): void => {
  if (flags) {
    meta.readonlyRepoPaths = flags.readonly;
    meta.scriptRepoPaths = flags.script;
    return;
  }
  console.warn(
    `[task-fs] 读 config.json 失败、保留任务里原有的只读 / 脚本仓标记（不覆盖）id=${meta.id}`,
  );
  const bound = new Set(meta.repoPaths);
  const prune = (old: string[] | undefined): string[] | undefined => {
    if (!old) return old;
    const kept = old.filter((p) => bound.has(p));
    if (kept.length === old.length) return old;
    return kept.length > 0 ? kept : undefined;
  };
  meta.readonlyRepoPaths = prune(meta.readonlyRepoPaths);
  meta.scriptRepoPaths = prune(meta.scriptRepoPaths);
};

// ----------------- 上下文文档（V0.3、V0.6 不变）-----------------

// 推断 contextDoc 类型
const inferContextDocType = (content: string): TaskContextDocType => {
  const t = content.trim();
  if (/^https?:\/\//i.test(t)) return "url";
  if (t.startsWith("/")) return "path";
  return "text";
};

// ----------------- 进程冷启动恢复 -----------------
//
// V0.6 改：扫 task 时按 runStatus 判 zombie（运行时状态、不是业务状态）。
// runStatus in (running, awaiting_user) 时进程重启 = agent 上下文丢、标 error。

const RECOVERY_FLAG = "__flowshipBootRecoveryPromiseV2__";

/**
 * deletion journal 目录（taskDir 外）。
 * tombstone 在 taskDir 内，rm 后会丢——refs 清单必须落盘在 dataRoot 下独立目录，
 * 崩溃任意点重启都能按 journal 完成遗留清理。
 *
 * 状态机（崩溃最终一致、每阶段可重入）：
 * 1. 写 journal phase=prepared（含 checkpointRefs）
 * 2. tombstone rename 成功 / 快速路径进入不可逆前 → 原子推进 phase=committed
 * 3. 清 refs（失败项写回 refsPending，不删 journal）
 * 4. rm taskDir（逻辑删除已 committed，目录可先删）
 * 5. refs 全部确认成功后才删 journal
 * boot：只执行 committed；prepared → 删 journal + warn（任务保留）。
 */
const DELETION_JOURNAL_DIR = "deletion-journal";

export const getDeletionJournalDir = (): string =>
  path.join(dataRoot(), DELETION_JOURNAL_DIR);

export const getDeletionJournalPath = (taskId: string): string =>
  path.join(getDeletionJournalDir(), `${taskId}.json`);

/**
 * 删除证据三态读——只有明确 ENOENT 才是 absent。
 * JSON 损坏 / EACCES / EBUSY / EIO → unknown（fail-closed，禁止当「不存在」）。
 */
export type DeletionEvidenceRead<T> =
  | { kind: "absent" }
  | { kind: "present"; value: T }
  | { kind: "unknown"; error: unknown };

/** journal 是否已有可前滚的完整恢复描述（非空 repoPaths 或确认零仓） */
export const hasDurableDeleteDescriptor = (
  manifest: CheckpointRefManifest,
): boolean =>
  (manifest.repoPaths?.length ?? 0) > 0 || manifest.confirmedEmpty === true;

/**
 * 测试注入：在真实 I/O 前抛错，模拟 journal/tombstone 的 EACCES/EIO。
 * 生产路径保持 null、零开销。
 */
type DeletionEvidenceReadOp =
  | "journalSync"
  | "journalAsync"
  | "tombstoneSync"
  | "tombstoneAsync";
let deletionEvidenceReadInjector:
  | ((op: DeletionEvidenceReadOp, filePath: string) => void)
  | null = null;

export const setDeletionEvidenceReadInjectorForTest = (
  fn: ((op: DeletionEvidenceReadOp, filePath: string) => void) | null,
): void => {
  deletionEvidenceReadInjector = fn;
};

const isEnoent = (err: unknown): boolean =>
  (err as NodeJS.ErrnoException)?.code === "ENOENT";

/**
 * deletion journal 完整 runtime schema——不用 TS cast 代替磁盘校验。
 * phase ∈ {prepared,committed}；checkpointRefs 元素须有 repoPath+refs[]；
 * repoPaths 须字符串数组；manifestPending/confirmedEmpty 类型正确。
 * 任何未知 phase / 字段形状 → null（调用方返 unknown、fail-closed）。
 */
const isJournalRefEntry = (e: unknown): boolean => {
  if (!e || typeof e !== "object") return false;
  const o = e as Record<string, unknown>;
  return (
    typeof o.repoPath === "string" &&
    Array.isArray(o.refs) &&
    o.refs.every((r) => typeof r === "string")
  );
};

const parseDeletionJournalValue = (
  parsed: unknown,
): CheckpointRefManifest | null => {
  if (!parsed || typeof parsed !== "object") return null;
  const o = parsed as Record<string, unknown>;
  if (typeof o.deletedAt !== "number" || !Number.isFinite(o.deletedAt)) {
    return null;
  }
  if (!Array.isArray(o.checkpointRefs) || !o.checkpointRefs.every(isJournalRefEntry)) {
    return null;
  }
  // phase 必须显式且合法——缺省 / typo（commited）一律非法
  if (o.phase !== "prepared" && o.phase !== "committed") return null;
  if (
    o.manifestPending !== undefined &&
    typeof o.manifestPending !== "boolean"
  ) {
    return null;
  }
  if (
    o.confirmedEmpty !== undefined &&
    typeof o.confirmedEmpty !== "boolean"
  ) {
    return null;
  }
  if (o.repoPaths !== undefined) {
    if (
      !Array.isArray(o.repoPaths) ||
      !o.repoPaths.every((p) => typeof p === "string")
    ) {
      return null;
    }
  }
  if (o.refsPending !== undefined) {
    if (
      !Array.isArray(o.refsPending) ||
      !o.refsPending.every(isJournalRefEntry)
    ) {
      return null;
    }
  }
  return {
    deletedAt: o.deletedAt,
    checkpointRefs: o.checkpointRefs as CheckpointRefManifest["checkpointRefs"],
    phase: o.phase,
    ...(o.refsPending
      ? {
          refsPending:
            o.refsPending as CheckpointRefManifest["refsPending"],
        }
      : {}),
    ...(o.manifestPending === true ? { manifestPending: true } : {}),
    ...(Array.isArray(o.repoPaths) ? { repoPaths: o.repoPaths as string[] } : {}),
    ...(o.confirmedEmpty === true ? { confirmedEmpty: true } : {}),
  };
};

/** 异步读 deletion journal（三态 + 完整 schema） */
export const readDeletionJournal = async (
  taskId: string,
): Promise<DeletionEvidenceRead<CheckpointRefManifest>> => {
  const p = getDeletionJournalPath(taskId);
  try {
    deletionEvidenceReadInjector?.("journalAsync", p);
    const raw = await fs.readFile(p, "utf-8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      console.error(
        `[task-fs] 读 deletion journal JSON 损坏 id=${taskId}`,
        err,
      );
      return { kind: "unknown", error: err };
    }
    const value = parseDeletionJournalValue(parsed);
    if (!value) {
      const err = new Error("invalid deletion journal schema");
      console.error(
        `[task-fs] 读 deletion journal schema 非法 id=${taskId}`,
        err,
      );
      return { kind: "unknown", error: err };
    }
    return { kind: "present", value };
  } catch (err) {
    if (isEnoent(err)) return { kind: "absent" };
    console.error(
      `[task-fs] 读 deletion journal 未知错误 id=${taskId}`,
      err,
    );
    return { kind: "unknown", error: err };
  }
};

/** 同步读 deletion journal（三态 + 完整 schema；HTTP 读闸用） */
const readDeletionJournalSync = (
  taskId: string,
): DeletionEvidenceRead<CheckpointRefManifest> => {
  const p = getDeletionJournalPath(taskId);
  try {
    deletionEvidenceReadInjector?.("journalSync", p);
    // 不用 existsSync：它对 EACCES 常返回 false（fail-open）
    const raw = readFileSync(p, "utf-8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      console.error(
        `[task-fs] sync 读 journal JSON 损坏 id=${taskId}`,
        err,
      );
      return { kind: "unknown", error: err };
    }
    const value = parseDeletionJournalValue(parsed);
    if (!value) {
      const err = new Error("invalid deletion journal schema");
      console.error(
        `[task-fs] sync 读 journal schema 非法 id=${taskId}`,
        err,
      );
      return { kind: "unknown", error: err };
    }
    return { kind: "present", value };
  } catch (err) {
    if (isEnoent(err)) return { kind: "absent" };
    console.error(
      `[task-fs] sync 读 journal 未知错误 id=${taskId}`,
      err,
    );
    return { kind: "unknown", error: err };
  }
};

/** 异步探针 tombstone（三态；仅 ENOENT → absent） */
export const probeDeleteTombstone = async (
  taskId: string,
): Promise<DeletionEvidenceRead<true>> => {
  const p = path.join(taskDir(taskId), DELETED_TOMBSTONE_FILE);
  try {
    deletionEvidenceReadInjector?.("tombstoneAsync", p);
    await fs.access(p);
    return { kind: "present", value: true };
  } catch (err) {
    if (isEnoent(err)) return { kind: "absent" };
    console.error(
      `[task-fs] tombstone access 未知错误 id=${taskId}`,
      err,
    );
    return { kind: "unknown", error: err };
  }
};

/** 同步探针 tombstone（三态） */
const probeDeleteTombstoneSync = (
  taskId: string,
): DeletionEvidenceRead<true> => {
  const p = path.join(taskDir(taskId), DELETED_TOMBSTONE_FILE);
  try {
    deletionEvidenceReadInjector?.("tombstoneSync", p);
    accessSync(p);
    return { kind: "present", value: true };
  } catch (err) {
    if (isEnoent(err)) return { kind: "absent" };
    console.error(
      `[task-fs] sync tombstone access 未知错误 id=${taskId}`,
      err,
    );
    return { kind: "unknown", error: err };
  }
};

/**
 * 原子写 deletion journal（同目录 tmp+rename）。
 * 须在写 tombstone / 清 refs / rm taskDir 之前调用；默认 phase=prepared。
 */
export const writeDeletionJournal = async (
  taskId: string,
  manifest: CheckpointRefManifest,
): Promise<void> => {
  const dir = getDeletionJournalDir();
  await fs.mkdir(dir, { recursive: true });
  const finalPath = getDeletionJournalPath(taskId);
  const tmpPath = path.join(
    dir,
    `.${taskId}.${process.pid}.${Date.now()}.tmp`,
  );
  const phase = manifest.phase ?? "prepared";
  const body = JSON.stringify({
    deletedAt: manifest.deletedAt,
    checkpointRefs: manifest.checkpointRefs,
    // 缺省 prepared——未显式 commit 前 boot 不得执行删除
    phase,
    ...(manifest.refsPending && manifest.refsPending.length > 0
      ? { refsPending: manifest.refsPending }
      : {}),
    // 清单未确认 / 仓路径快照——boot 前滚重建用
    ...(manifest.manifestPending ? { manifestPending: true } : {}),
    // 完整描述须在 commit 前持久化；非空才写入（空 = unknown）
    ...(manifest.repoPaths && manifest.repoPaths.length > 0
      ? { repoPaths: manifest.repoPaths }
      : {}),
    // 构建成功确认的零仓——与「空未知」区分
    ...(manifest.confirmedEmpty ? { confirmedEmpty: true } : {}),
  });
  try {
    // rename 之前 fsync(tmp)（Q9-04）：断电留下空 / 半截的 journal，这次删除就永久卡住——
    // readDeletionJournal 读到空文件 / 坏 JSON 是 unknown，recoverDeletionJournals 对 unknown 一律「本轮跳过、下次再试」，
    // 每次启动都 console.error，残留永远清不掉。删除是低频操作，fsync 的代价可以忽略。
    // 写 tmp 本身失败（ENOSPC 等）也要走下面的 catch 清掉 tmp，所以写在 try 里面
    await writeFileFsynced(tmpPath, body);
    // 测试：prepared / committed 写失败可分别注入
    await failpoint(
      phase === "committed"
        ? "deletionJournal.commit.beforeRename"
        : "deletionJournal.prepared.beforeRename",
    );
    await fs.rename(tmpPath, finalPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
};

/**
 * 原子推进 journal → committed（重写文件、tmp+rename）。
 * 快速物理删路径须在进入不可逆 refs/rm 之前调用。
 */
export const commitDeletionJournal = async (taskId: string): Promise<void> => {
  const journal = await readDeletionJournal(taskId);
  if (journal.kind === "absent") {
    throw new Error(
      `[task-fs] commitDeletionJournal: journal 不存在 id=${taskId}`,
    );
  }
  // unknown 禁止覆盖推进
  if (journal.kind === "unknown") {
    throw new Error(
      `[task-fs] commitDeletionJournal: journal 读未知 id=${taskId}`,
    );
  }
  await writeDeletionJournal(taskId, {
    ...journal.value,
    phase: "committed",
  });
};

/** 物理删 + refs 全确认后移除 journal（幂等） */
export const removeDeletionJournal = async (taskId: string): Promise<void> => {
  await fs.unlink(getDeletionJournalPath(taskId)).catch(() => {});
};

/**
 * 回滚未提交的删除意图——**只许删 prepared**。
 * committed journal 或 tombstone 任一证据在 → 保留、只前滚；绝不能因 taskDir 仍在就清掉 committed。
 */
export const rollbackDeletionJournalIfTaskDirRemains = async (
  taskId: string,
): Promise<void> => {
  if (!(await exists(taskDir(taskId)))) return;
  // tombstone 三态——unknown 禁止回滚（可能已提交）
  const tomb = await probeDeleteTombstone(taskId);
  if (tomb.kind === "unknown") {
    console.error(
      `[task-fs] rollback: tombstone 读未知、跳过回滚 id=${taskId}`,
      tomb.error,
    );
    return;
  }
  if (tomb.kind === "present") return;
  const journal = await readDeletionJournal(taskId);
  // unknown → 不删 journal（可能已 committed）
  if (journal.kind === "unknown") {
    console.error(
      `[task-fs] rollback: journal 读未知、跳过回滚 id=${taskId}`,
      journal.error,
    );
    return;
  }
  // phase 单调——committed 永不回滚；absent 无事可做
  if (journal.kind === "absent" || journal.value.phase === "committed") return;
  await removeDeletionJournal(taskId);
};

/**
 * 按 journal（优先）或 rewind_points 清 checkpoint refs，再 rm taskDir；
 * refs 未全成功 / manifestPending → 写回 pending 并保留 journal（只前滚）。
 * boot recovery / DELETE 后台共用——任意崩溃点重启后重入仍最终一致。
 */
export const recoverDeletedTaskArtifacts = async (
  taskId: string,
): Promise<void> => {
  const journalRead = await readDeletionJournal(taskId);
  // journal 读未知 → 本轮跳过，下次重试（不误删不误放）
  if (journalRead.kind === "unknown") {
    console.error(
      `[task-fs] recover: journal 读未知、本轮跳过 id=${taskId}`,
      journalRead.error,
    );
    return;
  }
  let journal: CheckpointRefManifest | null =
    journalRead.kind === "present" ? journalRead.value : null;
  let refsAllOk = true;

  // 清单未确认 → 先重建；无完整描述则停 pending，绝不 ok-empty
  if (journal?.manifestPending) {
    const rebuilt = await resolveCheckpointRefManifestForDelete(
      taskId,
      journal.repoPaths,
    );
    if (!rebuilt.ok) {
      console.error(
        `[task-fs] recover: manifest 仍 unknown/失败、继续 pending id=${taskId}: ${rebuilt.error}`,
      );
      // taskDir 若仍在则保留（meta/rewind 恢复源）；已 rm 则靠 journal.repoPaths
      return;
    }
    // 重建结果必须带完整描述（非空 repoPaths 或 confirmedEmpty）
    if (!hasDurableDeleteDescriptor(rebuilt.manifest)) {
      console.error(
        `[task-fs] recover: 重建结果无完整描述、继续 pending id=${taskId}`,
      );
      return;
    }
    journal = {
      ...rebuilt.manifest,
      phase: "committed",
      deletedAt: journal.deletedAt,
      manifestPending: undefined,
      repoPaths: rebuilt.manifest.repoPaths ?? journal.repoPaths,
      ...(rebuilt.manifest.confirmedEmpty ? { confirmedEmpty: true } : {}),
    };
    await writeDeletionJournal(taskId, journal);
  }

  if (journal) {
    try {
      const result = await cleanupCheckpointRefsFromManifest(taskId, journal);
      refsAllOk = result.allSucceeded;
      if (!result.allSucceeded) {
        // 失败项写回 journal，禁止 catch 后假成功删清单
        await writeDeletionJournal(taskId, {
          ...journal,
          phase: "committed",
          refsPending: result.pending,
        });
      }
    } catch (err) {
      refsAllOk = false;
      console.warn(
        `[task-fs] recover: journal 清 refs 失败 id=${taskId}`,
        err,
      );
    }
  } else {
    // 无 journal（旧 tombstone / committed journal 补写失败）：趁 taskDir 还在读 / 扫
    try {
      const result = await cleanupCheckpointRefsForTask(taskId);
      refsAllOk = result.allSucceeded;
      // tombstone 在而 journal 缺——清 refs 失败也不得「假装完成」
      if (!result.allSucceeded) {
        const meta = await readMetaV06(taskId).catch(() => null);
        await writeDeletionJournal(taskId, {
          deletedAt: Date.now(),
          checkpointRefs: [],
          phase: "committed",
          manifestPending: true,
          repoPaths: meta
            ? await filterCheckpointRepoPaths(meta.repoPaths, meta.nonGitRepoPaths)
            : [],
        });
      }
    } catch (err) {
      refsAllOk = false;
      console.warn(
        `[task-fs] recover: rewind_points 清 refs 失败 id=${taskId}`,
        err,
      );
    }
  }
  const dir = taskDir(taskId);
  if (await exists(dir)) {
    await fs.rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
  // refs 未全确认或 manifest 未确认 → 保留 journal 供二次 boot 重试
  if (refsAllOk) {
    const still = await readDeletionJournal(taskId);
    if (still.kind === "unknown") {
      console.error(
        `[task-fs] recover: 收尾读 journal 未知、保留 id=${taskId}`,
        still.error,
      );
      return;
    }
    if (still.kind === "absent" || !still.value.manifestPending) {
      await removeDeletionJournal(taskId);
    }
  }
};

/**
 * 扫 deletion-journal/——执行 committed；
 * prepared + 无 tombstone → 丢弃；prepared + tombstone 在 → 按 committed 前滚（tombstone rename 即提交点）。
 */
const recoverDeletionJournals = async (): Promise<void> => {
  const journalDir = getDeletionJournalDir();
  let names: string[];
  try {
    const entries = await fs.readdir(journalDir, { withFileTypes: true });
    names = entries
      .filter((e) => e.isFile() && e.name.endsWith(".json"))
      .map((e) => e.name.replace(/\.json$/, ""));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    console.warn("[task-fs] journal 清扫: 读目录失败", err);
    return;
  }
  for (const taskId of names) {
    try {
      const journalRead = await readDeletionJournal(taskId);
      // unknown → 本轮跳过该 task，下次重试
      if (journalRead.kind === "unknown") {
        console.error(
          `[task-fs] journal 清扫: 读未知、本轮跳过 id=${taskId}`,
          journalRead.error,
        );
        continue;
      }
      if (journalRead.kind === "absent") continue;
      let journal = journalRead.value;
      if (journal.phase !== "committed") {
        const tomb = await probeDeleteTombstone(taskId);
        if (tomb.kind === "unknown") {
          console.error(
            `[task-fs] journal 清扫: tombstone 读未知、本轮跳过 id=${taskId}`,
            tomb.error,
          );
          continue;
        }
        if (tomb.kind === "present") {
          // tombstone rename 即提交点——journal 仍 prepared / 缺 committed 补写 → 前滚
          console.warn(
            `[task-fs] prepared journal + tombstone → 按 committed 前滚 id=${taskId}`,
          );
          journal = { ...journal, phase: "committed" };
          await writeDeletionJournal(taskId, journal);
        } else {
          // prepared 且无 tombstone = 删除从未提交——丢弃 journal，任务保留
          console.warn(
            `[task-fs] prepared journal 未提交、丢弃 id=${taskId}`,
          );
          await removeDeletionJournal(taskId);
          continue;
        }
      }
      await recoverDeletedTaskArtifacts(taskId);
      const still = await readDeletionJournal(taskId);
      if (still.kind === "unknown") {
        console.error(
          `[task-fs] journal 清扫: 收尾读未知 id=${taskId}`,
          still.error,
        );
      } else if (still.kind === "present") {
        console.warn(
          `[task-fs] journal 清扫: refs/manifest 仍 pending、下次再试 id=${taskId}`,
        );
      } else {
        log.info(`journal 清扫: 已完成 id=${taskId}`);
      }
    } catch (err) {
      console.warn(
        `[task-fs] journal 清扫失败（下次启动再试）id=${taskId}`,
        err,
      );
    }
  }
};

/** 目录名是否满足 task id 白名单（与 `taskDir()` / `sanitizeId` 同一口径，不另抄一份正则） */
const isValidTaskDirName = (name: string): boolean => {
  try {
    sanitizeId(name);
    return true;
  } catch {
    return false;
  }
};

/**
 * 列出 `tasks/` 下的**合法任务目录 id**（readdir + isDirectory + id 白名单）。
 *
 * 为什么：用户 / 备份脚本会在 `tasks/` 里放 `abc copy`、`abc.bak` 这类目录。
 * 以前三处扫描（tombstone 清扫 / boot recovery / listTasksWithCorrupt）都把目录名直接当 id，
 * 一进 `taskDir()` 就在白名单校验处抛错——boot recovery 整体 reject 被顶层 `.catch` 吞掉、promise 还已缓存不重试
 * （僵尸 running 任务不标 error、孤儿 worktree 不清、SDK store GC 不跑），`/api/tasks` 直接 500、侧栏整个为空。
 * 这里统一滤掉不合法的目录名（不是任务、不碰也不删）；readdir 本身失败仍抛给调用方，各自按原口径处理。
 */
export const listTaskDirIds = async (): Promise<string[]> => {
  const entries = await fs.readdir(DATA_DIR, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() && isValidTaskDirName(e.name))
    .map((e) => e.name);
};

/**
 * 清扫 deleteTask 降级留下的 tombstone 目录。
 * 只删带 `.deleted-tombstone` 的——tasks 下 bench/fixture 等手工目录绝不能误删。
 * rm 前先清 checkpoint refs（journal 优先，否则 rewind_points）。
 * 重启后句柄通常已释放，fs.rm 多数能成功；失败 warn 留给下次启动。
 */
const cleanupTombstonedTaskDirs = async (): Promise<void> => {
  // 先扫 taskDir 外的 journal（覆盖「tombstone 已写、refs 未清、进程退出」）
  await recoverDeletionJournals();

  let ids: string[];
  try {
    ids = await listTaskDirIds();
  } catch (err) {
    console.warn("[task-fs] tombstone 清扫: 读 DATA_DIR 失败", err);
    return;
  }
  for (const name of ids) {
    // 每个 id 单独兜底：一个目录出意外（探针 / 清扫抛错）不能拖垮其余目录、更不能让 boot recovery 整体中止
    try {
      const tomb = await probeDeleteTombstone(name);
      // unknown → 跳过本轮（不误删）
      if (tomb.kind === "unknown") {
        console.error(
          `[task-fs] tombstone 清扫: access 未知、本轮跳过 id=${name}`,
          tomb.error,
        );
        continue;
      }
      if (tomb.kind === "absent") continue;
      // journal 路径已在 recoverDeletionJournals 处理过则目录应已消失；残留 = 无 journal 遗留
      await recoverDeletedTaskArtifacts(name);
      log.info(`tombstone 清扫: 已删 id=${name}`);
    } catch (err) {
      console.warn(
        `[task-fs] tombstone 清扫失败（下次启动再试）id=${name}`,
        err,
      );
    }
  }
};

// ----------------- boot recovery：失败的 id 只重试它自己 -----------------
//
// ensureBootRecovery 整进程只缓存一个 promise（RECOVERY_FLAG，很多测试直接塞 Promise.resolve() 跳过恢复，契约不能动），
// 以前某个任务恢复时的瞬时失败（Windows 杀软占着 meta.json / EBUSY / 追加事件失败 / readdir(DATA_DIR) 失败）
// = 本进程内永久跳过：那个僵尸 running 任务只能等下次重启才被标 error，侧栏一直转圈。
// 现在失败的 id 记进全局失败表，冷却期后由 ensureBootRecovery 的后续调用在后台**只重试这些 id**（成功的不重做）。
// 重试比首轮多两道闸，因为此刻本进程里可能已经有 run 在跑，首轮「没有任何读写在跑」的前提不再成立：
//   ① 持任务锁、锁内重读 meta；② 只处理 meta.updatedAt < 本进程 boot 时刻的僵尸——本进程里任何 run 的启动
//   （setTaskRunStatus / appendAction…）都会写 meta 把 updatedAt 推到 boot 之后，所以这条判据不会误杀新 run。
// 重试**不**重做首轮的收尾（孤儿 worktree 清扫 / 预览进程清理 / SDK store GC）：它们对「当时的活任务集合」敏感、
// 事后补做有误删本进程新资源的风险，留给下次启动。

const RECOVERY_RETRY_KEY = "__flowshipBootRecoveryRetryV1__";
/** 失败后多久才允许下一轮重试（列表 2s 轮询一次，不能每次都重试） */
const RECOVERY_RETRY_COOLDOWN_MS = 30_000;
/** 每个 id 最多再试几次，超过放弃（日志说明、等下次启动） */
const RECOVERY_RETRY_MAX_ATTEMPTS = 3;

type BootRetryState = {
  /** 恢复没做成的任务 id → 已重试次数 */
  failed: Map<string, number>;
  /** 顶层 readdir(DATA_DIR) 失败：首轮整体没跑，重试时重新列目录 */
  listFailed: boolean;
  /** 本进程 boot recovery 开始的时刻：重试只处理 updatedAt 早于它的僵尸 */
  bootAt: number;
  lastAttemptAt: number;
  sweeping: boolean;
};

const getBootRetryState = (): BootRetryState => {
  const g = globalThis as unknown as Record<string, BootRetryState | undefined>;
  return (g[RECOVERY_RETRY_KEY] ??= {
    failed: new Map(),
    listFailed: false,
    bootAt: Date.now(),
    lastAttemptAt: 0,
    sweeping: false,
  });
};

/** 单任务恢复结果 */
type RecoverTaskResult = {
  /** 算「存活」（清孤儿 worktree 时保守保留；读不了状态的也算） */
  live: boolean;
  /** 把 running 僵尸标成了 error */
  recovered: boolean;
  /** 瞬时失败、没处理完 → 记进失败表稍后重试 */
  retry: boolean;
};

/**
 * 把 running 僵尸标 error：先追加 error 事件、再改 meta。失败返回 false（调用方记失败表重试）。
 * 注意：事件追加成功而写 meta 失败时，重试会再追加一条同文案事件（双重故障、极少见，接受）。
 */
const markZombieTaskError = async (id: string, meta: TaskMetaV06): Promise<boolean> => {
  // 翻 error 之前先看一眼：当前 action 是不是真的在 running（R21-03）。
  // 已交卷（awaiting_ack）后发一次性问答时任务级 runStatus 也是 running，重启会把已交卷的 action 一并翻成 error，
  // 但它不是被「打断」的——前端「继续上次 Action」据此标记排除它，免得点一下把已完成的 action 整个重跑。
  const actionWasRunning =
    meta.actions.find((a) => a.id === meta.currentActionId)?.status === "running";
  // 写 error 事件 + 标 runStatus=error
  const event: TaskEvent = {
    id: newEventId(),
    ts: Date.now(),
    kind: "error",
    // task / chat 共用：文案单一来源 lib/stop-copy（D8-06，与停止确认框 / 停止后 info 同一说法）
    text: BOOT_RECOVERY_TEXT,
    // 机器标记：前端「继续上次 Action」据此认出「被重启打断」的失败（不改文案、不加 actionId，避免改变既有展示）
    meta: {
      subkind: BOOT_RECOVERY_SUBKIND,
      [BOOT_RECOVERY_ACTION_WAS_RUNNING_KEY]: actionWasRunning,
    },
  };
  try {
    await appendEventLine(id, event);
  } catch (err) {
    console.warn(
      `[task-fs] boot recovery: 追加 error 事件失败 id=${id}`,
      err,
    );
    return false;
  }

  // 进程死前最后一次落盘时刻：必须在下一行覆盖 updatedAt 之前取
  const lastWriteAt = meta.updatedAt;
  meta.runStatus = "error";
  meta.updatedAt = event.ts;
  // 当前 action 如果在跑、标 error
  if (meta.currentActionId) {
    const action = meta.actions.find((a) => a.id === meta.currentActionId);
    if (action && (action.status === "running" || action.status === "awaiting_ack")) {
      // 真实停止时刻未知（重启前的空档可能关过机 / 合过盖）：运行时长只结算到最后一次落盘，
      // 宁可低估也不让关机空档把耗时统计灌成离群值
      const settled = settleActiveTime(action, "error", event.ts, lastWriteAt);
      if (settled) Object.assign(action, settled);
      action.status = "error";
      action.endedAt = event.ts;
    }
  }
  try {
    await writeMeta(meta);
    return true;
  } catch (err) {
    console.warn(`[task-fs] boot recovery: 写 meta 失败 id=${id}`, err);
    return false;
  }
};

// 单个任务目录的恢复流程（提成函数：调用方每个 id 单独 try/catch，一个坏目录不能让整轮恢复中止）
const recoverOneTask = async (id: string): Promise<RecoverTaskResult> => {
  if (await exists(path.join(taskDir(id), DELETED_TOMBSTONE_FILE))) {
    return { live: false, recovered: false, retry: false };
  }
  // 崩溃遗留的 meta.json.tmp.* / meta.json.bak.tmp.*（超过 1 小时、文件名精确匹配）顺手清掉；绝不抛、不动正式文件
  await sweepStaleMetaTmpFiles(id);
  // meta.json 内容损坏（崩溃留下空文件 / 降级后新枚举读不了）且 meta.json.bak 有效 → 先用 .bak 恢复，
  // 再走下面的正常 recovery（恢复出来的 meta 若还是 running 照样会被标 error）。
  // 放在启动期而不是每次读时回落：此刻没有任何读写在跑，不会覆盖用户手改到一半的 meta；
  // 没有 .bak / 恢复失败则原样往下走（读不出来 → 当存活、由 listTasksWithCorrupt 暴露）。
  await restoreMetaFromBackup(id).catch(() => undefined);
  let raw: unknown | null;
  try {
    raw = await readMetaRaw(id);
  } catch (err) {
    console.warn(`[task-fs] boot recovery: 读 meta 失败 id=${id}`, err);
    return { live: true, recovered: false, retry: true };
  }
  if (!raw) return { live: false, recovered: false, retry: false };
  if (!isValidMetaShape(raw)) {
    // V0.5 残留 / schema 破损 → 不参与 recovery
    return { live: true, recovered: false, retry: false };
  }

  const meta = raw;
  const live = meta.repoStatus !== "merged" && meta.repoStatus !== "abandoned";
  // V0.11.1：awaiting_user 不再标 error——这是新模型的正常静息态（agent 答完 / 交卷完
  // run 已自然结束、没有「断掉的连接」可言）。会话内存虽丢、但 sessionAgentId 落盘了、
  // 用户下一步操作（再聊聊 / 答弹窗 / 发消息 / 续用推进）会 Agent.resume 无缝接回。
  // 只有 running（run 真在跑时进程死了）才是僵尸、标 error。
  if (meta.runStatus !== "running") return { live, recovered: false, retry: false };

  const ok = await markZombieTaskError(id, meta);
  return { live, recovered: ok, retry: !ok };
};

/** 重试单个 id：持锁、锁内重读；返回 true = 已了结（不必再试），false = 仍失败 */
const retryRecoverOneTask = (id: string, bootAt: number): Promise<boolean> =>
  withTaskLock(id, async () => {
    if (await exists(path.join(taskDir(id), DELETED_TOMBSTONE_FILE))) return true;
    let raw: unknown | null;
    try {
      raw = await readMetaRaw(id);
    } catch (err) {
      console.warn(`[task-fs] boot recovery: 读 meta 失败 id=${id}（重试）`, err);
      return false;
    }
    if (!raw || !isValidMetaShape(raw)) return true;
    if (raw.runStatus !== "running") return true;
    // 本进程 boot 之后又被写过 = run 已在本进程里启动，不是上个进程留下的僵尸，别误杀
    if (raw.updatedAt >= bootAt) return true;
    const ok = await markZombieTaskError(id, raw);
    if (ok) log.info(`boot recovery 重试：已把僵尸 task 标为 error id=${id}`);
    return ok;
  });

const retryFailedBootRecovery = async (st: BootRetryState): Promise<void> => {
  if (st.listFailed) {
    let ids: string[];
    try {
      ids = await listTaskDirIds();
    } catch (err) {
      console.warn("[task-fs] boot recovery 重试: 读 DATA_DIR 仍失败（下个冷却期再试）", err);
      return;
    }
    st.listFailed = false;
    // 首轮整体没跑：每个目录都是「没处理过」，并入失败表（已有的计数保留）
    for (const id of ids) if (!st.failed.has(id)) st.failed.set(id, 0);
  }
  for (const [id, attempts] of [...st.failed]) {
    let done = false;
    try {
      done = await retryRecoverOneTask(id, st.bootAt);
    } catch (err) {
      console.warn(`[task-fs] boot recovery 重试: 处理任务目录失败 id=${id}`, err);
    }
    if (done) {
      st.failed.delete(id);
    } else if (attempts + 1 >= RECOVERY_RETRY_MAX_ATTEMPTS) {
      st.failed.delete(id);
      console.warn(`[task-fs] boot recovery 重试: id=${id} 已重试 ${RECOVERY_RETRY_MAX_ATTEMPTS} 次仍失败，放弃（下次启动再恢复）`);
    } else {
      st.failed.set(id, attempts + 1);
    }
  }
};

/** ensureBootRecovery 后续调用的入口：有失败项且过了冷却期才在后台起一轮（单飞、不挡调用方、永不抛） */
const scheduleBootRecoveryRetry = (): void => {
  const st = (globalThis as unknown as Record<string, BootRetryState | undefined>)[RECOVERY_RETRY_KEY];
  if (!st || st.sweeping || (st.failed.size === 0 && !st.listFailed)) return;
  const now = Date.now();
  if (now - st.lastAttemptAt < RECOVERY_RETRY_COOLDOWN_MS) return;
  st.sweeping = true;
  st.lastAttemptAt = now;
  void retryFailedBootRecovery(st)
    .catch((err) => console.warn("[task-fs] boot recovery 重试顶层异常（已吞）：", err))
    .finally(() => {
      st.sweeping = false;
    });
};

/**
 * 旧版明文 tool-outputs 的一次性脱敏迁移（后台、有预算、失败吞掉；细节见 tool-result-persist.migrateLegacyToolOutputs）。
 * 动态 import：tool-result-persist 静态依赖 task-stream，而 task-stream 依赖本文件（静态会成环，同 closeTaskSession 的写法）。
 * 没有已知凭据时连 import 都不做——测试 / 没配 key 的机器零开销，也不会在测试收尾后还有悬空的 import。
 */
const scheduleLegacyToolOutputMigration = (ids: string[]): void => {
  try {
    if (ids.length === 0 || getEventRedactionReplacements().length === 0) return;
  } catch {
    return;
  }
  void import("./tool-result-persist")
    .then((m) => m.migrateLegacyToolOutputs(ids))
    .then((r) => {
      if (r.filesRewritten > 0) {
        log.info(`旧 tool-output 脱敏迁移：检查 ${r.filesChecked} 个文件、改写 ${r.filesRewritten} 个${r.budgetExhausted ? "（预算用完、其余下次启动继续）" : ""}`);
      }
    })
    .catch((err) => console.warn("[task-fs] 旧 tool-output 脱敏迁移失败（已吞）：", err));
};

const runBootRecovery = async (): Promise<void> => {
  const retry = getBootRetryState();
  retry.bootAt = Date.now();
  retry.lastAttemptAt = retry.bootAt;
  retry.failed.clear();
  retry.listFailed = false;
  await ensureDataDir();
  // 先清 tombstone 残留（句柄已随进程重启释放），再扫 zombie runStatus
  await cleanupTombstonedTaskDirs();

  let ids: string[];
  try {
    ids = await listTaskDirIds();
  } catch (err) {
    console.warn("[task-fs] boot recovery: 读 DATA_DIR 失败", err);
    retry.listFailed = true; // 首轮整体没跑：冷却期后重新列目录再补
    return;
  }

  let recovered = 0;
  // V0.10：顺路收集「存活 task」id（meta 读得到、且未终结）——扫完清孤儿 worktree 用。
  // meta 破损的保守当存活（读不出 repoStatus、宁可留着不误删）。
  // 含 tombstone 的目录一律跳过（清扫失败残留时不能当存活、也不能写 boot-recovery error）。
  const liveTaskIds = new Set<string>();
  const BOOT_RECOVERY_CONCURRENCY = 8;
  let bootCursor = 0;
  const runBootWorker = async (): Promise<void> => {
    while (bootCursor < ids.length) {
      const id = ids[bootCursor++]!;
      try {
        const r = await recoverOneTask(id);
        if (r.live) liveTaskIds.add(id);
        if (r.recovered) recovered++;
        if (r.retry) retry.failed.set(id, 0);
      } catch (err) {
        // 兜底：流程里任何没被内层 try 接住的意外都只影响这一个目录。
        // 读不了状态的保守当存活（与「读 meta 失败」同口径：宁可留着孤儿 worktree 也不误删）
        console.warn(`[task-fs] boot recovery: 处理任务目录失败（跳过）id=${id}`, err);
        liveTaskIds.add(id);
        retry.failed.set(id, 0);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(BOOT_RECOVERY_CONCURRENCY, ids.length) }, () => runBootWorker()),
  );

  if (recovered > 0) {
    log.info(`boot recovery: 标记 ${recovered} 个僵尸 task 的 runStatus 为 error`);
  }

  // V0.10：清孤儿 worktree（task 被删 / 终结但清理没跑成的残留）、best-effort 不抛
  await cleanupOrphanTaskWorktrees(liveTaskIds);

  // V0.10.1：杀上一次进程遗留的预览 dev server（内存 slot 已丢、进程还占端口）、pidfile 兜底
  await killStalePreview().catch(() => {});

  // 2026-09-04 OOM 根治：SDK JSONL store 瘦身（只删孤儿 agent 行、活的不动）。
  // 扔后台跑、不挡启动（GC 流式实现，自己不爆堆）；失败内部吞掉。
  maybeGcSdkStore();

  // 旧版明文 tool-outputs 的一次性脱敏迁移：同样扔后台、不挡启动
  scheduleLegacyToolOutputMigration(ids);
};

const ensureBootRecovery = async (): Promise<void> => {
  const g = globalThis as unknown as Record<string, Promise<void> | undefined>;
  if (g[RECOVERY_FLAG]) {
    await g[RECOVERY_FLAG];
    // 首轮有没做成的 id → 冷却期后在后台只重试它们（不挡本次调用）
    scheduleBootRecoveryRetry();
    return;
  }
  // 测试进程摸到桌面包的数据目录：恢复动作（把 running 的聊天标 error / 清 worktree / 杀预览进程 /
  // GC SDK store）全是破坏性的，一律不做。正常情况下 vitest 的 setupFiles 已把 FLOWSHIP_DATA_DIR
  // 隔离到临时目录、根本走不到这里；这是第二层——隔离被绕过（换了配置、某个测试显式指向真实目录）
  // 时的最后一道闸（2026-10-09 事故：agent shell 继承了正式数据目录，跑测试误标了别的聊天）。
  if (process.env.VITEST && isAppUserDataPath(DATA_DIR)) {
    console.warn(
      `[task-fs] boot recovery 已跳过：测试进程指向了桌面包的数据目录（${DATA_DIR}），不动用户的真实数据`,
    );
    g[RECOVERY_FLAG] = Promise.resolve();
    return;
  }
  const promise = runBootRecovery().catch((err) => {
    console.error("[task-fs] boot recovery 顶层异常（已吞）：", err);
  });
  g[RECOVERY_FLAG] = promise;
  await promise;
};

// ----------------- 公开 API：list / get / create / delete -----------------

/**
 * TaskVisibility——DeleteEvidence 与对外可见性分离。
 * - deleted：committed journal / tombstone present（不可逆终态）
 * - unavailable：证据 unknown（EACCES/EIO/schema 非法）或 meta 读未知
 * - readable：删除证据明确非终态，且 meta 非 unknown
 * list/detail 对 deleted/unavailable 均 fail-closed 隐藏；HTTP 语义再分流 410 vs 503。
 */
export type TaskVisibility = "readable" | "deleted" | "unavailable";

/**
 * getTaskVisibility 的带原因版本（逻辑原样、只多回一个 `metaUnknown`）。
 * metaUnknown=true 表示 unavailable 的**唯一**原因是 meta 读 unknown（删除证据都明确非终态）——
 * listTasksWithCorrupt 据此把「meta 损坏导致消失」的任务单独暴露，而不必重复探测删除证据
 * （重复探测会让测试里的一次性注入 / 日志翻倍）。
 */
const evaluateTaskVisibility = (
  taskId: string,
): { visibility: TaskVisibility; metaUnknown: boolean } => {
  const tomb = probeDeleteTombstoneSync(taskId);
  if (tomb.kind === "unknown") {
    console.error(
      `[task-fs] getTaskVisibility: tombstone 未知 → unavailable id=${taskId}`,
      tomb.error,
    );
    return { visibility: "unavailable", metaUnknown: false };
  }
  if (tomb.kind === "present") return { visibility: "deleted", metaUnknown: false };

  const journal = readDeletionJournalSync(taskId);
  if (journal.kind === "unknown") {
    console.error(
      `[task-fs] getTaskVisibility: journal 未知 → unavailable id=${taskId}`,
      journal.error,
    );
    return { visibility: "unavailable", metaUnknown: false };
  }
  if (journal.kind === "present" && journal.value.phase === "committed") {
    return { visibility: "deleted", metaUnknown: false };
  }

  // 删除证据 absent（或 prepared）时，meta unknown → unavailable（临时 I/O / schema）
  const meta = readMetaV06EvidenceSync(taskId);
  if (meta.kind === "unknown") {
    console.error(
      `[task-fs] getTaskVisibility: meta 未知 → unavailable id=${taskId}`,
      meta.error,
    );
    return { visibility: "unavailable", metaUnknown: true };
  }
  return { visibility: "readable", metaUnknown: false };
};

export const getTaskVisibility = (taskId: string): TaskVisibility =>
  evaluateTaskVisibility(taskId).visibility;

/**
 * 统一读提交闸（同步）——visibility !== readable 即隐藏。
 * list / get-tail / events / watch bootstrap 在最后一个 await 后、返回前调用。
 */
export const assertTaskReadable = (taskId: string): boolean =>
  getTaskVisibility(taskId) === "readable";

/** list 循环结束后最终过滤（防 A push 后 await B 期间 A 被删仍回灌） */
export const filterCommittedReads = <T extends { id: string }>(
  items: T[],
): T[] => items.filter((item) => assertTaskReadable(item.id));

/**
 * 按 TaskVisibility 映射 HTTP——deleted→410、unavailable→503、其余 not_found→404。
 */
export const taskVisibilityErrorResponse = (taskId: string): NextResponse => {
  const v = getTaskVisibility(taskId);
  if (v === "deleted") {
    return NextResponse.json({ error: "task_deleted" }, { status: 410 });
  }
  if (v === "unavailable") {
    return NextResponse.json(
      { error: "temporarily_unavailable" },
      { status: 503 },
    );
  }
  return NextResponse.json({ error: "not_found" }, { status: 404 });
};

/**
 * HTTP 提交点同步可读性复查——async helper 返回后、NextResponse.json 之前调用。
 * helper 内 guard 是防御层；此处才是对外线性化点（防 helper resolve → route continuation 空隙）。
 */
export const commitReadableTaskResponse = (
  taskId: string,
  buildJson: () => unknown,
): NextResponse => {
  const v = getTaskVisibility(taskId);
  if (v !== "readable") {
    return taskVisibilityErrorResponse(taskId);
  }
  return NextResponse.json(buildJson());
};

/**
 * taskDir 存在性三态——仅明确 ENOENT 为 absent。
 * 目录在即 present（即使 meta 损坏/unknown——仍须进事务并 keep pending）。
 * meta 可读性由 prepareDeleteManifest / buildCheckpointRefManifest 三态处理。
 */
export const probeTaskDurablePresence = async (
  taskId: string,
): Promise<"absent" | "present" | "unknown"> => {
  try {
    await fs.access(taskDir(taskId));
    return "present";
  } catch (err) {
    if (isEnoent(err)) return "absent";
    console.error(
      `[task-fs] probeTaskDurablePresence: taskDir 未知 id=${taskId}`,
      err,
    );
    return "unknown";
  }
};

/**
 * list / board 最终数组在 Response 前再 filter 一次（同步、无 await）。
 */
export const commitReadableTaskListResponse = <T extends { id: string }>(
  items: T[],
  wrap: (filtered: T[]) => unknown,
): NextResponse => NextResponse.json(wrap(filterCommittedReads(items)));

/**
 * 处理某个任务目录时出了意外（读 meta 的 I/O 失败 / hydrate 抛错…）→ 给列表补一条 `read_error` 的 corrupt 条目，
 * 别让任务从侧栏静默消失、用户却不知道它还在磁盘上。
 * reason 只含 errno / 异常类名：`err.message` 可能夹带 meta 文件内容片段（readMetaRaw 的解析失败消息会回显前 200 字符），
 * 与 CorruptTaskInfo 「不回显文件内容」的约定一致。`read_error` 的展示文案本身就说「可能只是暂时读取失败」，不承诺自动恢复。
 */
const unreadableTaskInfo = (id: string, err: unknown): CorruptTaskInfo => {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  const kind = typeof code === "string" && code ? code : err instanceof Error ? err.name : typeof err;
  return {
    id,
    kind: "read_error",
    reason: `处理该任务目录时出错（${kind}）`,
    metaPath: path.join(taskDir(id), META_FILE),
    backupValid: false,
  };
};

/**
 * 列表 + 「损坏的任务」。
 *
 * 为什么另给 corrupt 数组、而不是把损坏任务塞进 tasks：tasks 会被所有权 / boot recovery /
 * 飞书桥接 / 搜索等逻辑当真任务遍历，混进假任务（没有可信的 runStatus / repoPaths）会被误用。
 * 损坏任务只在这里单独带出 {id, kind, reason, metaPath, backupValid}，UI 自己决定怎么展示。
 *
 * 只有「删除证据都明确非终态、且唯一原因是 meta 读 unknown」的目录才进 corrupt：
 * 已删除 / 删除证据读不了 / 没有 meta.json 的目录仍按原样静默隐藏。
 */
export const listTasksWithCorrupt = async (): Promise<{
  tasks: TaskSummary[];
  corrupt: CorruptTaskInfo[];
}> => {
  await ensureBootRecovery();
  await ensureDataDir();
  // 只取合法 id 的目录（`abc copy` / `abc.bak` 这类手工目录不是任务，以前会在 taskDir() 白名单处抛错 → 整个列表 500）
  const ids = await listTaskDirIds();

  type ListSlotResult =
    | { kind: "summary"; summary: TaskSummary }
    | { kind: "corrupt"; info: CorruptTaskInfo }
    | null;
  const slots: ListSlotResult[] = new Array(ids.length).fill(null);
  const LIST_TASKS_CONCURRENCY = 8;
  let listCursor = 0;
  const runListWorker = async (): Promise<void> => {
    while (listCursor < ids.length) {
      const idx = listCursor++;
      const id = ids[idx]!;
      // 每个 id 单独兜底：一个目录出意外（探针 / meta 形状畸形致 hydrate 抛错…）只让它自己从列表消失，
      // 不能让 /api/tasks 整体 500、侧栏整个为空
      try {
        // 双保险：tombstone / committed journal 存在一律 skip
        const gate = evaluateTaskVisibility(id);
        if (gate.visibility !== "readable") {
          // 以前这里直接 continue——meta 损坏的任务从侧栏静默消失、用户不知道它还在磁盘上
          if (gate.metaUnknown) {
            const info = inspectMetaCorruptionSync(id);
            if (info) slots[idx] = { kind: "corrupt", info };
          }
          continue;
        }
        let raw: unknown | null;
        try {
          raw = await readMetaRaw(id);
        } catch (err) {
          console.warn(`[task-fs] listTasks: 读 meta 失败 id=${id}`, err);
          // 不静默丢：进 corrupt（read_error），侧栏能提示「它还在、只是暂时读不出来」
          slots[idx] = { kind: "corrupt", info: unreadableTaskInfo(id, err) };
          continue;
        }
        // 读 meta 后可挂起——矩阵在此注入 tombstone，验证 push 前复查生效
        await failpoint("listTasks.afterReadMeta");
        if (!raw) continue;
        if (!isValidMetaShape(raw)) {
          // V0.5 残留 / schema 破损 → 不显示
          continue;
        }

        const summary = hydrateTaskSummary(raw);
        // push 前同步复查——防「无 tombstone 入场 → 读 meta 挂起 → DELETE 200」回灌
        if (!assertTaskReadable(id)) continue;
        slots[idx] = { kind: "summary", summary };
      } catch (err) {
        console.warn(`[task-fs] listTasks: 处理任务目录失败（跳过）id=${id}`, err);
        // 只让这一个任务不进 tasks，但要在 corrupt 里留名字（以前这里静默丢，任务凭空消失）
        try {
          slots[idx] = { kind: "corrupt", info: unreadableTaskInfo(id, err) };
        } catch {
          // taskDir 校验已在 listTaskDirIds 做过、这里理论上不会抛；兜底保证「一个 id 出意外不拖垮整张列表」
        }
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(LIST_TASKS_CONCURRENCY, ids.length) }, () => runListWorker()),
  );
  const summaries: TaskSummary[] = [];
  const corrupt: CorruptTaskInfo[] = [];
  for (const item of slots) {
    if (!item) continue;
    if (item.kind === "summary") summaries.push(item.summary);
    else corrupt.push(item.info);
  }
  // 循环结束后最终过滤——A 已 push 后仍可能 await B/C，期间 A 被删须剔除
  return { tasks: filterCommittedReads(summaries), corrupt };
};

/** 只要任务摘要的调用方（绝大多数）用它：签名与行为同改前，损坏任务不会混进来 */
export const listTasks = async (): Promise<TaskSummary[]> =>
  (await listTasksWithCorrupt()).tasks;

/**
 * tombstone 存在 → 视为已删（与 listTasks 一致）。
 * 仅 present 为 true；unknown/absent 均为 false（调用方若需 fail-closed 请用 probeDeleteTombstone）。
 */
export const isTaskTombstoned = async (id: string): Promise<boolean> => {
  const r = await probeDeleteTombstone(id);
  return r.kind === "present";
};

/**
 * durable logical delete——
 * 1) 先写 taskDir 外 deletion journal phase=prepared（**失败则中止、不写 tombstone**）
 * 2) 再原子写 `.deleted-tombstone`——**rename 成功即视为 committed**（提交点）
 * 3) journal → committed 补写 best-effort：失败只前滚（保留 tombstone、不抛给 catch 回滚）
 *
 * 口径：journal 是删除事务唯一真相；tombstone 是物理辅助。
 * 读闸认「tombstone ∪ committed journal」；boot 见 tombstone 而 journal 缺/仍 prepared → 按 committed 前滚。
 * DELETE 延迟分支须在返回 200 **之前**调用，否则 refresh / 重启会把任务「复活」。
 * journal/tombstone 读 unknown → 中止本次操作（不重写 prepared、不推进 rename）。
 */
export const writeDeleteTombstone = async (taskId: string): Promise<void> => {
  const dir = taskDir(taskId);
  await fs.mkdir(dir, { recursive: true });

  const tombstonePath = path.join(dir, DELETED_TOMBSTONE_FILE);
  const existingJournal = await readDeletionJournal(taskId);
  // unknown → 中止，禁止把 journal 重写回 prepared / 推进 rename
  if (existingJournal.kind === "unknown") {
    throw new Error(
      `[task-fs] writeDeleteTombstone: journal 读未知、中止 id=${taskId}`,
    );
  }
  const tombProbe = await probeDeleteTombstone(taskId);
  if (tombProbe.kind === "unknown") {
    throw new Error(
      `[task-fs] writeDeleteTombstone: tombstone 读未知、中止 id=${taskId}`,
    );
  }
  const existingValue =
    existingJournal.kind === "present" ? existingJournal.value : null;
  const tombstoneExists = tombProbe.kind === "present";
  // 已 committed（快速路径后 EBUSY 降级）→ 禁止把 phase 写回 prepared
  const alreadyCommitted =
    existingValue?.phase === "committed" || tombstoneExists;

  // tombstone 已在：补写 committed journal（best-effort）后返回
  if (tombstoneExists) {
    try {
      await writeDeletionJournal(taskId, {
        ...(existingValue ?? {
          deletedAt: Date.now(),
          checkpointRefs: [],
        }),
        phase: "committed",
        ...(existingValue?.manifestPending ? { manifestPending: true } : {}),
      });
    } catch (err) {
      console.warn(
        `[task-fs] writeDeleteTombstone: tombstone 已在、committed 补写失败前滚 id=${taskId}`,
        err,
      );
    }
    return;
  }

  // manifest Result——失败则带 manifestPending，绝不降级「零 ref 成功」
  const resolved = await resolveCheckpointRefManifestForDelete(taskId);
  const meta = await readMetaV06(taskId).catch(() => null);
  const snapshotRepoPaths = meta
    ? await filterCheckpointRepoPaths(meta.repoPaths, meta.nonGitRepoPaths)
    : [];
  const manifest: CheckpointRefManifest =
    alreadyCommitted && existingValue
      ? existingValue
      : resolved.ok
        ? { ...resolved.manifest, phase: "prepared" }
        : {
            deletedAt: Date.now(),
            checkpointRefs: [],
            phase: "prepared",
            manifestPending: true,
            // 可信快照优先写入 journal（commit 前持久化）
            repoPaths: snapshotRepoPaths,
          };
  if (!resolved.ok && !alreadyCommitted) {
    console.warn(
      `[task-fs] writeDeleteTombstone: manifest 未确认 id=${taskId}: ${resolved.error}`,
    );
  }

  // prepared journal 写失败 → 中止（任务完整可见、无 tombstone）
  // 已 committed 则跳过 prepared 写，避免 phase 倒退导致短暂可读
  if (!alreadyCommitted) {
    await writeDeletionJournal(taskId, { ...manifest, phase: "prepared" });
  }
  // 同目录 tmp + rename = 同文件系统原子提交（写半截不会被 list 当成有效 tombstone）
  const tmpPath = path.join(
    dir,
    `.${DELETED_TOMBSTONE_FILE}.${process.pid}.${Date.now()}.tmp`,
  );
  const payload = JSON.stringify({
    deletedAt: manifest.deletedAt,
    // 区分 Windows EBUSY 降级 vs DELETE 延迟分支的逻辑删除
    reason: "logical-delete",
    // tombstone 内冗余清单（taskDir 未 rm 前可读；真正 durable 靠 journal）
    checkpointRefs: manifest.checkpointRefs,
  });
  await fs.writeFile(tmpPath, payload, "utf-8");
  try {
    // 测试：rename 前可注入失败，验证 prepared 回滚
    await failpoint("deleteTombstone.beforeRename");
    await fs.rename(tmpPath, tombstonePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    // tombstone 未提交 → 仅回滚 prepared；已 committed 绝不动 journal
    if (!alreadyCommitted) {
      await removeDeletionJournal(taskId);
    }
    throw err;
  }
  // tombstone rename = 提交点；committed journal 补写失败只前滚、不抛
  try {
    const existing = await readDeletionJournal(taskId);
    // 补写时读 unknown → 不覆盖（tombstone 已提交，只前滚）
    if (existing.kind === "unknown") {
      console.warn(
        `[task-fs] writeDeleteTombstone: committed 补写前 journal 读未知、前滚 id=${taskId}`,
        existing.error,
      );
      return;
    }
    const existingVal = existing.kind === "present" ? existing.value : null;
    await writeDeletionJournal(taskId, {
      ...(existingVal ?? manifest),
      deletedAt: manifest.deletedAt,
      checkpointRefs: (existingVal ?? manifest).checkpointRefs,
      phase: "committed",
      ...(manifest.manifestPending || existingVal?.manifestPending
        ? { manifestPending: true }
        : {}),
      repoPaths:
        existingVal?.repoPaths ??
        manifest.repoPaths ??
        snapshotRepoPaths,
      ...(manifest.confirmedEmpty || existingVal?.confirmedEmpty
        ? { confirmedEmpty: true }
        : {}),
    });
  } catch (err) {
    console.warn(
      `[task-fs] writeDeleteTombstone: committed journal 补写失败、tombstone 已提交前滚 id=${taskId}`,
      err,
    );
  }
  void import("./memory/store")
    .then((m) =>
      m.memoryStore.invalidateTaskEvidence({
        taskId,
        reason: "task_deleted",
        removeSavedSources: true,
      }),
    )
    .catch(() => {});
};

export const getTask = async (id: string): Promise<Task | null> => {
  await ensureBootRecovery();
  // 统一闸——tombstone 或 committed journal
  if (!assertTaskReadable(id)) return null;
  const raw = await readMetaRaw(id);
  if (!raw) return null;
  if (!isValidMetaShape(raw)) return null;
  // meta 已读、hydrate events 未完成——矩阵可在此注入 finalize，
  // 验证 route 陈旧 developing 快照 + 裸写 running 窗口已被条件事务 / fresh 终态闸堵住
  await failpoint("taskread.beforeHydrate");
  const task = await hydrateTask(raw);
  await reconcileTaskCheckpointFlags(task);
  // 返回前同步复查
  if (!assertTaskReadable(id)) return null;
  return task;
};

/**
 * 用服务端当前 rewind_points.jsonl 索引投影 chat 消息的 `meta.checkpointed`：
 * 持久化失败或已被 MAX_REWIND_POINTS 裁掉的旧点不再显示可回退，避免前端误判会恢复文件。
 */
const reconcileEventsCheckpointFlags = async (
  taskId: string,
  events: TaskEvent[],
): Promise<void> => {
  if (!events.some((e) => e.kind === "user_reply" && e.meta?.checkpointed === true)) {
    return;
  }
  const points = await readRewindPoints(taskId);
  const liveIds = new Set(
    points
      .filter(
        (p) =>
          p.kind !== "pre_rewind" &&
          !p.incomplete &&
          (p.failedRepos?.length ?? 0) === 0 &&
          p.repoSnapshots.length > 0,
      )
      .map((p) => p.eventId),
  );
  for (const ev of events) {
    if (ev.kind === "user_reply" && ev.meta?.checkpointed === true && !liveIds.has(ev.id)) {
      ev.meta = { ...ev.meta, checkpointed: false };
    }
  }
};

const reconcileTaskCheckpointFlags = async (task: Task): Promise<void> => {
  if (task.mode !== "chat" || task.events.length === 0) return;
  await reconcileEventsCheckpointFlags(task.id, task.events);
};

/**
 * 轻量读：只要 meta（actions / runStatus / repoStatus / 分支等状态机字段），
 * 不读 events.jsonl、不读 artifact（B1 OOM 优化）。
 *
 * 语义与 getTask 同（boot 闸 + tombstone 闸 + shape 校验），只是 events=[]。
 * 调用方契约：只做准入 / 状态复查 / publish 快照（SSE 本来就 stripEvents、
 * 前端 absorbTask 按 id 并集合并）；凡做事件顺序决策的（supersede、ask-skip 认领、
 * pendingAsk 判定）一律走全量 / tail 读，禁止用它。
 */
export const getTaskMeta = async (id: string): Promise<Task | null> => {
  await ensureBootRecovery();
  if (!assertTaskReadable(id)) return null;
  const raw = await readMetaRaw(id);
  if (!raw) return null;
  if (!isValidMetaShape(raw)) return null;
  const task = assembleTask(raw, []);
  if (!assertTaskReadable(id)) return null;
  return task;
};

/**
 * 轻量读盘上 repoStatus（不 hydrate events）——启动副作用边界 / 准入用，
 * 避免 getTask 握着旧 meta 在 hydrate await 期间吃到已终态任务。
 */
export const readTaskRepoStatusFresh = async (
  taskId: string,
): Promise<RepoStatus | null> => {
  const meta = await readMetaV06(taskId);
  if (!meta) return null;
  return meta.repoStatus;
};

/**
 * 只读 meta + 尾部 n 条事件（不整文件 parse）。
 * 形状与 getTask 相同；有更早事件时带 eventsTruncated=true。
 */
export const getTaskWithTailEvents = async (
  id: string,
  tail: number,
  /**
   * 窗口补到「含最近一条 anchor 事件」（上限 MAX_EVENTS_TAIL，见 readEventsTail）。
   * 首屏 GET 与 watch-task bootstrap 必须传同一个判定——两边窗口一致，客户端「只追加」的合并才不乱序。
   */
  opts?: { anchor?: (ev: TaskEvent) => boolean },
): Promise<Task | null> => {
  await ensureBootRecovery();
  if (!assertTaskReadable(id)) return null;
  const raw = await readMetaRaw(id);
  if (!raw) return null;
  if (!isValidMetaShape(raw)) return null;
  const task = await hydrateTaskWithTailEvents(raw, tail, opts);
  await reconcileTaskCheckpointFlags(task);
  // hydrate 后可挂起——矩阵在此注入删除，验证不发 stale
  await failpoint("getTaskWithTailEvents.afterHydrate");
  if (!assertTaskReadable(id)) return null;
  return task;
};

/**
 * cursor 分页：before 之前更早的一页。任务不存在返 null；锚点缺失返空页。
 */
export const getTaskEventsBefore = async (
  id: string,
  beforeId: string,
  limit: number,
): Promise<{ events: TaskEvent[]; hasMore: boolean } | null> => {
  await ensureBootRecovery();
  if (!assertTaskReadable(id)) return null;
  const raw = await readMetaRaw(id);
  if (!raw) return null;
  if (!isValidMetaShape(raw)) return null;
  const page = await readEventsBefore(id, beforeId, limit);
  if (raw.mode === "chat") {
    await reconcileEventsCheckpointFlags(id, page.events);
  }
  // 分页读完后复查
  await failpoint("getTaskEventsBefore.afterRead");
  if (!assertTaskReadable(id)) return null;
  return page;
};

/**
 * 提问时间线大纲（事件流左侧时间线的数据源）：全部 user_reply / action_start 的 id / 时刻 / 预览。
 * 任务不存在 / 不可读返 null（调用方按 taskVisibilityErrorResponse 回 404 / 410 / 503）。
 * 读法见 events-outline（顺序扫 + 按任务增量缓存），不整份 parse events.jsonl。
 */
export const getTaskEventsOutline = async (
  id: string,
): Promise<OutlineResult | null> => {
  await ensureBootRecovery();
  if (!assertTaskReadable(id)) return null;
  const raw = await readMetaRaw(id);
  if (!raw) return null;
  if (!isValidMetaShape(raw)) return null;
  const outline = await readEventsOutline(id);
  // 扫完后复查（扫描期间任务可能被删）
  await failpoint("getTaskEventsOutline.afterRead");
  if (!assertTaskReadable(id)) return null;
  return outline;
};

/**
 * 创建新 task（V0.6）
 * - V0.6 不分 mode / workflowId、统一走 action 流
 * - 初始状态：repoStatus=developing / runStatus=idle / actions=[] / mrs=[]
 * - 飞书 story 自动 seed 到 contextDocs（V0.6 起新建表单不再有「补充说明」字段）
 */
export const createTask = async (input: NewTaskInput): Promise<Task> => {
  const now = Date.now();

  const initialContextDocs: TaskContextDoc[] = [];
  if (input.feishuStoryUrl && input.feishuStoryUrl.trim()) {
    initialContextDocs.push({
      id: newContextDocId(),
      title: "飞书 story",
      content: input.feishuStoryUrl.trim(),
      type: "url",
      createdAt: now,
    });
  }

  const finalTitle =
    input.title && input.title.trim() ? input.title.trim() : "未命名任务";

  // 去尾斜杠：settings.repos 落盘无尾 /、快照匹配（readonly / scriptRepo）是精确字符串比对，
  // 带尾 / 会静默匹配空（跟 setTaskRepoPaths / 整份替换同款归一）
  const trimmedRepoPaths = (input.repoPaths ?? [])
    .map((p) => p.trim().replace(/\/+$/, ""))
    .filter((p) => p.length > 0);

  // V0.6.3：清洗 per-repo 线上分支——key 限定在本 task 的 repoPaths 内、value 去空 trim
  //   （client 从 settings 快照来、这里再兜一道：删已不在列表的仓 + 空分支）
  const allowedRepos = new Set(trimmedRepoPaths);
  const repoBaseBranches: Record<string, string> = {};
  for (const [repo, branch] of Object.entries(input.repoBaseBranches ?? {})) {
    const b = branch?.trim();
    if (allowedRepos.has(repo) && b) repoBaseBranches[repo] = b;
  }

  // V0.6.3：清洗 per-repo 被测业务分支（仅 QA 任务；key 限定 repoPaths、value trim）
  const repoFeatureBranches: Record<string, string> = {};
  if (input.workRole === "qa") {
    for (const [repo, branch] of Object.entries(input.repoFeatureBranches ?? {})) {
      const b = branch?.trim();
      if (allowedRepos.has(repo) && b) repoFeatureBranches[repo] = b;
    }
  }

  // V0.6.7：清洗测试分支 / dev 分支 / 命名模板快照（同款：key 限定 repoPaths、value trim 去空）
  const repoTestBranches: Record<string, string> = {};
  for (const [repo, branch] of Object.entries(input.repoTestBranches ?? {})) {
    const b = branch?.trim();
    if (allowedRepos.has(repo) && b) repoTestBranches[repo] = b;
  }
  const repoDevBranches: Record<string, string> = {};
  for (const [repo, branch] of Object.entries(input.repoDevBranches ?? {})) {
    const b = branch?.trim();
    if (allowedRepos.has(repo) && b) repoDevBranches[repo] = b;
  }
  const repoBranchTemplates: Record<string, string> = {};
  for (const [repo, tpl] of Object.entries(input.repoBranchTemplates ?? {})) {
    const t = tpl?.trim();
    if (allowedRepos.has(repo) && t) repoBranchTemplates[repo] = t;
  }

  // 只读 / 脚本仓快照：从 settings.repos 匹配（server 端读 config.json、不信 client 传）
  // 读 config 出错会重试一次、仍失败则抛错（不带空快照建任务，否则只读标记永久丢失）
  const repoFlags = await snapshotRepoFlagPathsForCreate(trimmedRepoPaths);

  const meta: TaskMetaV06 = {
    id: newTaskId(),
    title: finalTitle,
    mode: input.mode,
    workRole: input.mode === "task" ? input.workRole : undefined,
    // chat 首轮后用 SDK auto 生成短标题；task 模式不设
    titleAutoPending: input.mode === "chat" ? true : undefined,
    repoStatus: "developing",
    runStatus: "idle",
    currentActionId: null,
    actions: [],
    mrs: [],
    repoPaths: trimmedRepoPaths,
    // 建 task 时快照：之后路径映射 / cwd 聚合读这份，不再运行时 existsSync
    nonGitRepoPaths: computeNonGitRepoPaths(trimmedRepoPaths),
    readonlyRepoPaths: repoFlags.readonly,
    scriptRepoPaths: repoFlags.script,
    repoBaseBranches:
      Object.keys(repoBaseBranches).length > 0 ? repoBaseBranches : undefined,
    repoFeatureBranches:
      Object.keys(repoFeatureBranches).length > 0
        ? repoFeatureBranches
        : undefined,
    repoTestBranches:
      Object.keys(repoTestBranches).length > 0 ? repoTestBranches : undefined,
    repoDevBranches:
      Object.keys(repoDevBranches).length > 0 ? repoDevBranches : undefined,
    repoBranchTemplates:
      Object.keys(repoBranchTemplates).length > 0
        ? repoBranchTemplates
        : undefined,
    feishuStoryUrl: input.feishuStoryUrl?.trim() || undefined,
    // 手填 wk 需求编号：非法字面（带 / 空格等）一律丢弃、运行时回退派生值
    reqId: normalizeReqId(input.reqId),
    contextDocs: initialContextDocs,
    disabledMcpServers:
      input.disabledMcpServers && input.disabledMcpServers.length > 0
        ? input.disabledMcpServers
        : undefined,
    // V0.10：task 模式默认隔离；chat 不隔离；无飞书链接 = 日常轻量态强制原仓
    // （决策单一源：resolveTaskIsolateWorktree）
    isolateWorktree: resolveTaskIsolateWorktree(
      input.mode,
      input.feishuStoryUrl,
      input.isolateWorktree,
    ),
    model: input.model,
    provider: input.provider,
    memoryPrivate: input.memoryPrivate || undefined,
    memoryExcluded: input.memoryExcluded || undefined,
    memoryTemporary: input.memoryTemporary || undefined,
    pinned: false,
    createdAt: now,
    updatedAt: now,
  };
  await writeMeta(meta);
  // 任务专属可写工作目录（task 模式）：artifact 之外的产出兜底落点——只读仓 / 无仓任务
  // 也永远有合法可写位置。best-effort：建失败不挡建任务（runner 起 agent 前会再 ensure 一次）
  if (input.mode !== "chat") {
    await fs
      .mkdir(getTaskWorkspaceDir(meta.id), { recursive: true })
      .catch((err) =>
        console.warn(`[task-fs] createTask: 建 workspace 目录失败（忽略）id=${meta.id}`, err),
      );
  }
  return await hydrateTask(meta);
};

/**
 * @param report 可选出参：worktree 清理的实际结果（快照失败而保留的目录 / 落了的快照 ref）。
 *   删任务后事件没处可写，不带回的话用户对「目录其实还留着」一无所知（第三轮 review F1-03）。
 */
export const deleteTask = async (id: string, report?: DeleteWorktreeReport): Promise<boolean> => {
  // 审查发现：原先无锁 fs.rm，与锁内 writeMeta（会 mkdir）竞态 → 删完被写回「复活」。
  // 存在检查 + 清理 + rm 整段持锁，与 writeMeta / 其它 meta RMW 互斥。
  return withTaskLock(id, async () => {
    const dir = taskDir(id);
    if (!(await exists(dir))) return false;
    // 清 worktree / 删目录前先停本任务预览：dev server 还挂着目录就被删 → 进程悬空占端口。
    // best-effort：失败不挡删除主流程（跟下面 worktree 清理同口径）。
    try {
      await stopPreviewsForTask(id);
    } catch (err) {
      console.warn(`[task-fs] deleteTask: 停预览失败（忽略）id=${id}`, err);
    }
    // 先读 meta（拿 repoPaths / 实际工作路径，必须在删 task 目录前）
    const meta = await readMetaV06(id).catch(() => null);
    // V0.10：先清隔离工作区；失败不挡删除、boot 孤儿扫描兜底
    try {
      if (meta && isWorktreeTask(meta)) {
        collectWorktreeRemoval(report, await removeTaskWorktrees(meta));
      }
    } catch (err) {
      console.warn(`[task-fs] deleteTask: 清理 worktree 失败（忽略）id=${id}`, err);
    }
    // agent shell 拉起的孤儿进程兑底收割（cwd 圈定在本任务工作目录内、防误杀），
    // 与 stop / finalize 同口径——删任务也把 nohup/& 逃逸的进程断干净。
    // best-effort：失败不挡删除主流程。
    if (meta) {
      try {
        reapTaskOrphans(getTaskWorkRepoPaths(meta));
      } catch (err) {
        console.warn(`[task-fs] deleteTask: 孤儿进程收割失败（忽略）id=${id}`, err);
      }
    }
    // 测试：不可逆 rm 前可注入抛错，验证 DELETE 回滚 journal
    await failpoint("deleteTask.beforeRm");
    // maxRetries：防「迟到的 events.jsonl 写入」跟递归删除撞车（ENOTEMPTY/EBUSY 短暂重试即过）
    try {
      lastMetaTouchAt.delete(id);
      await fs.rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
      // 文件真删后才清 seq——stop/cleanup 不再清
      clearEventSeqCounter(id);
      void import("./memory/store")
        .then((m) =>
          m.memoryStore.invalidateTaskEvidence({
            taskId: id,
            reason: "task_deleted",
            removeSavedSources: true,
          }),
        )
        .catch(() => {});
      return true;
    } catch (err) {
      if (!isDeleteBusyError(err)) throw err;
      // 降级 tombstone（Windows v1.1.20 实锤）：
      // 根因链——shell 卡死残留子进程 cwd 停在任务 workspace → 目录句柄长期占用 →
      // fs.rm maxRetries 只能扛瞬时锁；且 kill-orphans.ts 在 win32 是 no-op（无轻量
      // 可靠的按 cwd 查进程手段、本批不实现 Windows 进程清理），所以这里只能「先让
      // UI 消失、磁盘残留留给 boot 清扫」。tombstone 写入几乎必成功；meta unlink
      // best-effort（listTasks 靠 meta 判定，删掉即从列表消失；失败则靠 tombstone skip）。
      // 复用 writeDeleteTombstone（与 DELETE 延迟分支同一协议）
      await writeDeleteTombstone(id);
      await fs.unlink(path.join(dir, META_FILE)).catch(() => {});
      // .bak / .invalid 一并卸：启动恢复只在「主文件存在且损坏」时才用 .bak（主文件缺失不会复活），
      // 这里清掉是为了不在被删任务目录里留一份完整 meta 副本
      await fs.unlink(path.join(dir, META_BACKUP_FILE)).catch(() => {});
      await fs.unlink(path.join(dir, META_INVALID_FILE)).catch(() => {});
      // tombstone 后 events 不再作为合法日志——一并清 counter
      clearEventSeqCounter(id);
      console.warn(
        `[task-fs] deleteTask: 目录被锁，已降级 tombstone id=${id}`,
        err,
      );
      return true;
    }
  });
};

// ----------------- 公开 API：appendEvent / context docs / settings 类 patch -----------------

// updatedAt 落盘节流间隔——事件是高频流（每个 tool_call / thinking 一条）、原来每条
// 都整写 meta.json + hydrateTask（全量重读 events.jsonl）是 O(N²) 写放大。updatedAt
// 只影响列表排序、5s 粒度足够。
const META_TOUCH_INTERVAL_MS = 5_000;
const LAST_META_TOUCH_MAX_ENTRIES = 2_000;
const lastMetaTouchAt = new LruTtlMap<string, number>({
  maxEntries: LAST_META_TOUCH_MAX_ENTRIES,
});

/**
 * 追加一条事件（V0.6.27 重写：轻量路径、返回写入的 event 而不是整个 Task）
 *
 * - task 不存在（已删、agent 残留写入）→ 返 null、不写、不复活目录
 * - 事件行经 appendEventLine 按 taskId 串行 append（同文件并发 appendFile 不安全，
 *   且超长 tool_result 行超出 POSIX O_APPEND 原子写保证；无需拿 task 锁）
 * - onCommitted（通常 publish）在 append 链内、写行成功后同步调用——
 *   与落盘同序提交；meta.updatedAt 节流 touch 移出关键路径（fire-and-forget）
 * - 调用方需要完整 Task 的（低频 route 场景）自己再 getTask
 *
 * @param lease 可选；透传到 appendEventLine 队内检查（false → 不写盘、返 null）
 * @param onCommitted 可选；链内写行成功后同步回调（writeEventAndPublish 传 publish）
 * @param onPersistFailed 可选（R14 B2-2）；`appendFile` 抛错时链内同步回调（此时 `event.seq` 已摘除），
 *   随后错误照旧向上抛——让 writeEventAndPublish 能把「没落盘」的事件仍推给在线订阅者并置存储降级标志
 *
 * 错误语义（调用方零影响、透传已存在）：
 * - ENOENT / lease 拒写 → 返 null（不抛）
 * - 其它 IO 错误（EIO / ENOSPC / EACCES…）→ 向上抛，由 writeEventAndPublish 吞、
 *   或由 writeUserEventAndPublishStrict 交给 route 处理
 */
export const appendEvent = async (
  taskId: string,
  ev: Omit<TaskEvent, "id" | "ts" | "seq"> & {
    /**
     * 预先指定的事件 id；缺省 / 空串才现生成。
     * 目前只有一处用：thinking 事件复用思考实时帧里已经告诉前端的 id（见 flushThinkingBuffer）。
     * 调用方自己保证唯一（用 newEventId() 生成、一个 id 只落一条）。
     */
    id?: string;
  },
  lease?: () => boolean,
  onCommitted?: (event: TaskEvent) => void,
  onPersistFailed?: (event: TaskEvent, err: unknown) => void,
): Promise<TaskEvent | null> => {
  if (!(await exists(path.join(taskDir(taskId), META_FILE)))) return null;
  // id 单独拆出来再 spread：显式写成 `id: undefined` 的入参也不会把生成的 id 覆盖成 undefined；
  // 键顺序（id, ts, …）与改前一致，events.jsonl 的行格式不变
  const { id: presetId, ...rest } = ev;
  const event: TaskEvent = {
    id: presetId || newEventId(),
    ts: Date.now(),
    ...rest,
  };
  // 写行 + onCommitted（publish）同进 per-task append 链
  // 非 ENOENT 错误由 appendEventLineUnlocked 原样抛出（透传、不吞）
  const wrote = await appendEventLine(
    taskId,
    event,
    lease,
    onCommitted,
    onPersistFailed,
  );
  if (!wrote) return null;

  // meta.updatedAt 移出关键路径——列表排序 5s 粒度足够；失败只 warn
  const last = lastMetaTouchAt.get(taskId) ?? 0;
  if (event.ts - last >= META_TOUCH_INTERVAL_MS) {
    lastMetaTouchAt.set(taskId, event.ts);
    void withTaskLock(taskId, async () => {
      const meta = await readMetaV06(taskId).catch(() => null);
      if (!meta) return;
      meta.updatedAt = event.ts;
      await writeMeta(meta);
    }).catch((err) => {
      console.warn(
        `[task-fs] appendEvent meta touch 失败（best-effort）task=${taskId}:`,
        err instanceof Error ? err.message : err,
      );
    });
  }
  return event;
};

/**
 * `addContextDoc` 在「文档已经写进 meta」**之后**才失败（读回最新任务视图的 `hydrateTask` 抛错）时抛的错误：
 * 这次添加**已经生效**——文档（连同它引用的图片）已落盘，调用方不能当成「没加上」去回收图片，
 * 否则 meta 里留下指向已删文件的悬空引用（第四轮评审 P2：路由的 catch 一律回收，会删掉已被引用的图）。
 * 用 `committed` 字段判定而不是 `instanceof`：模块被 HMR / `vi.resetModules` 重载后类身份会对不上。
 */
export class ContextDocCommittedError extends Error {
  readonly committed = true as const;
  constructor(cause: unknown) {
    super(`上下文文档已保存，但读取最新任务状态失败：${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "ContextDocCommittedError";
  }
}

/** 见 {@link ContextDocCommittedError}：这个错误说明「文档已经加上了」，只是后面读回任务视图失败 */
export const isContextDocCommittedError = (err: unknown): err is ContextDocCommittedError =>
  typeof err === "object" && err !== null && (err as { committed?: unknown }).committed === true;

/**
 * 批量加上下文文档（V0.6.0.1 重写、支持图片）
 *
 * 入参分两部分：
 * - mainDoc：可选、用户在 dialog 里填的「主条目」（title + content、type 由 inferContextDocType 自动推断）
 * - imagePaths：可选、调用方已经用 saveImageAttachments 落盘完的图片绝对路径数组
 *
 * 两者至少有一个非空、否则报错。
 * 每张图都生成一条独立的 type=image doc（title = 主 doc title 或「贴图 N」、content = 图片绝对路径）、
 * 这样在 prompt 清单里每张图都单独列出、agent 用 read 工具直接读、SDK 自动转 vision。
 */
export const addContextDoc = async (
  taskId: string,
  input: {
    mainDoc?: { title: string; content: string };
    imagePaths?: string[];
    // image doc 的 title 前缀（用户没填 mainDoc.title 时回退到「贴图」、保证图清单有可读名字）
    imageTitleFallback?: string;
  },
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    const now = Date.now();

    const mainTitle = input.mainDoc?.title.trim() ?? "";
    const mainContent = input.mainDoc?.content.trim() ?? "";
    const imagePaths = (input.imagePaths ?? []).filter(
      (p) => typeof p === "string" && p.trim().length > 0,
    );

    const hasMain = mainTitle.length > 0 && mainContent.length > 0;
    const hasImages = imagePaths.length > 0;
    if (!hasMain && !hasImages) {
      throw new Error("mainDoc 和 imagePaths 至少一个非空");
    }
    if (hasMain && (mainTitle.length === 0 || mainContent.length === 0)) {
      throw new Error("mainDoc.title / content 不能为空");
    }

    // 所有者备注（owner-note.ts）：①一律按文本存——按内容猜类型的话，以 / 开头会变成 path、以 http 开头会变成 url，
    // 而 findOwnerNote 只认文本，备注就「加成功了却静默失效」；②总长超上限直接拒绝——读取时超出的部分会被截掉，AI 看不到。
    const isOwnerNote = hasMain && mainTitle === OWNER_NOTE_TITLE;
    if (isOwnerNote) {
      const overflow = ownerNoteOverflow(meta.contextDocs, mainContent);
      if (overflow) throw new Error(overflow);
    }

    const newDocs: TaskContextDoc[] = [];
    if (hasMain) {
      newDocs.push({
        id: newContextDocId(),
        title: mainTitle,
        content: mainContent,
        type: isOwnerNote ? "text" : inferContextDocType(mainContent),
        createdAt: now,
      });
    }
    if (hasImages) {
      // 命名规则：mainDoc.title 存在 → 「<title> · 图N」；否则 → 「<fallback> N」（fallback 默认「贴图」）
      const fallback = input.imageTitleFallback?.trim() || "贴图";
      imagePaths.forEach((absPath, i) => {
        const title = hasMain
          ? imagePaths.length === 1
            ? `${mainTitle} · 图`
            : `${mainTitle} · 图${i + 1}`
          : imagePaths.length === 1
            ? fallback
            : `${fallback} ${i + 1}`;
        newDocs.push({
          id: newContextDocId(),
          title,
          content: absPath,
          type: "image",
          createdAt: now,
        });
      });
    }
    meta.contextDocs = [...(meta.contextDocs ?? []), ...newDocs];
    meta.updatedAt = now;
    await writeMeta(meta);
    // 到这里文档（连同它引用的图片）已经落盘生效：之后读回最新任务视图失败，要让调用方分得清「没加上」和「加上了、只是读回失败」，
    // 否则路由会把已被引用的图片当孤儿删掉（见 ContextDocCommittedError）
    try {
      return await hydrateTask(meta);
    } catch (err) {
      throw new ContextDocCommittedError(err);
    }
  });

export const removeContextDoc = async (
  taskId: string,
  docId: string,
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    const before = meta.contextDocs ?? [];
    const after = before.filter((d) => d.id !== docId);
    if (after.length === before.length) {
      return await hydrateTask(meta);
    }
    meta.contextDocs = after;
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

/**
 * 写 / 覆盖 / 清空任务上下文里的「所有者备注」（owner-note.ts）：整段覆盖，不是追加。
 * 同标题的文本文档（手动加过几条）会被收成一条；content 去空白后为空 = 删掉。
 * 字数上限由调用方（set_owner_note 工具）拦，这里只负责落盘。
 */
export const setOwnerNote = async (
  taskId: string,
  content: string,
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    const text = content.trim();
    const rest = (meta.contextDocs ?? []).filter(
      (d) => !(d.type === "text" && d.title === OWNER_NOTE_TITLE),
    );
    meta.contextDocs = text
      ? [
          ...rest,
          {
            id: newContextDocId(),
            title: OWNER_NOTE_TITLE,
            content: text,
            type: "text",
            createdAt: Date.now(),
          },
        ]
      : rest;
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

export const setTaskDisabledMcpServers = async (
  id: string,
  servers: string[] | undefined,
): Promise<Task | null> =>
  withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return null;
    meta.disabledMcpServers =
      servers && servers.length > 0 ? servers : undefined;
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

// V0.6.14：ship 提测「合并后是否删源分支」开关落盘（推进 dialog 选「提测」时改、advance route 调）
export const setTaskRemoveSourceBranchOnMerge = async (
  id: string,
  value: boolean,
): Promise<Task | null> =>
  withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return null;
    meta.removeSourceBranchOnMerge = value;
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

/**
 * V0.11.1 / 落 / 清「最近会话 agentId」（会话持久化、服务重启后 Agent.resume 续会话用）。
 * 不动 updatedAt（纯运行时锚点、与任务活跃度无关）。best-effort：调用方一般 void 掉。
 *
 * set 与 clear 对称——走 prepareMetaWrite + commit(finalGuard)；
 * 调用方传「本 session 仍是当前注册」闭包，堵 read/write await 夹缝里被后继覆盖。
 *
 * 错误在函数内部消化、绝不 reject——调用方几十处都是 fire-and-forget
 * `void setTaskSessionAgentId(...)`，任一处漏 .catch 都会在「任务目录刚被 DELETE 删掉」
 * 时产生 ENOENT unhandled rejection（高负载全量测试实锤随机红灯）。best-effort 语义
 * 的单一源就该在这里兜：ENOENT（任务已删、锚点无处可落）静默，其他错误 warn。
 */
export const setTaskDeliveredContextDocsSig = async (
  id: string,
  sig: string | undefined,
  finalGuard?: () => boolean,
): Promise<void> => {
  try {
    await withTaskLock(id, async () => {
      if (finalGuard && !finalGuard()) return;
      const meta = await readMetaV06(id);
      if (!meta) return;
      if (meta.deliveredContextDocsSig === sig) return;
      meta.deliveredContextDocsSig = sig;
      if (finalGuard) {
        const prepared = await prepareMetaWrite(meta);
        const guard = (): boolean => !finalGuard || finalGuard();
        if (!guard()) {
          await prepared.abort();
          return;
        }
        await prepared.commit(guard);
      } else {
        await writeMeta(meta);
      }
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn(
        `[task-fs] setTaskDeliveredContextDocsSig 失败（best-effort、忽略）task=${id}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
};

export const setTaskSessionAgentId = async (
  id: string,
  agentId: string | undefined,
  /** 可选 finalGuard——rename 前同步复查（调用方现查，非入场快照） */
  finalGuard?: () => boolean,
): Promise<void> => {
  try {
    await withTaskLock(id, async () => {
      if (finalGuard && !finalGuard()) return;
      const meta = await readMetaV06(id);
      if (!meta) return;
      // 保命轮换水位（2026-09-03 OOM 根治）：锚点换到新 agentId = 全新 SDK 会话
      // （create/轮换/懒重启），会话级 input 从零起算；resume 不走 set（锚点已对），
      // 胖会话水位重启不丢；清锚点（undefined）不断水位，下一次 create 会重置。
      if (meta.sessionAgentId !== agentId) {
        meta.sessionAgentId = agentId;
        // P2-2: 会话锚点变化时同步清空旧会话的已投递文档签名，防止新旧会话签名错配
        meta.deliveredContextDocsSig = undefined;
        if (agentId !== undefined) meta.sessionInputTokens = 0;
      }
      if (finalGuard) {
        // 条件事务——与 clearTaskSessionAgentIdIf 对称
        const prepared = await prepareMetaWrite(meta);
        const guard = (): boolean => !finalGuard || finalGuard();
        if (!guard()) {
          await prepared.abort();
          return;
        }
        await prepared.commit(guard);
      } else {
        await writeMeta(meta);
      }
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn(
        `[task-fs] setTaskSessionAgentId 失败（best-effort、忽略）task=${id}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
};

/**
 * 条件清 sessionAgentId。
 * 前置：锁内同步 extraGuard + 盘上锚点 === expectedAgentId；
 * 提交：prepareMetaWrite + commit(finalGuard)——每次 rename attempt 前复查
 * 「盘上仍是 expectedAgentId && extraGuard 仍 true」（beforeAttempt）。
 * 用于 Agent.resume 确定性失败 catch：避免迟到 clear 抹掉 B 同 agentId 新装的锚点。
 * `opts.requireArchived`：锁内重读 meta 后还要求任务**仍是已归档**（评审 R15-07）——
 * 「清理缓存」先列出一批已归档任务、再逐个串行释放，窗口里用户可能把其中一个取消归档；
 * 复核放在 withTaskLock 里（取消归档的写 meta 也走这把锁），所以读到的 archived 在 commit 前不会再翻。
 * `opts.keepProviderEvidence`（评审 R16-03）：老任务没有 `provider` 字段时，「它用的是自定义提供方」**只能**靠
 * 锚点是 pi-sessions 形态来推断（`resolveTaskProvider` / `setTaskProvider` 都这样）。这种任务的锚点一清，
 * 取消归档再发消息就会无声改走 Cursor 云端——违背「选内网网关 = 数据不出域」的初衷。
 * 所以「归档释放 / 清理缓存」这类**非必须**的清锚点要开它：锁内重读 meta，没有 provider 且锚点是自定义形态就不清。
 * 复核放在锁里（与 requireArchived 同一处），不只在预检——预检到提交之间 meta 可能变。
 * @returns true=已清；false=条件不符 / meta 不存在（best-effort 不抛）
 */
export const clearTaskSessionAgentIdIf = async (
  taskId: string,
  expectedAgentId: string,
  extraGuard?: () => boolean,
  opts: { requireArchived?: boolean; keepProviderEvidence?: boolean } = {},
): Promise<boolean> => {
  try {
    return await withTaskLock(taskId, async () => {
      // 同步 guard 先查——B 已装内存 session / 已失主则不清
      if (extraGuard && !extraGuard()) return false;
      const meta = await readMetaV06(taskId);
      if (!meta || meta.sessionAgentId !== expectedAgentId) return false;
      if (opts.requireArchived && meta.archived !== true) return false;
      if (opts.keepProviderEvidence && providerRestsOnAnchorOnly(meta)) return false;
      meta.sessionAgentId = undefined;
      // 条件事务——prepare 后 finalGuard 进 commit，堵 read/write await 夹缝
      const prepared = await prepareMetaWrite(meta);
      // 矩阵在此注入同 agentId 的 B 安装，断言锚点保留
      await failpoint("clear.beforeCommit");
      const finalGuard = (): boolean => {
        // 盘上仍是本次要清的锚点（同步读、无 await）
        if (readSessionAgentIdSync(taskId) !== expectedAgentId) return false;
        // 内存无后继 / lease 仍 current——调用方闭包现查，不是入场快照
        if (extraGuard && !extraGuard()) return false;
        return true;
      };
      if (!finalGuard()) {
        await prepared.abort();
        return false;
      }
      return await prepared.commit(finalGuard);
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn(
        `[task-fs] clearTaskSessionAgentIdIf 失败（best-effort、忽略）task=${taskId}:`,
        err instanceof Error ? err.message : err,
      );
    }
    return false;
  }
};

/**
 * 把内存 pendingAsks 的当前 askId 收敛到 meta.pendingAskId（落盘）。
 * 在 withTaskLock 内再读一次 getDesired——并发 register/clear 时后到的 sync
 * 仍写到内存最新值，避免 fire-and-forget 乱序把旧 askId 写回盘。
 * best-effort：任务已删 ENOENT 静默；不 bump updatedAt（跟 sessionAgentId 同口径）。
 */
export const syncTaskPendingAskId = async (
  taskId: string,
  getDesired: () => string | null,
): Promise<void> => {
  try {
    await withTaskLock(taskId, async () => {
      const meta = await readMetaV06(taskId);
      if (!meta) return;
      const desired = getDesired();
      const onDisk = meta.pendingAskId ?? null;
      if (desired === onDisk) return;
      if (desired) meta.pendingAskId = desired;
      else delete meta.pendingAskId;
      await writeMeta(meta);
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn(
        `[task-fs] syncTaskPendingAskId 失败（best-effort、忽略）task=${taskId}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
};

// 置顶 / 归档的唯一落盘实现：单锁单写（读-改-写一次完成）。
// updatedAt 语义：只动 pinned 不 bump（置顶与活跃度无关）；动了 archived 才 bump。
// 下面的单字段入口是薄壳、转调这里——改语义只改这一处。
export const setTaskPinArchive = async (
  id: string,
  flags: { pinned?: boolean; archived?: boolean },
): Promise<Task | null> =>
  withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return null;
    if (typeof flags.pinned === "boolean") meta.pinned = flags.pinned;
    if (typeof flags.archived === "boolean") {
      if (flags.archived) meta.archived = true;
      else delete meta.archived;
      meta.updatedAt = Date.now();
    }
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

// V0.8 侧栏：置顶 / 取消置顶（排到任务列表最上）。薄壳、实现见 setTaskPinArchive。
export const setTaskPinned = async (
  id: string,
  pinned: boolean,
): Promise<Task | null> => setTaskPinArchive(id, { pinned });

export const setTaskUiLayout = async (
  id: string,
  uiLayout: { artifactPanelSize?: number } | undefined,
): Promise<void> =>
  withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return;
    if (uiLayout?.artifactPanelSize != null) {
      const v = uiLayout.artifactPanelSize;
      if (!Number.isFinite(v)) return;
      const clamped = Math.max(10, Math.min(90, v));
      meta.uiLayout = { artifactPanelSize: clamped };
    } else {
      meta.uiLayout = undefined;
    }
    await writeMeta(meta);
  });

/**
 * 记录最近一次 chat 回退（回退路由在截断 + 写标记事件之后调；语义见 types.ts Task.lastRewind，D9-04）。
 * 只落 meta、不动 updatedAt（回退本身已把它推到回退时刻）；任务不存在 / meta 损坏静默跳过——
 * 它只是给「断线重连的另一个窗口」多一道对齐信号，写不进去不能让已提交的回退报错。
 */
export const setTaskLastRewind = async (
  id: string,
  lastRewind: LastRewind,
): Promise<void> =>
  withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return;
    meta.lastRewind = lastRewind;
    await writeMeta(meta);
  });

/**
 * 落一轮 token 用量（SDK `turn-ended` → run-perf 调、每轮只写一次）
 *
 * 双投影、一次写盘：
 *   - `meta.tokenUsage`   task 级（chat / task 两条链都走这里）
 *   - `action.tokenUsage` 只记到 currentActionId 指向的那条 action 上（回答「一次 build 烧了多少」）
 *     归属规则见 token-usage.shouldAttributeTurnToAction：turn-ended 在 run 收尾后才到、
 *     action 多半已是 awaiting_ack / error，所以主线 run（opts.runKind 以 task- 开头）也记；
 *     已 completed / cancelled 的 action、旁路问答不会被迟到的 turn-ended 污染。
 *
 * 刻意**不动 `meta.updatedAt`**——用量是旁路遥测，不该顶掉侧栏排序 / 已读判定。
 *
 * @returns 更新后的 Task，**events 为空数组**：调用方只拿它 publish 一帧 `task`
 *   （watch-task 对中途 task 帧本来就 stripEvents、客户端 mergeTaskEvents 保留本地事件），
 *   顺带避开「读全量 events.jsonl 期间被更新的写抢先、publish 回旧快照」的窗口。
 *   任务不存在 / meta 损坏 → null（不抛，埋点绝不能拖垮主流程）。
 */
export const recordTurnUsage = async (
  taskId: string,
  turn: TurnTokenUsage,
  /** run 性能埋点的 runKind（task-first / task-followup / question …），决定非 running 时能否归到 action */
  opts?: { runKind?: string },
): Promise<Task | null> => {
  const task = await withTaskLock(taskId, async () => {
    // meta 损坏时 readMetaV06 会抛——埋点场景一律降级成「不记账」
    const meta = await readMetaV06(taskId).catch(() => null);
    if (!meta) return null;
    const now = Date.now();
    meta.tokenUsage = accumulateTokenUsage(meta.tokenUsage, turn, now);
    // 保命轮换水位（2026-09-03 OOM 根治）：随每轮记账累加，chat/task 共用入口；阈值见 session-rotate.ts
    // 2026-09-05：只累加未命中缓存的增量（input - cacheRead）。缓存命中的历史重放不占
    // 增量内存、堆风险远低于账面数字；全量口径曾让单轮 460 万（94% 命中）的任务每发必转。
    // 计费口径不受影响（tokenUsage.total 照全量累加）。
    meta.sessionInputTokens =
      (meta.sessionInputTokens ?? 0) +
      Math.max(0, (turn.inputTokens ?? 0) - (turn.cacheReadTokens ?? 0));

    const idx = meta.currentActionId
      ? meta.actions.findIndex((a) => a.id === meta.currentActionId)
      : -1;
    const current = idx >= 0 ? meta.actions[idx] : undefined;
    if (current && shouldAttributeTurnToAction(current.status, opts?.runKind)) {
      const next: ActionRecord = {
        ...current,
        tokenUsage: accumulateTokenUsage(current.tokenUsage, turn, now),
      };
      meta.actions = [
        ...meta.actions.slice(0, idx),
        next,
        ...meta.actions.slice(idx + 1),
      ];
    }

    await writeMeta(meta);
    return assembleTask(meta, []);
  });
  // run 内水位探针（2026-09-22 自动压缩续接）：记账即查水位、锁外触发（cancel 不进任务锁）。
  // 未登记触发器（chat / run 空窗）= no-op，注册表见 session-rotate。
  if (task) maybeFireMidRunRotation(taskId, rotationUsageOf(task));
  return task;
};

/**
 * V0.6.6：编辑任务的「建任务字段」（详情页编辑弹窗用）
 *
 * 只放可安全后改的软配置：title / feishuStoryUrl / repoFeatureBranches / repoPaths。
 * 不在此改 model（SDK Run 启动时绑定、改了只能换新 agent）/ mode（切通路）/
 * repoStatus / runStatus / actions。
 *
 * 入参语义：字段为 undefined = 不改、传值 = 改、传 null = 显式清空（仅可空字段）。
 */
export interface UpdateTaskFieldsInput {
  title?: string;
  /**
   * 显式清 / 设 chat 自动标题挂起标记。
   * false → 删除字段（用户手动改名、生成完成、超时放弃）；true 一般只在建任务时写。
   * 注意：首条消息截断改标题（deriveChatTitleFromMessage）不传本字段，
   * 故意保留 pending，让 SDK 生成结果还能覆盖临时截断标题。
   */
  titleAutoPending?: boolean;
  feishuStoryUrl?: string | null;
  /**
   * 手填 wk 需求编号：传值 = 改、传 null / 空串 = 清空回退派生值。
   * 与飞书链接不同、这个字段没有身份闸门——改错了下次门禁自己会跳过、不留坏状态。
   */
  reqId?: string | null;
  repoFeatureBranches?: Record<string, string> | null;
  /**
   * 任务模式整份替换仓库列表（至少 1 仓）。锁外拆已解绑仓 worktree，CAS 后再写 meta。
   * 新仓的 per-repo 快照由前端从 settings 取好随行传（server 读不到 localStorage）。
   */
  repoPaths?: string[];
  /** 仅新增仓的快照、merge 进现有 map（已有仓的 key 忽略、不覆盖建 task 时的固化值） */
  addRepoBaseBranches?: Record<string, string>;
  addRepoTestBranches?: Record<string, string>;
  addRepoDevBranches?: Record<string, string>;
  addRepoBranchTemplates?: Record<string, string>;
}

export class TaskFieldUpdateError extends Error {
  constructor(
    message: string,
    readonly httpStatus: 400 | 409 | 503,
  ) {
    super(message);
    this.name = "TaskFieldUpdateError";
  }
}

/**
 * 读 config.json 失败（Windows 杀软占用 / 手改 JSON 没写完 / 权限），无法确认新仓是不是只读仓。
 * 建任务（`action = "创建任务"`）与更新仓库（`"修改仓库"`）共用：路由层据此回 503 + 可读文案，
 * 而不是泛化的 500 `create_failed` / 400 `bad_request`（前端 toast 直接显示 `error` 字符串）。
 *
 * 继承 {@link TaskFieldUpdateError} 是有意的：`PATCH /api/tasks/[id]` 已有的
 * `instanceof TaskFieldUpdateError` 分支会把它按 `httpStatus` + `message` 映射出去，两条更新路径不用再改那个路由；
 * `POST /api/tasks` 则按本类单独映射成 503 + `code: "settings_unreadable"`。
 * 文案不含 config 内容 / 异常消息（只说「读不了」+ 怎么办），可原样展示给用户。
 */
export class SettingsUnreadableError extends TaskFieldUpdateError {
  /** 稳定错误码（响应体 `code` 字段；前端 task-store 会透传成 ApiRequestError.code） */
  readonly code = "settings_unreadable" as const;

  constructor(action: "创建任务" | "修改仓库") {
    super(
      action === "创建任务"
        ? "读取设置（config.json）失败，无法确认哪些仓库是只读仓；为避免只读标记丢失，已取消创建任务。请稍后重试，并检查 config.json 是否被其它程序占用或内容不完整"
        : "读取设置（config.json）失败，无法确认新增的仓库是否为只读仓；为避免只读保护被绕过，已取消修改仓库。请稍后重试，并检查 config.json 是否被其它程序占用或内容不完整",
      503,
    );
    this.name = "SettingsUnreadableError";
  }
}

export type UpdateTaskFieldsResult = {
  task: Task;
  /** 仓列表是否真变了（要关会话、推进时强制新 agent） */
  reposChanged: boolean;
  unboundRepoPaths: string[];
};

const pruneRepoMap = <V,>(
  current: Record<string, V> | undefined,
  allowed: Set<string>,
): Record<string, V> | undefined => {
  if (!current) return undefined;
  const next: Record<string, V> = {};
  for (const [repo, v] of Object.entries(current)) {
    if (allowed.has(repo)) next[repo] = v;
  }
  return Object.keys(next).length > 0 ? next : undefined;
};

const mergeNewRepoSnapshots = <V,>(
  current: Record<string, V> | undefined,
  incoming: Record<string, V> | undefined,
  addedSet: Set<string>,
): Record<string, V> | undefined => {
  if (!incoming) return current;
  const merged: Record<string, V> = { ...current };
  for (const [repo, v] of Object.entries(incoming)) {
    if (addedSet.has(repo) && v) merged[repo] = v;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
};

const parseNextRepoPaths = (raw: string[]): string[] => {
  const seen = new Set<string>();
  const nextPaths: string[] = [];
  for (const item of raw) {
    const p = item.trim().replace(/\/+$/, "");
    if (p && !seen.has(p)) {
      seen.add(p);
      nextPaths.push(p);
    }
  }
  if (nextPaths.length === 0) {
    throw new TaskFieldUpdateError("任务至少绑定一个仓库", 400);
  }
  return nextPaths;
};

/** 标题 / 飞书 / 需求编号：不碰仓列表，阶段 1 锁内即可落盘 */
const applyNonRepoTaskFields = (
  meta: TaskMetaV06,
  input: UpdateTaskFieldsInput,
): void => {
  // 标题：空忽略、保持原值（前端已校验非空、这里兜底防误清）
  if (input.title !== undefined) {
    const t = input.title.trim();
    if (t) meta.title = t;
  }

  // chat 自动标题挂起：false → 删字段；true → 显式置位
  if (input.titleAutoPending !== undefined) {
    if (input.titleAutoPending) meta.titleAutoPending = true;
    else delete meta.titleAutoPending;
  }

  // 飞书链接：改动时同步「建任务自动生成的那条 url 上下文文档」、否则 agent 读 contextDocs 仍是旧链接、两处漂移
  // 身份闸门：isolateWorktree / 轻量态只在创建时按「有无 storyUrl」落盘一次，禁止编辑时有↔无切换
  if (input.feishuStoryUrl !== undefined) {
    const oldUrl = meta.feishuStoryUrl;
    const newUrl = input.feishuStoryUrl?.trim() || undefined;
    const oldHas = !!(oldUrl ?? "").trim();
    const newHas = !!newUrl;
    if (oldHas !== newHas) {
      throw new Error("日常/需求身份创建后不可改、需要请新建任务");
    }
    meta.feishuStoryUrl = newUrl;
    if (oldUrl && oldUrl !== newUrl && newUrl && meta.contextDocs) {
      const doc = meta.contextDocs.find(
        (d) => d.type === "url" && d.content === oldUrl,
      );
      if (doc) doc.content = newUrl;
    }
  }

  // wk 需求编号：null / 空串 / 非法字面 → 删字段（回退派生值）；合法值原样落盘
  if (input.reqId !== undefined) {
    const next = normalizeReqId(input.reqId ?? undefined);
    if (next) meta.reqId = next;
    else delete meta.reqId;
  }
};

/** 被测业务分支：仅 QA 任务可改（跟 createTask 同款清洗） */
const applyQaFeatureBranches = (
  meta: TaskMetaV06,
  input: UpdateTaskFieldsInput,
): void => {
  if (input.repoFeatureBranches === undefined || meta.workRole !== "qa") return;
  if (input.repoFeatureBranches === null) {
    meta.repoFeatureBranches = undefined;
  } else {
    const allowed = new Set(meta.repoPaths);
    const cleaned: Record<string, string> = {};
    for (const [repo, branch] of Object.entries(input.repoFeatureBranches)) {
      const b = branch?.trim();
      if (allowed.has(repo) && b) cleaned[repo] = b;
    }
    meta.repoFeatureBranches =
      Object.keys(cleaned).length > 0 ? cleaned : undefined;
  }
  // 测试任务改 / 清被测业务分支后，旧 gitBranches 不能继续冒充当前配置。
  // 分支名仍一致的记录保留提交 SHA；变化或清空的记录等下个 Action 重新准备并写入。
  if (meta.gitBranches) {
    meta.gitBranches = meta.gitBranches.filter(
      (info) =>
        meta.repoFeatureBranches?.[info.repoPath]?.trim() === info.name,
    );
    if (meta.gitBranches.length === 0) delete meta.gitBranches;
  }
};

/** 仓列表已确认可写：剪 5 张 map + gitBranches + 清会话锚点 */
const applyRepoReplaceMeta = async (
  meta: TaskMetaV06,
  nextPaths: string[],
  oldPaths: string[],
  input: UpdateTaskFieldsInput,
  /** 阶段 1 已确认过的快照（有新仓时必非 null）：阶段 2 重读失败时兜底，免得新仓标记在两段锁之间丢掉 */
  flagsHint: RepoFlagPaths | null,
): Promise<string[]> => {
  const unboundRepoPaths: string[] = [];
  const newSet = new Set(nextPaths);
  const addedSet = new Set(nextPaths.filter((p) => !oldPaths.includes(p)));
  for (const p of oldPaths) {
    if (!newSet.has(p)) unboundRepoPaths.push(p);
  }
  meta.repoPaths = nextPaths;
  meta.repoBaseBranches = mergeNewRepoSnapshots(
    pruneRepoMap(meta.repoBaseBranches, newSet),
    input.addRepoBaseBranches,
    addedSet,
  );
  meta.repoTestBranches = mergeNewRepoSnapshots(
    pruneRepoMap(meta.repoTestBranches, newSet),
    input.addRepoTestBranches,
    addedSet,
  );
  meta.repoDevBranches = mergeNewRepoSnapshots(
    pruneRepoMap(meta.repoDevBranches, newSet),
    input.addRepoDevBranches,
    addedSet,
  );
  meta.repoBranchTemplates = mergeNewRepoSnapshots(
    pruneRepoMap(meta.repoBranchTemplates, newSet),
    input.addRepoBranchTemplates,
    addedSet,
  );
  meta.repoFeatureBranches = pruneRepoMap(meta.repoFeatureBranches, newSet);
  meta.nonGitRepoPaths = computeNonGitRepoPaths(meta.repoPaths);
  // 阶段 2 现读一次（阶段 1 之后用户可能改过配置）；读不出来 → 先用阶段 1 的快照，
  // 都没有（无新仓、config 坏了）→ null = 保留 meta 里原值、不覆盖（见 applyRepoFlagSnapshot）
  applyRepoFlagSnapshot(
    meta,
    (await snapshotRepoFlagPaths(meta.repoPaths)) ?? flagsHint,
  );
  // gitBranches 跟 featureBranches 解耦：解绑即使没改被测分支也要剪掉该仓记录
  if (meta.gitBranches) {
    meta.gitBranches = meta.gitBranches.filter((b) => newSet.has(b.repoPath));
    if (meta.gitBranches.length === 0) delete meta.gitBranches;
  }
  meta.sessionAgentId = undefined;
  return unboundRepoPaths;
};

const snapshotWorktreeTaskLike = (meta: TaskMetaV06): WorktreeTaskLike => ({
  id: meta.id,
  mode: meta.mode,
  repoPaths: [...meta.repoPaths],
  isolateWorktree: meta.isolateWorktree,
  nonGitRepoPaths: meta.nonGitRepoPaths,
  readonlyRepoPaths: meta.readonlyRepoPaths,
  scriptRepoPaths: meta.scriptRepoPaths,
});

/**
 * 编辑任务字段。仓列表替换拆成两段锁：阶段 1 快照 old/new 并落非仓字段，
 * 锁外跑 git 拆/挪（remove/move 各 60s），阶段 2 CAS `repoPaths` 仍是 old 再写仓列表。
 * git 失败不写仓；CAS 失败 409（worktree 可能已跟上 aborted 的 next，下次 ensure + prune 兜）。
 */
/**
 * 写本任务关联的飞书群（任务本地关联，项目群碰都不碰）。
 *
 * - 传 `{ chatId, chatName? }` = 关联到这个群（自动创建/手动绑定/重建都走这里落盘）。
 * - 传 `null` = 取消关联，回落读项目群默认。
 * - 锁内 read-modify-write + 刷 `updatedAt`（群回流按 updatedAt 倒序扫任务，刚绑的优先）。
 *   刷时间是刻意的：跟 `updateTaskFields` 改标题/链接同口径——用户刚动手就算已读，
 *   详情页 `markTaskSeen` 会清侧栏琥珀点、列表按最近排序会顶上来，都是“刚操作过”的正常表现。
 * - 返回 hydrate 后的最新 Task（调用方直接拿去刷 UI，不用再读一次）。
 */
export const setTaskGroupAssociation = async (
  id: string,
  assoc: { chatId: string; chatName?: string } | null,
): Promise<Task | null> => {
  const task = await withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return null;
    if (assoc) {
      meta.feishuGroupChatId = assoc.chatId;
      if (assoc.chatName?.trim()) meta.feishuGroupChatName = assoc.chatName.trim();
      else delete meta.feishuGroupChatName;
    } else {
      delete meta.feishuGroupChatId;
      delete meta.feishuGroupChatName;
    }
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return hydrateTask(meta);
  });
  // 绑定飞书群时立即失效记忆证据、排除任务策略并标脏会话暴露状态；取消群关联保持保守、不自动解除排除
  if (task && assoc) {
    try {
      const m = await import("./memory/store");
      if (m.hasMemoryDbSync()) {
        await Promise.all([
          m.memoryStore.upsertTaskPolicy(id, {
            isExcluded: true,
            historyIncluded: false,
            excludeReason: "feishu_group_bound",
            bumpSourceEpoch: true,
          }),
          m.memoryStore.invalidateTaskEvidence({
            taskId: id,
            reason: "feishu_group_bound",
            removeSavedSources: true,
          }),
        ]);
      }
    } catch {
      // best-effort：记忆失效异常不阻断群绑定主流程
    }
  }
  return task;
};

/**
 * 写本任务「群答疑回复是否流式」的任务级覆盖（需求群弹窗里的开关）。
 *
 * - `true` / `false` = 这个任务自己的选择；`null` = 清掉覆盖、跟随设置页的全局「流式回复」。
 * - 只改这一个字段、**不刷 `updatedAt`**：这是个偏好开关，不是「刚操作了任务」——
 *   刷了会让任务顶到列表最前、清侧栏琥珀点（跟群关联那种「刚动手」的口径不同）。
 * - 返回 hydrate 后的最新 Task；任务不存在返回 null。
 */
export const setTaskGroupStreaming = async (
  id: string,
  value: boolean | null,
): Promise<Task | null> =>
  withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return null;
    if (value === null) delete meta.feishuGroupStreaming;
    else meta.feishuGroupStreaming = value;
    await writeMeta(meta);
    return hydrateTask(meta);
  });

export const updateTaskFields = async (
  id: string,
  input: UpdateTaskFieldsInput,
): Promise<UpdateTaskFieldsResult | null> => {
  const phase1 = await withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return null;

    applyNonRepoTaskFields(meta, input);

    let pending: {
      oldPaths: string[];
      nextPaths: string[];
      taskLike: WorktreeTaskLike;
      /** 新加仓的只读 / 脚本仓快照（无新仓为 null），阶段 2 重读失败时兜底 */
      flagsHint: RepoFlagPaths | null;
    } | null = null;

    if (input.repoPaths !== undefined) {
      if (meta.runStatus === "running") {
        throw new TaskFieldUpdateError("任务正在运行，不能改仓库", 409);
      }
      const nextPaths = parseNextRepoPaths(input.repoPaths);
      if (!sameRepoPathList(meta.repoPaths, nextPaths)) {
        pending = {
          oldPaths: [...meta.repoPaths],
          nextPaths,
          taskLike: snapshotWorktreeTaskLike(meta),
          // 新仓的只读标记确认不了就在这里拒绝：早于阶段 1 落盘与锁外的 git 拆 / 挪，不留「worktree 已动、meta 没跟上」的半截状态
          flagsHint: await requireRepoFlagsForAddedRepos(meta.repoPaths, nextPaths),
        };
      }
    }

    // 仓列表没变：被测分支现在就能写。仓列表要换时等阶段 2（allowed set 是 next）
    if (!pending) applyQaFeatureBranches(meta, input);

    meta.updatedAt = Date.now();
    await writeMeta(meta);
    if (!pending) {
      return {
        kind: "done" as const,
        result: {
          task: await hydrateTask(meta),
          reposChanged: false,
          unboundRepoPaths: [] as string[],
        },
      };
    }
    return { kind: "pending" as const, ...pending };
  });

  if (!phase1) return null;
  if (phase1.kind === "done") return phase1.result;

  await syncTaskWorktreesToRepoPaths(
    phase1.taskLike,
    phase1.oldPaths,
    phase1.nextPaths,
  );

  return withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return null;
    if (meta.runStatus === "running") {
      throw new TaskFieldUpdateError("任务正在运行，不能改仓库", 409);
    }
    if (!sameRepoPathList(meta.repoPaths, phase1.oldPaths)) {
      throw new TaskFieldUpdateError(
        "仓库列表已被其他操作改过，请刷新后重试",
        409,
      );
    }
    const unboundRepoPaths = await applyRepoReplaceMeta(
      meta,
      phase1.nextPaths,
      phase1.oldPaths,
      input,
      phase1.flagsHint,
    );
    applyQaFeatureBranches(meta, input);
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return {
      task: await hydrateTask(meta),
      reposChanged: true,
      unboundRepoPaths,
    };
  });
};

/**
 * chat 自动标题提交：锁内复查 titleAutoPending，仍为 true 才写标题并清挂起。
 * 用户中途手动改名后 pending 已清 → 返 null、不覆盖。
 */
export const commitAutoGeneratedChatTitle = async (
  id: string,
  title: string,
): Promise<Task | null> =>
  withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return null;
    if (meta.titleAutoPending !== true) return null;
    const t = title.trim();
    if (!t) return null;
    meta.title = t;
    delete meta.titleAutoPending;
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

/**
 * 首条消息派生标题的原子写入（加任务锁并校验仍处于自动命名占位态）。
 * 若用户已手动改名（titleAutoPending 已清或当前标题不再是占位名），返回 null 绝不覆盖。
 */
export const commitDerivedChatTitle = async (
  id: string,
  title: string,
): Promise<Task | null> =>
  withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return null;
    if (meta.titleAutoPending !== true || !isPlaceholderChatTitle(meta.title)) {
      return null;
    }
    const t = title.trim();
    if (!t) return null;
    meta.title = t;
    delete meta.titleAutoPending;
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

/**
 * V0.6.24：chat 模式「切模型」——持久化到 meta.model
 *
 * 单独拎出来、不并进 updateTaskFields：model 不是软配置、是「下一个 SDK run 启动时用谁」的
 * 硬约束。改了不影响正在跑的 run（SDK 把模型绑死在 run 上）、下一轮 agent 启动时才生效。
 * 「running 时禁用切换」由调用方（chat-view 模型选择器）负责、这里只管落盘。
 */
export const setTaskModel = async (
  id: string,
  model: ModelSelection,
  expectedProvider?: string,
): Promise<Task | null> =>
  withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return null;
    const expected = expectedProvider?.trim();
    if (expected) {
      const currentProvider =
        meta.provider?.trim() ||
        (meta.sessionAgentId && sessionAgentIdLooksAntigravity(meta.sessionAgentId)
          ? ANTIGRAVITY_PROVIDER_ID
          : "cursor");
      if (currentProvider !== expected) {
        throw new TaskFieldUpdateError("提供方已切换，模型未保存，请重新选择", 409);
      }
    }
    meta.model = model;
    meta.modelPinned = true;
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

/**
 * 本窗口切提供方（可同时改写默认模型）。跟切模型同款：只落盘、下一轮启动才生效。
 * V2a：chat 空闲可切；task 空闲可切（idle/awaiting_user/error + 无活步骤），
 * running/活步骤（running/awaiting_ack，注意是 action 状态）/终态（merged/abandoned）禁切。
 * 切必须清 sessionAgentId（两条自定义锚点同形分不清，禁拿 B 凭据 resume A 会话）、
 * 模型必须跟新提供方走（不留上一家 id）。水位不手清（下次 create 重置）。
 * 不做原生 resume、不做自动故障转移。内存旧会话由下轮 advance 复用防线强制 fresh。
 */
export const setTaskProvider = async (
  id: string,
  provider: string,
  model?: ModelSelection,
): Promise<Task | null> =>
  withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return null;
    // 硬约束 1：running 中禁止切（前端 disabled/latch 只是体验，后端必须再判）。
    if (meta.runStatus === "running") {
      throw new Error("正在运行中，不能切换提供方");
    }
    if (isProviderSwitchLocked(meta)) {
      const cur = (meta.actions ?? []).find(
        (a) => a.id === meta.currentActionId,
      );
      if (meta.repoStatus === "merged" || meta.repoStatus === "abandoned") {
        throw new Error("任务已终态，不能切换提供方");
      }
      // 注意：这里只剩 running 分支。awaiting_ack 不锁（run 已结束，等的是人审阅）——
      // 外层 isProviderSwitchLocked 同口径，awaiting_ack 根本进不来；之前里层写着
      // awaiting_ack 是死代码，删了别加回来（想收紧先改外层，保持两处同口径）。
      if (cur?.status === "running") {
        throw new Error("当前步骤运行中，不能切换提供方，等停下来再切");
      }
      throw new Error("当前状态不能切换提供方");
    }
    // prev 缺省 cursor：从没定过提供方的老任务按旧口径（展示层 resolveTaskProvider 同口径）。
    // 补戳的 prev 则分三种（见 LEGACY_UNKNOWN_PROVIDER）：已知旧家用旧家；
    // 未知旧家看会话锚点——pi-sessions 形态说明跑过自定义，猜 cursor 会在切回时反向 400，
    // 改打哨兵（任何新家都跳过、回退新家默认）；agy: 形态归 Antigravity；无锚点则是 cursor 时代的老任务。
    const prevKnown = meta.provider?.trim() || null;
    const prev =
      prevKnown ??
      (meta.sessionAgentId && sessionAgentIdLooksAntigravity(meta.sessionAgentId)
        ? ANTIGRAVITY_PROVIDER_ID
        : "cursor");
    const stampPrev =
      prevKnown ??
      (meta.sessionAgentId && sessionAgentIdLooksAntigravity(meta.sessionAgentId)
        ? ANTIGRAVITY_PROVIDER_ID
        : meta.sessionAgentId && sessionAgentIdLooksCustom(meta.sessionAgentId)
          ? LEGACY_UNKNOWN_PROVIDER
          : "cursor");
    meta.provider = provider;
    const nextModel = modelForProviderSwitch(model);
    if (prev !== provider) {
      // 给无戳历史补旧家戳（当前 action 及之前所有）：切家后 resolveSessionModel
      // 认得出这些 action 是上一家的、自动回退 task.model（刚落盘的新家默认）。
      // 已有戳的不覆盖；下次本家的新 action 落新戳后自愈。
      stampActionsProviderForSwitch(meta.actions, stampPrev);
      // 两条自定义之间 sessionMatchesProvider 分不出来（都是 pi 锚点），
      // 切提供方必须丢掉旧会话，下一轮 Agent.create，禁止 resume 到别人的 HTTP 上。
      meta.sessionAgentId = undefined;
      // 内存旧会话也在（空闲常驻），光清落盘锚点不够：下轮勾着「续用」会直接往旧会话 send。
      // 通过 runner-shared 的注册表同步关掉（打破 task-fs ↔ task-runner 循环依赖）；
      // 用默认 reap（带孤儿进程二次扫）：切家后没有马上 fork，新会话是用户下次推进/发消息才起，
      // 不存在“误杀新 shell”的窗口；旧会话的子 shell 孤儿必须现在收，否则漏到 boot 孤儿扫描才清。
      // advance 的复用防线（比对会话 providerId）是第二道，专防没走这里的老会话。
      invokeCloseTaskSession(id, undefined);
      // 模型跟新提供方走：没配默认就清空，不能留上一家的 id
      meta.model = nextModel;
      meta.modelPinned = undefined;
    } else if (nextModel) {
      meta.model = nextModel;
      meta.modelPinned = undefined;
    }
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

/**
 * V0.8：chat 模式「选工作目录」——替换 meta.repoPaths（区别于 updateTaskFields 的追加语义）。
 *
 * 自由对话直接用原生 picker 选文件夹当 agent cwd（对齐 codex / Cursor Agent Window）、重选即替换、
 * 空数组 = 不绑（agent 起在 Flowship 项目本身、getEffectiveCwd fallback process.cwd()）。
 * 跟切模型同款硬约束：cwd 在 SDK run 启动时绑死、改了下一轮 agent 启动才生效（调用方 running 时禁用入口）。
 */
export const setTaskRepoPaths = async (
  id: string,
  repoPaths: string[],
): Promise<Task | null> =>
  withTaskLock(id, async () => {
    const meta = await readMetaV06(id);
    if (!meta) return null;
    const nextPaths = repoPaths
      .map((p) => p.trim().replace(/\/+$/, ""))
      .filter((p) => p.length > 0);
    // 有新加的仓而 config 读不出来 → 抛 SettingsUnreadableError（早于任何改动；meta 是局部对象、没落盘）
    const addedFlags = await requireRepoFlagsForAddedRepos(meta.repoPaths, nextPaths);
    meta.repoPaths = nextPaths;
    // chat 重选工作目录也要刷新快照（cwd / 路径映射契约同一份）
    meta.nonGitRepoPaths = computeNonGitRepoPaths(meta.repoPaths);
    // 有新仓 → 用刚确认过的快照；无新仓 → 现读，读出错（null）保留 meta 里原值、不覆盖（见 applyRepoFlagSnapshot）
    applyRepoFlagSnapshot(meta, addedFlags ?? (await snapshotRepoFlagPaths(meta.repoPaths)));
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

// ----------------- 公开 API（V0.6 新）：action / repoStatus / runStatus / gitBranches / mr -----------------

/**
 * 创建一条新 action 记录、追加到 actions[] 末尾
 *
 * - 自动分配 n（= 现有 actions.length + 1、不复用 cancelled 的）
 * - 自动分配 id（= `act_<n>`）
 * - artifactPath：所有 action 都生成（V0.6.0.1 起 chat 独立 mode、不再是 action 类型）
 * - 写入后 runStatus 自动转为 running、currentActionId 指向新 action
 *
 * 返回新创建的 action（callers 拿 n / artifactPath 拼 prompt）
 */
export const appendAction = async (
  taskId: string,
  input: {
    type: ActionType;
    userInstruction: string;
    agentModel?: ModelSelection;
    /** 跑这个 action 时的提供方（advance 按创建瞬间 task.provider 快照；空=未知、不记） */
    agentProvider?: string;
    /** V0.x：联调推送方式（仅 dev 传）——direct 直推 / mr 提 PR */
    devPushMode?: DevPushMode;
    /** V0.9：自定义 action 指向的定义 id（仅 type=custom 传） */
    customActionId?: string;
    /** V0.9：自定义 action 展示名快照（仅 type=custom 传） */
    customLabel?: string;
  },
  /**
   * 锁内 prepare → 同步复查 guard → commit。
   * advance 传 `() => isOpOwner(opHandle)`：claim 后若已被 stop revoke，
   * 拒绝追加幽灵 action（与 stop 重读收尾形成互斥闭环，见 stop-task）。
   */
  opts?: { guard?: () => boolean },
): Promise<{ task: Task; action: ActionRecord } | null> =>
  withTaskLock(taskId, async () => {
    // ① 锁内同步 guard 快查
    if (opts?.guard && !opts.guard()) return null;
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    // 终态 task 上追加 running action 一律非法（finalize 裸写不受影响）
    if (isTerminalRepoStatus(meta.repoStatus)) return null;
    const now = Date.now();
    const n = meta.actions.length + 1;
    const id = newActionId(n);
    const artifactPath = actionArtifactRelPath(n, input.type);

    const action: ActionRecord = {
      id,
      n,
      type: input.type,
      status: "running",
      userInstruction: input.userInstruction,
      artifactPath,
      startedAt: now,
      endedAt: null,
      // V0.6.28：快照创建时的 effective cwd——task 中途追加仓库后 cwd 会变、
      // artifact 链接渲染必须按写入时基准解析（详见 types.ts ActionRecord.cwd）
      // V0.10：隔离 task 快照的是 worktree cwd（artifact 相对路径基准就是 worktree）
      cwd: getTaskCwd(meta),
      agentModel: input.agentModel,
      // 跑在哪家：resolveSessionModel 只认同家的 action 模型（切家后旧 id 在新家无效）
      agentProvider: input.agentProvider,
      // V0.x：仅 dev action 带推送方式（其它 undefined）
      devPushMode: input.type === "dev" ? input.devPushMode : undefined,
      // V0.9：仅 custom action 带定义 id + 展示名快照（用于运行时读 playbook + 历史展示）
      customActionId: input.type === "custom" ? input.customActionId : undefined,
      customLabel: input.type === "custom" ? input.customLabel : undefined,
    };

    meta.actions = [...meta.actions, action];
    meta.currentActionId = id;
    meta.runStatus = "running";
    if (input.agentModel?.id?.trim()) {
      meta.model = input.agentModel;
      meta.modelPinned = undefined;
    }
    meta.updatedAt = now;

    // ③ prepare：脏值只在 tmp——meta.json 未动
    const prepared = await prepareMetaWrite(meta);
    // 测试插桩：prepare 之后、同步复查之前（故意 await，模拟 IO 间隙）
    await failpoint("append.afterPrepare");
    // ④ 提前短路（省 rename）——权威检查在 commit(finalGuard) 内、rename 紧前
    if (opts?.guard && !opts.guard()) {
      await prepared.abort();
      return null;
    }
    // finalGuard 进 commit——failpoint await 后、rename 前同步验；失主拒写
    const committed = await prepared.commit(opts?.guard);
    if (!committed) return null;
    const task = await hydrateTask(meta);
    return { task, action };
  });

/** patchAction / patchActionIfOwner 共用的可改字段 */
type ActionPatchFields = Partial<
  Pick<
    ActionRecord,
    | "status"
    | "sideEffects"
    | "agentModel"
    // 写回 agentModel 必须连戳一起改（task-model.planResumeModel），否则
    // resolveSessionModel 的跨家守卫会把刚写回的新家模型当旧家的跳过
    | "agentProvider"
    | "artifactUpdatedAt"
  >
>;

/**
 * action 状态迁移的统一副作用（patchAction / patchActionIfOwner / patchActionAndRunStatusIfOpFresh 共用）：
 *   - running → 非 running：落 endedAt；任何 → running：清 endedAt（awaiting_ack → completed 等不动）
 *   - 同步结算「实际运行时长」activeMs / runningSince（口径见 lib/action-active-time）
 *
 * 三个 patch 入口原先各手写一份 endedAt 判断，新增副作用要改三处且必漏；收敛到这里，
 * 以后 status 迁移要加什么副作用只改本函数。直接改 `next`（调用方刚展开出来的新对象）。
 *
 * @param prev  迁移前的 action（用它的 status / activeMs / runningSince 判定）
 * @param next  已合入 patch 的新 action（被就地补字段）
 */
const applyActionStatusTransition = (
  prev: ActionRecord,
  next: ActionRecord,
  nextStatus: ActionStatus | undefined,
  now: number,
): void => {
  if (!nextStatus) return;
  if (nextStatus !== "running" && prev.status === "running") next.endedAt = now;
  if (nextStatus === "running") next.endedAt = null;
  const settled = settleActiveTime(prev, nextStatus, now);
  if (settled) Object.assign(next, settled);
};

/**
 * patch 单条 action 状态 / 副作用
 * - status 转 awaiting_ack / completed / error / cancelled 时自动 set endedAt（见 applyActionStatusTransition）
 * - runStatus / currentActionId 不在这里改（独立 setTaskRunStatus）
 */
export const patchAction = async (
  taskId: string,
  actionId: string,
  patch: ActionPatchFields,
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    const idx = meta.actions.findIndex((a) => a.id === actionId);
    if (idx < 0) return null;
    const action = meta.actions[idx]!;
    const now = Date.now();
    const next: ActionRecord = {
      ...action,
      ...patch,
    };
    applyActionStatusTransition(action, next, patch.status, now);
    meta.actions = [
      ...meta.actions.slice(0, idx),
      next,
      ...meta.actions.slice(idx + 1),
    ];
    if (patch.agentModel?.id?.trim()) {
      meta.model = patch.agentModel;
      meta.modelPinned = undefined;
    }
    meta.updatedAt = now;
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

// appendActionSideEffectMR 已删——MR 双投影改走 upsertMRWithActionSideEffect 单事务

/**
 * 直接设置 task 级 runStatus / currentActionId（runner 用）
 * - currentActionId = null 表示 idle
 */
export const setTaskRunStatus = async (
  taskId: string,
  runStatus: RunStatus,
  currentActionId?: string | null,
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    meta.runStatus = runStatus;
    if (currentActionId !== undefined) {
      meta.currentActionId = currentActionId;
    }
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

/**
 * stop / finalize 的「扫非终态 action + 置 idle」锁内单次事务。
 *
 * 线性化：appendAction 持 withTaskLock 直到 `prepared.commit()`（含内部
 * renameWithRetry await）返回才放锁——本函数同锁排队，必排在 append 提交之后，
 * 因此必见刚落盘的 running action，不会漏扫成「action=running + task=idle」幽灵。
 *
 * @param exceptActionId 排除某 action（advance force-new 不用本函数；预留给对称 API）
 * @param toStatus 非终态收尾成 cancelled（stop/finalize）或 error
 * @param leaveAwaitingAck 只收 running、awaiting_ack 保留（归档用；与 exceptActionId 组合时 except 优先命中）
 * @returns 收尾后 hydrate 的 Task（事件文案 / publish 用）；meta 不存在 → null
 */
export const finalizeStaleAndIdleLocked = async (
  taskId: string,
  opts?: { exceptActionId?: string; toStatus?: "cancelled" | "error"; leaveAwaitingAck?: boolean },
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    const toStatus = opts?.toStatus ?? "cancelled";
    const now = Date.now();
    meta.actions = meta.actions.map((a) => {
      if (opts?.exceptActionId && a.id === opts.exceptActionId) return a;
      // 归档场景：只收 running，awaiting_ack 留给恢复后继续 ack（agent 已结束、无活资源）
      if (a.status === "awaiting_ack" && opts?.leaveAwaitingAck) return a;
      if (a.status !== "running" && a.status !== "awaiting_ack") return a;
      return {
        ...a,
        // running → 终态时结算运行时长（awaiting_ack 本就不在跑，settle 返 null、不动）
        ...(settleActiveTime(a, toStatus, now) ?? {}),
        status: toStatus,
        // running→终态自动落 endedAt；已有 endedAt（少见）保留
        endedAt: a.endedAt ?? now,
      };
    });
    meta.runStatus = "idle";
    meta.updatedAt = now;
    const prepared = await prepareMetaWrite(meta);
    await prepared.commit();
    return await hydrateTask(meta);
  });

/**
 * 条件切等待：仅当「当前没有正在跑的 action」时、才把 runStatus 切 awaiting_user（+ 清 currentActionId）。
 *
 * 防「秒推下一 action」race（僵尸组合、旧 wait 协议时代踩过、V0.11 沿用防御）：
 *   用户推进新 action → runStatus 已设 running、新 action 在跑；此时旧 agent 迟到的
 *   awaiting 通知（不带 action_id 的 submit_work 调用）若用裸 setTaskRunStatus、会把
 *   running 错覆盖回 awaiting_user（还顺手清了 currentActionId）→ 新 action 明明在跑、
 *   UI 却显示「等待回复」、推进 / 终结 / 再聊聊按钮误亮（点了会和正在跑的 action 打架）。
 * 治法：read-compare-set 整段在 withTaskLock 内原子完成——读到「当前 action 已 running」就直接跳过、
 *   保住 running（杜绝「裸读 fresh + 再 set」之间的 TOCTOU race）。
 *
 * @returns 设成功 → 新 Task；跳过（已有 running action）或 meta 不存在 → null（调用方据此决定是否 publish）
 */
export const setTaskAwaitingIfIdle = async (
  taskId: string,
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    // 已有正在跑的新 action（说明用户已推进下一步）→ 不打回 awaiting_user、保住 running
    const current = meta.actions.find((a) => a.id === meta.currentActionId);
    if (current?.status === "running") return null;
    meta.runStatus = "awaiting_user";
    meta.currentActionId = null;
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

/**
 * 条件写 runStatus——仅当 `currentActionId` 仍等于本操作的 action 时才改。
 *
 * 防 stale owner 清理覆盖后继 B：旧 advance 见 gen stale 想把 running→idle，
 * 但 B 已 append 并改 currentActionId——CAS 失败则不碰共享状态。
 * read-compare-set 整段在 withTaskLock 内（同 setTaskAwaitingIfIdle）。
 *
 * @returns 写成功 → 新 Task；指针已变 / meta 不存在 → null
 */
export const setTaskRunStatusIfCurrentAction = async (
  taskId: string,
  expectedCurrentActionId: string,
  runStatus: RunStatus,
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    // 后继 B 已接管（currentActionId 已变）→ 不覆盖其 runStatus
    if (meta.currentActionId !== expectedCurrentActionId) return null;
    meta.runStatus = runStatus;
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

/**
 * 锁内结构条件——同 epoch 的并发 advance 不 bump opGen，仅靠 isFresh 挡不住。
 * 调用方（如 /question ack）应传入 ack 当时的 currentActionId + 期望的 action status。
 */
export type OpFreshExpected = {
  currentActionId?: string | null;
  actionStatus?: ActionStatus | readonly ActionStatus[];
};

/** 锁内验 expected（读完 meta / 定位 action 后调用） */
const matchesOpFreshExpected = (
  meta: TaskMetaV06,
  action: ActionRecord,
  expected?: OpFreshExpected,
): boolean => {
  if (!expected) return true;
  if (
    "currentActionId" in expected &&
    meta.currentActionId !== expected.currentActionId
  ) {
    return false;
  }
  if (expected.actionStatus !== undefined) {
    const allowed = (
      Array.isArray(expected.actionStatus)
        ? expected.actionStatus
        : [expected.actionStatus]
    ) as readonly ActionStatus[];
    if (!allowed.includes(action.status)) return false;
  }
  return true;
};

/**
 * 锁内验「actionId === currentActionId 且 status === running」。
 * submit_work 在 abort runningChecks 之前调用——旧 action 迟到重试不得杀新 action 的 check。
 */
export const isCurrentRunningAction = async (
  taskId: string,
  actionId: string,
): Promise<boolean> =>
  withTaskLock(taskId, async () => {
    const meta = await readMetaV06(taskId);
    if (!meta) return false;
    if (meta.currentActionId !== actionId) return false;
    const action = meta.actions.find((a) => a.id === actionId);
    return action?.status === "running";
  });

/**
 * 锁内条件 patch action（不动 runStatus / currentActionId）。
 *
 * 复用 prepare/commit + 锁内复查 isOwner 协议（同 patchActionAndRunStatusIfOpFresh），
 * 给 claim 前的 auto-approve 等「只改 action、已有 admission gen」路径用——
 * stop 若已把 awaiting_ack 写成 cancelled，结构条件 / isOwner 失败则拒写、不落「已通过」。
 *
 * @returns 写成功 → 新 Task；失主 / 结构不符 / 复查失败 / meta 不存在 → null
 */
export const patchActionIfOwner = async (
  taskId: string,
  actionId: string,
  patch: ActionPatchFields,
  isOwner: () => boolean,
  expected?: OpFreshExpected,
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    // ① 锁内同步 owner 快查
    if (!isOwner()) return null;
    // ② readMeta + 结构条件
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    // 终态后旧链 action 写非法（finalize 走裸 patchAction）
    if (isTerminalRepoStatus(meta.repoStatus)) return null;
    if (
      expected &&
      "currentActionId" in expected &&
      meta.currentActionId !== expected.currentActionId
    ) {
      return null;
    }
    const idx = meta.actions.findIndex((a) => a.id === actionId);
    if (idx < 0) return null;
    const action = meta.actions[idx]!;
    if (!matchesOpFreshExpected(meta, action, expected)) return null;

    const now = Date.now();
    const next: ActionRecord = {
      ...action,
      ...patch,
    };
    applyActionStatusTransition(action, next, patch.status, now);
    meta.actions = [
      ...meta.actions.slice(0, idx),
      next,
      ...meta.actions.slice(idx + 1),
    ];
    if (patch.agentModel?.id?.trim()) {
      meta.model = patch.agentModel;
      meta.modelPinned = undefined;
    }
    meta.updatedAt = now;

    // ③ prepare：脏值只在 tmp
    const prepared = await prepareMetaWrite(meta);
    // ④ 提前短路（省 rename）；权威检查在 commit(finalGuard) 内
    const structureStillOk =
      !expected ||
      !("currentActionId" in expected) ||
      expected.currentActionId === actionId;
    const finalGuard = (): boolean => isOwner() && structureStillOk;
    if (!finalGuard()) {
      await prepared.abort();
      return null;
    }
    const committed = await prepared.commit(finalGuard);
    if (!committed) return null;
    return await hydrateTask(meta);
  });

/**
 * op-fresh 条件事务——锁内验 isFresh + 结构条件后，
 * 一把写 action.status + runStatus + currentActionId；权威检查进 commit(finalGuard)。
 *
 * 时序：/question ackContext 分支若先 patchAction 再 setTaskRunStatus，两段 await 之间
 * stop 可完成并把 idle/cancelled 写回；旧代码无条件第二段写又把 running 盖回去。
 * 把「确认仍是 op owner + 状态变更」放进同一 withTaskLock 临界区。
 *
 * generation 只在 stop/DELETE/finalize 时 bump，普通 advance 不 bump——
 * 同 epoch 后继不是 stale。故额外验 expected.currentActionId / actionStatus，
 * 防旧 Q 把已 completed 的 A 改回 running、把 currentActionId 从 B 抢回 A。
 *
 * prepare / 复查 / commit 单次提交的线性化论证：
 * - prepare 只写 tmp，meta.json 未动——无锁读者（getTask/listTasks）看不到「被拒绝的」新值；
 * - prepare 后同步复查可提前短路（省 rename）；权威检查在 commit 内、rename 发起前同步执行
 *   （owner map 不受 task lock 约束——B 可在 failpoint await 期间接管）；
 * - 口径保留：换主若落在 rename await 内 ⇒ 线性序等于「A 先提交、B 后接管」；
 *   已保证每个接管者在 claim 之后紧跟一次过同一把 withTaskLock 的状态写——
 *   本临界区持锁直到 commit 返回，B 的写必然排在 A 的 rename 之后覆盖它。
 *
 * 为什么闭包注入而不是直接 import task-stream：task-fs 是底座、不反向依赖 runner 层状态
 * （opGen / runningTasks 等挂在 task-stream）；调用方传 `() => !isTaskOpStale(taskId, opGen)`。
 *
 * @returns 写成功 → 新 Task；已 stale / 结构不符 / 复查失败 abort / meta 不存在 → null
 */
export const patchActionAndRunStatusIfOpFresh = async (
  taskId: string,
  actionId: string,
  actionStatus: ActionStatus,
  runStatus: RunStatus,
  isFresh: () => boolean,
  expected?: OpFreshExpected,
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    // ① 锁内同步快查（内存 owner / epoch）
    if (!isFresh()) return null;
    // ② readMeta
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    // 终态后旧链 action+runStatus 写非法（finalize 走裸 setTaskRepoStatus/setTaskRunStatus）
    if (isTerminalRepoStatus(meta.repoStatus)) return null;
    // 结构条件——同 epoch 并发 advance 后 currentActionId / action.status 可能已变
    if (
      expected &&
      "currentActionId" in expected &&
      meta.currentActionId !== expected.currentActionId
    ) {
      return null;
    }
    const idx = meta.actions.findIndex((a) => a.id === actionId);
    if (idx < 0) return null;
    const action = meta.actions[idx]!;
    if (!matchesOpFreshExpected(meta, action, expected)) return null;

    const now = Date.now();
    const next: ActionRecord = {
      ...action,
      status: actionStatus,
    };
    applyActionStatusTransition(action, next, actionStatus, now);
    meta.actions = [
      ...meta.actions.slice(0, idx),
      next,
      ...meta.actions.slice(idx + 1),
    ];
    meta.runStatus = runStatus;
    meta.currentActionId = actionId;
    meta.updatedAt = now;

    // ③ prepare：脏值只在 tmp
    const prepared = await prepareMetaWrite(meta);

    // ④ 提前短路（省 rename）；权威检查在 commit(finalGuard) 内
    // （写后 action.status 已是目标态，结构复查 = expected.currentActionId 仍是本 actionId）
    const structureStillOk =
      !expected ||
      !("currentActionId" in expected) ||
      expected.currentActionId === actionId;
    const finalGuard = (): boolean => isFresh() && structureStillOk;
    if (!finalGuard()) {
      await prepared.abort();
      return null;
    }
    const committed = await prepared.commit(finalGuard);
    if (!committed) return null;
    // 返回的是提交时快照；提交后换主不影响已提交事实（hydrate 只是读、无需再查）
    return await hydrateTask(meta);
  });

/**
 * run-owner 条件写 runStatus——prepare / 同步复查 / 单次 commit。
 *
 * 锚点应是 runningTasks.instanceId（或 opGen），不能只比 currentActionId：
 * stop 后 B「唤醒同一 action」时指针可与旧 Q 相同，旧回滚仍会把 B 的 running 写成 idle。
 * 调用方传 `() => runningTasks.get(taskId)?.instanceId === myInstanceId`。
 *
 * owner Map（runningTasks）不受 task lock 保护——入口 isOwner 成功后仍可能在
 * readMeta/prepare 的 await 间被 forceClear + B 换主。prepare 后再同步查 isOwner，
 * false 则 abort（tmp 丢弃、meta.json 从未出现新值）。线性化论证同
 * {@link patchActionAndRunStatusIfOpFresh}。
 *
 * 闭包注入理由同 {@link patchActionAndRunStatusIfOpFresh}：task-fs 不反向依赖 task-stream。
 *
 * expectedRunStatus 结构条件——调用方入场读到的盘上状态（如 ask 僵尸兜底的
 * awaiting_user）在多段 await 后可能已被并发唤醒的后继写成 running；仅靠「无 session」
 * 挡不住 Agent.create 前窗口。锁内 readMeta 后验证盘上 runStatus 仍是入场值，变了拒写。
 *
 * @returns 写成功 → 新 Task；已非 owner / 结构不符 / 复查失败 abort / meta 不存在 → null
 */
export const setTaskRunStatusIfRunOwner = async (
  taskId: string,
  runStatus: RunStatus,
  isOwner: () => boolean,
  currentActionId?: string | null,
  expectedRunStatus?: RunStatus,
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    // ① 同步 isOwner 快查（false 早退）
    if (!isOwner()) return null;
    // ② readMeta
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    // 终态后旧链 runStatus 写非法（finalize 走裸 setTaskRunStatus）
    if (isTerminalRepoStatus(meta.repoStatus)) return null;
    // 盘上 runStatus 已不是调用方入场看到的值（后继已接管写入）→ 拒写
    if (expectedRunStatus !== undefined && meta.runStatus !== expectedRunStatus) {
      return null;
    }
    // ③ 构造新值 + prepare（脏值只在 tmp）
    meta.runStatus = runStatus;
    if (currentActionId !== undefined) {
      meta.currentActionId = currentActionId;
    }
    meta.updatedAt = Date.now();
    const prepared = await prepareMetaWrite(meta);
    // ④ 提前短路（省 rename）；权威检查在 commit(finalGuard) 内
    if (!isOwner()) {
      await prepared.abort();
      return null;
    }
    const committed = await prepared.commit(isOwner);
    if (!committed) return null;
    // 返回提交时快照；hydrate 只是读
    return await hydrateTask(meta);
  });

/**
 * 直接设置 task 级 repoStatus（用户在 ack dialog 选「合入」/「abandon」时）
 */
export const setTaskRepoStatus = async (
  taskId: string,
  repoStatus: RepoStatus,
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    meta.repoStatus = repoStatus;
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

/**
 * 单条仓库的 git branch upsert（V0.6.1 多仓适配）
 *
 * - 按 `repoPath` 匹配：已有同 repoPath 则替换、否则 append
 * - build / worktree 首次建条目时写入；之后可 patch baseBranch
 * - 可选 isOwner 合进 finalGuard（ensure 成功后的迟到 upsert 不得在失主后落盘）
 */
export const upsertGitBranch = async (
  taskId: string,
  gitBranch: GitBranchInfo,
  /** 可选 owner lease——合进 commit(finalGuard) */
  isOwner?: () => boolean,
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    if (isOwner && !isOwner()) return null;
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    // 终态拒写——finalize 后 prewarm 迟到不得重建 gitBranches
    // （与 finalize/setTaskRepoStatus 同把 withTaskLock，持锁期间终态不会被并发改）
    if (isTerminalRepoStatus(meta.repoStatus)) return null;
    const existing = meta.gitBranches ?? [];
    const idx = existing.findIndex((b) => b.repoPath === gitBranch.repoPath);
    meta.gitBranches =
      idx >= 0
        ? existing.map((b, i) => (i === idx ? gitBranch : b))
        : [...existing, gitBranch];
    meta.updatedAt = Date.now();
    // 走 prepare+commit(finalGuard) 体系
    const prepared = await prepareMetaWrite(meta);
    const finalGuard = (): boolean =>
      !isTerminalRepoStatus(meta.repoStatus) && (!isOwner || isOwner());
    if (!finalGuard()) {
      await prepared.abort();
      return null;
    }
    const committed = await prepared.commit(finalGuard);
    if (!committed) return null;
    return await hydrateTask(meta);
  });

/**
 * 写 task.feishuTesterUserKeys（V0.6.1 飞书 @ 测试人员记忆、2026-06-12 起存 user_key）
 *
 * - 首次 ship 时探到 / 用户填完后调一次、同 task 后续 ship 直接复用
 * - 空数组 = 显式记忆「没测试人 / 用户选了跳过 @」、跟 undefined 区分
 */
export const setFeishuTesterUserKeys = async (
  taskId: string,
  userKeys: string[],
  /** 可选锁内 caller 闸 */
  isOwner?: () => boolean,
  /**
   * 可选锁内结构条件（action lease）——该 action 必须仍是 currentActionId、
   * status running、且类型在允许集内（set_feishu_testers 语义 = ship 流程记忆）。
   * 结构条件真正进锁内 expected + finalGuard（验收点名「报告声称进了锁内、实际没有」）。
   */
  expectedAction?: { actionId: string; types: readonly ActionType[] },
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    if (isOwner && !isOwner()) return null;
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    // 锁内验结构条件——外层 fresh 检查后、拿锁前 action 可能已切换
    if (expectedAction) {
      const a = meta.actions.find((x) => x.id === expectedAction.actionId);
      if (
        meta.currentActionId !== expectedAction.actionId ||
        !a ||
        a.status !== "running" ||
        !expectedAction.types.includes(a.type)
      ) {
        return null;
      }
    }
    meta.feishuTesterUserKeys = userKeys;
    meta.updatedAt = Date.now();
    if (isOwner || expectedAction) {
      const prepared = await prepareMetaWrite(meta);
      // finalGuard = caller 闸 + 结构条件（结构基于锁内 meta——写锁互斥、即最新盘上状态）
      const structureOk = (): boolean => {
        if (!expectedAction) return true;
        const a = meta.actions.find((x) => x.id === expectedAction.actionId);
        return (
          meta.currentActionId === expectedAction.actionId &&
          !!a &&
          a.status === "running" &&
          expectedAction.types.includes(a.type)
        );
      };
      const finalGuard = (): boolean =>
        (!isOwner || isOwner()) && structureOk();
      // 提前短路（省 rename）；权威检查在 commit 内
      if (!finalGuard()) {
        await prepared.abort();
        return null;
      }
      const committed = await prepared.commit(finalGuard);
      if (!committed) return null;
    } else {
      await writeMeta(meta);
    }
    return await hydrateTask(meta);
  });

/**
 * 用「client 随推进带来的设置页最新分支配置」刷新 task 的分支快照（V0.x A 方案）。
 *
 * 背景：线上/测试/dev 分支建 task 时从设置页快照固化、设置页后改不影响老 task。
 *   为了「设置页改了、老 task 下次推进也能用上」、advanceTask 每次推进前调本函数同步一次。
 *
 * upsert 语义（关键边界、防误清）：
 *   - 只覆盖「本 task 绑了的仓（allowed）+ 传来非空值」的 key
 *   - 没传的仓 / 传空值的、保留原快照（用户从设置页移除某仓时、不把 task 里该仓分支清成空）
 *   - 不动 feature 分支（git 已建、必须固化、不在本函数范围）
 */
export const refreshRepoBranches = async (
  taskId: string,
  input: {
    base?: Record<string, string>;
    test?: Record<string, string>;
    dev?: Record<string, string>;
  },
): Promise<Task | null> =>
  withTaskLock(taskId, async () => {
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    const allowed = new Set(meta.repoPaths);
    const apply = (
      current: Record<string, string> | undefined,
      incoming: Record<string, string> | undefined,
    ): Record<string, string> | undefined => {
      if (!incoming) return current;
      const merged: Record<string, string> = { ...current };
      for (const [repo, v] of Object.entries(incoming)) {
        const b = v?.trim();
        if (allowed.has(repo) && b) merged[repo] = b;
      }
      return Object.keys(merged).length > 0 ? merged : undefined;
    };
    meta.repoBaseBranches = apply(meta.repoBaseBranches, input.base);
    meta.repoTestBranches = apply(meta.repoTestBranches, input.test);
    meta.repoDevBranches = apply(meta.repoDevBranches, input.dev);
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return await hydrateTask(meta);
  });

/**
 * MR 双投影单事务——一把 task lock 内同时更新
 *   `task.mrs[]`（按 repoPath + targetBranch upsert、含 mrVersion 推进）与
 *   `action.sideEffects.mrs[]`（原 appendActionSideEffectMR 语义）。
 *
 * 关闭「两写之间被 post-check/stop/advance 插队 → task.mrs 有、action 审计缺、
 * mrVersion 不一致」的半状态窗口。caller/action lease 合进 finalGuard。
 */
/**
 * A8：Chat 模式专用 MR 落库（不要求 running action_id；与 upsertMRWithActionSideEffect 共享同一份 meta.mrs upsert 规则）。
 */
export const upsertChatMR = async (
  taskId: string,
  mr: {
    repoPath: string;
    targetBranch: string;
    url: string;
    title: string;
    branch: string;
    status: MRRecord["status"];
    lastCommitHash?: string;
    hasConflicts?: boolean;
    mergeStatus?: string;
  },
  isOwner?: () => boolean,
): Promise<{ task: Task; mr: MRRecord } | null> =>
  withTaskLock(taskId, async () => {
    if (isOwner && !isOwner()) return null;
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    const now = Date.now();
    const { repoPath } = mr;
    const mrIdx = meta.mrs.findIndex(
      (m) =>
        m.repoPath === repoPath &&
        mrTargetBranchOf(m, meta.repoTestBranches) === mr.targetBranch,
    );
    let nextMR: MRRecord;
    if (mrIdx >= 0) {
      const old = meta.mrs[mrIdx]!;
      nextMR = {
        ...old,
        targetBranch: mr.targetBranch,
        url: mr.url,
        title: mr.title,
        branch: mr.branch,
        status: mr.status,
        lastCommitHash: mr.lastCommitHash ?? old.lastCommitHash,
        hasConflicts: mr.hasConflicts ?? old.hasConflicts,
        mergeStatus: mr.mergeStatus ?? old.mergeStatus,
        version: old.version + 1,
      };
      meta.mrs = [
        ...meta.mrs.slice(0, mrIdx),
        nextMR,
        ...meta.mrs.slice(mrIdx + 1),
      ];
    } else {
      nextMR = {
        repoPath,
        targetBranch: mr.targetBranch,
        url: mr.url,
        title: mr.title,
        branch: mr.branch,
        status: mr.status,
        lastCommitHash: mr.lastCommitHash,
        hasConflicts: mr.hasConflicts,
        mergeStatus: mr.mergeStatus,
        version: 1,
        createdAt: now,
      };
      meta.mrs = [...meta.mrs, nextMR];
    }
    await writeMeta(meta);
    return { task: await hydrateTask(meta), mr: nextMR };
  });

export const upsertMRWithActionSideEffect = async (
  taskId: string,
  actionId: string,
  mr: {
    repoPath: string;
    /** V0.x：MR 目标分支（提测=测试分支 / 联调=dev 分支） */
    targetBranch: string;
    url: string;
    title: string;
    branch: string;
    status: MRRecord["status"];
    lastCommitHash?: string;
    hasConflicts?: boolean;
    mergeStatus?: string;
  },
  /** 锁内 caller 闸 */
  isOwner?: () => boolean,
  /**
   * 结构条件——默认要求该 action 仍是 current + running。
   * 传 `requireCurrentRunning: false` 仅测试旁路（生产 submit_mr 不传）。
   */
  expected?: { requireCurrentRunning?: boolean },
): Promise<{ task: Task; mr: MRRecord } | null> =>
  withTaskLock(taskId, async () => {
    if (isOwner && !isOwner()) return null;
    const meta = await readMetaV06(taskId);
    if (!meta) return null;
    const requireCurrentRunning = expected?.requireCurrentRunning !== false;
    const actionIdx = meta.actions.findIndex((a) => a.id === actionId);
    if (actionIdx < 0) return null;
    const action = meta.actions[actionIdx]!;
    // 历史 / 已切 action 的迟到写拒
    if (
      requireCurrentRunning &&
      (meta.currentActionId !== actionId || action.status !== "running")
    ) {
      return null;
    }

    const now = Date.now();
    const { repoPath } = mr;
    // ── ① task.mrs upsert（同 repoPath + targetBranch 版本 +1、保留首次 createdAt）──
    const mrIdx = meta.mrs.findIndex(
      (m) =>
        m.repoPath === repoPath &&
        mrTargetBranchOf(m, meta.repoTestBranches) === mr.targetBranch,
    );
    let nextMR: MRRecord;
    if (mrIdx >= 0) {
      const old = meta.mrs[mrIdx]!;
      nextMR = {
        ...old,
        targetBranch: mr.targetBranch,
        url: mr.url,
        title: mr.title,
        branch: mr.branch,
        status: mr.status,
        lastCommitHash: mr.lastCommitHash ?? old.lastCommitHash,
        hasConflicts: mr.hasConflicts ?? old.hasConflicts,
        mergeStatus: mr.mergeStatus ?? old.mergeStatus,
        version: old.version + 1,
      };
      meta.mrs = [
        ...meta.mrs.slice(0, mrIdx),
        nextMR,
        ...meta.mrs.slice(mrIdx + 1),
      ];
    } else {
      nextMR = {
        repoPath,
        targetBranch: mr.targetBranch,
        url: mr.url,
        title: mr.title,
        branch: mr.branch,
        status: mr.status,
        lastCommitHash: mr.lastCommitHash,
        hasConflicts: mr.hasConflicts,
        mergeStatus: mr.mergeStatus,
        version: 1,
        createdAt: now,
      };
      meta.mrs = [...meta.mrs, nextMR];
    }

    // ── ② action.sideEffects.mrs 追加（同 repoPath 去重覆盖、mrVersion 用刚算的 version）──
    const existingMrs = action.sideEffects?.mrs ?? [];
    const filtered = existingMrs.filter((m) => m.repoPath !== repoPath);
    const nextAction: ActionRecord = {
      ...action,
      sideEffects: {
        ...(action.sideEffects ?? {}),
        mrs: [
          ...filtered,
          {
            repoPath,
            targetBranch: mr.targetBranch,
            mrUrl: mr.url,
            mrVersion: nextMR.version,
            branch: mr.branch,
            commitHash: mr.lastCommitHash ?? "",
            hasConflicts: mr.hasConflicts,
          },
        ],
      },
    };
    meta.actions = [
      ...meta.actions.slice(0, actionIdx),
      nextAction,
      ...meta.actions.slice(actionIdx + 1),
    ];
    meta.updatedAt = now;

    const prepared = await prepareMetaWrite(meta);
    // finalGuard = caller + 结构条件（rename 前同步复查）
    const structureOk = (): boolean => {
      if (!requireCurrentRunning) return true;
      const a = meta.actions.find((x) => x.id === actionId);
      return meta.currentActionId === actionId && a?.status === "running";
    };
    const finalGuard = (): boolean => (!isOwner || isOwner()) && structureOk();
    if (!finalGuard()) {
      await prepared.abort();
      return null;
    }
    const committed = await prepared.commit(finalGuard);
    if (!committed) return null;
    const task = await hydrateTask(meta);
    return { task, mr: nextMR };
  });

/**
 * 更新窗口级全局记忆控制标记（memoryPrivate / memoryExcluded / memoryTemporary）。
 * 持 withTaskLock 原子写 meta.json。
 */
export const updateTaskMemoryFlags = async (
  id: string,
  patch: {
    memoryPrivate?: boolean;
    memoryExcluded?: boolean;
    memoryTemporary?: boolean;
  },
): Promise<Task | null> =>
  withTaskLock(id, async () => {
    if (!assertTaskReadable(id)) return null;
    const meta = await readMetaV06(id);
    if (!meta) return null;
    if (patch.memoryPrivate !== undefined) {
      meta.memoryPrivate = patch.memoryPrivate ? true : undefined;
    }
    if (patch.memoryExcluded !== undefined) {
      meta.memoryExcluded = patch.memoryExcluded ? true : undefined;
    }
    if (patch.memoryTemporary !== undefined) {
      meta.memoryTemporary = patch.memoryTemporary ? true : undefined;
    }
    meta.updatedAt = Date.now();
    await writeMeta(meta);
    return hydrateTask(meta);
  });
