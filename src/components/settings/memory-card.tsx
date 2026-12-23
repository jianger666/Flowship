"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Brain,
  Check,
  ExternalLink,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { SettingRow } from "@/components/ui/setting-row";
import { Switch } from "@/components/ui/switch";
import { useDialog } from "@/hooks/use-dialog";
import { isImeComposing } from "@/lib/ime";

type SemanticProviderKind = "local-ngram" | "onnx-local" | "openai-compat";

interface SemanticRuntimeStatusDto {
  configuredProvider: SemanticProviderKind;
  configuredModelId: string;
  activeBackend: "local-fallback" | "onnx-local" | "openai-compat";
  activeModelId: string;
  dimension: number;
  isLocal: boolean;
  degraded: boolean;
  fallbackReason?: string;
}

interface SemanticProbeResultDto {
  ok: boolean;
  runtime: SemanticRuntimeStatusDto;
  latencyMs: number;
  message: string;
}

interface MemoryPolicyDto {
  enabled: boolean;
  useSaved: boolean;
  useHistory: boolean;
  includeLegacyBeforeEnable: boolean;
  autoExtract: boolean;
  semanticEnabled: boolean;
  semanticProvider?: SemanticProviderKind;
  semanticModelId: string;
  semanticBaseUrl?: string;
  semanticApiKey?: string;
  semanticApiKeyConfigured?: boolean;
  allowedRecipients: Array<
    string | { recipientKey: string; providerId?: string; baseUrlHost?: string }
  >;
  policyEpoch?: number;
  dailyExtractLimit: number;
  dailyExtractUsed: number;
  remoteBudgetUsd: number;
}

const SEMANTIC_PROVIDER_LABELS: Record<SemanticProviderKind, { title: string; badge: string; desc: string }> = {
  "local-ngram": {
    title: "本地 n-gram（内置轻量）",
    badge: "内置词形/字符哈希",
    desc: "零依赖、完全离线，仅做字符 n-gram 与基础词形近似，非真实语义嵌入模型。",
  },
  "onnx-local": {
    title: "真实本地 Embedding（ONNX）",
    badge: "本地神经网络向量",
    desc: "基于 @huggingface/transformers 加载本机已缓存的 ONNX 向量模型（不静默联网下载）。",
  },
  "openai-compat": {
    title: "远程 / 本地兼容 Embedding API",
    badge: "OpenAI 兼容接口",
    desc: "调用显式配置的 OpenAI / Ollama / vLLM 等 /embeddings 端点生成真实语义向量。",
  },
};

const PRESET_RECIPIENTS: Array<{ key: string; label: string }> = [
  { key: "cursor@default", label: "Cursor" },
  { key: "antigravity@default", label: "Antigravity" },
  { key: "pi@default", label: "pi" },
];

function normalizeAllowedKeys(
  raw: MemoryPolicyDto["allowedRecipients"] | undefined,
): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    const key = typeof entry === "string" ? entry : entry?.recipientKey;
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

interface MemoryStatusDto {
  health: string;
  healthMessage?: string;
  sqliteSupported: boolean;
  fts5Supported: boolean;
  secureDeleteSupported: boolean;
  policy: MemoryPolicyDto;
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
    kind: "personal" | "project";
    displayName: string;
    locator: string;
    savedCount: number;
    evidenceCount: number;
  }>;
  semanticRuntime?: SemanticRuntimeStatusDto;
}

interface SavedMemoryItemDto {
  id: string;
  scopeId: string;
  kind: "preference" | "fact" | "decision" | "convention";
  slot: string | null;
  body: string;
  content?: string;
  origin: "manual" | "explicit" | "suggested";
  state: "pending" | "active" | "superseded" | "dismissed";
  revision: number;
  updatedAt: number;
}

interface HistorySearchHitDto {
  id: string;
  taskId: string;
  eventId: string;
  scopeId: string;
  role: string;
  ts: number;
  excerpt: string;
  jumpUrl: string;
}

const KIND_LABELS: Record<SavedMemoryItemDto["kind"], string> = {
  preference: "偏好",
  decision: "决策",
  fact: "事实",
  convention: "约定",
};

