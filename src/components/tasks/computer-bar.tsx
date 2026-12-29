"use client";

/**
 * 对话内「电脑操作」状态条。
 *
 * 与 Electron 桌面悬浮条共享同一套后端状态（/api/computer/control），
 * 确保用户在 Flowship 对话窗口内也能随时：
 * - 查看当前正在操作的应用与步骤
 * - 点击「我来操作」「交回 AI」「确认继续」「停止」
 */

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import type { ComputerUiState } from "@/lib/server/computer/types";

interface ComputerBarProps {
  taskId: string;
  inset?: boolean;
}

export const ComputerBar = ({ taskId, inset }: ComputerBarProps) => {
  const [state, setState] = useState<ComputerUiState | null>(null);
  const [busy, setBusy] = useState(false);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch(`/api/computer/control?taskId=${encodeURIComponent(taskId)}`, {
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = (await res.json()) as { ok?: boolean; state?: ComputerUiState };
      if (data.ok && data.state) {
        setState(data.state);
      }
    } catch {
      // 网络抖动时静默跳过，等待下一次轮询
    }
  }, [taskId]);

  const isOwner = state?.taskId === taskId;
  const phaseActive = Boolean(isOwner && state && state.phase !== "idle" && state.phase !== "stopped");
  const shouldPoll = Boolean(state?.enabled && phaseActive);

  useEffect(() => {
    if (typeof window.__computer?.onState !== "function") return;
    void fetchState();
    const unsub = window.__computer.onState((snap) => {
      if (snap && typeof snap === "object") {
        setState((prev) => ({
          enabled: prev?.enabled ?? true,
          needsReobserve: prev?.needsReobserve ?? false,
          ...(prev ?? {}),
          ...(snap as Partial<ComputerUiState>),
        } as ComputerUiState));
      }
      void fetchState();
    });
    return () => {
      unsub?.();
    };
  }, [fetchState]);

  useEffect(() => {
    if (!shouldPoll) return;
    const timer = setInterval(() => {
      void fetchState();
    }, 2000);
    return () => { clearInterval(timer); };
  }, [shouldPoll, fetchState]);

  const sendControl = async (payload: Record<string, unknown>) => {
    setBusy(true);
    try {
      const res = await fetch("/api/computer/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskId, ...payload }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string; state?: ComputerUiState };
      if (!res.ok || !data.ok) {
        toast.error(data.error || "操作失败");
        return;
      }
      if (data.state) {
        setState(data.state);
      } else {
        await fetchState();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!state || !phaseActive) return null;

  const containerCls = inset
    ? "mx-3 mb-2 rounded-xl border border-border/80 bg-card/95 px-3 py-2.5 text-xs shadow-sm"
    : "mb-2 rounded-xl border border-border/80 bg-card/95 px-3 py-2.5 text-xs shadow-sm";

  return (
    <div className={containerCls} role="region" aria-label="电脑操作状态">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={
              state.phase === "running"
                ? "size-2 shrink-0 rounded-full bg-success animate-pulse motion-reduce:animate-none"
                : "size-2 shrink-0 rounded-full bg-warning"
            }
          />
          <span className="truncate font-medium text-foreground">
            {state.phase === "running" &&
              `正在操作 ${state.appName || "桌面"}${state.stepLabel ? ` · ${state.stepLabel}` : ""}`}
            {state.phase === "paused_by_user" && "已由你接管电脑操作"}
            {state.phase === "paused_screen_locked" && "屏幕已锁定，电脑操作已暂停"}
            {state.phase === "awaiting_unlock_confirm" && "屏幕已解锁，等待你确认后继续"}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {state.phase === "running" && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={busy}
              onClick={() => void sendControl({ type: "takeover" })}
            >
              我来操作
            </Button>
          )}
          {state.phase === "paused_by_user" && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={busy}
              onClick={() => void sendControl({ type: "handback" })}
            >
              交回 AI
            </Button>
          )}
          {state.phase === "awaiting_unlock_confirm" && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={busy}
              onClick={() => void sendControl({ type: "resume_unlock" })}
            >
              确认继续
            </Button>
          )}
          <Button
            type="button"
            variant="destructive"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={busy}
            onClick={() => void sendControl({ type: "stop" })}
          >
            停止
          </Button>
        </div>
      </div>
    </div>
  );
};
