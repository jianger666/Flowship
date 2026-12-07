/* eslint-disable @typescript-eslint/no-explicit-any -- 假 electron 对象 / 被测 .mjs 无类型声明，any 是刻意的 */
/**
 * 标签页回收 / 唤醒在 tab 层的行为（tab.mjs：touch / discardBlockers / probeForDiscard / discardNow / wake + ensureCdp / send 守卫）。
 *
 * 用假 webContents（EventEmitter）驱动真 BrowserTab，钉死这些事实（真 Electron 42 的实测依据见 docs/BROWSER-AUTOMATION.md §22）：
 * - 哪些情况「不能收」，以及探测 / 杀进程两步之间被用过就放弃；
 * - 回收不是崩溃：不标 crashed、不通知 onCrashed；真崩溃照旧；
 * - 唤醒：GET 页 reload、非 GET 页 loadURL、reload 卡住兜底、单飞、等杀进程的事件落定、静默（不写「页面加载完成」）、恢复滚动；
 * - 被回收的标签上任何 CDP 调用都先唤醒（否则命令会挂到超时）。
 */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import { BrowserTab } from "../electron-app/browser/tab.mjs";
import { INPUT_TRACKER_QUERY_SOURCE, PAGE_STATE_PROBE_SOURCE } from "../electron-app/browser/tab-lifecycle.mjs";

type Handler = (...args: any[]) => void;

/** 主 frame 的 id 与它隔离世界的上下文 id（与真实初始化后的状态一致：回收前的第二道探针要在这个世界里问页内追踪器） */
const MAIN_FRAME = "F1";
const MAIN_CTX = 7;

const makeTab = async (opts: { url?: string } = {}) => {
  const wc: any = new EventEmitter();
  let url = opts.url ?? "https://a.test/page";
  const st = { loading: false, attached: false, pid: 4242, audible: false, crashed: false, destroyed: false };
  const cdpHandlers: Handler[] = [];
  const sent: { method: string; params: any }[] = [];
  /** 页内脚本「新文档脚本」注册的编号（每注册一次 +1，像真 CDP 一样回 identifier） */
  let scriptSeq = 0;
  /** 第一道探针（主世界扫 DOM + 滚动位置）的回答 */
  const evalBox: { result: any; error: Error | null } = {
    result: { result: { value: { dirty: false, x: 0, y: 0 } } },
    error: null,
  };
  /** 第二道探针（隔离世界里的页内追踪器）的回答；`silent` 里的上下文不回应（模拟卡住 / 正在销毁的 frame） */
  const trackBox: { result: any; error: Error | null; silent: Set<number> } = {
    result: { result: { value: { installed: true, dirty: false } } },
    error: null,
    silent: new Set<number>(),
  };
  Object.assign(wc, {
    debugger: {
      isAttached: () => st.attached,
      attach: () => {
        st.attached = true;
      },
      detach: () => {
        st.attached = false;
      },
      on: (ev: string, fn: Handler) => {
        if (ev === "message") cdpHandlers.push(fn);
      },
      sendCommand: vi.fn(async (method: string, params: any) => {
        sent.push({ method, params });
        if (method === "Runtime.evaluate") {
          if (params?.expression === INPUT_TRACKER_QUERY_SOURCE) {
            if (trackBox.error || trackBox.silent.has(params.contextId)) throw trackBox.error ?? new Error("frame 没有回应");
            return trackBox.result;
          }
          if (evalBox.error) throw evalBox.error;
          return evalBox.result;
        }
        // 会话（重新）初始化时的页面结构：唤醒后重建 CDP 会话会重新建出主 frame 的隔离世界
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: MAIN_FRAME, url } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: MAIN_CTX };
        if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: `pgs-${++scriptSeq}` };
        return {};
      }),
    },
    setWindowOpenHandler: vi.fn(),
    setAudioMuted: vi.fn(),
    loadURL: vi.fn(async () => {}),
    getURL: () => url,
    getTitle: () => "页面",
    isLoading: () => st.loading,
    isDestroyed: () => st.destroyed,
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    close: vi.fn(),
    reload: vi.fn(),
    stop: vi.fn(),
    forcefullyCrashRenderer: vi.fn(),
    getOSProcessId: () => st.pid,
    isCrashed: () => st.crashed,
    isCurrentlyAudible: () => st.audible,
    executeJavaScript: vi.fn(async () => [0, 5000, 800]),
  });
  class FakeView {
    webContents = wc;
    setBackgroundColor = vi.fn();
    setBounds = vi.fn();
    setVisible = vi.fn();
  }
  const hookFns = { onChange: vi.fn(), onCrashed: vi.fn(), onLoaded: vi.fn() };
  const hooks = new Proxy(hookFns as Record<string, unknown>, { get: (target, key: string) => target[key] ?? vi.fn() }) as never;

  // 手动调度的定时器：按毫秒数找（构造期间 tab 自己也可能登记别的定时器）
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const setTimeoutFn = ((fn: () => void, ms: number) => {
    timers.push({ fn, ms, cleared: false });
    return timers.length;
  }) as never;
  const clearTimeoutFn = ((id: number) => {
    if (timers[id - 1]) timers[id - 1].cleared = true;
  }) as never;
  const fireTimer = (ms: number) => {
    const t = [...timers].reverse().find((x) => x.ms === ms && !x.cleared);
    expect(t, `没有 ${ms}ms 的待触发定时器`).toBeTruthy();
    t!.cleared = true;
    t!.fn();
  };
  const pendingTimer = (ms: number) => timers.some((x) => x.ms === ms && !x.cleared);
  const logs: string[] = [];

  const tab = new BrowserTab({
    id: "t1",
    WebContentsView: FakeView as never,
    parkingWindow: { contentView: { addChildView: vi.fn(), removeChildView: vi.fn() } },
    pageScripts: { PAGE_WORLD_NAME: "flowship", RECORDER_BINDING: "__rec", buildPageScript: () => "//" } as never,
    isAppUrl: () => false,
    hooks,
    setTimeoutFn,
    clearTimeoutFn,
    log: (m: string) => logs.push(m),
  } as any);
  await (tab as any).ready?.catch?.(() => {});
  // 构造期间的初始化命令不算测试关心的命令
  sent.length = 0;
  (tab as any).cdpReady = true;
  st.attached = true;
  (tab as any).mainFrameId = MAIN_FRAME;
  (tab as any).isoContexts.clear();
  (tab as any).isoContexts.set(`main:${MAIN_FRAME}`, MAIN_CTX);

  const fire = (ev: string, ...args: unknown[]) => wc.emit(ev, ...args);
  const info = () => tab.info(false) as Record<string, unknown>;
  /** 走完「探测 + 杀进程」，不触发 render-process-gone（由用例决定何时来） */
  const discard = async () => {
    const probe = await tab.probeForDiscard();
    expect(probe.ok, `probe: ${JSON.stringify(probe)}`).toBe(true);
    const r = tab.discardNow(probe);
    expect(r).toEqual({ ok: true });
    return r;
  };
  /** 杀进程的事件到达（真 Electron 里 ≈8ms 后） */
  const killedEventArrives = () => {
    st.pid = 0;
    st.crashed = true;
    fire("render-process-gone", {}, { reason: "killed", exitCode: 2 });
  };
  const setUrl = (u: string) => {
    url = u;
  };
  return { tab, wc, st, fire, info, sent, evalBox, trackBox, hookFns, cdpHandlers, fireTimer, pendingTimer, discard, killedEventArrives, setUrl, logs };
};

