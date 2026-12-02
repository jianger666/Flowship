/* eslint-disable @typescript-eslint/no-explicit-any -- 假 tab / 假 webContents / 假 electron 与被测 .mjs 无类型声明，any 是刻意的 */
/**
 * 「清除登录数据」修复（electron-app/browser/clear-data.mjs + index.mjs 的 `browser:clearBrowsingData`）。
 *
 * 现象（真机探针实测）：清除返回的瞬间 cookie / localStorage / sessionStorage 都是空的，但还开着的页面里 JS 没停——
 * 内存 token + 续期心跳 / 状态回写会在 1～2 秒内把 HttpOnly 登录 cookie 与 localStorage 写回、30 秒后落盘，刷新页面仍是登录状态。
 * 修法：清除前先让持久档案里的 http(s) 标签「停下」（about:blank），清完再回原地址，并把多出来的两条历史修剪掉。
 *
 * 夹具按探针里实测的 Chromium 行为拟真：
 *  - 页面带 beforeunload（有用户激活）时，`loadURL("about:blank")` 没人 `preventDefault` 就 ERR_ABORTED、页面原地不动（探针 C1）；
 *  - 导航会截掉当前下标之后的历史（前进栈丢失，探针 C4）；`removeEntryAtIndex` 不能删当前条目；
 *  - 历史栈有上限（Chromium `kMaxSessionHistoryEntries` = 50）：满了再提交一条就挤掉一条旧的（夹具简化为挤最旧的一条；真 Chromium 先挤最老的「可跳过」条目、
 *    没有才挤最老的，落点相同；第 39 轮评审 P3-1；真 Electron 里 `clear-login-data.cjs` 的 `full-stack-armed` 钉着这个值）。
 *  - 夹具开关 `emitNavigateOnCommit`（提交后发 did-navigate）/ `asyncRestoreCommit`（恢复导航异步提交）默认关，用例按需打开（第 40 轮评审 P3-1）。
 * 「登出态真的不被写回」这件事只有真 Electron 能证明，见 scripts/browser-e2e/clear-login-data.cjs。
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  collectClearTargets,
  countUnhaltedTabs,
  expectedLandingIndex,
  haltTabsForClear,
  isClearTarget,
  MAX_NAV_ENTRIES,
  pruneClearHistory,
  resumeTabsAfterClear,
  watchLateLanding,
} from "../electron-app/browser/clear-data.mjs";
import { createBrowserManager } from "../electron-app/browser/index.mjs";
import { BROWSER_PARTITION } from "../electron-app/browser/tab.mjs";

const BLANK = "about:blank";
const ORIGIN = "http://x.test";
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

// ───────────────────────── 夹具：假 webContents（带历史栈）/ 假 tab ─────────────────────────

class FakeWc extends EventEmitter {
  entries: { url: string }[];
  active: number;
  destroyedFlag = false;
  /** 页面带 beforeunload：没人 preventDefault 就 ERR_ABORTED */
  hasBeforeUnload = false;
  /** 终止（loadURL about:blank）永不返回：模拟卡死的页面 */
  hangHalt = false;
  /** 终止的前 N 次直接 ERR_FAILED：模拟「上一次被拦下的 beforeunload 还没结算」（探针 D，Tab 没跟踪到的残留） */
  failHaltTimes = 0;
  /** 返回 true 期间终止直接 ERR_FAILED：模拟「Tab 上挂着的对话框没回答之前，新导航进不去」（探针 D1） */
  blockWhile: () => boolean = () => false;
  /** 恢复（loadURL 原地址）：已提交但 Promise 永不 resolve（慢站点） */
  hangRestore = false;
  /**
   * 挂着没落地的导航目标（hangHalt 时记着 about:blank）：真 Chromium 里渲染进程在忙（长任务 / 断点暂停）时，
   * 浏览器侧发起的导航会一直悬着，等页面缓过来才落地（真机探针：约 4 秒后落到 about:blank；`wc.stop()` 取消不了它）——审代码 r28 P2-5
   */
  pendingNav: string | null = null;
  /** 页面缓过来：悬着的导航此刻落地，并像真 wc 一样发 did-navigate */
  unblock() {
    if (this.pendingNav === null) return;
    const url = this.pendingNav;
    this.pendingNav = null;
    this.commit(url);
    this.emit("did-navigate", {}, url);
  }
  /**
   * Chromium 每个标签的历史条目上限：满了再提交一条就挤掉一条旧的（夹具简化为挤最旧的一条；真 Chromium 先挤最老的「可跳过」条目、没有才挤最老的，落点相同）。
   * 此前夹具不裁头、测不到满栈——第 39 轮评审 P3-1
   */
  maxEntries = MAX_NAV_ENTRIES;
  /** 为真：每次提交导航后同步发 did-navigate（真 Electron 就是这样；夹具默认不发，落地事件由用例的 `unblock()` / `emit` 自己安排——第 40 轮评审 P3-1） */
  emitNavigateOnCommit = false;
  /**
   * 为真：恢复导航（loadURL 非 about:blank）到下一个微任务才提交——真 Electron 里发起导航到提交之间 `getURL()` 还是旧值（about:blank），期间别的监听看到的仍是空白页；
   * 夹具默认同步提交，第二条监听看见 url 已变就不动了，证明不了「同一次落地被恢复了两遍」（第 40 轮评审 P3-1）
   */
  asyncRestoreCommit = false;
  loads: string[] = [];
  /** 终止那一刻 will-prevent-unload 监听数（证明「终止期间确实挂了」） */
  listenersDuringHalt: number[] = [];

  constructor(urls: string[], active = urls.length - 1) {
    super();
    this.entries = urls.map((url) => ({ url }));
    this.active = active;
  }

  isDestroyed = () => this.destroyedFlag;
  getURL = () => this.entries[this.active]?.url ?? "";

  commit(url: string) {
    this.entries.splice(this.active + 1); // 导航截掉前进栈
    this.entries.push({ url });
    this.active = this.entries.length - 1;
    while (this.entries.length > this.maxEntries) {
      this.entries.shift();
      this.active -= 1;
    }
  }

  loadURL = vi.fn((url: string): Promise<void> => {
    this.loads.push(url);
    if (url === BLANK) {
      this.listenersDuringHalt.push(this.listenerCount("will-prevent-unload"));
      if (this.hangHalt) {
        this.pendingNav = BLANK;
        return new Promise<void>(() => {});
      }
      if (this.blockWhile() || this.failHaltTimes > 0) {
        if (this.failHaltTimes > 0) this.failHaltTimes -= 1;
        return Promise.reject(Object.assign(new Error("ERR_FAILED (-2)"), { code: "ERR_FAILED" }));
      }
      if (this.hasBeforeUnload) {
        const ev = { prevented: false, preventDefault() { this.prevented = true; } };
        this.emit("will-prevent-unload", ev);
        if (!ev.prevented) return Promise.reject(Object.assign(new Error("ERR_ABORTED (-3)"), { code: "ERR_ABORTED" }));
      }
      this.commit(url);
      if (this.emitNavigateOnCommit) this.emit("did-navigate", {}, url);
      return Promise.resolve();
    }
    if (this.asyncRestoreCommit) {
      return Promise.resolve().then(() => {
        this.commit(url);
        if (this.emitNavigateOnCommit) this.emit("did-navigate", {}, url);
      });
    }
    this.commit(url);
    if (this.emitNavigateOnCommit) this.emit("did-navigate", {}, url);
    return this.hangRestore ? new Promise<void>(() => {}) : Promise.resolve();
  });

  navigationHistory = {
    getActiveIndex: () => this.active,
    length: () => this.entries.length,
    getEntryAtIndex: (i: number) => this.entries[i] ?? null,
    removeEntryAtIndex: (i: number) => {
      if (i === this.active || i < 0 || i >= this.entries.length) return false;
      this.entries.splice(i, 1);
      if (i < this.active) this.active -= 1;
      return true;
    },
  };
}

class FakeTab {
  id = "t1";
  partition: string = BROWSER_PARTITION;
  incognito = false;
  destroyed = false;
  /** 真 Tab 的挂起对话框（CDP 接管后 beforeunload / alert / confirm / prompt 都落在这里） */
  pendingDialog: { type: string } | null = null;
  /** 真 Tab 的 answerDialog：同步摘掉挂起状态再发 CDP */
  // 与真 Tab.answerDialog 同签名（调用方会传 3 个参数）；假实现只需要摘掉挂起状态
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  answerDialog = vi.fn(async (_accept: boolean, _text?: string, _opts?: { by?: string }) => {
    this.pendingDialog = null;
    return { handled: true, dialog: null };
  });
  loadUrlByUser = vi.fn((u: string) => this.wc.loadURL(u));
  constructor(public wc: FakeWc) {}
  get url() {
    return this.wc.getURL();
  }
}

