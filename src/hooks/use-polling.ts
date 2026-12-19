"use client";

import { useEffect, useRef } from "react";
import { createPollingController } from "@/lib/polling-controller";

export interface UsePollingOptions {
  /** 是否启用轮询 */
  enabled: boolean;
  /** 轮询间隔（毫秒） */
  intervalMs: number;
  /** 页面切到后台时自动暂停，回前台立即补刷一次，默认 true */
  pauseWhenHidden?: boolean;
  /** 启用时是否立即触发一次，默认 false */
  immediate?: boolean;
}

/**
 * 统一的页面可见性感知轮询 Hook：
 * - 通过 callbackRef 保持回调引用最新，避免组件重渲染导致定时器频繁重建；
 * - 页面切后台自动暂停，切回前台自动补刷一次；
 * - 内置异步防重入锁，避免慢接口并发堆积。
 */
export function usePolling(
  callback: () => void | Promise<void>,
  options: UsePollingOptions,
): void {
  const { enabled, intervalMs, pauseWhenHidden = true, immediate = false } = options;
  const callbackRef = useRef(callback);
  callbackRef.current = callback;

  useEffect(() => {
    if (!enabled || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      return;
    }
    const controller = createPollingController({
      intervalMs,
      pauseWhenHidden,
      immediate,
      callback: () => callbackRef.current(),
    });
    controller.start();
    return () => {
      controller.dispose();
    };
  }, [enabled, intervalMs, pauseWhenHidden, immediate]);
}
