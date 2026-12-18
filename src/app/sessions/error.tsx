"use client";

import { RouteErrorFallback } from "@/components/ui/route-error-fallback";

const SessionsError = ({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) => (
  <RouteErrorFallback
    error={error}
    reset={reset}
    title="会话页渲染异常"
    description="渲染会话列表时发生异常，请点击重试或返回首页。"
  />
);

export default SessionsError;
