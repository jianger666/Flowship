"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import { resolveLoadingStart } from "@/lib/chat-pending-display";

/** boot 阶段行最小停留时长——快阶段也能被看见（挨个切换、不闪跳） */
const BOOT_STAGE_MIN_MS = 700;

/**
 * boot 进度「最小停留」缓冲：新阶段到达时若上一阶段停留不足 BOOT_STAGE_MIN_MS
 * 则排队按序补播；latest=null（agent 真活动到达）立即清空、不拖住真内容。
 */
export const useStagedBootDisplay = (
  latest: { id: string; text: string } | null,
): { id: string; text: string } | null => {
  const [shown, setShown] = useState<{ id: string; text: string } | null>(null);
  const queueRef = useRef<Array<{ id: string; text: string }>>([]);
  const shownAtRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shownRef = useRef<typeof shown>(null);
  shownRef.current = shown;
  const latestRef = useRef(latest);
  latestRef.current = latest;

  useEffect(() => {
    const cur = latestRef.current;
    if (cur === null) {
      queueRef.current = [];
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
      setShown(null);
      return;
    }
    if (shownRef.current?.id === cur.id) return;
    if (!queueRef.current.some((q) => q.id === cur.id)) {
      queueRef.current.push(cur);
    }
    const advance = () => {
      timerRef.current = null;
      const next = queueRef.current.shift();
      if (!next) return;
      shownAtRef.current = Date.now();
      setShown(next);
      timerRef.current = setTimeout(advance, BOOT_STAGE_MIN_MS);
    };
    if (!shownRef.current) {
      advance();
      return;
    }
    if (!timerRef.current) {
      const elapsed = Date.now() - shownAtRef.current;
      timerRef.current = setTimeout(
        advance,
        Math.max(0, BOOT_STAGE_MIN_MS - elapsed),
      );
    }
  }, [latest?.id]);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  return shown;
};

export const BootStageRow = ({ text }: { text: string }) => (
  <div className="flex items-center gap-2 py-0.5 text-xs text-muted-foreground">
    <Loader2 className="size-3.5 animate-spin text-info" />
    <span>{text}</span>
  </div>
);

/**
 * 发出消息后、AI 开口前的空窗进度（没有服务端分阶段信息时的兜底）。
 */
export const PendingRow = ({ since }: { since?: number }) => {
  const [t0] = useState(() => resolveLoadingStart(since, Date.now()));
  const [elapsed, setElapsed] = useState(() =>
    Math.max(0, Math.floor((Date.now() - t0) / 1000)),
  );
  useEffect(() => {
    const id = window.setInterval(
      () => setElapsed(Math.max(0, Math.floor((Date.now() - t0) / 1000))),
      500,
    );
    return () => window.clearInterval(id);
  }, [t0]);
  const phase = elapsed < 3 ? "准备环境…" : "等待模型响应…";
  return (
    <div className="flex items-center gap-2 py-0.5 text-xs text-muted-foreground">
      <Loader2 className="size-3.5 animate-spin text-info" />
      <span>
        {phase}
        {elapsed > 0 && (
          <span className="ml-1.5 tabular-nums">已等待 {elapsed}s</span>
        )}
      </span>
    </div>
  );
};

export interface StreamListContext {
  loadingEarlier: boolean;
  earlierFailed: boolean;
  onRetryEarlier: () => void;
}

/** 顶部「加载更早…」细行：分页请求飞行中显示；失败后换成可点的重试 */
export const EarlierLoadingHeader = ({ context }: { context?: StreamListContext }) => {
  if (context?.loadingEarlier) {
    return (
      <div className="flex items-center justify-center gap-2 py-2 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        加载更早…
      </div>
    );
  }
  if (context?.earlierFailed) {
    return (
      <div className="flex items-center justify-center py-2 text-xs">
        <button
          type="button"
          onClick={context.onRetryEarlier}
          className="rounded-md px-2 py-1 text-muted-foreground underline-offset-2 hover:bg-muted hover:text-foreground hover:underline"
        >
          加载更早失败，点击重试
        </button>
      </div>
    );
  }
  return null;
};
