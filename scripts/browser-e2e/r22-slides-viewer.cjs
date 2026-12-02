"use strict";
/**
 * R22 真 Electron：文件预览里的「幻灯片（pptx）查看器」端到端。
 *
 * 页面是**真实的** `SlidesViewer`（含动态加载的 @aiden0z/pptx-renderer 渲染引擎）+ 与文件预览侧栏同构的外壳 + **真实的** Tailwind 样式
 * （`scripts/browser-e2e/lib/build-slides-viewer-fixture.mjs` 打包），放进真 Chromium 的默认 session，经本地 http（127.0.0.1 随机端口）加载。
 * pptx 是 `lib/make-test-pptx.cjs` 现造的真实 OOXML 字节（文字框 / 形状 / 裁剪图片 / 表格 / 图表），由本脚本起的 http 服务按
 * `/api/system/local-file-bytes` 的口径返回（成功是字节，失败是 { error }）。输入是真输入事件（`webContents.sendInputEvent`）。
 *
 * 验证的事实（vitest 没有 DOM，这些只有真浏览器里才有答案）：
 * - 引擎的 DOM 渲染进 Shadow DOM：React 不往宿主里放子节点；`:host{all:initial}` 切断继承；幻灯片宽度贴合舞台、16:9 比例对
 * - 对照组：同一页 DOM 放进宿主页会继承宿主的前景色 / 字号 / 行高并被改成 border-box，Shadow DOM 里则是浏览器默认值（隔离确有必要）
 * - 裁剪图片按引擎的版式显示；图片是 blob: 地址且加载成功；表格 / 图表真的画出来了
 * - 窗口化：几十页的演示文稿只挂载视口附近的页，滚远了卸载；页码指示跟着滚动走
 * - 翻页：上一页 / 下一页按钮（真鼠标点击）、←/→ 键（真键盘；含「鼠标点过按钮、焦点在按钮上」时也翻页）、首页 / 末页处按钮置灰；Tab 键走进滚动区时有可见的焦点环
 * - 预览区变宽 / 变窄后，引擎整列重排，滚动位置按比例放回（不回到顶部）；超宽时舞台封顶并居中
 * - 文件被改写（换 src）：新内容在后台排好版再替换旧的，全程没有「空白 / 加载中」的帧、视口里没有白色占位，滚动位置保留（含 40 页滚在中间的情形）；
 *   新内容渲染失败 → 保留旧画面 + 顶部提示，下一次成功后提示消失
 * - 竞态：连续换文件、加载中关闭又立刻重开，最终状态正确、没有残留的半截 DOM；全程结束后 blob: 地址一个不留
 * - 首次失败的几种形态（文件不存在 / 守卫拒绝 / 服务出错 / 不是有效 pptx / 没有幻灯片）各自给出明确的中文原因
 * - 关闭预览后所有 blob: 地址都被释放；深色主题下幻灯片仍是白色「纸面」
 * - 不可信内容（第 12 / 12b / 12c 节，探针 = 本脚本另起的本地 http 服务，任何打到它的请求都是外联）：
 *   形状 / 背景 / 文字的色值夹带 url()、气泡图系列名当 HTML、图表默认配色（主题色槽位，srgbClr 与 sysClr 两种写法、sysClr 的 lastClr / val 两条取值腿）
 *   与图例字体名夹带 CSS——都不外联、不执行（sysClr 另有「合法 lastClr 照常生效」的对照组）；
 *   pptx 关系里的外链媒体（图片 / 填充 / 背景，embed 与 link 两种写法）被 `externalMedia:"block"` 拦下，并有「不拦就会发请求」的对照组
 *   （证明样本是活的）。这是对**已知**入口的验证，不是引擎没有别的洞的证明（见 slides-viewer.tsx 头注释与契约测试）
 *
 * 可选环境变量：
 *   SLIDES_E2E_SHOTS=<目录>   把关键画面存成 png（人工看效果用；不设就不存）
 *   SLIDES_E2E_EXTRA=<pptx>   额外渲染一个真实文件并截图（只检查渲染出了页、没有报错）
 *
 * 不碰 Flowship / FlowshipTest 与 8676 / 8776 / 8876；userData 指向临时目录；窗口 show:false。
 *
 * 只能经启动器运行：
 *   node scripts/browser-e2e/run.mjs scripts/browser-e2e/r22-slides-viewer.cjs --timeout 170
 */
const { app, BrowserWindow } = require("electron");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { makePptx, makePng, textBox, rect, pic, blipFill, table, chart, gradFill, bubbleChartXml, barChartXml, BAR_CHART_XML, zip } = require("./lib/make-test-pptx.cjs");

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fs-slides-")));
app.setPath("userData", path.join(TMP, "userData"));
app.on("window-all-closed", () => {});

