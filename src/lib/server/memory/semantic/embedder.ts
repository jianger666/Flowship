/**
 * Flowship Global Memory System — Pluggable Semantic Embedder Architecture
 *
 * 支持三类嵌入器后端（严格遵守 docs/GLOBAL-MEMORY.md §12.1 隐私与零静默下载原则）：
 * 1. OpenAICompatibleEmbedder（`openai-compat:<model>`）
 *    - 真实调用用户显式配置的本地 Ollama / LM Studio / vLLM 或受信任 OpenAI 兼容 `/v1/embeddings` 接口；
 *    - 绝不默认开启，仅在用户显式注册配置并选择对应 modelId 时启用。
 * 2. TransformersLocalEmbedder（`onnx:<hf-model-id>`，如 `onnx:BAAI/bge-small-zh-v1.5`）
 *    - 动态接入 `@huggingface/transformers` 本地 ONNX 语义向量模型；
 *    - 默认 `local_files_only: true`（绝不静默联网下载权重），未安装依赖或本地缺少权重时清晰降级回退。
 * 3. LocalSemanticEmbedder（`local-ngram-v1`，默认离线兜底）
 *    - 零网络、零依赖的本地字符/词项与概念空间投影嵌入器，显式标明 `backend: "local-fallback"`。
 */

import { createHash } from "node:crypto";
import type { Embedder } from "../contracts";
import { tokenizeText } from "../terms";

export const LOCAL_EMBEDDER_MODEL_ID = "local-ngram-v1";
export const LOCAL_EMBEDDER_REVISION = "1";
export const LOCAL_EMBEDDER_DIM = 384;

export type EmbedderBackendKind = "local-fallback" | "onnx-local" | "openai-compat";

export interface ExtendedEmbedder extends Embedder {
  readonly backend: EmbedderBackendKind;
  readonly cacheKey?: string;
}

function buildOpenAICacheKey(fullModelId: string, baseUrl: string, apiKey: string): string {
  const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");
  const keyFingerprint = apiKey
    ? createHash("sha256").update(apiKey).digest("hex").slice(0, 16)
    : "noauth";
  return `${fullModelId}@${normalizedBaseUrl}@${keyFingerprint}`;
}

export interface OpenAICompatibleEmbedderConfig {
  /** 本机 Ollama / LM Studio / vLLM 或受信任 OpenAI 兼容服务 baseUrl（自动补齐 `/embeddings`） */
  baseUrl: string;
  /** 模型名，如 `bge-m3` / `nomic-embed-text` / `text-embedding-3-small` */
  model: string;
  /** 可选 API Key（本地 Ollama/LM Studio 可留空） */
  apiKey?: string;
  /** 已知向量维度（默认 1024；首次调用后按真实返回自动对齐） */
  dimension?: number;
  /** 模型版本号/修订号（写入 evidence_vec 防止混用） */
  revision?: string;
  /** 是否本地回环地址（默认按 baseUrl 自动判断） */
  isLocal?: boolean;
  /** 单次请求超时（默认 15s） */
  timeoutMs?: number;
  /** 自定义 fetch（便于单测与代理注入） */
  fetchImpl?: typeof fetch;
}

export interface TransformersLocalEmbedderConfig {
  /** HuggingFace / 本地目录模型名，如 `BAAI/bge-small-zh-v1.5` */
  hfModelId: string;
  /** 向量维度（默认 512，bge-small-zh-v1.5 为 512；multilingual-e5-small 为 384） */
  dimension?: number;
  /** 修订号 */
  revision?: string;
  /** 本地缓存目录 */
  cacheDir?: string;
  /** 仅在用户显式点击下载后设为 true；默认 false 严禁静默下载 */
  allowDownload?: boolean;
  /** 可选自定义模块加载器（便于单测） */
  loader?: () => Promise<TransformersModuleLike>;
}

interface TransformersPipelineOutput {
  data: Float32Array | number[];
  dims?: number[];
}

type TransformersPipelineFn = (
  input: string | string[],
  options?: { pooling?: "mean" | "cls"; normalize?: boolean },
) => Promise<TransformersPipelineOutput>;

export interface TransformersModuleLike {
  pipeline: (
    task: "feature-extraction",
    model: string,
    options?: {
      local_files_only?: boolean;
      cache_dir?: string;
      dtype?: string;
    },
  ) => Promise<TransformersPipelineFn>;
}

/**
 * 中英文语义概念簇（作为离线兜底嵌入器的轻量概念投影）
 */
