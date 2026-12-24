/**
 * Flowship Global Memory System — Core Contracts, Constants & Types
 *
 * 严格遵循 docs/GLOBAL-MEMORY.md，前后端与 Worker 共享的数据契约。
 */

export const MEMORY_SCHEMA_VERSION = 1;
export const MEMORY_TOKENIZER_VERSION = 1;
export const MEMORY_NORMALIZATION_VERSION = 1;
export const MEMORY_EXTRACTOR_VERSION = 1;

export const MAX_SAVED_BODY_CODEPOINTS = 500;
export const MAX_QUERY_TERMS = 16;
export const MAX_TOOL_QUERY_CHARS = 200;
export const MAX_TOOL_CALLS_PER_TURN = 2;
export const MAX_TOOL_SNIPPETS_PER_CALL = 3;
export const MAX_TOOL_TOTAL_BYTES_PER_TURN = 4096;

export const PLAN_TTL_MS = 5_000;
export const FORGET_TOKEN_TTL_MS = 5 * 60_000;

export const REGULAR_PREPARE_TIMEOUT_MS = 150;
export const EXPLICIT_RECALL_PREPARE_TIMEOUT_MS = 350;

export const REGULAR_BUDGET = {
  maxSaved: 4,
  maxHistory: 2,
  maxBytes: 2048,
  maxTokens: 500,
} as const;

export const EXPLICIT_RECALL_BUDGET = {
  maxSaved: 4,
  maxHistory: 4,
  maxBytes: 4096,
  maxTokens: 1000,
} as const;

export const MAX_TWO_HOP_CANDIDATES = 80;
export const MAX_TWO_HOP_ENTITIES = 3;
export const BACKFILL_BATCH_MAX_BYTES = 1024 * 1024; // 1 MiB
export const BACKFILL_BATCH_MAX_RECORDS = 100;
export const MAX_EVENT_LINE_BYTES = 4 * 1024 * 1024; // 4 MiB

export const CANDIDATE_EXPIRE_DAYS = 30;
export const PROJECT_FACT_STALE_DAYS = 90;

export type MemoryScopeKind = "personal" | "project";
export type MemorySavedKind = "preference" | "fact" | "decision" | "convention";
export type MemorySavedState = "pending" | "active" | "superseded" | "dismissed";
export type MemorySavedOrigin = "manual" | "explicit" | "suggested";
export type MemorySuppressionKind = "task" | "event" | "slot" | "text";

export type MemoryChannel = "chat" | "task-question" | "task-action" | "one-shot";
export type MemoryTrigger =
  | "local-user"
  | "bridge"
  | "scheduled"
  | "foreign"
  | "internal";

export type MemoryIntent =
  | "daily-preference"
  | "project-question"
  | "explicit-recall"
  | "continuation"
  | "ambiguous-short"
  | "memory-management"
  | "unrelated-oneshot";

export type MemoryPlanStatus =
  | "ready"
  | "off"
  | "empty"
  | "partial"
  | "timeout"
  | "denied"
  | "unavailable";

export type MemoryHealthStatus =
  | "ok"
  | "unavailable"
  | "lock_conflict"
  | "schema_incompatible"
  | "corrupted"
  | "degraded";

export type MemoryEventOriginSource =
  | "local_user"
  | "legacy"
  | "feishu_p2p"
  | "feishu_group"
  | "scheduled"
  | "browser_handback"
  | "foreign"
  | "internal"
  | "unknown";

/** 服务端生成并附着于事件上的记忆来源元数据 */
export interface MemoryEventOrigin {
  source: MemoryEventOriginSource;
  turnId: string;
  scopeId?: string;
  quotable: boolean;
  receivedMemory?: boolean;
}

export interface MemoryScopeRecord {
  id: string;
  profileId: string;
  kind: MemoryScopeKind;
  locator: string;
  displayName?: string;
}

