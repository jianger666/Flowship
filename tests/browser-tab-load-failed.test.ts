/* eslint-disable @typescript-eslint/no-explicit-any -- 假 electron 对象 / 被测 .mjs 无类型声明，any 是刻意的 */
/**
 * `TabInfo.loadFailed` 的来源：tab.mjs 里 `did-fail-load`（置位）与 `did-start-navigation`（清除）两处接线（第 29 轮评审 P2-E）。
 *
 * 为什么要单测：地址栏记忆靠它分「打开了」和「打不开」——失败的导航也会提交一个错误页，`getURL()` 返回的仍是用户敲的地址、loading 照常变回 false，
 * 渲染侧光看 url / loading 分不出来。以前这两处接线在 tests/ 里没有任何引用，只有手动 e2e（`history-signals.cjs` 的 `state-refused`）会红：
 * 去掉置位它会红，但去掉 `isMainFrame` 守卫（iframe 失败也算整页失败）、`-3` 守卫（被新导航打断也算失败）连 e2e 都不红。
 * 这里用假 webContents 直接触发事件，把「置位的条件」「清除的条件」各自钉死。
 */
import { describe, expect, it, vi } from "vitest";

import { BrowserTab } from "../electron-app/browser/tab.mjs";

type Handler = (...args: any[]) => void;

const makeTab = () => {
  const handlers = new Map<string, Handler[]>();
  const onChange = vi.fn();
  const wc = {
    debugger: {
      isAttached: () => false,
      attach: () => {},
      detach: () => {},
      on: () => {},
      sendCommand: vi.fn(async () => ({})),
    },
    on: vi.fn((ev: string, fn: Handler) => {
      handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
    }),
    setWindowOpenHandler: vi.fn(),
    setAudioMuted: vi.fn(),
    loadURL: vi.fn(async () => {}),
    getURL: () => "http://127.0.0.1:9/typed",
    getTitle: () => "127.0.0.1",
    isLoading: () => false,
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    close: vi.fn(),
  };
  class FakeView {
    webContents = wc;
    setBackgroundColor = vi.fn();
    setBounds = vi.fn();
    setVisible = vi.fn();
  }
  const hooks = new Proxy({ onChange } as Record<string, unknown>, { get: (target, key: string) => target[key] ?? vi.fn() }) as never;
  const tab = new BrowserTab({
    id: "t1",
    WebContentsView: FakeView as never,
    parkingWindow: { contentView: { addChildView: vi.fn(), removeChildView: vi.fn() } },
    pageScripts: { PAGE_WORLD_NAME: "flowship", RECORDER_BINDING: "__rec", buildPageScript: () => "//" } as never,
    isAppUrl: () => false,
    hooks,
  } as any);
  const fire = (ev: string, ...args: unknown[]) => {
    const list = handlers.get(ev) ?? [];
    expect(list.length, `没有人监听 ${ev}`).toBeGreaterThan(0);
    for (const h of list) h(...args);
  };
  const loadFailed = (): boolean | undefined => (tab.info(true) as { loadFailed?: boolean }).loadFailed;
  return { tab, fire, loadFailed, onChange };
};

const ERR_CONNECTION_REFUSED = -102;
const ERR_ABORTED = -3;