const SEMANTIC_CONCEPT_CLUSTERS: string[][] = [
  ["休眠", "合盖", "睡着", "睡过去", "睡眠", "待机", "锁屏", "息屏", "挂起", "sleep", "suspend", "lid", "hibernat"],
  ["提醒", "通知", "消息", "推送", "告警", "收不到", "失效", "丢失", "漏掉", "没收到", "不响", "notification", "alert", "remind"],
  ["导出", "备份", "迁移", "下载", "输出", "export", "backup", "dump", "migrate"],
  ["断网", "网络", "断开", "中断", "失败", "掉线", "超时", "离线", "弱网", "断了", "经常断", "disconnect", "timeout", "offline", "network"],
  ["续传", "分片", "断点", "恢复", "进度", "重试", "重传", "坏片", "整包", "校验", "chunk", "resume", "retry", "recover", "checksum"],
  ["签名", "证书", "打包", "测试包", "发版", "发布", "上线", "构建", "sign", "cert", "package", "release", "build", "deploy"],
  ["包管理", "依赖", "安装", "pnpm", "yarn", "npm", "bun", "package", "lockfile", "node_modules"],
  ["结论", "步骤", "方案", "简洁", "简短", "结构", "先说", "先给", "要点", "summary", "concise", "step"],
  ["决定", "拍板", "确定", "定了", "最终", "采用", "选定", "未定", "没定", "待定", "还没定", "decision", "final", "confirm"],
  ["内存", "性能", "卡顿", "很慢", "变慢", "泄露", "泄漏", "oom", "cpu", "延迟", "耗时", "memory", "leak", "slow", "latency", "perf"],
  ["数据库", "sqlite", "fts", "索引", "表结构", "迁移", "加锁", "死锁", "wal", "database", "index", "schema", "lock"],
  ["飞书", "群聊", "私聊", "桥接", "外发", "同步", "播报", "feishu", "lark", "bridge", "webhook", "group"],
  ["权限", "安全", "隐私", "敏感", "密钥", "密码", "令牌", "脱敏", "隔离", "auth", "permission", "secret", "token", "privacy"],
  ["登录", "认证", "鉴权", "过期", "刷新", "cookie", "session", "jwt", "oauth", "login", "expire"],
  ["回退", "撤销", "还原", "回滚", "检查点", "快照", "rewind", "rollback", "undo", "checkpoint", "snapshot"],
  ["删除", "忘掉", "忘记", "遗忘", "清空", "排除", "屏蔽", "移除", "delete", "forget", "purge", "remove", "exclude"],
  ["导入", "解析", "损坏", "格式", "报错", "异常", "崩溃", "import", "parse", "corrupt", "crash", "error"],
  ["定时", "计划", "周期", "轮询", "后台", "cron", "schedule", "timer", "polling", "background"],
  ["接口", "路由", "请求", "响应", "状态码", "api", "http", "endpoint", "route", "status"],
  ["界面", "页面", "弹窗", "按钮", "列表", "滚动", "样式", "组件", "卡片", "ui", "modal", "dialog", "scroll", "layout"],
  ["缓存", "刷新", "同步", "一致", "竞态", "并发", "冲突", "cache", "stale", "race", "concurrent", "conflict"],
  ["费用", "成本", "预算", "用量", "额度", "限额", "token", "cost", "budget", "quota", "billing"],
  ["日志", "排查", "调试", "诊断", "定位", "复现", "log", "debug", "trace", "diagnose", "repro"],
  ["分支", "合并", "提交", "仓库", "工作区", "git", "branch", "merge", "commit", "worktree", "repo", "mr", "pr"],
];

function fnv1a32(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function l2Normalize(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    normSq += vec[i]! * vec[i]!;
  }
  if (normSq <= 1e-12) return vec;
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < vec.length; i++) {
    vec[i] = vec[i]! * inv;
  }
  return vec;
}

export function isValidHttpBaseUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function isLoopbackBaseUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return (
      u.hostname === "127.0.0.1" ||
      u.hostname === "localhost" ||
      u.hostname === "::1" ||
      u.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function resolveEmbeddingsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!isValidHttpBaseUrl(trimmed)) {
    throw new Error("embedding_invalid_url_protocol");
  }
  if (trimmed.endsWith("/embeddings")) return trimmed;
  return `${trimmed}/embeddings`;
}

/**
 * 1. 零下载离线兜底嵌入器（local-ngram-v1）
 * 明确标注为 `local-fallback`，用于尚未配置本地 ONNX 模型或 OpenAI 兼容嵌入服务时的离线检索降级。
 */