export interface SavedMemoryItem {
  id: string;
  scopeId: string;
  scopeKind?: MemoryScopeKind;
  scopeName?: string;
  slot: string | null;
  kind: MemorySavedKind;
  body: string;
  state: MemorySavedState;
  origin: MemorySavedOrigin;
  revision: number;
  effectiveAt: number;
  validUntil: number | null;
  supersedes: string | null;
  updatedAt: number;
  stale?: boolean;
  sources?: Array<{
    taskId: string;
    eventId: string;
    sourceDigest: string;
  }>;
}

export interface MemoryRecipientAllowance {
  recipientKey: string;
  providerId: string;
  label?: string;
  allowedAt: number;
}

export type SemanticProviderKind = "local-ngram" | "onnx-local" | "openai-compat";

export interface SemanticRuntimeStatus {
  configuredProvider: SemanticProviderKind;
  configuredModelId: string;
  activeBackend: "local-fallback" | "onnx-local" | "openai-compat";
  activeModelId: string;
  dimension: number;
  isLocal: boolean;
  degraded: boolean;
  fallbackReason?: string;
}

export interface MemoryUserOverrides {
  explicitDisabled?: boolean;
  explicitUseHistoryOff?: boolean;
  explicitIncludeLegacyOff?: boolean;
  explicitAutoExtractOff?: boolean;
  revokedRecipients?: string[];
  importedReset?: boolean;
  legacyRestricted?: boolean;
}

export type MemoryConfigMode = "auto" | "custom";

export interface MemoryPolicy {
  profileId: string;
  policyVersion: number;
  configMode: MemoryConfigMode;
  userOverrides: MemoryUserOverrides;
  migrationNotice: string | null;
  enabled: boolean;
  useSaved: boolean;
  useHistory: boolean;
  includeLegacyBeforeEnable: boolean;
  autoExtract: boolean;
  semanticEnabled: boolean;
  semanticProvider: SemanticProviderKind;
  semanticModelId: string;
  semanticBaseUrl: string;
  semanticApiKey: string;
  allowedRecipients: MemoryRecipientAllowance[];
  excludedTimeRanges: Array<{ from: number; to: number | null }>;
  enabledSince: number | null;
  clearBoundaryTs: number | null;
  policyEpoch: number;
  privacyVersion: number;
  dailyExtractLimit: number;
  dailyExtractUsed: number;
  dailyExtractResetAt: number;
  remoteBudgetUsd: number;
}

export interface TaskMemoryExcludedRange {
  from: number;
  to: number | null;
}

export interface TaskMemoryPolicy {
  taskId: string;
  scopeId: string | null;
  historyIncluded: boolean;
  isPrivate: boolean;
  isTemporary: boolean;
  isExcluded: boolean;
  excludeReason?: string;
  excludedRanges: TaskMemoryExcludedRange[];
  sourceEpoch: number;
  firstPrivateDeliveryTs: number | null;
  scopeConfirmed: boolean;
  excludeNext?: boolean;
}

export interface MemoryTurn {
  taskId: string;
  turnId: string;
  channel: MemoryChannel;
  trigger: MemoryTrigger;
  originalText: string;
  recipientKey: string;
  providerId?: string;
  signal?: AbortSignal;
  /** 可选：当前窗口最近两条本人输入，用于消解极短/歧义提问 */
  recentUserTexts?: string[];
  /** 可选：仅当用户明确跨项目选择时，由服务端 turnId 绑定的额外范围 */
  explicitCrossScopeId?: string;
  /** 可选：同窗口已注入的 eventIds，避免跨窗重复 */
  alreadyInWindowEventIds?: Set<string>;
  /** 可选：会话内已交付的去重签名 */
  sessionDeliveredKeys?: Set<string>;
  /** 可选：显式测试/API 透传当前时间戳 */
  nowMs?: number;
  /** 可选：本地时区偏移分钟（Date.getTimezoneOffset 语义） */
  tzOffsetMinutes?: number;
  /** 可选：若因策略拦截发生历史降档，强制停用跨窗补充 */
  policyDegraded?: boolean;
}

