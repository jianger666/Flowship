/**
 * 第 41 轮（Batch 42）Electron 进程管理、外链白名单与 Preload 桥接修复回归测试：
 * - [P2-1] external-url.mjs：[::ffff:0:0] 回环判定与 port=80 下同源判定
 * - [P2-2] preload.cjs：__deepLink 订阅后同步取消再二次挂载仍收到缓冲深链，且订阅者异常隔离
 * - [P3-1] external-url.mjs：x-apple.systempreferences: / ms-settings: 超长与反斜杠拒绝
 * - [P3-2] preload.cjs 所有 on* 入口非函数回调安全忽略；port-owner.mjs recordedServerPid <= 1 忽略
 */
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

import {
  isCanonicalAppOrigin,
  isSafeExternalUrl,
  isSameAppOrigin,
} from "../electron-app/external-url.mjs";
import { classifyPortOwners } from "../electron-app/port-owner.mjs";

const httpUrl = (authorityAndPath: string): string => ["http:", "", authorityAndPath].join("/");

interface PreloadApis {
  __appUpdater: {
    onState: (cb: unknown) => () => void;
  };
  __notify: {
    onTargetClick: (cb: unknown) => () => void;
    onNotifyClick: (cb: unknown) => () => void;
  };
  __deepLink: {
    onDeepLink: (cb: unknown) => () => void;
  };
  __closeConfirm: {
    onRequest: (cb: unknown) => () => void;
  };
  __browser: {
    onState: (cb: unknown) => () => void;
    onPicked: (cb: unknown) => () => void;
    onFound: (cb: unknown) => () => void;
    onFindRequested: (cb: unknown) => () => void;
  };
}

const loadPreload = () => {
  const code = readFileSync(path.resolve(import.meta.dirname, "../electron-app/preload.cjs"), "utf8");
  const ipc = new EventEmitter();
  const ipcRenderer = {
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      ipc.on(channel, listener);
    }),
    removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      ipc.removeListener(channel, listener);
    }),
    invoke: vi.fn(),
    send: vi.fn(),
  };
  const exposed: Record<string, unknown> = {};
  const contextBridge = {
    exposeInMainWorld: (key: string, api: unknown) => {
      exposed[key] = api;
    },
  };
  const fakeRequire = (id: string) => {
    if (id === "electron") return { contextBridge, ipcRenderer };
    throw new Error(`unexpected require: ${id}`);
  };
  const wrapper = `(function(require, process) {\n${code}\n})`;
  const fn = vm.runInThisContext(wrapper, { filename: "preload.cjs" }) as (
    req: (id: string) => unknown,
    proc: { platform: NodeJS.Platform },
  ) => void;
  fn(fakeRequire, { platform: process.platform });
  return {
    ipc,
    ipcRenderer,
    apis: exposed as unknown as PreloadApis,
  };
};

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("Batch 42 [P2-1]：external-url.mjs 回环与 port=80 同源判定", () => {
  it("isSameAppOrigin 将 [::ffff:0:0] 识别为本机回环同源", () => {
    const app = { host: "127.0.0.1", port: 8876 };
    expect(isSameAppOrigin(httpUrl("[::ffff:0.0.0.0]:8876/api/mr-inbox"), app)).toBe(true);
    expect(isSameAppOrigin(httpUrl("[::ffff:0:0]:8876/"), app)).toBe(true);
    expect(isSameAppOrigin(httpUrl("[::ffff:0:0]:9999/"), app)).toBe(false);
  });

  it("port=80 时 u.port 为空串仍能正确判定 isCanonicalAppOrigin 与 isSameAppOrigin", () => {
    const app = { host: "127.0.0.1", port: 80 };
    expect(isCanonicalAppOrigin(httpUrl("127.0.0.1:80/tasks"), app)).toBe(true);
    expect(isCanonicalAppOrigin(httpUrl("127.0.0.1/tasks"), app)).toBe(true);
    expect(isCanonicalAppOrigin(httpUrl("127.0.0.1:8876/tasks"), app)).toBe(false);

    expect(isSameAppOrigin(httpUrl("127.0.0.1:80/tasks"), app)).toBe(true);
    expect(isSameAppOrigin(httpUrl("localhost:80/tasks"), app)).toBe(true);
    expect(isSameAppOrigin(httpUrl("[::1]/tasks"), app)).toBe(true);
    expect(isSameAppOrigin(httpUrl("[::ffff:0.0.0.0]:80/tasks"), app)).toBe(true);
    expect(isSameAppOrigin(httpUrl("127.0.0.1:8080/tasks"), app)).toBe(false);
  });
});

