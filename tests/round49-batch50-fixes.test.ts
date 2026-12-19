/**
 * 第 49 轮审计回归测试（Batch 50 · 网络详情、提示队列与调试器 Hub）：
 *  - [P1-1] debugger-hub.mjs：acquire/release 串行化防止 disable/enable 乱序、enabling 期间 dispose 不静默 resolve、主会话 enable 失败回滚已启用 OOPIF 子会话
 *  - [P2-1] debugger-hub.mjs：Debugger.resumed 按 sessionId 匹配，OOPIF 子会话恢复不误清主帧 paused
 *  - [P2-2] net-detail.mjs：assembleNetworkDetail 对 requestBody / responseBody 先脱敏再截断（含跨 20KB 边界凭据）
 *  - [P3-1] prompts.mjs：onChange 抛错隔离（request 不 reject，dispose/cancelWhere 完整结算）+ answer 剥离内部状态键
 */
import { describe, expect, it, vi } from "vitest";

import { createDebuggerHub } from "../electron-app/browser/debugger-hub.mjs";
import { NET_BODY_MAX, assembleNetworkDetail } from "../electron-app/browser/net-detail.mjs";
import { createPromptHub } from "../electron-app/browser/prompts.mjs";

const makeDeferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const makeFakeTab = (opts?: {
  sessionIds?: Array<string | null>;
  sendImpl?: (method: string, params: unknown, sessionId: string | null) => Promise<unknown>;
}) => {
  const cdpListeners = new Set<(method: string, params: unknown, sessionId: string | null) => void>();
  const hooks = new Set<(sessionId: string) => Promise<void> | void>();
  const calls: Array<{ method: string; sessionId: string | null }> = [];
  const sessionIds = opts?.sessionIds ?? [null];

  const tab = {
    cdpSessionIds: () => [...sessionIds],
    onCdpEvent: (fn: (method: string, params: unknown, sessionId: string | null) => void) => {
      cdpListeners.add(fn);
      return () => cdpListeners.delete(fn);
    },
    addSessionHook: (fn: (sessionId: string) => Promise<void> | void) => {
      hooks.add(fn);
      return () => hooks.delete(fn);
    },
    send: async (method: string, params: unknown, sessionId: string | null = null) => {
      calls.push({ method, sessionId });
      if (opts?.sendImpl) return opts.sendImpl(method, params, sessionId);
      return {};
    },
  };

  const emitCdp = (method: string, params: unknown, sessionId: string | null = null) => {
    for (const fn of [...cdpListeners]) fn(method, params, sessionId);
  };

  return { tab, calls, emitCdp };
};

describe("Round 49 (Batch 50) · P1-1 debugger-hub acquire/release 竞态、dispose 漏检与 OOPIF 回滚", () => {
  it("release 正在执行 Debugger.disable 时，并发 acquire 必须等待 disable 完成后再发 Debugger.enable", async () => {
    const disableGate = makeDeferred();
    const events: string[] = [];
    const { tab } = makeFakeTab({
      sendImpl: async (method, _params, sid) => {
        events.push(`start:${method}:${sid ?? "main"}`);
        if (method === "Debugger.disable") {
          await disableGate.promise;
        }
        events.push(`done:${method}:${sid ?? "main"}`);
        return {};
      },
    });
    const hub = createDebuggerHub(tab);

    await hub.acquire("owner-1");
    const releasePromise = hub.release("owner-1");
    // 此时 Debugger.disable 已发出但尚未完成
    const acquirePromise = hub.acquire("owner-2");
    await Promise.resolve();
    expect(events).toEqual(["start:Debugger.enable:main", "done:Debugger.enable:main", "start:Debugger.disable:main"]);

    disableGate.resolve();
    await Promise.all([releasePromise, acquirePromise]);

    expect(events).toEqual([
      "start:Debugger.enable:main",
      "done:Debugger.enable:main",
      "start:Debugger.disable:main",
      "done:Debugger.disable:main",
      "start:Debugger.enable:main",
      "done:Debugger.enable:main",
    ]);
    expect(hub.ownerCount()).toBe(1);
  });

  it("acquire 正在执行 Debugger.enable 期间若触发 dispose()，acquire 必须抛错而不是静默成功", async () => {
    const enableGate = makeDeferred();
    const { tab } = makeFakeTab({
      sendImpl: async (method) => {
        if (method === "Debugger.enable") await enableGate.promise;
        return {};
      },
    });
    const hub = createDebuggerHub(tab);

    const acquirePromise = hub.acquire("owner-1");
    await Promise.resolve();
    hub.dispose();
    enableGate.resolve();

    await expect(acquirePromise).rejects.toThrow("debugger hub 已销毁");
    expect(hub.ownerCount()).toBe(0);
  });

  it("acquire 等待在途 disable 期间若触发 dispose()，不得再发 Debugger.enable 且必须抛错", async () => {
    const disableGate = makeDeferred();
    const { tab, calls } = makeFakeTab({
      sendImpl: async (method) => {
        if (method === "Debugger.disable") await disableGate.promise;
        return {};
      },
    });
    const hub = createDebuggerHub(tab);

    await hub.acquire("owner-1");
    const releasePromise = hub.release("owner-1");
    const acquirePromise = hub.acquire("owner-2");
    await Promise.resolve();
    hub.dispose();
    disableGate.resolve();

    await releasePromise;
    await expect(acquirePromise).rejects.toThrow("debugger hub 已销毁");
    expect(calls.filter((c) => c.method === "Debugger.enable")).toHaveLength(1);
    expect(hub.ownerCount()).toBe(0);
  });

  it("主会话 Debugger.enable 失败时，补偿关闭已成功启用的 OOPIF 子会话（不重复关闭失败的子会话）", async () => {
    const { tab, calls } = makeFakeTab({
      sessionIds: [null, "oopif-ok", "oopif-fail"],
      sendImpl: async (method, _params, sid) => {
        if (method === "Debugger.enable" && (sid === null || sid === "oopif-fail")) {
          throw new Error("attach failed");
        }
        return {};
      },
    });
    const hub = createDebuggerHub(tab);

    await expect(hub.acquire("owner-1")).rejects.toThrow("Debugger.enable 失败");
    expect(hub.ownerCount()).toBe(0);
    expect(calls.filter((c) => c.method === "Debugger.disable")).toEqual([{ method: "Debugger.disable", sessionId: "oopif-ok" }]);
  });
});

