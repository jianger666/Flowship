/* eslint-disable @typescript-eslint/no-explicit-any -- 假 electron 依赖 / 被测 .mjs 无类型声明，any 是刻意的 */
/**
 * 出厂全开的全链路（审代码 r31 P2-6 最后一条）：「出厂默认 → toBrowserConfig → bridge → 协议 → 主进程 server-channel → 主进程配置镜像」。
 *
 * 缺口：这条链上每一环都有单测（toBrowserConfig 的映射、bridge.syncConfig 的报文、server-channel 的白名单、manager.onConfig 的赋值），
 * 唯一把它们串起来的 `browser-e2e-bridge.test.ts` 整份 skipIf(!FS_BROWSER_E2E)，日常 vitest 不跑——
 * 于是「新增了一个放开型开关，server 推了、却忘了加进主进程的白名单」这类断链（主进程镜像永远停在『关』、用户看到偶发 ACCESS_DISABLED）没有任何自动化能抓。
 *
 * 做法：纯 Node 内存里把两头接起来——server 一侧是真 `createBrowserBridge`（假传输层），主进程一侧是真 `createBrowserManager` +
 * `attachServerChannel`（假 proc、假 electron 依赖，不起窗口 / 不碰 CDP），中间是 JSON 往返（模拟 child_process 的 IPC 序列化）。
 * 不覆盖：真 Electron 进程 / 真 IPC 通道（那是 FS_BROWSER_E2E 的事）。
 */
import { EventEmitter } from "node:events";
import os from "node:os";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BROWSER_SETTINGS_DEFAULTS,
  __resetBrowserSettingsForTest,
  toBrowserConfig,
} from "@/lib/server/browser/settings";
import { createBrowserBridge, type BridgeTransport } from "@/lib/server/browser/bridge";

import { createBrowserManager } from "../electron-app/browser/index.mjs";

/** 假的「子进程」：主进程的 attachServerChannel 只用它的 on / send / connected */
class FakeProc extends EventEmitter {
  connected = true;
  toServer: Array<(msg: unknown) => void> = [];
  send(msg: unknown, cb?: (err?: Error) => void): boolean {
    const wire = JSON.parse(JSON.stringify(msg)); // 与真 IPC 一样走序列化
    for (const fn of this.toServer) queueMicrotask(() => fn(wire));
    cb?.();
    return true;
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r));
};

/** 主进程镜像里和「放开型开关」有关的键（值全是 boolean） */
const MIRROR_BOOL_KEYS = ["recordInputValues", "evaluateEnabled", "storageAccess", "pagePermissions", "trustLoopbackCerts", "networkBodyRead"] as const;

let manager: any;
let proc: FakeProc;
let bridge: ReturnType<typeof createBrowserBridge>;
let sentToElectron: Array<Record<string, unknown>>;

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  sentToElectron = [];
  proc = new FakeProc();
  manager = createBrowserManager({
    app: { getPath: () => os.tmpdir() },
    BrowserWindow: class {},
    WebContentsView: class {},
    session: { fromPartition: () => ({}) },
    ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
    getMainWindow: () => null,
    isAppUrl: () => false,
    isTrustedIpcSender: () => true,
    log: () => {},
    startPicker: () => ({ cancel() {} }),
  } as any);
  manager.attachServerChannel(proc as never);

  const transport: BridgeTransport = {
    send: (msg) => {
      const wire = JSON.parse(JSON.stringify(msg));
      sentToElectron.push(wire);
      queueMicrotask(() => proc.emit("message", wire));
      return true;
    },
    onMessage: (cb) => {
      proc.toServer.push(cb);
      return () => {
        proc.toServer = proc.toServer.filter((x) => x !== cb);
      };
    },
    onDisconnect: () => () => {},
    isOpen: () => true,
  };
  // onReady = 握手成功后推 config：与 bridge.ts 的 pushConfigNow 同一个动作（那里还先 refreshBrowserSettings，这里读的是测试复位后的缓存）
  bridge = createBrowserBridge(transport, { onReady: () => bridge.syncConfig(toBrowserConfig(), true) });
});

afterEach(() => {
  bridge.dispose();
  try {
    manager.destroy();
  } catch {
    /* 清理不抛 */
  }
  __resetBrowserSettingsForTest();
  vi.restoreAllMocks();
});

