"use client";

/**
 * 跨模式「待我处理」抽屉 + 「自上次离开后」确定性交接摘要（#03a + #16c）
 *
 * - 聚合 chat 与 task 两种模式下所有未归档的待处理项：
 *   1) 未答提问（hasPendingAsk）
 *   2) 待审阅方案（lastActionStatus === "awaiting_ack"）
 *   3) 异常中断需处理（runStatus === "error"）
 *   4) 已错过定时（status === "missed"）
 * - 已读不清空，真正处理后才会从列表消失。
 * - 「自上次离开后」纯确定性聚合（零模型调用），按本地记录的离开时间戳汇总增量动态。
 * - 支持对单个任务切换通知静音（#15d）。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  Bell,
  BellOff,
  CheckCircle2,
  Clock,
  HelpCircle,
  Loader2,
  RefreshCw,
  Sparkles,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyHint } from "@/components/ui/empty-hint";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tooltip } from "@/components/ui/tooltip";
import { useTaskList } from "@/hooks/use-task-list";
import { fetchAllSchedules } from "@/lib/schedule-client";
import type { ScheduleListItem } from "@/lib/schedule";
import { ACTION_LABEL_SHORT } from "@/lib/task-display";
import {
  loadMutedNotifyTasks,
  MUTED_NOTIFY_EVENT,
  toggleMutedNotifyTask,
} from "@/lib/task-notify-plan";
import type { TaskSummary } from "@/lib/types";
import { cn } from "@/lib/utils";

const LAST_AWAY_KEY = "flowship:last-away-at";
const LAST_HANDOFF_ACK_KEY = "flowship:last-handoff-ack-at";
const AWAY_MIN_MS = 60_000;

const readStoredTs = (key: string): number => {
  if (typeof window === "undefined") return 0;
  try {
    const raw = window.localStorage.getItem(key);
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
};

const writeStoredTs = (key: string, ts: number): void => {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, String(ts));
  } catch {
    /* ignore */
  }
};

const formatRelativeShort = (ts: number, now: number): string => {
  const diff = Math.max(0, now - ts);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
};

export interface AttentionCounts {
  pendingAsk: number;
  awaitingAck: number;
  error: number;
  missedSchedules: number;
  total: number;
}

export const useAttentionSummary = () => {
  const { tasks } = useTaskList();
  const [missedSchedules, setMissedSchedules] = useState<ScheduleListItem[]>([]);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [loadingSchedules, setLoadingSchedules] = useState(false);

  const refreshSchedules = useCallback(async () => {
    setLoadingSchedules(true);
    try {
      const list = await fetchAllSchedules();
      setMissedSchedules(list.filter((s) => s.status === "missed"));
      setScheduleError(null);
    } catch (err) {
      setScheduleError(err instanceof Error ? err.message : "加载定时失败");
    } finally {
      setLoadingSchedules(false);
    }
  }, []);

  useEffect(() => {
    void refreshSchedules();
    const id = window.setInterval(() => void refreshSchedules(), 60_000);
    return () => window.clearInterval(id);
  }, [refreshSchedules]);

  const activeTasks = useMemo(
    () => tasks.filter((t) => !t.archived),
    [tasks],
  );

  const pendingAskTasks = useMemo(
    () => activeTasks.filter((t) => t.hasPendingAsk === true),
    [activeTasks],
  );
  const awaitingAckTasks = useMemo(
    () =>
      activeTasks.filter(
        (t) =>
          t.mode !== "chat" &&
          t.lastActionStatus === "awaiting_ack" &&
          !t.hasPendingAsk &&
          t.runStatus !== "error",
      ),
    [activeTasks],
  );
  const errorTasks = useMemo(
    () => activeTasks.filter((t) => t.runStatus === "error" && !t.hasPendingAsk),
    [activeTasks],
  );

  const counts: AttentionCounts = useMemo(
    () => ({
      pendingAsk: pendingAskTasks.length,
      awaitingAck: awaitingAckTasks.length,
      error: errorTasks.length,
      missedSchedules: missedSchedules.length,
      total:
        pendingAskTasks.length +
        awaitingAckTasks.length +
        errorTasks.length +
        missedSchedules.length,
    }),
    [pendingAskTasks.length, awaitingAckTasks.length, errorTasks.length, missedSchedules.length],
  );

  return {
    activeTasks,
    pendingAskTasks,
    awaitingAckTasks,
    errorTasks,
    missedSchedules,
    scheduleError,
    loadingSchedules,
    refreshSchedules,
    counts,
  };
};