export class LocalSemanticEmbedder implements ExtendedEmbedder {
  readonly modelId = LOCAL_EMBEDDER_MODEL_ID;
  readonly revision = LOCAL_EMBEDDER_REVISION;
  readonly dimension = LOCAL_EMBEDDER_DIM;
  readonly isLocal = true;
  readonly backend: EmbedderBackendKind = "local-fallback";

  normalize(vec: Float32Array): Float32Array {
    return l2Normalize(vec);
  }

  embedOne(text: string): Float32Array {
    const vec = new Float32Array(this.dimension);
    const norm = text.normalize("NFKC").toLowerCase();
    if (!norm.trim()) return vec;

    const CONCEPT_DIM = 96;
    for (let c = 0; c < SEMANTIC_CONCEPT_CLUSTERS.length; c++) {
      const cluster = SEMANTIC_CONCEPT_CLUSTERS[c]!;
      let hits = 0;
      for (const kw of cluster) {
        if (norm.includes(kw)) {
          hits++;
        }
      }
      if (hits > 0) {
        const w = 1.6 + Math.min(hits, 3) * 0.45;
        const base = (c * 4) % CONCEPT_DIM;
        vec[base] = (vec[base] ?? 0) + w;
        vec[(base + 1) % CONCEPT_DIM] = (vec[(base + 1) % CONCEPT_DIM] ?? 0) + w * 0.8;
        vec[(base + 2) % CONCEPT_DIM] = (vec[(base + 2) % CONCEPT_DIM] ?? 0) + w * 0.6;
        vec[(base + 3) % CONCEPT_DIM] = (vec[(base + 3) % CONCEPT_DIM] ?? 0) - w * 0.5;
      }
    }

    const LEX_OFFSET = CONCEPT_DIM;
    const LEX_DIM = this.dimension - CONCEPT_DIM;
    const { terms, identifiers } = tokenizeText(norm, { forQuery: false });
    const idSet = new Set(identifiers);

    const addFeature = (feat: string, weight: number) => {
      const h1 = fnv1a32(feat);
      const h2 = fnv1a32(`s2:${feat}`);
      const idx1 = LEX_OFFSET + (h1 % LEX_DIM);
      const idx2 = LEX_OFFSET + (h2 % LEX_DIM);
      const sign1 = (h1 & 1) === 0 ? 1 : -1;
      const sign2 = (h2 & 1) === 0 ? 1 : -1;
      vec[idx1] = (vec[idx1] ?? 0) + sign1 * weight;
      vec[idx2] = (vec[idx2] ?? 0) + sign2 * weight * 0.5;
    };

    for (const term of terms) {
      const w = idSet.has(term) ? 1.8 : term.length >= 3 ? 1.2 : 0.85;
      addFeature(term, w);
    }

    const cjkChars = norm.match(/[\u4e00-\u9fff]/g);
    if (cjkChars) {
      const seen = new Set<string>();
      for (const ch of cjkChars) {
        if (seen.has(ch)) continue;
        seen.add(ch);
        addFeature(`c:${ch}`, 0.35);
      }
    }

    return this.normalize(vec);
  }

  async embedBatch(
    texts: string[],
    _kind: "document" | "query",
    signal?: AbortSignal,
  ): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (const t of texts) {
      if (signal?.aborted) {
        throw new Error("embed_aborted");
      }
      out.push(this.embedOne(t));
    }
    return out;
  }
}

/**
 * 2. 真实 OpenAI 兼容 `/v1/embeddings` 语义嵌入适配器
 * 支持本机 Ollama、LM Studio、vLLM 或用户显式授权的云端向量模型。
 */
export class OpenAICompatibleEmbedder implements ExtendedEmbedder {
  readonly modelId: string;
  readonly revision: string;
  dimension: number;
  readonly isLocal: boolean;
  readonly backend: EmbedderBackendKind = "openai-compat";
  readonly cacheKey: string;

  normalize(vec: Float32Array): Float32Array {
    return l2Normalize(vec);
  }

