/**
 * 地址栏记忆的交互流程（src/components/browser/history-flow.ts）：联想何时出现、「清除浏览历史」确认 → 执行的顺序。
 * 纯逻辑：弹确认框 / 清除请求 / toast 都用 mock 注入。
 */
import { describe, expect, it, vi } from "vitest";

import {
  addressKeyAction,
  addressSuggestionsOf,
  canRemoveSuggestion,
  CLEAR_HISTORY_CONFIRM,
  clearHistoryResultToast,
  clearHistorySuccessMessage,
  historyErrorText,
  removeSuggestionLabel,
  runClearHistory,
  addressEdited,
  shouldRememberSubmit,
  suggestionLabel,
  typedVisitStartOf,
} from "@/components/browser/history-flow";
import type { AddressSuggestion } from "@/lib/browser-history";

import { bm } from "./helpers/bookmarks-fake-fetch";
import { hist } from "./helpers/history-fake-fetch";

const NOW = 2_000_000;

describe("addressSuggestionsOf：联想只在用户敲了字之后出", () => {
  const base = { editing: true, typed: true, query: "exa", history: [hist(1)], bookmarks: [], now: NOW };

  it("聚焦编辑 + 敲过字 → 按查询词给联想", () => {
    const out = addressSuggestionsOf(base);
    expect(out.map((s) => s.url)).toEqual(["https://example.com/p1"]);
    expect(out[0]).toMatchObject({ title: "title 1", historyId: "h-1", bookmarked: false });
  });

  it("聚焦了但还没敲字（地址栏里是当前页地址、已被全选）：不弹——否则每点一下地址栏就有个下拉盖住页面", () => {
    expect(addressSuggestionsOf({ ...base, typed: false })).toEqual([]);
  });

  it("没在编辑（失焦后 / 外部改了地址）：不弹，哪怕 typed 还是真", () => {
    expect(addressSuggestionsOf({ ...base, editing: false })).toEqual([]);
  });

  it("敲的是空白 / 把字删光了：没有联想（不把全部历史摊出来）", () => {
    expect(addressSuggestionsOf({ ...base, query: "" })).toEqual([]);
    expect(addressSuggestionsOf({ ...base, query: "   " })).toEqual([]);
  });

  it("没有匹配 → 空数组（下拉不开）", () => {
    expect(addressSuggestionsOf({ ...base, query: "zzzz-no-such" })).toEqual([]);
  });

  it("收藏也参与联想：只在收藏里的网址 historyId 为 null（没有 × 可点），既在历史又在收藏的合并成一条", () => {
    const out = addressSuggestionsOf({
      ...base,
      query: "example",
      history: [hist(1)],
      bookmarks: [bm(1, { url: "https://example.com/p1", title: "收藏标题" }), bm(2, { url: "https://example.com/only-bookmark", title: "只在收藏" })],
    });
    const byUrl = new Map(out.map((s) => [s.url, s]));
    expect(byUrl.get("https://example.com/p1")).toMatchObject({ historyId: "h-1", bookmarked: true });
    expect(byUrl.get("https://example.com/only-bookmark")).toMatchObject({ historyId: null, bookmarked: true });
    expect(out).toHaveLength(2);
  });

  it("不改入参", () => {
    const history = [hist(1), hist(2)];
    const before = JSON.stringify(history);
    addressSuggestionsOf({ ...base, history });
    expect(JSON.stringify(history)).toBe(before);
  });
});

describe("联想行的文字", () => {
  it("标题优先；标题为空 / 全空白时退回地址（不留空行）", () => {
    expect(suggestionLabel({ title: "示例", url: "https://example.com/" })).toBe("示例");
    expect(suggestionLabel({ title: "", url: "https://example.com/" })).toBe("https://example.com/");
    expect(suggestionLabel({ title: "   ", url: "https://example.com/" })).toBe("https://example.com/");
  });

  it("「×」的无障碍名称引用了这一行是谁", () => {
    expect(removeSuggestionLabel({ title: "示例", url: "https://example.com/" })).toBe("从联想中删除「示例」");
    expect(removeSuggestionLabel({ title: "", url: "https://example.com/" })).toBe("从联想中删除「https://example.com/」");
  });
});

