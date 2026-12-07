/**
 * 锚点滚动只动最近的滚动容器、不连带滚外壳（设置页点「仓库」把整个应用拽上去，可视区只剩一截）
 *
 * 病灶：设置页点左侧导航用 `el.scrollIntoView({ block: "start" })`。「仓库」是最后一张卡，下面没有内容，
 * AppShell 主区滚到底也对不齐顶部；scrollIntoView 会接着去滚外层——body 是 `h-screen overflow-hidden`，
 * 用户滚不动、脚本照样能滚。外壳一旦有滚动余量，整个应用被往上拽：sticky 顶栏贴着窗口顶、
 * 主区被推出视口、下面一片空白（用户截图：仓库卡离窗口顶恰为 scroll-mt-28 的 112px）。
 * 同内核（Electron 42.4 / Chromium 148，窗口 1294×950）复现实测：外壳余量 700px 时 viewport 被滚 576px；
 * 手算、只写主区 scrollTop 则 viewport 不动、主区滚到底（scrollTop=2604）。
 *
 * 做法：纯函数 `scrollTopForAnchor` 算主区的目标 scrollTop（夹在 [0, 最大值]），页面只滚主区自己。
 * 真滚动发生在浏览器里（项目的测试环境没有 jsdom），所以这里钉三件事：
 * ① 数值契约（含上面那组实测几何）；
 * ② 薄 DOM 封装 `findScrollParent` / `scrollAnchorIntoContainer` 的行为（用只带它读的那几个字段的假节点链：
 *    跳过 overflow:hidden 的外壳、跳过内容没溢出的 auto 容器、只对容器 scrollTo、找不到才退回 scrollIntoView）——评审 r50 P3-3 / P3-4；
 * ③ 设置页不再直接调 scrollIntoView。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findScrollParent, scrollAnchorIntoContainer, scrollTopForAnchor } from "@/lib/scroll-anchor";

const readSrc = (...seg: string[]): string =>
  readFileSync(
    path.resolve(import.meta.dirname, "..", "src", ...seg),
    "utf-8",
  );

/** 实测几何：header 56px；主区 894px 高、内容 3498px；仓库卡未滚动时离窗口顶 3292px */
const MAIN = { clientHeight: 894, scrollHeight: 3498, containerTop: 56 };
const MAX = MAIN.scrollHeight - MAIN.clientHeight; // 2604

describe("scrollTopForAnchor：只算主区自己的 scrollTop", () => {
  it("最后一张卡对不齐顶部：夹在最大值（滚到底），超出的不甩给外层——对应实测 mainScrollTop=2604", () => {
    expect(
      scrollTopForAnchor({ ...MAIN, scrollTop: 0, anchorTop: 3292, scrollMarginTop: 112 }),
    ).toBe(MAX);
  });

  it("够滚的卡：对齐到主区可视顶 + scroll-margin", () => {
    // 卡离主区顶 1000px、留 112px 给吸顶栏 → 滚 888
    expect(
      scrollTopForAnchor({ ...MAIN, scrollTop: 0, anchorTop: 56 + 1000, scrollMarginTop: 112 }),
    ).toBe(888);
  });

  it("已经滚过：在当前 scrollTop 上叠加锚点的相对偏移", () => {
    expect(
      scrollTopForAnchor({ ...MAIN, scrollTop: 500, anchorTop: 56 + 300, scrollMarginTop: 112 }),
    ).toBe(688);
  });

  it("目标在上方：往回滚；不会滚成负数", () => {
    expect(
      scrollTopForAnchor({ ...MAIN, scrollTop: 2000, anchorTop: 56 - 600, scrollMarginTop: 112 }),
    ).toBe(1288);
    expect(
      scrollTopForAnchor({ ...MAIN, scrollTop: 100, anchorTop: 56 - 400, scrollMarginTop: 112 }),
    ).toBe(0);
  });

  it("没传 scroll-margin 按 0", () => {
    expect(scrollTopForAnchor({ ...MAIN, scrollTop: 0, anchorTop: 56 + 1000 })).toBe(1000);
  });

  it("内容比容器矮（没有滚动条）→ 0", () => {
    expect(
      scrollTopForAnchor({ ...MAIN, scrollHeight: 800, scrollTop: 0, anchorTop: 56 + 300, scrollMarginTop: 112 }),
    ).toBe(0);
  });

  it("容器没布局（clientHeight ≤ 0）→ 原样返回当前 scrollTop，不乱动", () => {
    expect(
      scrollTopForAnchor({ ...MAIN, clientHeight: 0, scrollTop: 123, anchorTop: 3292, scrollMarginTop: 112 }),
    ).toBe(123);
  });

  it("任一坐标非有限数 → 原样返回当前 scrollTop", () => {
    expect(scrollTopForAnchor({ ...MAIN, scrollTop: 123, anchorTop: Number.NaN })).toBe(123);
    expect(scrollTopForAnchor({ ...MAIN, scrollTop: 123, anchorTop: Number.POSITIVE_INFINITY })).toBe(123);
    expect(scrollTopForAnchor({ ...MAIN, scrollTop: 123, anchorTop: 1000, scrollMarginTop: Number.NaN })).toBe(123);
  });
});