type Harness = Awaited<ReturnType<typeof makeTab>>;
/** 经 CDP 的 Network 事件让标签记下一个请求（主会话；默认是主文档的 GET） */
const requestSent = (h: Harness, over: Record<string, unknown> = {}, sessionId = "") =>
  h.cdpHandlers[0](
    null,
    "Network.requestWillBeSent",
    { requestId: `r${Math.random()}`, type: "Document", frameId: MAIN_FRAME, timestamp: 1, request: { method: "GET", url: "https://a.test/x", headers: {} }, ...over },
    sessionId,
  );

describe("discardBlockers：标签自己现在能不能收", () => {
  it("正常的后台网页：没有任何豁免", async () => {
    const h = await makeTab();
    expect(h.tab.discardBlockers()).toEqual([]);
  });

  it("每一种豁免都被识别", async () => {
    const h = await makeTab();
    const t = h.tab as any;
    const cases: [string, () => void, () => void][] = [
      ["crashed", () => (t.crashed = true), () => (t.crashed = false)],
      ["cdp-not-ready", () => (t.cdpReady = false), () => (t.cdpReady = true)],
      ["popup", () => (t.popup = true), () => (t.popup = false)],
      ["dialog", () => (t.pendingDialog = { type: "alert" }), () => (t.pendingDialog = null)],
      ["debugger-paused", () => (t.debugPause = { reason: "x" }), () => (t.debugPause = null)],
      ["load-failed", () => (t.lastLoadError = { code: -102 }), () => (t.lastLoadError = null)],
      ["loading", () => (h.st.loading = true), () => (h.st.loading = false)],
      ["media", () => (t.mediaPlaying = true), () => (t.mediaPlaying = false)],
      ["media", () => (h.st.audible = true), () => (h.st.audible = false)],
      ["non-get", () => (t.mainDocMethod = "POST"), () => (t.mainDocMethod = "GET")],
    ];
    for (const [name, on, off] of cases) {
      on();
      expect(h.tab.discardBlockers(), name).toContain(name);
      off();
      expect(h.tab.discardBlockers(), `${name} 解除后`).toEqual([]);
    }
  });

  it("只有普通网页（http / https）能收：about:blank / file / blob / data / 错误页都不行", async () => {
    for (const u of ["about:blank", "file:///x.html", "blob:https://a.test/u", "data:text/html,x", "chrome-error://chromewebdata/"]) {
      const h = await makeTab({ url: u });
      expect(h.tab.discardBlockers(), u).toContain("url");
    }
  });

  it("wc 已销毁：只返回 gone", async () => {
    const h = await makeTab();
    h.st.destroyed = true;
    expect(h.tab.discardBlockers()).toEqual(["gone"]);
  });

  it("POST 等非 GET 的结果页不收（评审 r51 P2-3：收了再 GET 重载拿到的是另一份内容）；之后换成 GET 页又能收", async () => {
    const h = await makeTab({ url: "https://a.test/result" });
    requestSent(h, { request: { method: "POST", url: "https://a.test/result", headers: {} } });
    expect(h.tab.mainDocMethod).toBe("POST");
    expect(h.tab.discardBlockers()).toEqual(["non-get"]);
    // 连探针都不发：不白白打扰页面
    expect(await h.tab.probeForDiscard()).toEqual({ ok: false, reason: "non-get" });
    expect(h.sent).toEqual([]);
    requestSent(h, { request: { method: "GET", url: "https://a.test/next", headers: {} } });
    expect(h.tab.discardBlockers()).toEqual([]);
  });

  it("媒体事件：started 置位、paused 清除、渲染进程没了也清", async () => {
    const h = await makeTab();
    h.fire("media-started-playing");
    expect(h.tab.discardBlockers()).toContain("media");
    h.fire("media-paused");
    expect(h.tab.discardBlockers()).toEqual([]);
    h.fire("media-started-playing");
    h.fire("render-process-gone", {}, { reason: "crashed" });
    expect(h.tab.mediaPlaying).toBe(false);
  });
});