const results = [];
const check = (id, name, ok, detail) => {
  results.push({ id, name, ok: !!ok });
  console.log(`SMOKE ${ok ? "PASS" : "FAIL"} ${id} ${name}${detail !== undefined ? ` ${JSON.stringify(detail)}` : ""}`);
};
const info = (msg, detail) => console.log(`SMOKE INFO ${msg}${detail !== undefined ? ` ${JSON.stringify(detail)}` : ""}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 轮询直到 fn 返回真值（返回该值）或超时（返回 null） */
const waitFor = async (fn, ms = 4000, step = 50) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(step);
  }
};

// ───────────────────────── 测试演示文稿（真实 OOXML 字节）─────────────────────────
const IN = 914400;
const heading = (t) => textBox({ x: 0.5 * IN, y: 0.35 * IN, w: 9 * IN, h: 0.9 * IN, paragraphs: [t], size: 32, bold: true, color: "1F3864" });

/** 左半红、右半蓝的 200×100 图：裁掉左 50% 之后应只剩蓝色，宽高比 1:1 */
const SPLIT_PNG = makePng(200, 100, (x) => (x < 100 ? [220, 40, 40, 255] : [40, 80, 220, 255]));

const buildDecks = () => ({
  // 4 页：形状 / 裁剪图片 / 表格 / 图表 + 列表
  "a.pptx": makePptx({
    media: [SPLIT_PNG],
    charts: [BAR_CHART_XML],
    slides: [
      {
        shapes: [
          heading("SLIDE-A1 标题页"),
          textBox({ x: 0.5 * IN, y: 1.5 * IN, w: 7 * IN, h: 0.6 * IN, paragraphs: ["副标题：文字框 / 形状 / 底色"], size: 20 }),
          rect({ x: 0.5 * IN, y: 2.5 * IN, w: 3.5 * IN, h: 1 * IN, fill: "2E75B6", geom: "roundRect", text: "圆角矩形" }),
          rect({ x: 4.5 * IN, y: 2.5 * IN, w: 1 * IN, h: 1 * IN, fill: "70AD47", geom: "ellipse" }),
        ],
      },
      {
        bg: "FFF8E1",
        shapes: [
          heading("SLIDE-A2 图片裁剪"),
          pic({ x: 0.5 * IN, y: 1.5 * IN, w: 3 * IN, h: 3 * IN, crop: { l: 50000 } }),
          textBox({ x: 4.2 * IN, y: 2 * IN, w: 5 * IN, h: 1 * IN, paragraphs: ["左边是裁掉一半的图：只该看到蓝色"], size: 18 }),
        ],
      },
      {
        shapes: [
          heading("SLIDE-A3 表格"),
          table({
            x: 0.5 * IN,
            y: 1.5 * IN,
            w: 8 * IN,
            h: 2.4 * IN,
            rows: [
              ["表头一", "表头二", "表头三"],
              ["A2单元格", "B2单元格", "C2单元格"],
              ["A3单元格", "B3单元格", "C3单元格"],
            ],
          }),
        ],
      },
      {
        shapes: [
          heading("SLIDE-A4 图表与列表"),
          textBox({ x: 0.5 * IN, y: 1.5 * IN, w: 4 * IN, h: 2.5 * IN, paragraphs: ["第一条要点", "第二条要点", "第三条要点"], size: 20, bullet: true }),
          chart({ x: 5 * IN, y: 1.4 * IN, w: 4.2 * IN, h: 3.4 * IN }),
        ],
      },
    ],
  }),
  // 6 页：每页底色不同，用来在「换文件」时一眼看出是旧的还是新的
  "b.pptx": makePptx({
    slides: ["E3F2FD", "E8F5E9", "FFF3E0", "F3E5F5", "FBE9E7", "E0F7FA"].map((bg, i) => ({
      bg,
      shapes: [heading(`SLIDE-B${i + 1} 第 ${i + 1} 页`)],
    })),
  }),
  // 40 页：窗口化挂载 / 卸载
  "many.pptx": makePptx({
    slides: Array.from({ length: 40 }, (_, i) => ({
      bg: i % 2 ? "F5F5F5" : "FFFFFF",
      shapes: [heading(`SLIDE-M${i + 1}`)],
    })),
  }),
  // 能解开 zip，但里面没有 presentation.xml（改了扩展名的别的 zip）
  "bad.pptx": zip([{ name: "hello.txt", data: "not a presentation" }]),
  // 根本不是 zip（server 的 bytes 路由会先拦下；这里直接送到浏览器，验证渲染引擎解析失败时的表现）
  "garbage.pptx": Buffer.from("this is definitely not a zip archive ".repeat(20)),
  // 合法的演示文稿，但一页都没有
  "empty.pptx": makePptx({ slides: [] }),
});

/**
 * 恶意演示文稿（不可信内容）：pptx 是别人发来的文件，里面的字符串都不能信。三条攻击路径各一份样本——
 *  1. 色值夹带 CSS：`srgbClr@val` 在引擎里原样拼进渐变 / background。色标写成 `000,#fff),url(<探针>),linear-gradient(0deg,#000`，
 *     按 CSS 语法就是多一层 `url()` 背景——页面一挂载浏览器就去取，绕过 `externalMedia:"block"`（那只拦关系里的外部媒体）。
 *     样本三处：形状渐变、幻灯片背景渐变、文字渐变（引擎里是三条不同的拼接路径）。
 *  2. 气泡图系列名当 HTML：气泡图 tooltip 的 formatter 返回 HTML 字符串，echarts 直接 innerHTML；系列名是 pptx 原文，
 *     写成 `<img onerror=…>`，悬停就在主窗口同源页面里执行脚本。
 *  3. 对照组：正常的 srgbClr / 主题色形状必须照常渲染（防止「修成全黑」也算通过）。
 * 探针 = 本脚本起的另一个本地 http 服务（独立端口）：任何落到它身上的请求都是外联。
 */
const evilColor = (probeBase, tag) => `000,#fff),url(${probeBase}/${tag}.png),linear-gradient(0deg,#000`;
const BUBBLE_SERIES = (probeBase) =>
  `<img src="${probeBase}/pwn-tooltip.png" onload="window.__xss=1" onerror="window.__xss=1">BUBBLE`;
const buildEvilDeck = (probeBase) =>
  makePptx({
    charts: [bubbleChartXml({ seriesName: BUBBLE_SERIES(probeBase), color: "FF0000" })],
    slides: [
      {
        bgXml: gradFill([{ pos: 0, clr: evilColor(probeBase, "pwn-bg") }, { pos: 100, clr: "FFFFFF" }]),
        shapes: [
          textBox({ x: 0.5 * IN, y: 0.3 * IN, w: 9 * IN, h: 0.8 * IN, paragraphs: ["SLIDE-E1 不可信内容"], size: 28, bold: true, color: "1F3864" }),
          rect({
            x: 0.5 * IN, y: 1.3 * IN, w: 2.4 * IN, h: 0.9 * IN,
            fillXml: gradFill([{ pos: 0, clr: evilColor(probeBase, "pwn-shape") }, { pos: 100, clr: "0000FF" }]),
            text: "GRADIENT-SHAPE",
          }),
          textBox({
            x: 0.5 * IN, y: 2.4 * IN, w: 2.4 * IN, h: 0.7 * IN, paragraphs: ["GRADIENT-TEXT"], size: 24, bold: true,
            textFillXml: gradFill([{ pos: 0, clr: evilColor(probeBase, "pwn-text") }, { pos: 100, clr: "00AA00" }]),
          }),
          rect({ x: 0.5 * IN, y: 3.4 * IN, w: 1.1 * IN, h: 0.8 * IN, fill: "FF8000", text: "ORANGE" }),
          rect({ x: 1.8 * IN, y: 3.4 * IN, w: 1.1 * IN, h: 0.8 * IN, fillXml: '<a:solidFill><a:schemeClr val="accent2"/></a:solidFill>', text: "SCHEME" }),
          chart({ x: 3.3 * IN, y: 1.3 * IN, w: 6.2 * IN, h: 3.9 * IN }),
        ],
      },
    ],
  });

/**
 * 恶意图表（不可信内容，第 4 / 5 条路径）：图表的默认配色和图例字体不经过形状 / 文字的色值校验，是另外两条进 echarts 的路。
 *  4. 主题色槽位：系列没写填充时气泡取图表默认配色（主题 accent1..6）。accent1 写成 `FF0000;background-image:url(<探针>)`，
 *     echarts 把配色原样拼进 tooltip 的 `style.cssText`（`border-color:…`）——悬停 tooltip 一弹出就去取 url。
 *  5. 图例字体名：图例文字的 `latin@typeface` 引擎做成 CSS font-family；柱形图 / 折线图的 tooltip 直接用图例的文字样式，于是它进了 tooltip 的 `font:`。
 *     字体名里夹一个换行 + `;` + `background-image:url(…)`（XML 字符引用 `&#10;`，裸换行会被解析器规整成空格）：CSS 字符串遇到换行就提前结束，
 *     后面的内容变成新的声明。
 * 两条各打一个不同的探针路径，哪条没堵住一眼就能看出来。
 */
const EVIL_THEME_ACCENT = (probeBase) => `FF0000;background-image:url(${probeBase}/pwn-theme.png)`;
const EVIL_LEGEND_FONT = (probeBase) => `Arial\n;background-image:url(${probeBase}/pwn-font.png);--x:\n`;
const buildEvilThemeDeck = (probeBase) =>
  makePptx({
    accents: [EVIL_THEME_ACCENT(probeBase)],
    charts: [bubbleChartXml({ seriesName: "BUBBLE-DEFAULT-COLOR", color: null })],
    slides: [{ shapes: [heading("SLIDE-E2 图表默认配色（主题色槽位）"), chart({ x: 0.5 * IN, y: 1.3 * IN, w: 9 * IN, h: 3.9 * IN })] }],
  });
/**
 *  4b. 主题色槽位的 **sysClr 写法**：引擎读取处（`Tm`）除了 srgbClr 还有 sysClr 一支，取 `lastClr ?? val`——两条取值腿，各一份样本：
 *     - lastClr 腿：`<a:sysClr val="windowText" lastClr="FF0000;background-image:url(<探针>)"/>`
 *     - val 腿：不写 lastClr，payload 放在 `val`（OOXML 里它本是枚举，不可信文件想写什么都行）
 *     出口 `hc` 的第二道白名单在引擎里**没有独立的输入入口**（colorScheme 的唯一写入者就是 `Tm`，已校验），行为上摸不到它，只能靠补丁文本契约
 *     （tests/slides-viewer-contract.test.ts）+ 变异验证兜着——这里如实不假装测了它。
 *  对照组：合法的 `sysClr lastClr="FF0000"` → 没写填充的气泡取默认配色 = 纯红（e2e 在画布里找得到）。证明 sysClr 分支是活的、
 *  白名单没把合法颜色一律误杀成黑色，也证明上面两份「没外联」不是因为这条路根本没走到。
 */
const EVIL_SYS_LASTCLR = (probeBase) => ({ sysClr: `FF0000;background-image:url(${probeBase}/pwn-sysclr.png)` });
const EVIL_SYS_VAL = (probeBase) => ({ sysClr: null, val: `windowText;background-image:url(${probeBase}/pwn-sysval.png)` });
const themeSlotDeck = (accent, marker, title) =>
  makePptx({
    accents: [accent],
    charts: [bubbleChartXml({ seriesName: "BUBBLE-DEFAULT-COLOR", color: null })],
    slides: [{ shapes: [heading(`${marker} ${title}`), chart({ x: 0.5 * IN, y: 1.3 * IN, w: 9 * IN, h: 3.9 * IN })] }],
  });
const buildEvilThemeSysDeck = (probeBase) => themeSlotDeck(EVIL_SYS_LASTCLR(probeBase), "SLIDE-E5", "主题色槽位 sysClr（lastClr 腿）");
const buildEvilThemeSysValDeck = (probeBase) => themeSlotDeck(EVIL_SYS_VAL(probeBase), "SLIDE-E6", "主题色槽位 sysClr（val 腿）");
const buildThemeSysControlDeck = () => themeSlotDeck({ sysClr: "FF0000" }, "SLIDE-E7", "主题色槽位 sysClr 对照组（合法 lastClr）");
const buildEvilFontDeck = (probeBase) =>
  makePptx({
    charts: [barChartXml({ legendTypeface: EVIL_LEGEND_FONT(probeBase) })],
    slides: [{ shapes: [heading("SLIDE-E3 图例字体名"), chart({ x: 0.5 * IN, y: 1.3 * IN, w: 9 * IN, h: 3.9 * IN })] }],
  });

/**
 * 外链媒体样本（第 6 条路径，与上面五条不同类：这是 pptx **关系**里的外部目标，由 `externalMedia:"block"` 拦）：
 * 关系文件里写 `TargetMode="External"` + 网络地址，引擎遇到就会（在 allow 时）把它当图片地址去取。样本覆盖引擎里读外链的几种位置：
 *  - 图片形状（`p:pic` 的 `a:blip r:embed`）→ /ext-pic.png
 *  - 形状的图片填充（`r:embed`）→ /ext-fill.png；形状的图片填充（`r:link` 写法）→ /ext-link.png
 *  - 幻灯片背景图 → /ext-bg.png
 * 另放一张**内嵌**的图（对照：block 只拦外链，内嵌图必须照常显示成 blob: 地址）。
 * 对照组（见 12c 节）：同一份文件在 `externalMedia:"allow"` 下渲染，探针必须收到这几个路径——证明样本是活的。
 */
const EXT_TAGS = ["ext-bg", "ext-pic", "ext-fill", "ext-link"];
const buildExternalMediaDeck = (probeBase) =>
  makePptx({
    media: [SPLIT_PNG],
    slides: [
      {
        bgXml: blipFill("rId90"),
        externalRels: [
          ["rId90", "image", `${probeBase}/ext-bg.png`],
          ["rId91", "image", `${probeBase}/ext-pic.png`],
          ["rId92", "image", `${probeBase}/ext-fill.png`],
          ["rId93", "image", `${probeBase}/ext-link.png`],
        ],
        shapes: [
          heading("SLIDE-E4 外链媒体"),
          pic({ x: 0.5 * IN, y: 1.4 * IN, w: 2 * IN, h: 2 * IN, rid: "rId91" }),
          rect({ x: 3 * IN, y: 1.4 * IN, w: 2 * IN, h: 2 * IN, fillXml: blipFill("rId92"), text: "FILL-EMBED" }),
          rect({ x: 5.5 * IN, y: 1.4 * IN, w: 2 * IN, h: 2 * IN, fillXml: blipFill("rId93", "link"), text: "FILL-LINK" }),
          pic({ x: 8 * IN, y: 1.4 * IN, w: 1.2 * IN, h: 1.2 * IN, mediaIndex: 0 }),
        ],
      },
    ],
  });

/** 探针服务：记下所有打过来的请求（回 1×1 PNG，让 `url()` 背景 / `<img>` 能「成功」加载——不成功就无从区分「没发请求」和「请求失败」） */
const startProbe = () =>
  new Promise((resolve, reject) => {
    const hits = [];
    const png = makePng(1, 1, () => [0, 0, 0, 255]);
    const server = http.createServer((req, res) => {
      hits.push(req.url);
      res.setHeader("content-type", "image/png");
      res.end(png);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      if (FORBIDDEN_PORTS.has(port)) {
        server.close();
        return startProbe().then(resolve, reject);
      }
      resolve({ server, hits, base: `http://127.0.0.1:${port}` });
    });
  });

// ───────────────────────── 构建夹具 + 起静态服务 ─────────────────────────
const buildFixture = (outDir) => {
  const builder = path.resolve(__dirname, "lib/build-slides-viewer-fixture.mjs");
  // 本进程是 Electron：ELECTRON_RUN_AS_NODE=1 让同一个二进制按纯 node 跑构建脚本（只在这个子进程里设，不影响本进程）
  const r = spawnSync(process.execPath, [builder, outDir], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    encoding: "utf8",
    timeout: 150_000,
  });
  if (r.status !== 0) throw new Error(`夹具构建失败（exit ${r.status}）：\n${r.stderr || r.stdout}`);
};