export type AttentionSummary = ReturnType<typeof useAttentionSummary>;

interface AttentionDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  summary: AttentionSummary;
}

export const AttentionDrawer = ({
  open,
  onOpenChange,
  summary,
}: AttentionDrawerProps) => {
  const {
    activeTasks,
    pendingAskTasks,
    awaitingAckTasks,
    errorTasks,
    missedSchedules,
    scheduleError,
    loadingSchedules,
    refreshSchedules,
    counts,
  } = summary;

  const [mutedIds, setMutedIds] = useState<Set<string>>(() => new Set());
  const [sinceTs, setSinceTs] = useState<number>(0);
  const [now, setNow] = useState<number>(() => Date.now());

  // 同步静音列表
  useEffect(() => {
    const sync = () => setMutedIds(loadMutedNotifyTasks());
    sync();
    window.addEventListener(MUTED_NOTIFY_EVENT, sync);
    return () => window.removeEventListener(MUTED_NOTIFY_EVENT, sync);
  }, []);

  // 记录离开时间，用于「自上次离开后」确定性交接
  useEffect(() => {
    const ackAt = readStoredTs(LAST_HANDOFF_ACK_KEY);
    const awayAt = readStoredTs(LAST_AWAY_KEY);
    setSinceTs(Math.max(ackAt, awayAt));

    let hiddenAt = 0;
    const onVis = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        writeStoredTs(LAST_AWAY_KEY, hiddenAt);
      } else if (hiddenAt > 0) {
        const elapsed = Date.now() - hiddenAt;
        if (elapsed >= AWAY_MIN_MS) {
          setSinceTs(Math.max(readStoredTs(LAST_HANDOFF_ACK_KEY), hiddenAt));
        }
        hiddenAt = 0;
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    void refreshSchedules();
  }, [open, refreshSchedules]);

  // 「自上次离开后」确定性增量汇总（不调模型）
  const handoff = useMemo(() => {
    const baseline = sinceTs || now - 30 * 60_000;
    const running = activeTasks.filter(
      (t) => t.runStatus === "running" || (t.backgroundSubagentCount ?? 0) > 0,
    );
    const updatedSince = activeTasks
      .filter((t) => t.updatedAt > baseline)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 8);
    return { baseline, running, updatedSince };
  }, [activeTasks, sinceTs, now]);

  const handleToggleMute = (taskId: string) => {
    const next = toggleMutedNotifyTask(taskId);
    setMutedIds(next);
  };

  const handleAckHandoff = () => {
    const ts = Date.now();
    writeStoredTs(LAST_HANDOFF_ACK_KEY, ts);
    setSinceTs(ts);
  };

  const renderTaskRow = (
    task: TaskSummary,
    tag: { label: string; className: string },
  ) => {
    const muted = mutedIds.has(task.id);
    return (
      <div
        key={task.id}
        className="flex items-center gap-2 rounded-md border border-border/60 bg-background px-2.5 py-2 text-xs transition-colors hover:bg-muted/40"
      >
        <Link
          href={`/tasks/${encodeURIComponent(task.id)}`}
          onClick={() => onOpenChange(false)}
          className="min-w-0 flex-1"
        >
          <div className="flex items-center gap-1.5">
            <Badge
              variant={task.mode === "chat" ? "outline" : "secondary"}
              size="xs"
            >
              {task.mode === "chat" ? "对话" : "任务"}
            </Badge>
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              {task.title || "（无标题）"}
            </span>
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span className={cn("font-medium", tag.className)}>{tag.label}</span>
            <span aria-hidden>·</span>
            <span>{formatRelativeShort(task.updatedAt, now)}</span>
          </div>
        </Link>
        <Tooltip content={muted ? "取消此任务通知静音" : "静音此任务系统通知"}>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="shrink-0 text-muted-foreground hover:text-foreground"
            aria-label={muted ? "取消通知静音" : "静音通知"}
            onClick={() => handleToggleMute(task.id)}
          >
            {muted ? <BellOff className="size-3.5" /> : <Bell className="size-3.5" />}
          </Button>
        </Tooltip>
      </div>
    );
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange} disablePointerDismissal={false}>
      <SheetContent className="max-w-md">
        <SheetHeader>
          <div className="flex items-center justify-between gap-2">
            <SheetTitle>待我处理</SheetTitle>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={loadingSchedules}
              aria-label="刷新待办"
              onClick={() => void refreshSchedules()}
            >
              {loadingSchedules ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="size-3.5" />
              )}
            </Button>
          </div>
          <SheetDescription>
            跨对话与工作台聚合；已读不会清空，处理后自动移出
          </SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4 px-4 py-3">
          {counts.total === 0 ? (
            <EmptyHint variant="dashed" size="sm" align="center">
              当前没有需要你处理的提问、方案审阅、异常或错过定时
            </EmptyHint>
          ) : (
            <div className="space-y-3">
              {pendingAskTasks.length > 0 && (
                <section className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <HelpCircle className="size-3.5 text-warning" />
                    待回答提问（{pendingAskTasks.length}）
                  </div>
                  <div className="space-y-1.5">
                    {pendingAskTasks.map((t) =>
                      renderTaskRow(t, {
                        label: "AI 正在等你回答",
                        className: "text-warning",
                      }),
                    )}
                  </div>
                </section>
              )}

              {awaitingAckTasks.length > 0 && (
                <section className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <CheckCircle2 className="size-3.5 text-info" />
                    待审阅确认（{awaitingAckTasks.length}）
                  </div>
                  <div className="space-y-1.5">
                    {awaitingAckTasks.map((t) =>
                      renderTaskRow(t, {
                        label: `「${ACTION_LABEL_SHORT[t.lastActionType ?? ""] ?? t.lastActionType ?? "产物"}」待确认`,
                        className: "text-info",
                      }),
                    )}
                  </div>
                </section>
              )}

              {errorTasks.length > 0 && (
                <section className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <AlertTriangle className="size-3.5 text-destructive" />
                    异常中断（{errorTasks.length}）
                  </div>
                  <div className="space-y-1.5">
                    {errorTasks.map((t) =>
                      renderTaskRow(t, {
                        label: "执行异常，需查看处理",
                        className: "text-destructive",
                      }),
                    )}
                  </div>
                </section>
              )}

              {missedSchedules.length > 0 && (
                <section className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-medium text-foreground">
                    <span className="flex items-center gap-1.5">
                      <Clock className="size-3.5 text-warning" />
                      已错过定时（{missedSchedules.length}）
                    </span>
                    <Link
                      href="/schedules"
                      onClick={() => onOpenChange(false)}
                      className="text-[11px] font-normal text-info hover:underline"
                    >
                      去定时页处理
                    </Link>
                  </div>
                  <div className="space-y-1.5">
                    {missedSchedules.map((s) => (
                      <Link
                        key={`${s.taskId}/${s.id}`}
                        href="/schedules"
                        onClick={() => onOpenChange(false)}
                        className="block rounded-md border border-border/60 bg-background px-2.5 py-2 text-xs transition-colors hover:bg-muted/40"
                      >
                        <div className="truncate font-medium text-foreground">
                          {s.title}
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                          所属：{s.taskTitle || "（无标题）"}
                        </div>
                      </Link>
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}

          {scheduleError && (
            <div className="rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-[11px] text-destructive">
              定时状态读取失败：{scheduleError}
            </div>
          )}

          {/* 自上次离开后：纯确定性交接摘要（#16c） */}
          <section className="space-y-2 border-t pt-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Sparkles className="size-3.5 text-muted-foreground" />
                自上次离开后
              </div>
              {handoff.updatedSince.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11px] text-muted-foreground"
                  onClick={handleAckHandoff}
                >
                  标记已看
                </Button>
              )}
            </div>
            <div className="grid grid-cols-2 gap-1.5 text-[11px]">
              <div className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5">
                <div className="text-muted-foreground">进行中 / 后台子代理</div>
                <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                  {handoff.running.length}
                </div>
              </div>
              <div className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5">
                <div className="text-muted-foreground">
                  {sinceTs > 0
                    ? `${formatRelativeShort(sinceTs, now)}以来更新`
                    : "近 30 分钟更新"}
                </div>
                <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                  {handoff.updatedSince.length}
                </div>
              </div>
            </div>
            {handoff.updatedSince.length > 0 ? (
              <div className="space-y-1">
                {handoff.updatedSince.map((t) => (
                  <Link
                    key={t.id}
                    href={`/tasks/${encodeURIComponent(t.id)}`}
                    onClick={() => onOpenChange(false)}
                    className="flex items-center justify-between gap-2 rounded px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {t.title || "（无标题）"}
                    </span>
                    <span className="shrink-0 text-[11px] tabular-nums">
                      {formatRelativeShort(t.updatedAt, now)}
                    </span>
                  </Link>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                暂无新的后台更新。
              </p>
            )}
          </section>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
};