export function MemoryCard() {
  const { confirm } = useDialog();

  const [status, setStatus] = useState<MemoryStatusDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [indexBusy, setIndexBusy] = useState(false);

  const [items, setItems] = useState<SavedMemoryItemDto[]>([]);
  const [itemFilter, setItemFilter] = useState<"active" | "pending" | "all">("active");
  const [itemQuery, setItemQuery] = useState("");
  const [newContent, setNewContent] = useState("");
  const [newKind, setNewKind] = useState<SavedMemoryItemDto["kind"]>("preference");
  const [creating, setCreating] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");

  const [historyQuery, setHistoryQuery] = useState("");
  const [historyHits, setHistoryHits] = useState<HistorySearchHitDto[]>([]);
  const [searchingHistory, setSearchingHistory] = useState(false);
  const [customRecipient, setCustomRecipient] = useState("");
  const [semProvider, setSemProvider] = useState<SemanticProviderKind>("local-ngram");
  const [semModelId, setSemModelId] = useState("local-ngram-v1");
  const [semBaseUrl, setSemBaseUrl] = useState("");
  const [semApiKey, setSemApiKey] = useState("");
  const [probingSemantic, setProbingSemantic] = useState(false);
  const [probeResult, setProbeResult] = useState<SemanticProbeResultDto | null>(null);

  const loadAll = useCallback(async () => {
    try {
      setLoadError(null);
      const [statusRes, listRes] = await Promise.all([
        fetch("/api/memory/status", { cache: "no-store" }),
        fetch(`/api/memory/list?state=${encodeURIComponent(itemFilter)}`, {
          cache: "no-store",
        }),
      ]);
      const statusJson = (await statusRes.json()) as MemoryStatusDto & {
        ok?: boolean;
        error?: string;
      };
      if (!statusRes.ok || !statusJson.ok) {
        throw new Error(statusJson.error || "无法读取记忆状态");
      }
      setStatus(statusJson);
      if (statusJson.policy) {
        setSemProvider(statusJson.policy.semanticProvider ?? "local-ngram");
        setSemModelId(statusJson.policy.semanticModelId || "local-ngram-v1");
        setSemBaseUrl(statusJson.policy.semanticBaseUrl || "");
      }

      const listJson = (await listRes.json()) as {
        ok?: boolean;
        items?: SavedMemoryItemDto[];
        error?: string;
      };
      if (!listRes.ok || !listJson.ok) {
        throw new Error(listJson.error || "无法读取记忆列表");
      }
      if (Array.isArray(listJson.items)) {
        setItems(listJson.items);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "加载记忆状态失败");
    } finally {
      setLoading(false);
    }
  }, [itemFilter]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // 回填运行中时自动轮询刷新进度
  useEffect(() => {
    if (status?.backfill.state !== "running") return;
    const timer = setInterval(() => {
      void loadAll();
    }, 3000);
    return () => clearInterval(timer);
  }, [status?.backfill.state, loadAll]);

  const patchPolicy = async (patch: Partial<MemoryPolicyDto>) => {
    setSavingPolicy(true);
    try {
      const payload = {
        ...patch,
        ...(status?.policy.policyEpoch !== undefined
          ? { expectedEpoch: status.policy.policyEpoch }
          : {}),
      };
      const res = await fetch("/api/memory/policy", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        throw new Error(json.error || "更新记忆策略失败");
      }
      await loadAll();
      toast.success("记忆设置已更新");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新失败");
    } finally {
      setSavingPolicy(false);
    }
  };

  const triggerIndexAction = async (
    action: "backfill" | "rebuild" | "pause" | "resume",
  ) => {
    if (action === "rebuild") {
      const ok = await confirm({
        title: "重建本地记忆索引？",
        description:
          "将清空派生历史索引并从本地对话日志重新构建，已保存的长期记忆与排除规则不受影响。",
        confirmLabel: "重建索引",
      });
      if (!ok) return;
    }
    setIndexBusy(true);
    try {
      const res = await fetch("/api/memory/index", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        throw new Error(json.error || "索引操作失败");
      }
      toast.success(
        action === "rebuild"
          ? "已触发索引重建"
          : action === "pause"
            ? "已暂停后台回填"
            : action === "resume"
              ? "已恢复后台回填"
              : "已启动历史回填",
      );
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败");
    } finally {
      setIndexBusy(false);
    }
  };

  const handleCreateItem = async () => {
    const text = newContent.trim();
    if (!text) return;
    setCreating(true);
    try {
      const res = await fetch("/api/memory/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: text, kind: newKind }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        throw new Error(json.error || "保存记忆失败");
      }
      setNewContent("");
      toast.success("已保存到全局记忆");
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存失败");
    } finally {
      setCreating(false);
    }
  };

  const handleSaveEdit = async (item: SavedMemoryItemDto) => {
    const nextText = editingText.trim();
    if (!nextText) return;
    try {
      const res = await fetch(`/api/memory/items/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedRevision: item.revision,
          content: nextText,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        throw new Error(json.error || "更新记忆失败");
      }
      setEditingId(null);
      toast.success("已更新记忆");
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新失败");
    }
  };

  const handleDeleteItem = async (item: SavedMemoryItemDto) => {
    const text = item.body || item.content || "";
    try {
      const previewRes = await fetch("/api/memory/forget/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "saved", savedId: item.id }),
      });
      const previewJson = (await previewRes.json()) as {
        ok?: boolean;
        preview?: {
          confirmToken?: string;
          affected?: { summary?: string };
        };
        error?: string;
      };
      const confirmToken = previewJson.preview?.confirmToken;
      const affectedSummary = previewJson.preview?.affected?.summary;
      if (!previewRes.ok || !previewJson.ok || !confirmToken) {
        throw new Error(previewJson.error || "预览遗忘影响失败");
      }
      const ok = await confirm({
        title: "遗忘这条记忆？",
        description: `${affectedSummary ? `${affectedSummary}。` : ""}删除后 AI 将不再使用「${text.slice(0, 60)}」，已暴露该记忆的活跃会话将在下轮自动重建。`,
        confirmLabel: "确认遗忘",
        destructive: true,
      });
      if (!ok) return;
      const commitRes = await fetch("/api/memory/forget/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmToken }),
      });
      const commitJson = (await commitRes.json()) as { ok?: boolean; error?: string };
      if (!commitRes.ok || !commitJson.ok) {
        throw new Error(commitJson.error || "删除失败");
      }
      toast.success("已遗忘该记忆");
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除失败");
    }
  };

  const handleDecision = async (
    item: SavedMemoryItemDto,
    decision: "approve" | "dismiss",
  ) => {
    try {
      const res = await fetch(
        `/api/memory/items/${encodeURIComponent(item.id)}/decision`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision, expectedRevision: item.revision }),
        },
      );
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        throw new Error(json.error || "操作失败");
      }
      toast.success(decision === "approve" ? "已采纳为正式记忆" : "已忽略候选记忆");
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败");
    }
  };

  const handleClearAll = async () => {
    try {
      const previewRes = await fetch("/api/memory/forget/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "all" }),
      });
      const previewJson = (await previewRes.json()) as {
        ok?: boolean;
        preview?: { confirmToken: string; affected: { summary: string } };
        error?: string;
      };
      if (!previewRes.ok || !previewJson.ok || !previewJson.preview) {
        throw new Error(previewJson.error || "生成清空预览失败");
      }
      const ok = await confirm({
        title: "清空全部全局记忆？",
        description: `${previewJson.preview.affected.summary}。历史原始对话日志不会被删除，但所有已保存记忆和历史索引会被彻底清除。`,
        confirmLabel: "确认清空",
        destructive: true,
      });
      if (!ok) return;

      const commitRes = await fetch("/api/memory/forget/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmToken: previewJson.preview.confirmToken }),
      });
      const commitJson = (await commitRes.json()) as { ok?: boolean; error?: string };
      if (!commitRes.ok || !commitJson.ok) {
        throw new Error(commitJson.error || "清空失败");
      }
      toast.success("已清空全部全局记忆");
      setHistoryHits([]);
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "清空失败");
    }
  };

  const handleSearchHistory = async () => {
    const q = historyQuery.trim();
    if (!q) {
      setHistoryHits([]);
      return;
    }
    setSearchingHistory(true);
    try {
      const res = await fetch("/api/memory/history/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q, limit: 20 }),
        cache: "no-store",
      });
      const json = (await res.json()) as {
        ok?: boolean;
        results?: HistorySearchHitDto[];
        error?: string;
      };
      if (!res.ok || !json.ok) {
        throw new Error(json.error || "搜索历史失败");
      }
      setHistoryHits(json.results ?? []);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "搜索失败");
    } finally {
      setSearchingHistory(false);
    }
  };

  const visibleItems = itemQuery.trim()
    ? items.filter((it) =>
        (it.body || it.content || "").toLowerCase().includes(itemQuery.trim().toLowerCase()),
      )
    : items;

  const policy = status?.policy;
  const allowedKeys = normalizeAllowedKeys(policy?.allowedRecipients);
  const customAllowedKeys = allowedKeys.filter(
    (k) => !PRESET_RECIPIENTS.some((p) => p.key === k),
  );
  const isMemoryEmpty = status
    ? status.counts.savedActive === 0 &&
      status.counts.savedPending === 0 &&
      status.counts.evidenceChunks === 0
    : true;

  const toggleRecipient = (key: string) => {
    const next = allowedKeys.includes(key)
      ? allowedKeys.filter((k) => k !== key)
      : [...allowedKeys, key];
    void patchPolicy({ allowedRecipients: next });
  };

  const handleAddCustomRecipient = () => {
    const raw = customRecipient.trim();
    if (!raw) return;
    const normalized = raw.includes("@") ? raw : `custom@${raw}`;
    if (allowedKeys.includes(normalized)) {
      setCustomRecipient("");
      return;
    }
    setCustomRecipient("");
    void patchPolicy({ allowedRecipients: [...allowedKeys, normalized] });
  };

  const handleSelectSemanticProvider = (next: SemanticProviderKind) => {
    setSemProvider(next);
    setProbeResult(null);
    if (next === "local-ngram") {
      setSemModelId("local-ngram-v1");
    } else if (next === "onnx-local" && (!semModelId || semModelId === "local-ngram-v1")) {
      setSemModelId("Xenova/paraphrase-multilingual-MiniLM-L12-v2");
    } else if (next === "openai-compat" && (!semModelId || semModelId === "local-ngram-v1")) {
      setSemModelId("text-embedding-3-small");
    }
  };

  const handleSaveSemanticConfig = async () => {
    const trimmedModel = semModelId.trim();
    if (!trimmedModel) {
      toast.error("请填写模型名称");
      return;
    }
    if (semProvider === "openai-compat" && !semBaseUrl.trim()) {
      toast.error("请填写 OpenAI 兼容接口的 Base URL");
      return;
    }
    const patch: Partial<MemoryPolicyDto> = {
      semanticProvider: semProvider,
      semanticModelId: trimmedModel,
      semanticBaseUrl: semBaseUrl.trim(),
    };
    if (semApiKey.trim()) {
      patch.semanticApiKey = semApiKey.trim();
    }
    await patchPolicy(patch);
    setSemApiKey("");
    setProbeResult(null);
  };

  const handleProbeSemantic = async () => {
    setProbingSemantic(true);
    setProbeResult(null);
    try {
      const res = await fetch("/api/memory/semantic/probe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          semanticEnabled: true,
          semanticProvider: semProvider,
          semanticModelId: semModelId.trim() || undefined,
          semanticBaseUrl: semBaseUrl.trim() || undefined,
          ...(semApiKey.trim() ? { semanticApiKey: semApiKey.trim() } : {}),
        }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        probe?: SemanticProbeResultDto;
        error?: string;
      };
      if (!res.ok || !json.ok || !json.probe) {
        throw new Error(json.error || "语义模型检测失败");
      }
      setProbeResult(json.probe);
      if (json.probe.ok && !json.probe.runtime.degraded) {
        toast.success(
          `检测通过：${json.probe.runtime.activeModelId}（${json.probe.runtime.dimension} 维）`,
        );
      } else {
        toast.error(json.probe.message);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "语义模型检测失败");
    } finally {
      setProbingSemantic(false);
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Brain className="h-4 w-4 text-muted-foreground" />
          <CardTitle>全局记忆</CardTitle>
          {status && (
            <Badge
              variant={status.health === "ok" ? "secondary" : "destructive"}
              className="text-xs font-normal"
            >
              {status.health === "ok" ? "本地引擎正常" : `状态：${status.health}`}
            </Badge>
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => void loadAll()}
          disabled={loading}
          aria-label="刷新记忆状态"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </CardHeader>

      <CardContent className="space-y-6">
        {loading && !status ? (
          <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            正在读取本地记忆引擎状态…
          </div>
        ) : loadError ? (
          <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
            {loadError}
          </div>
        ) : status && policy ? (
          <>
            {/* 1. 核心开关 */}
            <div className="divide-y">
              <SettingRow
                label="启用全局记忆"
                hint="跨窗口、跨模型、重启后自动记住你的长期偏好、项目背景与历史技术决策；所有数据仅存于本机。"
                control={
                  <Switch
                    checked={policy.enabled}
                    disabled={savingPolicy}
                    onCheckedChange={(v) => void patchPolicy({ enabled: v })}
                  />
                }
              />

              <SettingRow
                label="使用已保存的偏好与决策"
                hint="注入你明确要求记住或手动维护的长期规则与技术选型结论。"
                control={
                  <Switch
                    checked={policy.useSaved}
                    disabled={!policy.enabled || savingPolicy}
                    onCheckedChange={(v) => void patchPolicy({ useSaved: v })}
                  />
                }
              />

              <SettingRow
                label="跨窗口历史对话召回"
                hint="在换新窗口后，按当前话题自动从过往同项目对话中检索相关背景与未完成事项。"
                control={
                  <Switch
                    checked={policy.useHistory}
                    disabled={!policy.enabled || savingPolicy}
                    onCheckedChange={(v) => void patchPolicy({ useHistory: v })}
                  />
                }
              />

              <SettingRow
                label="回填启用前的历史对话"
                hint="允许后台低优先级索引启用全局记忆之前已有的历史窗口（私密与排除窗口除外）。"
                control={
                  <Switch
                    checked={policy.includeLegacyBeforeEnable}
                    disabled={!policy.enabled || savingPolicy}
                    onCheckedChange={(v) =>
                      void patchPolicy({ includeLegacyBeforeEnable: v })
                    }
                  />
                }
              />

              <SettingRow
                label="语义增强检索"
                hint="开启向量混合召回，支持本地 n-gram、ONNX 或兼容 Embedding API。"
                control={
                  <Switch
                    checked={policy.semanticEnabled}
                    disabled={!policy.enabled || savingPolicy}
                    onCheckedChange={(v) => void patchPolicy({ semanticEnabled: v })}
                  />
                }
              />

              <SettingRow
                label="自动提炼候选记忆"
                hint="从日常对话中自动识别长期偏好与决定并生成「待确认」候选，经你确认后生效。"
                control={
                  <Switch
                    checked={policy.autoExtract}
                    disabled={!policy.enabled || savingPolicy}
                    onCheckedChange={(v) => void patchPolicy({ autoExtract: v })}
                  />
                }
              />
            </div>

            {/* 1.2 语义模型配置与生效状态 */}
            {policy.semanticEnabled && (
              <div className="rounded-lg border p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="text-sm font-medium">语义模型配置与运行状态</div>
                    <p className="text-xs text-muted-foreground">
                      明确区分本地 n-gram、真实本地 Embedding 与远程 Embedding API；不可用时会明确提示并降级，不静默下载模型。
                    </p>
                  </div>
                  {status.semanticRuntime && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge
                        variant={status.semanticRuntime.degraded ? "destructive" : "secondary"}
                        className="text-xs font-normal"
                      >
                        实际生效：{status.semanticRuntime.activeModelId}（
                        {status.semanticRuntime.activeBackend === "local-fallback"
                          ? "本地 n-gram"
                          : status.semanticRuntime.activeBackend === "onnx-local"
                            ? "本地真实 Embedding"
                            : "远程 Embedding"}
                        ，{status.semanticRuntime.dimension} 维）
                      </Badge>
                    </div>
                  )}
                </div>

                {status.semanticRuntime?.degraded && (
                  <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
                    当前语义模型已降级至 {status.semanticRuntime.activeModelId}：
                    {status.semanticRuntime.fallbackReason || "所选真实 Embedding 后端不可用，请检查模型配置或点击检测可用性。"}
                  </div>
                )}

                <div className="grid gap-2 sm:grid-cols-3">
                  {(["local-ngram", "onnx-local", "openai-compat"] as const).map((kind) => {
                    const meta = SEMANTIC_PROVIDER_LABELS[kind];
                    const active = semProvider === kind;
                    return (
                      <button
                        key={kind}
                        type="button"
                        disabled={!policy.enabled || savingPolicy}
                        onClick={() => handleSelectSemanticProvider(kind)}
                        className={`rounded-md border p-2.5 text-left transition-colors ${
                          active
                            ? "border-primary bg-primary/5"
                            : "border-border hover:bg-muted/40"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-xs font-medium">{meta.title}</span>
                          {active && <Check className="h-3.5 w-3.5 text-primary" />}
                        </div>
                        <div className="mt-1 text-[11px] text-muted-foreground">{meta.desc}</div>
                      </button>
                    );
                  })}
                </div>

                <div className="grid gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <div className="text-xs text-muted-foreground">模型 ID</div>
                    <Input
                      value={semModelId}
                      disabled={!policy.enabled || savingPolicy || semProvider === "local-ngram"}
                      onChange={(e) => setSemModelId(e.target.value)}
                      placeholder={
                        semProvider === "onnx-local"
                          ? "Xenova/paraphrase-multilingual-MiniLM-L12-v2"
                          : semProvider === "openai-compat"
                            ? "text-embedding-3-small"
                            : "local-ngram-v1"
                      }
                      className="h-8 text-xs"
                    />
                  </div>
                  {semProvider === "openai-compat" && (
                    <div className="space-y-1">
                      <div className="text-xs text-muted-foreground">API Base URL</div>
                      <Input
                        value={semBaseUrl}
                        disabled={!policy.enabled || savingPolicy}
                        onChange={(e) => setSemBaseUrl(e.target.value)}
                        placeholder="https://api.openai.com/v1"
                        className="h-8 text-xs"
                      />
                    </div>
                  )}
                </div>

                {semProvider === "openai-compat" && (
                  <div className="space-y-1">
                    <div className="text-xs text-muted-foreground">
                      API Key（可选，留空则沿用已保存密钥{policy.semanticApiKeyConfigured ? "：已配置" : ""}）
                    </div>
                    <Input
                      type="password"
                      value={semApiKey}
                      disabled={!policy.enabled || savingPolicy}
                      onChange={(e) => setSemApiKey(e.target.value)}
                      placeholder={policy.semanticApiKeyConfigured ? "已配置，如需替换请输入新 Key" : "sk-...（本地 Ollama 可留空）"}
                      className="h-8 text-xs"
                    />
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!policy.enabled || probingSemantic}
                    onClick={() => void handleProbeSemantic()}
                  >
                    {probingSemantic && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                    检测可用性
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!policy.enabled || savingPolicy}
                    onClick={() => void handleSaveSemanticConfig()}
                  >
                    保存并应用语义配置
                  </Button>
                </div>

                {probeResult && (
                  <div
                    className={`rounded-md border px-3 py-2 text-xs ${
                      probeResult.ok && !probeResult.runtime.degraded
                        ? "border-success/40 bg-success/10 text-success"
                        : "border-warning/40 bg-warning/10 text-warning"
                    }`}
                  >
                    {probeResult.message}（生效模型：{probeResult.runtime.activeModelId}，{probeResult.runtime.dimension} 维，耗时 {probeResult.latencyMs}ms）
                  </div>
                )}
              </div>
            )}

            {/* 1.5 模型提供方授权 */}
            <div className="rounded-lg border p-3.5 space-y-2.5">
              <div className="space-y-0.5">
                <div className="text-sm font-medium">已授权接收记忆的模型提供方</div>
                <p className="text-xs text-muted-foreground">
                  仅向已勾选的模型后端注入全局记忆；未授权的自定义模型提供方默认不会收到历史记忆。
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {PRESET_RECIPIENTS.map((item) => {
                  const active = allowedKeys.includes(item.key);
                  return (
                    <Button
                      key={item.key}
                      type="button"
                      size="sm"
                      variant={active ? "secondary" : "outline"}
                      disabled={!policy.enabled || savingPolicy}
                      onClick={() => toggleRecipient(item.key)}
                    >
                      {active && <Check className="mr-1 h-3 w-3" />}
                      {item.label}
                    </Button>
                  );
                })}
                {customAllowedKeys.map((key) => (
                  <Badge
                    key={key}
                    variant="secondary"
                    className="inline-flex items-center gap-1 px-2 py-1 text-xs font-normal"
                  >
                    <span>{key}</span>
                    <button
                      type="button"
                      aria-label={`移除 ${key}`}
                      disabled={!policy.enabled || savingPolicy}
                      onClick={() => toggleRecipient(key)}
                      className="hover:text-destructive"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </Badge>
                ))}
              </div>
              <div className="flex gap-2">
                <Input
                  value={customRecipient}
                  onChange={(e) => setCustomRecipient(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAddCustomRecipient();
                    }
                  }}
                  disabled={!policy.enabled || savingPolicy}
                  placeholder="添加自定义提供方，如 custom@api.example.com"
                  className="h-8 text-xs flex-1"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!policy.enabled || savingPolicy || !customRecipient.trim()}
                  onClick={handleAddCustomRecipient}
                >
                  <Plus className="mr-1 h-3 w-3" />
                  授权
                </Button>
              </div>
            </div>

            {/* 2. 索引与统计 */}
            <div className="rounded-lg border bg-muted/20 p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs text-muted-foreground space-x-3">
                  <span>
                    已保存记忆：<strong className="text-foreground">{status.counts.savedActive}</strong>
                  </span>
                  {status.counts.savedPending > 0 && (
                    <span>
                      待确认候选：<strong className="text-foreground">{status.counts.savedPending}</strong>
                    </span>
                  )}
                  <span>
                    已索引窗口：
                    <strong className="text-foreground">
                      {status.counts.indexedTasks}/{status.counts.totalEligibleTasks}
                    </strong>
                  </span>
                  <span>
                    证据片段：<strong className="text-foreground">{status.counts.evidenceChunks}</strong>
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  {status.backfill.state === "running" ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={indexBusy}
                      onClick={() => void triggerIndexAction("pause")}
                    >
                      <Pause className="mr-1 h-3.5 w-3.5" />
                      暂停回填
                    </Button>
                  ) : status.backfill.state === "paused" ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={indexBusy}
                      onClick={() => void triggerIndexAction("resume")}
                    >
                      <Play className="mr-1 h-3.5 w-3.5" />
                      继续回填
                    </Button>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={indexBusy || !policy.enabled}
                      onClick={() => void triggerIndexAction("backfill")}
                    >
                      <Sparkles className="mr-1 h-3.5 w-3.5" />
                      增量回填
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={indexBusy}
                    onClick={() => void triggerIndexAction("rebuild")}
                  >
                    重建索引
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={indexBusy || isMemoryEmpty}
                    className="text-destructive hover:text-destructive"
                    onClick={() => void handleClearAll()}
                  >
                    清空全部
                  </Button>
                </div>
              </div>
              {status.backfill.state === "running" && (
                <div className="text-xs text-muted-foreground flex items-center gap-1.5">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  后台正在索引历史对话：{status.backfill.indexed} / {status.backfill.total}
                </div>
              )}
            </div>

            {/* 3. 已保存记忆管理 */}
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-medium">已保存的长期记忆</h4>
                <div className="flex items-center gap-1.5">
                  {(["active", "pending", "all"] as const).map((tab) => (
                    <Button
                      key={tab}
                      size="sm"
                      variant={itemFilter === tab ? "secondary" : "ghost"}
                      onClick={() => setItemFilter(tab)}
                    >
                      {tab === "active"
                        ? `已生效 (${status.counts.savedActive})`
                        : tab === "pending"
                          ? `待确认 (${status.counts.savedPending})`
                          : "全部"}
                    </Button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <select
                  aria-label="记忆类型"
                  value={newKind}
                  onChange={(e) =>
                    setNewKind(e.target.value as SavedMemoryItemDto["kind"])
                  }
                  className="h-9 rounded-md border bg-background px-2.5 text-sm"
                >
                  <option value="preference">偏好</option>
                  <option value="decision">决策</option>
                  <option value="fact">事实</option>
                  <option value="convention">约定</option>
                </select>
                <Input
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void handleCreateItem();
                    }
                  }}
                  placeholder="手动添加一条长期记忆，例如：回复统一用中文，优先给出可执行代码"
                  className="flex-1 min-w-[220px]"
                />
                <Button
                  size="sm"
                  disabled={creating || !newContent.trim()}
                  onClick={() => void handleCreateItem()}
                >
                  {creating ? (
                    <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Plus className="mr-1 h-3.5 w-3.5" />
                  )}
                  添加
                </Button>
              </div>

              {items.length > 5 && (
                <Input
                  value={itemQuery}
                  onChange={(e) => setItemQuery(e.target.value)}
                  placeholder="筛选已保存记忆…"
                  className="h-8 text-xs"
                />
              )}

              {visibleItems.length === 0 ? (
                <p className="py-4 text-center text-xs text-muted-foreground">
                  {itemFilter === "pending"
                    ? "当前没有待确认的候选记忆"
                    : "还没有已保存的长期记忆，你可以在上方添加或在对话中直接告诉 AI「记住…」"}
                </p>
              ) : (
                <div className="max-h-72 overflow-y-auto divide-y rounded-md border">
                  {visibleItems.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-start justify-between gap-3 p-2.5 text-sm"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-1.5">
                          <Badge variant="outline" className="text-[11px] font-normal">
                            {KIND_LABELS[item.kind] ?? item.kind}
                          </Badge>
                          {item.state === "pending" && (
                            <Badge variant="secondary" className="text-[11px] font-normal">
                              待确认
                            </Badge>
                          )}
                          <span className="text-[11px] text-muted-foreground">
                            {new Date(item.updatedAt).toLocaleDateString()}
                          </span>
                        </div>
                        {editingId === item.id ? (
                          <div className="flex items-center gap-1.5 pt-1">
                            <Input
                              value={editingText}
                              onChange={(e) => setEditingText(e.target.value)}
                              className="h-8 text-xs"
                            />
                            <Button
                              size="sm"
                              variant="secondary"
                              aria-label="保存修改"
                              onClick={() => void handleSaveEdit(item)}
                            >
                              <Check className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label="取消编辑"
                              onClick={() => setEditingId(null)}
                            >
                              <X className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        ) : (
                          <p className="break-words text-sm leading-relaxed">
                            {item.body || item.content}
                          </p>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {item.state === "pending" ? (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => void handleDecision(item, "approve")}
                            >
                              采纳
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => void handleDecision(item, "dismiss")}
                            >
                              忽略
                            </Button>
                          </>
                        ) : (
                          <>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setEditingId(item.id);
                                setEditingText(item.body || item.content || "");
                              }}
                            >
                              编辑
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-muted-foreground hover:text-destructive"
                              onClick={() => void handleDeleteItem(item)}
                              aria-label="遗忘"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 4. 历史对话跨窗口检索 */}
            <div className="space-y-2.5 border-t pt-4">
              <h4 className="text-sm font-medium">历史对话检索（跨窗口）</h4>
              <div className="flex gap-2">
                <Input
                  value={historyQuery}
                  onChange={(e) => setHistoryQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleSearchHistory();
                    }
                  }}
                  placeholder="输入关键词、决策主题或报错信息，直达历史原消息…"
                  className="flex-1"
                />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={searchingHistory || !historyQuery.trim()}
                  onClick={() => void handleSearchHistory()}
                >
                  {searchingHistory ? (
                    <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Search className="mr-1 h-3.5 w-3.5" />
                  )}
                  搜索
                </Button>
              </div>
              {historyHits.length > 0 && (
                <div className="max-h-60 overflow-y-auto divide-y rounded-md border">
                  {historyHits.map((hit) => (
                    <div
                      key={hit.id}
                      className="flex items-start justify-between gap-3 p-2.5 text-xs"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 text-muted-foreground">
                          <span>{hit.role === "user" ? "你" : "AI"}</span>
                          <span>{new Date(hit.ts).toLocaleString()}</span>
                        </div>
                        <p className="line-clamp-2 text-foreground">{hit.excerpt}</p>
                      </div>
                      <Link
                        href={hit.jumpUrl}
                        className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-xs text-primary hover:bg-muted"
                      >
                        跳转原消息
                        <ExternalLink className="h-3 w-3" />
                      </Link>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
