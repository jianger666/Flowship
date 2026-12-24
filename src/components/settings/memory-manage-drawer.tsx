"use client";

/**
 * 极简「管理记忆」弹窗（V2）
 *
 * 设计原则（docs/GLOBAL-MEMORY-V2.md §6.3）：
 * - 零技术术语（不暴露向量、FTS5、ONNX、SQLite、Epoch、HMAC 等内部概念）
 * - 仅在打开时按需拉取，不做定时轮询
 * - 支持：查看已生效记忆（按「我的偏好」与项目分组）、搜索记忆与历史对话（点击跳转原消息）、
 *   单条查看来源 / 修改 / 忘掉、二次确认清空全部记忆（原聊天记录保留）
 * - 仅在存在迁移提示、存量受限自定义设置或外部语义服务时，才显示「数据使用情况」卡片
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ExternalLink,
  MoreHorizontal,
  Pencil,
  Search,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/ime";
import { cn } from "@/lib/utils";
import type {
  MemoryStatusSummary,
  SavedMemoryItem,
} from "@/lib/server/memory/contracts";

interface HistorySearchHit {
  id?: string;
  taskId: string;
  taskTitle?: string;
  eventId: string;
  scopeId?: string;
  role: string;
  ts: number;
  excerpt: string;
  jumpUrl?: string;
}

interface MemoryManageDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  status: MemoryStatusSummary | null;
  onStatusRefresh: () => Promise<void> | void;
}

const PAGE_SIZE = 50;

export function MemoryManageDrawer({
  open,
  onOpenChange,
  status,
  onStatusRefresh,
}: MemoryManageDrawerProps) {
  const router = useRouter();
  const [items, setItems] = useState<SavedMemoryItem[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [historyHits, setHistoryHits] = useState<HistorySearchHit[]>([]);
  const [searchingHistory, setSearchingHistory] = useState(false);

  // 编辑单条记忆
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingBody, setEditingBody] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);

  // 清空全部二次确认
  const [clearConfirm, setClearConfirm] = useState<{
    token: string;
    summary: string;
  } | null>(null);
  const [clearingAll, setClearingAll] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);

  const loadItems = useCallback(
    async (opts?: { append?: boolean; offset?: number; q?: string }) => {
      const append = opts?.append ?? false;
      const offset = opts?.offset ?? 0;
      const q = (opts?.q ?? debouncedQuery).trim();
      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      try {
        const params = new URLSearchParams({
          state: "active",
          limit: String(PAGE_SIZE),
          offset: String(offset),
        });
        if (q) params.set("q", q);
        const res = await fetch(`/api/memory/list?${params.toString()}`);
        const json = (await res.json()) as {
          ok?: boolean;
          items?: SavedMemoryItem[];
          total?: number;
          hasMore?: boolean;
        };
        if (json.ok && Array.isArray(json.items)) {
          setItems((prev) => {
            if (!append) return json.items!;
            const seen = new Set(prev.map((x) => x.id));
            return [...prev, ...json.items!.filter((x) => !seen.has(x.id))];
          });
          const nextTotal = typeof json.total === "number" ? json.total : json.items.length;
          setTotal(nextTotal);
          setHasMore(
            typeof json.hasMore === "boolean"
              ? json.hasMore
              : offset + json.items.length < nextTotal,
          );
        }
      } catch {
        toast.error("加载记忆列表失败");
      } finally {
        if (append) {
          setLoadingMore(false);
        } else {
          setLoading(false);
        }
      }
    },
    [debouncedQuery],
  );

  // 防抖同步搜索词，驱动服务端检索与分页
  useEffect(() => {
    if (!open) {
      setQuery("");
      setDebouncedQuery("");
      setHistoryHits([]);
      setEditingId(null);
      setClearConfirm(null);
      setTotal(0);
      setHasMore(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [open, query]);

  useEffect(() => {
    if (!open) return;
    void loadItems({ append: false, offset: 0, q: debouncedQuery });
  }, [open, debouncedQuery, loadItems]);

  // 搜索历史对话（防抖 280ms）
  useEffect(() => {
    const trimmed = query.trim();
    if (!open || trimmed.length < 2) {
      setHistoryHits([]);
      setSearchingHistory(false);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      setSearchingHistory(true);
      void fetch("/api/memory/history/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: trimmed, limit: 8 }),
      })
        .then((r) => r.json())
        .then((data: { ok?: boolean; results?: HistorySearchHit[] }) => {
          if (!alive) return;
          setHistoryHits(data.ok && Array.isArray(data.results) ? data.results : []);
        })
        .catch(() => {
          if (alive) setHistoryHits([]);
        })
        .finally(() => {
          if (alive) setSearchingHistory(false);
        });
    }, 280);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [open, query]);

  // 按「我的偏好」与各项目分组
  const groupedItems = useMemo(() => {
    const personal: SavedMemoryItem[] = [];
    const byProject = new Map<string, SavedMemoryItem[]>();
    for (const item of items) {
      if (item.scopeKind === "personal" || !item.scopeName || item.scopeName === "个人") {
        personal.push(item);
      } else {
        const list = byProject.get(item.scopeName) ?? [];
        list.push(item);
        byProject.set(item.scopeName, list);
      }
    }
    const groups: Array<{ title: string; list: SavedMemoryItem[] }> = [];
    if (personal.length > 0) {
      groups.push({ title: "我的偏好", list: personal });
    }
    for (const [name, list] of byProject.entries()) {
      groups.push({ title: name, list });
    }
    return groups;
  }, [items]);

  const handleSaveEdit = async (item: SavedMemoryItem) => {
    const next = editingBody.trim();
    if (!next) return;
    setSavingEdit(true);
    try {
      const res = await fetch(`/api/memory/items/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: next, expectedRevision: item.revision }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        toast.error(json.error || "更新失败");
        if (res.status === 409) {
          void loadItems();
          void onStatusRefresh();
        }
        return;
      }
      setEditingId(null);
      await loadItems();
      await onStatusRefresh();
      toast.success("已更新");
    } catch {
      toast.error("更新失败");
    } finally {
      setSavingEdit(false);
    }
  };

  const handleForgetItem = async (item: SavedMemoryItem) => {
    setActionBusy(true);
    try {
      const previewRes = await fetch("/api/memory/forget/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "saved", savedId: item.id }),
      });
      const previewJson = (await previewRes.json()) as {
        ok?: boolean;
        preview?: { confirmToken?: string };
        error?: string;
      };
      const token = previewJson.preview?.confirmToken;
      if (!previewRes.ok || !previewJson.ok || !token) {
        toast.error(previewJson.error || "忘掉失败");
        return;
      }
      const commitRes = await fetch("/api/memory/forget/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmToken: token }),
      });
      const commitJson = (await commitRes.json()) as { ok?: boolean; error?: string };
      if (!commitRes.ok || !commitJson.ok) {
        toast.error(commitJson.error || "忘掉失败");
        return;
      }
      setItems((prev) => prev.filter((x) => x.id !== item.id));
      setTotal((prev) => Math.max(0, prev - 1));
      await onStatusRefresh();
      toast.success("已忘掉这条记忆");
    } catch {
      toast.error("忘掉失败");
    } finally {
      setActionBusy(false);
    }
  };

  const handleRequestClearAll = async () => {
    setClearingAll(true);
    try {
      const res = await fetch("/api/memory/forget/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "all" }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        preview?: { confirmToken?: string; affected?: { summary?: string } };
        error?: string;
      };
      const token = json.preview?.confirmToken;
      if (!res.ok || !json.ok || !token) {
        toast.error(json.error || "无法准备清空操作");
        return;
      }
      setClearConfirm({
        token,
        summary: json.preview?.affected?.summary || "将清空所有已保存记忆与索引，原聊天记录会保留。",
      });
    } catch {
      toast.error("无法准备清空操作");
    } finally {
      setClearingAll(false);
    }
  };

  const handleConfirmClearAll = async () => {
    if (!clearConfirm) return;
    setClearingAll(true);
    try {
      const res = await fetch("/api/memory/forget/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmToken: clearConfirm.token }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        toast.error(json.error || "清空失败");
        return;
      }
      setClearConfirm(null);
      setItems([]);
      setTotal(0);
      setHasMore(false);
      setHistoryHits([]);
      await onStatusRefresh();
      toast.success("已清空所有记忆");
    } catch {
      toast.error("清空失败");
    } finally {
      setClearingAll(false);
    }
  };

  const handleResetToAuto = async () => {
    setActionBusy(true);
    try {
      const res = await fetch("/api/memory/policy", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resetToAuto: true }),
      });
      if (!res.ok) {
        toast.error("恢复自动设置失败");
        return;
      }
      await onStatusRefresh();
      await loadItems();
      toast.success("已切换为自动设置");
    } catch {
      toast.error("恢复自动设置失败");
    } finally {
      setActionBusy(false);
    }
  };

  const handleDisableRemoteSemantic = async () => {
    setActionBusy(true);
    try {
      const res = await fetch("/api/memory/policy", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          semanticProvider: "local-ngram",
          semanticModelId: "local-ngram-v1",
          semanticBaseUrl: "",
        }),
      });
      if (!res.ok) {
        toast.error("停用外部语义服务失败");
        return;
      }
      await onStatusRefresh();
      toast.success("已切回本机处理");
    } catch {
      toast.error("停用外部语义服务失败");
    } finally {
      setActionBusy(false);
    }
  };

  const jumpToSource = (taskId?: string, eventId?: string) => {
    if (!taskId) return;
    onOpenChange(false);
    const focusEvent =
      eventId && !eventId.startsWith("turn:") && !eventId.startsWith("task:")
        ? eventId
        : undefined;
    const url = focusEvent
      ? `/tasks/${encodeURIComponent(taskId)}?focusEvent=${encodeURIComponent(focusEvent)}`
      : `/tasks/${encodeURIComponent(taskId)}`;
    router.push(url);
  };

  const policy = status?.policy;
  const hasRemoteSemantic = policy?.semanticProvider === "openai-compat";
  const hasMigrationNotice = Boolean(policy?.migrationNotice);
  const hasLegacyRestrictions = Boolean(
    policy &&
      policy.configMode === "custom" &&
      (policy.userOverrides?.explicitAutoExtractOff ||
        policy.userOverrides?.explicitIncludeLegacyOff ||
        policy.userOverrides?.explicitUseHistoryOff ||
        policy.userOverrides?.legacyRestricted ||
        (policy.userOverrides?.revokedRecipients?.length ?? 0) > 0 ||
        !policy.enabled),
  );
  const showDataUsageCard = hasRemoteSemantic || hasMigrationNotice || hasLegacyRestrictions;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>管理记忆</DialogTitle>
          <DialogDescription>
            记忆保存在本机。回答时，相关片段会发给当前使用的模型。
          </DialogDescription>
        </DialogHeader>

        {/* 搜索框 */}
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索记忆或过去的对话…"
            className="pl-8"
          />
        </div>

        {/* 条件展示：仅在存在迁移提示、存量受限配置或外部语义服务时显示 */}
        {showDataUsageCard && (
          <div className="space-y-2 rounded-lg border border-border/80 bg-muted/30 p-3 text-xs">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <AlertTriangle className="size-3.5 text-warning" aria-hidden="true" />
              <span>数据使用情况</span>
            </div>
            {policy?.migrationNotice && (
              <p className="leading-relaxed text-muted-foreground">
                {policy.migrationNotice}
              </p>
            )}
            {hasLegacyRestrictions && !policy?.migrationNotice && (
              <p className="leading-relaxed text-muted-foreground">
                当前保留了你之前手动调整的记忆限制。如果想改为新版默认体验，可以一键切回自动设置。
              </p>
            )}
            {hasRemoteSemantic && (
              <p className="leading-relaxed text-muted-foreground">
                当前配置了外部语义服务（{policy?.semanticBaseUrl || "已配置地址"}），历史对话片段可能会发送到该服务用于检索。
              </p>
            )}
            <div className="flex flex-wrap gap-2 pt-0.5">
              {(hasMigrationNotice || hasLegacyRestrictions) && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={actionBusy}
                  onClick={() => void handleResetToAuto()}
                >
                  使用自动设置
                </Button>
              )}
              {hasRemoteSemantic && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={actionBusy}
                  onClick={() => void handleDisableRemoteSemantic()}
                >
                  停用外部语义服务
                </Button>
              )}
            </div>
          </div>
        )}

        {/* 记忆列表 */}
        <div className="space-y-4">
          {loading ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              正在加载…
            </p>
          ) : groupedItems.length === 0 && !query.trim() ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              照常聊天就好，适合长期沿用的内容会出现在这里。
            </p>
          ) : (
            groupedItems.map((group) => (
              <div key={group.title} className="space-y-1.5">
                <div className="text-xs font-medium text-muted-foreground">
                  {group.title}
                </div>
                <div className="divide-y rounded-lg border border-border/70">
                  {group.list.map((item) => {
                    const isEditing = editingId === item.id;
                    const validSources = (item.sources ?? []).filter((s) => Boolean(s?.taskId));
                    const firstSource =
                      validSources.find(
                        (s) =>
                          s.eventId &&
                          !s.eventId.startsWith("turn:") &&
                          !s.eventId.startsWith("task:"),
                      ) ?? validSources[0];
                    return (
                      <div
                        key={item.id}
                        className="flex items-start justify-between gap-2 px-3 py-2.5"
                      >
                        {isEditing ? (
                          <div className="flex flex-1 flex-col gap-2">
                            <Input
                              value={editingBody}
                              onChange={(e) => setEditingBody(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && !isImeComposing(e)) {
                                  void handleSaveEdit(item);
                                } else if (e.key === "Escape") {
                                  setEditingId(null);
                                }
                              }}
                              autoFocus
                            />
                            <div className="flex gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                disabled={savingEdit || !editingBody.trim()}
                                onClick={() => void handleSaveEdit(item)}
                              >
                                保存
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => setEditingId(null)}
                              >
                                取消
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <p className="min-w-0 flex-1 text-sm leading-relaxed text-foreground">
                              {item.body}
                            </p>
                            <DropdownMenu>
                              <DropdownMenuTrigger
                                render={
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    className="size-7 shrink-0 text-muted-foreground"
                                    aria-label="更多操作"
                                  />
                                }
                              >
                                <MoreHorizontal className="size-4" />
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                {firstSource?.taskId && (
                                  <DropdownMenuItem
                                    onClick={() =>
                                      jumpToSource(
                                        firstSource.taskId,
                                        firstSource.eventId,
                                      )
                                    }
                                  >
                                    <ExternalLink className="size-3.5" />
                                    查看来源
                                  </DropdownMenuItem>
                                )}
                                <DropdownMenuItem
                                  onClick={() => {
                                    setEditingId(item.id);
                                    setEditingBody(item.body);
                                  }}
                                >
                                  <Pencil className="size-3.5" />
                                  修改
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  className="text-destructive focus:text-destructive"
                                  disabled={actionBusy}
                                  onClick={() => void handleForgetItem(item)}
                                >
                                  <Trash2 className="size-3.5" />
                                  忘掉
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}

          {hasMore && !loading && (
            <div className="flex justify-center pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loadingMore}
                onClick={() =>
                  void loadItems({
                    append: true,
                    offset: items.length,
                    q: debouncedQuery,
                  })
                }
              >
                {loadingMore
                  ? "加载中…"
                  : `加载更多（已显示 ${items.length} / ${total} 条）`}
              </Button>
            </div>
          )}

          {/* 搜索历史对话结果 */}
          {query.trim().length >= 2 && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                历史对话
              </div>
              {searchingHistory ? (
                <p className="py-3 text-xs text-muted-foreground">正在搜索过去的对话…</p>
              ) : historyHits.length === 0 ? (
                <p className="py-3 text-xs text-muted-foreground">
                  没有找到匹配的历史对话片段。
                </p>
              ) : (
                <div className="divide-y rounded-lg border border-border/70">
                  {historyHits.map((hit, idx) => {
                    const formattedDate =
                      typeof hit.ts === "number" && hit.ts > 0
                        ? new Date(hit.ts).toLocaleDateString("zh-CN", {
                            year: "numeric",
                            month: "numeric",
                            day: "numeric",
                          })
                        : "";
                    return (
                      <button
                        key={`${hit.taskId}:${hit.eventId}:${idx}`}
                        type="button"
                        onClick={() => jumpToSource(hit.taskId, hit.eventId)}
                        className={cn(
                          "flex w-full cursor-pointer flex-col gap-1 px-3 py-2.5 text-left transition-colors hover:bg-muted/50",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                          <span className="truncate">{hit.taskTitle || "过往对话"}</span>
                          <span className="shrink-0">{formattedDate}</span>
                        </div>
                        <p className="line-clamp-2 text-sm text-foreground">
                          {hit.excerpt}
                        </p>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 清空全部二次确认区 */}
        {clearConfirm && (
          <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs">
            <p className="font-medium text-foreground">确认清空所有记忆？</p>
            <p className="text-muted-foreground">
              {clearConfirm.summary} 原聊天记录会保留。
            </p>
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={clearingAll}
                onClick={() => void handleConfirmClearAll()}
              >
                {clearingAll ? "清空中…" : "确认清空"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={clearingAll}
                onClick={() => setClearConfirm(null)}
              >
                取消
              </Button>
            </div>
          </div>
        )}

        <DialogFooter className="sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-destructive hover:text-destructive"
            disabled={clearingAll}
            onClick={() => void handleRequestClearAll()}
          >
            清空记忆
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
          >
            完成
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
