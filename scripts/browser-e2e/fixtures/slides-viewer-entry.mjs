/**
 * 真 Chromium 夹具的入口：把**真实的** `SlidesViewer`（src/components/preview/slides-viewer.tsx）放进一个与文件预览侧栏
 * 同构的外壳里（固定高度的纵向 flex、正文包一层 `min-h-0 flex-1 overflow-x-hidden overflow-y-auto`，见 local-file-preview.tsx），
 * 样式用真实的 `src/app/globals.css` 经 Tailwind 编译（宿主页的 preflight 就是线上那一份，Shadow DOM 隔离的效果要在这里看）。
 *
 * 由 `scripts/browser-e2e/lib/build-slides-viewer-fixture.mjs` 打成 IIFE（`@/` 指向 src/）。
 *
 * 页面参数：`?src=/deck/a.pptx`（初始演示文稿地址）、`&w=760`（侧栏宽度 px）、`&h=700`（侧栏高度 px）。
 * 暴露给 e2e 脚本的控制柄：`window.__fx = { setSrc(url), setWidth(px), unmount(), mount(), renderUnblocked(url), destroyUnblocked() }`——
 * 换 src = 外壳发现文件被改写；改宽度 = 点了「加宽预览」；unmount / mount = 关掉 / 重新打开侧栏；
 * renderUnblocked / destroyUnblocked 是「外链媒体」一节的对照组（见下面的注释），线上代码里没有。
 */
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";

import { SlidesViewer } from "@/components/preview/slides-viewer";

const q = new URLSearchParams(location.search);

let unblocked = null;
/**
 * 对照组（只给 e2e 的「外链媒体」一节用）：同一份引擎、同一个文件，但 `externalMedia: "allow"`，渲染进页面外的一块屏外容器——
 * 用来证明样本里的外链引用真的会让引擎发请求。没有它，「线上 block 下探针零请求」可能只是样本写坏了（引擎根本没读到那些关系）。
 */
const renderUnblocked = async (src) => {
  const [{ PptxViewer }, buf] = await Promise.all([import("@aiden0z/pptx-renderer"), fetch(src).then((r) => r.arrayBuffer())]);
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;left:0;top:0;width:800px;height:500px;opacity:0;pointer-events:none";
  document.body.appendChild(host);
  const viewer = new PptxViewer(host, { fitMode: "contain", externalMedia: "allow", pdfjs: false, lazyMedia: false, lazySlides: false });
  unblocked = { viewer, host };
  await viewer.open(buf, { listOptions: { windowed: false } });
};
const destroyUnblocked = () => {
  if (!unblocked) return;
  try {
    unblocked.viewer.destroy();
  } catch {
    /* 已销毁 */
  }
  unblocked.host.remove();
  unblocked = null;
};

const App = () => {
  const [src, setSrc] = useState(q.get("src") ?? "/deck/a.pptx");
  const [width, setWidth] = useState(Number(q.get("w") ?? 760));
  const [mounted, setMounted] = useState(true);
  window.__fx = { setSrc, setWidth, unmount: () => setMounted(false), mount: () => setMounted(true), renderUnblocked, destroyUnblocked };
  return h(
    "div",
    {
      id: "sheet",
      style: { width, height: Number(q.get("h") ?? 700) },
      className: "flex flex-col overflow-hidden border border-border bg-background text-foreground",
    },
    h(
      "div",
      { className: "shrink-0 border-b border-border/80 bg-muted/25 px-3 py-2 text-sm" },
      "sheet header（占位：与真实侧栏一样，正文只拿到剩下的高度）",
    ),
    h("div", { id: "body", className: "min-h-0 flex-1 overflow-x-hidden overflow-y-auto" }, mounted ? h(SlidesViewer, { src }) : null),
  );
};

createRoot(document.getElementById("root")).render(h(App));
