"use client";

/**
 * TaskUtilityActions：任务级工具入口（需求群 / 任务文件夹）
 *
 * ghost 图标 + 文案形态，与「任务上下文 / MCP」（弹窗触发 chip）同排、
 * 中间用竖分隔线区分两类交互：需求群 / 任务文件夹是执行型按钮。
 *
 * 「打开任务文件夹」的逻辑抽成 {@link useOpenTaskFolder}，对话页头的文件夹图标（{@link TaskFolderIconButton}）共用——
 * 对话（chat）模式没有需求群 / 工作区这一排按钮，但 AI 存的浏览器截图 / PDF（`browser-saves`）、上传的附件都在这个目录里，
 * 用户要有地方点开它（评审 r54 P2-1）。
 */

import { useState } from "react";
import { FolderOpen, Loader2, Users } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { RequirementGroupDialog } from "@/components/tasks/requirement-group-dialog";
import { isLightweightDailyTask } from "@/lib/lightweight-task";
import type { Task } from "@/lib/types";

// 轻量 ghost 按钮（图标 + 文案，与弹窗触发 chip 视觉区分）
const BTN_CLS = "h-6 shrink-0 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground";

/**
 * 在系统文件管理器里打开任务数据目录（`task.taskDirPath`，server 在 hydrateTask 时算好，client 拼不出）。
 * `available` = 有路径可开；打开中再点不会重复发请求；失败弹 toast（不抛）。
 */
export const useOpenTaskFolder = (taskDirPath: string | undefined) => {
  const [opening, setOpening] = useState(false);
  const dirPath = taskDirPath?.trim() ?? "";

  const open = async () => {
    if (!dirPath || opening) return;
    setOpening(true);
    try {
      const res = await fetch("/api/system/open-path", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: dirPath }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(data?.error ?? `HTTP ${res.status}`);
      }
    } catch (err) {
      toast.error(
        `打开任务文件夹失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setOpening(false);
    }
  };

  return { opening, open, available: dirPath !== "" };
};

/** 对话页头的「任务文件夹」图标按钮（没有路径时不渲染） */
export const TaskFolderIconButton = ({ task }: { task: Pick<Task, "taskDirPath"> }) => {
  const { opening, open, available } = useOpenTaskFolder(task.taskDirPath);
  if (!available) return null;
  return (
    <Tooltip content="在文件管理器打开本对话的文件夹（AI 存的截图 / PDF、上传的附件都在里面）">
      <Button
        variant="ghost"
        size="icon-xs"
        className="shrink-0 text-muted-foreground hover:text-foreground"
        disabled={opening}
        aria-label="打开对话文件夹"
        onClick={() => void open()}
      >
        {opening ? <Loader2 className="animate-spin" /> : <FolderOpen />}
      </Button>
    </Tooltip>
  );
};

interface Props {
  task: Task;
  /** 群关联变更后把最新任务刷回页面 */
  onTaskUpdate?: (task: Task) => void;
}

export const TaskUtilityActions = ({ task, onTaskUpdate }: Props) => {
  const { opening: openingTaskDir, open: openTaskFolder, available: hasTaskDir } = useOpenTaskFolder(task.taskDirPath);
  const [groupDialogOpen, setGroupDialogOpen] = useState(false);
  // 日常任务（无飞书工作项）和需求任务一样能用需求群：关联只存在任务本地、不依赖工作项；
  // 只是没有工作项可读，建群时用任务标题当群名、只拉本人（弹窗里的文案按 hasStory 区分）
  const hasStory = !isLightweightDailyTask(task);

  return (
    <>
      <Tooltip content="需求群设置（自动创建 / 绑定已有群）">
        <Button
          variant="ghost"
          size="sm"
          className={BTN_CLS}
          onClick={() => setGroupDialogOpen(true)}
        >
          <Users className="size-3" />
          需求群
        </Button>
      </Tooltip>
      <RequirementGroupDialog
        open={groupDialogOpen}
        onOpenChange={setGroupDialogOpen}
        taskId={task.id}
        hasStory={hasStory}
        onTaskUpdate={onTaskUpdate ?? (() => {})}
        groupStreaming={task.feishuGroupStreaming}
      />
      {hasTaskDir && (
        <Tooltip content="在文件管理器打开任务文件夹">
          <Button
            variant="ghost"
            size="sm"
            className={BTN_CLS}
            disabled={openingTaskDir}
            onClick={() => void openTaskFolder()}
          >
            {openingTaskDir ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <FolderOpen className="size-3" />
            )}
            任务文件夹
          </Button>
        </Tooltip>
      )}
    </>
  );
};