describe("probeForDiscard：进页面看一眼再决定", () => {
  it("干净页面：ok，带回滚动位置与时间戳；发的是探针脚本", async () => {
    const h = await makeTab();
    h.evalBox.result = { result: { value: { dirty: false, x: 12, y: 340 } } };
    const r = await h.tab.probeForDiscard();
    expect(r).toEqual({ ok: true, stamp: h.tab.lastUsedAt, scroll: { x: 12, y: 340 } });
    // 两道探针，顺序固定：先主世界扫 DOM，再到隔离世界问页内追踪器（评审 r51 P1：只有第二道看得见 React 等受控输入框里敲的字）
    const evals = h.sent.filter((s) => s.method === "Runtime.evaluate");
    expect(evals.map((e) => e.params.expression)).toEqual([PAGE_STATE_PROBE_SOURCE, INPUT_TRACKER_QUERY_SOURCE]);
    expect(evals[0].params.returnByValue).toBe(true);
    expect(evals[0].params.contextId).toBeUndefined(); // 主世界
    expect(evals[1].params).toMatchObject({ contextId: MAIN_CTX, returnByValue: true, silent: true });
  });

  it("有填了一半的表单（第一道：DOM 值 ≠ 默认值等）→ dirty-form，不再问追踪器", async () => {
    const h = await makeTab();
    h.evalBox.result = { result: { value: { dirty: true, x: 0, y: 0 } } };
    expect(await h.tab.probeForDiscard()).toEqual({ ok: false, reason: "dirty-form" });
    expect(h.sent.filter((s) => s.params?.expression === INPUT_TRACKER_QUERY_SOURCE)).toHaveLength(0);
  });

  it("第一道看不出、追踪器说有未保存输入（React 受控输入框：defaultValue 随 value 同步）→ dirty-form", async () => {
    const h = await makeTab();
    h.trackBox.result = { result: { value: { installed: true, dirty: true } } };
    expect(await h.tab.probeForDiscard()).toEqual({ ok: false, reason: "dirty-form" });
  });

  it("追踪器问不出来一律不收（probe-failed）：没装上 / 主 frame 没有隔离世界 / frame 没回应 / 返回形状不对 / 抛错", async () => {
    // 没装上（页面脚本没跑起来 / 版本旧）
    const a = await makeTab();
    a.trackBox.result = { result: { value: { installed: false, dirty: false } } };
    expect(await a.tab.probeForDiscard()).toEqual({ ok: false, reason: "probe-failed" });
    // 主 frame 还没有隔离世界：连问都不问（没东西可问）
    const b = await makeTab();
    (b.tab as any).isoContexts.clear();
    expect(await b.tab.probeForDiscard()).toEqual({ ok: false, reason: "probe-failed" });
    expect(b.sent.filter((s) => s.params?.expression === INPUT_TRACKER_QUERY_SOURCE)).toHaveLength(0);
    // 主 frame 没回应
    const c = await makeTab();
    c.trackBox.silent.add(MAIN_CTX);
    expect(await c.tab.probeForDiscard()).toEqual({ ok: false, reason: "probe-failed" });
    // 返回形状不对 / 表达式抛异常 / CDP 抛错
    const d = await makeTab();
    d.trackBox.result = { result: { value: "dirty" } };
    expect(await d.tab.probeForDiscard()).toEqual({ ok: false, reason: "probe-failed" });
    d.trackBox.result = { exceptionDetails: { text: "boom" } };
    expect(await d.tab.probeForDiscard()).toEqual({ ok: false, reason: "probe-failed" });
    d.trackBox.error = new Error("Target closed");
    expect(await d.tab.probeForDiscard()).toEqual({ ok: false, reason: "probe-failed" });
  });

  it("多个 frame（含 OOPIF 子会话）：每个都要答出「没有未保存输入」才收；任何一个有 → dirty-form；任何一个不回应 → probe-failed", async () => {
    const withChild = async () => {
      const h = await makeTab();
      (h.tab as any).isoContexts.set("sess-1:F2", 9);
      return h;
    };
    const ok = await withChild();
    expect((await ok.tab.probeForDiscard()).ok).toBe(true);
    const queried = ok.sent.filter((s) => s.params?.expression === INPUT_TRACKER_QUERY_SOURCE);
    expect(queried.map((s) => s.params.contextId).sort()).toEqual([MAIN_CTX, 9]);

    const dirtyChild = await withChild();
    dirtyChild.wc.debugger.sendCommand.mockImplementation(async (method: string, params: any) => {
      if (method === "Runtime.evaluate" && params?.expression === INPUT_TRACKER_QUERY_SOURCE) {
        return { result: { value: { installed: true, dirty: params.contextId === 9 } } };
      }
      return { result: { value: { dirty: false, x: 0, y: 0 } } };
    });
    expect(await dirtyChild.tab.probeForDiscard()).toEqual({ ok: false, reason: "dirty-form" });

    const mute = await withChild();
    mute.trackBox.silent.add(9);
    expect(await mute.tab.probeForDiscard()).toEqual({ ok: false, reason: "probe-failed" });
  });

  it("expectStamp：调用方做决定之后标签又被用过 → 直接 touched，连探针都不发；与当前一致才往下探，并原样带回 stamp", async () => {
    const h = await makeTab();
    h.tab.touch(500);
    expect(await h.tab.probeForDiscard(499)).toEqual({ ok: false, reason: "touched" });
    expect(h.sent).toEqual([]);
    expect(await h.tab.probeForDiscard(500)).toEqual({ ok: true, stamp: 500, scroll: { x: 0, y: 0 } });
    // 不传 = 取探测开始这一刻的值
    expect((await h.tab.probeForDiscard()) as { stamp: number }).toMatchObject({ ok: true, stamp: 500 });
  });

  it("探针抛错 / CDP 命令失败 / 返回形状不对 → probe-failed（不回收）", async () => {
    const h = await makeTab();
    h.evalBox.error = new Error("Target closed");
    expect(await h.tab.probeForDiscard()).toEqual({ ok: false, reason: "probe-failed" });
    h.evalBox.error = null;
    h.evalBox.result = { result: { value: null } };
    expect(await h.tab.probeForDiscard()).toEqual({ ok: false, reason: "probe-failed" });
    h.evalBox.result = { exceptionDetails: { text: "boom" } };
    expect(await h.tab.probeForDiscard()).toEqual({ ok: false, reason: "probe-failed" });
  });

  it("有豁免时直接返回，连探针都不发", async () => {
    const h = await makeTab();
    h.st.loading = true;
    expect(await h.tab.probeForDiscard()).toEqual({ ok: false, reason: "loading" });
    expect(h.sent).toEqual([]);
  });

  it("探测期间标签被用过 → touched，放弃", async () => {
    const h = await makeTab();
    h.tab.touch(1);
    const wcSend = h.wc.debugger.sendCommand as ReturnType<typeof vi.fn>;
    wcSend.mockImplementationOnce(async () => {
      h.tab.touch(999);
      return { result: { value: { dirty: false, x: 0, y: 0 } } };
    });
    expect(await h.tab.probeForDiscard()).toEqual({ ok: false, reason: "touched" });
  });
});

