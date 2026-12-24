/**
 * Flowship Global Memory System — Policy, Scope Mapping & Admission Control
 *
 * 严格实现 docs/GLOBAL-MEMORY.md 第 04 节：
 * - 原始 repoPaths 归一化排序去重映射为稳定 scopeLocator（绝不使用 worktree/cwd/简称）
 * - 路径解析失败绝不降级为个人范围
 * - 接收端标识规范化（providerId + 去凭据/去查询串的 endpoint）
 * - 默认准入矩阵与私有窗口边界
 */

import fs from "node:fs";
import path from "node:path";
import type { TaskMetaV06 } from "../task-fs-core";
import type {
  MemoryPolicy,
  MemoryScopeKind,
  MemoryTrigger,
  TaskMemoryPolicy,
} from "./contracts";

export interface NormalizedScopeLocator {
  ok: true;
  kind: MemoryScopeKind;
  locator: string;
  displayName: string;
  repoPaths: string[];
}

export interface ScopeLocatorError {
  ok: false;
  reason: string;
}

/**
 * 归一化原始 task.repoPaths 为稳定 scope locator。
 * - 空数组 → personal
 * - 非空数组 → 对每个路径做 realpathSync（不存在时用 path.resolve 但校验形态），macOS/Windows 大小写按平台处理，排序去重
 * - 多仓 `{A, B}` 与 `{A}` 拥有完全不同的 locator
 * - 路径非法或空串 → 返回 ok:false，绝不降级为 personal
 */
export function resolveScopeLocator(
  repoPaths: readonly string[] | undefined | null,
): NormalizedScopeLocator | ScopeLocatorError {
  if (!repoPaths || repoPaths.length === 0) {
    return {
      ok: true,
      kind: "personal",
      locator: "personal",
      displayName: "个人",
      repoPaths: [],
    };
  }

  const normalized: string[] = [];
  for (const raw of repoPaths) {
    if (typeof raw !== "string" || !raw.trim()) {
      return { ok: false, reason: "invalid_repo_path" };
    }
    const trimmed = raw.trim();
    if (trimmed.includes("\0")) {
      return { ok: false, reason: "invalid_repo_path" };
    }
    try {
      let resolved: string;
      try {
        resolved = fs.realpathSync(trimmed);
      } catch {
        // 离线或尚未创建的测试路径：使用 path.resolve 但保持项目级范围，绝不降级成 personal
        if (!path.isAbsolute(trimmed)) {
          return { ok: false, reason: "non_absolute_repo_path" };
        }
        resolved = path.resolve(trimmed);
      }
      // 去掉末尾斜杠（根目录除外）
      const cleaned = resolved.length > 1 ? resolved.replace(/[\\/]+$/, "") : resolved;
      // macOS / Windows 默认文件系统大小写不敏感，统一小写避免大小写分叉
      const canonical =
        process.platform === "darwin" || process.platform === "win32"
          ? cleaned.toLowerCase()
          : cleaned;
      normalized.push(canonical);
    } catch {
      return { ok: false, reason: "repo_path_resolve_failed" };
    }
  }

  const uniqueSorted = [...new Set(normalized)].sort();
  if (uniqueSorted.length === 0) {
    return { ok: false, reason: "empty_after_normalize" };
  }

  const displayNames = uniqueSorted.map((p) => path.basename(p) || p);
  const displayName =
    displayNames.length === 1
      ? displayNames[0]!
      : `${displayNames[0]} 等 ${displayNames.length} 个仓库`;

  return {
    ok: true,
    kind: "project",
    locator: `project:${uniqueSorted.join("|")}`,
    displayName,
    repoPaths: uniqueSorted,
  };
}

/**
 * 规范化模型接收端标识：`providerId + 规范化 endpoint`（严禁包含密钥、URL 凭据、查询串、fragment）。
 * 自定义提供方更换 baseUrl 或路由变化时，recipientKey 立即变化，触发重新确认授权。
 */
