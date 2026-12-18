"use client";

import { RouteErrorFallback } from "@/components/ui/route-error-fallback";

const SettingsError = ({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) => (
  <RouteErrorFallback
    error={error}
    reset={reset}
    title="设置页渲染异常"
    description="加载设置面板时出现意外错误，本地配置文件未被修改。请重试或返回首页。"
  />
);

export default SettingsError;
