/**
 * 锚点滚动：只滚锚点**最近的那个滚动容器**自己，不连带滚外层（纯函数 + 一个薄 DOM 封装）。
 *
 * 为什么不用 `scrollIntoView`：它对祖先链上**每一层**滚动容器都尝试把目标对齐，连 `body`
 * （`h-screen overflow-hidden`——用户滚不动，脚本照样能滚）也算。AppShell 主区自己滚不到位时
 * （设置页最后一张卡「仓库」：它下面没有内容，滚到底也对不齐顶部），浏览器就接着去滚外壳；
 * 外壳只要有一点滚动余量，整个应用就被往上拽：sticky 的顶栏贴着窗口顶、主区被推出视口、下面一片空白，可视区只剩一截。
 * 同内核（Electron 42 / Chromium 148）实测：外壳有 700px 余量时，scrollIntoView 把 viewport 滚了 576px、
 * 仓库卡离窗口顶恰为 scroll-mt-28 的 112px；改成手算、只写主区的 scrollTop，viewport 纹丝不动。
 * 仓库里 menu-scroll / stream-outline-rail / app-sidebar 早就为同一个原因改成手算了。
 */

export interface AnchorScrollInput {
  /** 容器当前 scrollTop / 可视高度 / 内容总高 */
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  /** 容器可视顶边、锚点顶边的视口坐标（getBoundingClientRect().top）；两者之差 = 锚点离容器可视顶的距离 */
  containerTop: number;
  anchorTop: number;
  /** 锚点的 scroll-margin-top（px），给 sticky 顶栏留位；不传按 0 */
  scrollMarginTop?: number;
}

/**
 * 把锚点顶边（扣掉 scroll-margin-top）对齐到容器可视顶部所需的 scrollTop，夹在 [0, scrollHeight - clientHeight]。
 * 夹在最大值 = 内容不够长、对不齐时滚到底就停：超出的那部分，正是 scrollIntoView 会甩给外层的那部分。
 * 容器没布局（clientHeight ≤ 0：display:none / SSR）或有非有限数 → 原样返回当前 scrollTop，不乱动。
 */
export const scrollTopForAnchor = (i: AnchorScrollInput): number => {
  const margin = i.scrollMarginTop ?? 0;
  const finite = [
    i.scrollTop,
    i.clientHeight,
    i.scrollHeight,
    i.containerTop,
    i.anchorTop,
    margin,
  ].every(Number.isFinite);
  if (!finite || i.clientHeight <= 0) return i.scrollTop;
  const max = Math.max(0, i.scrollHeight - i.clientHeight);
  const target = i.scrollTop + (i.anchorTop - i.containerTop) - margin;
  return Math.min(max, Math.max(0, target));
};

const SCROLLABLE_OVERFLOW = new Set(["auto", "scroll", "overlay"]);

/**
 * 锚点最近的纵向滚动容器（overflow-y 为 auto / scroll / overlay，**且内容真的溢出**）；没有返回 null。
 * overflow:hidden 的祖先不算——那正是不该被碰的外壳。
 * 内容没溢出（scrollHeight ≤ clientHeight）的 auto 容器也不算、继续往外找：选中它的话 scrollTop 会被夹成 0，
 * 导航变成无声的空操作，而目标其实在更外层真正会滚的容器里（评审 r50 P3-3：以后别处复用这个函数才会踩，设置页今天没有这种情况）。
 */
export const findScrollParent = (el: HTMLElement): HTMLElement | null => {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (!SCROLLABLE_OVERFLOW.has(getComputedStyle(p).overflowY)) continue;
    if (p.scrollHeight > p.clientHeight) return p;
  }
  return null;
};

/**
 * 把锚点滚到最近滚动容器的顶部（含 scroll-margin-top），**只动这个容器**。
 * 找不到（真有滚动范围的）滚动容器才退回 scrollIntoView（没有外壳可拽的场景）。
 */
export const scrollAnchorIntoContainer = (
  el: HTMLElement,
  behavior: ScrollBehavior = "smooth",
): void => {
  const box = findScrollParent(el);
  if (!box) {
    el.scrollIntoView({ behavior, block: "start" });
    return;
  }
  box.scrollTo({
    top: scrollTopForAnchor({
      scrollTop: box.scrollTop,
      clientHeight: box.clientHeight,
      scrollHeight: box.scrollHeight,
      // clientTop = 容器上边框宽度：可视区从边框内侧算起
      containerTop: box.getBoundingClientRect().top + box.clientTop,
      anchorTop: el.getBoundingClientRect().top,
      scrollMarginTop: parseFloat(getComputedStyle(el).scrollMarginTop) || 0,
    }),
    behavior,
  });
};
