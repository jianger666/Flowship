"use client";

import { RouteErrorFallback } from "@/components/ui/route-error-fallback";

const TaskDetailError = ({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) => (
  <RouteErrorFallback
    error={error}
    reset={reset}
    title="任务详情页渲染异常"
    description="当前任务视图渲染出错，后台执行与事件日志未受影响。你可以点击重试或返回工作台。"
  />
);

export default TaskDetailError;
