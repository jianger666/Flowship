"use client";

/**
 * 一条定时的展示行（会话内定时条的弹层 / 定时任务管理页共用，视觉只此一份）。
 *
 * #08b 升级：
 * - 点击标题可展开详情：完整指令正文、本机时区与精确下次时刻、
 *   四阶段状态条（已安排 → 等待送达 → 已送达 → 处理结果）及最近执行记录。
 */

import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

import { ScheduleActions } from "@/components/schedules/schedule-actions";
import { Badge } from "@/components/ui/badge";
import { Tooltip } from "@/components/ui/tooltip";
import {
  describeSchedulePlan,
  describeScheduleTiming,
  formatScheduleDateTime,
  SCHEDULE_STATUS_LABEL,
  type ScheduleHistoryOutcome,
  type ScheduleRecord,
  type ScheduleStatus,
} from "@/lib/schedule";
import { cn } from "@/lib/utils";

/** 状态点颜色：进行中 info（全站「运行中」同色）；已暂停 / 已结束中性；错过 warning（要用户注意） */
const DOT_CLASS: Record<ScheduleStatus, string> = {
  active: "bg-info",
  paused: "bg-muted-foreground/60",
  done: "bg-muted-foreground/60",
  cancelled: "bg-muted-foreground/60",
  missed: "bg-warning",
};

const OUTCOME_LABEL: Record<ScheduleHistoryOutcome, string> = {
  fired: "已送达",
  missed: "已错过",
  failed: "送达失败",
  skipped: "已合并/跳过",
};

const deriveStages = (record: ScheduleRecord): Array<{ label: string; done: boolean; active?: boolean }> => {
  const scheduled = true;
  const waiting = record.status === "active" && !record.pending;
  const delivering = Boolean(record.pending);
  const delivered = record.fireCount > 0;
  const settled =
    record.status === "done" || record.status === "cancelled" || record.status === "missed";
  return [
    { label: "已安排", done: scheduled },
    { label: "等待送达", done: delivered || settled || delivering, active: waiting || delivering },
    { label: "已送达", done: delivered },
    {
      label:
        record.status === "missed"
          ? "已错过"
          : record.status === "cancelled"
            ? "已取消"
            : record.status === "done"
              ? "已完成"
              : "处理中",
      done: settled,
      active: !settled && delivered,
    },
  ];
};

export const ScheduleRow = ({
  record,
  now,
  onChanged,
  footer,
  className,
}: {
  record: ScheduleRecord;
  now: number;
  onChanged: () => void | Promise<void>;
  /** 副标题下方的额外一行（管理页放所属会话） */
  footer?: ReactNode;
  className?: string;
}) => {
  const [expanded, setExpanded] = useState(false);
  const finished = record.status === "done" || record.status === "cancelled";
  const tz =
    typeof Intl !== "undefined"
      ? Intl.DateTimeFormat().resolvedOptions().timeZone
      : "本地时区";
  const stages = deriveStages(record);
  const recentHistory = [...record.history].reverse().slice(0, 5);

  return (
    <div className={cn("px-1.5 py-1.5 text-xs", className)}>
      <div className="flex items-start gap-2">
        <Tooltip content={SCHEDULE_STATUS_LABEL[record.status]}>
          <span
            role="img"
            className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", DOT_CLASS[record.status])}
            aria-label={SCHEDULE_STATUS_LABEL[record.status]}
          />
        </Tooltip>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1">
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              className="flex min-w-0 flex-1 items-center gap-1 text-left"
            >
              {expanded ? (
                <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
              )}
              <span
                className={cn(
                  "min-w-0 flex-1 truncate font-medium",
                  finished ? "text-muted-foreground" : "text-foreground",
                )}
              >
                {record.title}
              </span>
            </button>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 pl-4 text-[11px] text-muted-foreground">
            <span>{SCHEDULE_STATUS_LABEL[record.status]}</span>
            <span aria-hidden>·</span>
            <span>{describeSchedulePlan(record)}</span>
            <span aria-hidden>·</span>
            <span className="tabular-nums">{describeScheduleTiming(record, now)}</span>
          </div>
          {record.endNote && (record.status === "missed" || record.status === "cancelled") ? (
            <div className="mt-0.5 pl-4 text-[11px] text-muted-foreground">{record.endNote}</div>
          ) : null}
          {footer ? <div className="pl-4">{footer}</div> : null}
        </div>
        <ScheduleActions record={record} onChanged={onChanged} />
      </div>

      {expanded && (
        <div className="mt-2 ml-5 space-y-2 rounded-md border border-border/60 bg-muted/20 p-2.5 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            {stages.map((s, idx) => (
              <span key={s.label} className="inline-flex items-center gap-1">
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5 font-medium",
                    s.active
                      ? "bg-info/15 text-info"
                      : s.done
                        ? "bg-muted text-foreground"
                        : "text-muted-foreground",
                  )}
                >
                  {s.label}
                </span>
                {idx < stages.length - 1 && (
                  <span className="text-muted-foreground/50" aria-hidden>
                    →
                  </span>
                )}
              </span>
            ))}
          </div>

          <div className="space-y-1">
            <div className="font-medium text-muted-foreground">定时指令全文</div>
            <p className="whitespace-pre-wrap break-words rounded border border-border/50 bg-background px-2 py-1.5 text-foreground">
              {record.message}
            </p>
          </div>

          <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
            <span>时区：{tz}</span>
            {record.nextFireAt !== null && (
              <span className="tabular-nums">
                下次触发：{formatScheduleDateTime(record.nextFireAt)}
              </span>
            )}
            {record.lastFiredAt !== undefined && (
              <span className="tabular-nums">
                最近送达：{formatScheduleDateTime(record.lastFiredAt)}
              </span>
            )}
          </div>

          {recentHistory.length > 0 && (
            <div className="space-y-1">
              <div className="font-medium text-muted-foreground">最近执行记录</div>
              <div className="space-y-1">
                {recentHistory.map((h, idx) => (
                  <div
                    key={`${h.at}-${idx}`}
                    className="flex flex-wrap items-center gap-1.5 text-muted-foreground"
                  >
                    <span className="tabular-nums">{formatScheduleDateTime(h.at)}</span>
                    <Badge
                      variant={
                        h.outcome === "fired"
                          ? "secondary"
                          : h.outcome === "missed" || h.outcome === "failed"
                            ? "destructive"
                            : "outline"
                      }
                      size="xs"
                    >
                      {OUTCOME_LABEL[h.outcome]}
                    </Badge>
                    {h.manual && <span>（手动触发）</span>}
                    {h.note && <span className="text-foreground/80">{h.note}</span>}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
