/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-function-type -- 假 electron 对象 / 被测 .mjs 无类型声明，any 是刻意的 */
/**
 * 闲置标签回收在 manager 层的接线（`createBrowserManager` + 真 session + 真 BrowserTab，假 electron / 假 CDP / 假时钟）。
 * 纯策略 / tab / session 各层见 browser-tab-lifecycle / browser-tab-discard / browser-session-discard 三个测试；
 * 这些层单独测不到、删掉接线却全绿的地方，这里各有一条「删掉就红」的断言：
 *   ① config：server-channel 粗过滤 → 主进程 onConfig 规整（档位只认枚举、保活清单再规整一遍、不带 / 类型不对 = 不改）；
 *   ② 定时器：连上 server 通道才启动、重连不重复起、destroy 清掉；
 *   ③ 端到端：闲置超时 → 后台标签被回收、面板挂着的前台标签不动；设置现读（档位 / 保活站点改了下一轮就生效）；多任务时各会话各算各的前台；
 *   ④ 唤醒：AI 经手（tabs select）唤醒并在结果里带 `revived`、用户在面板点开（browser:selectTab）唤醒但不带；
 *   ⑤ 只读 op（tabs list / status / tabs close）不唤醒、不续命——debugPauseGate 曾对**每个** op 都 getTab（默认 touch + 唤醒）；AI 动作的 `#lockAll` 也不顺手唤醒已回收的标签。
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBrowserManager } from "../electron-app/browser/index.mjs";
import { INPUT_TRACKER_QUERY_SOURCE, PAGE_STATE_PROBE_SOURCE } from "../electron-app/browser/tab-lifecycle.mjs";

const MIN = 60_000;
const BOUNDS = { x: 0, y: 0, width: 800, height: 600 };
const flush = async (n = 30) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

interface Probe {
  dirty: boolean;
  x: number;
  y: number;
}

const makeEnv = () => {
  const views: any[] = [];
  const probe: { value: Probe } = { value: { dirty: false, x: 0, y: 0 } };
  /** 第二道探针（每个 frame 隔离世界里的页内追踪器）的回答 */
  const tracker: { value: { installed: boolean; dirty: boolean } } = { value: { installed: true, dirty: false } };
  let pidSeq = 6000;

  class FakeView {
    webContents: any;
    st = { url: "about:blank", loading: false, crashed: false, pid: 0 };
    setBounds = vi.fn();
    setVisible = vi.fn();
    setBackgroundColor = vi.fn();
    constructor() {
      const st = this.st;
      st.pid = ++pidSeq;
      const wc: any = new EventEmitter();
      Object.assign(wc, {
        setWindowOpenHandler: vi.fn(),
        setAudioMuted: vi.fn(),
        loadURL: vi.fn(async (u: string) => {
          st.url = u;
        }),
        getURL: () => st.url,
        getTitle: () => "页面",
        isLoading: () => st.loading,
        isDestroyed: () => false,
        stop: vi.fn(),
        close: vi.fn(),
        session: {},
        capturePage: vi.fn(async () => ({ isEmpty: () => true })),
        navigationHistory: { canGoBack: () => false, canGoForward: () => false, goBack: vi.fn(), goForward: vi.fn() },
        getOSProcessId: () => st.pid,
        isCrashed: () => st.crashed,
        isCurrentlyAudible: () => false,
        executeJavaScript: vi.fn(async () => [0, 5000, 800]),
        // 真 Electron 里 reload 一个被杀的 wc：起新渲染进程、加载、结束（实测 ≈94ms）
        reload: vi.fn(() => {
          st.crashed = false;
          st.pid = ++pidSeq;
          st.loading = true;
          queueMicrotask(() => {
            wc.emit("did-start-loading");
            queueMicrotask(() => {
              st.loading = false;
              wc.emit("did-finish-load");
              wc.emit("did-stop-loading");
            });
          });
        }),
        // 真 Electron 里 forcefullyCrashRenderer 之后 ≈8ms 到 render-process-gone{reason:"killed"}
        forcefullyCrashRenderer: vi.fn(() => {
          queueMicrotask(() => {
            st.pid = 0;
            st.crashed = true;
            wc.emit("render-process-gone", {}, { reason: "killed", exitCode: 2 });
          });
        }),
        debugger: {
          isAttached: () => true,
          attach: vi.fn(),
          detach: vi.fn(),
          on: vi.fn(),
          sendCommand: vi.fn(async (method: string, params: Record<string, any> = {}) => {
            if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1" } } };
            if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "s1" };
            if (method === "Runtime.evaluate" && params.expression === PAGE_STATE_PROBE_SOURCE) return { result: { value: { ...probe.value } } };
            if (method === "Runtime.evaluate" && params.expression === INPUT_TRACKER_QUERY_SOURCE) return { result: { value: { ...tracker.value } } };
            // 隔离世界：回收前的第二道探针要在主 frame 的隔离世界里问页内追踪器（没有这个上下文 = 问不出来 = 不回收）
            if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
            return {};
          }),
        },
      });
      this.webContents = wc;
      views.push(this);
    }
  }

  const makeWin = () => ({
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    destroy() {
      this.destroyed = true;
    },
    on: vi.fn(),
    once: vi.fn(),
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    webContents: { send: vi.fn(), isDestroyed: () => false, getZoomFactor: () => 1 },
  });
  class FakeWindow {
    constructor() {
      return makeWin() as any;
    }
  }
  const mainWin = makeWin();
  const handlers = new Map<string, Function>();
  const ipcMain = {
    handle: (n: string, f: Function) => void handlers.set(n, f),
    on: vi.fn(),
    removeHandler: (n: string) => void handlers.delete(n),
    removeListener: vi.fn(),
  };
  const ses = { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(), on: vi.fn() };
  const manager: any = createBrowserManager({
    app: { getPath: () => "/tmp" },
    BrowserWindow: FakeWindow,
    WebContentsView: FakeView,
    session: { fromPartition: () => ses },
    ipcMain,
    getMainWindow: () => mainWin,
    isAppUrl: () => false,
    isTrustedIpcSender: () => true,
    log: () => {},
    startPicker: () => ({ cancel() {} }),
  } as any);

  /** 连上 server 通道（桌面壳正常运行时的状态）；返回往通道里「收消息」的函数 */
  const connect = () => {
    const proc: any = { connected: true, send: vi.fn(), on: vi.fn(), off: vi.fn() };
    manager.attachServerChannel(proc);
    const onMessage = proc.on.mock.calls.find((c: unknown[]) => c[0] === "message")?.[1] as (m: object) => void;
    return { proc, push: (m: object) => onMessage(m) };
  };
  const dispatch = (op: string, args: Record<string, unknown> = {}): Promise<any> => manager.dispatch(op, args, { taskId: "T1", signal: undefined });
  const invoke = (name: string, ...args: unknown[]) => handlers.get(name)!({}, ...args);
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  /** 被强杀过渲染进程的标签 id（按建立顺序 t1、t2…） */
  const killed = () =>
    views
      .map((v, i) => (v.webContents.forcefullyCrashRenderer.mock.calls.length > 0 ? `t${i + 1}` : null))
      .filter((x): x is string => x !== null);
  const reloads = () => views.map((v) => v.webContents.reload.mock.calls.length as number);
  const tab = (id: string) => manager.getSession("T1").tabs.find((t: any) => t.id === id);
  const tabInfo = (list: any, id: string) => list.tabs.find((t: any) => t.id === id);

  /** 会话里两个标签：t1（a.test，被切到后台）、t2（b.test，激活）；panel=true 时面板挂着（t2 就是「正显示给用户」的前台） */
  const setup = async ({ panel = true }: { panel?: boolean } = {}) => {
    connect();
    await dispatch("navigate", { url: "https://a.test/page" });
    await dispatch("tabs", { action: "new", url: "https://b.test/" });
    manager.registerIpc();
    if (panel) await invoke("browser:attach", "T1", BOUNDS);
  };
  /** setup 之后过 16 分钟：balanced 的 15 分钟闲置线已过，t1 被回收 */
  const recycled = async (opts: { panel?: boolean } = {}) => {
    await setup(opts);
    await advance(16 * MIN);
  };
  return { manager, views, probe, tracker, connect, dispatch, invoke, advance, killed, reloads, tab, tabInfo, setup, recycled };
};
type Env = ReturnType<typeof makeEnv>;

