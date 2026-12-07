/**
 * 会话层的标签回收（session.mjs）：getTab 的使用语义（touch / 唤醒 / 登记给 AI）、前后台切换的计时、闲置快照与豁免汇总、回收的复核顺序。
 *
 * 假 tab + 假 host（与 browser-session.test.ts 同一套路），不碰 electron。真 tab 的回收 / 唤醒见 browser-tab-discard.test.ts。
 */
import { describe, expect, it, vi } from "vitest";

import { createActivityLog } from "../electron-app/browser/activity-log.mjs";
import { BrowserSession } from "../electron-app/browser/session.mjs";

class LifeTab {
  ready = Promise.resolve();
  opener: string | null = null;
  popup = false;
  url = "https://a.test/page";
  title = "页";
  lastUsedAt = 0;
  discarded = false;
  pid = 100;
  ownBlockers: string[] = [];
  probeOk = true;
  hadRecentGesture = vi.fn(() => true);
  touch = vi.fn((at?: number) => {
    this.lastUsedAt = at ?? Date.now();
  });
  wake = vi.fn(async () => {
    this.discarded = false;
    return true;
  });
  discardBlockers = vi.fn(() => [...this.ownBlockers]);
  probeForDiscard = vi.fn(async () => (this.probeOk ? { ok: true, stamp: this.lastUsedAt, scroll: { x: 0, y: 0 } } : { ok: false, reason: "dirty-form" }));
  discardNow = vi.fn(() => {
    this.discarded = true;
    return { ok: true };
  });
  osPid = () => this.pid;
  destroy = vi.fn();
  setInputIgnored = vi.fn(async () => {});
  releaseHeldButtons = vi.fn(async () => {});
  overlaySetActive = vi.fn(async () => {});
  overlayHide = vi.fn(async () => {});
  moveToMain = vi.fn();
  moveToParking = vi.fn();
  setBounds = vi.fn();
  setVisible = vi.fn();
  capturePlaceholder = vi.fn(async () => null);
  constructor(public id: string) {}
  info(isActive: boolean) {
    return { id: this.id, url: this.url, title: this.title, favicon: null, loading: false, canGoBack: false, canGoForward: false, isActive, ...(this.discarded ? { discarded: true } : {}) };
  }
}

/** 没有任何回收相关方法的老式假 tab（模拟其它测试里的 FakeTab） */
class PlainTab {
  ready = Promise.resolve();
  opener: string | null = null;
  url = "https://plain.test/";
  title = "plain";
  destroy = vi.fn();
  setInputIgnored = vi.fn(async () => {});
  moveToMain = vi.fn();
  moveToParking = vi.fn();
  setBounds = vi.fn();
  setVisible = vi.fn();
  constructor(public id: string) {}
  info(isActive: boolean) {
    return { id: this.id, url: this.url, title: this.title, favicon: null, loading: false, canGoBack: false, canGoForward: false, isActive };
  }
}

const makeSession = (TabClass: new (id: string) => LifeTab | PlainTab = LifeTab) => {
  const created: Array<LifeTab | PlainTab> = [];
  const mainWin = { name: "main" };
  const host = {
    createTab: ({ id }: { id: string }) => {
      const t = new TabClass(id);
      created.push(t);
      return t;
    },
    getMainWindow: () => mainWin,
    getParkingWindow: () => ({ name: "parking" }),
    onChange: vi.fn(),
    emitEvent: vi.fn(),
    emitPicked: vi.fn(),
    startPicker: vi.fn(),
  };
  const session = new BrowserSession({ taskId: "task1", host: host as never, activityLog: createActivityLog(), graceMs: 8_000 });
  const tabs = created as LifeTab[];
  return { session, host, tabs };
};

const open = async (h: ReturnType<typeof makeSession>, n = 2) => {
  for (let i = 0; i < n; i++) await h.session.openTab({ activate: i === 0 });
  return h.tabs;
};