describe("Round 49 (Batch 50) · P2-1 debugger-hub Debugger.resumed 按 sessionId 匹配", () => {
  it("OOPIF 子会话发出 Debugger.resumed 不应清空主会话的 paused 状态；仅匹配 sessionId 时清空", async () => {
    const { tab, emitCdp } = makeFakeTab({ sessionIds: [null, "child-1"] });
    const hub = createDebuggerHub(tab);
    await hub.acquire("debug");

    emitCdp("Debugger.paused", { reason: "breakpoint", callFrames: [{ functionName: "mainFn" }] }, null);
    expect(hub.getPaused()?.sessionId).toBe(null);

    // 子会话恢复不应清空主会话暂停态
    emitCdp("Debugger.resumed", {}, "child-1");
    expect(hub.getPaused()?.sessionId).toBe(null);

    // 主会话恢复才清空
    emitCdp("Debugger.resumed", {}, null);
    expect(hub.getPaused()).toBeNull();
  });
});

describe("Round 49 (Batch 50) · P2-2 net-detail 请求体与响应体先脱敏再截断", () => {
  it("跨 20,000 字符截断边界的凭据在 requestBody 与 responseBody 中均先脱敏再截断，不泄半截 token", () => {
    const secretToken = "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD";
    // 让 token 横跨 NET_BODY_MAX 边界（前 15 字符在边界内，剩余在边界外），尾部保持超长以触发截断标记
    const pad = "a".repeat(NET_BODY_MAX - 15);
    const bodyWithBoundaryToken = `${pad}${secretToken} ${"x".repeat(200)}`;
    const apiUrl = ["https:", "", "api.example.test", "v1", "items"].join("/");

    const result = assembleNetworkDetail({
      entry: { id: "r1", method: "POST", url: apiUrl, status: 200, type: "Fetch" },
      detail: { mimeType: "application/json", requestHeaders: {}, responseHeaders: {} },
      includeBody: true,
      requestPostData: bodyWithBoundaryToken,
      response: { ok: true, body: bodyWithBoundaryToken, base64Encoded: false },
    });

    expect(result.bodyTruncated).toBe(true);
    expect(result.requestBody).not.toContain("ghp_1234567890");
    expect(result.responseBody).not.toContain("ghp_1234567890");
    expect(result.requestBody).toContain("[已隐藏]");
    expect(result.responseBody).toContain("[已隐藏]");
    expect(result.requestBody.length).toBeLessThanOrEqual(NET_BODY_MAX);
    expect(result.responseBody.length).toBeLessThanOrEqual(NET_BODY_MAX);
  });
});

describe("Round 49 (Batch 50) · P3-1 prompts onChange 异常隔离与内部状态键剥离", () => {
  it("onChange 抛错时 request() 不 reject，且 dispose() / cancelWhere() 能完整结算所有挂起项", async () => {
    const log = vi.fn();
    let shouldThrow = true;
    const hub = createPromptHub({
      onChange: () => {
        if (shouldThrow) throw new Error("UI bridge broken");
      },
      log,
    });

    const p1 = hub.request({ kind: "auth", tabId: "t1", host: "a.example.test" });
    const p2 = hub.request({ kind: "cert", tabId: "t1", host: "b.example.test" });
    const p3 = hub.request({ kind: "permission", tabId: "t2", host: "c.example.test" });
    expect(hub.size()).toBe(3);

    // cancelWhere 应完整结算 t1 下的两条，不因第 1 条 onChange 抛错中断循环
    expect(hub.cancelWhere((info: { tabId?: string }) => info.tabId === "t1")).toBe(2);
    await expect(p1).resolves.toEqual({ action: "cancel", cancelled: true });
    await expect(p2).resolves.toEqual({ action: "deny", cancelled: true });
    expect(hub.size()).toBe(1);

    // dispose 应结算剩余项
    hub.dispose();
    await expect(p3).resolves.toEqual({ action: "deny", cancelled: true });
    expect(hub.size()).toBe(0);
    expect(log).toHaveBeenCalled();
    shouldThrow = false;
  });

  it("answer() 剥离外部注入的 timedOut / cancelled / overflow 内部状态键，同时保留合法业务字段", async () => {
    const hub = createPromptHub();
    const p1 = hub.request({ kind: "auth", host: "a.example.test" });
    const id1 = hub.list()[0].id;

    expect(
      hub.answer(id1, {
        action: "submit",
        username: "alice",
        password: "pw",
        timedOut: true,
        cancelled: true,
        overflow: true,
      }),
    ).toBe(true);
    await expect(p1).resolves.toEqual({ action: "submit", username: "alice", password: "pw" });

    // 即使提供了 validate 且 validate 返回了内部键，也会被剥离
    const p2 = hub.request({
      kind: "evaluate",
      host: "b.example.test",
      validate: (d: Record<string, unknown>) => ({ ...d, timedOut: true, cancelled: true, overflow: true }),
    });
    const id2 = hub.list()[0].id;
    expect(hub.answer(id2, { action: "task" })).toBe(true);
    await expect(p2).resolves.toEqual({ action: "task" });
  });
});