/** 假 DOM 节点：只有 scroll-anchor 读到的那几个字段 */
interface FakeNode {
  parentElement: FakeNode | null;
  overflowY: string;
  scrollMarginTop: string;
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  clientTop: number;
  top: number;
  scrollTo: ReturnType<typeof vi.fn>;
  scrollIntoView: ReturnType<typeof vi.fn>;
  getBoundingClientRect: () => { top: number };
}
type FakeInit = Partial<Omit<FakeNode, "getBoundingClientRect" | "scrollTo" | "scrollIntoView">>;

const fake = (over: FakeInit = {}): FakeNode => {
  const n: FakeNode = {
    parentElement: null,
    overflowY: "visible",
    scrollMarginTop: "",
    scrollTop: 0,
    clientHeight: 0,
    scrollHeight: 0,
    clientTop: 0,
    top: 0,
    scrollTo: vi.fn(),
    scrollIntoView: vi.fn(),
    getBoundingClientRect: () => ({ top: n.top }),
    ...over,
  };
  return n;
};
const asEl = (n: FakeNode): HTMLElement => n as unknown as HTMLElement;

describe("findScrollParent / scrollAnchorIntoContainer：假 DOM 链（评审 r50 P3-3 / P3-4）", () => {
  beforeEach(() => {
    vi.stubGlobal("getComputedStyle", (n: FakeNode) => ({
      overflowY: n.overflowY,
      scrollMarginTop: n.scrollMarginTop,
    }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** 外壳：body 是 h-screen overflow-hidden，有滚动余量也不该被碰 */
  const shell = (): FakeNode => fake({ overflowY: "hidden", clientHeight: 950, scrollHeight: 1650 });
  /** AppShell 主区：真会滚的容器（实测几何：894 高、内容 3498） */
  const main = (over: FakeInit = {}): FakeNode =>
    fake({ overflowY: "auto", clientHeight: MAIN.clientHeight, scrollHeight: MAIN.scrollHeight, top: MAIN.containerTop, ...over });

  it("跳过 overflow:hidden 的外壳，取最近的真滚动容器", () => {
    const m = main({ parentElement: shell() });
    const section = fake({ parentElement: m });
    const el = fake({ parentElement: section });
    expect(findScrollParent(asEl(el))).toBe(m);
  });

  it("最近的 auto 容器内容没溢出 → 继续往外找真正会滚的那个（选中它只会 scrollTop 夹成 0、导航无声失效）", () => {
    const m = main({ parentElement: shell() });
    const card = fake({ overflowY: "auto", clientHeight: 300, scrollHeight: 300, parentElement: m });
    const el = fake({ parentElement: card });
    expect(findScrollParent(asEl(el))).toBe(m);
  });

  it("祖先里没有真滚动的容器（只有 hidden / 没溢出的 scroll）→ null", () => {
    const card = fake({ overflowY: "scroll", clientHeight: 300, scrollHeight: 300, parentElement: shell() });
    const el = fake({ parentElement: card });
    expect(findScrollParent(asEl(el))).toBeNull();
  });

  it("scrollAnchorIntoContainer：只对容器 scrollTo（top 与纯函数一致、behavior 透传），外壳和锚点自己的 scrollIntoView 都不碰", () => {
    const body = shell();
    const m = main({ parentElement: body });
    const el = fake({ parentElement: m, top: 3292, scrollMarginTop: "112px" });

    scrollAnchorIntoContainer(asEl(el), "auto");

    expect(m.scrollTo).toHaveBeenCalledTimes(1);
    // 对不齐顶部 → 夹在最大值（实测 mainScrollTop=2604），超出的不甩给外层
    expect(m.scrollTo).toHaveBeenCalledWith({ top: MAX, behavior: "auto" });
    expect(body.scrollTo).not.toHaveBeenCalled();
    expect(el.scrollIntoView).not.toHaveBeenCalled();
  });

  it("容器上边框（clientTop）计入可视顶；scroll-margin-top 取自锚点自己的计算样式；默认 smooth", () => {
    const m = main({ clientTop: 2 });
    const el = fake({ parentElement: m, top: MAIN.containerTop + 2 + 1000, scrollMarginTop: "112px" });

    scrollAnchorIntoContainer(asEl(el));

    expect(m.scrollTo).toHaveBeenCalledWith({ top: 888, behavior: "smooth" });
  });

  it("找不到真滚动的容器：退回 el.scrollIntoView（带 behavior、block: start），不调任何 scrollTo", () => {
    const body = shell();
    const el = fake({ parentElement: body });

    scrollAnchorIntoContainer(asEl(el), "auto");

    expect(el.scrollIntoView).toHaveBeenCalledWith({ behavior: "auto", block: "start" });
    expect(body.scrollTo).not.toHaveBeenCalled();
  });
});

describe("设置页点导航 / 深链：不再直接 scrollIntoView", () => {
  const page = readSrc("app", "settings", "page.tsx");
  // 去掉整行注释再匹配：注释里解释「为什么不用 .scrollIntoView(」不该让这条红（评审 r50 P3-4）
  const code = page
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .join("\n");

  it("scrollToFocus 走 scrollAnchorIntoContainer（只滚主区自己）", () => {
    expect(code).toMatch(/scrollAnchorIntoContainer\(/);
  });

  it("页面里没有直接的 .scrollIntoView(：它会连带滚 body（overflow-hidden 用户滚不动、脚本能滚）", () => {
    expect(code).not.toMatch(/\.scrollIntoView\(/);
  });
});