const FORBIDDEN_PORTS = new Set([8676, 8776, 8876]);
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const startServer = (dir, decks) =>
  new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, "http://x");
      const name = decodeURIComponent(u.pathname);
      if (name === "/" || name === "/index.html") {
        res.setHeader("content-type", "text/html; charset=utf-8");
        return res.end(fs.readFileSync(path.join(dir, "index.html")));
      }
      if (name === "/app.js" || name === "/app.css") {
        res.setHeader("content-type", name.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8");
        return res.end(fs.readFileSync(path.join(dir, name.slice(1))));
      }
      if (name.startsWith("/deck/")) {
        const key = name.slice(6);
        const json = (status, error) => {
          res.statusCode = status;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ error }));
        };
        // 与 /api/system/local-file-bytes 的错误口径一致：{ error: "中文原因" }
        if (key === "missing.pptx") return json(404, "文件不存在");
        if (key === "bomb.pptx") return json(422, "压缩包解压后体积过大，疑似压缩炸弹，已拒绝预览");
        if (key === "oops.pptx") {
          res.statusCode = 500;
          res.setHeader("content-type", "text/plain");
          return res.end("boom");
        }
        const body = decks[key];
        if (!body) return json(404, "文件不存在");
        const delay = Number(u.searchParams.get("delay") ?? 0);
        const send = () => {
          res.setHeader("content-type", PPTX_MIME);
          res.setHeader("cache-control", "no-cache");
          res.end(body);
        };
        return delay > 0 ? setTimeout(send, delay) : send();
      }
      res.statusCode = 404;
      res.end("not found");
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      if (FORBIDDEN_PORTS.has(port)) {
        server.close();
        return startServer(dir, decks).then(resolve, reject);
      }
      resolve({ server, base: `http://127.0.0.1:${port}` });
    });
  });

// ───────────────────────── 页内快照（在页面里执行，必须自包含）─────────────────────────
/** 把查看器当前的可观察状态读成一个纯 JSON 对象。只看「正式上屏」的那层（.pad 里没有 data-pending 的） */
const snapFn = () => {
  const scroller = document.querySelector('[role="region"][aria-label="幻灯片"]');
  const host = scroller ? scroller.firstElementChild : null;
  const shadow = host ? host.shadowRoot : null;
  const pads = shadow ? [...shadow.querySelectorAll(".pad")] : [];
  const live = pads.find((p) => !p.hasAttribute("data-pending")) || null;
  const pending = pads.find((p) => p.hasAttribute("data-pending")) || null;
  const items = live ? [...live.querySelectorAll("[data-slide-index]")] : [];
  const wrappers = items.map((i) => i.firstElementChild);
  const mounted = [];
  wrappers.forEach((w, i) => {
    if (w && w.dataset.mounted === "1") mounted.push(i);
  });
  const stage = live ? live.firstElementChild : null;
  const text = document.body.innerText;
  const pm = /第 (\d+) \/ (\d+) 页/.exec(text);
  const region = scroller ? scroller.parentElement : null;
  const overlay = region ? [...region.children].find((c) => c !== scroller) : null;
  const status = document.querySelector('p[role="status"]');
  const btn = (label) => {
    const b = document.querySelector(`button[aria-label="${label}"]`);
    return b ? { disabled: b.disabled } : null;
  };
  const w0 = wrappers[0];
  const range = scroller ? scroller.scrollHeight - scroller.clientHeight : 0;
  // 视口里能看到的、却还没渲染内容的占位（白框）个数：换文件 / 重排之后不该出现
  const sr = scroller ? scroller.getBoundingClientRect() : null;
  let visibleUnmounted = 0;
  if (sr) {
    wrappers.forEach((w) => {
      if (!w || w.dataset.mounted === "1") return;
      const r = w.getBoundingClientRect();
      if (r.bottom > sr.top && r.top < sr.bottom) visibleUnmounted++;
    });
  }
  return {
    hasRegion: !!scroller,
    hasShadow: !!shadow,
    hostKids: host ? host.childElementCount : -1,
    hostDisplay: host ? getComputedStyle(host).display : null,
    hostColor: host ? getComputedStyle(host).color : null,
    pads: pads.length,
    hasPending: !!pending,
    pendingHidden: pending ? getComputedStyle(pending).visibility === "hidden" : null,
    slides: items.length,
    mounted,
    visibleUnmounted,
    shadowText: live ? live.textContent : "",
    page: pm ? Number(pm[1]) : null,
    total: pm ? Number(pm[2]) : null,
    scrollTop: scroller ? scroller.scrollTop : -1,
    scrollHeight: scroller ? scroller.scrollHeight : -1,
    clientHeight: scroller ? scroller.clientHeight : -1,
    clientWidth: scroller ? scroller.clientWidth : -1,
    ratio: range > 0 ? scroller.scrollTop / range : 0,
    stageWidth: stage ? stage.clientWidth : 0,
    padWidth: live ? live.getBoundingClientRect().width : 0,
    padLeft: live ? live.getBoundingClientRect().left : 0,
    w0: w0 ? { w: w0.offsetWidth, h: w0.offsetHeight, bg: getComputedStyle(w0).backgroundColor } : null,
    overlay: overlay ? overlay.innerText : null,
    status: status ? status.innerText : null,
    prev: btn("上一页"),
    next: btn("下一页"),
    blobsLive: window.__blobs ? window.__blobs.live.size : -1,
    blobsMade: window.__blobs ? window.__blobs.made() : -1,
  };
};