const urls = (wc: FakeWc) => wc.entries.map((e) => e.url.replace(ORIGIN, ""));
/** 探针里的典型栈：Tab 的初始空白条目 + 三个页面，当前在最后一个（登录页） */
const typical = () => new FakeWc([BLANK, `${ORIGIN}/p1`, `${ORIGIN}/p2`, `${ORIGIN}/`], 3);

// ───────────────────────── 夹具自检 ─────────────────────────

describe("夹具自检：与探针实测的 Chromium 行为一致", () => {
  it("带 beforeunload 的页面：没人放行时 loadURL(about:blank) 被 ERR_ABORTED，页面原地不动（探针 C1）", async () => {
    const wc = typical();
    wc.hasBeforeUnload = true;
    await expect(wc.loadURL(BLANK)).rejects.toMatchObject({ code: "ERR_ABORTED" });
    expect(wc.getURL()).toBe(`${ORIGIN}/`);
  });

  it("历史栈有上限：满了再提交一条，最旧的从头部挤掉、新条目的下标停在 49（不是前一条 + 1）；没满时下标 = 前一条 + 1（第 39 轮评审 P3-1）", () => {
    const full = new FakeWc(Array.from({ length: MAX_NAV_ENTRIES }, (_, i) => `${ORIGIN}/n${i}`));
    expect(full.active).toBe(MAX_NAV_ENTRIES - 1);
    full.commit(BLANK);
    expect(full.entries).toHaveLength(MAX_NAV_ENTRIES);
    expect(full.active).toBe(MAX_NAV_ENTRIES - 1);
    expect(urls(full)[0]).toBe("/n1"); // 最旧的 n0 被挤掉
    expect(full.getURL()).toBe(BLANK);
    const notFull = new FakeWc([`${ORIGIN}/a`, `${ORIGIN}/b`]);
    notFull.commit(BLANK);
    expect(notFull.active).toBe(2);
    expect(notFull.entries).toHaveLength(3);
  });

  it("导航截掉前进栈（探针 C4）；removeEntryAtIndex 不能删当前条目", () => {
    const wc = new FakeWc([BLANK, `${ORIGIN}/p1`, `${ORIGIN}/p2`], 1);
    void wc.loadURL(`${ORIGIN}/new`);
    expect(urls(wc)).toEqual([BLANK, "/p1", "/new"]);
    expect(wc.navigationHistory.removeEntryAtIndex(wc.active)).toBe(false);
  });
});

// ───────────────────────── 谁要处理 ─────────────────────────

describe("isClearTarget / collectClearTargets：只处理持久档案里可能持有登录态的页面", () => {
  const tabAt = (url: string, over: Partial<FakeTab> = {}) => {
    const tab = new FakeTab(new FakeWc([BLANK, url], 1));
    Object.assign(tab, over);
    return tab;
  };

  it("持久档案的 http / https 页面 → 处理", () => {
    expect(isClearTarget(tabAt("https://a.example/x"))).toBe(true);
    expect(isClearTarget(tabAt("http://localhost:3000/"))).toBe(true);
  });

  it("不处理：无痕 / 非持久 partition / 已销毁 / wc 已销毁", () => {
    expect(isClearTarget(tabAt("https://a.example/", { incognito: true }))).toBe(false);
    expect(isClearTarget(tabAt("https://a.example/", { partition: "flowship-incognito-t-1" }))).toBe(false);
    expect(isClearTarget(tabAt("https://a.example/", { destroyed: true }))).toBe(false);
    const dead = tabAt("https://a.example/");
    dead.wc.destroyedFlag = true;
    expect(isClearTarget(dead)).toBe(false);
  });

  it("不处理：空白页 / 错误页 / 非 http(s) 协议 / Flowship 自身地址 / 取不到 url", () => {
    expect(isClearTarget(tabAt(BLANK))).toBe(false);
    expect(isClearTarget(tabAt("chrome-error://chromewebdata/"))).toBe(false);
    expect(isClearTarget(tabAt("file:///etc/passwd"))).toBe(false);
    expect(isClearTarget(tabAt("https://flowship.local/"), undefined)).toBe(true); // 没传 isAppUrl 就不知道它是应用自身
    expect(isClearTarget(tabAt("https://flowship.local/"), { isAppUrl: (u: string) => u.includes("flowship.local") })).toBe(false);
    expect(isClearTarget(null)).toBe(false);
    // 取 url 时抛（wc 在这期间被销毁）：走到 url 检查才抛，所以 partition 要给对
    expect(isClearTarget({ partition: BROWSER_PARTITION, get url() { throw new Error("boom"); }, wc: {} })).toBe(false);
  });

  it("collectClearTargets：跨会话收集，过滤掉非目标；入参缺 tabs / 不可迭代都不抛", () => {
    const a = tabAt("https://a.example/");
    const b = tabAt("https://b.example/");
    const inc = tabAt("https://inc.example/", { incognito: true });
    const blank = tabAt(BLANK);
    const out = collectClearTargets([{ tabs: [a, inc] }, { tabs: [blank, b] }, {}, null as any]);
    expect(out).toEqual([a, b]);
    expect(collectClearTargets(undefined as never)).toEqual([]); // 故意传非法入参：主进程里 sessions 可能为空
  });
});

// ───────────────────────── 终止 ─────────────────────────