  private readonly endpointUrl: string;
  private readonly modelName: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: OpenAICompatibleEmbedderConfig) {
    this.endpointUrl = resolveEmbeddingsEndpoint(config.baseUrl);
    this.modelName = config.model.trim();
    this.modelId = `openai-compat:${this.modelName}`;
    this.cacheKey = buildOpenAICacheKey(this.modelId, config.baseUrl, config.apiKey ?? "");
    this.revision = config.revision || "1";
    this.dimension = config.dimension ?? 1024;
    this.isLocal = config.isLocal ?? isLoopbackBaseUrl(config.baseUrl);
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async embedBatch(
    texts: string[],
    _kind: "document" | "query",
    signal?: AbortSignal,
  ): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new Error("embed_aborted");
      }
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }
      const res = await this.fetchImpl(this.endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.modelName,
          input: texts,
          encoding_format: "float",
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`embedding_http_${res.status}`);
      }
      const json = (await res.json()) as {
        data?: Array<{ index?: number; embedding?: number[] }>;
      };
      if (!Array.isArray(json.data) || json.data.length !== texts.length) {
        throw new Error("embedding_invalid_response");
      }
      const sorted = [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const out: Float32Array[] = [];
      for (const item of sorted) {
        if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
          throw new Error("embedding_empty_vector");
        }
        this.dimension = item.embedding.length;
        out.push(l2Normalize(new Float32Array(item.embedding)));
      }
      return out;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}

/**
 * 3. 本地神经网络 ONNX 嵌入适配器（基于可选依赖 `@huggingface/transformers`）
 * 默认 `local_files_only: true`，严格禁止静默下载；只有用户显式安装依赖并授权本地模型权重时才运行。
 */
export class TransformersLocalEmbedder implements ExtendedEmbedder {
  readonly modelId: string;
  readonly revision: string;
  dimension: number;
  readonly isLocal = true;
  readonly backend: EmbedderBackendKind = "onnx-local";

  normalize(vec: Float32Array): Float32Array {
    return l2Normalize(vec);
  }

  private readonly hfModelId: string;
  private readonly cacheDir?: string;
  private readonly allowDownload: boolean;
  private readonly loader?: () => Promise<TransformersModuleLike>;
  private extractorPromise: Promise<TransformersPipelineFn> | null = null;

  constructor(config: TransformersLocalEmbedderConfig) {
    this.hfModelId = config.hfModelId.trim();
    this.modelId = `onnx:${this.hfModelId}`;
    this.revision = config.revision || "1";
    this.dimension = config.dimension ?? 512;
    this.cacheDir = config.cacheDir;
    this.allowDownload = config.allowDownload ?? false;
    this.loader = config.loader;
  }

  private async getExtractor(): Promise<TransformersPipelineFn> {
    if (!this.extractorPromise) {
      this.extractorPromise = (async () => {
        let mod: TransformersModuleLike;
        if (this.loader) {
          mod = await this.loader();
        } else {
          // 动态按字符串加载，避免未安装可选依赖时阻塞 TypeScript/Next.js 构建
          const pkgName = "@huggingface/transformers";
          mod = (await import(/* webpackIgnore: true */ pkgName)) as unknown as TransformersModuleLike;
        }
        return mod.pipeline("feature-extraction", this.hfModelId, {
          local_files_only: !this.allowDownload,
          ...(this.cacheDir ? { cache_dir: this.cacheDir } : {}),
        });
      })().catch((err) => {
        this.extractorPromise = null;
        throw err;
      });
    }
    return this.extractorPromise;
  }

  async embedBatch(
    texts: string[],
    kind: "document" | "query",
    signal?: AbortSignal,
  ): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    if (signal?.aborted) throw new Error("embed_aborted");
    const extractor = await this.getExtractor();

    // BGE 中文模型查询前缀约定（仅在 bge-*-zh 系列对 query 生效）
    const isBgeZh = this.hfModelId.toLowerCase().includes("bge") && this.hfModelId.toLowerCase().includes("zh");
    const inputs =
      kind === "query" && isBgeZh
        ? texts.map((t) => `为这个句子生成表示以用于检索相关文章：${t}`)
        : texts;

    const out: Float32Array[] = [];
    for (const input of inputs) {
      if (signal?.aborted) throw new Error("embed_aborted");
      const tensor = await extractor(input, { pooling: "mean", normalize: true });
      const raw = tensor.data instanceof Float32Array ? new Float32Array(tensor.data) : new Float32Array(tensor.data);
      if (raw.length === 0) throw new Error("onnx_empty_vector");
      this.dimension = raw.length;
      out.push(l2Normalize(raw));
    }
    return out;
  }
}

// ===========================================
// Embedder Registry & Factory
// ===========================================

const EMBEDDER_REGISTRY_KEY = "__flowshipMemoryEmbedderRegistryV1__";

interface EmbedderRegistryState {
  localFallback: LocalSemanticEmbedder;
  openaiConfigs: Map<string, OpenAICompatibleEmbedderConfig>;
  onnxConfigs: Map<string, TransformersLocalEmbedderConfig>;
  instances: Map<string, ExtendedEmbedder>;
  degradedReasons: Map<string, string>;
}