let env: Env | null = null;
const mk = () => (env = makeEnv());

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
  try {
    env?.manager.destroy();
  } catch {
    /* 清理不抛 */
  }
  env = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("① config：server-channel 粗过滤 → 主进程 onConfig 规整", () => {
  it("出厂缺省：balanced + 空保活清单（server 还没推过 config 时的兜底）", () => {
    const e = mk();
    expect(e.manager.getConfig()).toMatchObject({ tabSaver: "balanced", tabSaverKeepAlive: [] });
  });

  it("onConfig：档位只认枚举，坏值回默认档（不是悄悄变成 off）；没带 / 不是字符串 = 不改", () => {
    const e = mk();
    e.manager.onConfig({ tabSaver: "aggressive" });
    expect(e.manager.getConfig().tabSaver).toBe("aggressive");
    e.manager.onConfig({ tabSaver: "off" });
    expect(e.manager.getConfig().tabSaver).toBe("off");
    e.manager.onConfig({ tabSaver: "bogus" });
    expect(e.manager.getConfig().tabSaver).toBe("balanced");
    e.manager.onConfig({ tabSaver: "aggressive" });
    e.manager.onConfig({});
    e.manager.onConfig({ tabSaver: 3 });
    e.manager.onConfig({ tabSaver: null });
    expect(e.manager.getConfig().tabSaver).toBe("aggressive");
  });

  it("onConfig：保活清单在主进程再规整一遍（去协议 / 路径 / 通配 / 大小写 / 重复 / 非法项）；不是数组 = 不改；空数组 = 清空", () => {
    const e = mk();
    e.manager.onConfig({ tabSaverKeepAlive: ["https://Docs.Test/a?b=1", "*.mail.test", "docs.test", "", 5, null, "bad host!"] });
    expect(e.manager.getConfig().tabSaverKeepAlive).toEqual(["docs.test", "mail.test"]);
    e.manager.onConfig({ tabSaverKeepAlive: "other.test" });
    e.manager.onConfig({ tabSaverKeepAlive: { 0: "x.test" } });
    expect(e.manager.getConfig().tabSaverKeepAlive).toEqual(["docs.test", "mail.test"]);
    e.manager.onConfig({ tabSaverKeepAlive: [] });
    expect(e.manager.getConfig().tabSaverKeepAlive).toEqual([]);
  });

  it("server-channel：config 消息里的两个键进到主进程；非字符串项在通道层就被滤掉；没带这两个键的消息不改它们（maxTabs 仍各管各的）", () => {
    const e = mk();
    const { push } = e.connect();
    push({ v: 1, kind: "config", tabSaver: "off", tabSaverKeepAlive: ["a.test", 5, null, { x: 1 }, "b.test"] });
    expect(e.manager.getConfig()).toMatchObject({ tabSaver: "off", tabSaverKeepAlive: ["a.test", "b.test"] });
    push({ v: 1, kind: "config", maxTabs: 30 });
    expect(e.manager.getConfig()).toMatchObject({ tabSaver: "off", tabSaverKeepAlive: ["a.test", "b.test"], maxTabs: 30 });
    // 档位不是字符串、清单不是数组：通道层丢弃，主进程值不动
    push({ v: 1, kind: "config", tabSaver: 7, tabSaverKeepAlive: "c.test" });
    expect(e.manager.getConfig()).toMatchObject({ tabSaver: "off", tabSaverKeepAlive: ["a.test", "b.test"] });
  });

  it("server-channel：清单条数封顶（通道层 200、主进程规整后 50），保序", () => {
    const e = mk();
    const { push } = e.connect();
    push({ v: 1, kind: "config", tabSaverKeepAlive: Array.from({ length: 300 }, (_, i) => `h${i}.test`) });
    const got = e.manager.getConfig().tabSaverKeepAlive as string[];
    expect(got).toHaveLength(50);
    expect(got[0]).toBe("h0.test");
    expect(got[49]).toBe("h49.test");
  });
});