describe("canRemoveSuggestion：只有纯历史行能从联想里删（第 29 轮评审 P2-D）", () => {
  it("纯历史 → 能删；纯收藏 / 既在历史又收藏的合并行 → 不能（那是一条收藏：只删背后的历史、行不消失，用户会以为没删掉）", () => {
    expect(canRemoveSuggestion({ historyId: "h-1", bookmarked: false })).toBe(true);
    expect(canRemoveSuggestion({ historyId: null, bookmarked: true })).toBe(false);
    expect(canRemoveSuggestion({ historyId: "h-1", bookmarked: true })).toBe(false);
  });

  it("喂真联想数据：合并行不能删、纯历史行能删", () => {
    const out = addressSuggestionsOf({
      editing: true,
      typed: true,
      now: NOW,
      query: "example",
      history: [hist(1), hist(2)],
      bookmarks: [bm(1, { url: "https://example.com/p1", title: "收藏标题" })],
    });
    const byUrl = new Map(out.map((s) => [s.url, s]));
    expect(canRemoveSuggestion(byUrl.get("https://example.com/p1") as AddressSuggestion)).toBe(false);
    expect(canRemoveSuggestion(byUrl.get("https://example.com/p2") as AddressSuggestion)).toBe(true);
  });
});

describe("addressKeyAction：地址栏输入框的按键判定（第 29 轮评审 P2-C / P2-D）", () => {
  const pure: AddressSuggestion = { url: "https://example.com/a", title: "A", historyId: "h-1", bookmarked: false };
  const merged: AddressSuggestion = { ...pure, bookmarked: true };
  const onlyBookmark: AddressSuggestion = { ...pure, historyId: null, bookmarked: true };
  const key = (k: string, extra: Record<string, unknown> = {}) => ({ key: k, shiftKey: false, ...extra });
  const act = (event: ReturnType<typeof key>, open: boolean, highlighted?: AddressSuggestion) => addressKeyAction({ event, open, highlighted });

  it("Esc：下拉开着 → 只收下拉；没开 → 退出编辑", () => {
    expect(act(key("Escape"), true)).toEqual({ type: "dismiss" });
    expect(act(key("Escape"), false)).toEqual({ type: "escape" });
  });

  it("输入法组词期间的 Esc 归输入法（macOS 拼音敲到一半按 Esc 取消拼音）：下拉开着 / 没开都不算，草稿不会被丢", () => {
    for (const open of [true, false]) {
      // Chromium：keydown 的 isComposing === true
      expect(act(key("Escape", { isComposing: true }), open)).toEqual({ type: "none" });
      // Safari / 旧内核：compositionend 先于 keydown，isComposing 已是 false，但 keyCode 仍是 229
      expect(act(key("Escape", { isComposing: false, keyCode: 229 }), open)).toEqual({ type: "none" });
      // React 合成事件：两个字段在 nativeEvent 上
      expect(act(key("Escape", { nativeEvent: { isComposing: true } }), open)).toEqual({ type: "none" });
      expect(act(key("Escape", { nativeEvent: { keyCode: 229 } }), open)).toEqual({ type: "none" });
    }
  });

  it("Shift+Delete / Shift+Backspace：删当前高亮的纯历史行", () => {
    expect(act(key("Delete", { shiftKey: true }), true, pure)).toEqual({ type: "remove", target: pure });
    expect(act(key("Backspace", { shiftKey: true }), true, pure)).toEqual({ type: "remove", target: pure });
  });

  it("不删的情形：下拉没开 / 没有高亮项 / 没按 Shift / 高亮的是收藏行（含合并行，与「×」同口径）", () => {
    expect(act(key("Delete", { shiftKey: true }), false, pure)).toEqual({ type: "none" });
    expect(act(key("Delete", { shiftKey: true }), true, undefined)).toEqual({ type: "none" });
    expect(act(key("Delete"), true, pure)).toEqual({ type: "none" });
    expect(act(key("Backspace"), true, pure)).toEqual({ type: "none" });
    expect(act(key("Delete", { shiftKey: true }), true, merged)).toEqual({ type: "none" });
    expect(act(key("Delete", { shiftKey: true }), true, onlyBookmark)).toEqual({ type: "none" });
  });

  it("输入法组词期间的 Shift+Backspace（删候选）也归输入法，不会顺手删掉联想", () => {
    expect(act(key("Backspace", { shiftKey: true, isComposing: true }), true, pure)).toEqual({ type: "none" });
    expect(act(key("Backspace", { shiftKey: true, keyCode: 229 }), true, pure)).toEqual({ type: "none" });
  });

  it("别的键一律不管（Enter / 方向键 / 字母交给输入框与 base-ui）", () => {
    for (const k of ["Enter", "ArrowDown", "ArrowUp", "a", "Tab"]) {
      expect(act(key(k), true, pure)).toEqual({ type: "none" });
    }
  });
});