describe("Batch 42 [P3-1]：isSafeExternalUrl 系统设置深链长度与反斜杠校验", () => {
  it("放行正常长度且无反斜杠的 x-apple.systempreferences: 与 ms-settings:", () => {
    expect(isSafeExternalUrl("x-apple.systempreferences:com.apple.preference.notifications")).toBe(true);
    expect(isSafeExternalUrl("ms-settings:notifications")).toBe(true);
    const exactLimit = `ms-settings:${"a".repeat(512 - "ms-settings:".length)}`;
    expect(exactLimit.length).toBe(512);
    expect(isSafeExternalUrl(exactLimit)).toBe(true);
  });

  it("拒绝超过 512 字符或包含反斜杠的系统设置深链", () => {
    const overLimitMac = `x-apple.systempreferences:${"a".repeat(513 - "x-apple.systempreferences:".length)}`;
    const overLimitWin = `ms-settings:${"a".repeat(513 - "ms-settings:".length)}`;
    expect(isSafeExternalUrl(overLimitMac)).toBe(false);
    expect(isSafeExternalUrl(overLimitWin)).toBe(false);
    expect(isSafeExternalUrl("x-apple.systempreferences:com.apple\\notifications")).toBe(false);
    expect(isSafeExternalUrl("ms-settings:notifications\\..\\evil")).toBe(false);
  });
});

describe("Batch 42 [P2-2]：preload.cjs __deepLink 补投撤销归还与异常隔离", () => {
  it("订阅后同步取消（未及微任务）不调用已卸载回调，归还缓冲后二次异步挂载仍能收到深链", async () => {
    const { ipc, apis } = loadPreload();
    ipc.emit("deep-link", {}, { taskId: "task_cold_1" });

    const cb1 = vi.fn();
    const unsub1 = apis.__deepLink.onDeepLink(cb1);
    unsub1();

    await flushMicrotasks();
    expect(cb1).not.toHaveBeenCalled();

    const cb2 = vi.fn();
    const unsub2 = apis.__deepLink.onDeepLink(cb2);
    await flushMicrotasks();
    expect(cb2).toHaveBeenCalledTimes(1);
    expect(cb2).toHaveBeenCalledWith({ taskId: "task_cold_1" });
    unsub2();
  });

  it("React StrictMode 同步卸载并紧接着同步二次挂载时，新订阅者仍能收到冷启动缓冲深链", async () => {
    const { ipc, apis } = loadPreload();
    ipc.emit("deep-link", {}, { taskId: "task_strict_1" });

    const cb1 = vi.fn();
    const cb2 = vi.fn();
    const unsub1 = apis.__deepLink.onDeepLink(cb1);
    unsub1();
    const unsub2 = apis.__deepLink.onDeepLink(cb2);

    await flushMicrotasks();
    expect(cb1).not.toHaveBeenCalled();
    expect(cb2).toHaveBeenCalledTimes(1);
    expect(cb2).toHaveBeenCalledWith({ taskId: "task_strict_1" });
    unsub2();
  });

  it("实时派发深链时单个订阅者抛错不阻断后续订阅者", () => {
    const { ipc, apis } = loadPreload();
    const bad = vi.fn(() => {
      throw new Error("boom");
    });
    const good = vi.fn();
    apis.__deepLink.onDeepLink(bad);
    apis.__deepLink.onDeepLink(good);

    expect(() => ipc.emit("deep-link", {}, { taskId: "task_live_1" })).not.toThrow();
    expect(bad).toHaveBeenCalledTimes(1);
    expect(good).toHaveBeenCalledTimes(1);
    expect(good).toHaveBeenCalledWith({ taskId: "task_live_1" });
  });
});

describe("Batch 42 [P3-2]：preload.cjs 回调类型校验与 port-owner.mjs recordedServerPid 下限", () => {
  it("preload.cjs 所有 on* 订阅方法传入非函数时返回空取消函数且不注册 ipcRenderer 监听", () => {
    const { ipcRenderer, apis } = loadPreload();
    // 只有顶层 deep-link 注册了 1 次监听
    const initialCalls = ipcRenderer.on.mock.calls.length;
    expect(initialCalls).toBe(1);

    const invalidInputs: unknown[] = [null, undefined, 123, "fn", {}];
    const subscribers: Array<(cb: unknown) => () => void> = [
      apis.__appUpdater.onState,
      apis.__notify.onTargetClick,
      apis.__notify.onNotifyClick,
      apis.__deepLink.onDeepLink,
      apis.__closeConfirm.onRequest,
      apis.__browser.onState,
      apis.__browser.onPicked,
      apis.__browser.onFound,
      apis.__browser.onFindRequested,
    ];

    for (const sub of subscribers) {
      for (const bad of invalidInputs) {
        const unsub = sub(bad);
        expect(typeof unsub).toBe("function");
        expect(() => unsub()).not.toThrow();
      }
    }
    expect(ipcRenderer.on.mock.calls.length).toBe(initialCalls);
  });

  it("classifyPortOwners 忽略 recordedServerPid <= 1（如 0、1、-1）", () => {
    for (const badPid of [0, 1, -1, -42]) {
      const result = classifyPortOwners(
        [{ pid: badPid, command: "next-server (v15.5.28)" }],
        { recordedServerPid: badPid },
      );
      expect(result.kind).toBe("unknown");
      expect(result.ours).toEqual([]);
      expect(result.others).toHaveLength(1);
    }

    const valid = classifyPortOwners(
      [{ pid: 23456, command: "next-server (v15.5.28)" }],
      { recordedServerPid: 23456 },
    );
    expect(valid.kind).toBe("ours");
    expect(valid.ours).toEqual([23456]);
  });
});