describe("② 定时器：连上 server 通道才启动，destroy 清掉", () => {
  it("没连通道 = 没有后台定时器；连上起一个 30s 的 interval；通道重连不重复起；destroy 清掉它", () => {
    const setSpy = vi.spyOn(globalThis as any, "setInterval");
    const clearSpy = vi.spyOn(globalThis as any, "clearInterval");
    const e = mk();
    const handles = () => setSpy.mock.calls.flatMap((c, i) => (c[1] === 30_000 ? [setSpy.mock.results[i].value] : []));
    expect(handles()).toHaveLength(0);
    e.connect();
    expect(handles()).toHaveLength(1);
    e.connect(); // server 重启后的新通道
    expect(handles()).toHaveLength(1);
    const [handle] = handles();
    expect(clearSpy).not.toHaveBeenCalledWith(handle);
    e.manager.destroy();
    expect(clearSpy).toHaveBeenCalledWith(handle);
  });

  it("没连通道时时间再久也不会回收（单测 / 未连 server 的场景没有后台副作用）", async () => {
    const e = mk();
    await e.dispatch("navigate", { url: "https://a.test/page" });
    await e.dispatch("tabs", { action: "new", url: "https://b.test/" });
    await e.advance(60 * MIN);
    expect(e.killed()).toEqual([]);
  });
});

