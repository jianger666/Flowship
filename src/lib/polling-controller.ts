export interface PollingVisibilitySource {
  getVisibilityState: () => DocumentVisibilityState;
  subscribe: (listener: () => void) => () => void;
}

export interface PollingControllerOptions {
  /** 轮询间隔（毫秒），必须大于 0 */
  intervalMs: number;
  /** 每次轮询执行的回调；若返回 Promise，会在本次完成前跳过重叠 tick */
  callback: () => void | Promise<void>;
  /** 页面切到后台（document.visibilityState === "hidden"）时暂停轮询，默认 true */
  pauseWhenHidden?: boolean;
  /** 启动时是否立即触发一次（仅在页面可见或未开启后台暂停时），默认 false */
  immediate?: boolean;
  /** 可选自定义可见性数据源，默认读取浏览器 document */
  visibilitySource?: PollingVisibilitySource;
  /** 可选错误回调，默认吞掉未捕获异常以免中断后续轮询 */
  onError?: (error: unknown) => void;
}

export interface PollingController {
  start: () => void;
  stop: () => void;
  dispose: () => void;
}

function getDefaultVisibilitySource(): PollingVisibilitySource | null {
  if (typeof document === "undefined") {
    return null;
  }
  return {
    getVisibilityState: () => document.visibilityState,
    subscribe: (listener) => {
      document.addEventListener("visibilitychange", listener);
      return () => {
        document.removeEventListener("visibilitychange", listener);
      };
    },
  };
}

/**
 * 纯逻辑轮询控制器：
 * - 页面不可见（visibilityState === "hidden"）时自动暂停定时器，切回可见时立即补刷一次并恢复定时；
 * - 内置 inFlight 防重入锁，避免慢请求导致并发堆积；
 * - dispose 后保证不再触发任何回调或定时器。
 */
export function createPollingController(
  options: PollingControllerOptions,
): PollingController {
  const {
    intervalMs,
    callback,
    pauseWhenHidden = true,
    immediate = false,
    onError,
  } = options;

  const visibilitySource =
    options.visibilitySource ?? getDefaultVisibilitySource();

  let timer: ReturnType<typeof setInterval> | null = null;
  let unsubscribeVisibility: (() => void) | null = null;
  let running = false;
  let disposed = false;
  let inFlight = false;
  let pausedForHidden = false;

  const isHidden = (): boolean =>
    pauseWhenHidden &&
    visibilitySource !== null &&
    visibilitySource.getVisibilityState() === "hidden";

  const clearTimer = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const invokeOnce = (): void => {
    if (disposed || !running || inFlight) {
      return;
    }
    inFlight = true;
    try {
      const result = callback();
      if (result && typeof (result as PromiseLike<void>).then === "function") {
        void Promise.resolve(result)
          .catch((err) => {
            onError?.(err);
          })
          .finally(() => {
            inFlight = false;
          });
      } else {
        inFlight = false;
      }
    } catch (err) {
      inFlight = false;
      onError?.(err);
    }
  };

  const armTimer = (): void => {
    clearTimer();
    if (disposed || !running || intervalMs <= 0) {
      return;
    }
    timer = setInterval(() => {
      if (isHidden()) {
        pausedForHidden = true;
        clearTimer();
        return;
      }
      invokeOnce();
    }, intervalMs);
  };

  const handleVisibilityChange = (): void => {
    if (disposed || !running) {
      return;
    }
    if (isHidden()) {
      pausedForHidden = true;
      clearTimer();
      return;
    }
    if (pausedForHidden) {
      pausedForHidden = false;
      invokeOnce();
      armTimer();
    } else if (timer === null) {
      armTimer();
    }
  };

  const start = (): void => {
    if (disposed || running) {
      return;
    }
    running = true;

    if (pauseWhenHidden && visibilitySource) {
      unsubscribeVisibility = visibilitySource.subscribe(handleVisibilityChange);
    }

    if (isHidden()) {
      pausedForHidden = true;
      return;
    }

    pausedForHidden = false;
    if (immediate) {
      invokeOnce();
    }
    armTimer();
  };

  const stop = (): void => {
    running = false;
    pausedForHidden = false;
    clearTimer();
    if (unsubscribeVisibility) {
      unsubscribeVisibility();
      unsubscribeVisibility = null;
    }
  };

  const dispose = (): void => {
    disposed = true;
    stop();
  };

  return { start, stop, dispose };
}
