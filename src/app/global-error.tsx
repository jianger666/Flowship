"use client";

import "./globals.css";

import { useEffect } from "react";

const GlobalError = ({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) => {
  useEffect(() => {
    console.error("[GlobalError]", error);
  }, [error]);

  return (
    <html lang="zh-CN">
      <body className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground antialiased">
        <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 text-card-foreground shadow-sm">
          <h2 className="text-base font-semibold">应用遇到未预期错误</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            界面渲染异常，本地任务与配置数据安全无损。点击下方按钮重试或返回首页。
          </p>
          {error?.message ? (
            <div className="mt-3 rounded-md bg-muted/60 px-3 py-2 font-mono text-xs text-muted-foreground break-words">
              {error.message}
            </div>
          ) : null}
          <div className="mt-5 flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => reset()}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              重试
            </button>
            <button
              type="button"
              onClick={() => {
                window.location.href = "/";
              }}
              className="rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium text-foreground hover:bg-muted"
            >
              返回首页
            </button>
          </div>
        </div>
      </body>
    </html>
  );
};

export default GlobalError;