describe("shouldRememberSubmit：聚焦后没改文字就回车（= 刷新当前页）不记（第 29 轮评审 P2-A·a）", () => {
  it("改过文字（键入 / 粘贴）→ 记；从联想里选 → 记；两者都没有（只聚焦 + 回车）→ 不记", () => {
    expect(shouldRememberSubmit({ typed: true, picked: false })).toBe(true);
    expect(shouldRememberSubmit({ typed: false, picked: true })).toBe(true);
    expect(shouldRememberSubmit({ typed: true, picked: true })).toBe(true);
    // 当前页是 AI 刚打开的页面 / 搜索结果页（地址里带搜索词）时，用户只是点了地址栏再回车：不能因此把它记成「用户敲的网址」
    expect(shouldRememberSubmit({ typed: false, picked: false })).toBe(false);
  });
});

describe("addressEdited：「改过文字」看草稿与聚焦时的文字是否不同，不看有没有收到过输入事件（第 38 轮评审 P3-7）", () => {
  const page = "https://ai-opened.example/page";

  it("文字没变 = 没改：输入法组词按 Esc 取消后仍会有 input 事件、草稿却回到聚焦时的样子——不能算「亲自敲的」（否则回车会把 AI 刚开的页面记进地址栏记忆）", () => {
    expect(addressEdited(page, page)).toBe(false);
    // 接到提交判定上：这种回车 = 刷新当前页，不记
    expect(shouldRememberSubmit({ typed: addressEdited(page, page), picked: false })).toBe(false);
  });

  it("改过 = 记：敲 / 粘贴出了不同的文字，哪怕只差一个字符或只是清空", () => {
    expect(addressEdited("https://typed.example/", page)).toBe(true);
    expect(addressEdited(page + "x", page)).toBe(true);
    expect(addressEdited("https://ai-opened.example/pagf", page)).toBe(true); // 同长度、只换了一个字符
    expect(addressEdited("", page)).toBe(true);
    expect(shouldRememberSubmit({ typed: addressEdited("https://typed.example/", page), picked: false })).toBe(true);
  });

  it("敲了又删回原样 = 没改（效果与刷新一样）；联想也不再弹", () => {
    // 过程：聚焦(page) → 敲出 page+"x" → 删掉 x → 草稿又是 page
    expect(addressEdited(page + "x", page)).toBe(true);
    expect(addressEdited(page, page)).toBe(false);
    expect(addressSuggestionsOf({ editing: true, typed: addressEdited(page, page), query: page, history: [], bookmarks: [], now: 0 })).toEqual([]);
  });
});

describe("typedVisitStartOf：navigate 回包之后要不要开始「待判定的敲网址访问」（面板接线的行为版，第 29 轮评审 P2-E）", () => {
  const before = { id: "t1", url: "https://start.example/" };
  const ok = { kind: "url", url: "https://typed.example/a" };

  it("要记 + 主进程说是网址 + 回了地址 → 开始；登记的是主进程解析后的地址、提交那一刻的活动标签与时间", () => {
    expect(typedVisitStartOf({ remember: true, res: ok, before, startedAt: 123 })).toEqual({
      url: "https://typed.example/a",
      tabId: "t1",
      startUrl: "https://start.example/",
      startedAt: 123,
    });
  });

  it("搜索词（kind=search）不记——哪怕主进程回了搜索结果页的地址（那里面带着搜索词）", () => {
    expect(typedVisitStartOf({ remember: true, res: { kind: "search", url: "https://search.example/?q=secret" }, before, startedAt: 1 })).toBeNull();
  });

  it("这次导航本身不该记（聊天链接 / 预览入口 / 点收藏项 / 聚焦后直接回车）→ 不记", () => {
    expect(typedVisitStartOf({ remember: false, res: ok, before, startedAt: 1 })).toBeNull();
  });

  it("老壳不回 kind / url、或类型不对 → 不记（降级成「不记录」，不是报错）", () => {
    for (const res of [{}, { kind: "url" }, { url: "https://typed.example/a" }, { kind: "url", url: 5 }, { kind: "url", url: null }, { kind: "URL", url: "https://typed.example/a" }]) {
      expect(typedVisitStartOf({ remember: true, res, before, startedAt: 1 }), JSON.stringify(res)).toBeNull();
    }
  });

  it("会话刚建、还没有标签：tabId 为 null、出发地址为空串（以后按「当时的活动标签」判断）", () => {
    expect(typedVisitStartOf({ remember: true, res: ok, before: null, startedAt: 7 })).toEqual({
      url: "https://typed.example/a",
      tabId: null,
      startUrl: "",
      startedAt: 7,
    });
  });
});