describe("出厂全开 → bridge → 主进程镜像", () => {
  it("握手之前：主进程镜像是保守兜底（放开型全关）——这是「握手窗口」的真实样子，不是 bug：主进程不替 server 放开能力", () => {
    const cfg = manager.getConfig();
    expect(cfg).toMatchObject({ evaluateEnabled: false, storageAccess: false, pagePermissions: false, recordInputValues: false });
    expect(cfg).toMatchObject({ trustLoopbackCerts: true, networkBodyRead: true });
  });

  it("握手完成后 server 推出厂默认：主进程镜像里 5 个放开型开关 + 2 个收紧型开关全是 true（缺任何一个 = 链路断了）", async () => {
    __resetBrowserSettingsForTest({}); // 「已读到过设置」且全是出厂默认
    bridge.start();
    await flush();

    expect(bridge.isAvailable()).toBe(true);
    const cfg = manager.getConfig();
    for (const k of MIRROR_BOOL_KEYS) expect(cfg[k], k).toBe(true);
    expect(cfg.maxTabs).toBe(20);
    // 推过去的报文本身：5 个放开型 + 2 个收紧型都是显式 true（不是「没传」）
    const config = sentToElectron.find((m) => m.kind === "config")!;
    for (const k of MIRROR_BOOL_KEYS) expect(config[k], k).toBe(true);
  });

  it("没有断链的键：server 推出去的每个浏览器布尔开关，主进程镜像里都有同值（新增放开型开关却忘了加进主进程白名单就红）", async () => {
    __resetBrowserSettingsForTest({});
    bridge.start();
    await flush();

    const payload = toBrowserConfig() as unknown as Record<string, unknown>;
    const browserBoolKeys = Object.keys(payload).filter((k) => typeof payload[k] === "boolean" && !k.startsWith("desktop"));
    expect(browserBoolKeys.sort()).toEqual([...MIRROR_BOOL_KEYS].sort());
    const cfg = manager.getConfig();
    for (const k of browserBoolKeys) expect(cfg[k], k).toBe(payload[k]);
  });

  it("用户在设置页关掉一项 → 只有那一项在主进程镜像里变 false，其余照旧（逐项独立）", async () => {
    __resetBrowserSettingsForTest({});
    bridge.start();
    await flush();

    for (const key of ["evaluateEnabled", "storageAccess", "pagePermissions", "recordInputValues"] as const) {
      __resetBrowserSettingsForTest({ [key]: false });
      bridge.syncConfig(toBrowserConfig());
      await flush();
      const cfg = manager.getConfig();
      expect(cfg[key], `${key} 关掉后`).toBe(false);
      for (const other of MIRROR_BOOL_KEYS) if (other !== key) expect(cfg[other], `${key} 关掉时 ${other}`).toBe(true);
      // 再开回去
      __resetBrowserSettingsForTest({});
      bridge.syncConfig(toBrowserConfig());
      await flush();
      expect(manager.getConfig()[key], `${key} 再开`).toBe(true);
    }
  });

  it("冷启动读盘失败（settings 缓存是 fail-closed 的保守值）：推给主进程的放开型开关是 false——不是出厂全开", async () => {
    // 与 browser-bridge-settings 的冷启动用例同一个前提：缓存是 BROWSER_SETTINGS_FAIL_CLOSED 时，链路上看到的就是关
    __resetBrowserSettingsForTest({ evaluateEnabled: false, recordInputValues: false, storageAccess: false, pagePermissions: false, advancedTools: false });
    bridge.start();
    await flush();
    const cfg = manager.getConfig();
    for (const k of ["evaluateEnabled", "recordInputValues", "storageAccess", "pagePermissions"] as const) expect(cfg[k], k).toBe(false);
  });

  it("出厂默认清单本身：5 个放开型都是 true（链路断言的前提，防止「默认值被改回 false 而上面的用例照样绿」）", () => {
    for (const k of ["evaluateEnabled", "recordInputValues", "storageAccess", "pagePermissions", "advancedTools"] as const) {
      expect(BROWSER_SETTINGS_DEFAULTS[k], k).toBe(true);
    }
  });
});
