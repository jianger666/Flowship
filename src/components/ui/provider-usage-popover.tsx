"use client";

/**
 * 提供方账号用量弹出卡片（如 Antigravity 的每周限额 / 5 小时限额）
 *
 * 仅在 `supportsProviderUsage(providerId)` 为 true 时渲染，紧贴输入框底栏的「提供方 + 模型」右侧。
 * 视觉对标 Antigravity / Claude 风格的极简分组列表 + 环形剩余进度条，全中文展示。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Gauge, Loader2, RefreshCw } from "lucide-react";

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Tooltip } from "@/components/ui/tooltip";
import {
  formatResetCountdown,
  supportsProviderUsage,
  type ProviderUsageBucket,
  type ProviderUsageSnapshot,
} from "@/lib/provider-usage";
import { cn } from "@/lib/utils";

const CLIENT_CACHE_TTL_MS = 60_000;

interface Props {
  providerId: string;
  className?: string;
}

const UsageRing = ({ percent }: { percent: number | null }) => {
  const size = 16;
  const strokeWidth = 2;
  const r = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * r;
  const clamped =
    percent === null ? 0 : Math.max(0, Math.min(100, Math.round(percent)));
  const dashOffset = circumference * (1 - clamped / 100);
  const strokeClass =
    percent === null
      ? "stroke-muted-foreground/40"
      : clamped <= 15
        ? "stroke-rose-500"
        : clamped <= 40
          ? "stroke-amber-500"
          : "stroke-emerald-500";

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className="-rotate-90 shrink-0"
      aria-hidden="true"
    >
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        strokeWidth={strokeWidth}
        className="stroke-muted-foreground/20"
      />
      {percent !== null && clamped > 0 && (
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          className={cn("transition-all duration-300", strokeClass)}
        />
      )}
    </svg>
  );
};

const BucketRow = ({
  bucket,
  fetchedAt,
}: {
  bucket: ProviderUsageBucket;
  fetchedAt: number;
}) => {
  const countdown = formatResetCountdown(bucket, fetchedAt);
  const valueText =
    bucket.remainingPercent !== null
      ? `剩余 ${Math.round(bucket.remainingPercent)}%`
      : bucket.remainingAmount || (bucket.disabled ? "已停用" : "可用");

  return (
    <div className="flex items-start justify-between gap-3 py-1">
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs text-foreground/90">
          {bucket.label}
        </div>
        {countdown && (
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            {countdown}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
        <span className="text-xs tabular-nums text-foreground/85">
          {valueText}
        </span>
        <UsageRing percent={bucket.remainingPercent} />
      </div>
    </div>
  );
};

export const ProviderUsagePopover = ({ providerId, className }: Props) => {
  const [open, setOpen] = useState(false);
  const [usage, setUsage] = useState<ProviderUsageSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>("");
  const abortRef = useRef<AbortController | null>(null);
  const lastFetchedAtRef = useRef<number>(0);

  const loadUsage = useCallback(async (force = false) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError("");
    try {
      const url = force
        ? "/api/system/antigravity-cli/usage?refresh=1"
        : "/api/system/antigravity-cli/usage";
      const res = await fetch(url, { signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        usage?: ProviderUsageSnapshot;
        error?: string;
      } | null;
      if (ctrl.signal.aborted) return;
      if (!res.ok || !json?.ok || !json.usage) {
        setError(json?.error || `获取用量失败（HTTP ${res.status}）`);
        return;
      }
      setUsage(json.usage);
      lastFetchedAtRef.current = Date.now();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (ctrl.signal.aborted) return;
      setError(err instanceof Error ? err.message : "获取用量失败");
    } finally {
      if (!ctrl.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  if (!supportsProviderUsage(providerId)) return null;

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      const stale =
        !usage || Date.now() - lastFetchedAtRef.current > CLIENT_CACHE_TTL_MS;
      if (stale && !loading) {
        void loadUsage(false);
      }
    }
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <Tooltip content="查看当前账号额度用量">
        <PopoverTrigger
          type="button"
          className={cn(
            "inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            open && "bg-muted/80 text-foreground",
            className,
          )}
        >
          <Gauge className="h-3.5 w-3.5" />
          <span>用量</span>
        </PopoverTrigger>
      </Tooltip>

      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        className="w-72 p-3.5"
      >
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            用量
          </span>
          <button
            type="button"
            onClick={() => void loadUsage(true)}
            disabled={loading}
            title="刷新用量"
            aria-label="刷新用量"
            className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={cn("h-3 w-3", loading && "animate-spin")} />
          </button>
        </div>

        {loading && !usage ? (
          <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>正在获取账号额度…</span>
          </div>
        ) : error && !usage ? (
          <div className="space-y-2 py-1">
            <p className="text-xs leading-relaxed text-destructive">{error}</p>
            <button
              type="button"
              onClick={() => void loadUsage(true)}
              className="rounded-md bg-muted px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-muted/80"
            >
              重试
            </button>
          </div>
        ) : usage && usage.groups.length > 0 ? (
          <div className="space-y-3">
            {usage.groups.map((group) => (
              <div key={group.id} className="space-y-1">
                <div className="text-xs font-semibold text-foreground">
                  {group.label}
                </div>
                <div className="space-y-1">
                  {group.buckets.map((bucket) => (
                    <BucketRow
                      key={bucket.id}
                      bucket={bucket}
                      fetchedAt={usage.fetchedAt}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="py-2 text-xs text-muted-foreground">
            {usage?.note || "暂无可展示的额度数据"}
          </div>
        )}
        {error && usage && (
          <div className="mt-2 flex items-center justify-between gap-2 border-t pt-2">
            <p className="text-[11px] text-destructive">刷新失败：{error}</p>
            <button
              type="button"
              onClick={() => void loadUsage(true)}
              className="shrink-0 rounded-md bg-muted px-2 py-0.5 text-[11px] text-foreground transition-colors hover:bg-muted/80"
            >
              重试
            </button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
};
