"use client";

import { useState } from "react";
import { Brain, EyeOff, Lock } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

interface MemoryWindowToggleProps {
  taskId: string;
  isFeishuGroup?: boolean;
  memoryPrivate?: boolean;
  memoryExcluded?: boolean;
  memoryTemporary?: boolean;
  onUpdated?: (next: {
    memoryPrivate: boolean;
    memoryExcluded: boolean;
    memoryTemporary: boolean;
  }) => void;
}

type Mode = "normal" | "temporary" | "private";

export function MemoryWindowToggle({
  taskId,
  isFeishuGroup,
  memoryPrivate,
  memoryExcluded,
  memoryTemporary,
  onUpdated,
}: MemoryWindowToggleProps) {
  const [busy, setBusy] = useState(false);
  const currentMode: Mode = memoryPrivate
    ? "private"
    : memoryTemporary || memoryExcluded
      ? "temporary"
      : "normal";

  const cycleMode = async () => {
    const nextMode: Mode =
      currentMode === "normal"
        ? "temporary"
        : currentMode === "temporary"
          ? "private"
          : "normal";
    setBusy(true);
    try {
      const res = await fetch(
        `/api/memory/windows/${encodeURIComponent(taskId)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: nextMode }),
        },
      );
      const json = (await res.json()) as {
        ok?: boolean;
        memoryPrivate?: boolean;
        memoryExcluded?: boolean;
        memoryTemporary?: boolean;
        error?: string;
      };
      if (!res.ok || !json.ok) {
        throw new Error(json.error || "切换窗口记忆模式失败");
      }
      onUpdated?.({
        memoryPrivate: json.memoryPrivate === true,
        memoryExcluded: json.memoryExcluded === true,
        memoryTemporary: json.memoryTemporary === true,
      });
      toast.success(
        nextMode === "private"
          ? "已设为仅本机对话：允许本机使用记忆，禁止同步或外发到飞书群"
          : nextMode === "temporary"
            ? "已设为无记忆窗口：本窗口不读取也不写入全局记忆"
            : "已恢复正常记忆模式",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  if (isFeishuGroup) {
    return (
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled
        className="h-7 gap-1 px-2 text-xs text-muted-foreground"
        aria-label="群聊窗口已隔离全局记忆，不读取也不写入私人记忆"
      >
        <EyeOff className="h-3 w-3" />
        群聊已隔离
      </Button>
    );
  }

  return (
    <Button
      type="button"
      variant={currentMode === "normal" ? "ghost" : "secondary"}
      size="sm"
      disabled={busy}
      onClick={() => void cycleMode()}
      className="h-7 gap-1 px-2 text-xs text-muted-foreground"
      aria-label={
        currentMode === "private"
          ? "仅本机对话（允许本机使用记忆，禁止同步或外发到飞书群），点击切回正常"
          : currentMode === "temporary"
            ? "无记忆窗口（不参与全局记忆），点击切换为仅本机对话"
            : "记忆已启用，点击切换为无记忆/仅本机对话"
      }
    >
      {currentMode === "private" ? (
        <>
          <Lock className="h-3 w-3 text-warning" />
          仅本机
        </>
      ) : currentMode === "temporary" ? (
        <>
          <EyeOff className="h-3 w-3" />
          无记忆
        </>
      ) : (
        <>
          <Brain className="h-3 w-3" />
          记忆
        </>
      )}
    </Button>
  );
}