function getEmbedderRegistry(): EmbedderRegistryState {
  const g = globalThis as unknown as Record<string, EmbedderRegistryState | undefined>;
  if (!g[EMBEDDER_REGISTRY_KEY]) {
    g[EMBEDDER_REGISTRY_KEY] = {
      localFallback: new LocalSemanticEmbedder(),
      openaiConfigs: new Map(),
      onnxConfigs: new Map(),
      instances: new Map(),
      degradedReasons: new Map(),
    };
  }
  return g[EMBEDDER_REGISTRY_KEY]!;
}

/** 显式注册一个 OpenAI 兼容嵌入模型配置（本地 Ollama / LM Studio / 用户授权的远端服务） */
export function registerOpenAICompatibleEmbedder(config: OpenAICompatibleEmbedderConfig): string {
  const reg = getEmbedderRegistry();
  const modelId = `openai-compat:${config.model.trim()}`;
  reg.openaiConfigs.set(modelId, config);
  const prefix = `${modelId}@`;
  for (const k of [...reg.instances.keys()]) {
    if (k === modelId || k.startsWith(prefix)) reg.instances.delete(k);
  }
  for (const k of [...reg.degradedReasons.keys()]) {
    if (k === modelId || k.startsWith(prefix)) reg.degradedReasons.delete(k);
  }
  return modelId;
}

/** 显式注册一个本地 ONNX 嵌入模型配置 */
export function registerTransformersLocalEmbedder(config: TransformersLocalEmbedderConfig): string {
  const reg = getEmbedderRegistry();
  const modelId = `onnx:${config.hfModelId.trim()}`;
  reg.onnxConfigs.set(modelId, config);
  reg.instances.delete(modelId);
  reg.degradedReasons.delete(modelId);
  return modelId;
}

/** 测试或配置变更后清理已注册的外部/ONNX 嵌入器缓存 */
export function clearRegisteredEmbedders(): void {
  const reg = getEmbedderRegistry();
  reg.openaiConfigs.clear();
  reg.onnxConfigs.clear();
  reg.instances.clear();
  reg.degradedReasons.clear();
}

export function createOpenAICompatibleEmbedder(
  config: OpenAICompatibleEmbedderConfig,
): OpenAICompatibleEmbedder {
  return new OpenAICompatibleEmbedder(config);
}

export function createTransformersLocalEmbedder(
  config: TransformersLocalEmbedderConfig,
): TransformersLocalEmbedder {
  return new TransformersLocalEmbedder(config);
}

export function recordEmbedderRuntimeFailure(modelKey: string, reason: string): void {
  const reg = getEmbedderRegistry();
  reg.degradedReasons.set(modelKey, reason);
}

export function clearEmbedderRuntimeFailure(modelKey: string): void {
  const reg = getEmbedderRegistry();
  reg.degradedReasons.delete(modelKey);
}

export interface PolicySemanticConfig {
  semanticEnabled?: boolean;
  semanticProvider?: "local-ngram" | "onnx-local" | "openai-compat";
  semanticModelId?: string;
  semanticBaseUrl?: string;
  semanticApiKey?: string;
}

export interface ResolvedEmbedderResult {
  embedder: ExtendedEmbedder;
  runtime: {
    configuredProvider: "local-ngram" | "onnx-local" | "openai-compat";
    configuredModelId: string;
    activeBackend: EmbedderBackendKind;
    activeModelId: string;
    dimension: number;
    isLocal: boolean;
    degraded: boolean;
    fallbackReason?: string;
  };
}

function normalizeConfiguredModelId(
  provider: "local-ngram" | "onnx-local" | "openai-compat",
  rawModelId?: string,
): { fullModelId: string; bareModel: string } {
  const trimmed = (rawModelId || "").trim();
  if (provider === "local-ngram") {
    return { fullModelId: LOCAL_EMBEDDER_MODEL_ID, bareModel: LOCAL_EMBEDDER_MODEL_ID };
  }
  if (provider === "onnx-local") {
    const bare = trimmed.startsWith("onnx:") ? trimmed.slice("onnx:".length).trim() : trimmed;
    return { fullModelId: bare ? `onnx:${bare}` : "", bareModel: bare };
  }
  const bare = trimmed.startsWith("openai-compat:")
    ? trimmed.slice("openai-compat:".length).trim()
    : trimmed;
  return { fullModelId: bare ? `openai-compat:${bare}` : "", bareModel: bare };
}

