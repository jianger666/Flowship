"use client";

/**
 * PPTX 查看器：按原样（版式 / 形状 / 图片 / 图表 / 表格）把演示文稿渲染成一列幻灯片，滚动浏览，←/→ 翻页。
 *
 * 渲染引擎是 @aiden0z/pptx-renderer（浏览器里解 zip → HTML / SVG DOM，不是截图）。它约 2MB（含图表库 echarts），
 * 所以只在第一次打开 pptx 时才动态加载；字节来自 /api/system/local-file-bytes（server 已先过 zip 炸弹守卫）。
 *
 * 安全 / 隔离（pptx 是不可信输入，里面每个字符串都不能信）：
 * - 外部媒体一律拦掉（externalMedia: "block"）：pptx 关系里的网络图片 / 视频链接不会发请求。注意它**只**管这一类——
 *   引擎里「pptx 字符串 → CSS / HTML」的**已知**汇点还有四类，靠 pnpm 补丁（patches/@aiden0z__pptx-renderer@*.patch）补上：
 *   ① 形状 / 文字 / 背景的色值（srgbClr@val 等）原样拼进渐变 / background，夹带 `),url(https://…),` 就是一个页面一挂载就自动发请求的外联
 *      → 补丁让颜色（含渐变色标的 sysClr 兜底）只收 3 / 6 位十六进制；
 *   ② 主题色槽位（accent / dk / lt …）**不**经过上面那条路：图表默认配色直接取它，echarts 把配色拼进 tooltip 的 style.cssText，
 *      夹 `;background-image:url(…)` 就是悬停即外联 → 补丁在读取处和图表出口各过一遍同样的白名单；
 *   ③ 字体名（latin@typeface）变成 CSS font-family，柱形 / 折线图的 tooltip 把它拼进 font:，名字里的换行（XML 字符引用 `&#10;`）
 *      能让 CSS 字符串提前结束、后面的内容变成新声明 → 补丁在出口把控制字符换成空格；
 *   ④ 气泡图 tooltip 的 formatter 返回 HTML、echarts 直接 innerHTML，系列名（pptx 原文）里的标签会在主窗口同源页面里执行
 *      → 补丁给每个插值做 HTML 转义。
 *   **这是对已知入口的审计，不是「引擎没有别的洞」的证明**（顺着引擎里每个 innerHTML / style.cssText / font-family / tooltip 拼装往回查来源）。
 *   防线 = 补丁 + externalMedia:"block" + CSP（目前只是 Report-Only，且 img-src 含 https:，不是第二道墙）：「不外联」是尽力而为，不是绝对保证。
 *   超链接 / 外部媒体的协议白名单是引擎自带的（链接 http / https / mailto；媒体 http / https 且被 block 拦掉）。
 *   行为级验证见 scripts/browser-e2e/r22-slides-viewer.cjs 的「不可信内容」两节（恶意样本 + 外联探针 + 真悬停）；
 *   补丁内容与入口清单的契约见 tests/slides-viewer-contract.test.ts。
 *   依赖版本是精确的：升级引擎时补丁会对不上（pnpm 报错），要重做补丁**并重做入口审计**、重跑那两节，别直接放过。
 *   EMF 内嵌 PDF 的回退渲染也关掉（pdfjs: false，否则会去自动解析 pdfjs 的地址）；zip 限额用引擎推荐值，与 server 守卫是两道。
 * - **没有**的保护（别在别处假设它有）：渲染在主窗口的同源页面里，Shadow DOM 只隔离样式、不是安全边界；
 *   引擎不限页数 / 图表点数 / 渲染时长，恶意的大文件可能把渲染进程拖慢甚至拖垮（zip 限额只管解压体积）。
 * - 渲染进 Shadow DOM：引擎按浏览器默认值（content-box、normal 行高、黑字、16px）排版，没写明样式的文字靠继承；
 *   而宿主页的 Tailwind preflight 把所有元素改成 border-box，还给根字号 / 行高 / 前景色设了值（深色主题下前景色近白）——
 *   同一份 DOM 放进宿主页，文字盒的内宽、行高、文字颜色都会变（e2e 里有对照组实测）。Shadow DOM 把宿主样式挡在外面，
 *   `:host{all:initial}` 再切断继承。这里没有 dangerouslySetInnerHTML：幻灯片 DOM 是引擎用 createElement + textContent 构造的，
 *   pptx 文本基本不经 HTML 解析——**例外有两处**：① 引擎自己有一处 innerHTML（文本里含连续两个空格时，为保留空格走它），赋值前先把 `& < >`
 *   转义成实体，所以文本仍不会被当 HTML 解析（契约测试钉着「引擎里非空的 innerHTML 赋值只有这一处、且先转义」，升级引擎会红、逼着重审）；
 *   ② 图表库 echarts 的 tooltip（它自己拼 HTML / cssText，见上面 ②③④）。
 * - 窗口化：只挂载视口附近的页，滚远了卸载，几百页的演示文稿也不卡。
 *
 * 文件被改写时（外壳换了 src）：新实例先在后台排好版，就绪后再替换旧的，不闪屏、滚动位置保留；
 * 新内容渲染失败则保留旧画面并在顶部提示。预览区变宽 / 变窄（加宽预览、改窗口大小）时引擎会自己重排，
 * 这里把滚动位置按比例放回去，不然会回到顶部。
 */

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ChevronLeft, ChevronRight, Loader2 } from "lucide-react";

