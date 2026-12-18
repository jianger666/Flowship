"use client";

import { useEffect } from "react";
import Link from "next/link";
import { AlertTriangle, Home, RotateCcw } from "lucide-react";

import { Button, buttonVariants } from "@/components/ui/button";

interface RouteErrorFallbackProps {
  error: Error & { digest?: string };
  reset: () => void;
  title?: string;
  description?: string;
}

export const RouteErrorFallback = ({
  error,
  reset,
  title = "页面渲染出现异常",
  description = "刚刚的界面渲染发生了一个意外错误，你的本地任务数据未受影响。可以尝试重新加载当前视图或返回首页。",
}: RouteErrorFallbackProps) => {
  useEffect(() => {
    console.error("[RouteErrorFallback]", error);
  }, [error]);

  return (
    <div className="flex h-full min-h-[320px] w-full items-center justify-center p-6">
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 text-card-foreground shadow-sm">
        <div className="mb-3 flex items-center gap-2.5 text-destructive">
          <AlertTriangle className="h-5 w-5 shrink-0" />
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
        </div>
        <p className="text-sm leading-relaxed text-muted-foreground">
          {description}
        </p>
        {error?.message ? (
          <div className="mt-3 rounded-md bg-muted/60 px-3 py-2 font-mono text-xs text-muted-foreground break-words">
            {error.message}
          </div>
        ) : null}
        <div className="mt-5 flex items-center gap-2.5">
          <Button type="button" size="sm" onClick={() => reset()}>
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
            重试
          </Button>
          <Link href="/" className={buttonVariants({ size: "sm", variant: "outline" })}>
            <Home className="mr-1.5 h-3.5 w-3.5" />
            返回首页
          </Link>
        </div>
      </div>
    </div>
  );
};
