/**
 * Next server ↔ Electron 主进程 电脑操作 IPC 桥（`computer-*` 独立协议）。
 *
 * 与内置浏览器共用 process.send / process.on("message")，
 * 但所有消息使用 `computer-` 前缀，互不干扰。
 */

import type { ComputerBridgeState } from "./types";

const PROTOCOL_VERSION = 1;
const DEFAULT_TIMEOUT_MS = 25_000;
const BRIDGE_KEY = "__flowshipComputerBridgeV1__";

export class ComputerError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ComputerError";
    this.code = code;
  }
}

/** 跨 Next.js server bundle 识别错误码（instrumentation 与 API route 可能加载不同一份 ComputerError 构造函数） */
export const getComputerErrorCode = (err: unknown): string => {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code.trim() !== "") return code;
  }
  return "INTERNAL_ERROR";
};

export interface ComputerBridgeEvent {
  name: string;
  taskId: string | null;
  data: Record<string, unknown>;
}

export interface ComputerTransport {
  isAvailable(): boolean;
  request<T = Record<string, unknown>>(
    op: string,
    args: Record<string, unknown>,
    ctx: { taskId: string; runId: string; timeoutMs?: number },
  ): Promise<T>;
  cancel(taskId: string): void;
}

interface BridgeHolder {
  initialized: boolean;
  ready: boolean;
  platform: string;
  helperAvailable: boolean;
  nextId: number;
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void; timer: NodeJS.Timeout }>;
  eventListeners: Set<(ev: ComputerBridgeEvent) => void>;
  testTransport: ComputerTransport | null;
}

const getHolder = (): BridgeHolder => {
  const g = globalThis as unknown as Record<string, BridgeHolder | undefined>;
  if (!g[BRIDGE_KEY]) {
    g[BRIDGE_KEY] = {
      initialized: false,
      ready: false,
      platform: process.platform,
      helperAvailable: false,
      nextId: 1,
      pending: new Map(),
      eventListeners: new Set(),
      testTransport: null,
    };
  }
  return g[BRIDGE_KEY]!;
};

const hasIpcChannel = (): boolean => typeof process.send === "function";

const emitEvent = (ev: ComputerBridgeEvent): void => {
  const h = getHolder();
  for (const cb of [...h.eventListeners]) {
    try {
      cb(ev);
    } catch {
      /* ignore */
    }
  }
};

export const initComputerBridge = (): void => {
  const h = getHolder();
  if (h.initialized) return;
  h.initialized = true;
  if (!hasIpcChannel()) return;

  process.on("message", (msg: unknown) => {
    if (!msg || typeof msg !== "object") return;
    const m = msg as Record<string, unknown>;
    if (typeof m.kind !== "string" || !m.kind.startsWith("computer-")) return;

    if (m.kind === "computer-hello-ack") {
      h.ready = true;
      if (typeof m.platform === "string") h.platform = m.platform;
      h.helperAvailable = m.helperAvailable === true;
      return;
    }

    if (m.kind === "computer-res" && typeof m.id === "number") {
      const p = h.pending.get(m.id);
      if (!p) return;
      clearTimeout(p.timer);
      h.pending.delete(m.id);
      if (m.ok === true) {
        p.resolve(m.result ?? {});
      } else {
        const err = (m.error ?? {}) as { code?: string; message?: string };
        p.reject(
          new ComputerError(
            typeof err.code === "string" ? err.code : "INTERNAL_ERROR",
            typeof err.message === "string" ? err.message : "电脑操作底层执行失败",
          ),
        );
      }
      return;
    }

    if (m.kind === "computer-evt" && typeof m.name === "string") {
      emitEvent({
        name: m.name,
        taskId: typeof m.taskId === "string" ? m.taskId : null,
        data: (m.data && typeof m.data === "object" ? m.data : {}) as Record<string, unknown>,
      });
    }
  });

  try {
    process.send?.({ v: PROTOCOL_VERSION, kind: "computer-hello" });
  } catch {
    /* ignore */
  }
};

export const isComputerBridgeAvailable = (): boolean => {
  const h = getHolder();
  if (h.testTransport) return h.testTransport.isAvailable();
  return hasIpcChannel();
};

export const onComputerBridgeEvent = (cb: (ev: ComputerBridgeEvent) => void): (() => void) => {
  const h = getHolder();
  h.eventListeners.add(cb);
  return () => {
    h.eventListeners.delete(cb);
  };
};

export const requestComputerMain = async <T = Record<string, unknown>>(
  op: string,
  args: Record<string, unknown>,
  ctx: { taskId: string; runId: string; timeoutMs?: number },
): Promise<T> => {
  const h = getHolder();
  if (h.testTransport) {
    return h.testTransport.request<T>(op, args, ctx);
  }
  initComputerBridge();
  if (!hasIpcChannel()) {
    throw new ComputerError(
      "COMPUTER_HELPER_UNAVAILABLE",
      "当前运行在无桌面壳环境，无法操作这台电脑（需在 Flowship 桌面应用中使用）",
    );
  }
  const id = h.nextId++;
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      h.pending.delete(id);
      reject(new ComputerError("INTERNAL_ERROR", `电脑操作请求 ${op} 超时（${timeoutMs}ms）`));
    }, timeoutMs);
    h.pending.set(id, {
      resolve: (v) => resolve(v as T),
      reject,
      timer,
    });
    try {
      process.send?.({
        v: PROTOCOL_VERSION,
        kind: "computer-req",
        id,
        taskId: ctx.taskId,
        runId: ctx.runId,
        op,
        args,
      });
    } catch (err) {
      clearTimeout(timer);
      h.pending.delete(id);
      reject(
        new ComputerError(
          "COMPUTER_HELPER_UNAVAILABLE",
          `发送电脑操作 IPC 失败：${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
  });
};

export const cancelComputerMain = (taskId: string): void => {
  const h = getHolder();
  if (h.testTransport) {
    h.testTransport.cancel(taskId);
    return;
  }
  if (!hasIpcChannel()) return;
  try {
    process.send?.({ v: PROTOCOL_VERSION, kind: "computer-cancel", taskId });
  } catch {
    /* ignore */
  }
};

export const getComputerBridgeState = async (): Promise<ComputerBridgeState> => {
  if (!isComputerBridgeAvailable()) {
    return {
      phase: "idle",
      screenLocked: false,
      taskId: null,
      runId: null,
      generation: 0,
      appName: "",
      stepLabel: "",
      reason: "非桌面壳环境",
      platform: process.platform,
      helperAvailable: false,
    };
  }
  try {
    return await requestComputerMain<ComputerBridgeState>("get_state", {}, { taskId: "", runId: "", timeoutMs: 5000 });
  } catch {
    return {
      phase: "idle",
      screenLocked: false,
      taskId: null,
      runId: null,
      generation: 0,
      appName: "",
      stepLabel: "",
      reason: "主进程桌面通道暂不可达",
      platform: process.platform,
      helperAvailable: false,
    };
  }
};

/** 测试注入自定义传输层 */
export const __setComputerBridgeTransportForTest = (transport: ComputerTransport | null): void => {
  getHolder().testTransport = transport;
};

/** 测试直接派发主进程事件 */
export const __emitComputerBridgeEventForTest = (ev: ComputerBridgeEvent): void => {
  emitEvent(ev);
};