import { PreviewToolbar, ToolButton } from "@/components/preview/preview-ui";
import type { PptxViewer } from "@aiden0z/pptx-renderer";

/** 幻灯片列最宽多少（px）：全屏 / 超宽的预览里别把一页放大成海报 */
const MAX_STAGE_WIDTH = 1280;
/** 幻灯片列四周的留白（px）。留白放在舞台外面一层：引擎按舞台的 clientWidth 适配宽度，舞台自己不能带 padding */
const STAGE_PADDING = 16;
/** 首批直接渲染的页数；其余页滚到视口附近才渲染（引擎的窗口化列表） */
const INITIAL_SLIDES = 3;
/** 页占位每批创建多少个（一批一帧）：几百页的演示文稿不会一次性卡住主线程 */
const BATCH_SIZE = 8;

/**
 * Shadow DOM 里的样式：只管舞台的留白 / 最大宽度，幻灯片本身的样式全是引擎写的 inline style。
 * `all: initial` 必须写在同一条规则的最前面，后面的 display / position 才不会被它重置。
 * data-pending：新实例在后台排版时叠在旧实例上方、不可见也不接收点击（宽度规则与正式的一致，排出来的尺寸才对得上）。
 * scroll-margin-top：翻页用 scrollIntoView 对齐到顶部，留出和首页一样的上边距，不让幻灯片贴着滚动区上沿。
 */
export const SLIDES_SHADOW_CSS = `
:host { all: initial; display: block; position: relative; }
.pad { box-sizing: border-box; max-width: ${MAX_STAGE_WIDTH}px; margin: 0 auto; padding: ${STAGE_PADDING}px; }
.pad[data-pending] { position: absolute; top: 0; left: 0; right: 0; visibility: hidden; pointer-events: none; }
[data-slide-index] { scroll-margin-top: ${STAGE_PADDING}px; }
`;

/** 一个渲染实例 = 引擎 + 它所在的那层 DOM（销毁时两个一起拆） */
interface Live {
  viewer: PptxViewer;
  pad: HTMLElement;
}

type Phase = { kind: "loading" } | { kind: "ready" } | { kind: "error"; message: string };

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 被我们自己中止（换文件 / 关闭预览）造成的异常不是失败，不用给用户看 */
const isAbort = (e: unknown, signal: AbortSignal): boolean =>
  signal.aborted || (e instanceof DOMException && e.name === "AbortError");

/** 渲染引擎按需加载：失败（离线 / chunk 过期）要说清楚是哪一步 */
const loadRenderer = () =>
  import("@aiden0z/pptx-renderer").catch((e: unknown) => {
    throw new Error(`渲染组件加载失败：${errText(e)}`);
  });

/** 取 pptx 字节。server 的错误是 { error: "中文原因" }（过大 / 不是 zip / 守卫拒绝 / 不存在…），读不出来再退回状态码 */
const fetchDeck = async (src: string, signal: AbortSignal): Promise<ArrayBuffer> => {
  const res = await fetch(src, { signal });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    throw new Error(typeof body?.error === "string" && body.error ? body.error : `读取失败（HTTP ${res.status}）`);
  }
  return res.arrayBuffer();
};

/** 宿主元素的 Shadow Root（首次调用时创建并塞入样式；之后原样返回） */
const ensureShadow = (host: HTMLElement): ShadowRoot => {
  if (host.shadowRoot) return host.shadowRoot;
  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = SLIDES_SHADOW_CSS;
  root.append(style);
  return root;
};

const prefersReducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** 等 n 个动画帧（后台窗口不出帧时会一直等到可见——那时旧画面仍在屏上，无妨） */
const nextFrames = (n: number): Promise<void> =>
  new Promise((resolve) => {
    const step = (left: number): void => {
      requestAnimationFrame(() => (left <= 1 ? resolve() : step(left - 1)));
    };
    step(n);
  });

