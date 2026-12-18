import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPollingController,
  type PollingVisibilitySource,
} from "../src/lib/polling-controller";

function createMockVisibility(initial: DocumentVisibilityState = "visible") {
  let state: DocumentVisibilityState = initial;
  const listeners = new Set<() => void>();
  const source: PollingVisibilitySource = {
    getVisibilityState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    source,
    setState: (next: DocumentVisibilityState) => {
      state = next;
      for (const listener of listeners) {
        listener();
      }
    },
    listenerCount: () => listeners.size,
  };
}

describe("createPollingController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("按指定间隔触发轮询，dispose 后彻底停止并移除监听器", () => {
    const vis = createMockVisibility("visible");
    const cb = vi.fn();
    const ctrl = createPollingController({
      intervalMs: 2000,
      callback: cb,
      visibilitySource: vis.source,
    });

    ctrl.start();
    expect(vis.listenerCount()).toBe(1);
    expect(cb).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(6000);
    expect(cb).toHaveBeenCalledTimes(3);

    ctrl.dispose();
    expect(vis.listenerCount()).toBe(0);

    vi.advanceTimersByTime(6000);
    expect(cb).toHaveBeenCalledTimes(3);
  });

  it("immediate=true 时启动立即执行一次", () => {
    const vis = createMockVisibility("visible");
    const cb = vi.fn();
    const ctrl = createPollingController({
      intervalMs: 1000,
      callback: cb,
      immediate: true,
      visibilitySource: vis.source,
    });

    ctrl.start();
    expect(cb).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2000);
    expect(cb).toHaveBeenCalledTimes(3);

    ctrl.dispose();
  });

  it("页面切后台时暂停轮询，切回前台立即补刷一次并恢复定时", () => {
    const vis = createMockVisibility("visible");
    const cb = vi.fn();
    const ctrl = createPollingController({
      intervalMs: 2000,
      callback: cb,
      visibilitySource: vis.source,
    });

    ctrl.start();
    vi.advanceTimersByTime(2000);
    expect(cb).toHaveBeenCalledTimes(1);

    // 切后台：长时间不应再触发
    vis.setState("hidden");
    vi.advanceTimersByTime(10000);
    expect(cb).toHaveBeenCalledTimes(1);

    // 切回前台：立即补刷 1 次，之后继续按 2000ms 定时触发
    vis.setState("visible");
    expect(cb).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(4000);
    expect(cb).toHaveBeenCalledTimes(4);

    ctrl.dispose();
  });

  it("启动时页面已处于后台则等待切回前台再补刷", () => {
    const vis = createMockVisibility("hidden");
    const cb = vi.fn();
    const ctrl = createPollingController({
      intervalMs: 1500,
      callback: cb,
      immediate: true,
      visibilitySource: vis.source,
    });

    ctrl.start();
    expect(cb).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(6000);
    expect(cb).toHaveBeenCalledTimes(0);

    vis.setState("visible");
    expect(cb).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1500);
    expect(cb).toHaveBeenCalledTimes(2);

    ctrl.dispose();
  });

  it("异步回调未完成时跳过重叠 tick，完成后恢复", async () => {
    const vis = createMockVisibility("visible");
    const resolvers: Array<() => void> = [];
    const cb = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const ctrl = createPollingController({
      intervalMs: 1000,
      callback: cb,
      visibilitySource: vis.source,
    });

    ctrl.start();
    vi.advanceTimersByTime(1000);
    expect(cb).toHaveBeenCalledTimes(1);

    // 第一次仍未 resolve，后续多个 tick 均应跳过
    vi.advanceTimersByTime(3000);
    expect(cb).toHaveBeenCalledTimes(1);

    // 第一次完成后，下个 tick 恢复正常触发
    resolvers.shift()?.();
    await Promise.resolve();
    await Promise.resolve();

    vi.advanceTimersByTime(1000);
    expect(cb).toHaveBeenCalledTimes(2);

    ctrl.dispose();
  });

  it("回调抛错或 reject 时不会卡死后续轮询", async () => {
    const vis = createMockVisibility("visible");
    const onError = vi.fn();
    let count = 0;
    const cb = vi.fn(() => {
      count += 1;
      if (count === 1) {
        throw new Error("sync boom");
      }
      if (count === 2) {
        return Promise.reject(new Error("async boom"));
      }
    });

    const ctrl = createPollingController({
      intervalMs: 1000,
      callback: cb,
      onError,
      visibilitySource: vis.source,
    });

    ctrl.start();
    vi.advanceTimersByTime(1000);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1000);
    await Promise.resolve();
    await Promise.resolve();
    expect(cb).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(1000);
    expect(cb).toHaveBeenCalledTimes(3);

    ctrl.dispose();
  });
});