function inferProviderFromConfig(cfg: PolicySemanticConfig): "local-ngram" | "onnx-local" | "openai-compat" {
  if (
    cfg.semanticProvider === "onnx-local" ||
    cfg.semanticProvider === "openai-compat" ||
    cfg.semanticProvider === "local-ngram"
  ) {
    return cfg.semanticProvider;
  }
  const id = (cfg.semanticModelId || "").trim();
  if (id.startsWith("onnx:")) return "onnx-local";
  if (id.startsWith("openai-compat:")) return "openai-compat";
  return "local-ngram";
}

/**
 * 根据完整策略解析当前嵌入器与运行状态（明确区分 local-ngram 兜底 / onnx-local / openai-compat 与降级原因）。
 */
export function resolveEmbedderFromPolicy(cfg: PolicySemanticConfig): ResolvedEmbedderResult {
  const reg = getEmbedderRegistry();
  const provider = inferProviderFromConfig(cfg);
  const { fullModelId, bareModel } = normalizeConfiguredModelId(provider, cfg.semanticModelId);

  if (provider === "local-ngram") {
    const fb = reg.localFallback;
    return {
      embedder: fb,
      runtime: {
        configuredProvider: "local-ngram",
        configuredModelId: LOCAL_EMBEDDER_MODEL_ID,
        activeBackend: fb.backend,
        activeModelId: fb.modelId,
        dimension: fb.dimension,
        isLocal: true,
        degraded: false,
      },
    };
  }

  if (provider === "openai-compat") {
    const registered = fullModelId ? reg.openaiConfigs.get(fullModelId) : undefined;
    const baseUrl = (registered?.baseUrl || cfg.semanticBaseUrl || process.env.FLOWSHIP_MEMORY_EMBED_BASE_URL || "").trim();
    const apiKey = (registered?.apiKey || cfg.semanticApiKey || process.env.FLOWSHIP_MEMORY_EMBED_API_KEY || "").trim();

    if (!bareModel || !baseUrl) {
      const fb = reg.localFallback;
      return {
        embedder: fb,
        runtime: {
          configuredProvider: "openai-compat",
          configuredModelId: fullModelId || "openai-compat:",
          activeBackend: fb.backend,
          activeModelId: fb.modelId,
          dimension: fb.dimension,
          isLocal: true,
          degraded: true,
          fallbackReason: !baseUrl
            ? "未配置 OpenAI 兼容服务地址 (Base URL)，已降级为本地 n-gram"
            : "未配置嵌入模型名称，已降级为本地 n-gram",
        },
      };
    }

    const cacheKey = buildOpenAICacheKey(fullModelId, baseUrl, apiKey);
    let inst = reg.instances.get(cacheKey);
    if (!inst) {
      inst = new OpenAICompatibleEmbedder(
        registered ?? {
          baseUrl,
          model: bareModel,
          apiKey: apiKey || undefined,
        },
      );
      reg.instances.set(cacheKey, inst);
    }

    const degradedReason = reg.degradedReasons.get(cacheKey);
    if (degradedReason) {
      const fb = reg.localFallback;
      return {
        embedder: fb,
        runtime: {
          configuredProvider: "openai-compat",
          configuredModelId: fullModelId,
          activeBackend: fb.backend,
          activeModelId: fb.modelId,
          dimension: fb.dimension,
          isLocal: true,
          degraded: true,
          fallbackReason: degradedReason,
        },
      };
    }

    return {
      embedder: inst,
      runtime: {
        configuredProvider: "openai-compat",
        configuredModelId: fullModelId,
        activeBackend: inst.backend,
        activeModelId: inst.modelId,
        dimension: inst.dimension,
        isLocal: inst.isLocal,
        degraded: false,
      },
    };
  }

  // onnx-local
  if (!bareModel) {
    const fb = reg.localFallback;
    return {
      embedder: fb,
      runtime: {
        configuredProvider: "onnx-local",
        configuredModelId: "onnx:",
        activeBackend: fb.backend,
        activeModelId: fb.modelId,
        dimension: fb.dimension,
        isLocal: true,
        degraded: true,
        fallbackReason: "未配置本地 ONNX 模型 ID，已降级为本地 n-gram",
      },
    };
  }

  const registeredOnnx = reg.onnxConfigs.get(fullModelId);
  let inst = reg.instances.get(fullModelId);
  if (!inst) {
    inst = new TransformersLocalEmbedder(
      registeredOnnx ?? {
        hfModelId: bareModel,
        allowDownload: false,
      },
    );
    reg.instances.set(fullModelId, inst);
  }
  const degradedReason = reg.degradedReasons.get(fullModelId);
  if (degradedReason) {
    const fb = reg.localFallback;
    return {
      embedder: fb,
      runtime: {
        configuredProvider: "onnx-local",
        configuredModelId: fullModelId,
        activeBackend: fb.backend,
        activeModelId: fb.modelId,
        dimension: fb.dimension,
        isLocal: true,
        degraded: true,
        fallbackReason: degradedReason,
      },
    };
  }

  return {
    embedder: inst,
    runtime: {
      configuredProvider: "onnx-local",
      configuredModelId: fullModelId,
      activeBackend: inst.backend,
      activeModelId: inst.modelId,
      dimension: inst.dimension,
      isLocal: true,
      degraded: false,
    },
  };
}