describe("clearHistorySuccessMessage", () => {
  it("清掉几条就说几条（另清掉的备份 / 无效条目不改这句话）", () => {
    expect(clearHistorySuccessMessage({ removed: 1, other: 0 })).toBe("已清除浏览历史（1 条）");
    expect(clearHistorySuccessMessage({ removed: 37, other: 0 })).toBe("已清除浏览历史（37 条）");
    expect(clearHistorySuccessMessage({ removed: 2, other: 3 })).toBe("已清除浏览历史（2 条）");
  });

  it("本来就是空的也要有交代（不然用户以为没点上）；脏数据（负数 / 小数 / NaN）不显示成怪数字", () => {
    for (const n of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(clearHistorySuccessMessage({ removed: n, other: 0 }), String(n)).toBe("没有需要清除的浏览历史");
    }
  });

  // 第 38 轮评审 P3-7：一条能显示的记录都没有、但解析不出来的东西（无效条目 / 损坏文件 / 备份残留）确实被删了——不能说「没有需要清除的」
  it("没有可显示的记录、但清掉了解析不出来的东西 → 如实说清掉了残留数据（无效 / 重复 / 超上限的记录或备份文件），不说「没有需要清除的」", () => {
    for (const other of [1, 2, 30]) {
      const text = clearHistorySuccessMessage({ removed: 0, other });
      expect(text, String(other)).toBe("没有可显示的浏览历史，已清掉残留数据（无效、重复或超出上限的记录，或备份文件）");
      expect(text).not.toContain("没有需要清除");
    }
    // other 是脏数据 → 当没有
    for (const other of [0, -1, 1.5, Number.NaN]) {
      expect(clearHistorySuccessMessage({ removed: 0, other }), String(other)).toBe("没有需要清除的浏览历史");
    }
  });

  // 第 41 轮评审 P3-4：服务端的 other 还包含重复、超出上限被丢掉的（本身有效的）条目——只说「无法识别」对它们不准，几类都要说到，不单挑一类
  it("other 的称呼覆盖它真正包含的几类：无效 / 重复 / 超出上限的记录，以及备份文件；不单挑「无法识别」（主句与补句同一个说法）", () => {
    const kinds = ["无效", "重复", "超出上限", "备份文件"];
    const main = clearHistorySuccessMessage({ removed: 0, other: 2 });
    const extra = clearHistoryResultToast({ removed: 3, other: 2 }).message;
    for (const kind of kinds) {
      expect(main, `主句：${kind}`).toContain(kind);
      expect(extra, `补句：${kind}`).toContain(kind);
    }
    expect(main).not.toContain("无法识别");
    expect(extra).not.toContain("无法识别");
    expect(extra).toBe("已清除浏览历史（3 条），另清掉 2 样残留数据（无效、重复或超出上限的记录，或备份文件）");
  });
});

describe("CLEAR_HISTORY_CONFIRM：确认框文案", () => {
  it("是破坏性确认；说清只清联想记忆、不动收藏 / 登录状态 / 已打开的页面", () => {
    expect(CLEAR_HISTORY_CONFIRM.destructive).toBe(true);
    expect(CLEAR_HISTORY_CONFIRM.title).toContain("浏览历史");
    expect(CLEAR_HISTORY_CONFIRM.description).toContain("地址栏联想");
    expect(CLEAR_HISTORY_CONFIRM.description).toMatch(/不影响收藏夹/);
    expect(CLEAR_HISTORY_CONFIRM.description).toMatch(/登录状态/);
    expect(CLEAR_HISTORY_CONFIRM.confirmLabel.length).toBeGreaterThan(0);
  });
});

