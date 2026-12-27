"use client";

/**
 * 定时任务管理页（/schedules、中性页）
 *
 * #08a 改良：
 * - 拆清「待处理」与具体状态（待触发 / 已暂停 / 已错过 / 已结束 / 全部），避免把已暂停和已错过都笼统叫「进行中」。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, ChevronRight, Loader2, Plus, RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { ScheduleRow } from "@/components/schedules/schedule-row";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ChoiceButton } from "@/components/ui/choice-button";
import { EmptyHint } from "@/components/ui/empty-hint";
import { Input } from "@/components/ui/input";
import { LoadingState } from "@/components/ui/loading-state";
import { fetchAllSchedules } from "@/lib/schedule-client";
import { isFinishedStatus, scheduleEmptyMessage, type ScheduleListItem } from "@/lib/schedule";
import { usePolling } from "@/hooks/use-polling";
import { useTaskList } from "@/hooks/use-task-list";

type FilterKey = "ongoing" | "active" | "paused" | "missed" | "finished" | "all";

const FILTERS: Array<{ key: FilterKey; label: string }> = [
  { key: "ongoing", label: "待处理" },
  { key: "active", label: "待触发" },
  { key: "paused", label: "已暂停" },
  { key: "missed", label: "已错过" },
  { key: "finished", label: "已结束" },
  { key: "all", label: "全部" },
];

/** 「待处理」= 待触发 + 已暂停 + 已错过 */
const isOngoing = (r: ScheduleListItem): boolean =>
  !isFinishedStatus(r.status) || r.status === "missed";

const POLL_MS = 15_000;

