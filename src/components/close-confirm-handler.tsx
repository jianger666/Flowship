"use client";

/**
 * 点 X 关闭的二次确认（2026-07-20 用户拍板、mac/win 同款；#08d 补退出影响清单）
 *
 * 主进程拦下 close 事件 → preload `__closeConfirm` 转进来 → 汇总当前在跑任务、
 * 后台子代理、待答提问、定时任务与飞书桥接影响 → 弹 app 内 destructive confirm
 * （红色「关闭」键，默认焦点在「取消」）→ 结果回传主进程决定是否真退出。
 * 非桌面端无通道时静默 no-op。
 */

import { useEffect, useRef } from "react";

import { useDialog } from "@/hooks/use-dialog";
import { useTaskList } from "@/hooks/use-task-list";
import { fetchAllSchedules } from "@/lib/schedule-client";

declare global {
  interface Window {
    /** Electron preload 暴露的关闭确认通道（仅桌面端有） */
    __closeConfirm?: {
      onRequest: (callback: (payload: { appName: string }) => void) => () => void;
      respond: (confirmed: boolean) => void;
    };
  }
}

export const CloseConfirmHandler = () => {
  const { confirm } = useDialog();
  const { tasks, loaded, loadError } = useTaskList();
  const tasksRef = useRef({ tasks, loaded, loadError });
  tasksRef.current = { tasks, loaded, loadError };
  const inFlightRef = useRef(false);

  useEffect(() => {
    const unsub = window.__closeConfirm?.onRequest((payload) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      void (async () => {
        let ok = false;
        try {
          const { tasks: curTasks, loaded: isLoaded, loadError: listErr } = tasksRef.current;
          // R22：归档会话仍可能在后台运行，退出影响统计不得过滤 archived
          const runningTasks = curTasks.filter((t) => t.runStatus === "running");
          const runningCount = runningTasks.length;
          const archivedRunningCount = runningTasks.filter((t) => t.archived).length;
          const subagentCount = curTasks.reduce(
            (sum, t) => sum + (t.backgroundSubagentCount ?? 0),
            0,
          );
          const pendingAskCount = curTasks.filter((t) => t.hasPendingAsk === true).length;

          let scheduleLine = "定时任务：状态未知（未能拉取）";
          try {
            const list = await Promise.race([
              fetchAllSchedules(),
              new Promise<never>((_, reject) =>
                window.setTimeout(() => reject(new Error("timeout")), 1500),
              ),
            ]);
            const liveCount = list.filter((s) => s.status === "active").length;
            scheduleLine =
              liveCount > 0
                ? `定时任务：${liveCount} 条待触发（退出期间到点将记为已错过）`
                : "定时任务：无待触发";
          } catch {
            // 保持「状态未知」兜底文案
          }

          const lines: string[] = [];
          if (!isLoaded || listErr) {
            lines.push("运行中任务：状态未知");
          } else {
            const parts: string[] = [];
            if (runningCount > 0) {
              parts.push(
                archivedRunningCount > 0
                  ? `${runningCount} 个执行中任务（含已归档 ${archivedRunningCount} 个）`
                  : `${runningCount} 个执行中任务`,
              );
            }
            if (subagentCount > 0) parts.push(`${subagentCount} 个后台子代理`);
            if (pendingAskCount > 0) parts.push(`${pendingAskCount} 组待答提问`);
            lines.push(
              parts.length > 0
                ? `正在运行：${parts.join("、")}将被中断`
                : "正在运行：无执行中任务",
            );
          }
          lines.push(scheduleLine);
          lines.push("飞书桥接：如已开启将一并停止");

          ok = await confirm({
            title: `确定关闭 ${payload?.appName ?? "Flowship"} 吗？`,
            description: lines.join("\n"),
            confirmLabel: "关闭",
            destructive: true,
            defaultFocus: "cancel",
          });
        } catch {
          ok = false;
        } finally {
          inFlightRef.current = false;
          window.__closeConfirm?.respond(ok);
        }
      })();
    });
    return () => unsub?.();
  }, [confirm]);

  return null;
};