describe("runClearHistory：先确认、确认了才清", () => {
  const make = (over: Partial<Parameters<typeof runClearHistory>[0]> = {}) => {
    const deps = {
      confirm: vi.fn(async () => true),
      clear: vi.fn(async () => ({ removed: 3, other: 0 })),
      onSuccess: vi.fn(),
      onError: vi.fn(),
      ...over,
    };
    return deps;
  };

  it("确认 → 清除 → onSuccess(清除报告：清掉的条数与另清掉的东西)", async () => {
    const deps = make();
    await expect(runClearHistory(deps)).resolves.toBe("cleared");
    expect(deps.confirm).toHaveBeenCalledTimes(1);
    expect(deps.confirm).toHaveBeenCalledWith(CLEAR_HISTORY_CONFIRM);
    expect(deps.clear).toHaveBeenCalledTimes(1);
    expect(deps.onSuccess).toHaveBeenCalledWith({ removed: 3, other: 0 });
    expect(deps.onError).not.toHaveBeenCalled();
  });

  it("取消 → 一次 clear 都不调、不提示任何东西", async () => {
    const deps = make({ confirm: vi.fn(async () => false) });
    await expect(runClearHistory(deps)).resolves.toBe("cancelled");
    expect(deps.clear).not.toHaveBeenCalled();
    expect(deps.onSuccess).not.toHaveBeenCalled();
    expect(deps.onError).not.toHaveBeenCalled();
  });

  it("本来就是空的：clear 返回 0 照样走 onSuccess（由消息函数说「没有需要清除的」）；只清掉了备份 / 无效条目时 other 原样交给消息函数", async () => {
    const deps = make({ clear: vi.fn(async () => ({ removed: 0, other: 0 })) });
    await expect(runClearHistory(deps)).resolves.toBe("cleared");
    expect(deps.onSuccess).toHaveBeenCalledWith({ removed: 0, other: 0 });
    const leftovers = make({ clear: vi.fn(async () => ({ removed: 0, other: 2 })) });
    await expect(runClearHistory(leftovers)).resolves.toBe("cleared");
    expect(leftovers.onSuccess).toHaveBeenCalledWith({ removed: 0, other: 2 });
  });

  it("清除失败（reject）→ onError(原因)，不调 onSuccess，也不向上抛（调用方是点击处理器）", async () => {
    const deps = make({ clear: vi.fn(async () => Promise.reject(new Error("磁盘不可写"))) });
    await expect(runClearHistory(deps)).resolves.toBe("failed");
    expect(deps.onError).toHaveBeenCalledWith("磁盘不可写");
    expect(deps.onSuccess).not.toHaveBeenCalled();
  });

  it("clear 同步抛错也一样落到 onError", async () => {
    const deps = make({
      clear: vi.fn(() => {
        throw new Error("sync boom");
      }),
    });
    await expect(runClearHistory(deps)).resolves.toBe("failed");
    expect(deps.onError).toHaveBeenCalledWith("sync boom");
  });

  it("清除已经成功、只是成功提示自己出了岔子：不会被误报成「清除失败」（onError 不被调）", async () => {
    const deps = make({
      onSuccess: vi.fn(() => {
        throw new Error("toast 炸了");
      }),
    });
    await expect(runClearHistory(deps)).rejects.toThrow("toast 炸了");
    expect(deps.clear).toHaveBeenCalledTimes(1);
    expect(deps.onError).not.toHaveBeenCalled();
  });

  it("确认框先于清除：清除发生时确认必然已经 resolve", async () => {
    const order: string[] = [];
    const deps = make({
      confirm: vi.fn(async () => {
        order.push("confirm");
        return true;
      }),
      clear: vi.fn(async () => {
        order.push("clear");
        return { removed: 1, other: 0 };
      }),
    });
    await runClearHistory(deps);
    expect(order).toEqual(["confirm", "clear"]);
  });
});

describe("historyErrorText", () => {
  it("Error 取 message（去首尾空白）；空 message / 非 Error 兜底成通用文案（不把 [object Object] 透给用户）", () => {
    expect(historyErrorText(new Error("  读取失败  "))).toBe("读取失败");
    expect(historyErrorText(new Error(""))).toBe("操作失败，请稍后重试");
    expect(historyErrorText("字符串")).toBe("操作失败，请稍后重试");
    expect(historyErrorText({ message: "x" })).toBe("操作失败，请稍后重试");
    expect(historyErrorText(undefined)).toBe("操作失败，请稍后重试");
  });
});
