"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ExternalLink, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

interface ResolvedRef {
  refId: string;
  available: boolean;
  unavailableReason?: string;
  sourceType: "saved" | "evidence";
  role: "user" | "assistant" | "saved";
  scopeLabel: string;
  at: number;
  taskId?: string;
  taskTitle?: string;
  eventId?: string;
  savedId?: string;
  excerpt?: string;
  stale?: boolean;
}

interface Props {
  turnId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function formatDate(ts: number): string {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleDateString("zh-CN", {
      month: "numeric",
      day: "numeric",
    });
  } catch {
    return "";
  }
}

export function MemoryReferencesDialog({ turnId, open, onOpenChange }: Props) {
  const [loading, setLoading] = useState(false);
  const [refs, setRefs] = useState<ResolvedRef[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [forgettingId, setForgettingId] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !turnId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/memory/references/${encodeURIComponent(turnId)}`)
      .then(async (res) => {
        const json = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          references?: ResolvedRef[];
          error?: string;
        };
        if (!res.ok || !json.ok) {
          throw new Error(json.error || "加载参考依据失败");
        }
        if (!cancelled) {
          setRefs(json.references ?? []);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "加载参考依据失败");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, turnId]);

  const handleStopReferencing = async (ref: ResolvedRef) => {
    if (forgettingId) return;
    setForgettingId(ref.refId);
    try {
      const payload =
        ref.sourceType === "saved" && ref.savedId
          ? { mode: "saved", savedId: ref.savedId }
          : ref.taskId && ref.eventId
            ? { mode: "event", taskId: ref.taskId, eventId: ref.eventId }
            : null;
      if (!payload) {
        throw new Error("无法定位该来源");
      }
      const previewRes = await fetch("/api/memory/forget/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const previewJson = (await previewRes.json().catch(() => ({}))) as {
        ok?: boolean;
        preview?: { confirmToken?: string };
        error?: string;
      };
      const confirmToken = previewJson.preview?.confirmToken;
      if (!previewRes.ok || !confirmToken) {
        throw new Error(previewJson.error || "预览遗忘范围失败");
      }
      const commitRes = await fetch("/api/memory/forget/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmToken }),
      });
      const commitJson = (await commitRes.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!commitRes.ok || !commitJson.ok) {
        throw new Error(commitJson.error || "更新失败");
      }
      setRefs((prev) =>
        prev.map((item) =>
          item.refId === ref.refId
            ? {
                ...item,
                available: false,
                unavailableReason: "来源已不可用",
                excerpt: undefined,
              }
            : item,
        ),
      );
      toast.success("后续回答将不再参考此内容");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败");
    } finally {
      setForgettingId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-base">本轮提供给模型的内容</DialogTitle>
          <DialogDescription>
            仅展示回答本条消息时附带的本机记忆与相关历史片段。
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[60vh] space-y-2.5 overflow-y-auto py-1">
          {loading ? (
            <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
              <Loader2 className="mr-2 size-4 animate-spin" />
              正在核对来源…
            </div>
          ) : error ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          ) : refs.length === 0 ? (
            <div className="py-6 text-center text-xs text-muted-foreground">
              本轮未附带可展示的记忆片段。
            </div>
          ) : (
            refs.map((ref) => (
              <div
                key={ref.refId}
                className="rounded-lg border border-border/70 bg-muted/20 p-3 text-xs"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-medium text-foreground">
                      {ref.sourceType === "saved"
                        ? "已记住的偏好或决策"
                        : ref.taskTitle || "过往对话"}
                    </span>
                    <span>·</span>
                    <span className="truncate">{ref.scopeLabel}</span>
                    {ref.at > 0 && (
                      <>
                        <span>·</span>
                        <span className="shrink-0">{formatDate(ref.at)}</span>
                      </>
                    )}
                  </div>
                </div>
                {ref.available && ref.excerpt ? (
                  <p className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
                    {ref.excerpt}
                  </p>
                ) : (
                  <p className="mt-1.5 text-xs italic text-muted-foreground">
                    {ref.unavailableReason || "来源已不可用"}
                  </p>
                )}
                {ref.available && (
                  <div className="mt-2 flex items-center justify-end gap-2">
                    {ref.taskId && (
                      <Link
                        href={
                          ref.eventId
                            ? `/tasks/${ref.taskId}?focusEvent=${encodeURIComponent(ref.eventId)}`
                            : `/tasks/${ref.taskId}`
                        }
                        onClick={() => onOpenChange(false)}
                        className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      >
                        <ExternalLink className="size-3" />
                        查看原对话
                      </Link>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={forgettingId === ref.refId}
                      onClick={() => void handleStopReferencing(ref)}
                      className="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                    >
                      {forgettingId === ref.refId ? (
                        <Loader2 className="mr-1 size-3 animate-spin" />
                      ) : (
                        <Trash2 className="mr-1 size-3" />
                      )}
                      不再参考
                    </Button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
