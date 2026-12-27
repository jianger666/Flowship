"use client";

/**
 * 首页排期甘特 / 紧凑列表（V0.14.4 + Batch 2a #04a 增强）
 *
 * - 支持「甘特 / 列表」切换（窄窗默认列表，记住用户手选）与快捷过滤（全部 / 已有任务 / 未启动 + 关键词）
 * - 甘特视图：需求条 = 需求级排期跨度，点名称进入任务、点左端箭头展开子任务
 * - 列表视图：解决短排期条文字拥挤，每行清晰展示需求名、状态、任务状态、排期区间与可展开子任务
 */

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { CalendarRange, ChevronLeft, ChevronRight, List, Search } from "lucide-react";

import type { BoardItem } from "@/components/feishu/feishu-board";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ChoiceButton } from "@/components/ui/choice-button";
import { Input } from "@/components/ui/input";
import { LoadingState } from "@/components/ui/loading-state";
import { DateRangePicker, type DayRange } from "@/components/ui/date-range-picker";
import { Tooltip } from "@/components/ui/tooltip";
import { useTodayStart } from "@/hooks/use-today-start";
import { boardEmptyKind } from "@/lib/board-empty";
import { cn } from "@/lib/utils";

interface Props {
  items: BoardItem[];
  onOpen: (it: BoardItem) => void;
  /** 时间范围（受控、V0.14.1 提升到 FeishuBoard——接口按区间查、变化要重拉） */
  range: DayRange;
  onRangeChange: (r: DayRange) => void;
  /** 正在（重新）拉取：空看板此时不能下「没有排期」的结论（Q9-05） */
  refreshing?: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAY = ["日", "一", "二", "三", "四", "五", "六"];
const VIEW_MODE_KEY = "flowship:board-view-mode";

type ViewMode = "gantt" | "list";
type TaskFilter = "all" | "has_task" | "no_task";

const formatShortDate = (ts?: number): string => {
  if (!ts) return "—";
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
};

// 窗口内列区间（与窗口无交集返 null）
const toCols = (
  start: number | undefined,
  end: number | undefined,
  windowStart: number,
  span: number,
): { colStart: number; colEnd: number; clippedL: boolean; clippedR: boolean } | null => {
  const s = start ?? end;
  const e = end ?? start;
  if (!s || !e) return null;
  const windowEnd = windowStart + span * DAY_MS;
  if (e < windowStart || s >= windowEnd) return null;
  const rawStart = Math.floor((s - windowStart) / DAY_MS);
  const rawEnd = Math.floor((e - windowStart) / DAY_MS);
  return {
    colStart: Math.max(0, rawStart),
    colEnd: Math.min(span - 1, rawEnd),
    clippedL: rawStart < 0,
    clippedR: rawEnd > span - 1,
  };
};

export const BoardTimeline = ({ items, onOpen, range, onRangeChange, refreshing = false }: Props) => {
  // 展开的需求 id 集合（展开 = 下方插节点排期子行）
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [viewMode, setViewMode] = useState<ViewMode>("gantt");
  const [taskFilter, setTaskFilter] = useState<TaskFilter>("all");
  const [keyword, setKeyword] = useState("");

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(VIEW_MODE_KEY);
      if (saved === "gantt" || saved === "list") {
        setViewMode(saved);
        return;
      }
    } catch {
      /* ignore */
    }
    if (typeof window !== "undefined" && window.innerWidth < 900) {
      setViewMode("list");
    }
  }, []);

  const handleViewModeChange = (mode: ViewMode) => {
    setViewMode(mode);
    try {
      window.localStorage.setItem(VIEW_MODE_KEY, mode);
    } catch {
      /* ignore */
    }
  };

  const windowStart = range.from;
  // 窗口天数（含首尾）
  const span = Math.max(1, Math.round((range.to - range.from) / DAY_MS) + 1);

  // 今天 0 点：过零点自动更新
  const today0 = useTodayStart();
  const todayIdx = Math.floor((today0 - windowStart) / DAY_MS);
  const todayVisible = todayIdx >= 0 && todayIdx < span;

  const days = useMemo(
    () =>
      Array.from({ length: span }, (_, i) => {
        const d = new Date(windowStart + i * DAY_MS);
        return {
          date: d.getDate(),
          weekday: WEEKDAY[d.getDay()],
          isToday: i === todayIdx,
          isWeekend: d.getDay() === 0 || d.getDay() === 6,
          isMonthStart: d.getDate() === 1,
          month: d.getMonth() + 1,
        };
      }),
    [windowStart, span, todayIdx],
  );

  const filteredItems = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return items.filter((it) => {
      if (taskFilter === "has_task" && !it.task) return false;
      if (taskFilter === "no_task" && it.task) return false;
      if (q) {
        const hay = `${it.name} ${it.statusLabel ?? ""} ${it.projectName ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, taskFilter, keyword]);

  // 渲染行：需求主行 + （展开时）节点子行。gridRow 按顺序分配
  type RenderRow =
    | { kind: "item"; item: BoardItem; cols: NonNullable<ReturnType<typeof toCols>> }
    | {
        kind: "node";
        parentId: string;
        name: string;
        status?: string;
        isSub?: boolean;
        finished?: boolean;
        cols: NonNullable<ReturnType<typeof toCols>>;
      };

  const scheduledEntries = useMemo(
    () =>
      filteredItems
        .map((it) => ({ it, cols: toCols(it.scheduleStart, it.scheduleEnd, windowStart, span) }))
        .filter((x): x is { it: BoardItem; cols: NonNullable<ReturnType<typeof toCols>> } => x.cols !== null)
        .sort(
          (a, b) =>
            (a.it.scheduleStart ?? 0) - (b.it.scheduleStart ?? 0) ||
            (a.it.scheduleEnd ?? 0) - (b.it.scheduleEnd ?? 0),
        ),
    [filteredItems, windowStart, span],
  );

  const rows = useMemo<RenderRow[]>(() => {
    const out: RenderRow[] = [];
    for (const { it, cols } of scheduledEntries) {
      out.push({ kind: "item", item: it, cols });
      if (expanded.has(it.id)) {
        for (const n of it.nodes ?? []) {
          for (const s of n.subTasks ?? []) {
            const subCols = toCols(s.start, s.end, windowStart, span);
            if (!subCols) continue;
            out.push({
              kind: "node",
              parentId: it.id,
              name: s.name,
              status: n.name,
              isSub: true,
              finished: s.finished,
              cols: subCols,
            });
          }
        }
      }
    }
    return out;
  }, [scheduledEntries, windowStart, span, expanded]);

  const rowCount = Math.max(rows.length, 1);

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const BAR_CLS =
    "border border-muted-foreground/35 bg-muted-foreground/12 hover:bg-muted-foreground/20";

  const hasActiveFilter = taskFilter !== "all" || keyword.trim().length > 0;

  return (
    <div className="flex h-full flex-col gap-3">
      {/* 工具条：日期范围筛选 + 快捷过滤 + 甘特/列表切换 */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <DateRangePicker value={range} onChange={onRangeChange} />
        <Tooltip content="往前平移">
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={() => {
              const shift = Math.floor(span / 2) * DAY_MS;
              onRangeChange({ from: range.from - shift, to: range.to - shift });
            }}
            aria-label="往前平移"
          >
            <ChevronLeft />
          </Button>
        </Tooltip>
        <Tooltip content="往后平移">
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={() => {
              const shift = Math.floor(span / 2) * DAY_MS;
              onRangeChange({ from: range.from + shift, to: range.to + shift });
            }}
            aria-label="往后平移"
          >
            <ChevronRight />
          </Button>
        </Tooltip>

        <div className="mx-1 h-4 w-px bg-border/70" aria-hidden />

        <div className="flex items-center gap-1" role="group" aria-label="任务筛选">
          {(
            [
              ["all", "全部"],
              ["has_task", "已有任务"],
              ["no_task", "未启动"],
            ] as const
          ).map(([val, label]) => (
            <ChoiceButton
              key={val}
              shape="tab"
              selected={taskFilter === val}
              onClick={() => setTaskFilter(val)}
              className="h-7 px-2 text-xs"
            >
              {label}
            </ChoiceButton>
          ))}
        </div>

        <div className="relative ml-1 w-40 sm:w-48">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="筛选需求名…"
            aria-label="筛选需求名"
            className="h-7 pl-7 text-xs"
          />
        </div>

        <div className="ml-auto flex items-center gap-2">
          <span className="hidden text-xs text-muted-foreground lg:inline">
            {scheduledEntries.length} 项排期中 · 点名称进入任务 · 点箭头展开子任务
          </span>
          <div
            className="inline-flex items-center rounded-md border border-border/70 bg-muted/30 p-0.5"
            role="group"
            aria-label="排期视图切换"
          >
            <ChoiceButton
              shape="tab"
              selected={viewMode === "gantt"}
              onClick={() => handleViewModeChange("gantt")}
              className="inline-flex h-6 items-center gap-1 px-2 text-xs"
            >
              <CalendarRange className="size-3" />
              甘特
            </ChoiceButton>
            <ChoiceButton
              shape="tab"
              selected={viewMode === "list"}
              onClick={() => handleViewModeChange("list")}
              className="inline-flex h-6 items-center gap-1 px-2 text-xs"
            >
              <List className="size-3" />
              列表
            </ChoiceButton>
          </div>
        </div>
      </div>

      {viewMode === "list" ? (
        <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-border/60">
          {scheduledEntries.length === 0 &&
          boardEmptyKind({ rowCount: scheduledEntries.length, refreshing }) === "loading" ? (
            <div className="py-10 text-center">
              <LoadingState variant="inline" label="正在查询排期…" />
            </div>
          ) : scheduledEntries.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              {hasActiveFilter ? (
                <>
                  当前筛选条件下没有匹配排期——
                  <button
                    type="button"
                    onClick={() => {
                      setTaskFilter("all");
                      setKeyword("");
                    }}
                    className="text-primary underline-offset-2 hover:underline"
                  >
                    清除筛选
                  </button>
                </>
              ) : (
                <>
                  这个时间段没有排期——调整时间范围，或
                  <Link
                    href="/workitems/new"
                    className="text-primary underline-offset-2 hover:underline"
                  >
                    手动建任务
                  </Link>
                </>
              )}
            </div>
          ) : (
            <div className="divide-y divide-border/50">
              {scheduledEntries.map(({ it }) => {
                const isOpen = expanded.has(it.id);
                const subTasks = (it.nodes ?? []).flatMap((n) =>
                  (n.subTasks ?? []).map((s) => ({ ...s, nodeName: n.name })),
                );
                return (
                  <div key={it.id} className="bg-background">
                    <div className="flex items-center gap-2 px-3 py-2 hover:bg-muted/30">
                      {subTasks.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => toggleExpand(it.id)}
                          aria-label={isOpen ? "收起子任务" : "展开子任务"}
                          aria-expanded={isOpen}
                          className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                          <ChevronRight
                            className={cn("size-3.5 transition-transform", isOpen && "rotate-90")}
                          />
                        </button>
                      ) : (
                        <span className="w-4.5 shrink-0" aria-hidden />
                      )}
                      <button
                        type="button"
                        onClick={() => onOpen(it)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        <span className="min-w-0 truncate text-xs font-medium text-foreground">
                          {it.name}
                        </span>
                        {it.statusLabel && (
                          <Badge variant="outline" size="xs" className="shrink-0 font-normal">
                            {it.statusLabel}
                          </Badge>
                        )}
                      </button>
                      <Badge
                        variant={it.task ? "secondary" : "outline"}
                        size="xs"
                        className="shrink-0 font-normal"
                      >
                        {it.task ? "已有任务" : "未启动"}
                      </Badge>
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                        {formatShortDate(it.scheduleStart)}–{formatShortDate(it.scheduleEnd)}
                      </span>
                    </div>
                    {isOpen && subTasks.length > 0 && (
                      <div className="space-y-1 border-t border-border/40 bg-muted/15 py-1.5 pl-9 pr-3">
                        {subTasks.map((s, sIdx) => (
                          <div
                            key={`${it.id}-sub-${sIdx}`}
                            className={cn(
                              "flex items-center gap-2 text-[11px]",
                              s.finished && "opacity-60",
                            )}
                          >
                            <span className="min-w-0 flex-1 truncate text-foreground">
                              {s.name}
                              {s.finished ? " ✓" : ""}
                            </span>
                            <span className="shrink-0 text-muted-foreground">{s.nodeName}</span>
                            <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                              {formatShortDate(s.start)}–{formatShortDate(s.end)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        /* 甘特主体 */
        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border/60">
          <div
            className="relative grid min-w-full"
            style={{
              gridTemplateColumns: `repeat(${span}, minmax(56px, 1fr))`,
              minWidth: `${span * 56}px`,
            }}
          >
            {/* 日期头（sticky 顶部） */}
            {days.map((d, i) => (
              <div
                key={i}
                className={cn(
                  "sticky top-0 z-30 flex flex-col items-center gap-0.5 border-b border-border/60 bg-background py-1.5 text-[11px]",
                  d.isWeekend && "bg-muted/40",
                  d.isToday && "bg-primary/10",
                )}
                style={{ gridColumn: i + 1, gridRow: 1 }}
              >
                <span
                  className={cn(
                    "font-mono",
                    d.isToday ? "font-bold text-primary" : "text-muted-foreground",
                  )}
                >
                  {d.isMonthStart || i === 0 ? `${d.month}/${d.date}` : d.date}
                </span>
                <span className={cn("text-muted-foreground", d.isToday && "text-primary")}>
                  {d.isToday ? "今" : d.weekday}
                </span>
              </div>
            ))}

            {/* 周末底色 */}
            {days.map(
              (d, i) =>
                d.isWeekend && (
                  <div
                    key={`we-${i}`}
                    className="bg-muted/20"
                    style={{ gridColumn: i + 1, gridRow: `2 / ${rowCount + 2}` }}
                    aria-hidden
                  />
                ),
            )}

            {/* 行渲染 */}
            {rows.length === 0 && boardEmptyKind({ rowCount: rows.length, refreshing }) === "loading" ? (
              <div
                className="py-10 text-center"
                style={{ gridColumn: `1 / ${span + 1}`, gridRow: 2 }}
              >
                <LoadingState variant="inline" label="正在查询排期…" />
              </div>
            ) : rows.length === 0 ? (
              <div
                className="py-10 text-center text-xs text-muted-foreground"
                style={{ gridColumn: `1 / ${span + 1}`, gridRow: 2 }}
              >
                {hasActiveFilter ? (
                  <>
                    当前筛选条件下没有匹配排期——
                    <button
                      type="button"
                      onClick={() => {
                        setTaskFilter("all");
                        setKeyword("");
                      }}
                      className="text-primary underline-offset-2 hover:underline"
                    >
                      清除筛选
                    </button>
                  </>
                ) : (
                  <>
                    这个时间段没有排期——调整时间范围，或
                    <Link
                      href="/workitems/new"
                      className="text-primary underline-offset-2 hover:underline"
                    >
                      手动建任务
                    </Link>
                  </>
                )}
              </div>
            ) : (
              rows.map((row, idx) => {
                if (row.kind === "item") {
                  const { item: it, cols } = row;
                  const isOpen = expanded.has(it.id);
                  const hasNodes = (it.nodes ?? []).some(
                    (n) => (n.subTasks ?? []).length > 0,
                  );
                  const tip = `${it.name}${it.statusLabel ? ` · ${it.statusLabel}` : ""}${
                    it.projectName ? `（${it.projectName}）` : ""
                  }`;
                  return (
                    <Tooltip key={`i-${it.id}`} content={tip} delay={100} side="top">
                      <div
                        className={cn(
                          "group z-10 my-0.5 flex h-7 min-w-0 items-center gap-1 self-center rounded pl-1.5 pr-2 text-left transition-colors",
                          BAR_CLS,
                          cols.clippedL && "rounded-l-none",
                          cols.clippedR && "rounded-r-none",
                        )}
                        style={{
                          gridColumn: `${cols.colStart + 1} / ${cols.colEnd + 2}`,
                          gridRow: idx + 2,
                        }}
                      >
                        {hasNodes && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleExpand(it.id);
                            }}
                            aria-label={isOpen ? "收起子任务" : "展开子任务"}
                            aria-expanded={isOpen}
                            className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-background/50 hover:text-foreground"
                          >
                            <ChevronRight
                              className={cn("size-3 transition-transform", isOpen && "rotate-90")}
                            />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onOpen(it)}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        >
                          <span className="min-w-0 truncate text-xs">
                            <span className="font-medium">{it.name}</span>
                            {it.statusLabel && (
                              <span className="ml-1.5 text-[11px] text-muted-foreground">
                                {it.statusLabel}
                              </span>
                            )}
                          </span>
                        </button>
                      </div>
                    </Tooltip>
                  );
                }
                const cols = row.cols;
                const label = `${row.name}${row.finished ? " ✓" : ""}`;
                const tipLabel = row.status ? `${label}（${row.status}）` : label;
                return (
                  <Tooltip key={`n-${row.parentId}-${row.name}-${idx}`} content={tipLabel} delay={100} side="top">
                    <div
                      className={cn(
                        "z-10 my-px flex h-5 min-w-0 items-center gap-1 self-center overflow-hidden rounded pl-1.5 pr-2",
                        row.isSub
                          ? "border border-primary/35 bg-primary/14"
                          : "border border-muted-foreground/25 bg-muted-foreground/10",
                        row.finished && "opacity-55",
                      )}
                      style={{
                        gridColumn: `${cols.colStart + 1} / ${cols.colEnd + 2}`,
                        gridRow: idx + 2,
                      }}
                    >
                      <span
                        className={cn(
                          "min-w-0 truncate text-[11px]",
                          row.isSub ? "text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {label}
                      </span>
                    </div>
                  </Tooltip>
                );
              })
            )}

            {/* 今天竖线 */}
            {todayVisible && (
              <div
                className="pointer-events-none z-20 w-px justify-self-center bg-primary/70"
                style={{ gridColumn: todayIdx + 1, gridRow: `1 / ${rowCount + 2}` }}
                aria-hidden
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
};