describe("③ 端到端：闲置超时 → 后台标签被回收，前台不动；设置现读", () => {
  it("balanced：15 分钟线前不动、线后回收后台 t1；面板挂着的前台 t2 之后再久也不动；回收后 tabs list 标 discarded", async () => {
    const e = mk();
    await e.setup();
    await e.advance(14 * MIN);
    expect(e.killed()).toEqual([]);
    await e.advance(2 * MIN);
    expect(e.killed()).toEqual(["t1"]);
    const list = await e.dispatch("tabs", { action: "list" });
    expect(e.tabInfo(list, "t1")).toMatchObject({ discarded: true });
    expect(e.tabInfo(list, "t2").discarded).toBeUndefined();
    expect(list).not.toHaveProperty("revived");
    await e.advance(60 * MIN);
    expect(e.killed()).toEqual(["t1"]);
  });

  it("档位真的被用到：aggressive 5 分钟就回收；同样的 6 分钟 balanced 不回收", async () => {
    const e = mk();
    await e.setup();
    await e.advance(6 * MIN);
    expect(e.killed()).toEqual([]);
    e.manager.onConfig({ tabSaver: "aggressive" });
    await e.advance(MIN);
    expect(e.killed()).toEqual(["t1"]);
  });

  it("off：多久都不回收；改回 balanced 后下一轮检查就回收（设置现读，不用重启）", async () => {
    const e = mk();
    e.manager.onConfig({ tabSaver: "off" });
    await e.setup();
    await e.advance(60 * MIN);
    expect(e.killed()).toEqual([]);
    e.manager.onConfig({ tabSaver: "balanced" });
    await e.advance(MIN);
    expect(e.killed()).toEqual(["t1"]);
  });

  it("保活站点：命中的标签不回收；清单清空后下一轮就回收", async () => {
    const e = mk();
    e.manager.onConfig({ tabSaverKeepAlive: ["a.test"] });
    await e.setup();
    await e.advance(30 * MIN);
    expect(e.killed()).toEqual([]);
    e.manager.onConfig({ tabSaverKeepAlive: [] });
    await e.advance(MIN);
    expect(e.killed()).toEqual(["t1"]);
  });

  it("面板没挂着（没人在看）：激活标签闲置久了同样回收，两个都收", async () => {
    const e = mk();
    await e.recycled({ panel: false });
    expect([...e.killed()].sort()).toEqual(["t1", "t2"]);
  });

  it("多任务（评审 r55 P3-3）：定时器扫全局所有会话、各会话各算各的前台——面板挂着的 T1 只收后台标签，没人看的 T2 的激活标签闲置过线也收，互不串", async () => {
    const e = mk();
    await e.setup(); // T1：t1（a.test，后台）+ t2（b.test，前台、面板挂着）
    const dispatchT2 = (op: string, args: Record<string, unknown> = {}) => e.manager.dispatch(op, args, { taskId: "T2", signal: undefined });
    await dispatchT2("navigate", { url: "https://c.test/" }); // T2：只有一个激活标签、没人在看
    await e.advance(16 * MIN);
    // views 按建立顺序：T1 的 a.test = t1、b.test = t2，T2 的 c.test = t3
    expect([...e.killed()].sort()).toEqual(["t1", "t3"]);
    const list1 = await e.dispatch("tabs", { action: "list" });
    expect(e.tabInfo(list1, "t1")).toMatchObject({ discarded: true });
    expect(e.tabInfo(list1, "t2").discarded).toBeUndefined();
    const list2 = await dispatchT2("tabs", { action: "list" });
    expect(list2.tabs).toHaveLength(1);
    expect(list2.tabs[0]).toMatchObject({ discarded: true });
  });

  it("有填了一半的表单的页面不回收（探针发现脏表单 → 放弃，下一轮再看）；填完 / 清掉后就回收", async () => {
    const e = mk();
    e.probe.value = { dirty: true, x: 0, y: 0 };
    await e.recycled();
    expect(e.killed()).toEqual([]);
    e.probe.value = { dirty: false, x: 0, y: 0 };
    await e.advance(MIN);
    expect(e.killed()).toEqual([]); // 被拒绝过的标签有 5 分钟冷却，不在每个 tick 去探它
    await e.advance(5 * MIN);
    expect(e.killed()).toEqual(["t1"]);
  });

  it("评审 r51 P1：第一道探针（DOM 值 ≠ 默认值）看不出、但页内追踪器说有用户敲过的未保存输入（React 受控输入框）→ 不回收；清空后才回收", async () => {
    const e = mk();
    e.tracker.value = { installed: true, dirty: true };
    await e.recycled();
    expect(e.killed()).toEqual([]);
    e.tracker.value = { installed: true, dirty: false };
    await e.advance(6 * MIN); // 含 5 分钟冷却
    expect(e.killed()).toEqual(["t1"]);
  });

  it("追踪器没装上（页面脚本没跑起来）= 问不出来 = 不回收，宁可多占内存也不赌", async () => {
    const e = mk();
    e.tracker.value = { installed: false, dirty: false };
    await e.recycled();
    expect(e.killed()).toEqual([]);
    e.tracker.value = { installed: true, dirty: false };
    await e.advance(6 * MIN);
    expect(e.killed()).toEqual(["t1"]);
  });

  it("同一个标签被探针拒绝（脏表单）后进入冷却：5 分钟内不再去打扰它，冷却过后再看一次；期间别的标签照常回收", async () => {
    const e = mk();
    e.probe.value = { dirty: true, x: 0, y: 0 };
    await e.recycled({ panel: false });
    expect(e.killed()).toEqual([]);
    const probes = () =>
      e.views.flatMap((v: any) => v.webContents.debugger.sendCommand.mock.calls.filter((c: unknown[]) => (c[1] as { expression?: string } | undefined)?.expression === PAGE_STATE_PROBE_SOURCE)).length;
    const before = probes();
    await e.advance(3 * MIN); // 6 个 tick，都在冷却内
    expect(probes()).toBe(before);
    await e.advance(3 * MIN); // 冷却（5 分钟）过了
    expect(probes()).toBeGreaterThan(before);
    e.probe.value = { dirty: false, x: 0, y: 0 };
    await e.advance(6 * MIN);
    expect([...e.killed()].sort()).toEqual(["t1", "t2"]);
  });
});