describe("did-fail-load：什么情况下算「这个标签打不开」", () => {
  it("没发生过失败：info 里没有 loadFailed 键（普通标签的形状不变）", () => {
    const h = makeTab();
    expect(h.loadFailed()).toBeUndefined();
    expect("loadFailed" in (h.tab.info(true) as object)).toBe(false);
  });

  it("主 frame 真实失败（连接被拒）→ loadFailed 为真，失败详情留在 tab 上，并通知状态推送", () => {
    const h = makeTab();
    h.onChange.mockClear();
    h.fire("did-fail-load", {}, ERR_CONNECTION_REFUSED, "ERR_CONNECTION_REFUSED", "http://127.0.0.1:9/typed", true);
    expect(h.loadFailed()).toBe(true);
    expect(h.tab.lastLoadError).toEqual({ code: ERR_CONNECTION_REFUSED, description: "ERR_CONNECTION_REFUSED", url: "http://127.0.0.1:9/typed" });
    expect(h.onChange).toHaveBeenCalled();
  });

  it.each([-2, -6, -105, -106, -109, -118, -200, -501])("其它真实错误码 %i（主 frame）同样算失败", (code) => {
    const h = makeTab();
    h.fire("did-fail-load", {}, code, "ERR_X", "https://x.example/", true);
    expect(h.loadFailed()).toBe(true);
  });

  it("子 frame 失败（页面里的 iframe / 嵌入内容打不开）不算：整页是好的，不能因此不记用户敲的网址", () => {
    const h = makeTab();
    h.onChange.mockClear();
    h.fire("did-fail-load", {}, ERR_CONNECTION_REFUSED, "ERR_CONNECTION_REFUSED", "https://embedded.example/", false);
    expect(h.loadFailed()).toBeUndefined();
    expect(h.tab.lastLoadError).toBeNull();
    // 不置位，但状态推送照常（页面的 loading 等字段可能随之变）
    expect(h.onChange).toHaveBeenCalled();
  });

  it("ERR_ABORTED（-3）不算：被新导航 / 停止 / will-navigate 拦截打断，不是失败", () => {
    const h = makeTab();
    h.fire("did-fail-load", {}, ERR_ABORTED, "ERR_ABORTED", "http://127.0.0.1:9/typed", true);
    expect(h.loadFailed()).toBeUndefined();
    expect(h.tab.lastLoadError).toBeNull();
  });

  it("-3 只放过「被打断」：之前已经记下的失败不会被后到的 ERR_ABORTED 冲掉", () => {
    const h = makeTab();
    h.fire("did-fail-load", {}, ERR_CONNECTION_REFUSED, "ERR_CONNECTION_REFUSED", "http://127.0.0.1:9/typed", true);
    h.fire("did-fail-load", {}, ERR_ABORTED, "ERR_ABORTED", "http://127.0.0.1:9/typed", true);
    expect(h.loadFailed()).toBe(true);
  });

  it("缺描述 / 缺地址的事件不抛：按空串记", () => {
    const h = makeTab();
    expect(() => h.fire("did-fail-load", {}, ERR_CONNECTION_REFUSED, undefined, undefined, true)).not.toThrow();
    expect(h.tab.lastLoadError).toEqual({ code: ERR_CONNECTION_REFUSED, description: "", url: "" });
  });
});

describe("did-start-navigation：失败标记什么时候清掉", () => {
  const failed = () => {
    const h = makeTab();
    h.fire("did-fail-load", {}, ERR_CONNECTION_REFUSED, "ERR_CONNECTION_REFUSED", "http://127.0.0.1:9/typed", true);
    expect(h.loadFailed()).toBe(true);
    return h;
  };

  it("下一次主 frame 的跨文档导航开始 → 清掉（重敲同一个地址时，新一轮的结果由新一轮的事件说了算）", () => {
    const h = failed();
    h.fire("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(h.loadFailed()).toBeUndefined();
    expect(h.tab.lastLoadError).toBeNull();
    expect(h.tab.navStarted).toBe(1);
  });

  it("子 frame 的导航开始不清（页面里的 iframe 在加载，不代表主页面重新开始了）", () => {
    const h = failed();
    h.fire("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    expect(h.loadFailed()).toBe(true);
    expect(h.tab.navStarted).toBe(0);
  });

  it("同文档导航（hash / pushState）不清：错误页上的锚点跳转不是一次新的加载", () => {
    const h = failed();
    h.fire("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    expect(h.loadFailed()).toBe(true);
    expect(h.tab.navStarted).toBe(0);
  });

  it("加载停止 / 加载完成本身不清：失败页提交后照样会触发它们，标记要留到下一次导航开始", () => {
    const h = failed();
    h.fire("did-stop-loading");
    h.fire("did-finish-load");
    expect(h.loadFailed()).toBe(true);
  });

  it("没有 details（事件形状不对）不抛、也不清", () => {
    const h = failed();
    expect(() => h.fire("did-start-navigation", undefined)).not.toThrow();
    expect(h.loadFailed()).toBe(true);
  });
});