describe("discardNow：杀渲染进程", () => {
  it("成功：强杀渲染进程、标记已回收、CDP 作废；info 里带 discarded", async () => {
    const h = await makeTab();
    expect(h.info().discarded).toBeUndefined();
    await h.discard();
    expect(h.wc.forcefullyCrashRenderer).toHaveBeenCalledTimes(1);
    expect(h.tab.discarded).toBe(true);
    expect((h.tab as any).cdpReady).toBe(false);
    expect(h.info().discarded).toBe(true);
    // 已回收的不能再被回收
    expect(h.tab.discardBlockers()).toEqual(expect.arrayContaining(["discarded", "cdp-not-ready"]));
  });

  it("render-process-gone 到达：这是回收、不是崩溃——不标 crashed、不通知 onCrashed，状态照常推送", async () => {
    const h = await makeTab();
    await h.discard();
    h.hookFns.onChange.mockClear();
    h.killedEventArrives();
    expect((h.tab as any).crashed).toBe(false);
    expect(h.hookFns.onCrashed).not.toHaveBeenCalled();
    expect(h.hookFns.onChange).toHaveBeenCalled();
    expect(h.tab.discarded).toBe(true);
  });

  it("渲染进程没了（回收 / 崩溃）：它在途的请求再也收不到完成事件，要清掉——否则 wait_for networkIdle 永远等不到空闲（评审 r51 P2-2）", async () => {
    const xhr = (id: string) => ({ requestId: id, type: "XHR", request: { method: "GET", url: `https://a.test/poll/${id}`, headers: {} } });
    // 回收
    const a = await makeTab();
    requestSent(a, xhr("x1"));
    requestSent(a, xhr("x2"));
    expect(a.tab.inflightRequestCount).toBe(2);
    await a.discard();
    a.killedEventArrives();
    expect(a.tab.inflightRequestCount).toBe(0);
    // 崩溃：同样清
    const b = await makeTab();
    requestSent(b, xhr("x3"));
    expect(b.tab.inflightRequestCount).toBe(1);
    b.fire("render-process-gone", {}, { reason: "crashed", exitCode: 139 });
    expect(b.tab.inflightRequestCount).toBe(0);
    // 清掉之后新进程里的请求照常记
    requestSent(b, xhr("x4"));
    expect(b.tab.inflightRequestCount).toBe(1);
  });

  it("不是我们杀的 render-process-gone 照旧当崩溃处理", async () => {
    const h = await makeTab();
    h.fire("render-process-gone", {}, { reason: "crashed", exitCode: 139 });
    expect((h.tab as any).crashed).toBe(true);
    expect(h.hookFns.onCrashed).toHaveBeenCalledTimes(1);
    expect(h.tab.discarded).toBe(false);
  });

  it("探测之后、动手之前被用过 → touched，不杀", async () => {
    const h = await makeTab();
    const probe = await h.tab.probeForDiscard();
    h.tab.touch((h.tab.lastUsedAt as number) + 1);
    expect(h.tab.discardNow(probe)).toEqual({ ok: false, reason: "touched" });
    expect(h.wc.forcefullyCrashRenderer).not.toHaveBeenCalled();
    expect(h.tab.discarded).toBe(false);
  });

  it("动手前再复核一遍豁免（探测之后开始加载了）", async () => {
    const h = await makeTab();
    const probe = await h.tab.probeForDiscard();
    h.st.loading = true;
    expect(h.tab.discardNow(probe)).toEqual({ ok: false, reason: "loading" });
    expect(h.wc.forcefullyCrashRenderer).not.toHaveBeenCalled();
  });

  it("没有 probe / probe 不 ok → 不杀", async () => {
    const h = await makeTab();
    expect(h.tab.discardNow(undefined as never)).toEqual({ ok: false, reason: "touched" });
    expect(h.tab.discardNow({ ok: false } as never)).toEqual({ ok: false, reason: "touched" });
    expect(h.wc.forcefullyCrashRenderer).not.toHaveBeenCalled();
  });

  it("这个 Electron 没有 forcefullyCrashRenderer → unsupported，状态不变", async () => {
    const h = await makeTab();
    const probe = await h.tab.probeForDiscard();
    h.wc.forcefullyCrashRenderer = undefined;
    expect(h.tab.discardNow(probe)).toEqual({ ok: false, reason: "unsupported" });
    expect(h.tab.discarded).toBe(false);
  });

  it("杀进程的调用抛错 → 回滚标记，CDP 仍可用", async () => {
    const h = await makeTab();
    const probe = await h.tab.probeForDiscard();
    h.wc.forcefullyCrashRenderer.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(h.tab.discardNow(probe)).toEqual({ ok: false, reason: "kill-failed" });
    expect(h.tab.discarded).toBe(false);
    expect((h.tab as any).cdpReady).toBe(true);
  });

  it("看门狗：到点渲染进程还活着（杀没杀掉）→ 撤销标记", async () => {
    const h = await makeTab();
    await h.discard();
    expect(h.pendingTimer(2000)).toBe(true);
    h.fireTimer(2000);
    expect(h.tab.discarded).toBe(false);
    expect((h.tab as any).cdpReady).toBe(true);
  });

  it("看门狗：进程其实已经没了（只是事件没到）→ 保持已回收，下次使用会 reload", async () => {
    const h = await makeTab();
    await h.discard();
    h.st.pid = 0;
    h.st.crashed = true;
    h.fireTimer(2000);
    expect(h.tab.discarded).toBe(true);
  });

  it("事件按时到达：看门狗被清掉，不会事后误撤销", async () => {
    const h = await makeTab();
    await h.discard();
    h.killedEventArrives();
    expect(h.pendingTimer(2000)).toBe(false);
  });

  it("销毁标签时清掉看门狗；等杀进程事件的唤醒不会被永远挂住", async () => {
    const h = await makeTab();
    await h.discard();
    const woke = h.tab.wake();
    h.tab.destroy();
    expect(h.pendingTimer(2000)).toBe(false);
    await expect(woke).resolves.toBe(false);
  });
});