export function normalizeRecipientKey(input: {
  providerId: string;
  baseUrl?: string | null;
  accountTag?: string | null;
}): string {
  const provider = (input.providerId || "cursor").trim().toLowerCase();
  let endpoint = "default";
  if (input.baseUrl && input.baseUrl.trim()) {
    try {
      const u = new URL(input.baseUrl.trim());
      // 显式剥离 username / password / search / hash
      const pathname = u.pathname.replace(/\/+$/, "") || "";
      endpoint = `${u.protocol}//${u.host.toLowerCase()}${pathname}`;
    } catch {
      // 无法解析为 URL 时仅保留安全主机前缀，剔除任何凭据与查询串
      endpoint = input.baseUrl
        .trim()
        .replace(/\/\/[^/@]+@/, "//")
        .split(/[?#]/)[0]!
        .replace(/\/+$/, "")
        .toLowerCase();
    }
  }
  const acct = input.accountTag?.trim()
    ? `:${input.accountTag.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "")}`
    : "";
  return `${provider}@${endpoint}${acct}`;
}

/** V2 内置可信回答服务（切换时零配置，自定义服务仍走精确 allowlist） */
export const V2_BUILTIN_RECIPIENT_KEYS: ReadonlySet<string> = new Set([
  "cursor@default",
  "antigravity@default",
  "pi@default",
]);

/** 判断某接收端是否已在策略中获准接收记忆 */
export function isRecipientAllowed(policy: MemoryPolicy, recipientKey: string): boolean {
  if (!recipientKey) return false;
  if (policy.allowedRecipients.some((r) => r.recipientKey === recipientKey)) {
    return true;
  }
  if (
    policy.configMode === "auto" &&
    V2_BUILTIN_RECIPIENT_KEYS.has(recipientKey) &&
    !(policy.userOverrides?.revokedRecipients ?? []).includes(recipientKey)
  ) {
    return true;
  }
  return false;
}

/**
 * 任务是否被禁止作为私有记忆窗口（已绑群 / 显式排除 / 临时无记忆窗口）。
 * 与 TaskMetaV06 和 task_policy 合并时取更严格值。
 */
export function evaluateTaskMemoryEligibility(
  meta: Pick<
    TaskMetaV06,
    "id" | "feishuGroupChatId" | "memoryPrivate" | "memoryExcluded" | "memoryTemporary"
  > | null,
  taskPolicy: TaskMemoryPolicy | null,
): {
  canRead: boolean;
  canWriteHistory: boolean;
  isPrivate: boolean;
  isExcluded: boolean;
  denyReason?: string;
} {
  if (!meta) {
    return {
      canRead: false,
      canWriteHistory: false,
      isPrivate: false,
      isExcluded: true,
      denyReason: "task_not_found",
    };
  }
  const isExcluded = Boolean(meta.memoryExcluded || taskPolicy?.isExcluded);
  const isTemporary = Boolean(meta.memoryTemporary || taskPolicy?.isTemporary);
  const isPrivate = Boolean(meta.memoryPrivate || taskPolicy?.isPrivate);
  if (isExcluded || isTemporary) {
    return {
      canRead: false,
      canWriteHistory: false,
      isPrivate,
      isExcluded: true,
      denyReason: isTemporary ? "window_temporary_no_memory" : "window_excluded",
    };
  }
  // 已绑飞书群的窗口禁止自动读写个人/项目记忆
  if (meta.feishuGroupChatId) {
    return {
      canRead: false,
      canWriteHistory: false,
      isPrivate,
      isExcluded: true,
      denyReason: "feishu_group_bound",
    };
  }
  // memoryPrivate（「仅本机对话」）允许本机安全读写全局记忆，仅在飞书出站层阻断外发
  return {
    canRead: true,
    canWriteHistory: taskPolicy ? taskPolicy.historyIncluded : true,
    isPrivate,
    isExcluded: false,
  };
}

/** 判断触发来源是否允许读取记忆（仅 local-user 允许） */
export function isTriggerAllowedToRead(trigger: MemoryTrigger): boolean {
  return trigger === "local-user";
}

/** 判断事件时间是否落在排除时间段或全局清空边界之前 */
export function isTimestampExcludedByPolicy(
  ts: number,
  policy: MemoryPolicy,
  isLegacyTask: boolean,
): boolean {
  if (policy.clearBoundaryTs !== null && ts <= policy.clearBoundaryTs) {
    return true;
  }
  if (!policy.includeLegacyBeforeEnable && policy.enabledSince !== null && ts < policy.enabledSince) {
    if (isLegacyTask) return true;
  }
  for (const range of policy.excludedTimeRanges) {
    if (ts >= range.from && (range.to === null || ts <= range.to)) {
      return true;
    }
  }
  return false;
}

/** 一次性跨项目授权存储（与 turnId 绑定，单次使用后即失效，绝不永久提升作用域） */
const CROSS_SCOPE_KEY = "__flowshipMemoryCrossScopeV1__";
interface CrossScopeGrant {
  taskId: string;
  scopeId: string;
  expiresAt: number;
}

function getCrossScopeMap(): Map<string, CrossScopeGrant> {
  const g = globalThis as unknown as Record<string, Map<string, CrossScopeGrant> | undefined>;
  if (!g[CROSS_SCOPE_KEY]) {
    g[CROSS_SCOPE_KEY] = new Map();
  }
  return g[CROSS_SCOPE_KEY]!;
}

export function grantTurnCrossScope(
  turnId: string,
  taskId: string,
  scopeId: string,
  ttlMs = 60_000,
): void {
  const map = getCrossScopeMap();
  const now = Date.now();
  for (const [k, v] of map) {
    if (now > v.expiresAt) map.delete(k);
  }
  map.set(turnId, { taskId, scopeId, expiresAt: now + ttlMs });
}

export function consumeTurnCrossScope(turnId: string, taskId: string): string | null {
  const map = getCrossScopeMap();
  const grant = map.get(turnId);
  if (!grant) return null;
  map.delete(turnId);
  if (grant.taskId !== taskId || Date.now() > grant.expiresAt) return null;
  return grant.scopeId;
}

export function peekTurnCrossScope(turnId: string, taskId: string): string | null {
  const map = getCrossScopeMap();
  const grant = map.get(turnId);
  if (!grant) return null;
  if (grant.taskId !== taskId || Date.now() > grant.expiresAt) {
    map.delete(turnId);
    return null;
  }
  return grant.scopeId;
}