/**
 * 主动探测语义模型可用性（供设置页「检测可用性」按钮与 API 调用）：
 * - local-ngram：零网络零依赖，立即可用（标注为离线兜底）
 * - onnx-local：仅检查本地 `@huggingface/transformers` 与本地缓存权重（allowDownload: false，绝不静默下载）
 * - openai-compat：向用户配置的 Base URL 发送单条短文本测试嵌入请求（超时 6s）
 */
export async function probeEmbedder(
  cfg: PolicySemanticConfig,
): Promise<{
  ok: boolean;
  runtime: ResolvedEmbedderResult["runtime"];
  latencyMs: number;
  message: string;
}> {
  const t0 = Date.now();
  const provider = inferProviderFromConfig(cfg);
  const { fullModelId, bareModel } = normalizeConfiguredModelId(provider, cfg.semanticModelId);
  const reg = getEmbedderRegistry();

  if (provider === "local-ngram") {
    const fb = reg.localFallback;
    return {
      ok: true,
      latencyMs: Date.now() - t0,
      message: "本地轻量 n-gram 兜底模式就绪（零网络、零模型下载）",
      runtime: {
        configuredProvider: "local-ngram",
        configuredModelId: LOCAL_EMBEDDER_MODEL_ID,
        activeBackend: fb.backend,
        activeModelId: fb.modelId,
        dimension: fb.dimension,
        isLocal: true,
        degraded: false,
      },
    };
  }

  if (provider === "openai-compat") {
    const registered = fullModelId ? reg.openaiConfigs.get(fullModelId) : undefined;
    const baseUrl = (registered?.baseUrl || cfg.semanticBaseUrl || process.env.FLOWSHIP_MEMORY_EMBED_BASE_URL || "").trim();
    const apiKey = (registered?.apiKey || cfg.semanticApiKey || process.env.FLOWSHIP_MEMORY_EMBED_API_KEY || "").trim();
    const cacheKey = fullModelId && baseUrl ? buildOpenAICacheKey(fullModelId, baseUrl, apiKey) : "";
    if (cacheKey) reg.degradedReasons.delete(cacheKey);
    if (!bareModel || !baseUrl) {
      const reason = !baseUrl
        ? "请填写 OpenAI 兼容服务地址 (Base URL)"
        : "请填写嵌入模型名称（如 bge-m3 或 text-embedding-3-small）";
      const fb = reg.localFallback;
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        message: reason,
        runtime: {
          configuredProvider: "openai-compat",
          configuredModelId: fullModelId || "openai-compat:",
          activeBackend: fb.backend,
          activeModelId: fb.modelId,
          dimension: fb.dimension,
          isLocal: true,
          degraded: true,
          fallbackReason: reason,
        },
      };
    }

    const probeInst = new OpenAICompatibleEmbedder(
      registered ?? {
        baseUrl,
        model: bareModel,
        apiKey: apiKey || undefined,
        timeoutMs: 6_000,
      },
    );
    try {
      const vecs = await probeInst.embedBatch(["语义连通性测试"], "query");
      const dim = vecs[0]?.length ?? probeInst.dimension;
      if (cacheKey) reg.degradedReasons.delete(cacheKey);
      return {
        ok: true,
        latencyMs: Date.now() - t0,
        message: `连接成功：${probeInst.modelId}（${dim} 维，${probeInst.isLocal ? "本机服务" : "远程接口"}）`,
        runtime: {
          configuredProvider: "openai-compat",
          configuredModelId: probeInst.modelId,
          activeBackend: probeInst.backend,
          activeModelId: probeInst.modelId,
          dimension: dim,
          isLocal: probeInst.isLocal,
          degraded: false,
        },
      };
    } catch (err) {
      const reason = `兼容嵌入接口不可用（${err instanceof Error ? err.message : String(err)}），已降级为本地 n-gram`;
      if (cacheKey) reg.degradedReasons.set(cacheKey, reason);
      const fb = reg.localFallback;
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        message: reason,
        runtime: {
          configuredProvider: "openai-compat",
          configuredModelId: fullModelId,
          activeBackend: fb.backend,
          activeModelId: fb.modelId,
          dimension: fb.dimension,
          isLocal: true,
          degraded: true,
          fallbackReason: reason,
        },
      };
    }
  }

  // onnx-local probe (strictly local_files_only)
  if (fullModelId) reg.degradedReasons.delete(fullModelId);
  if (!bareModel) {
    const reason = "请填写本地 ONNX 模型名称（如 BAAI/bge-small-zh-v1.5）";
    const fb = reg.localFallback;
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      message: reason,
      runtime: {
        configuredProvider: "onnx-local",
        configuredModelId: "onnx:",
        activeBackend: fb.backend,
        activeModelId: fb.modelId,
        dimension: fb.dimension,
        isLocal: true,
        degraded: true,
        fallbackReason: reason,
      },
    };
  }

  const registeredOnnx = reg.onnxConfigs.get(fullModelId);
  const probeInst = new TransformersLocalEmbedder(
    registeredOnnx ?? {
      hfModelId: bareModel,
      allowDownload: false,
    },
  );
  try {
    const vecs = await probeInst.embedBatch(["语义连通性测试"], "query");
    const dim = vecs[0]?.length ?? probeInst.dimension;
    return {
      ok: true,
      latencyMs: Date.now() - t0,
      message: `本地 ONNX 模型可用：${probeInst.modelId}（${dim} 维）`,
      runtime: {
        configuredProvider: "onnx-local",
        configuredModelId: probeInst.modelId,
        activeBackend: probeInst.backend,
        activeModelId: probeInst.modelId,
        dimension: dim,
        isLocal: true,
        degraded: false,
      },
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const reason = `本地 ONNX 模型不可用（未安装 @huggingface/transformers 或本地缺少缓存权重：${detail}），已降级为本地 n-gram`;
    reg.degradedReasons.set(fullModelId, reason);
    const fb = reg.localFallback;
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      message: reason,
      runtime: {
        configuredProvider: "onnx-local",
        configuredModelId: fullModelId,
        activeBackend: fb.backend,
        activeModelId: fb.modelId,
        dimension: fb.dimension,
        isLocal: true,
        degraded: true,
        fallbackReason: reason,
      },
    };
  }
}