describe("wake：复活", () => {
  /** 唤醒里的加载结束：停止加载并发 did-stop-loading */
  const loadFinishes = (h: Awaited<ReturnType<typeof makeTab>>) => {
    h.st.loading = false;
    h.fire("did-stop-loading");
  };

  it("没被回收：什么都不做，返回 false", async () => {
    const h = await makeTab();
    await expect(h.tab.wake()).resolves.toBe(false);
    expect(h.wc.reload).not.toHaveBeenCalled();
  });

  it("GET 页：reload（不用 loadURL，不新增历史）→ 加载结束后唤醒完成；info 不再带 discarded；闲置时间重算", async () => {
    const h = await makeTab();
    await h.discard();
    h.killedEventArrives();
    h.tab.touch(1);
    const p = h.tab.wake();
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalledTimes(1));
    expect(h.wc.loadURL).toHaveBeenCalledTimes(1); // 只有构造时的 about:blank
    expect(h.info().discarded).toBeUndefined();
    loadFinishes(h);
    await expect(p).resolves.toBe(true);
    expect(h.tab.lastUsedAt).toBeGreaterThan(1);
  });

  it("静默：唤醒引起的 did-finish-load 不写「页面加载完成」；平时的加载完成照写", async () => {
    const h = await makeTab();
    await h.discard();
    h.killedEventArrives();
    const p = h.tab.wake();
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalled());
    h.fire("did-finish-load");
    loadFinishes(h);
    await p;
    expect(h.hookFns.onLoaded).not.toHaveBeenCalled();
    h.fire("did-finish-load");
    expect(h.hookFns.onLoaded).toHaveBeenCalledTimes(1);
  });

  it("唤醒日志只写主机名：URL 的路径 / 查询里常带 token（评审 r51 P3）", async () => {
    const h = await makeTab({ url: "https://a.test/cb/secret-path?token=abc123#frag" });
    await h.discard();
    h.killedEventArrives();
    const p = h.tab.wake();
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalled());
    loadFinishes(h);
    await p;
    const line = h.logs.find((l) => l.includes("唤醒已回收的标签页"));
    expect(line).toContain("a.test");
    expect(line).not.toContain("secret-path");
    expect(line).not.toContain("abc123");
  });

  it("兜底：回收之后主文档方法变成了非 GET（正常走不到——POST 页本来就不收）：直接 loadURL 同一地址，不 reload（reload 会重新提交 / 卡住）", async () => {
    const h = await makeTab({ url: "https://a.test/result" });
    await h.discard();
    // 主文档是 POST：经 CDP 的 Network 事件记下
    requestSent(h, { requestId: "r1", request: { method: "POST", url: "https://a.test/result", headers: {} } });
    expect(h.tab.mainDocMethod).toBe("POST");
    h.killedEventArrives();
    const p = h.tab.wake();
    await vi.waitFor(() => expect(h.wc.loadURL).toHaveBeenCalledTimes(2));
    expect(h.wc.loadURL).toHaveBeenLastCalledWith("https://a.test/result");
    expect(h.wc.reload).not.toHaveBeenCalled();
    loadFinishes(h);
    await expect(p).resolves.toBe(true);
  });

  it("主文档方法的跟踪：只认主会话的 Document 请求；后来的 GET 会把它改回去；子资源 / 子会话不算", async () => {
    const h = await makeTab();
    const net = (over: Record<string, unknown>, sid = "") => requestSent(h, over, sid);
    net({ request: { method: "POST", url: "https://a.test/x", headers: {} } });
    expect(h.tab.mainDocMethod).toBe("POST");
    net({ type: "Fetch", request: { method: "GET", url: "https://a.test/api", headers: {} } });
    expect(h.tab.mainDocMethod).toBe("POST");
    net({ request: { method: "GET", url: "https://a.test/y", headers: {} } }, "child-session");
    expect(h.tab.mainDocMethod).toBe("POST");
    net({ frameId: "F-iframe", request: { method: "GET", url: "https://a.test/frame", headers: {} } }); // 页内 iframe 的文档不算
    expect(h.tab.mainDocMethod).toBe("POST");
    net({ request: { method: "GET", url: "https://a.test/y", headers: {} } });
    expect(h.tab.mainDocMethod).toBe("GET");
    net({ frameId: "F-iframe", request: { method: "POST", url: "https://a.test/frame", headers: {} } });
    expect(h.tab.mainDocMethod).toBe("GET");
  });

  it("reload 迟迟不结束：到点 stop + loadURL 兜底；兜底结束后唤醒完成", async () => {
    const h = await makeTab();
    await h.discard();
    h.killedEventArrives();
    const p = h.tab.wake();
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalled());
    h.st.loading = true;
    h.fireTimer(10_000);
    await vi.waitFor(() => expect(h.wc.stop).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(h.wc.loadURL).toHaveBeenCalledTimes(2));
    expect(h.wc.loadURL).toHaveBeenLastCalledWith("https://a.test/page");
    loadFinishes(h);
    await expect(p).resolves.toBe(true);
  });

  it("单飞：并发的唤醒共用同一次 reload", async () => {
    const h = await makeTab();
    await h.discard();
    h.killedEventArrives();
    const [a, b, c] = [h.tab.wake(), h.tab.wake(), h.tab.wake()];
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalled());
    loadFinishes(h);
    await expect(Promise.all([a, b, c])).resolves.toEqual([true, true, true]);
    expect(h.wc.reload).toHaveBeenCalledTimes(1);
  });

  it("回收后立刻被用（杀进程的事件还在路上）：等事件落定再 reload，事件不会被当成刚复活的进程又没了", async () => {
    const h = await makeTab();
    await h.discard();
    const p = h.tab.wake();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.wc.reload).not.toHaveBeenCalled();
    h.killedEventArrives();
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalledTimes(1));
    loadFinishes(h);
    await expect(p).resolves.toBe(true);
  });

  it("唤醒途中渲染进程又没了：不死等，直接放行（后续命令自己报错）", async () => {
    const h = await makeTab();
    await h.discard();
    h.killedEventArrives();
    const p = h.tab.wake();
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalled());
    h.fire("render-process-gone", {}, { reason: "crashed", exitCode: 139 });
    await expect(p).resolves.toBe(true);
  });

  it("回收时的滚动位置在加载结束后放回去；位置是 0 就不动；放回去失败不影响唤醒", async () => {
    const h = await makeTab();
    h.evalBox.result = { result: { value: { dirty: false, x: 5, y: 700 } } };
    await h.discard();
    h.killedEventArrives();
    h.wc.executeJavaScript.mockResolvedValueOnce([700, 5000, 800]);
    const p = h.tab.wake();
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalled());
    loadFinishes(h);
    await p;
    expect(h.wc.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(h.wc.executeJavaScript.mock.calls[0][0]).toContain("window.scrollTo(5, 700)");

    const z = await makeTab();
    await z.discard();
    z.killedEventArrives();
    const pz = z.tab.wake();
    await vi.waitFor(() => expect(z.wc.reload).toHaveBeenCalled());
    loadFinishes(z);
    await pz;
    expect(z.wc.executeJavaScript).not.toHaveBeenCalled();

    const f = await makeTab();
    f.evalBox.result = { result: { value: { dirty: false, x: 0, y: 50 } } };
    await f.discard();
    f.killedEventArrives();
    f.wc.executeJavaScript.mockRejectedValueOnce(new Error("页面不让执行"));
    const pf = f.tab.wake();
    await vi.waitFor(() => expect(f.wc.reload).toHaveBeenCalled());
    loadFinishes(f);
    await expect(pf).resolves.toBe(true);
  });

  it("内容还没长到目标高度（SPA 晚渲染）：等一会儿再放一次", async () => {
    const h = await makeTab();
    h.evalBox.result = { result: { value: { dirty: false, x: 0, y: 2000 } } };
    await h.discard();
    h.killedEventArrives();
    // 第一次：滚到了 100、页面总高 900、视口 800 → 够不着 2000
    h.wc.executeJavaScript.mockResolvedValueOnce([100, 900, 800]).mockResolvedValueOnce([2000, 5000, 800]);
    const p = h.tab.wake();
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalled());
    loadFinishes(h);
    await vi.waitFor(() => expect(h.pendingTimer(500)).toBe(true));
    h.fireTimer(500);
    await expect(p).resolves.toBe(true);
    expect(h.wc.executeJavaScript).toHaveBeenCalledTimes(2);
  });

  it("唤醒途中标签被销毁：返回 false，不抛", async () => {
    const h = await makeTab();
    await h.discard();
    h.killedEventArrives();
    const p = h.tab.wake();
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalled());
    h.tab.destroy();
    await expect(p).resolves.toBe(false);
  });

  it("唤醒进行中：标签有 waking 豁免，不会又被回收", async () => {
    const h = await makeTab();
    await h.discard();
    h.killedEventArrives();
    const p = h.tab.wake();
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalled());
    expect(h.tab.discardBlockers()).toContain("waking");
    loadFinishes(h);
    await p;
    expect(h.tab.discardBlockers()).not.toContain("waking");
  });

  // ── 唤醒的收尾要重建 CDP 会话（真 Electron e2e 抓到的缺陷：用户在面板里点开的唤醒没有 AI 操作跟着来，cdpReady 一直为假，
  //    标签带着 cdp-not-ready 豁免、从此再也回收不了）──

  /** 走完一次唤醒：触发 reload、新渲染进程起来、加载结束 */
  const wakeFully = async (h: Awaited<ReturnType<typeof makeTab>>) => {
    h.killedEventArrives();
    const p = h.tab.wake();
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalled());
    h.st.pid = 5151; // 新的渲染进程
    h.st.crashed = false;
    loadFinishes(h);
    return p;
  };

  it("唤醒收尾重建 CDP：wake 完成时 cdpReady 已为真、豁免里没有 cdp-not-ready——不需要任何 AI 操作", async () => {
    const h = await makeTab();
    await h.discard();
    expect((h.tab as any).cdpReady).toBe(false);
    h.sent.length = 0;
    await expect(wakeFully(h)).resolves.toBe(true);
    expect((h.tab as any).cdpReady).toBe(true);
    expect(h.tab.discardBlockers()).toEqual([]);
    // 会话是真的重建了（与崩溃重载后的自愈同一条路：各域重新 enable），不是只改了个标志位
    expect(h.sent.filter((s) => s.method === "Page.enable")).toHaveLength(1);
    expect(h.sent.filter((s) => s.method === "Network.enable")).toHaveLength(1);
  });

  // 评审 r55 待验证项：回收 / 崩溃重载时 debugger 没掉线（`isAttached()` 仍为真），重建会话 = 重新 `#setupSession`，
  // 上一轮注册的新文档脚本还在——不先摘掉就每唤醒一次多叠一份（页内脚本幂等、叠了不出错，代价是每个新文档多跑一遍；
  // `setRecordValues` 又只摘得掉最新一份的编号，旧份永远留着。评审 r56 订正：并不会让新文档「按旧配置起」）
  it("唤醒重建会话：先摘掉上一轮注册的页内脚本（新文档脚本）、再注册新的，不叠两份；摘除失败（旧编号已不在）也照常重新注册", async () => {
    const h = await makeTab();
    expect([...(h.tab as any).scriptIds.entries()]).toEqual([["main", "pgs-1"]]); // 构造时注册的那一份
    await h.discard();
    h.sent.length = 0;
    await expect(wakeFully(h)).resolves.toBe(true);
    const scriptCmds = h.sent.filter((x) => /ScriptToEvaluateOnNewDocument$/.test(x.method));
    expect(scriptCmds.map((x) => x.method)).toEqual([
      "Page.removeScriptToEvaluateOnNewDocument",
      "Page.addScriptToEvaluateOnNewDocument",
    ]);
    expect(scriptCmds[0]!.params).toEqual({ identifier: "pgs-1" });
    expect([...(h.tab as any).scriptIds.entries()]).toEqual([["main", "pgs-2"]]);

    // 再回收一圈，这次摘除命令失败（命令抛错：会话 / 页面正在销毁等）：不影响唤醒，新编号照常登记
    await h.discard();
    const real = h.wc.debugger.sendCommand.getMockImplementation() as (m: string, p: any) => Promise<unknown>;
    h.wc.debugger.sendCommand.mockImplementation(async (method: string, params: any) => {
      if (method === "Page.removeScriptToEvaluateOnNewDocument") throw new Error("No script with given id found");
      return real(method, params);
    });
    await expect(wakeFully(h)).resolves.toBe(true);
    expect((h.tab as any).cdpReady).toBe(true);
    expect([...(h.tab as any).scriptIds.entries()]).toEqual([["main", "pgs-3"]]);
  });

  /** 按命令序列算「存活的新文档脚本注册」：add 登记、remove 摘掉；构造时那一份（pgs-1）在 `h.sent` 之前，手动给出 */
  const liveScriptIds = (h: Awaited<ReturnType<typeof makeTab>>, initial: string[]): string[] => {
    const live = new Set(initial);
    let seq = initial.length;
    for (const c of h.sent) {
      if (c.method === "Page.addScriptToEvaluateOnNewDocument") live.add(`pgs-${++seq}`);
      else if (c.method === "Page.removeScriptToEvaluateOnNewDocument") live.delete(c.params.identifier);
    }
    return [...live];
  };

  it("回收 → 唤醒 → 切录制配置：整个过程里存活的新文档脚本注册始终只有一份——唤醒摘旧、setRecordValues 摘的正是最新一份，没有旧份残留（评审 r56 P3-5）", async () => {
    const h = await makeTab();
    await h.discard();
    await wakeFully(h);
    expect(liveScriptIds(h, ["pgs-1"])).toEqual(["pgs-2"]); // 唤醒：摘 pgs-1、加 pgs-2
    await h.tab.setRecordValues(true);
    expect(liveScriptIds(h, ["pgs-1"])).toEqual(["pgs-3"]); // 摘的是 pgs-2（最新一份）、加 pgs-3
    expect([...(h.tab as any).scriptIds.entries()]).toEqual([["main", "pgs-3"]]);
    await h.tab.setRecordValues(false);
    expect(liveScriptIds(h, ["pgs-1"])).toEqual(["pgs-4"]);
  });

  it("debugger 真掉线后重新 attach：换代、scriptIds 清空，不拿旧会话的编号去摘；同一代内的会话重建仍摘旧的（评审 r57 P3-4）", async () => {
    const h = await makeTab();
    expect((h.tab as any).debuggerEpoch).toBe(1); // 构造时的首次 attach
    expect([...(h.tab as any).scriptIds.entries()]).toEqual([["main", "pgs-1"]]);
    h.sent.length = 0;
    h.st.attached = false; // debugger 掉线（真 Electron 里还会有 detach 事件把 cdpReady 置假）
    (h.tab as any).cdpReady = false;
    await h.tab.ensureCdp(); // 自愈：isAttached() 为假 → 真的新 attach
    expect((h.tab as any).debuggerEpoch).toBe(2);
    // 旧会话的 pgs-1 随会话消失，新会话重新登记：没有 remove（新会话里的编号重新数，拿 pgs-1 去摘可能撞上别的脚本）
    expect(h.sent.filter((x) => x.method === "Page.removeScriptToEvaluateOnNewDocument")).toEqual([]);
    expect([...(h.tab as any).scriptIds.entries()]).toEqual([["main", "pgs-2"]]);
    // 对照：debugger 没掉线的会话重建（崩溃重载 / 回收后唤醒）不换代、仍摘旧的
    (h.tab as any).cdpReady = false;
    h.sent.length = 0;
    await h.tab.ensureCdp();
    expect((h.tab as any).debuggerEpoch).toBe(2);
    expect(h.sent.filter((x) => x.method === "Page.removeScriptToEvaluateOnNewDocument").map((x) => x.params)).toEqual([{ identifier: "pgs-2" }]);
    expect([...(h.tab as any).scriptIds.entries()]).toEqual([["main", "pgs-3"]]);
  });

  it("唤醒后的标签可以被再次回收（回收 → 唤醒 → 再回收，一整圈）", async () => {
    const h = await makeTab();
    await h.discard();
    await wakeFully(h);
    await h.discard(); // 里面断言 probe 与 discardNow 都 ok
    expect(h.wc.forcefullyCrashRenderer).toHaveBeenCalledTimes(2);
    expect(h.tab.discarded).toBe(true);
  });

  it("重建 CDP 失败不让唤醒失败：wake 仍返回 true、页面已回来；cdpReady 仍为假，记一行日志；下一次 ensureCdp 会再试并成功", async () => {
    const h = await makeTab();
    await h.discard();
    const real = h.wc.debugger.sendCommand.getMockImplementation() as (m: string, p: any) => Promise<unknown>;
    let broken = true;
    h.wc.debugger.sendCommand.mockImplementation(async (method: string, params: any) => {
      if (broken && method === "Page.enable") throw new Error("target closed");
      return real(method, params);
    });
    await expect(wakeFully(h)).resolves.toBe(true);
    expect((h.tab as any).cdpReady).toBe(false);
    expect(h.tab.discardBlockers()).toContain("cdp-not-ready");
    expect(h.logs.some((l) => l.includes("唤醒后重建 CDP 会话失败") && l.includes("target closed"))).toBe(true);
    broken = false;
    await h.tab.ensureCdp();
    expect((h.tab as any).cdpReady).toBe(true);
    expect(h.tab.discardBlockers()).toEqual([]);
  });

  it("唤醒进行中并发的 ensureCdp 等的是同一次：醒来时 CDP 已就绪，不会再重建第二遍", async () => {
    const h = await makeTab();
    await h.discard();
    h.killedEventArrives();
    h.sent.length = 0;
    const p = h.tab.wake();
    const q = h.tab.ensureCdp();
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalled());
    h.st.pid = 5151;
    h.st.crashed = false;
    loadFinishes(h);
    await Promise.all([p, q]);
    expect((h.tab as any).cdpReady).toBe(true);
    expect(h.sent.filter((s) => s.method === "Page.enable")).toHaveLength(1);
  });

  it("没被回收过的标签：ensureCdp 不重建（就绪就什么也不做），wake 也不发任何命令", async () => {
    const h = await makeTab();
    h.sent.length = 0;
    await h.tab.ensureCdp();
    await expect(h.tab.wake()).resolves.toBe(false);
    expect(h.sent).toEqual([]);
  });
});

