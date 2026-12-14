"use client";

/**
 * 工具块 / 状态行上的「跳过等待」按钮（`wait` 工具运行中、或「答完保持连接」挂着时才画）。
 *
 * 叫醒这个任务里正在睡的 `wait`：模型收到 `[WAIT_SKIPPED]` 后继续往下做。**不是终止这一轮**——
 * run 的上下文和后续步骤都在，所以这里只调 `skipWait`（叫醒），不碰停止接口。
 *
 * 只此一份实现：工具块（task 形态没有状态行，块上按钮是唯一入口）、普通状态行、「会话保持中」保活栏
 * 都用它，文案 / 样式由调用处传——三处各写一份 `skipping` state + skipWait + toast 的话，
 * 改一处忘两处就会出现「有的地方点了不转圈 / 不报错」。
 */

import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { skipWait } from "@/lib/task-store";

export const SkipWaitButton = ({
  taskId,
  label = "跳过等待",
  variant = "outline",
  className,
}: {
  taskId: string;
  /** 按钮文案：普通等待是「跳过等待」，保活（答完保持连接）是「结束保持」 */
  label?: string;
  /** 外观（保活栏用 outline + 描边底色，普通状态行用 ghost 弱化） */
  variant?: "outline" | "ghost";
  /** 位置 / 强弱等附加样式（贴右、muted 文字色……由调用处决定） */
  className?: string;
}) => {
  const [skipping, setSkipping] = useState(false);
  return (
    <Button
      type="button"
      variant={variant}
      size="xs"
      className={className}
      disabled={skipping}
      onClick={async () => {
        // 点了就禁用、处理完恢复：别让人连点出一串请求。
        // 成功后不用提示——工具块 / 状态行靠事件流里 wait 的 tool_result 自己切走、按钮随之消失；
        // woken=0（刚好到点自己醒了）也不是错误，同样不提示
        setSkipping(true);
        try {
          await skipWait(taskId);
        } catch (err) {
          toast.error(`跳过等待失败：${(err as Error).message}`);
        } finally {
          setSkipping(false);
        }
      }}
    >
      {label}
    </Button>
  );
};