/**
 * 解析当前生效的嵌入器（兼容旧调用方）：
 * - 若 `modelId` 为已显式注册的 `openai-compat:<model>` 或 `onnx:<hf-model>`，返回对应真实神经网络/API 嵌入器；
 * - 若未显式配置或为 `local-ngram-v1`，返回零下载离线兜底 `LocalSemanticEmbedder`。
 */
export function getActiveEmbedder(modelId?: string): ExtendedEmbedder {
  const reg = getEmbedderRegistry();
  const key = modelId?.trim() || LOCAL_EMBEDDER_MODEL_ID;

  if (key !== LOCAL_EMBEDDER_MODEL_ID) {
    const cached = reg.instances.get(key);
    if (cached) return cached;

    const openaiCfg = reg.openaiConfigs.get(key);
    if (openaiCfg) {
      const inst = new OpenAICompatibleEmbedder(openaiCfg);
      reg.instances.set(key, inst);
      return inst;
    }

    const onnxCfg = reg.onnxConfigs.get(key);
    if (onnxCfg) {
      const inst = new TransformersLocalEmbedder(onnxCfg);
      reg.instances.set(key, inst);
      return inst;
    }

    // 也允许通过环境变量显式指定本机 Ollama/OpenAI 兼容嵌入地址（默认空，绝不隐式外发）
    if (key.startsWith("openai-compat:") && process.env.FLOWSHIP_MEMORY_EMBED_BASE_URL) {
      const inst = new OpenAICompatibleEmbedder({
        baseUrl: process.env.FLOWSHIP_MEMORY_EMBED_BASE_URL,
        model: key.slice("openai-compat:".length),
        apiKey: process.env.FLOWSHIP_MEMORY_EMBED_API_KEY,
      });
      reg.instances.set(key, inst);
      return inst;
    }

    if (key.startsWith("onnx:")) {
      const inst = new TransformersLocalEmbedder({
        hfModelId: key.slice("onnx:".length),
        allowDownload: false,
      });
      reg.instances.set(key, inst);
      return inst;
    }
  }

  return reg.localFallback;
}