describe("haltTabsForClear：让页面停下", () => {
  it("正常页面：导航到 about:blank；记下清除前的地址与历史下标", async () => {
    const wc = typical();
    const [rec] = await haltTabsForClear([new FakeTab(wc)]);
    expect(wc.getURL()).toBe(BLANK);
    expect(rec).toMatchObject({ url: `${ORIGIN}/`, idx: 3, outcome: "ok" });
  });

  it("页面带 beforeunload：终止期间挂了 will-prevent-unload 强制放行；终止后监听摘掉，不留尾巴", async () => {
    const wc = typical();
    wc.hasBeforeUnload = true;
    const [rec] = await haltTabsForClear([new FakeTab(wc)]);
    expect(rec.outcome).toBe("ok");
    expect(wc.getURL()).toBe(BLANK);
    expect(wc.listenersDuringHalt).toEqual([1]); // 终止那一刻确实挂着
    expect(wc.listenerCount("will-prevent-unload")).toBe(0); // 之后摘干净
  });

  it("卡死的页面：到点就放弃（不拖住清除），监听同样摘掉；记录仍交回（恢复阶段会补救）", async () => {
    const wc = typical();
    wc.hangHalt = true;
    const t0 = Date.now();
    const [rec] = await haltTabsForClear([new FakeTab(wc)], { timeoutMs: 20 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(rec.outcome).toBe("timeout");
    expect(wc.listenerCount("will-prevent-unload")).toBe(0);
  });

  it("r28 P2-5（探针新发现）：页面正挂着 alert / confirm / prompt → 不终止：一次 loadURL 都不发（真机实测硬终止会让对话框再也答不了），记 dialog-pending，页面原地不动，也绝不替用户答它", async () => {
    for (const type of ["alert", "confirm", "prompt"]) {
      const wc = typical();
      const tab = new FakeTab(wc);
      tab.pendingDialog = { type };
      const log = vi.fn();
      const [rec] = await haltTabsForClear([tab], { log });
      expect(rec, type).toMatchObject({ url: `${ORIGIN}/`, idx: 3, outcome: "dialog-pending" });
      expect(wc.loadURL, type).not.toHaveBeenCalled();
      expect(wc.listenerCount("will-prevent-unload"), type).toBe(0);
      expect(wc.getURL(), type).toBe(`${ORIGIN}/`);
      expect(tab.answerDialog, type).not.toHaveBeenCalled();
      expect(log.mock.calls.some(([m]) => String(m).includes(type)), type).toBe(true);
    }
  });

  it("挂着的是 beforeunload 不算：它本来就是「离开页面」的确认，照旧先确认掉再终止（不进 dialog-pending）", async () => {
    const wc = typical();
    const tab = new FakeTab(wc);
    tab.pendingDialog = { type: "beforeunload" };
    const [rec] = await haltTabsForClear([tab]);
    expect(rec.outcome).toBe("ok");
    expect(tab.answerDialog).toHaveBeenCalledWith(true, undefined, { by: "user" });
    expect(wc.getURL()).toBe(BLANK);
  });

  it("挂着对话框的标签不挡其它标签：同一批里别的页面照常终止", async () => {
    const stuckWc = typical();
    const stuck = new FakeTab(stuckWc);
    stuck.pendingDialog = { type: "confirm" };
    const goodWc = typical();
    const recs = await haltTabsForClear([stuck, new FakeTab(goodWc)]);
    expect(recs.map((r) => r.outcome)).toEqual(["dialog-pending", "ok"]);
    expect(goodWc.getURL()).toBe(BLANK);
  });

  it("loadURL 被拒（页面仍在原地）：记 error，不抛，其它标签不受影响", async () => {
    const bad = typical();
    bad.loadURL.mockImplementationOnce(() => Promise.reject(Object.assign(new Error("x"), { code: "ERR_BLOCKED_BY_CLIENT" })));
    const good = typical();
    const recs = await haltTabsForClear([new FakeTab(bad), new FakeTab(good)]);
    expect(recs[0].outcome).toBe("error:ERR_BLOCKED_BY_CLIENT");
    expect(bad.getURL()).toBe(`${ORIGIN}/`);
    expect(recs[1].outcome).toBe("ok");
    expect(good.getURL()).toBe(BLANK);
  });

  describe("页面刚被 beforeunload 拦过一次导航（探针 D：Tab 上留着没结算的离开确认框，新导航会 ERR_FAILED）", () => {
    // 数 loadURL 的调用而不是 wc.loads：mockImplementationOnce 会绕过夹具里记录 loads 的真实现
    const blankLoads = (wc: FakeWc) => wc.loadURL.mock.calls.filter(([u]) => u === BLANK).length;

    it("Tab 上挂着 beforeunload → 先确认掉（确认 = 离开页面）再终止，一次就成、不走重试（探针 D2）", async () => {
      const wc = typical();
      const tab = new FakeTab(wc);
      tab.pendingDialog = { type: "beforeunload" };
      wc.blockWhile = () => tab.pendingDialog !== null;
      const [rec] = await haltTabsForClear([tab]);
      expect(tab.answerDialog).toHaveBeenCalledTimes(1);
      expect(tab.answerDialog).toHaveBeenCalledWith(true, undefined, { by: "user" });
      expect(rec.outcome).toBe("ok");
      expect(blankLoads(wc)).toBe(1);
      expect(wc.getURL()).toBe(BLANK);
    });

    it("挂着的是页面的 confirm / alert / prompt → 绝不替用户点（可能是「确定删除全部？」）、也不去发终止导航（真机实测会让它再也答不了），页面原地不动", async () => {
      for (const type of ["confirm", "alert", "prompt"]) {
        const wc = typical();
        const tab = new FakeTab(wc);
        tab.pendingDialog = { type };
        wc.blockWhile = () => tab.pendingDialog !== null;
        const [rec] = await haltTabsForClear([tab], { timeoutMs: 80, retryDelaysMs: [5, 5] });
        expect(tab.answerDialog, type).not.toHaveBeenCalled();
        expect(wc.loadURL, type).not.toHaveBeenCalled();
        expect(rec.outcome, type).toBe("dialog-pending");
        expect(wc.getURL(), type).toBe(`${ORIGIN}/`);
      }
    });

    it("Tab 没跟踪到的残留（没有 pendingDialog 但仍 ERR_FAILED）：在时限内重试，等它结算后终止成功（探针 D3）", async () => {
      const wc = typical();
      wc.failHaltTimes = 2;
      const tab = new FakeTab(wc);
      const [rec] = await haltTabsForClear([tab], { retryDelaysMs: [5, 5, 5] });
      expect(rec.outcome).toBe("ok");
      expect(blankLoads(wc)).toBe(3);
      expect(wc.getURL()).toBe(BLANK);
      expect(wc.listenerCount("will-prevent-unload")).toBe(0);
    });

    it("一直 ERR_FAILED：重试次数有界、到点放弃，不会挂住清除；监听照样摘干净", async () => {
      const wc = typical();
      wc.failHaltTimes = 999;
      const t0 = Date.now();
      const [rec] = await haltTabsForClear([new FakeTab(wc)], { timeoutMs: 120, retryDelaysMs: [5, 5, 5] });
      expect(Date.now() - t0).toBeLessThan(1500);
      expect(rec.outcome).toBe("error:ERR_FAILED");
      expect(blankLoads(wc)).toBe(4); // 1 次 + 3 次重试
      expect(wc.listenerCount("will-prevent-unload")).toBe(0);
    });

    it("重试预算被时限截断：下一次等待会越过截止时间就不等了", async () => {
      const wc = typical();
      wc.failHaltTimes = 999;
      await haltTabsForClear([new FakeTab(wc)], { timeoutMs: 40, retryDelaysMs: [5, 5000] });
      expect(blankLoads(wc)).toBe(2); // 第二次重试要等 5s、越过 40ms 的截止时间 → 放弃
    });

    it("只有 ERR_FAILED 重试：别的失败（例如被用户另一次导航顶掉的 ERR_ABORTED）重试只会和用户抢导航", async () => {
      const wc = typical();
      wc.loadURL.mockImplementationOnce(() => Promise.reject(Object.assign(new Error("x"), { code: "ERR_ABORTED" })));
      const [rec] = await haltTabsForClear([new FakeTab(wc)], { retryDelaysMs: [5, 5] });
      expect(rec.outcome).toBe("error:ERR_ABORTED");
      expect(blankLoads(wc)).toBe(1);
    });

    it("answerDialog 抛错：日志记一笔、不抛，终止流程继续", async () => {
      const wc = typical();
      const tab = new FakeTab(wc);
      tab.pendingDialog = { type: "beforeunload" };
      tab.answerDialog.mockRejectedValueOnce(new Error("CDP 断了"));
      const log = vi.fn();
      const [rec] = await haltTabsForClear([tab], { log });
      expect(log).toHaveBeenCalledWith(expect.stringContaining("确认离开提示出错"));
      expect(rec.outcome).toBe("ok"); // 没有 blockWhile：终止本身能成
    });

    it("tab 没有 answerDialog / pendingDialog（假对象）也不抛", async () => {
      const wc = typical();
      const tab = new FakeTab(wc) as any;
      tab.answerDialog = undefined;
      tab.pendingDialog = { type: "beforeunload" };
      const [rec] = await haltTabsForClear([tab]);
      expect(rec.outcome).toBe("ok");
    });
  });

  it("wc 方法同步抛错：不抛出来，日志记一笔", async () => {
    const wc = typical();
    wc.getURL = () => {
      throw new Error("Object has been destroyed");
    };
    const log = vi.fn();
    const [rec] = await haltTabsForClear([new FakeTab(wc)], { log });
    expect(rec.outcome).toMatch(/^error:/);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("终止页面出错"));
  });

  it("多个标签并发终止；已销毁的标签被滤掉；非数组入参 = 空", async () => {
    const a = typical();
    const b = typical();
    const dead = new FakeTab(typical());
    dead.destroyed = true;
    const recs = await haltTabsForClear([new FakeTab(a), dead, new FakeTab(b)]);
    expect(recs).toHaveLength(2);
    expect(a.getURL()).toBe(BLANK);
    expect(b.getURL()).toBe(BLANK);
    await expect(haltTabsForClear(undefined as any)).resolves.toEqual([]);
  });
});

// ───────────────────────── 恢复 + 修剪 ─────────────────────────

describe("countUnhaltedTabs（r28 P2-6）：终止没成功、页面还停在原地的标签——它们里的 JS 没停，登录态仍可能被写回", () => {
  it("终止成功 → 不算；超时 / 被拒 / 挂着对话框没去终止，且页面还在原地 → 算", async () => {
    const ok = new FakeTab(typical());
    const hung = typical();
    hung.hangHalt = true;
    const hungTab = new FakeTab(hung);
    const rejected = typical();
    rejected.loadURL.mockImplementationOnce(() => Promise.reject(Object.assign(new Error("x"), { code: "ERR_BLOCKED_BY_CLIENT" })));
    const rejectedTab = new FakeTab(rejected);
    const dialogTab = new FakeTab(typical());
    dialogTab.pendingDialog = { type: "alert" };
    const halted = await haltTabsForClear([ok, hungTab, rejectedTab, dialogTab], { timeoutMs: 15 });
    expect(halted.map((r) => r.outcome)).toEqual(["ok", "timeout", "error:ERR_BLOCKED_BY_CLIENT", "dialog-pending"]);
    expect(countUnhaltedTabs(halted)).toBe(3);
  });

  it("不算：已停在 about:blank（回执晚到，恢复阶段会补救）/ 用户在这期间自己换了页 / 标签已销毁 / 取 url 抛错", async () => {
    const mk = () => {
      const wc = typical();
      wc.hangHalt = true;
      return new FakeTab(wc);
    };
    const landed = mk();
    const navigatedAway = mk();
    const dead = mk();
    const throwing = mk();
    const halted = await haltTabsForClear([landed, navigatedAway, dead, throwing], { timeoutMs: 15 });
    landed.wc.commit(BLANK);
    navigatedAway.wc.commit(`${ORIGIN}/elsewhere`);
    dead.destroyed = true;
    Object.defineProperty(throwing, "url", {
      get() {
        throw new Error("boom");
      },
    });
    expect(countUnhaltedTabs(halted)).toBe(0);
  });

  it("入参缺失 / 记录里没有地址（取地址时就失败了）→ 0，不抛", () => {
    expect(countUnhaltedTabs(undefined as any)).toBe(0);
    expect(countUnhaltedTabs([{ tab: new FakeTab(typical()), url: "", outcome: "error:x" }])).toBe(0);
  });
});

describe("watchLateLanding（r28 P2-5）：终止超时、导航悬着的标签——迟到落到 about:blank 时补一次恢复", () => {
  const hung = async () => {
    const wc = typical();
    wc.hangHalt = true;
    const tab = new FakeTab(wc);
    const halted = await haltTabsForClear([tab], { timeoutMs: 15 });
    return { wc, tab, halted };
  };

  it("迟到的导航落到 about:blank → 回到原地址，历史修剪成与清除前一致（后退栈原样）；监听用完即摘", async () => {
    const { wc, tab, halted } = await hung();
    expect(halted[0].outcome).toBe("timeout");
    expect(resumeTabsAfterClear(halted)).toBe(0); // 恢复阶段它还在原地、没落地
    expect(watchLateLanding(halted)).toBe(1);
    expect(wc.listenerCount("did-navigate")).toBe(1);
    wc.unblock(); // 页面缓过来：悬着的 about:blank 终于落地
    expect(tab.loadUrlByUser).toHaveBeenCalledWith(`${ORIGIN}/`);
    await flush();
    expect(wc.getURL()).toBe(`${ORIGIN}/`);
    expect(urls(wc)).toEqual([BLANK, "/p1", "/p2", "/"]);
    expect(wc.listenerCount("did-navigate")).toBe(0);
  });

  it("落到的不是 about:blank（用户 / 页面自己又导航了，旧文档已不在）→ 不碰；监听同样摘掉", async () => {
    const { wc, tab, halted } = await hung();
    watchLateLanding(halted);
    wc.pendingNav = null; // 悬着的导航被新导航顶掉了
    wc.commit(`${ORIGIN}/elsewhere`);
    wc.emit("did-navigate", {}, `${ORIGIN}/elsewhere`);
    expect(tab.loadUrlByUser).not.toHaveBeenCalled();
    expect(wc.getURL()).toBe(`${ORIGIN}/elsewhere`);
    expect(wc.listenerCount("did-navigate")).toBe(0);
  });

  it("用户在这期间手动回退到更早的初始空白条目（也是 did-navigate、也停在 about:blank，但不是我们那次导航的落地）→ 不把用户拉回原页；监听摘掉（第 38 轮评审 P3-5）", async () => {
    const { wc, tab, halted } = await hung();
    const log = vi.fn();
    watchLateLanding(halted, { log });
    wc.pendingNav = null; // 用户的回退把悬着的导航顶掉了
    wc.active = 0; // 回到 Tab 的初始空白条目（清除前页面在下标 3，我们的 about:blank 落地应在下标 4）
    wc.emit("did-navigate", {}, BLANK);
    expect(tab.loadUrlByUser).not.toHaveBeenCalled();
    expect(wc.getURL()).toBe(BLANK);
    expect(wc.listenerCount("did-navigate")).toBe(0);
    expect(log.mock.calls.some(([m]) => String(m).includes("不是我们那次 about:blank 的迟到落地"))).toBe(true);
  });

  /** 历史栈已满的卡死页：50 条、当前在最后一条（下标 49），终止的 about:blank 导航悬着 */
  const fullHung = async () => {
    const wc = new FakeWc([BLANK, ...Array.from({ length: MAX_NAV_ENTRIES - 2 }, (_, i) => `${ORIGIN}/n${i}`), `${ORIGIN}/`]);
    wc.hangHalt = true;
    const tab = new FakeTab(wc);
    const halted = await haltTabsForClear([tab], { timeoutMs: 15 });
    return { wc, tab, halted };
  };

  it("expectedLandingIndex：没满 = idx + 1；栈中间也是 idx + 1；满栈且在最后一条（idx = 49）= 49（最旧一条被挤掉）", () => {
    expect(expectedLandingIndex(0)).toBe(1);
    expect(expectedLandingIndex(3)).toBe(4);
    expect(expectedLandingIndex(MAX_NAV_ENTRIES - 2)).toBe(MAX_NAV_ENTRIES - 1);
    expect(expectedLandingIndex(MAX_NAV_ENTRIES - 1)).toBe(MAX_NAV_ENTRIES - 1);
  });

  it("历史栈已满（50 条、当前在最后一条）：迟到的 about:blank 把最旧一条挤掉、落地下标仍是 49（= idx）——照样是我们那次导航，要恢复，不能停在空白页（第 39 轮评审 P3-1）", async () => {
    const { wc, tab, halted } = await fullHung();
    expect(halted[0]).toMatchObject({ outcome: "timeout", idx: MAX_NAV_ENTRIES - 1 });
    const log = vi.fn();
    expect(watchLateLanding(halted, { log })).toBe(1);
    wc.unblock(); // 落地：50 条栈再提交一条，最旧的 BLANK 被挤掉，about:blank 在 49
    expect(wc.active).toBe(MAX_NAV_ENTRIES - 1);
    expect(tab.loadUrlByUser).toHaveBeenCalledWith(`${ORIGIN}/`);
    expect(log.mock.calls.some(([m]) => String(m).includes("不是我们那次 about:blank 的迟到落地"))).toBe(false);
    await flush();
    expect(wc.getURL()).toBe(`${ORIGIN}/`);
    expect(wc.listenerCount("did-navigate")).toBe(0);
  });

  it("满栈时用户手动回退到更早的条目（下标 0，不是 49）→ 仍然不把用户拉回原页", async () => {
    const { wc, tab, halted } = await fullHung();
    watchLateLanding(halted);
    wc.pendingNav = null; // 用户的回退把悬着的导航顶掉了
    wc.active = 0; // 栈里最旧的条目恰好是 about:blank（Tab 的初始空白）
    wc.emit("did-navigate", {}, BLANK);
    expect(tab.loadUrlByUser).not.toHaveBeenCalled();
    expect(wc.listenerCount("did-navigate")).toBe(0);
  });

  it("同一个标签连清两次、第一次的监听还没摘：后来者顶掉前一条——监听数仍是 1，同一次落地只恢复一次（第 39 轮评审 P3-1；第 40 轮评审 P3-1：用异步提交证明真的只发了一次恢复导航，不只看监听数）", async () => {
    const { wc, tab, halted } = await hung();
    expect(watchLateLanding(halted)).toBe(1);
    expect(watchLateLanding(halted)).toBe(1); // 第二次清除：同一个标签又盯一遍
    expect(wc.listenerCount("did-navigate")).toBe(1);
    // 真 Electron 里提交晚于发起：第二条监听若还在，看到的仍是空白页、会再发一次恢复。夹具默认同步提交，第二条看见 url 已变就不动，
    // 回退去重只会让上面的监听数变 2，证明不了「同一次落地真被恢复了两遍」——所以这里用异步提交
    wc.asyncRestoreCommit = true;
    wc.unblock();
    expect(tab.loadUrlByUser).toHaveBeenCalledTimes(1);
    expect(wc.loads.filter((u) => u !== BLANK)).toEqual([`${ORIGIN}/`]);
    await flush();
    expect(urls(wc)).toEqual([BLANK, "/p1", "/p2", "/"]);
    expect(wc.listenerCount("did-navigate")).toBe(0);
    // 摘干净之后再盯：登记已清，不会拆到别人的监听
    const again = await hung();
    expect(watchLateLanding(again.halted)).toBe(1);
    expect(again.wc.listenerCount("did-navigate")).toBe(1);
  });

  it("连清两次、第二次页面缓过来（终止一次就成）：旧监听在新一轮终止之前就拆掉——第二轮自己的 about:blank 提交不会触发它、在清存储之前把页面拉回原址（第 40 轮评审 P3-1）", async () => {
    const { wc, tab, halted } = await hung(); // 第一轮：页面忙、终止超时，清除前下标 3
    expect(watchLateLanding(halted)).toBe(1);
    expect(wc.listenerCount("did-navigate")).toBe(1);
    // 第二次清除：页面缓过来，悬着的那次导航被新一轮的终止顶掉、不会再单独落地；真 Chromium 每次提交导航都发 did-navigate
    wc.hangHalt = false;
    wc.pendingNav = null;
    wc.emitNavigateOnCommit = true;
    const halted2 = await haltTabsForClear([tab]);
    expect(halted2[0]).toMatchObject({ outcome: "ok", idx: 3 });
    expect(wc.getURL()).toBe(BLANK);
    // 此刻（终止刚成功、还没清存储）：旧监听若还在，已经在上面那次 about:blank 提交时——下标 4 = 旧 idx + 1，对得上——把页面拉回了原址
    expect(tab.loadUrlByUser).not.toHaveBeenCalled();
    expect(wc.listenerCount("did-navigate")).toBe(0);
    // 清存储之后才由本轮的恢复阶段还回去：恰好一次
    expect(resumeTabsAfterClear(halted2)).toBe(1);
    expect(tab.loadUrlByUser).toHaveBeenCalledTimes(1);
    expect(wc.getURL()).toBe(`${ORIGIN}/`);
    // 第二轮终止成功 = 第一轮悬着的那次导航已被顶掉、不会再单独落地：不再盯（staleWatch 只给「没能顶掉」的结局续命；第 41 轮评审 P3-3）
    expect(halted2[0]).toMatchObject({ staleWatch: true });
    expect(watchLateLanding(halted2)).toBe(0);
    expect(wc.listenerCount("did-navigate")).toBe(0);
  });

  it.each<[string, { outcome: string; blank?: boolean; noOn?: boolean }]>([
    ["终止成功（ok）", { outcome: "ok" }],
    ["页面挂着对话框、没去终止（dialog-pending）", { outcome: "dialog-pending" }],
    ["终止被拒（error:…）", { outcome: "error:ERR_BLOCKED_BY_CLIENT" }],
    ["终止超时、但此刻标签已在空白页", { outcome: "timeout", blank: true }],
    ["wc 没有 on（取不到事件接口）", { outcome: "timeout", noOn: true }],
  ])("上一轮留下的监听，本轮不盯这个标签也必须拆掉——不能因为 continue 把它漏在那里：%s（第 40 轮评审 P3-1）", async (_label, opt) => {
    const { wc, tab, halted } = await hung();
    expect(watchLateLanding(halted)).toBe(1);
    expect(wc.listenerCount("did-navigate")).toBe(1);
    if (opt.blank) {
      wc.pendingNav = null;
      wc.commit(BLANK); // 导航已经落地：标签此刻就在空白页
    }
    if (opt.noOn) (wc as unknown as { on: unknown }).on = undefined;
    // 直接喂一条本轮记录给 watchLateLanding（绕开 haltTabsForClear 开头的拆除，单独钉它自己这一步）
    expect(watchLateLanding([{ tab, url: `${ORIGIN}/`, idx: 3, outcome: opt.outcome }])).toBe(0);
    expect(wc.listenerCount("did-navigate")).toBe(0);
  });

  it.each<[string, "dialog" | "rejected"]>([
    ["第二轮页面挂着 alert、没去终止（dialog-pending）", "dialog"],
    ["第二轮终止被拒（error:ERR_BLOCKED_BY_CLIENT）", "rejected"],
  ])(
    "连清两次、第二轮没能顶掉第一轮悬着的导航：它之后才落地——第二轮接着盯，落地后恢复原址、恰好一次，不留空白页：%s（第 41 轮评审 P3-3）",
    async (_label, kind) => {
      const { wc, tab, halted } = await hung(); // 第一轮：页面忙、终止超时、导航悬着，清除前下标 3
      expect(watchLateLanding(halted)).toBe(1);
      // 第二轮：那次导航仍悬着（页面还没缓过来），这一轮自己没能 / 没去终止
      if (kind === "dialog") tab.pendingDialog = { type: "alert" };
      else wc.loadURL.mockImplementationOnce(() => Promise.reject(Object.assign(new Error("x"), { code: "ERR_BLOCKED_BY_CLIENT" })));
      const halted2 = await haltTabsForClear([tab], { timeoutMs: 15 });
      expect(halted2[0]).toMatchObject({
        idx: 3,
        outcome: kind === "dialog" ? "dialog-pending" : "error:ERR_BLOCKED_BY_CLIENT",
        staleWatch: true, // 开头拆掉了第一轮留下的监听
      });
      expect(wc.listenerCount("did-navigate")).toBe(0); // 旧监听在第二轮开头就拆了（免得第二轮自己的提交误触发它）
      expect(resumeTabsAfterClear(halted2)).toBe(0); // 页面还在原地（悬着的导航没落地）
      // 第二轮不是超时，但上一轮留过监听 → 接着盯同一次落地（此前这里不盯：监听已拆、本轮又不挂新的，导航之后落地就永远停在空白页）
      expect(watchLateLanding(halted2)).toBe(1);
      expect(wc.listenerCount("did-navigate")).toBe(1);
      // 对话框随旧文档卸载而消失（真 Tab 靠 CDP 的 closed 事件摘掉）；页面缓过来，第一轮悬着的 about:blank 落地
      tab.pendingDialog = null;
      wc.unblock();
      expect(tab.loadUrlByUser).toHaveBeenCalledTimes(1);
      expect(tab.loadUrlByUser).toHaveBeenCalledWith(`${ORIGIN}/`);
      await flush();
      expect(wc.getURL()).toBe(`${ORIGIN}/`);
      expect(urls(wc)).toEqual([BLANK, "/p1", "/p2", "/"]);
      expect(wc.listenerCount("did-navigate")).toBe(0);
    },
  );

  it("第二轮也没发起终止、但上一轮压根没留监听（第一轮就是 dialog-pending / 被拒，没有悬着的导航）：不盯——staleWatch 缺省就不续命（第 41 轮评审 P3-3）", async () => {
    const wc = typical();
    const tab = new FakeTab(wc);
    tab.pendingDialog = { type: "alert" };
    const halted = await haltTabsForClear([tab]); // 第一轮：dialog-pending，没发导航、没挂监听
    expect(halted[0].outcome).toBe("dialog-pending");
    expect(halted[0].staleWatch).toBeUndefined();
    const halted2 = await haltTabsForClear([tab]); // 第二轮：同样 dialog-pending；这回开头也没有旧监听可拆
    expect(halted2[0].staleWatch).toBeUndefined();
    expect(watchLateLanding(halted2)).toBe(0);
    expect(wc.listenerCount("did-navigate")).toBe(0);
  });

  it("下标核对只在能取到下标时才做：取不到（假 wc 没有 getActiveIndex）行为同以前——落在 about:blank 就恢复", async () => {
    const { wc, tab, halted } = await hung();
    watchLateLanding(halted);
    // 去掉 getActiveIndex：activeIndexOf 取到 -1，不做下标核对（恢复经 loadUrlByUser 发起，历史修剪另算）
    (wc.navigationHistory as { getActiveIndex?: unknown }).getActiveIndex = undefined;
    wc.unblock();
    expect(tab.loadUrlByUser).toHaveBeenCalledWith(`${ORIGIN}/`);
  });

  it("落地 / 恢复时标签挂着页面自己的 alert / confirm / prompt → 不硬发导航（终止那一步只在开头查过一次对话框）；beforeunload 不算，照常恢复", async () => {
    for (const type of ["alert", "confirm", "prompt"]) {
      const { wc, tab, halted } = await hung();
      watchLateLanding(halted);
      tab.pendingDialog = { type };
      wc.unblock();
      expect(tab.loadUrlByUser, type).not.toHaveBeenCalled();
      expect(wc.listenerCount("did-navigate")).toBe(0);
    }
    // 恢复阶段同一个函数：已经停在 about:blank 的标签挂着对话框，也不去硬导航
    const landed = typical();
    const dlgTab = new FakeTab(landed);
    const halted = await haltTabsForClear([dlgTab]);
    expect(landed.getURL()).toBe(BLANK); // 终止生效
    dlgTab.pendingDialog = { type: "confirm" };
    expect(resumeTabsAfterClear(halted)).toBe(0);
    expect(dlgTab.loadUrlByUser).not.toHaveBeenCalled();
    // beforeunload 不是页面在等用户回答的对话框，不拦
    dlgTab.pendingDialog = { type: "beforeunload" };
    expect(resumeTabsAfterClear(halted)).toBe(1);
  });

  it("只盯「终止超时」的：终止成功 / 被拒 / 挂着对话框没去终止的，都不挂监听", async () => {
    const ok = typical();
    const rejected = typical();
    rejected.loadURL.mockImplementationOnce(() => Promise.reject(Object.assign(new Error("x"), { code: "ERR_BLOCKED_BY_CLIENT" })));
    const dlgWc = typical();
    const dlgTab = new FakeTab(dlgWc);
    dlgTab.pendingDialog = { type: "alert" };
    const halted = await haltTabsForClear([new FakeTab(ok), new FakeTab(rejected), dlgTab]);
    expect(watchLateLanding(halted)).toBe(0);
    for (const w of [ok, rejected, dlgWc]) expect(w.listenerCount("did-navigate")).toBe(0);
  });

  it("已经停在 about:blank 的（resume 会处理）/ 标签已销毁 → 不盯", async () => {
    const landed = await hung();
    landed.wc.commit(BLANK);
    const dead = await hung();
    dead.tab.destroyed = true;
    expect(watchLateLanding([...landed.halted, ...dead.halted])).toBe(0);
  });

  it("到时限仍没落地：监听摘掉，不无限挂着", async () => {
    const { wc, halted } = await hung();
    vi.useFakeTimers();
    try {
      expect(watchLateLanding(halted, { watchMs: 1000 })).toBe(1);
      expect(wc.listenerCount("did-navigate")).toBe(1);
      vi.advanceTimersByTime(999);
      expect(wc.listenerCount("did-navigate")).toBe(1);
      vi.advanceTimersByTime(1);
      expect(wc.listenerCount("did-navigate")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("补救出错（loadUrlByUser 抛）只记日志、不外抛，监听照样摘掉；fake wc 没有 on / removeListener 就跳过", async () => {
    const { wc, tab, halted } = await hung();
    tab.loadUrlByUser.mockImplementation(() => {
      throw new Error("boom");
    });
    const log = vi.fn();
    watchLateLanding(halted, { log });
    expect(() => wc.unblock()).not.toThrow();
    expect(log.mock.calls.some(([m]) => String(m).includes("迟到落地后恢复页面出错"))).toBe(true);
    expect(wc.listenerCount("did-navigate")).toBe(0);
    const bare = { tab: { id: "x", destroyed: false, partition: BROWSER_PARTITION, incognito: false, url: "http://x.test/", wc: { isDestroyed: () => false } }, url: "http://x.test/", idx: 0, outcome: "timeout" };
    expect(watchLateLanding([bare])).toBe(0);
    expect(watchLateLanding(undefined as any)).toBe(0);
  });
});

describe("resumeTabsAfterClear：回到原地址，后退栈原样", () => {
  it("终止 → 恢复 → 修剪：历史栈与当前下标复原（探针 C3）；经 loadUrlByUser 发起（登记浏览器发起令牌）", async () => {
    const wc = typical();
    const tab = new FakeTab(wc);
    const halted = await haltTabsForClear([tab]);
    expect(resumeTabsAfterClear(halted)).toBe(1);
    expect(tab.loadUrlByUser).toHaveBeenCalledWith(`${ORIGIN}/`);
    await flush();
    expect(urls(wc)).toEqual([BLANK, "/p1", "/p2", "/"]);
    expect(wc.active).toBe(3);
    expect(wc.navigationHistory.length()).toBe(4);
  });

  it("历史栈已满：终止与恢复各挤掉最旧的一条，栈长对不上 idx + 3 → 不修剪（宁可多留 about:blank 与旧同址两条，也不删错）；页面照样回到原地址（第 39 轮评审 P3-1）", async () => {
    const wc = new FakeWc([BLANK, ...Array.from({ length: MAX_NAV_ENTRIES - 2 }, (_, i) => `${ORIGIN}/n${i}`), `${ORIGIN}/`]);
    const tab = new FakeTab(wc);
    const halted = await haltTabsForClear([tab]);
    expect(halted[0]).toMatchObject({ outcome: "ok", idx: MAX_NAV_ENTRIES - 1 });
    expect(resumeTabsAfterClear(halted)).toBe(1);
    await flush();
    expect(wc.getURL()).toBe(`${ORIGIN}/`);
    expect(wc.entries).toHaveLength(MAX_NAV_ENTRIES);
    expect(wc.active).toBe(MAX_NAV_ENTRIES - 1);
    // 栈尾是 [旧页, about:blank, 新页]（没被修剪）；最旧的两条（BLANK、n0）被上限挤掉了
    expect(urls(wc).slice(-3)).toEqual(["/", BLANK, "/"]);
    expect(urls(wc)[0]).toBe("/n1");
  });

  it("带 beforeunload 的页面也能走完整个流程", async () => {
    const wc = typical();
    wc.hasBeforeUnload = true;
    const tab = new FakeTab(wc);
    const halted = await haltTabsForClear([tab]);
    expect(resumeTabsAfterClear(halted)).toBe(1);
    await flush();
    expect(urls(wc)).toEqual([BLANK, "/p1", "/p2", "/"]);
  });

  it("用户停在历史中间（后退过）：前进栈丢失——about:blank 是一次真实导航（已知限制，探针 C4）", async () => {
    const wc = new FakeWc([BLANK, `${ORIGIN}/p1`, `${ORIGIN}/p2`, `${ORIGIN}/`], 2);
    const tab = new FakeTab(wc);
    const halted = await haltTabsForClear([tab]);
    resumeTabsAfterClear(halted);
    await flush();
    expect(urls(wc)).toEqual([BLANK, "/p1", "/p2"]);
    expect(wc.active).toBe(2);
    expect(wc.navigationHistory.length()).toBe(3);
  });

  it("终止没生效（页面还在原地）→ 不动、不计数", async () => {
    const wc = typical();
    wc.hasBeforeUnload = true;
    const tab = new FakeTab(wc);
    const halted = [{ tab, url: `${ORIGIN}/`, idx: 3 }]; // 没经过 halt：页面仍停在原地
    expect(resumeTabsAfterClear(halted)).toBe(0);
    expect(tab.loadUrlByUser).not.toHaveBeenCalled();
    expect(urls(wc)).toEqual([BLANK, "/p1", "/p2", "/"]);
  });

  it("终止超时、但页面在恢复开始前进入了 about:blank：恢复阶段补救，不让标签停在空白页", async () => {
    const wc = typical();
    wc.hangHalt = true;
    const tab = new FakeTab(wc);
    const halted = await haltTabsForClear([tab], { timeoutMs: 15 });
    expect(halted[0].outcome).toBe("timeout");
    wc.commit(BLANK); // 迟到的导航终于提交了
    wc.hangHalt = false;
    expect(resumeTabsAfterClear(halted)).toBe(1);
    expect(wc.getURL()).toBe(`${ORIGIN}/`);
  });

  it("恢复地址被策略拒绝（应用自身地址）→ 不恢复", async () => {
    const wc = typical();
    const tab = new FakeTab(wc);
    const halted = await haltTabsForClear([tab]);
    expect(resumeTabsAfterClear(halted, { isAppUrl: (u: string) => u.startsWith(ORIGIN) })).toBe(0);
    expect(wc.getURL()).toBe(BLANK);
  });

  it("恢复时 tab 已销毁 / loadUrlByUser 同步抛错：不抛，其余标签照常恢复，日志记一笔", async () => {
    const a = new FakeTab(typical());
    const b = new FakeTab(typical());
    const c = new FakeTab(typical());
    const halted = await haltTabsForClear([a, b, c]);
    a.destroyed = true;
    b.loadUrlByUser.mockImplementationOnce(() => {
      throw new Error("Object has been destroyed");
    });
    const log = vi.fn();
    expect(resumeTabsAfterClear(halted, { log })).toBe(1);
    expect(c.wc.getURL()).toBe(`${ORIGIN}/`);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("恢复页面出错"));
  });

  it("没有 loadUrlByUser 的 tab：回退到 wc.loadURL", async () => {
    const wc = typical();
    const tab = new FakeTab(wc) as any;
    tab.loadUrlByUser = undefined;
    const halted = await haltTabsForClear([tab]);
    expect(resumeTabsAfterClear(halted)).toBe(1);
    expect(wc.getURL()).toBe(`${ORIGIN}/`);
  });

  it("页面迟迟不提交（超时）→ 不修剪：宁可多留两条历史，也不在页面没提交时乱删", async () => {
    const wc = typical();
    wc.hangRestore = true;
    const tab = new FakeTab(wc);
    const halted = await haltTabsForClear([tab]);
    resumeTabsAfterClear(halted, { timeoutMs: 15 });
    await new Promise((r) => setTimeout(r, 60));
    expect(wc.navigationHistory.length()).toBe(6); // 原 4 + about:blank + 新页
  });

  it("恢复期间标签 / wc 被销毁 → 页面提交后不再去碰它的历史（不修剪、不抛）", async () => {
    for (const destroy of [(t: FakeTab) => (t.destroyed = true), (t: FakeTab) => (t.wc.destroyedFlag = true)]) {
      const wc = typical();
      const tab = new FakeTab(wc);
      const halted = await haltTabsForClear([tab]);
      const log = vi.fn();
      expect(resumeTabsAfterClear(halted, { log })).toBe(1);
      destroy(tab); // 发起恢复之后、结果落地之前
      await flush();
      expect(wc.navigationHistory.length(), "没有修剪").toBe(6);
      expect(log).not.toHaveBeenCalled();
    }
  });
});

describe("pruneClearHistory：只在栈恰好是 [旧页, about:blank, 新页] 时才删", () => {
  /** 终止 / 恢复之后的典型栈：原下标 3 → 现在 [.., 旧页(3), blank(4), 新页(5)] */
  const afterRestore = () => {
    const wc = typical();
    wc.commit(BLANK);
    wc.commit(`${ORIGIN}/`);
    return wc;
  };

  it("形状对 → 先删 about:blank、再删旧页，返回 true", () => {
    const wc = afterRestore();
    expect(pruneClearHistory(wc, 3)).toBe(true);
    expect(urls(wc)).toEqual([BLANK, "/p1", "/p2", "/"]);
    expect(wc.active).toBe(3);
  });

  it("栈长度对不上（用户在这期间又导航了）→ 不动", () => {
    const wc = afterRestore();
    wc.commit(`${ORIGIN}/more`);
    expect(pruneClearHistory(wc, 3)).toBe(false);
    expect(wc.navigationHistory.length()).toBe(7);
  });

  it("当前条目不是栈顶（用户又后退了）→ 不动", () => {
    const wc = afterRestore();
    wc.active = 4;
    expect(pruneClearHistory(wc, 3)).toBe(false);
    expect(wc.navigationHistory.length()).toBe(6);
  });

  it("新页后面还有前进条目（用户又导航了一次、再后退回新页）→ 不动：当前下标虽然对得上，形状不是「恰好三条」", () => {
    const wc = afterRestore();
    wc.commit(`${ORIGIN}/more`);
    wc.active = 5; // 回到新页：active === idx + 2，但栈长是 idx + 4
    expect(pruneClearHistory(wc, 3)).toBe(false);
    expect(urls(wc)).toEqual([BLANK, "/p1", "/p2", "/", BLANK, "/", "/more"]);
  });

  it("idx+1 不是 about:blank → 不动", () => {
    const wc = afterRestore();
    wc.entries[4].url = `${ORIGIN}/other`;
    expect(pruneClearHistory(wc, 3)).toBe(false);
    expect(wc.navigationHistory.length()).toBe(6);
  });

  it("idx 未知（< 0 / NaN）或 API 不全（旧 Electron / 假 wc）→ 不动、不抛", () => {
    const wc = afterRestore();
    expect(pruneClearHistory(wc, -1)).toBe(false);
    expect(pruneClearHistory(wc, Number.NaN)).toBe(false);
    expect(pruneClearHistory({ navigationHistory: { canGoBack: () => false } }, 3)).toBe(false);
    expect(pruneClearHistory({}, 3)).toBe(false);
    expect(pruneClearHistory(null, 3)).toBe(false);
    expect(wc.navigationHistory.length()).toBe(6);
  });

  it("idx 未知时，哪怕栈凑巧是 [about:blank, 新页]（去掉 idx+1 / idx 会删错条目）也不动", () => {
    const wc = new FakeWc([BLANK, `${ORIGIN}/`], 1);
    expect(pruneClearHistory(wc, -1)).toBe(false);
    expect(urls(wc)).toEqual([BLANK, "/"]);
    expect(wc.active).toBe(1);
  });

  it("removeEntryAtIndex 抛错 → 返回 false，日志记一笔", () => {
    const wc = afterRestore();
    wc.navigationHistory.removeEntryAtIndex = () => {
      throw new Error("boom");
    };
    const log = vi.fn();
    expect(pruneClearHistory(wc, 3, log)).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("修剪历史出错"));
  });
});

// ───────────────────────── 经真 createBrowserManager：browser:clearBrowsingData ─────────────────────────

describe("browser:clearBrowsingData（真 manager + 假 electron）：终止 → 清除 → 恢复", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const makeManager = (opts: { isAppUrl?: (url: string) => boolean } = {}) => {
    const order: string[] = [];
    const wcs: any[] = [];
    class MWc extends EventEmitter {
      inner: FakeWc;
      prefs: Record<string, unknown> = { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true };
      setWindowOpenHandler = vi.fn();
      setAudioMuted = vi.fn();
      destroyedFlag = false;
      isDestroyed = () => this.destroyedFlag;
      isLoading = () => false;
      getTitle = () => "";
      stop = vi.fn();
      getZoomLevel = () => 0;
      getLastWebPreferences = () => this.prefs;
      capturePage = vi.fn(async () => ({ isEmpty: () => true }));
      debugger = { isAttached: () => true, attach: vi.fn(), detach: vi.fn(), on: vi.fn(), sendCommand: vi.fn(async () => ({})) };
      close = vi.fn(() => {
        queueMicrotask(() => {
          this.destroyedFlag = true;
          this.emit("destroyed");
        });
      });
      constructor() {
        super();
        // 空栈起步：真 Tab 创建后会自己 loadURL("about:blank") 产生第一条，之后 navigate 才是第二条
        this.inner = new FakeWc([], -1);
      }
      getURL = () => this.inner.getURL();
      loadURL = vi.fn((url: string) => {
        order.push(`load:${url}`);
        return this.inner.loadURL(url);
      });
      get navigationHistory() {
        return { canGoBack: () => this.inner.active > 0, canGoForward: () => this.inner.active < this.inner.entries.length - 1, ...this.inner.navigationHistory };
      }
    }
    class FakeView {
      webContents: MWc;
      setBounds = vi.fn();
      setVisible = vi.fn();
      setBackgroundColor = vi.fn();
      constructor(o: Record<string, any>) {
        this.webContents = o.webContents ?? new MWc();
        wcs.push(this.webContents);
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
        return makeWin() as never;
      }
    }
    const handlers = new Map<string, (...a: unknown[]) => unknown>();
    const ipcMain = {
      handle: (n: string, f: never) => void handlers.set(n, f),
      on: vi.fn(),
      removeHandler: (n: string) => void handlers.delete(n),
      removeListener: vi.fn(),
    };
    const sessions = new Map<string, Record<string, any>>();
    const fromPartition = vi.fn((name: string) => {
      let s = sessions.get(name);
      if (!s) {
        s = {
          name,
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          setDevicePermissionHandler: vi.fn(),
          on: vi.fn(),
          clearStorageData: vi.fn(async () => void order.push("clearStorageData")),
          clearCache: vi.fn(async () => void order.push("clearCache")),
          clearAuthCache: vi.fn(async () => void order.push("clearAuthCache")),
          closeAllConnections: vi.fn(async () => void order.push("closeAllConnections")),
        };
        sessions.set(name, s);
      }
      return s;
    });
    const logs: string[] = [];
    const manager = createBrowserManager({
      app: { getPath: () => "/tmp" },
      BrowserWindow: FakeWindow,
      WebContentsView: FakeView,
      session: { fromPartition },
      ipcMain,
      getMainWindow: () => makeWin(),
      isAppUrl: opts.isAppUrl ?? (() => false),
      isTrustedIpcSender: () => true,
      log: (m: string) => logs.push(m),
      startPicker: () => ({ cancel() {} }),
    } as never);
    (manager as any).registerIpc();
    const dispatch = (op: string, args: Record<string, unknown>, taskId = "T1") => (manager as any).dispatch(op, args, { taskId, signal: undefined });
    const clear = () => handlers.get("browser:clearBrowsingData")!({}) as Promise<unknown>;
    const tabsOf = (taskId: string) => (manager as any).getSession(taskId).tabs as { wc: MWc; incognito: boolean }[];
    return { manager, dispatch, clear, tabsOf, order, sessions, logs, wcs };
  };

  it("顺序钉死：终止页面 → clearStorageData → clearCache → clearAuthCache → closeAllConnections → 恢复页面；返回 reloadedTabs", async () => {
    const env = makeManager();
    await env.dispatch("navigate", { url: "https://a.example/" });
    env.order.length = 0;
    await expect(env.clear()).resolves.toEqual({ reloadedTabs: 1 });
    expect(env.order).toEqual(["load:about:blank", "clearStorageData", "clearCache", "clearAuthCache", "closeAllConnections", "load:https://a.example/"]);
    await flush();
    const inner = env.tabsOf("T1")[0].wc.inner;
    expect(urls(inner).map((u) => u.replace("https://a.example", ""))).toEqual([BLANK, "/"]); // 历史修剪后与清除前一致
  });

  it("r28 P2-6：有页面没能停下 → 结果里带 skippedTabs（没停下的页面不被说成已处理）；全部停下时结果形状不变（没有 skippedTabs 键）", async () => {
    const env = makeManager();
    await env.dispatch("navigate", { url: "https://a.example/" });
    const [stuck] = env.tabsOf("T1");
    stuck.wc.loadURL.mockImplementationOnce(() => Promise.reject(Object.assign(new Error("x"), { code: "ERR_BLOCKED_BY_CLIENT" })));
    await env.dispatch("tabs", { action: "new" });
    await env.dispatch("navigate", { url: "https://b.example/" });
    // 第一个标签的终止被拒（页面原地不动）；第二个正常终止并恢复
    await expect(env.clear()).resolves.toEqual({ reloadedTabs: 1, skippedTabs: 1 });
    expect(stuck.wc.getURL()).toBe("https://a.example/");
    // 下一次清除这一个正常了：结果回到常规形状
    await expect(env.clear()).resolves.toEqual({ reloadedTabs: 2 });
  });

  it("r28 P2-6：清点在恢复之前——终止超时、但迟到的导航在超时前落了地（页面其实已在 about:blank）：它是被补救重载的，不是「没停下」", async () => {
    const env = makeManager();
    await env.dispatch("navigate", { url: "https://a.example/" });
    const [tab] = env.tabsOf("T1");
    tab.wc.inner.hangHalt = true;
    vi.useFakeTimers();
    try {
      const p = env.clear();
      await vi.advanceTimersByTimeAsync(1000);
      tab.wc.inner.commit(BLANK); // 迟到的导航在 3 秒时限之前落地
      await vi.advanceTimersByTimeAsync(3500);
      // 恢复之后这个标签的地址又变回了原地址：要是先恢复再清点，它会被误数成「没停下」
      await expect(p).resolves.toEqual({ reloadedTabs: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("r28 P2-5（探针新发现）：页面正挂着 alert → 清除不碰它（一次 about:blank 导航都不发，用户之后还能答这个对话框），结果带 skippedTabs", async () => {
    const env = makeManager();
    await env.dispatch("navigate", { url: "https://a.example/" });
    const [tab] = env.tabsOf("T1") as any[];
    tab.pendingDialog = { type: "alert", message: "hold", url: "https://a.example/", since: 0 };
    env.order.length = 0;
    await expect(env.clear()).resolves.toEqual({ reloadedTabs: 0, skippedTabs: 1 });
    expect(env.order).not.toContain("load:about:blank");
    expect(tab.wc.getURL()).toBe("https://a.example/");
  });

  it("r28 P2-5：终止超时的标签，迟到的导航落到空白页 → 经 manager 接线（resume 之后盯着）补一次恢复，不永远停在空白页", async () => {
    const env = makeManager();
    await env.dispatch("navigate", { url: "https://a.example/" });
    const [tab] = env.tabsOf("T1");
    tab.wc.inner.hangHalt = true;
    vi.useFakeTimers();
    try {
      const p = env.clear();
      await vi.advanceTimersByTimeAsync(3500);
      await expect(p).resolves.toEqual({ reloadedTabs: 0, skippedTabs: 1 }); // 恢复阶段它还没落地、仍在原地
      expect(tab.wc.getURL()).toBe("https://a.example/");
      tab.wc.inner.unblock(); // 页面缓过来：悬着的 about:blank 落地（inner 是历史栈夹具；did-navigate 要发在 tab 的 wc 上）
      expect(tab.wc.getURL()).toBe(BLANK);
      tab.wc.emit("did-navigate", {}, BLANK);
      await vi.advanceTimersByTimeAsync(50);
      expect(tab.wc.getURL()).toBe("https://a.example/");
    } finally {
      vi.useRealTimers();
    }
  });

  it("清除步骤失败：照样把页面还回去（不能让标签停在空白页），错误仍抛给渲染进程", async () => {
    const env = makeManager();
    await env.dispatch("navigate", { url: "https://a.example/" });
    env.sessions.get(BROWSER_PARTITION)!.clearStorageData = vi.fn(async () => {
      throw new Error("磁盘忙");
    });
    await expect(env.clear()).rejects.toThrow("磁盘忙");
    expect(env.tabsOf("T1")[0].wc.getURL()).toBe("https://a.example/");
  });

  it("流程中途意外抛出（不在逐步隔离的那几步里）：finally 仍把页面还回去，错误照样抛给渲染进程", async () => {
    const env = makeManager();
    await env.dispatch("navigate", { url: "https://a.example/" });
    // 例外表清除那一段遍历会话扩展——它不在 attempt() 的隔离里；让它抛，模拟任何没想到的异常
    (env.manager as any).getSession("T1").ext = {
      values: () => {
        throw new Error("ext boom");
      },
    };
    await expect(env.clear()).rejects.toThrow("ext boom");
    expect(env.tabsOf("T1")[0].wc.getURL()).toBe("https://a.example/");
  });

  it("Flowship 自身地址的标签不碰：不终止、不恢复（manager 把 isAppUrl 传给了收集阶段）", async () => {
    const env = makeManager({ isAppUrl: (u) => u.startsWith("http://flowship.local") });
    await env.dispatch("navigate", { url: "https://a.example/" });
    const [tab] = env.tabsOf("T1");
    tab.wc.inner.commit("http://flowship.local/board"); // 标签眼下停在应用自己的页面上（导航策略拦的是新导航，不拦这种既成事实）
    tab.wc.loadURL.mockClear();
    await expect(env.clear()).resolves.toEqual({ reloadedTabs: 0 });
    expect(tab.wc.loadURL).not.toHaveBeenCalled();
    expect(tab.wc.getURL()).toBe("http://flowship.local/board");
  });

  it("无痕标签不碰：既不终止也不恢复；空白页标签同样不动；reloadedTabs 只数真正重载的", async () => {
    const env = makeManager();
    await env.dispatch("navigate", { url: "https://a.example/" });
    await env.dispatch("tabs", { action: "new" }); // 空白页标签
    await env.dispatch("tabs", { action: "new", incognito: true });
    await env.dispatch("navigate", { url: "https://inc.example/" }); // 新建后激活的是无痕标签
    const [normal, blank, inc] = env.tabsOf("T1");
    expect(inc.incognito).toBe(true);
    for (const t of [normal, blank, inc]) t.wc.loadURL.mockClear();
    await expect(env.clear()).resolves.toEqual({ reloadedTabs: 1 });
    expect(normal.wc.loadURL.mock.calls.map((c) => c[0])).toEqual([BLANK, "https://a.example/"]);
    expect(blank.wc.loadURL).not.toHaveBeenCalled();
    expect(inc.wc.loadURL).not.toHaveBeenCalled();
    expect(inc.wc.getURL()).toBe("https://inc.example/");
  });

  it("清除作用于整份持久档案：多个任务（会话）里的标签都处理", async () => {
    const env = makeManager();
    await env.dispatch("navigate", { url: "https://a.example/" }, "T1");
    await env.dispatch("navigate", { url: "https://b.example/" }, "T2");
    await expect(env.clear()).resolves.toEqual({ reloadedTabs: 2 });
    await flush();
    expect(env.tabsOf("T1")[0].wc.getURL()).toBe("https://a.example/");
    expect(env.tabsOf("T2")[0].wc.getURL()).toBe("https://b.example/");
  });

  it("单飞：并发的两次调用只跑一轮（共用结果）；这一轮结束后可以再来", async () => {
    const env = makeManager();
    await env.dispatch("navigate", { url: "https://a.example/" });
    const persistent = env.sessions.get(BROWSER_PARTITION)!;
    const [r1, r2] = await Promise.all([env.clear(), env.clear()]);
    expect(r1).toEqual({ reloadedTabs: 1 });
    expect(r2).toBe(r1);
    expect(persistent.clearStorageData).toHaveBeenCalledTimes(1);
    await flush();
    await env.clear();
    expect(persistent.clearStorageData).toHaveBeenCalledTimes(2);
  });

  it("上一轮失败后单飞锁会释放：下一次调用能正常再跑", async () => {
    const env = makeManager();
    await env.dispatch("navigate", { url: "https://a.example/" });
    const persistent = env.sessions.get(BROWSER_PARTITION)!;
    persistent.clearStorageData.mockImplementationOnce(async () => {
      throw new Error("第一次失败");
    });
    await expect(env.clear()).rejects.toThrow("第一次失败");
    await flush();
    await expect(env.clear()).resolves.toEqual({ reloadedTabs: 1 });
  });
});