const SchedulesPage = () => {
  const router = useRouter();
  const { tasks } = useTaskList();
  const [items, setItems] = useState<ScheduleListItem[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterKey>("ongoing");
  const [now, setNow] = useState(() => Date.now());
  const loadSeqRef = useRef(0);
  // #08c 表单化新建定时计划 + 下 3 次触发时间预览
  const [createOpen, setCreateOpen] = useState(false);
  const [targetTaskId, setTargetTaskId] = useState("");
  const [titleInput, setTitleInput] = useState("");
  const [messageInput, setMessageInput] = useState("");
  const [scheduleKind, setScheduleKind] = useState<"once" | "interval">("once");
  const [delayMinutes, setDelayMinutes] = useState("30");
  const [everyMinutes, setEveryMinutes] = useState("60");
  const [creating, setCreating] = useState(false);

  const activeTasks = useMemo(
    () => tasks.filter((t) => !t.archived),
    [tasks],
  );
  const effectiveTaskId = targetTaskId || activeTasks[0]?.id || "";

  const previewTimes = useMemo(() => {
    const base = Date.now();
    const delay = Number(delayMinutes);
    const every = Number(everyMinutes);
    if (scheduleKind === "once") {
      if (!Number.isFinite(delay) || delay <= 0) return [];
      return [base + delay * 60_000];
    }
    if (!Number.isFinite(every) || every <= 0) return [];
    const first = base + every * 60_000;
    return [first, first + every * 60_000, first + every * 120_000];
  }, [scheduleKind, delayMinutes, everyMinutes]);

  const handleCreateSchedule = async () => {
    if (creating) return;
    if (!effectiveTaskId) {
      toast.error("请先选择一个活跃对话或任务");
      return;
    }
    if (!messageInput.trim()) {
      toast.error("请填写到点要发送给 AI 的指令");
      return;
    }
    setCreating(true);
    try {
      const payload:
        | { title?: string; message: string; delay_minutes: number }
        | { title?: string; message: string; every_minutes: number } =
        scheduleKind === "once"
          ? {
              title: titleInput.trim() || undefined,
              message: messageInput.trim(),
              delay_minutes: Number(delayMinutes),
            }
          : {
              title: titleInput.trim() || undefined,
              message: messageInput.trim(),
              every_minutes: Number(everyMinutes),
            };
      const res = await fetch(
        `/api/tasks/${encodeURIComponent(effectiveTaskId)}/schedules`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        deduped?: boolean;
      };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      toast.success(data.deduped ? "已有相同的生效定时，已保留原计划" : "已创建定时计划");
      setTitleInput("");
      setMessageInput("");
      setCreateOpen(false);
      await load({ manual: true });
    } catch (err) {
      toast.error(`创建定时失败：${(err as Error).message}`);
    } finally {
      setCreating(false);
    }
  };

  const load = useCallback(async (opts?: { manual?: boolean }): Promise<void> => {
    const seq = ++loadSeqRef.current;
    if (opts?.manual) setLoading(true);
    try {
      const list = await fetchAllSchedules();
      if (seq !== loadSeqRef.current) return;
      setItems(list);
      setLoadError(null);
      setNow(Date.now());
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setLoadError((err as Error).message || "未知错误");
      if (opts?.manual) toast.error(`加载失败：${(err as Error).message}`);
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  usePolling(load, {
    enabled: true,
    intervalMs: POLL_MS,
    immediate: true,
  });

  useEffect(() => {
    return () => {
      loadSeqRef.current += 1;
    };
  }, []);

  const counts = useMemo(() => {
    const list = items ?? [];
    const ongoing = list.filter(isOngoing).length;
    const active = list.filter((r) => r.status === "active").length;
    const paused = list.filter((r) => r.status === "paused").length;
    const missed = list.filter((r) => r.status === "missed").length;
    const finished = list.length - ongoing;
    return { ongoing, active, paused, missed, finished, all: list.length };
  }, [items]);

  const visible = useMemo(() => {
    const list = items ?? [];
    if (filter === "ongoing") return list.filter(isOngoing);
    if (filter === "active") return list.filter((r) => r.status === "active");
    if (filter === "paused") return list.filter((r) => r.status === "paused");
    if (filter === "missed") return list.filter((r) => r.status === "missed");
    if (filter === "finished") return list.filter((r) => !isOngoing(r));
    return list;
  }, [items, filter]);

  const emptyMessage = useMemo(() => {
    if (filter === "ongoing" || filter === "finished" || filter === "all") {
      return scheduleEmptyMessage(filter, counts);
    }
    if (filter === "active") return "当前没有待触发的定时";
    if (filter === "paused") return "当前没有已暂停的定时";
    return "当前没有已错过的定时";
  }, [filter, counts]);

  const handleBack = () => {
    if (window.history.length > 1) router.back();
    else router.push("/");
  };

  if (items === null && loadError === null) return <LoadingState variant="hero" />;
  if (items === null) {
    return (
      <div className="mx-auto max-w-5xl px-6 py-8">
        <Button variant="ghost" size="sm" className="-ml-2 mb-2 px-2" onClick={handleBack}>
          <ArrowLeft />
          返回
        </Button>
        <h1 className="text-lg font-semibold">定时任务</h1>
        <Card className="mt-4 gap-3 p-6">
          <p className="text-sm text-destructive">加载定时任务失败：{loadError}</p>
          <div>
            <Button variant="outline" size="sm" disabled={loading} onClick={() => void load({ manual: true })}>
              {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
              重试
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl px-6 py-8">
      <div className="mb-6">
        <Button variant="ghost" size="sm" className="-ml-2 mb-2 px-2" onClick={handleBack}>
          <ArrowLeft />
          返回
        </Button>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-lg font-semibold">定时任务</h1>
            <p className="mt-0.5 text-sm text-muted-foreground">
              AI 在对话 / 任务里设下的定时都在这里。应用未开或电脑睡眠时到点的不会自动补发，会标成「已错过」；
              点击任意一条可展开完整指令与执行记录。
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant={createOpen ? "secondary" : "outline"}
            onClick={() => setCreateOpen((v) => !v)}
          >
            <Plus className="size-3.5" />
            {createOpen ? "收起新建" : "新建定时计划"}
          </Button>
        </div>
        {createOpen && (
          <Card className="mt-3 gap-3 p-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">归属对话 / 任务</span>
                <select
                  value={effectiveTaskId}
                  onChange={(e) => setTargetTaskId(e.target.value)}
                  className="h-8 rounded-md border border-input bg-background px-2.5 text-xs outline-none focus-visible:border-ring"
                >
                  {activeTasks.length === 0 ? (
                    <option value="">暂无活跃会话，请先新建对话或任务</option>
                  ) : (
                    activeTasks.map((t) => (
                      <option key={t.id} value={t.id}>
                        [{t.mode === "chat" ? "对话" : "任务"}] {t.title || "（无标题）"}
                      </option>
                    ))
                  )}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-foreground">计划名称（可选）</span>
                <Input
                  value={titleInput}
                  onChange={(e) => setTitleInput(e.target.value)}
                  placeholder="例如：每日巡检构建状态"
                  className="h-8 text-xs"
                />
              </label>
            </div>
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">到点发送给 AI 的指令</span>
              <Input
                value={messageInput}
                onChange={(e) => setMessageInput(e.target.value)}
                placeholder="例如：帮我检查当前分支 CI 状态并汇报阻塞项"
                className="h-8 text-xs"
              />
            </label>
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <div className="flex items-center gap-1">
                <ChoiceButton
                  shape="tab"
                  selected={scheduleKind === "once"}
                  onClick={() => setScheduleKind("once")}
                >
                  一次性
                </ChoiceButton>
                <ChoiceButton
                  shape="tab"
                  selected={scheduleKind === "interval"}
                  onClick={() => setScheduleKind("interval")}
                >
                  周期重复
                </ChoiceButton>
              </div>
              {scheduleKind === "once" ? (
                <label className="flex items-center gap-1.5">
                  <span className="text-muted-foreground">延迟</span>
                  <Input
                    type="number"
                    min={1}
                    value={delayMinutes}
                    onChange={(e) => setDelayMinutes(e.target.value)}
                    className="h-7 w-20 text-xs"
                  />
                  <span className="text-muted-foreground">分钟后触发</span>
                </label>
              ) : (
                <label className="flex items-center gap-1.5">
                  <span className="text-muted-foreground">每隔</span>
                  <Input
                    type="number"
                    min={1}
                    value={everyMinutes}
                    onChange={(e) => setEveryMinutes(e.target.value)}
                    className="h-7 w-20 text-xs"
                  />
                  <span className="text-muted-foreground">分钟重复触发</span>
                </label>
              )}
              <Button
                type="button"
                size="sm"
                className="ml-auto h-7 text-xs"
                disabled={creating || !effectiveTaskId || !messageInput.trim()}
                onClick={() => void handleCreateSchedule()}
              >
                {creating ? <Loader2 className="size-3.5 animate-spin" /> : null}
                保存计划
              </Button>
            </div>
            {previewTimes.length > 0 && (
              <div className="text-[11px] text-muted-foreground">
                预计触发时间：
                {previewTimes
                  .map((ts) =>
                    new Date(ts).toLocaleString("zh-CN", {
                      month: "2-digit",
                      day: "2-digit",
                      hour: "2-digit",
                      minute: "2-digit",
                    }),
                  )
                  .join(" → ")}
              </div>
            )}
          </Card>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-1 border-b pb-2">
          {FILTERS.map((f) => (
            <ChoiceButton
              key={f.key}
              shape="tab"
              selected={filter === f.key}
              onClick={() => setFilter(f.key)}
            >
              {f.label}
              <span className="ml-1 text-xs opacity-70">{counts[f.key]}</span>
            </ChoiceButton>
          ))}
        </div>
      </div>

      <Card className="gap-0 overflow-hidden p-0">
        <div className="flex items-center gap-2 border-b px-4 py-2 text-xs text-muted-foreground">
          <span>
            共 {visible.length} 条
            {counts.missed > 0 ? ` · ${counts.missed} 条已错过，可点闪电图标补发` : ""}
            {loadError ? (
              <span className="ml-2 text-destructive">刷新失败（{loadError}），显示的是上次的数据</span>
            ) : null}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto h-7 px-2 text-xs text-muted-foreground"
            disabled={loading}
            onClick={() => void load({ manual: true })}
          >
            {loading ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <RefreshCw className="size-3.5" />
            )}
            刷新
          </Button>
        </div>
        {visible.length === 0 ? (
          <div className="px-4 py-8">
            <EmptyHint variant="dashed" size="sm" align="center">
              {emptyMessage}
            </EmptyHint>
          </div>
        ) : (
          <div className="divide-y px-2.5">
            {visible.map((r) => (
              <ScheduleRow
                key={`${r.taskId}/${r.id}`}
                record={r}
                now={now}
                onChanged={() => load()}
                className="py-2.5"
                footer={
                  <Link
                    href={`/tasks/${encodeURIComponent(r.taskId)}`}
                    className="mt-1 flex max-w-full cursor-pointer items-center gap-1.5 text-left text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    <Badge variant={r.taskMode === "chat" ? "outline" : "secondary"} size="xs">
                      {r.taskMode === "chat" ? "对话" : "任务"}
                    </Badge>
                    <span className="min-w-0 truncate">{r.taskTitle || "（无标题）"}</span>
                    {r.taskArchived ? (
                      <Badge variant="outline" size="xs">
                        已归档
                      </Badge>
                    ) : null}
                    <ChevronRight className="size-3 shrink-0" aria-hidden />
                  </Link>
                }
              />
            ))}
          </div>
        )}
      </Card>
    </div>
  );
};

export default SchedulesPage;
