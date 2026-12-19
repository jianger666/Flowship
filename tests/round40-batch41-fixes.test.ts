/**
 * 第 40 轮（Batch 41）Mermaid 离屏渲染 IPC 链路边界修复回归测试：
 * - [P2-1] CDP capture 与 __flowshipMermaidClear 超时销毁隐藏窗口，后续排队请求在新窗口恢复
 * - [P2-2] cancel / exit 按 proc（reply）隔离正在运行中的任务，避免旧 proc 误取消新 proc 的同 id 任务
 * - [P3-1] client.render 对 Infinity timeoutMs 回退默认值，并对解码后超出 MAX_PNG_BYTES 的 PNG 报错
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CLEAR_STAGE_TIMEOUT_MS,
  RENDER_CALL_TIMEOUT_MS,
  createMermaidRenderer,
} from "../electron-app/mermaid-render.mjs";
import type { BridgeTransport } from "@/lib/server/browser/bridge";
import {
  DEFAULT_RENDER_TIMEOUT_MS,
  MAX_PNG_BYTES,
  MermaidRenderError,
  createMermaidRenderClient,
} from "@/lib/server/mermaid-render";

const BASE_URL = ["http:", "", "127.0.0.1:8876"].join("/");
const PNG = Buffer.from("PNG-OK");

interface MockProc extends EventEmitter {
  connected: boolean;
  sent: Array<Record<string, unknown>>;
  send: (msg: Record<string, unknown>, cb?: (err: Error | null) => void) => boolean;
}

const makeProc = (): MockProc => {
  const proc = Object.assign(new EventEmitter(), {
    connected: true,
    sent: [] as Array<Record<string, unknown>>,
    send: (msg: Record<string, unknown>, cb?: (err: Error | null) => void) => {
      proc.sent.push(msg);
      cb?.(null);
      return true;
    },
  });
  return proc;
};

interface TestHooks {
  render: (source: string) => unknown | Promise<unknown>;
  capture: (windowIndex: number, method: string) => Promise<Record<string, unknown>>;
  clear: (windowIndex: number) => Promise<unknown>;
}

const makeRendererEnv = () => {
  const hooks: TestHooks = {
    render: () => ({ ok: true, width: 200, height: 120 }),
    capture: async (_winIdx, method) =>
      method === "Page.captureScreenshot" ? { data: PNG.toString("base64") } : {},
    clear: async () => undefined,
  };

  const windows: FakeWin[] = [];

  class FakeWC extends EventEmitter {
    readonly winIndex: number;
    debugger: {
      attached: boolean;
      isAttached: () => boolean;
      attach: () => void;
      detach: () => void;
      sendCommand: (method: string) => Promise<Record<string, unknown>>;
    };
    setWindowOpenHandler = vi.fn();
    setAudioMuted = vi.fn();

    constructor(winIndex: number) {
      super();
      this.winIndex = winIndex;
      this.debugger = {
        attached: false,
        isAttached() {
          return this.attached;
        },
        attach() {
          this.attached = true;
        },
        detach() {
          this.attached = false;
        },
        sendCommand: (method: string) => hooks.capture(this.winIndex, method),
      };
    }

    executeJavaScript = async (code: string): Promise<unknown> => {
      if (code.includes("__flowshipMermaidReady")) return true;
      if (code.includes("__flowshipMermaidClear")) return hooks.clear(this.winIndex);
      const m = /__flowshipMermaidRender\((.*)\)$/s.exec(code);
      if (m) return hooks.render(JSON.parse(m[1]!) as string);
      return undefined;
    };
  }

  class FakeWin extends EventEmitter {
    readonly winIndex: number;
    webContents: FakeWC;
    destroyed = false;

    constructor() {
      super();
      this.winIndex = windows.length;
      this.webContents = new FakeWC(this.winIndex);
      windows.push(this);
    }

    loadURL(): Promise<void> {
      return Promise.resolve();
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    destroy(): void {
      this.destroyed = true;
      this.emit("closed");
    }
  }

  const session = {
    fromPartition: vi.fn(() => ({
      webRequest: { onBeforeRequest: vi.fn() },
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
    })),
  };

  const renderer = createMermaidRenderer({
    BrowserWindow: FakeWin as never,
    session: session as never,
    getBaseUrl: () => BASE_URL,
    log: () => {},
  });

  const attachProc = () => {
    const proc = makeProc();
    renderer.attachServerProc(proc);
    const request = (id: number, source = "graph TD; A-->B") =>
      proc.emit("message", { v: 1, kind: "mermaid-render-req", id, source });
    const cancel = (id: number) =>
      proc.emit("message", { v: 1, kind: "mermaid-render-cancel", id });
    const res = (id: number) =>
      proc.sent.find((m) => m.kind === "mermaid-render-res" && m.id === id);
    return { proc, request, cancel, res };
  };

  return { hooks, windows, renderer, attachProc };
};

const settle = async () => {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("Batch 41 [P2-1]：CDP 截图与清场调用超时兜底", () => {
  it("CDP capture 挂死超时后销毁旧窗口，后续排队请求在新窗口正常恢复", async () => {
    const env = makeRendererEnv();
    const { request, res } = env.attachProc();

    env.hooks.capture = async (winIdx, method) => {
      if (winIdx === 0 && method === "Page.captureScreenshot") {
        return new Promise(() => {}); // 模拟合成器挂死
      }
      return method === "Page.captureScreenshot" ? { data: PNG.toString("base64") } : {};
    };

    request(1, "first");
    request(2, "second");
    await settle();
    expect(res(1)).toBeUndefined();
    expect(env.windows).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(RENDER_CALL_TIMEOUT_MS + 1);
    await settle();

    expect(res(1)).toMatchObject({ ok: false, error: { code: "TIMEOUT" } });
    expect(env.windows[0]!.destroyed).toBe(true);
    expect(env.windows).toHaveLength(2);
    expect(res(2)).toMatchObject({ ok: true });
    expect(env.renderer._state()).toMatchObject({ running: false, queued: 0 });
  });

  it("finally 中 __flowshipMermaidClear 挂死时在短超时后销毁窗口，队列继续执行", async () => {
    const env = makeRendererEnv();
    const { request, res } = env.attachProc();

    env.hooks.clear = async (winIdx) => {
      if (winIdx === 0) return new Promise(() => {});
      return undefined;
    };

    request(1, "first");
    request(2, "second");
    await settle();
    // 第一个请求已完成截图但卡在 clear 阶段，此时还未回包
    expect(res(1)).toBeUndefined();

    await vi.advanceTimersByTimeAsync(CLEAR_STAGE_TIMEOUT_MS + 1);
    await settle();

    expect(env.windows[0]!.destroyed).toBe(true);
    expect(res(1)).toMatchObject({ ok: true });
    expect(env.windows).toHaveLength(2);
    expect(res(2)).toMatchObject({ ok: true });
    expect(env.renderer._state()).toMatchObject({ running: false, queued: 0 });
  });
});

describe("Batch 41 [P2-2]：多 proc 生命周期下 running 任务按 reply 隔离", () => {
  it("旧 proc 发来同 id 的 cancel 不会误取消新 proc 正在渲染的同 id 任务", async () => {
    const env = makeRendererEnv();
    const oldProc = env.attachProc();
    const newProc = env.attachProc();

    let releaseRender: (v: unknown) => void = () => {};
    env.hooks.render = () => new Promise((r) => (releaseRender = r));

    // 新 proc 启动 id=1 的渲染任务
    newProc.request(1, "graph TD; New-->Task");
    await settle();
    expect(env.renderer._state().running).toBe(true);

    // 旧 proc 迟到发送 cancel(id=1)，不应影响新 proc 的任务
    oldProc.cancel(1);
    await settle();

    releaseRender({ ok: true, width: 100, height: 80 });
    await settle();

    expect(newProc.res(1)).toMatchObject({ ok: true, width: 100, height: 80 });
    expect(oldProc.res(1)).toBeUndefined();
  });

  it("proc 退出时将其正在运行中的任务也标记为 cancelled，不继续截图也不回包", async () => {
    const env = makeRendererEnv();
    const p1 = env.attachProc();
    let captureCalled = false;

    let releaseRender: (v: unknown) => void = () => {};
    env.hooks.render = () => new Promise((r) => (releaseRender = r));
    env.hooks.capture = async (_winIdx, method) => {
      if (method === "Page.captureScreenshot") captureCalled = true;
      return method === "Page.captureScreenshot" ? { data: PNG.toString("base64") } : {};
    };

    p1.request(1, "graph TD; A-->B");
    await settle();
    expect(env.renderer._state().running).toBe(true);

    // 渲染期间该 proc 退出
    p1.proc.emit("exit", 1, null);
    releaseRender({ ok: true, width: 100, height: 80 });
    await settle();

    expect(captureCalled).toBe(false);
    expect(p1.res(1)).toBeUndefined();
  });
});

describe("Batch 41 [P3-1]：client.render 超时防御与解码后体积校验", () => {
  const makeMockTransport = () => {
    const listeners = new Set<(m: unknown) => void>();
    const sent: unknown[] = [];
    const transport: BridgeTransport = {
      send: (msg) => {
        sent.push(msg);
        return true;
      },
      onMessage: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      onDisconnect: () => () => {},
      isOpen: () => true,
    };
    const emit = (msg: unknown) => {
      for (const l of listeners) l(msg);
    };
    return { transport, sent, emit };
  };

  it("timeoutMs 为 Infinity 时回退到 DEFAULT_RENDER_TIMEOUT_MS，不会 1ms 立即超时", async () => {
    const { transport, emit } = makeMockTransport();
    const client = createMermaidRenderClient(transport);

    const p = client.render("graph TD; A-->B", { timeoutMs: Infinity });
    p.catch(() => {});

    // 先回 ack，排除 ackTimeoutMs 干扰
    emit({ v: 1, kind: "mermaid-render-ack", id: 1 });

    // 推进 1000ms（若退化成 1ms 此时早已超时），请求仍应保持挂起
    await vi.advanceTimersByTimeAsync(1_000);
    let settled = false;
    void p.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await settle();
    expect(settled).toBe(false);

    // 推进到 DEFAULT_RENDER_TIMEOUT_MS 后按默认超时拒绝
    await vi.advanceTimersByTimeAsync(DEFAULT_RENDER_TIMEOUT_MS);
    await expect(p).rejects.toMatchObject({ code: "TIMEOUT" });
    client.dispose();
  });

  it("解码后的 png.length === MAX_PNG_BYTES + 1 被拒绝为 MermaidRenderError('TOO_LARGE')", async () => {
    const { transport, emit } = makeMockTransport();
    const client = createMermaidRenderClient(transport);

    const p = client.render("graph TD; A-->B");
    p.catch(() => {});

    // 恰好 MAX_PNG_BYTES + 1 字节的 Buffer：base64 长度仍在 pre-check 放宽的 +8 容差以内，但解码后超限
    const oversized = Buffer.alloc(MAX_PNG_BYTES + 1, 0x41).toString("base64");
    emit({ v: 1, kind: "mermaid-render-ack", id: 1 });
    emit({ v: 1, kind: "mermaid-render-res", id: 1, ok: true, png: oversized, width: 100, height: 100 });

    await expect(p).rejects.toBeInstanceOf(MermaidRenderError);
    await expect(p).rejects.toMatchObject({ code: "TOO_LARGE" });
    client.dispose();
  });
});
