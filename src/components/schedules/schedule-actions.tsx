"use client";

/**
 * 一条定时的操作按钮组（会话内定时条的弹层 / 定时任务管理页共用）。
 *
 * 按状态给不同的按钮——不给「做不了」的操作留灰按钮：
 * - 进行中：立即触发 · 暂停 · 取消
 * - 已暂停：立即触发 · 恢复 · 取消
 * - 已错过（一次性没触发成）：立即触发 · 删除记录
 * - 已完成 / 已取消：删除记录
 *
 * #08a 改良：
 * - 破坏性操作（取消 / 删除记录）改为稳定原位确认（确认按钮 + 小取消按钮，Esc 或点取消撤回），
 *   取消 3 秒倒计时自动收回的时间压力。
 * - 「立即触发」按记录类型给出明确结果文案（一次性送达后结束 vs 周期定时不改原节奏）。
 */

import { useEffect, useRef, useState } from "react";
import { Loader2, Pause, Play, Trash2, X, Zap } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { runScheduleAction, type ScheduleAction } from "@/lib/schedule-client";
import { availableScheduleActions, type ScheduleRecord } from "@/lib/schedule";

interface ButtonSpec {
  action: ScheduleAction;
  label: string;
  icon: typeof Zap;
  destructive?: boolean;
}

/** 保留导出以兼容历史引用；原位确认不再自动超时撤回 */
export const CONFIRM_WINDOW_MS = 3000;

/** 哪些状态出哪些按钮由 `availableScheduleActions`（纯函数、有单测）决定，这里只管长相 */
const SPECS: Record<ScheduleAction, ButtonSpec> = {
  fire: { action: "fire", label: "立即触发", icon: Zap },
  pause: { action: "pause", label: "暂停", icon: Pause },
  resume: { action: "resume", label: "恢复", icon: Play },
  cancel: { action: "cancel", label: "取消", icon: X, destructive: true },
  remove: { action: "remove", label: "删除记录", icon: Trash2, destructive: true },
};

const fireToastForRecord = (record: ScheduleRecord): string => {
  if (record.kind === "once") {
    return record.status === "missed"
      ? "已补发进会话（一次性定时送达后将结束）"
      : "已立即送进会话（一次性定时送达后将结束）";
  }
  return "已额外触发一次（原周期计划不变）";
};

export const ScheduleActions = ({
  record,
  onChanged,
}: {
  record: ScheduleRecord;
  /** 操作成功后调：父组件据此重新拉列表。返回 Promise 的话本组件会等它落定再放开按钮 */
  onChanged: () => void | Promise<void>;
}) => {
  const [busy, setBusy] = useState<ScheduleAction | null>(null);
  const busyRef = useRef(false);
  // 已进入原位确认态的破坏性操作（不设自动超时，Esc 或点「取消」退出）
  const [armed, setArmed] = useState<ScheduleAction | null>(null);

  useEffect(() => {
    if (!armed) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setArmed(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [armed]);

  const run = async (spec: ButtonSpec): Promise<void> => {
    if (busyRef.current || busy) return;
    if (spec.destructive && armed !== spec.action) {
      setArmed(spec.action);
      return;
    }
    busyRef.current = true;
    setArmed(null);
    setBusy(spec.action);
    try {
      try {
        const r = await runScheduleAction(record.taskId, record.id, spec.action);
        if (spec.action === "fire") {
          if (r.outcome === "delivered") toast.success(fireToastForRecord(record));
          else if (r.outcome === "retry") toast("会话这会儿接不了，空出来后会自动送达");
          else toast.error("没能送进会话，详情见会话里的提示");
        }
      } catch (err) {
        toast.error(`${spec.label}失败：${(err as Error).message}`);
      }
      try {
        await onChanged();
      } catch {
        /* ignore */
      }
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  return (
    <span className="flex shrink-0 items-center gap-0.5">
      {availableScheduleActions(record.status).map((name) => {
        const spec = SPECS[name];
        const Icon = spec.icon;
        const isArmed = armed === spec.action;
        const tooltipText =
          spec.action === "fire"
            ? record.kind === "once"
              ? "立即触发（送达后该一次性定时将结束）"
              : "立即额外触发一次（不影响原周期计划）"
            : isArmed
              ? `确认${spec.label}`
              : spec.label;
        return (
          <span key={spec.action} className="inline-flex items-center gap-0.5">
            <Tooltip content={tooltipText}>
              <Button
                variant="ghost"
                size={isArmed ? "sm" : "icon-sm"}
                className={
                  isArmed
                    ? "h-7 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                    : spec.destructive
                      ? "size-7 text-muted-foreground hover:text-destructive"
                      : "size-7 text-muted-foreground hover:text-foreground"
                }
                disabled={busy !== null}
                aria-label={
                  isArmed ? `确认${spec.label}：${record.title}` : `${spec.label}：${record.title}`
                }
                onClick={() => void run(spec)}
              >
                {isArmed ? (
                  `确认${spec.label}`
                ) : busy === spec.action ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Icon className="size-3.5" />
                )}
              </Button>
            </Tooltip>
            {isArmed && (
              <Tooltip content="取消操作">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-6 text-muted-foreground hover:text-foreground"
                  aria-label="取消确认"
                  onClick={() => setArmed(null)}
                >
                  <X className="size-3" />
                </Button>
              </Tooltip>
            )}
          </span>
        );
      })}
    </span>
  );
};