/**
 * 拆掉一个实例：engine.destroy 会释放 blob URL / 图表实例 / 观察器，再把它那层 DOM 摘掉。
 * destroy 抛了也不能挡住后面的事：DOM 照摘（finally）、异常不外抛（用户无从处理）——否则新旧两层同时留在屏上，
 * 或「新实例上屏」这一段被异常截断、页面一直停在加载中 / 误报「新内容无法渲染」
 */
const dispose = (live: Live): void => {
  try {
    live.viewer.destroy();
  } catch {
    /* 引擎自己拆不干净：忽略，下面的 DOM 摘除和调用方的后续步骤照常 */
  } finally {
    live.pad.remove();
  }
};

export const SlidesViewer = ({ src }: { src: string }) => {
  // 滚动容器：滚动条在它身上，也是引擎里 IntersectionObserver 的 root（据此按可见性挂载 / 卸载页、判断当前页）
  const scrollRef = useRef<HTMLDivElement>(null);
  // Shadow DOM 宿主：引擎的 DOM 全部渲染进它的 shadowRoot，React 不往里放任何子节点
  const hostRef = useRef<HTMLDivElement>(null);
  // 当前在屏上的渲染实例；翻页要用引擎，换文件内容时也靠它判断「有没有旧画面可以保留」
  const liveRef = useRef<Live | null>(null);
  // 滚动位置占可滚动范围的比例（0~1）：引擎重排（预览区变宽 / 变窄）会清空再重建整列，重排完据此放回原位
  const ratioRef = useRef(0);
  // 加载阶段：loading = 首次渲染中；ready = 有画面可看；error = 首次就失败（没有任何画面）
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  // 文件更新后重新渲染失败：旧画面仍在屏上，用一行提示说明
  const [refreshError, setRefreshError] = useState<string | null>(null);
  // 当前页（0 起，引擎按滚动位置追踪）
  const [current, setCurrent] = useState(0);
  // 总页数
  const [total, setTotal] = useState(0);

  // 取字节 → 渲染。src 变了（文件被改写）就重来一遍；新实例就绪后才替换旧的
  useEffect(() => {
    const scroller = scrollRef.current;
    const host = hostRef.current;
    if (!scroller || !host) return;
    const ctrl = new AbortController();
    const { signal } = ctrl;
    // 本轮创建、还没上屏的实例：中途被中止（换文件 / 关闭）或失败时要原地拆掉
    let building: Live | null = null;
    if (!liveRef.current) setPhase((p) => (p.kind === "loading" ? p : { kind: "loading" }));

    void (async () => {
      try {
        const [mod, buf] = await Promise.all([loadRenderer(), fetchDeck(src, signal)]);
        if (signal.aborted) return;

        const root = ensureShadow(host);
        const pad = document.createElement("div");
        pad.className = "pad";
        // 已有画面在屏上：新实例先在后台排版（不可见），就绪后再换，文件更新时不闪屏
        if (liveRef.current) pad.dataset.pending = "";
        const stage = document.createElement("div");
        pad.append(stage);
        root.append(pad);

        // 自己 new 而不是用静态 open()：这样中途失败 / 被中止时手里有实例，能 destroy（释放 blob URL、图表、观察器）
        const viewer: PptxViewer = new mod.PptxViewer(stage, {
          fitMode: "contain",
          scrollContainer: scroller,
          zipLimits: mod.RECOMMENDED_ZIP_LIMITS,
          externalMedia: "block",
          pdfjs: false,
          lazyMedia: true,
          lazySlides: true,
          onSlideChange: (index) => {
            // 只认已上屏的实例：后台排版的新实例不能动用户正在看的页码。
            // 不能拿 signal.aborted 当门——文件一更新，旧实例那次 effect 的信号就响了，可它在新实例就绪前一直在屏上
            // （新内容失败时更是一直在），被静音的话页码会冻在原地
            if (liveRef.current?.viewer === viewer) setCurrent(index);
          },
          onRenderComplete: () => {
            // 只有已上屏的实例才恢复滚动位置：后台排版的新实例不能动用户正在看的位置
            if (liveRef.current?.viewer !== viewer) return;
            scroller.scrollTop = ratioRef.current * Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          },
        });
        building = { viewer, pad };
        try {
          await viewer.open(buf, {
            listOptions: { windowed: true, initialSlides: INITIAL_SLIDES, batchSize: BATCH_SIZE },
            signal,
          });
        } catch (e) {
          if (isAbort(e, signal)) return;
          throw new Error(`渲染失败：${errText(e)}`);
        }
        if (signal.aborted) return;
        // zip 完好但缺 presentation.xml 的文件，引擎不报错、只给出 0 页——和「真的是空演示文稿」合并成一条说明
        if (viewer.slideCount === 0) throw new Error("没有可显示的幻灯片（文件可能已损坏，或演示文稿本身是空的）");

        // 引擎按可见性挂载页靠 IntersectionObserver，首批通知要过一两帧才送达：等视口附近的页都画好再上屏，
        // 否则替换的那一帧会露出还没渲染的白色占位（滚在长演示文稿中间时尤其明显）
        await nextFrames(2);
        if (signal.aborted) return;

        // 就绪：先让新的上屏、再拆旧的（同一帧内完成）
        const prev = liveRef.current;
        building = null;
        liveRef.current = { viewer, pad };
        pad.removeAttribute("data-pending");
        if (prev) dispose(prev);
        // 后台排版期间新实例的页码通知被挡掉了（onSlideChange 只认已上屏的），上屏这一刻补读一次它当前的页
        setCurrent(viewer.currentSlideIndex);
        setTotal(viewer.slideCount);
        setRefreshError(null);
        setPhase({ kind: "ready" });
      } catch (e) {
        if (isAbort(e, signal)) return;
        const message = errText(e);
        // 失败的那一份可能已经渲染了一半：拆掉，别留半截 DOM 在屏上
        if (building) dispose(building);
        building = null;
        if (liveRef.current) setRefreshError(message);
        else setPhase({ kind: "error", message });
      }
    })();

    return () => {
      ctrl.abort();
      if (building) dispose(building);
      building = null;
    };
  }, [src]);

  // 卸载：拆掉屏上的实例
  useEffect(
    () => () => {
      const live = liveRef.current;
      liveRef.current = null;
      if (live) dispose(live);
    },
    [],
  );

  const onScroll = () => {
    const el = scrollRef.current;
    const viewer = liveRef.current?.viewer;
    // 引擎重排期间内容被清空，浏览器会把 scrollTop 夹到 0——那不是用户的位置，不记
    if (!el || !viewer || viewer.isRendering) return;
    const range = el.scrollHeight - el.clientHeight;
    ratioRef.current = range > 0 ? el.scrollTop / range : 0;
  };

  const go = (delta: 1 | -1) => {
    const viewer = liveRef.current?.viewer;
    if (!viewer) return;
    // 读引擎自己的当前页而不是 state：连按时 state 还没来得及重渲，会算错
    const next = Math.min(viewer.slideCount - 1, Math.max(0, viewer.currentSlideIndex + delta));
    void viewer.goToSlide(next, { behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (e.key === "ArrowRight") go(1);
    else if (e.key === "ArrowLeft") go(-1);
    else return;
    e.preventDefault();
  };

  return (
    // ←/→ 挂在最外层、不挂在滚动区上：上一页 / 下一页按钮的提示写着「←」「→」，而鼠标点过按钮后焦点在按钮上、不在滚动区里——
    // 挂在滚动区上的话，点完按钮再按方向键就没反应了。按钮本身不吃方向键，不冲突（code-viewer 的根节点也是这个做法）。
    <div className="flex h-full min-h-0 flex-col" onKeyDown={onKeyDown}>
      {phase.kind === "ready" && (
        <PreviewToolbar
          left={
            <span className="tabular-nums">
              第 {current + 1} / {total} 页
            </span>
          }
          right={
            <>
              <ToolButton label="上一页" shortcut="←" onClick={() => go(-1)} disabled={current <= 0}>
                <ChevronLeft />
              </ToolButton>
              <ToolButton label="下一页" shortcut="→" onClick={() => go(1)} disabled={current >= total - 1}>
                <ChevronRight />
              </ToolButton>
            </>
          }
        />
      )}
      {refreshError && (
        <p role="status" className="shrink-0 border-b border-border/70 bg-muted/20 px-3 py-1.5 text-xs text-warning">
          文件已更新，但新内容无法渲染（{refreshError}），当前显示的是旧内容
        </p>
      )}
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          role="region"
          aria-label="幻灯片"
          tabIndex={0}
          onScroll={onScroll}
          className="h-full overflow-auto bg-muted/30 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <div ref={hostRef} />
        </div>
        {phase.kind !== "ready" && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background px-5 text-center text-sm text-muted-foreground">
            {phase.kind === "loading" ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                加载中…
              </>
            ) : (
              <>
                <p className="text-destructive">{phase.message}</p>
                <p className="text-xs">请使用「在文件夹中显示」或「用系统应用打开」</p>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