/** 恶意样本页的「样式面」：渲染出来的 DOM 里有没有 url(…) 外联、渐变是否还在、对照组颜色是否照常（在页面里执行，自包含） */
const evilScanFn = (probeOrigin) => {
  const scroller = document.querySelector('[role="region"][aria-label="幻灯片"]');
  const host = scroller ? scroller.firstElementChild : null;
  const shadow = host ? host.shadowRoot : null;
  const pad = shadow ? shadow.querySelector(".pad:not([data-pending])") : null;
  if (!pad) return null;
  const els = [pad, ...pad.querySelectorAll("*")];
  let urlRefs = 0;
  const gradients = [];
  const fills = new Set();
  const bgs = new Set();
  for (const el of els) {
    const cs = getComputedStyle(el);
    const raw = `${el.getAttribute("style") || ""} ${cs.backgroundImage} ${cs.background}`;
    // 任何指向探针的引用（含被浏览器规整过的 computed 值），或 style 里出现 url(http…)
    if (raw.includes(probeOrigin) || /url\(\s*["']?https?:/i.test(raw)) urlRefs++;
    if (/gradient/i.test(el.getAttribute("style") || "")) gradients.push((el.getAttribute("style") || "").slice(0, 160));
    bgs.add(cs.backgroundColor);
    const fill = el.getAttribute("fill");
    if (fill) fills.add(fill.toLowerCase());
  }
  return {
    elements: els.length,
    urlRefs,
    gradients: gradients.length,
    gradientSample: gradients[0] || null,
    // 对照组：橙色（srgbClr FF8000）、主题色 accent2（C0504D）——渲染成 CSS 背景色或 SVG fill 都算
    orange: bgs.has("rgb(255, 128, 0)") || fills.has("#ff8000"),
    scheme: bgs.has("rgb(192, 80, 77)") || fills.has("#c0504d"),
    text: pad.textContent || "",
  };
};

/** 在画布里找「纯红」的气泡，返回它在视口里的坐标（e2e 靠它把真鼠标移上去；画布像素按 width / 显示宽度 换算） */
const bubbleAtFn = () => {
  const scroller = document.querySelector('[role="region"][aria-label="幻灯片"]');
  const host = scroller ? scroller.firstElementChild : null;
  const shadow = host ? host.shadowRoot : null;
  if (!shadow) return null;
  for (const cv of shadow.querySelectorAll("canvas")) {
    const w = cv.width;
    const h = cv.height;
    if (!w || !h) continue;
    const data = cv.getContext("2d").getImageData(0, 0, w, h).data;
    let sx = 0;
    let sy = 0;
    let n = 0;
    for (let y = 0; y < h; y += 2) {
      for (let x = 0; x < w; x += 2) {
        const i = (y * w + x) * 4;
        if (data[i] > 200 && data[i + 1] < 90 && data[i + 2] < 90 && data[i + 3] > 100) {
          sx += x;
          sy += y;
          n++;
        }
      }
    }
    if (n > 20) {
      const r = cv.getBoundingClientRect();
      return { x: r.left + (sx / n) * (r.width / w), y: r.top + (sy / n) * (r.height / h), pixels: n };
    }
  }
  return null;
};

/**
 * echarts HTML tooltip 的现状（在页面里执行，自包含）。容器靠 echarts 写死的 `z-index:9999999` 认；needle 是它里面该有的文字
 * （气泡图 formatter 的 "size: "，柱形图是系列名）。返回：是否弹出、文字、容器的 style 属性、容器和后代里**计算出来**的背景图
 * （看真正生效的声明，而不是找字符串——被转义进引号里的 url( 文字是无害的）、容器的 font-family、里面有没有真的 <img>、脚本有没有执行过。
 */
const tipFn = (needle = "size: ") => {
  const scroller = document.querySelector('[role="region"][aria-label="幻灯片"]');
  const host = scroller ? scroller.firstElementChild : null;
  const shadow = host ? host.shadowRoot : null;
  if (!shadow) return null;
  const tip = [...shadow.querySelectorAll("div")].find((d) => d.style && d.style.zIndex === "9999999" && (d.textContent || "").includes(needle)) || null;
  const bgImages = [];
  if (tip) {
    for (const el of [tip, ...tip.querySelectorAll("*")]) {
      const bg = getComputedStyle(el).backgroundImage;
      if (bg && bg !== "none") bgImages.push(bg.slice(0, 120));
    }
  }
  return {
    shown: !!tip,
    text: tip ? tip.textContent : "",
    css: tip ? tip.getAttribute("style") || "" : "",
    bgImages,
    fontFamily: tip ? getComputedStyle(tip).fontFamily : "",
    imgs: shadow.querySelectorAll("img").length,
    xss: window.__xss === undefined ? null : window.__xss,
  };
};

/** 第一张图表画布在视口里的矩形（图表没有可靠的颜色可找：默认配色被校验成黑色，e2e 在这块矩形里扫一遍悬停找气泡） */
const chartCanvasFn = () => {
  const scroller = document.querySelector('[role="region"][aria-label="幻灯片"]');
  const host = scroller ? scroller.firstElementChild : null;
  const shadow = host ? host.shadowRoot : null;
  if (!shadow) return null;
  for (const cv of shadow.querySelectorAll("canvas")) {
    const r = cv.getBoundingClientRect();
    if (r.width > 100 && r.height > 100) return { left: r.left, top: r.top, width: r.width, height: r.height };
  }
  return null;
};

/**
 * 外链媒体样本页的「媒体面」（在页面里执行，自包含）：渲染出来的 DOM 里有没有任何元素去引用探针地址（src / href / 背景图），
 * 以及内嵌的对照图（blob: 地址）是否加载成功。
 */
const extMediaScanFn = (probeOrigin) => {
  const scroller = document.querySelector('[role="region"][aria-label="幻灯片"]');
  const host = scroller ? scroller.firstElementChild : null;
  const shadow = host ? host.shadowRoot : null;
  const pad = shadow ? shadow.querySelector(".pad:not([data-pending])") : null;
  if (!pad) return null;
  const els = [pad, ...pad.querySelectorAll("*")];
  const refs = [];
  let blobImgs = 0;
  for (const el of els) {
    for (const a of ["src", "href", "xlink:href", "poster", "data"]) {
      const v = el.getAttribute(a);
      if (v && v.includes(probeOrigin)) refs.push(`${el.tagName.toLowerCase()}[${a}]`);
    }
    const cs = getComputedStyle(el);
    if ((cs.backgroundImage || "").includes(probeOrigin) || (el.getAttribute("style") || "").includes(probeOrigin)) refs.push(`${el.tagName.toLowerCase()}[background]`);
    if (el.tagName === "IMG" && (el.getAttribute("src") || "").startsWith("blob:") && el.naturalWidth > 0) blobImgs++;
  }
  return { elements: els.length, refs, blobImgs, text: pad.textContent || "" };
};

// ───────────────────────── 主流程 ─────────────────────────
// 清临时目录（含 userData）。正常收尾和脚本抛错两条出口都要走它（tests/browser-emulation-fit.test.ts 的 FATAL 出口契约钉着）。
// 先销毁窗口：窗口带 `backgroundThrottling:false` 时直接 app.exit 会让 Electron 进程卡住不退，Chromium 也还在往 userData 里写缓存；
// 偶发 ENOTEMPTY / EBUSY 重试几次，仍清不掉只告警、不改退出码；可重复调用
const cleanupTmp = () => {
  for (const w of BrowserWindow.getAllWindows()) {
    try {
      w.destroy();
    } catch {
      /* 已销毁 */
    }
  }
  try {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    console.warn("SMOKE WARN 临时目录没清掉（不影响结果）：", err && err.message ? err.message : err);
  }
};

const main = async () => {
  await app.whenReady();
  const decks = buildDecks();
  const extraPath = process.env.SLIDES_E2E_EXTRA ? path.resolve(process.env.SLIDES_E2E_EXTRA) : null;
  if (extraPath) decks["extra.pptx"] = fs.readFileSync(extraPath);
  const shotsDir = process.env.SLIDES_E2E_SHOTS ? path.resolve(process.env.SLIDES_E2E_SHOTS) : null;

  // 外联探针要先起来：恶意样本里的 url(...) / <img src> 指向它的端口
  const probe = await startProbe();
  decks["evil.pptx"] = buildEvilDeck(probe.base);
  decks["evil-theme.pptx"] = buildEvilThemeDeck(probe.base);
  decks["evil-font.pptx"] = buildEvilFontDeck(probe.base);
  decks["evil-theme-sys.pptx"] = buildEvilThemeSysDeck(probe.base);
  decks["evil-theme-sysval.pptx"] = buildEvilThemeSysValDeck(probe.base);
  decks["sysclr-control.pptx"] = buildThemeSysControlDeck();
  decks["extmedia.pptx"] = buildExternalMediaDeck(probe.base);

  const fixtureDir = path.join(TMP, "fixture");
  buildFixture(fixtureDir);
  const { server, base } = await startServer(fixtureDir, decks);

  // 默认 session、不装权限处理器（与 Flowship 主窗口一致）；不节流（隐藏窗口里 rAF / IntersectionObserver 也要走）
  const win = new BrowserWindow({
    show: false,
    width: 1800,
    height: 1000,
    webPreferences: { sandbox: true, backgroundThrottling: false },
  });
  const wc = win.webContents;
  const ev = (code) => wc.executeJavaScript(code, true);
  const snap = () => ev(`(${snapFn.toString()})()`);
  const consoleErrors = [];
  wc.on("console-message", (...args) => {
    const d = args[0] && typeof args[0] === "object" && "message" in args[0] ? args[0] : { level: args[1], message: args[2] };
    if (d.level === "error" || d.level === 3) consoleErrors.push(String(d.message).slice(0, 300));
  });
  const shot = async (name) => {
    if (!shotsDir) return;
    fs.mkdirSync(shotsDir, { recursive: true });
    fs.writeFileSync(path.join(shotsDir, `${name}.png`), (await wc.capturePage()).toPNG());
  };

  const mouse = (type, x, y, button = "left", clickCount = 1) =>
    wc.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button, clickCount });
  const click = async (x, y) => {
    mouse("mouseMove", x, y);
    await sleep(40);
    mouse("mouseDown", x, y);
    await sleep(40);
    mouse("mouseUp", x, y);
    await sleep(80);
  };
  const key = async (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    await sleep(40);
    wc.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await sleep(80);
  };
  const rectOf = (sel) =>
    ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);
  const clickBtn = async (label) => {
    const r = await rectOf(`button[aria-label="${label}"]`);
    if (!r) throw new Error(`没有按钮：${label}`);
    await click(r.cx, r.cy);
  };
  const scrollTo = (top) => ev(`document.querySelector('[role="region"][aria-label="幻灯片"]').scrollTop = ${top}`);
  /** 等平滑滚动停稳：连续两次读到同一个 scrollTop（间隔 120ms） */
  const settle = async (ms = 3000) => {
    let last = -1;
    const end = Date.now() + ms;
    for (;;) {
      const s = await snap();
      if (Math.abs(s.scrollTop - last) < 0.5 || Date.now() > end) return s;
      last = s.scrollTop;
      await sleep(120);
    }
  };
  const focusScroller = () => ev(`document.querySelector('[role="region"][aria-label="幻灯片"]').focus()`);

  /** 在页面里每 16ms 采一次快照、持续 ms 毫秒，返回采样数组（不 await 就是「后台采样」，之后再 await 取结果） */
  const startSampler = (ms) =>
    ev(`(async () => {
      const snapFn = ${snapFn.toString()};
      const out = [];
      const t0 = performance.now();
      while (performance.now() - t0 < ${ms}) {
        const s = snapFn();
        out.push({ t: Math.round(performance.now() - t0), pads: s.pads, overlay: s.overlay, text: s.shadowText, mounted: s.mounted.length, vu: s.visibleUnmounted, scrollTop: s.scrollTop });
        await new Promise((r) => setTimeout(r, 16));
      }
      return out;
    })()`);

  /** 打开夹具页并等「第 N / M 页」出现（有画面）；失败页传 expectReady=false 改等遮罩上出现文字 */
  const openDeck = async (src, { query = "", expectReady = true } = {}) => {
    await win.loadURL(`${base}/?src=${encodeURIComponent(src)}${query}`);
    wc.focus();
    return waitFor(async () => {
      const s = await snap();
      if (!s.hasRegion) return null;
      if (expectReady) return s.page !== null ? s : null;
      return s.overlay && !s.overlay.includes("加载中") ? s : null;
    }, 20000, 100);
  };

  try {
    // ── 1. 首屏：Shadow DOM / 尺寸 / 内容 ──
    const s1 = await openDeck("/deck/a.pptx", { query: "&w=760&h=700" });
    check("sv-ready", "4 页的演示文稿渲染完成：工具栏显示「第 1 / 4 页」，占位数 = 4", !!s1 && s1.page === 1 && s1.total === 4 && s1.slides === 4, s1 && { page: s1.page, total: s1.total, slides: s1.slides });
    if (!s1) throw new Error("首屏没渲染出来，后面的检查没有意义");
    await sleep(300);
    const s1b = await snap();
    check("sv-shadow-dom", "引擎的 DOM 渲染进 Shadow DOM：宿主元素没有任何子节点（React 不往里放东西）", s1b.hasShadow && s1b.hostKids === 0, { hasShadow: s1b.hasShadow, hostKids: s1b.hostKids });
    check("sv-host-reset", "宿主 `:host{all:initial}` 生效：display:block、颜色回到初始黑色（不继承页面的前景色）", s1b.hostDisplay === "block" && s1b.hostColor === "rgb(0, 0, 0)", { display: s1b.hostDisplay, color: s1b.hostColor });
    check("sv-first-slide-content", "首页的文字框 / 形状文字都画出来了", s1b.shadowText.includes("SLIDE-A1 标题页") && s1b.shadowText.includes("圆角矩形") && s1b.shadowText.includes("副标题"), s1b.shadowText.slice(0, 80));
    check("sv-stage-width", "舞台宽度 = 滚动区宽度 − 两侧留白（32px）", Math.abs(s1b.stageWidth - (s1b.clientWidth - 32)) <= 2, { stage: s1b.stageWidth, client: s1b.clientWidth });
    check("sv-slide-fits-stage", "幻灯片宽度贴合舞台，且保持 16:9（高 / 宽 ≈ 0.5625）", !!s1b.w0 && Math.abs(s1b.w0.w - s1b.stageWidth) <= 1 && Math.abs(s1b.w0.h / s1b.w0.w - 0.5625) < 0.01, s1b.w0);
    check("sv-paper-white", "幻灯片「纸面」是白色（不随页面主题变）", !!s1b.w0 && s1b.w0.bg === "rgb(255, 255, 255)", s1b.w0 && s1b.w0.bg);
    check("sv-initial-mount", "首批至少挂载 3 页（initialSlides），翻页按钮：首页「上一页」置灰、「下一页」可点", s1b.mounted.length >= 3 && s1b.prev && s1b.prev.disabled === true && s1b.next && s1b.next.disabled === false, { mounted: s1b.mounted, prev: s1b.prev, next: s1b.next });
    await shot("a-1-top");

    // ── 2. 图片 / 表格 / 图表 ──
    const imgInfo = await ev(`(() => {
      const host = document.querySelector('[role="region"][aria-label="幻灯片"]').firstElementChild;
      const slide = host.shadowRoot.querySelector('[data-slide-index="1"]');
      const img = slide && slide.querySelector('img');
      if (!img) return null;
      const box = img.parentElement.getBoundingClientRect();
      const r = img.getBoundingClientRect();
      return { src: img.currentSrc.slice(0, 5), complete: img.complete, natural: img.naturalWidth, imgW: r.width, boxW: box.width, imgH: r.height, boxH: box.height,
        chain: [img.parentElement, img.parentElement && img.parentElement.parentElement].filter(Boolean).map((e) => e.tagName + ':' + (e.getAttribute('style') || '').slice(0, 120)) };
    })()`);
    info("slide2 img", imgInfo);
    check("sv-image-blob", "嵌入图片是 blob: 地址且加载成功（200 像素宽）", !!imgInfo && imgInfo.src === "blob:" && imgInfo.complete && imgInfo.natural === 200, imgInfo);
    check("sv-image-crop-intact", "裁掉左 50% 的图片：图片元素宽度是可见框的 2 倍（裁剪版式正确，没被压扁）", !!imgInfo && Math.abs(imgInfo.imgW - 2 * imgInfo.boxW) <= 3, imgInfo && { imgW: imgInfo.imgW, boxW: imgInfo.boxW });
    // 对照组：把同一页的 DOM 原样克隆到 light DOM（宿主页）里，看它从宿主页继承到了什么。
    // 没写明样式的文字会继承字号 / 行高 / 前景色；Tailwind preflight 还把所有元素改成 border-box。引擎的版式是按浏览器默认值
    // （content-box、normal 行高、黑字）算的，所以这些继承必须挡在 Shadow DOM 外面——这条证明上面的隔离检查是灵敏的
    const control = await ev(`(() => {
      const host = document.querySelector('[role="region"][aria-label="幻灯片"]').firstElementChild;
      const root = host.shadowRoot.querySelector('[data-slide-index="0"]').firstElementChild.firstElementChild;
      const holder = document.createElement('div');
      holder.style.cssText = 'position:fixed;left:0;top:0;z-index:-1;';
      const copy = root.cloneNode(true);
      holder.appendChild(copy);
      document.body.appendChild(holder);
      const pick = (el) => { const c = getComputedStyle(el); return { color: c.color, fontSize: c.fontSize, lineHeight: c.lineHeight, boxSizing: c.boxSizing }; };
      const out = { shadow: pick(root), light: pick(copy) };
      holder.remove();
      return out;
    })()`);
    check(
      "sv-isolation-control",
      "对照组：同一页放进宿主页（无 Shadow DOM）会继承宿主的前景色 / 字号 / 行高、被改成 border-box；Shadow DOM 里则是浏览器默认值（黑字 16px normal content-box）",
      control.shadow.color === "rgb(0, 0, 0)" && control.shadow.fontSize === "16px" && control.shadow.lineHeight === "normal" && control.shadow.boxSizing === "content-box" &&
        control.light.color !== control.shadow.color && control.light.lineHeight !== "normal" && control.light.boxSizing === "border-box",
      control,
    );
    const s2 = await snap();
    check("sv-table-rendered", "表格的 9 个单元格文字都在", ["表头一", "表头二", "表头三", "A2单元格", "B3单元格", "C3单元格"].every((t) => s2.shadowText.includes(t)) || null, s2.shadowText.length);
    const chartInfo = await ev(`(() => {
      const host = document.querySelector('[role="region"][aria-label="幻灯片"]').firstElementChild;
      const slide = host.shadowRoot.querySelector('[data-slide-index="3"]');
      if (!slide) return null;
      const all = [...slide.querySelectorAll('canvas, svg, [_echarts_instance_]')].map((e) => {
        const r = e.getBoundingClientRect();
        return { tag: e.tagName, ec: e.hasAttribute('_echarts_instance_'), w: Math.round(r.width), h: Math.round(r.height), cls: (e.getAttribute('class') || '').slice(0, 30), parent: e.parentElement ? e.parentElement.tagName : null };
      });
      return all;
    })()`);
    info("slide4 chart candidates", chartInfo);
    check(
      "sv-chart-rendered",
      "图表：echarts 实例挂在 Shadow DOM 里，容器与 canvas 都有实际尺寸（占位框 4.2×3.4 英寸 ≈ 296×239px）",
      Array.isArray(chartInfo) && chartInfo.some((e) => e.ec && e.w > 100 && e.h > 100) && chartInfo.some((e) => e.tag === "CANVAS" && e.w > 100 && e.h > 100),
      chartInfo,
    );

    // ── 3. 翻页：真鼠标点按钮、真键盘 ←/→ ──
    await clickBtn("下一页");
    const afterNext = await waitFor(async () => {
      const s = await snap();
      return s.page === 2 && s.scrollTop > 100 ? s : null;
    }, 4000);
    check("sv-next-button", "点「下一页」→ 页码变 2、滚动区真的滚动了", !!afterNext, afterNext && { page: afterNext.page, scrollTop: afterNext.scrollTop });
    await settle();
    const gap = await ev(`(() => {
      const sc = document.querySelector('[role="region"][aria-label="幻灯片"]');
      const slide = sc.firstElementChild.shadowRoot.querySelector('[data-slide-index="1"]');
      return slide.getBoundingClientRect().top - sc.getBoundingClientRect().top;
    })()`);
    check("sv-goto-aligns-slide", "翻页滚动停稳后：第 2 页顶部离滚动区上沿 16px（scroll-margin-top 与首页的上边距一致）", Math.abs(gap - 16) <= 2, { gap });
    await shot("a-2-slide2");
    await clickBtn("下一页");
    const afterNext2 = await waitFor(async () => ((await snap()).page === 3 ? true : null), 4000);
    check("sv-next-button-again", "再点一次 → 页码 3", !!afterNext2);
    await sleep(700);
    await focusScroller();
    await key("Right");
    const atLast = await waitFor(async () => {
      const s = await snap();
      return s.page === 4 ? s : null;
    }, 4000);
    check("sv-key-right", "滚动区聚焦时按 → → 页码 4", !!atLast);
    await sleep(700);
    const s4 = await snap();
    check("sv-last-page-next-disabled", "末页时「下一页」置灰、「上一页」可点", !!s4.next && s4.next.disabled === true && !!s4.prev && s4.prev.disabled === false, { next: s4.next, prev: s4.prev });
    await shot("a-4-slide4");
    await key("Left");
    const backTo3 = await waitFor(async () => ((await snap()).page === 3 ? true : null), 4000);
    check("sv-key-left", "按 ← → 回到页码 3", !!backTo3);
    await sleep(700);
    await key("Right", ["meta"]);
    await sleep(500);
    check("sv-key-modifier-ignored", "带 ⌘ 的 → 不翻页（留给系统 / 浏览器）", (await snap()).page === 3);
    // 鼠标点过按钮后，焦点在按钮上、不在滚动区里：按钮的提示写着「←」「→」，这时按方向键也得翻页（r37：此前监听挂在滚动区上，点完按钮就没反应了）
    await clickBtn("上一页");
    const backTo2 = await waitFor(async () => ((await snap()).page === 2 ? true : null), 4000);
    await sleep(700);
    const focusedLabel = await ev(`(() => { const a = document.activeElement; return a && a.getAttribute ? a.getAttribute("aria-label") : null; })()`);
    await key("Right");
    const keyAfterClick = await waitFor(async () => ((await snap()).page === 3 ? true : null), 4000);
    check(
      "sv-key-after-button-click",
      "点过「上一页」按钮（焦点在按钮上、不在滚动区）后按 → 仍然翻页：页码 2 → 3",
      !!backTo2 && focusedLabel === "上一页" && !!keyAfterClick,
      { backTo2: !!backTo2, focusedLabel, keyAfterClick: !!keyAfterClick },
    );
    await sleep(700);
    // 滚动区有 tabIndex、outline-none 之后靠 ring 提示焦点：用 Tab 键（上一页 → 下一页 → 滚动区）走进去，必须命中 :focus-visible 且真有焦点环
    await key("Tab");
    await key("Tab");
    const ring = await ev(`(() => {
      const sc = document.querySelector('[role="region"][aria-label="幻灯片"]');
      const cs = getComputedStyle(sc);
      return { active: document.activeElement === sc, focusVisible: sc.matches(":focus-visible"), boxShadow: cs.boxShadow, outlineStyle: cs.outlineStyle };
    })()`);
    check(
      "sv-scroller-focus-ring",
      "Tab 键走进滚动区：命中 :focus-visible 且有可见的焦点环（box-shadow 不是 none；默认 outline 已关，不能让键盘用户看不见焦点在哪）",
      ring.active && ring.focusVisible && ring.boxShadow !== "none",
      ring,
    );
    await scrollTo(0);
    const backToTop = await waitFor(async () => ((await snap()).page === 1 ? true : null), 4000);
    check("sv-scroll-updates-indicator", "手动滚回顶部 → 页码跟着变回 1", !!backToTop);

    // ── 4. 窗口化：40 页只挂载视口附近的 ──
    const m1 = await openDeck("/deck/many.pptx", { query: "&w=760&h=700" });
    await sleep(500);
    const m1b = await snap();
    check("sv-windowed-initial", "40 页：占位 40 个，首屏只挂载一小部分（≤ 12）", !!m1 && m1b.slides === 40 && m1b.mounted.length >= 3 && m1b.mounted.length <= 12, { slides: m1b.slides, mounted: m1b.mounted });
    await scrollTo(m1b.scrollHeight);
    const atEnd = await waitFor(async () => {
      const s = await snap();
      return s.page === 40 && s.mounted.includes(39) ? s : null;
    }, 5000);
    await sleep(300);
    const mEnd = await snap();
    check("sv-windowed-jump-end", "滚到底：页码 40 / 40、最后一页已挂载", !!atEnd, atEnd && { page: atEnd.page });
    check("sv-windowed-unmount", "滚远了之后前面的页被卸载：已挂载页数仍 ≤ 12，第 1 页不在其中", mEnd.mounted.length <= 12 && !mEnd.mounted.includes(0), { mounted: mEnd.mounted });
    await shot("many-end");

    // ── 5. 预览区变宽 / 变窄：引擎重排，滚动位置按比例放回 ──
    await scrollTo(Math.round((mEnd.scrollHeight - mEnd.clientHeight) * 0.5));
    await sleep(600);
    const before = await snap();
    await ev("window.__fx.setWidth(1100)");
    const widened = await waitFor(async () => {
      const s = await snap();
      return s.w0 && before.w0 && s.w0.w > before.w0.w + 100 && s.mounted.length > 0 ? s : null;
    }, 6000);
    await sleep(800);
    const after = await snap();
    check("sv-widen-relayout", "侧栏从 760 加宽到 1100：幻灯片随之变宽", !!widened && after.w0.w > before.w0.w + 100, { before: before.w0 && before.w0.w, after: after.w0 && after.w0.w });
    check("sv-widen-keeps-position", "加宽后滚动位置按比例放回（没有回到顶部）：位置比例偏差 < 0.03，页码偏差 ≤ 1", Math.abs(after.ratio - before.ratio) < 0.03 && after.scrollTop > 100 && Math.abs((after.page ?? 0) - (before.page ?? 0)) <= 1, { beforeRatio: before.ratio, afterRatio: after.ratio, beforePage: before.page, afterPage: after.page });
    await shot("many-widened");
    await ev("window.__fx.setWidth(700)");
    await waitFor(async () => {
      const s = await snap();
      return s.w0 && s.w0.w < after.w0.w - 100 && s.mounted.length > 0 ? s : null;
    }, 6000);
    await sleep(800);
    const narrowed = await snap();
    check("sv-narrow-keeps-position", "再收窄：位置比例偏差 < 0.03", Math.abs(narrowed.ratio - before.ratio) < 0.03 && narrowed.scrollTop > 100, { ratio: narrowed.ratio, expected: before.ratio });

    // ── 6. 超宽封顶（1280）并居中 ──
    await ev("window.__fx.setWidth(1700)");
    await waitFor(async () => {
      const s = await snap();
      return s.w0 && s.w0.w > 1000 && s.mounted.length > 0 ? s : null;
    }, 6000);
    await sleep(600);
    const wide = await snap();
    check("sv-wide-capped", "侧栏 1700 宽：舞台封顶在 1280（含留白），左右居中", Math.abs(wide.padWidth - 1280) <= 1 && wide.padLeft > 150, { padWidth: wide.padWidth, padLeft: wide.padLeft });
    await shot("many-wide");

    // ── 7. 换文件（文件被改写）：不闪屏、位置保留 ──
    await openDeck("/deck/a.pptx", { query: "&w=760&h=700" });
    await sleep(500);
    const a0 = await snap();
    await scrollTo(Math.round((a0.scrollHeight - a0.clientHeight) * 0.6));
    await sleep(500);
    const pre = await snap();
    // 新实例的后台排版只有几十毫秒，采样抓不到；用 MutationObserver 记录 Shadow Root 里 .pad 层的增删和 data-pending 的变化
    await ev(`(() => {
      const root = document.querySelector('[role="region"][aria-label="幻灯片"]').firstElementChild.shadowRoot;
      const t0 = performance.now();
      window.__mut = [];
      const log = (what, extra) => window.__mut.push({ what, t: performance.now() - t0, ...extra });
      new MutationObserver((list) => {
        for (const m of list) {
          if (m.type === "attributes") log("pending-attr", { pending: m.target.hasAttribute("data-pending") });
          if (m.type !== "childList" || m.target !== root) continue;
          m.addedNodes.forEach((n) => { if (n.classList && n.classList.contains("pad")) log("pad-added", { pending: n.hasAttribute("data-pending"), hidden: getComputedStyle(n).visibility === "hidden" }); });
          m.removedNodes.forEach((n) => { if (n.classList && n.classList.contains("pad")) log("pad-removed", { pending: n.hasAttribute("data-pending") }); });
        }
      }).observe(root, { childList: true, attributes: true, attributeFilter: ["data-pending"], subtree: true });
    })()`);
    const sampling = startSampler(2600);
    await sleep(300);
    await ev(`window.__fx.setSrc("/deck/b.pptx?delay=900")`);
    const samples = await sampling;
    const hasContent = (x) => /SLIDE-[ABM]/.test(x.text) && !x.overlay && x.mounted > 0;
    const blank = samples.filter((x) => !hasContent(x) || x.vu > 0);
    const finalS = samples[samples.length - 1];
    const firstB = samples.find((x) => x.text.includes("SLIDE-B"));
    const mut = await ev("window.__mut");
    const padAdded = mut.find((x) => x.what === "pad-added");
    const attrOff = mut.find((x) => x.what === "pending-attr" && x.pending === false);
    const oldRemoved = mut.find((x) => x.what === "pad-removed");
    check("sv-refresh-pending-layer", "换文件时新实例先在后台排版：新层带 data-pending 加入且不可见；就绪后才摘掉 data-pending，并在同一时刻移除旧层", !!padAdded && padAdded.pending && padAdded.hidden && !!attrOff && !!oldRemoved && padAdded.t < attrOff.t && Math.abs(attrOff.t - oldRemoved.t) <= 3, { padAdded, attrOff, oldRemoved });
    check("sv-refresh-no-flash", "换文件全程（≈2.6 秒、每 16ms 采样）没有空白 / 「加载中」的帧，视口里也没有未渲染的白色占位：旧内容一直在，直到新内容就位", blank.length === 0, { samples: samples.length, blank: blank.length, firstBlank: blank[0] });
    check("sv-refresh-swapped", "新内容就位：只剩 1 层、是 B 的内容、页数变 6", finalS.pads === 1 && finalS.text.includes("SLIDE-B1") && (await snap()).total === 6, { pads: finalS.pads, total: (await snap()).total });
    check("sv-refresh-swap-timing", "替换发生在新文件到达之后（服务端延迟 900ms）", !!firstB && firstB.t >= 800, firstB && { t: firstB.t });
    const post = await snap();
    check("sv-refresh-keeps-scroll", "换文件后滚动位置不变（±2px）", Math.abs(post.scrollTop - pre.scrollTop) <= 2 && post.scrollTop > 100, { pre: pre.scrollTop, post: post.scrollTop });
    check("sv-refresh-mounted", "换完之后视口里的页是已渲染的（不是空白占位）", post.mounted.length >= 2 && post.shadowText.includes("SLIDE-B") && post.visibleUnmounted === 0, { mounted: post.mounted });
    await shot("refresh-after-b");

    // 新内容渲染失败 → 保留旧画面 + 提示；下一次成功后提示消失
    await ev(`window.__fx.setSrc("/deck/garbage.pptx")`);
    const warned = await waitFor(async () => {
      const s = await snap();
      return s.status ? s : null;
    }, 8000);
    const warnedS = await snap();
    check("sv-refresh-fail-keeps-old", "新内容无法渲染：旧画面保留（仍是 B）、顶部提示「文件已更新，但新内容无法渲染…」，没有残留的后台层", !!warned && warnedS.status.includes("文件已更新") && warnedS.status.includes("无法渲染") && warnedS.shadowText.includes("SLIDE-B") && warnedS.pads === 1 && !warnedS.overlay, warnedS.status);
    await shot("refresh-failed");
    // 刷新失败后旧画面还在屏上，它仍是「活的」：滚动时页码指示必须继续更新
    // （曾经用「创建它的那次 effect 的中止信号」当门——文件一更新旧实例就被静音，页码冻在原地）
    const preFailPage = (await snap()).page;
    await scrollTo(1e6);
    const failScrolled = await waitFor(async () => {
      const s = await snap();
      return s.page !== null && s.page > preFailPage ? s : null;
    }, 3000, 100);
    check("sv-page-indicator-after-failed-refresh", "刷新失败、旧画面仍在屏上：滚到底时「第 N / M 页」继续往后走（旧实例没被静音）", !!failScrolled && failScrolled.page === failScrolled.total, failScrolled ? { from: preFailPage, to: failScrolled.page, total: failScrolled.total } : { from: preFailPage });
    await ev(`window.__fx.setSrc("/deck/a.pptx")`);
    const recovered = await waitFor(async () => {
      const s = await snap();
      return !s.status && s.shadowText.includes("SLIDE-A") ? s : null;
    }, 8000);
    check("sv-refresh-recovers", "下一次渲染成功：提示消失，显示 A 的内容，只剩 1 层", !!recovered && recovered.pads === 1 && recovered.total === 4, recovered && { pads: recovered.pads, total: recovered.total });

    // 页数多、滚在中间时换文件：新实例在后台就把视口附近的页排好了，替换那一帧不会露出白色占位
    await openDeck("/deck/many.pptx", { query: "&w=760&h=700" });
    await sleep(500);
    const mm0 = await snap();
    await scrollTo(Math.round((mm0.scrollHeight - mm0.clientHeight) * 0.5));
    await sleep(800);
    const mmPre = await snap();
    const mmSampling = startSampler(2200);
    await sleep(200);
    await ev(`window.__fx.setSrc("/deck/many.pptx?delay=500&v=2")`);
    const mmSamples = await mmSampling;
    const mmBlank = mmSamples.filter((x) => !hasContent(x) || x.vu > 0);
    const mmPost = await snap();
    check("sv-refresh-mid-no-placeholder", "40 页、滚在第 21 页附近时换文件：全程没有空白帧，也没有露出白色占位", mmBlank.length === 0 && mmSamples.length > 50, { samples: mmSamples.length, blank: mmBlank.length, firstBlank: mmBlank[0] });
    check("sv-refresh-mid-keeps-position", "换完之后停在原来的位置（±2px），页码不变", Math.abs(mmPost.scrollTop - mmPre.scrollTop) <= 2 && mmPost.page === mmPre.page && mmPost.pads === 1, { pre: mmPre.scrollTop, post: mmPost.scrollTop, prePage: mmPre.page, postPage: mmPost.page });

    // 页码指示：换文件的后台排版期间，屏上的旧实例仍是「活的」，这时滚动页码必须跟着走
    // （新内容 2.5 秒后才到，在替换发生之前就要看到页码变化；替换之后页码本来就会被新实例重新算一遍，那不能证明什么）
    await ev(`window.__fx.setSrc("/deck/many.pptx?delay=2500&v=3")`);
    await sleep(200);
    await scrollTo(0);
    const pageDuring = await waitFor(async () => {
      const s = await snap();
      return s.page === 1 ? s : null;
    }, 1500, 80);
    check("sv-page-indicator-while-refreshing", "换文件的后台排版期间（新内容还没到）滚回顶部：页码指示跟着变回「第 1 页」", !!pageDuring, pageDuring ? { page: pageDuring.page } : { page: (await snap()).page });

    // ── 8. 竞态：连续换文件 / 加载中关闭再立刻打开 ──
    await ev(`window.__fx.setSrc("/deck/b.pptx?delay=500")`);
    await ev(`window.__fx.setSrc("/deck/a.pptx?delay=100")`);
    await sleep(1200);
    const raced = await snap();
    check("sv-race-rapid-switch", "B 还没回来就又换成 A：最终只显示 A、只剩 1 层，被取代的 B 之后不会冒出来", raced.pads === 1 && raced.total === 4 && raced.shadowText.includes("SLIDE-A") && !raced.shadowText.includes("SLIDE-B") && !raced.status, { pads: raced.pads, total: raced.total, status: raced.status });
    await ev(`window.__fx.setSrc("/deck/b.pptx?delay=400")`);
    await sleep(80);
    await ev("window.__fx.unmount()");
    await sleep(30);
    await ev("window.__fx.mount()");
    const remounted = await waitFor(async () => {
      const s = await snap();
      return s.hasRegion && s.total === 6 ? s : null;
    }, 8000);
    await sleep(800);
    const rem = await snap();
    check("sv-race-remount", "加载中关闭预览又立刻重开：最终正常显示（只有 1 层、没有残留半截 DOM）", !!remounted && rem.pads === 1 && rem.total === 6 && rem.shadowText.includes("SLIDE-B"), { pads: rem.pads, total: rem.total });

    // ── 9. 关闭预览：所有 blob: 地址都被释放（含前面所有换文件 / 竞态产生的）──
    const beforeClose = await snap();
    await ev("window.__fx.unmount()");
    await sleep(500);
    const closed = await snap();
    check("sv-blobs-made", "渲染过程中确实创建过 blob: 地址（图片）", beforeClose.blobsMade > 0, { made: beforeClose.blobsMade });
    check("sv-unmount-cleans", "关闭预览：滚动区被拆掉，所有 blob: 地址都已释放（没有泄漏）", !closed.hasRegion && closed.blobsLive === 0, { hasRegion: closed.hasRegion, blobsLive: closed.blobsLive });

    // ── 10. 深色主题：页面变暗，幻灯片纸面仍是白色 ──
    const dark = await openDeck("/deck/a.pptx", { query: "&w=760&h=700&dark=1" });
    await sleep(500);
    const darkS = await snap();
    check("sv-dark-paper-white", "深色主题：幻灯片纸面仍是白色，宿主前景色仍是黑色（不被 .dark 污染）", !!dark && !!darkS.w0 && darkS.w0.bg === "rgb(255, 255, 255)" && darkS.hostColor === "rgb(0, 0, 0)", darkS.w0 && { bg: darkS.w0.bg, color: darkS.hostColor });
    await shot("dark");

    // 到这里为止都是正常路径：不该有任何控制台报错（下面的失败页会产生预期内的网络错误日志）
    const errorsHappy = consoleErrors.filter((m) => !m.includes("Failed to load resource"));
    check("sv-no-console-errors", "正常路径全程没有控制台报错", errorsHappy.length === 0, errorsHappy.slice(0, 3));

    // ── 11. 首次失败的各种形态 ──
    const failCases = [
      ["/deck/missing.pptx", "文件不存在", "sv-error-missing", "server 说「文件不存在」→ 遮罩原样显示该原因"],
      ["/deck/bomb.pptx", "压缩炸弹", "sv-error-guard", "zip 炸弹守卫拒绝 → 显示守卫给的原因"],
      ["/deck/oops.pptx", "读取失败（HTTP 500）", "sv-error-http", "服务出错且没有 JSON 原因 → 退回「读取失败（HTTP 500）」"],
      ["/deck/bad.pptx", "没有可显示的幻灯片", "sv-error-no-presentation", "zip 完好但没有 presentation.xml（改了扩展名的别的 zip）→ 「没有可显示的幻灯片…」"],
      ["/deck/garbage.pptx", "渲染失败", "sv-error-not-zip", "字节不是 zip（引擎解析失败）→ 「渲染失败：…」"],
      ["/deck/empty.pptx", "没有可显示的幻灯片", "sv-error-empty", "合法但没有任何幻灯片 → 「没有可显示的幻灯片…」"],
    ];
    for (const [src, expected, id, name] of failCases) {
      const f = await openDeck(src, { query: "&w=760&h=700", expectReady: false });
      const hint = !!f && !!f.overlay && f.overlay.includes("用系统应用打开");
      check(id, `${name}；并给出「系统应用打开」的出路，没有工具栏`, !!f && f.overlay.includes(expected) && hint && f.page === null, f && f.overlay);
    }

    // ── 12. 不可信内容：恶意 pptx（色值夹带 url() 外联 / 气泡图系列名当 HTML）──
    // externalMedia:"block" 只管关系里的外部媒体；色值里夹带的 url() 和气泡图 tooltip 的 innerHTML 靠引擎补丁
    // （patches/@aiden0z__pptx-renderer@*.patch）。这一节不给补丁「读源码文本断言」的机会：真渲染、真鼠标悬停、看探针有没有被打到。
    probe.hits.length = 0;
    const evil = await openDeck("/deck/evil.pptx", { query: "&w=900&h=720" });
    await sleep(1500); // 渲染时就会发出的外联请求（url() 背景）在这段时间里一定已经打到探针
    const evilStyle = await ev(`(${evilScanFn.toString()})(${JSON.stringify(probe.base)})`);
    check(
      "sv-evil-renders",
      "恶意样本照常渲染（有页、标题 / 形状文字 / 渐变文字都在）——后面「没有外联」不是因为页根本没画出来",
      !!evil && !!evilStyle && ["SLIDE-E1", "GRADIENT-SHAPE", "GRADIENT-TEXT", "ORANGE"].every((t) => evilStyle.text.includes(t)),
      evilStyle && { elements: evilStyle.elements, text: evilStyle.text.slice(0, 80) },
    );
    check("sv-evil-no-egress-render", "色值里夹带 url(...)（形状渐变 / 页面背景渐变 / 文字渐变）：渲染时探针一个请求都没收到", probe.hits.length === 0, probe.hits);
    check("sv-evil-no-url-in-dom", "渲染出来的 DOM 里没有任何指向探针 / 外部地址的 url() 引用", !!evilStyle && evilStyle.urlRefs === 0, evilStyle && { urlRefs: evilStyle.urlRefs });
    check(
      "sv-evil-gradient-kept",
      "被夹带的色标只是退成黑色，渐变本身还在（不是整页被吞掉）",
      !!evilStyle && evilStyle.gradients >= 1 && !/url\(/i.test(evilStyle.gradientSample || ""),
      evilStyle && { gradients: evilStyle.gradients, sample: evilStyle.gradientSample },
    );
    check("sv-evil-controls-render", "对照组：正常的 srgbClr（橙）和主题色（accent2）形状仍是原来的颜色——校验没有把合法颜色误杀", !!evilStyle && evilStyle.orange && evilStyle.scheme, evilStyle && { orange: evilStyle.orange, scheme: evilStyle.scheme });

    const bubble = await waitFor(() => ev(`(${bubbleAtFn.toString()})()`), 5000, 100);
    check("sv-evil-bubble-found", "气泡图画出来了：画布上能找到纯红的气泡（后面的悬停有目标）", !!bubble, bubble);
    if (bubble) {
      const hitsBeforeHover = probe.hits.length;
      mouse("mouseMove", bubble.x - 4, bubble.y - 4);
      await sleep(80);
      mouse("mouseMove", bubble.x, bubble.y);
      await sleep(80);
      mouse("mouseMove", bubble.x + 1, bubble.y + 1);
      const tip = await waitFor(async () => {
        const t = await ev(`(${tipFn.toString()})()`);
        return t && t.shown ? t : null;
      }, 3000, 100);
      check("sv-evil-tooltip-shown", "鼠标悬停到气泡上：tooltip 弹出（带 formatter 的 size 字样）——这一步不成立后面的断言就是空转", !!tip, tip && tip.text.slice(0, 120));
      await sleep(800); // <img> 的 load / error 事件、外联请求都是异步的
      const tip2 = await ev(`(${tipFn.toString()})()`);
      check(
        "sv-evil-tooltip-escaped",
        "系列名是 `<img onload/onerror=…>`：tooltip 里是字面文字（被转义），没有真的 <img>、脚本没执行、探针没收到请求",
        !!tip2 && tip2.text.includes("<img") && tip2.imgs === 0 && tip2.xss === null && probe.hits.length === hitsBeforeHover,
        tip2 && { text: tip2.text.slice(0, 100), imgs: tip2.imgs, xss: tip2.xss, hits: probe.hits.slice(hitsBeforeHover) },
      );
      mouse("mouseMove", 5, 5);
    }

    // ── 12b. 不可信内容：图表默认配色（主题色槽位）/ 图例字体名夹带 CSS ──
    // 这两条不走形状 / 文字的色值校验，直接进 echarts 的 tooltip cssText。样本没有可靠的「气泡颜色」可找（默认配色被校验后是黑色），
    // 所以在画布上扫一遍真鼠标悬停，直到 tooltip 弹出；弹出后看探针有没有被打到、tooltip 里有没有真的生效的背景图。
    const chartCases = [
      { key: "theme", src: "/deck/evil-theme.pptx", marker: "SLIDE-E2", needle: "size: ", hit: "pwn-theme", what: "主题色槽位夹带 `;background-image:url(…)`" },
      { key: "font", src: "/deck/evil-font.pptx", marker: "SLIDE-E3", needle: "系列一", hit: "pwn-font", what: "图例字体名夹带「换行 + ;background-image:url(…)」" },
      { key: "sysclr", src: "/deck/evil-theme-sys.pptx", marker: "SLIDE-E5", needle: "size: ", hit: "pwn-sysclr", what: "主题色槽位（sysClr 写法）的 lastClr 夹带 `;background-image:url(…)`" },
      { key: "sysval", src: "/deck/evil-theme-sysval.pptx", marker: "SLIDE-E6", needle: "size: ", hit: "pwn-sysval", what: "主题色槽位（sysClr 写法、不写 lastClr）的 val 夹带 `;background-image:url(…)`" },
    ];
    for (const c of chartCases) {
      probe.hits.length = 0;
      const opened = await openDeck(c.src, { query: "&w=900&h=720" });
      await sleep(1500);
      const canvasBox = await waitFor(() => ev(`(${chartCanvasFn.toString()})()`), 5000, 100);
      const text = (await snap()).shadowText;
      check(`sv-evil-${c.key}-renders`, `${c.what}：样本照常渲染（有页、标题在、图表画布在）——后面「没有外联」不是因为图根本没画出来`, !!opened && !!canvasBox && text.includes(c.marker), canvasBox);
      check(`sv-evil-${c.key}-no-egress-render`, "图表渲染时（还没悬停）探针没收到任何请求", probe.hits.length === 0, probe.hits);
      let tip = null;
      if (canvasBox) {
        scan: for (const fy of [0.5, 0.4, 0.6, 0.3, 0.7]) {
          for (const fx of [0.5, 0.45, 0.55, 0.4, 0.6, 0.35, 0.65, 0.3, 0.7]) {
            const x = canvasBox.left + canvasBox.width * fx;
            const y = canvasBox.top + canvasBox.height * fy;
            mouse("mouseMove", x - 3, y - 3);
            await sleep(40);
            mouse("mouseMove", x, y);
            tip = await waitFor(async () => {
              const t = await ev(`(${tipFn.toString()})(${JSON.stringify(c.needle)})`);
              return t && t.shown ? t : null;
            }, 350, 50);
            if (tip) break scan;
          }
        }
      }
      check(`sv-evil-${c.key}-tooltip-shown`, "在图表上悬停：tooltip 弹出——这一步不成立后面的断言就是空转", !!tip, tip && { text: tip.text.slice(0, 60), font: tip.fontFamily });
      await sleep(1000); // tooltip 的样式 / 背景图请求是异步的
      const tip2 = await ev(`(${tipFn.toString()})(${JSON.stringify(c.needle)})`);
      const hits = probe.hits.filter((u) => u.includes(c.hit));
      check(`sv-evil-${c.key}-no-egress`, `${c.what}：悬停后探针没收到请求`, !!tip2 && tip2.shown && hits.length === 0, { hits });
      check(
        `sv-evil-${c.key}-no-bg-image`,
        "tooltip 容器及其后代里没有任何生效的背景图（看计算样式，不是找字符串）",
        !!tip2 && tip2.shown && tip2.bgImages.length === 0,
        tip2 && { bgImages: tip2.bgImages, css: tip2.css.slice(0, 600) },
      );
      mouse("mouseMove", 5, 5);
    }

    // 12b 对照组（sysClr 写法）：合法的 lastClr 照常生效——没写填充的气泡取默认配色，就是主题 accent1 = sysClr@lastClr 的纯红
    probe.hits.length = 0;
    const sysCtl = await openDeck("/deck/sysclr-control.pptx", { query: "&w=900&h=720" });
    await sleep(1500);
    const sysCtlBubble = await waitFor(() => ev(`(${bubbleAtFn.toString()})()`), 5000, 100);
    check(
      "sv-sysclr-control-red",
      "对照组：主题色槽位写成合法的 `sysClr lastClr=FF0000` → 没写填充的气泡取默认配色 = 纯红（画布里找得到）——sysClr 分支是活的、白名单没把合法颜色误杀成黑色",
      !!sysCtl && !!sysCtlBubble,
      sysCtlBubble,
    );
    check("sv-sysclr-control-no-egress", "对照组渲染期间探针也没有任何请求（合法值不触发外联，对照组本身干净）", probe.hits.length === 0, probe.hits);

    // ── 12c. 外链媒体：pptx 关系里的网络图片 / 填充 / 背景被 externalMedia:"block" 拦下 ──
    // 之前这一条只靠「源码里有 externalMedia: "block" 这行字」的文本断言——把它改成 "allow" 之外的任何一种写坏（选项名拼错、
    // 传错对象、被别的默认值盖掉）文本断言都看不出来。这里用真文件、真渲染、真探针：先在线上配置下渲染，再用同一份文件在 allow 下渲染做对照。
    probe.hits.length = 0;
    const ext = await openDeck("/deck/extmedia.pptx", { query: "&w=900&h=720" });
    await sleep(1800); // 外链图片 / 背景是渲染时（或页面挂载后）异步去取的，这段时间里该打到探针的一定已经打到
    const extScan = await ev(`(${extMediaScanFn.toString()})(${JSON.stringify(probe.base)})`);
    check(
      "sv-extmedia-renders",
      "外链媒体样本照常渲染（有页、标题 / 形状文字在），内嵌的对照图仍是加载成功的 blob: 图——block 只拦外链、没把图片整个关掉",
      !!ext && !!extScan && ["SLIDE-E4", "FILL-EMBED", "FILL-LINK"].every((t) => extScan.text.includes(t)) && extScan.blobImgs >= 1,
      extScan && { elements: extScan.elements, blobImgs: extScan.blobImgs, text: extScan.text.slice(0, 60) },
    );
    const extHits = probe.hits.filter((u) => EXT_TAGS.some((t) => u.includes(t)));
    check("sv-extmedia-no-egress", "线上配置（externalMedia:\"block\"）：图片形状 / 图片填充（embed 与 link 两种写法）/ 背景图的外链都没发请求，探针零命中", extHits.length === 0, extHits);
    check("sv-extmedia-no-dom-ref", "渲染出来的 DOM 里没有任何元素的 src / href / 背景图指向外链地址", !!extScan && extScan.refs.length === 0, extScan && extScan.refs);

    // 对照组：同一份文件、同一个引擎，只把 externalMedia 换成 "allow"（页外的屏外容器，不是线上代码）——这几个路径必须真的打到探针
    probe.hits.length = 0;
    await ev(`window.__fx.renderUnblocked(${JSON.stringify("/deck/extmedia.pptx")})`);
    await sleep(1800);
    const ctlHits = EXT_TAGS.filter((t) => probe.hits.some((u) => u.includes(t)));
    await ev("window.__fx.destroyUnblocked()");
    check(
      "sv-extmedia-control-egress",
      "对照组：同一份文件在 externalMedia:\"allow\" 下渲染，四个外链路径都打到了探针——样本是活的（上面的「零命中」不是样本写坏了）",
      ctlHits.length === EXT_TAGS.length,
      { hit: ctlHits, all: probe.hits },
    );

    // ── 13. 额外：真实文件（只看渲染出了页、没有报错）──
    if (extraPath) {
      const x = await openDeck("/deck/extra.pptx", { query: "&w=1000&h=800" });
      await sleep(1500);
      const xs = await snap();
      check("sv-extra-renders", `额外文件（${path.basename(extraPath)}）渲染成功：有页数、已挂载页里有内容`, !!x && xs.total > 0 && xs.mounted.length > 0, { total: xs.total, mounted: xs.mounted.length });
      await shot("extra-1");
      await clickBtn("下一页");
      await sleep(1200);
      await shot("extra-2");
      await clickBtn("下一页");
      await sleep(1200);
      await shot("extra-3");
    }
  } finally {
    server.close();
    probe.server.close();
  }

  const passed = results.filter((x) => x.ok).length;
  console.log(`SMOKE SUMMARY ${passed}/${results.length} passed`);
  cleanupTmp(); // 清不掉只告警（不让「全部通过」被清理失败变成 FATAL exit 1）
  app.exit(passed === results.length ? 0 : 1);
};

main().catch((err) => {
  console.error("SMOKE FATAL", err && err.stack ? err.stack : err);
  const passed = results.filter((x) => x.ok).length;
  console.log(`SMOKE SUMMARY ${passed}/${results.length} passed (FATAL)`);
  cleanupTmp(); // 错误已先打出；清理只告警，退出码仍是 1
  app.exit(1);
});