describe("④ 唤醒：AI 经手带 revived，用户点开不带", () => {
  it("AI 切到 t1（tabs select）：reload 一次、结果带 revived；下一条结果不再带", async () => {
    const e = mk();
    await e.recycled();
    expect(e.killed()).toEqual(["t1"]);
    const r = await e.dispatch("tabs", { action: "select", tabId: "t1" });
    expect(r.revived).toEqual([{ tabId: "t1", host: "a.test/page" }]);
    await e.advance(0);
    await flush();
    expect(e.reloads()).toEqual([1, 0]);
    expect(e.tab("t1").discarded).toBe(false);
    const next = await e.dispatch("tabs", { action: "list" });
    expect(next).not.toHaveProperty("revived");
    expect(e.tabInfo(next, "t1").discarded).toBeUndefined();
  });

  it("用户在面板点开 t1（browser:selectTab）：同样唤醒，但不登记给 AI", async () => {
    const e = mk();
    await e.recycled();
    await e.invoke("browser:selectTab", "T1", "t1");
    await e.advance(0);
    await flush();
    expect(e.reloads()).toEqual([1, 0]);
    expect(e.tab("t1").discarded).toBe(false);
    const next = await e.dispatch("tabs", { action: "list" });
    expect(next).not.toHaveProperty("revived");
  });

  it("AI 的 op 失败也不吞提示：登记留到下一条成功的结果里", async () => {
    const e = mk();
    await e.recycled();
    await expect(e.dispatch("click", { ref: "e99", tabId: "t1" })).rejects.toThrow();
    const next = await e.dispatch("tabs", { action: "list" });
    expect(next.revived).toEqual([{ tabId: "t1", host: "a.test/page" }]);
  });

  it("revived 与 pendingPrompts 并存时两个字段都带", async () => {
    const e = mk();
    await e.recycled();
    const sess = e.manager.getSession("T1");
    vi.spyOn(sess.prompts, "size").mockReturnValue(1);
    vi.spyOn(sess.prompts, "hints").mockReturnValue([{ id: "p1", kind: "auth", host: "a.test" }]);
    const r = await e.dispatch("tabs", { action: "select", tabId: "t1" });
    expect(r.revived).toHaveLength(1);
    expect(r.pendingPrompts).toEqual([{ id: "p1", kind: "auth", host: "a.test" }]);
  });

  it("回收前探针取到的滚动位置，唤醒后放回去", async () => {
    const e = mk();
    e.probe.value = { dirty: false, x: 0, y: 340 };
    await e.recycled();
    expect(e.killed()).toEqual(["t1"]);
    await e.invoke("browser:selectTab", "T1", "t1");
    await e.advance(0);
    await flush();
    expect(e.views[0].webContents.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining("window.scrollTo(0, 340)"));
  });

  it("唤醒后重新计时：不会刚醒就又被回收，满一个闲置周期后才会再收", async () => {
    const e = mk();
    await e.recycled();
    await e.invoke("browser:selectTab", "T1", "t1"); // t1 变成前台（面板挂着），t2 退到后台
    await e.advance(0);
    await flush();
    await e.advance(10 * MIN);
    expect(e.killed()).toEqual(["t1"]); // t1 还是第一次被杀；t2 此时才闲置 10 分钟（它被切走时重新计时）
    await e.advance(10 * MIN);
    expect([...e.killed()].sort()).toEqual(["t1", "t2"]);
  });
});