describe("getTab：取用 = 使用", () => {
  it("默认 touch；discarded 的开始唤醒并登记给 AI；takeRevived 取走即清空", async () => {
    const h = makeSession();
    const [t1, t2] = await open(h);
    t1.touch.mockClear();
    t2.discarded = true;
    t2.url = "https://docs.test/guide/intro";
    expect(h.session.getTab("t2")).toBe(t2);
    expect(t2.touch).toHaveBeenCalledTimes(1);
    expect(t2.wake).toHaveBeenCalledTimes(1);
    expect(h.session.takeRevived()).toEqual([{ tabId: "t2", host: "docs.test/guide/intro" }]);
    expect(h.session.takeRevived()).toEqual([]);
  });

  it("没被回收的：只 touch，不唤醒、不登记", async () => {
    const h = makeSession();
    const [t1] = await open(h, 1);
    h.session.getTab("t1");
    expect(t1.wake).not.toHaveBeenCalled();
    expect(h.session.takeRevived()).toEqual([]);
  });

  it("缺省 tabId = 激活标签，同样算使用", async () => {
    const h = makeSession();
    const [t1] = await open(h, 1);
    t1.touch.mockClear();
    h.session.getTab();
    expect(t1.touch).toHaveBeenCalledTimes(1);
  });

  it("touch:false 不算使用：不 touch、不唤醒（关标签页用）", async () => {
    const h = makeSession();
    const [, t2] = await open(h);
    t2.touch.mockClear();
    t2.discarded = true;
    h.session.getTab("t2", { touch: false });
    expect(t2.touch).not.toHaveBeenCalled();
    expect(t2.wake).not.toHaveBeenCalled();
    expect(h.session.takeRevived()).toEqual([]);
  });

  it("announce:false（用户自己点开）：唤醒但不登记给 AI", async () => {
    const h = makeSession();
    const [, t2] = await open(h);
    t2.discarded = true;
    h.session.getTab("t2", { announce: false });
    expect(t2.wake).toHaveBeenCalledTimes(1);
    expect(h.session.takeRevived()).toEqual([]);
  });

  it("同一个标签在一次取走前被取用多次，只登记一次（第二次它已经不是 discarded）", async () => {
    const h = makeSession();
    const [, t2] = await open(h);
    t2.discarded = true;
    h.session.getTab("t2");
    h.session.getTab("t2");
    expect(h.session.takeRevived()).toHaveLength(1);
  });

  it("没有 TAB_NOT_FOUND 之外的新错误：找不到照旧抛，且不留下任何登记", async () => {
    const h = makeSession();
    await open(h, 1);
    expect(() => h.session.getTab("t99")).toThrowError(expect.objectContaining({ code: "TAB_NOT_FOUND" }));
    expect(h.session.takeRevived()).toEqual([]);
  });

  it("wake 失败（Promise 被拒）不会冒出未处理的拒绝", async () => {
    const h = makeSession();
    const [, t2] = await open(h);
    t2.discarded = true;
    t2.wake.mockRejectedValueOnce(new Error("boom"));
    const unhandled = vi.fn();
    process.once("unhandledRejection", unhandled);
    h.session.getTab("t2");
    await new Promise((r) => setImmediate(r));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("老式 tab（没有任何回收方法）取用不抛", async () => {
    const h = makeSession(PlainTab);
    await open(h, 1);
    expect(() => h.session.getTab("t1")).not.toThrow();
    expect(h.session.takeRevived()).toEqual([]);
  });
});

describe("坐标类动作与被回收的标签（评审 r51 P3）", () => {
  const act = (h: ReturnType<typeof makeSession>, over: Record<string, unknown>, fn = vi.fn(async () => "done")) =>
    h.session.runAction({ op: "mouse", tabId: "t2", ...over } as never, fn as never).then(() => fn);

  it("AI 经手唤醒了标签、还没确认过新画面：坐标类动作被拒（BAD_ARGS，带怎么办），不执行；非坐标类照常", async () => {
    const h = makeSession();
    const [, t2] = await open(h);
    t2.discarded = true;
    const fn = vi.fn(async () => "done");
    await expect(act(h, { coordinates: true }, fn)).rejects.toMatchObject({ code: "BAD_ARGS", message: expect.stringContaining("browser_screenshot") });
    expect(fn).not.toHaveBeenCalled();
    expect(t2.wake).toHaveBeenCalledTimes(1);
    // 拒绝不吞「已唤醒」登记：下一次坐标类动作（它仍没有取走提示）同样被拒
    expect(h.session.revivedNotes).toHaveLength(1);
    await expect(act(h, { coordinates: true }, fn)).rejects.toMatchObject({ code: "BAD_ARGS" });
    // 非坐标类动作（ref 类 / 键盘 / 滚动）不受影响
    await act(h, { op: "click" }, fn);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("AI 用别的成功操作（screenshot / snapshot）取走「已唤醒」提示之后，坐标类动作放行", async () => {
    const h = makeSession();
    const [, t2] = await open(h);
    t2.discarded = true;
    await expect(act(h, { coordinates: true })).rejects.toMatchObject({ code: "BAD_ARGS" });
    expect(h.session.takeRevived()).toEqual([{ tabId: "t2", host: "a.test/page" }]); // manager 的 dispatch 在成功结果里取走
    const fn = await act(h, { coordinates: true });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("用户自己唤醒的（面板里点开，不登记给 AI）、从没被回收过的：坐标类动作照常", async () => {
    const h = makeSession();
    const [t1, t2] = await open(h);
    t2.discarded = true;
    h.session.getTab("t2", { announce: false });
    expect(h.session.revivedNotes).toEqual([]);
    expect((await act(h, { coordinates: true })).mock.calls).toHaveLength(1);
    void t1;
  });
});

describe("前后台切换：计时与复活", () => {
  it("selectTab：AI 切换会登记；byUser 不登记；新前台与刚离开前台的标签都 touch", async () => {
    const h = makeSession();
    const [t1, t2] = await open(h);
    t1.touch.mockClear();
    t2.touch.mockClear();
    t2.discarded = true;
    h.session.selectTab("t2");
    expect(h.session.activeTabId).toBe("t2");
    expect(t2.touch).toHaveBeenCalled();
    expect(t1.touch).toHaveBeenCalled();
    expect(t2.wake).toHaveBeenCalled();
    expect(h.session.takeRevived()).toEqual([{ tabId: "t2", host: "a.test/page" }]);

    t1.discarded = true;
    h.session.selectTab("t1", { byUser: true });
    expect(t1.wake).toHaveBeenCalled();
    expect(h.session.takeRevived()).toEqual([]);
  });

  it("closeTab：关一个被回收的标签不唤醒它", async () => {
    const h = makeSession();
    const [, t2] = await open(h);
    t2.discarded = true;
    await h.session.closeTab("t2");
    expect(t2.wake).not.toHaveBeenCalled();
    expect(t2.destroy).toHaveBeenCalled();
    expect(h.session.takeRevived()).toEqual([]);
  });

  it("面板挂上：激活标签重新计时、被回收的立刻复活；卸下：激活标签从此刻开始计闲置", async () => {
    const h = makeSession();
    const [t1] = await open(h);
    t1.touch.mockClear();
    t1.discarded = true;
    h.session.attach({ x: 0, y: 0, width: 100, height: 100 });
    expect(t1.touch).toHaveBeenCalled();
    expect(t1.wake).toHaveBeenCalled();
    t1.touch.mockClear();
    h.session.detach();
    expect(t1.touch).toHaveBeenCalledTimes(1);
  });
});

describe("lifecycleSnapshot：给调度器的全局快照", () => {
  it("字段：全局唯一 key / url / 回收态 / 前台 / 最近使用 / 进程号 / blockers / discard", async () => {
    const h = makeSession();
    const [t1, t2] = await open(h);
    t1.lastUsedAt = 111;
    t2.lastUsedAt = 222;
    t2.pid = 777;
    const [s1, s2] = h.session.lifecycleSnapshot();
    expect(s1).toMatchObject({ key: "task1:t1", taskId: "task1", tabId: "t1", url: "https://a.test/page", discarded: false, visible: false, lastUsedAt: 111, pid: 100, blockers: [] });
    expect(s2).toMatchObject({ key: "task1:t2", tabId: "t2", lastUsedAt: 222, pid: 777 });
    expect(typeof s1.discard).toBe("function");
  });

  it("visible：面板挂着且是激活标签才算；没挂面板时所有标签都是后台", async () => {
    const h = makeSession();
    await open(h);
    expect(h.session.lifecycleSnapshot().map((s) => s.visible)).toEqual([false, false]);
    h.session.attach({ x: 0, y: 0, width: 100, height: 100 });
    expect(h.session.lifecycleSnapshot().map((s) => s.visible)).toEqual([true, false]);
    h.session.selectTab("t2");
    expect(h.session.lifecycleSnapshot().map((s) => s.visible)).toEqual([false, true]);
    h.session.detach();
    expect(h.session.lifecycleSnapshot().map((s) => s.visible)).toEqual([false, false]);
  });

  it("blockers = 标签自己的 + 会话级的 + 针对该标签的", async () => {
    const h = makeSession();
    const [t1, t2] = await open(h);
    t1.ownBlockers = ["media"];
    h.session.activeOps = 1;
    h.session.ask = {} as never;
    vi.spyOn(h.session.prompts, "size").mockReturnValue(2);
    t2.popup = true;
    const [s1, s2] = h.session.lifecycleSnapshot();
    expect(s1.blockers).toEqual(["media", "busy", "ask", "prompt"]);
    expect(s2.blockers).toEqual(["busy", "ask", "prompt", "popup"]);
  });

  it("弹窗关系：弹窗自己、和它的来源页都不能收（共用渲染进程）；普通的页面新开标签（无 window.opener）不受影响", async () => {
    const h = makeSession();
    const [t1, t2, t3] = await open(h, 3);
    t2.popup = true;
    t2.opener = "t1";
    t3.opener = "t1"; // 页面脚本开的、没有 window.opener 关系的新标签：独立进程
    const [s1, s2, s3] = h.session.lifecycleSnapshot();
    expect(s1.blockers).toContain("has-popup");
    expect(s2.blockers).toContain("popup");
    expect(s3.blockers).toEqual([]);
    void t1;
  });

  it("元素拾取进行中的标签不能收", async () => {
    const h = makeSession();
    await open(h);
    h.session.pick = { tabId: "t2" } as never;
    const [s1, s2] = h.session.lifecycleSnapshot();
    expect(s1.blockers).toEqual([]);
    expect(s2.blockers).toEqual(["pick"]);
  });

  it("各模块在会话私有状态上声明的 blocksDiscard 被汇总；它抛错 = 保守当不能收", async () => {
    const h = makeSession();
    await open(h);
    h.session.getExt("rec", () => ({ blocksDiscard: (tab: { id: string }) => (tab.id === "t1" ? "recording" : null) }));
    let [s1, s2] = h.session.lifecycleSnapshot();
    expect(s1.blockers).toEqual(["recording"]);
    expect(s2.blockers).toEqual([]);
    h.session.getExt("bad", () => ({
      blocksDiscard: () => {
        throw new Error("x");
      },
    }));
    [s1, s2] = h.session.lifecycleSnapshot();
    expect(s2.blockers).toEqual(["ext-error"]);
  });

  it("没有回收方法的老式 tab：一律当不能收，进程号 0", async () => {
    const h = makeSession(PlainTab);
    await open(h, 1);
    const [s] = h.session.lifecycleSnapshot();
    expect(s.blockers).toEqual(["unsupported"]);
    expect(s.pid).toBe(0);
  });

  it("会话已销毁 → 空", async () => {
    const h = makeSession();
    await open(h, 1);
    h.session.destroy();
    expect(h.session.lifecycleSnapshot()).toEqual([]);
  });
});

describe("快照的 discard()：探测 → 同步复核 → 动手", () => {
  const snapOf = (h: ReturnType<typeof makeSession>, id: string) => h.session.lifecycleSnapshot().find((s) => s.tabId === id)!;

  it("成功：探测 → discardNow，并推一次状态", async () => {
    const h = makeSession();
    const [, t2] = await open(h);
    h.host.onChange.mockClear();
    await expect(snapOf(h, "t2").discard()).resolves.toEqual({ ok: true });
    expect(t2.probeForDiscard).toHaveBeenCalledTimes(1);
    expect(t2.discardNow).toHaveBeenCalledTimes(1);
    expect(h.host.onChange).toHaveBeenCalled();
  });

  it("快照时刻的 lastUsedAt 原样交给 probeForDiscard（评审 r51 P2-4：同一轮里排在后面的标签，快照之后才被用过也能当场认出来）", async () => {
    const h = makeSession();
    const [, t2] = await open(h);
    const stamp = t2.lastUsedAt;
    const snap = snapOf(h, "t2");
    t2.touch(stamp + 5000); // 快照之后才被用
    await snap.discard();
    expect(t2.probeForDiscard).toHaveBeenCalledWith(stamp);
  });

  it("探测不通过（脏表单等）：原样返回原因，不动手", async () => {
    const h = makeSession();
    const [, t2] = await open(h);
    t2.probeOk = false;
    await expect(snapOf(h, "t2").discard()).resolves.toEqual({ ok: false, reason: "dirty-form" });
    expect(t2.discardNow).not.toHaveBeenCalled();
  });

  it.each([
    ["会话进入忙碌（AI 开始操作）", "busy", (h: ReturnType<typeof makeSession>) => void (h.session.activeOps = 1)],
    ["AI 在等用户回答", "ask", (h: ReturnType<typeof makeSession>) => void (h.session.ask = {} as never)],
    ["出现了待处理的提示", "prompt", (h: ReturnType<typeof makeSession>) => void vi.spyOn(h.session.prompts, "size").mockReturnValue(1)],
    ["开始元素拾取", "pick", (h: ReturnType<typeof makeSession>) => void (h.session.pick = { tabId: "t2" } as never)],
  ])("探测期间%s：同步复核发现了 → 放弃，不动手", async (_name, reason, mutate) => {
    const h = makeSession();
    const [, t2] = await open(h);
    t2.probeForDiscard.mockImplementationOnce(async () => {
      mutate(h);
      return { ok: true, stamp: t2.lastUsedAt, scroll: { x: 0, y: 0 } };
    });
    await expect(snapOf(h, "t2").discard()).resolves.toEqual({ ok: false, reason });
    expect(t2.discardNow).not.toHaveBeenCalled();
  });

  it("探测期间它被切成了前台：放弃", async () => {
    const h = makeSession();
    const [, t2] = await open(h);
    h.session.attach({ x: 0, y: 0, width: 100, height: 100 });
    t2.probeForDiscard.mockImplementationOnce(async () => {
      h.session.selectTab("t2");
      return { ok: true, stamp: t2.lastUsedAt, scroll: { x: 0, y: 0 } };
    });
    await expect(snapOf(h, "t2").discard()).resolves.toEqual({ ok: false, reason: "visible" });
    expect(t2.discardNow).not.toHaveBeenCalled();
  });

  it("探测期间标签被关掉 / 会话被销毁：放弃", async () => {
    const h = makeSession();
    const [, t2] = await open(h);
    t2.probeForDiscard.mockImplementationOnce(async () => {
      await h.session.closeTab("t2");
      return { ok: true, stamp: 0, scroll: { x: 0, y: 0 } };
    });
    await expect(snapOf(h, "t2").discard()).resolves.toEqual({ ok: false, reason: "gone" });
    expect(t2.discardNow).not.toHaveBeenCalled();

    const h2 = makeSession();
    const [, u2] = await open(h2);
    u2.probeForDiscard.mockImplementationOnce(async () => {
      h2.session.destroy();
      return { ok: true, stamp: 0, scroll: { x: 0, y: 0 } };
    });
    await expect(snapOf(h2, "t2").discard()).resolves.toEqual({ ok: false, reason: "gone" });
  });

  it("tab 的 discardNow 自己拒绝（又被用过了）：原样返回，不推状态", async () => {
    const h = makeSession();
    const [, t2] = await open(h);
    t2.discardNow.mockReturnValueOnce({ ok: false, reason: "touched" } as never);
    h.host.onChange.mockClear();
    await expect(snapOf(h, "t2").discard()).resolves.toEqual({ ok: false, reason: "touched" });
    expect(h.host.onChange).not.toHaveBeenCalled();
  });

  it("老式 tab：unsupported，不抛", async () => {
    const h = makeSession(PlainTab);
    await open(h, 1);
    await expect(h.session.lifecycleSnapshot()[0].discard()).resolves.toEqual({ ok: false, reason: "unsupported" });
  });
});
