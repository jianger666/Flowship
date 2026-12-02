#!/usr/bin/env node
/**
 * 把「真实的 SlidesViewer（含动态加载的 @aiden0z/pptx-renderer）+ 真实的 Tailwind 样式」打成一个可以在真 Chromium 里打开的静态夹具。
 *
 *   node scripts/browser-e2e/lib/build-slides-viewer-fixture.mjs <输出目录>
 *
 * 输出：`<输出目录>/app.js`（IIFE，入口见 fixtures/slides-viewer-entry.mjs；渲染引擎的动态 import 被内联进同一个文件）、
 * `app.css`（src/app/globals.css 经 Tailwind v4 编译）、`index.html`。
 *
 * 为什么要这样做：vitest 没有 DOM，pptx 查看器的「Shadow DOM 能不能挡住宿主的全局样式」「窗口化挂载」「换文件不闪屏」
 * 「加宽预览后滚动位置」只有在真 Chromium + 真 CSS 里才有答案。构建只用仓库里已有的依赖（vite 借 vitest 的、
 * postcss 借 @tailwindcss/postcss 的），不新增依赖。与 build-image-viewer-fixture.mjs 同一套做法。
 *
 * 由 e2e 脚本（r22-slides-viewer.cjs）经 `ELECTRON_RUN_AS_NODE=1` 起子进程调用；也可以直接用 node 跑（调试用）。
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const require = createRequire(path.join(repoRoot, "package.json"));

/** 从 `fromPkg`（顶层 node_modules 里的符号链接 → pnpm 真实目录）出发解析 `name`；pnpm 严格模式下传递依赖要这样找 */
const resolveFrom = (fromPkg, name) => {
  const real = fs.realpathSync(path.join(repoRoot, "node_modules", ...fromPkg.split("/")));
  return createRequire(path.join(real, "noop.js")).resolve(name);
};

export const buildSlidesViewerFixture = async (outDir) => {
  fs.mkdirSync(outDir, { recursive: true });

  // 1) JS：vite（借 vitest 依赖的那份）lib 模式打 IIFE（IIFE 不能分包，动态 import 会被内联）
  const vite = await import(pathToFileURL(resolveFrom("vitest", "vite")).href);
  await vite.build({
    configFile: false,
    root: repoRoot,
    logLevel: "error",
    publicDir: false,
    resolve: { alias: { "@": path.join(repoRoot, "src") } },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    oxc: { jsx: { runtime: "automatic" } },
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      sourcemap: false,
      lib: {
        entry: path.join(repoRoot, "scripts/browser-e2e/fixtures/slides-viewer-entry.mjs"),
        formats: ["iife"],
        name: "SlidesViewerFixture",
        fileName: () => "app.js",
      },
    },
  });

  // 2) CSS：真实的 globals.css 经 Tailwind v4 编译（扫描整个仓库的 class）
  const postcssPath = resolveFrom("@tailwindcss/postcss", "postcss");
  const postcss = require(postcssPath);
  const tailwind = require("@tailwindcss/postcss");
  const cssFile = path.join(repoRoot, "src/app/globals.css");
  const css = fs.readFileSync(cssFile, "utf8");
  const result = await postcss([tailwind({ base: repoRoot })]).process(css, { from: cssFile });
  fs.writeFileSync(path.join(outDir, "app.css"), result.css);

  // 3) 页面壳（html 上挂 light：与 next-themes 的 class 约定一致；`?dark=1` 换成 dark，看深色主题下幻灯片仍是浅色「纸面」）
  //    另外在任何脚本之前给 URL.createObjectURL / revokeObjectURL 装计数：嵌入的图片 / 媒体会变成 blob: 地址，
  //    关掉预览后一个都不该留下（window.__blobs.live 是还没被释放的集合）
  const bootstrap =
    `(function(){var q=new URLSearchParams(location.search);if(q.get("dark")==="1"){document.documentElement.className="dark";}` +
    `var live=new Set(),made=0,c=URL.createObjectURL.bind(URL),r=URL.revokeObjectURL.bind(URL);` +
    `URL.createObjectURL=function(o){var u=c(o);live.add(u);made++;return u;};` +
    `URL.revokeObjectURL=function(u){live.delete(u);return r(u);};` +
    `window.__blobs={live:live,made:function(){return made;}};})();`;
  fs.writeFileSync(
    path.join(outDir, "index.html"),
    `<!doctype html><html lang="zh-CN" class="light"><head><meta charset="utf-8"><title>slides-viewer fixture</title>` +
      `<link rel="stylesheet" href="/app.css"><script>${bootstrap}</script></head>` +
      `<body class="bg-background text-foreground"><div id="root"></div><script src="/app.js"></script></body></html>`,
  );
  return { js: path.join(outDir, "app.js"), css: path.join(outDir, "app.css"), html: path.join(outDir, "index.html") };
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) {
    console.error("用法：node scripts/browser-e2e/lib/build-slides-viewer-fixture.mjs <输出目录>");
    process.exit(2);
  }
  buildSlidesViewerFixture(path.resolve(out)).then(
    (r) => console.log(JSON.stringify(r)),
    (e) => {
      console.error(e && e.stack ? e.stack : e);
      process.exit(1);
    },
  );
}