describe("⑤ 只读 op 不唤醒、不续命", () => {
  it("AI 动作（session 的 #lockAll 对会话里每个标签亮 / 灭覆盖层）不顺手唤醒被回收的标签（评审 r51 P2-1，r55 P3-3：session / manager 层的接线）", async () => {
    const e = mk();
    await e.recycled(); // t1 已被回收；面板挂着的前台 t2 不动
    expect(e.killed()).toEqual(["t1"]);
    const before = e.reloads()[0];
    await e.dispatch("navigate", { url: "https://b.test/next" }); // 动作类 op：进 AI 态 → #lockAll(true)
    await e.advance(MIN); // 过了宽限期 → #lockAll(false)
    expect(e.reloads()[0]).toBe(before);
    expect(e.killed()).toEqual(["t1"]);
    const list = await e.dispatch("tabs", { action: "list" });
    expect(e.tabInfo(list, "t1")).toMatchObject({ discarded: true });
    expect(list).not.toHaveProperty("revived");
  });


  it("tabs list / status / user_activity 不触碰被回收的标签（debugPauseGate 的探查是 touch:false）", async () => {
    const e = mk();
    await e.recycled({ panel: false });
    expect([...e.killed()].sort()).toEqual(["t1", "t2"]);
    const stamps = [e.tab("t1").lastUsedAt, e.tab("t2").lastUsedAt];
    await e.dispatch("tabs", { action: "list" });
    await e.dispatch("status", {});
    await e.dispatch("user_activity", {});
    await e.advance(0);
    await flush();
    expect(e.reloads()).toEqual([0, 0]);
    expect([e.tab("t1").lastUsedAt, e.tab("t2").lastUsedAt]).toEqual(stamps);
    expect(e.tab("t1").discarded && e.tab("t2").discarded).toBe(true);
    const list = await e.dispatch("tabs", { action: "list" });
    expect(list).not.toHaveProperty("revived");
  });

  it("关闭被回收的标签：不为了关掉它先唤醒一次", async () => {
    const e = mk();
    await e.recycled();
    await e.dispatch("tabs", { action: "close", tabId: "t1" });
    await e.advance(0);
    await flush();
    expect(e.reloads()).toEqual([0, 0]);
    const list = await e.dispatch("tabs", { action: "list" });
    expect(list.tabs.map((t: any) => t.id)).toEqual(["t2"]);
    expect(list).not.toHaveProperty("revived");
  });
});