export interface MemoryPlanSource {
  ref: string;
  sourceKey: string;
  sourceEpoch: number;
  revision: string;
  role: "user" | "assistant" | "saved";
  at: number;
  excerpt: string;
  scopeId: string;
  scopeLabel: string;
  taskId?: string;
  eventId?: string;
  savedId?: string;
  stale?: boolean;
  kind?: MemorySavedKind;
  slot?: string | null;
}

export interface MemoryPlan {
  taskId: string;
  turnId: string;
  recipientKey: string;
  status: MemoryPlanStatus;
  intent: MemoryIntent;
  policyEpoch: number;
  scopeIds: string[];
  sources: MemoryPlanSource[];
  continuationView?: string;
  ambiguousCandidates?: Array<{ taskId: string; title: string; updatedAt: number }>;
  crossProjectSuggestion?: { scopeId: string; displayName: string };
  renderedBlock?: string;
  renderedBytes?: number;
  estimatedTokens?: number;
  expiresAt: number;
  reason?: string;
  backfillProgress?: { indexed: number; total: number };
}

export interface MemoryDeliveryRef {
  turnId: string;
  refId: string;
  taskId: string;
  sourceKey: string;
  sourceType: "saved" | "evidence";
  sourceTaskId?: string;
  sourceEventId?: string;
  savedId?: string;
  role: "user" | "assistant" | "saved";
  scopeLabel: string;
  at: number;
  revision: string;
  status: "delivered" | "invalidated";
  deliveredAt: number;
}

export interface MemoryStatusSummary {
  health: MemoryHealthStatus;
  healthMessage?: string;
  sqliteSupported: boolean;
  fts5Supported: boolean;
  secureDeleteSupported: boolean;
  policy: MemoryPolicy;
  counts: {
    savedActive: number;
    savedPending: number;
    indexedTasks: number;
    totalEligibleTasks: number;
    excludedTasks: number;
    evidenceChunks: number;
    semanticVectors: number;
  };
  backfill: {
    state: "idle" | "running" | "paused" | "error";
    indexed: number;
    total: number;
    failed: number;
    lastErrorCode?: string;
  };
  scopes: Array<{
    id: string;
    kind: MemoryScopeKind;
    displayName: string;
    locator: string;
    savedCount: number;
    evidenceCount: number;
  }>;
  semanticRuntime?: SemanticRuntimeStatus;
}

export interface ForgetTarget {
  mode: "saved" | "event" | "task" | "all";
  savedId?: string;
  taskId?: string;
  eventId?: string;
  alsoExcludeTask?: boolean;
}

export interface ForgetPreviewResult {
  confirmToken: string;
  expiresAt: number;
  policyEpoch: number;
  target: ForgetTarget;
  affected: {
    savedCount: number;
    evidenceCount: number;
    affectedSessionCount: number;
    affectedTaskIds: string[];
    summary: string;
  };
}

export interface Embedder {
  readonly modelId: string;
  readonly revision: string;
  readonly dimension: number;
  readonly isLocal: boolean;
  normalize(vec: Float32Array): Float32Array;
  embedBatch(texts: string[], kind: "document" | "query", signal?: AbortSignal): Promise<Float32Array[]>;
  cancel?(): void;
}

export interface TopicContinuationSummary {
  topic: string;
  aliases: string[];
  goal?: string;
  decisions: Array<{ date: string; text: string; ref: string; sourceKey: string }>;
  openQuestions: Array<{ text: string; ref: string; sourceKey: string }>;
  lastVerifiedAt: number;
  sourceRefs: string[];
}

export interface MemoryService {
  prepare(turn: MemoryTurn): Promise<MemoryPlan>;
  reserveExposure(plan: MemoryPlan, instanceKey: string): Promise<boolean>;
  checkBeforeSend(plan: MemoryPlan, instanceKey: string): "allow" | "drop" | "restart";
  settle(turnId: string, outcome: "delivered" | "failed" | "unknown", instanceKey?: string): void;
}

export class MemoryApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(status: number, code: string, message: string, retryable = false) {
    super(message);
    this.name = "MemoryApiError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function unicodeLength(str: string): number {
  return Array.from(str).length;
}