describe("守卫：被回收的标签上任何 CDP 调用都先唤醒", () => {
  it("ensureCdp：先唤醒（reload）、等加载结束，再往下走", async () => {
    const h = await makeTab();
    await h.discard();
    h.killedEventArrives();
    let settled = false;
    const p = h.tab.ensureCdp().then(
      () => (settled = true),
      () => (settled = true),
    );
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(settled).toBe(false);
    h.st.loading = false;
    h.fire("did-stop-loading");
    await p;
    expect(settled).toBe(true);
    expect(h.tab.discarded).toBe(false);
  });

  it("send：先唤醒、重建会话，再发原来的命令", async () => {
    const h = await makeTab();
    await h.discard();
    h.killedEventArrives();
    h.sent.length = 0;
    const p = h.tab.send("Runtime.evaluate", { expression: "1+1" });
    await vi.waitFor(() => expect(h.wc.reload).toHaveBeenCalledTimes(1));
    expect(h.sent.find((s) => s.params?.expression === "1+1")).toBeUndefined();
    h.st.loading = false;
    h.fire("did-stop-loading");
    await p.catch(() => {});
    expect(h.sent.some((s) => s.params?.expression === "1+1")).toBe(true);
  });

  it("已回收 / CDP 没就绪的标签上，覆盖层 / 归因 flag 这类页内调用什么都不做：不发命令、不把标签唤醒（评审 r51 P2-1：否则会话里每次 AI 动作都会顺手唤醒所有已回收标签）", async () => {
    const h = await makeTab();
    await h.discard();
    h.killedEventArrives();
    h.sent.length = 0;
    await h.tab.overlayHide();
    await h.tab.overlaySetActive(true, "AI 正在操作");
    await h.tab.overlayShowAction({ point: { x: 1, y: 1 }, rect: null, label: "点击", kind: "click" } as never);
    await h.tab.setAI(false);
    expect(h.sent).toEqual([]);
    expect(h.wc.reload).not.toHaveBeenCalled();
    expect(h.tab.discarded).toBe(true);
    // CDP 没就绪（崩溃重载 / debugger 掉线）：isoContexts 里是旧上下文，同样不发
    const g = await makeTab();
    (g.tab as any).cdpReady = false;
    g.sent.length = 0;
    await g.tab.overlayHide();
    await g.tab.setAI(false);
    expect(g.sent).toEqual([]);
    // 正常标签照常发（守卫没有误伤）
    const n = await makeTab();
    n.sent.length = 0;
    await n.tab.overlayHide();
    expect(n.sent.some((s) => s.method === "Runtime.evaluate" && s.params.contextId === MAIN_CTX)).toBe(true);
  });

  it("没被回收的标签：ensureCdp / send 不受影响（不 reload）", async () => {
    const h = await makeTab();
    await h.tab.send("Runtime.evaluate", { expression: "1" });
    expect(h.wc.reload).not.toHaveBeenCalled();
  });
});

describe("touch / osPid", () => {
  it("touch：带时间就用它，不带用 tab 的时钟；构造时已记一次", async () => {
    const h = await makeTab();
    expect(Number.isFinite(h.tab.lastUsedAt)).toBe(true);
    h.tab.touch(12345);
    expect(h.tab.lastUsedAt).toBe(12345);
    h.tab.touch();
    expect(h.tab.lastUsedAt).toBeGreaterThan(12345);
  });

  it("osPid：渲染进程号；wc 已销毁 / 没这个 API → 0", async () => {
    const h = await makeTab();
    expect(h.tab.osPid()).toBe(4242);
    h.wc.getOSProcessId = undefined;
    expect(h.tab.osPid()).toBe(0);
    h.st.destroyed = true;
    expect(h.tab.osPid()).toBe(0);
  });
});
