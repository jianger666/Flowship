"use strict";
/**
 * e2e 用的最小 pptx 构造器（真实 OOXML 字节，只依赖 node 内置的 zlib）。
 *
 *   const { makePptx, makePng, textBox, rect, pic, table, chart } = require("./lib/make-test-pptx.cjs");
 *   const buf = makePptx({ slides: [{ shapes: [textBox(...), rect(...)] }, ...], media: [makePng(...)], charts: [CHART_XML] });
 *
 * 为什么自己造：e2e 要验证的是「查看器的机制」（窗口化挂载 / 翻页 / 换文件不闪屏 / 加宽后滚动位置 / Shadow DOM 隔离），
 * 需要页数、尺寸、内容可控的演示文稿；仓库里不放二进制夹具。结构 = 一个母版 + 一个空白版式 + 主题 + 若干页，
 * 与 PowerPoint 另存的最小文件同构（渲染引擎对它们的解析路径与真实文件一致）。
 *
 * 尺寸用 EMU（1 英寸 = 914400）。默认 16:9 的 10in × 5.625in（9144000 × 5143500）。
 */
const zlib = require("node:zlib");

const NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const NS_ALL = `xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"`;
const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const REL = (t) => `${NS_R}/${t}`;
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

// ───────────────────────── zip ─────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** files: [{ name, data: Buffer | string }]（一律 deflate） */
const zip = (files) => {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, "utf8");
    const name = Buffer.from(f.name, "utf8");
    const body = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += lh.length + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
};

/** 最小 PNG 编码（RGBA 8 位）：pixel(x, y) → [r, g, b, a] */
const makePng = (w, h, pixel) => {
  const stride = w * 4 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = pixel(x, y);
      const o = y * stride + 1 + x * 4;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      raw[o + 3] = a;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

// ───────────────────────── 形状片段 ─────────────────────────
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/**
 * XML 属性值转义。换行 / 回车写成字符引用（`&#10;` / `&#13;`）——裸换行会被 XML 解析器规整成空格，
 * 只有字符引用才能让「属性值里真有一个换行」原样到引擎手里（CSS 字符串里的换行是一个能让声明提前结束的字符）。
 */
const escAttr = (s) => esc(s).replace(/"/g, "&quot;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;");
/** 图例片段：图例文字的字体名写成这串**原文**（引擎把它做成 CSS font-family；柱形图 / 折线图的 tooltip 的 `font:` 也用它） */
const legendXml = (typeface) =>
  typeface === undefined
    ? ""
    : '<c:legend><c:legendPos val="b"/><c:overlay val="0"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr>' +
      `<a:defRPr sz="1000"><a:latin typeface="${escAttr(typeface)}"/></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr></c:legend>`;
const xfrm = (x, y, w, h) => `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>`;
let nextId = 2;
const id = () => nextId++;

/**
 * 渐变填充片段：stops 是 [{ pos: 0~100, clr: <srgbClr 的 val 原串> }]。
 * clr 不做任何校验 / 转义（除 XML 属性必需的 & < "）——恶意样本就是要往色值里夹带东西（见 r22 的「不可信 pptx」一节）。
 */
const gradFill = (stops, angle = 0) =>
  `<a:gradFill rotWithShape="1"><a:gsLst>${stops
    .map(({ pos, clr }) => `<a:gs pos="${Math.round(pos * 1000)}"><a:srgbClr val="${String(clr).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;")}"/></a:gs>`)
    .join("")}</a:gsLst><a:lin ang="${angle * 60000}" scaled="0"/></a:gradFill>`;

/**
 * 文本框：paragraphs 是字符串数组；size 是磅（pt），bold / color（RRGGBB）可选；bullet=true 加项目符号；
 * textFillXml 给了就用它替换文字的 solidFill（如渐变文字）
 */
const textBox = ({ x, y, w, h, paragraphs, size = 18, bold = false, color = "222222", fill, bullet = false, textFillXml }) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id()}" name="文本"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
  `<p:spPr>${xfrm(x, y, w, h)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${
    fill ? `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill>` : "<a:noFill/>"
  }</p:spPr>` +
  `<p:txBody><a:bodyPr wrap="square" lIns="91440" tIns="45720" rIns="91440" bIns="45720"><a:noAutofit/></a:bodyPr><a:lstStyle/>` +
  paragraphs
    .map(
      (t) =>
        `<a:p>${
          bullet ? '<a:pPr marL="285750" indent="-285750"><a:buFont typeface="Arial"/><a:buChar char="•"/></a:pPr>' : ""
        }<a:r><a:rPr lang="zh-CN" sz="${size * 100}" b="${bold ? 1 : 0}">${textFillXml ?? `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`}<a:latin typeface="Arial"/><a:ea typeface="PingFang SC"/></a:rPr><a:t>${esc(t)}</a:t></a:r></a:p>`,
    )
    .join("") +
  "</p:txBody></p:sp>";

/** 实心矩形（可带圆角 / 文字）；geom: rect | roundRect | ellipse；fillXml 给了就用它替换 solidFill（如渐变 / 主题色） */
const rect = ({ x, y, w, h, fill = "4F81BD", fillXml, geom = "rect", text }) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id()}" name="形状"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
  `<p:spPr>${xfrm(x, y, w, h)}<a:prstGeom prst="${geom}"><a:avLst/></a:prstGeom>${fillXml ?? `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill>`}<a:ln><a:noFill/></a:ln></p:spPr>` +
  `<p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/>${
    text
      ? `<a:r><a:rPr lang="zh-CN" sz="2000" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>${esc(text)}</a:t></a:r>`
      : '<a:endParaRPr lang="zh-CN"/>'
  }</a:p></p:txBody></p:sp>`;

/**
 * 图片（rId 由 makePptx 按 media 顺序分配：第一张 = rId2，因为 rId1 是版式）；crop 是 srcRect 的千分比（l / r / t / b，十万分之一）；
 * rid 给了就用它（指向某条 slide 的 externalRels——外链图片样本用）
 */
const pic = ({ x, y, w, h, mediaIndex = 0, crop, rid }) =>
  `<p:pic><p:nvPicPr><p:cNvPr id="${id()}" name="图片"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
  `<p:blipFill><a:blip r:embed="${rid ?? `rId${mediaIndex + 2}`}"/>${
    crop ? `<a:srcRect l="${crop.l ?? 0}" r="${crop.r ?? 0}" t="${crop.t ?? 0}" b="${crop.b ?? 0}"/>` : ""
  }<a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
  `<p:spPr>${xfrm(x, y, w, h)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;

/**
 * 图片填充片段（形状填充 / 幻灯片背景用，如 rect 的 fillXml、slides 的 bgXml）：rid 指向某条关系；
 * attr = "embed"（默认）| "link"——引擎对两种写法都认，外链样本两种都要覆盖
 */
const blipFill = (rid, attr = "embed") => `<a:blipFill><a:blip r:${attr}="${rid}"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>`;

/** 表格：rows 是二维字符串数组，第一行当表头 */
const table = ({ x, y, w, h, rows }) => {
  const cols = rows[0].length;
  const colW = Math.floor(w / cols);
  const rowH = Math.floor(h / rows.length);
  const cell = (t, head) =>
    `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="1600" b="${head ? 1 : 0}"><a:solidFill><a:srgbClr val="${head ? "FFFFFF" : "222222"}"/></a:solidFill></a:rPr><a:t>${esc(t)}</a:t></a:r></a:p></a:txBody>` +
    `<a:tcPr><a:lnL w="12700"><a:solidFill><a:srgbClr val="999999"/></a:solidFill></a:lnL><a:lnR w="12700"><a:solidFill><a:srgbClr val="999999"/></a:solidFill></a:lnR><a:lnT w="12700"><a:solidFill><a:srgbClr val="999999"/></a:solidFill></a:lnT><a:lnB w="12700"><a:solidFill><a:srgbClr val="999999"/></a:solidFill></a:lnB>` +
    `<a:solidFill><a:srgbClr val="${head ? "4F81BD" : "F2F2F2"}"/></a:solidFill></a:tcPr></a:tc>`;
  return (
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id()}" name="表格"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="${NS_A}/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>${Array.from({ length: cols }, () => `<a:gridCol w="${colW}"/>`).join("")}</a:tblGrid>` +
    rows.map((r, i) => `<a:tr h="${rowH}">${r.map((t) => cell(t, i === 0)).join("")}</a:tr>`).join("") +
    "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>"
  );
};

/** 图表占位框：引用 makePptx 的 charts[chartIndex]（关系 id 固定从 rId50 起，与图片的 rId2.. 不冲突） */
const chart = ({ x, y, w, h, chartIndex = 0 }) =>
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id()}" name="图表"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
  `<p:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></p:xfrm>` +
  `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId${50 + chartIndex}"/></a:graphicData></a:graphic></p:graphicFrame>`;

/**
 * 最小的簇状柱形图（单系列、三个分类；数值直接写在缓存里，不带内嵌工作簿）。
 * legendTypeface 给了就加一个图例，图例字体名是这串原文（见 legendXml）。
 */
const barChartXml = ({ legendTypeface } = {}) =>
  XML_HEAD +
  `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="${NS_A}" xmlns:r="${NS_R}"><c:chart><c:autoTitleDeleted val="1"/><c:plotArea><c:layout/>` +
  '<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/><c:ser><c:idx val="0"/><c:order val="0"/>' +
  '<c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>系列一</c:v></c:pt></c:strCache></c:strRef></c:tx>' +
  '<c:spPr><a:solidFill><a:srgbClr val="C0504D"/></a:solidFill></c:spPr>' +
  '<c:cat><c:strRef><c:f>Sheet1!$A$2:$A$4</c:f><c:strCache><c:ptCount val="3"/><c:pt idx="0"><c:v>一月</c:v></c:pt><c:pt idx="1"><c:v>二月</c:v></c:pt><c:pt idx="2"><c:v>三月</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
  '<c:val><c:numRef><c:f>Sheet1!$B$2:$B$4</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="3"/><c:pt idx="0"><c:v>4</c:v></c:pt><c:pt idx="1"><c:v>9</c:v></c:pt><c:pt idx="2"><c:v>6</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>' +
  '<c:gapWidth val="80"/><c:axId val="111"/><c:axId val="222"/></c:barChart>' +
  '<c:catAx><c:axId val="111"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="222"/></c:catAx>' +
  '<c:valAx><c:axId val="222"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:crossAx val="111"/></c:valAx>' +
  `</c:plotArea>${legendXml(legendTypeface)}<c:plotVisOnly val="1"/></c:chart></c:chartSpace>`;
const BAR_CHART_XML = barChartXml();

/**
 * 最小的气泡图（单系列、一个气泡）。seriesName 是系列名**原文**（会做 XML 转义写进 strCache，所以解析后引擎拿到的就是这串原文）；
 * 气泡是纯色 color（RRGGBB），e2e 靠它在画布上找到气泡的位置去悬停。
 *  - color: null → 系列不写填充：气泡颜色走图表默认配色（主题的 accent1..6），用来验「主题色槽位」这条路径。
 */
const bubbleChartXml = ({ seriesName, color = "FF0000" }) => {
  const num = (f, v) =>
    `<c:numRef><c:f>${f}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="1"/><c:pt idx="0"><c:v>${v}</c:v></c:pt></c:numCache></c:numRef>`;
  return (
    XML_HEAD +
    `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="${NS_A}" xmlns:r="${NS_R}"><c:chart><c:autoTitleDeleted val="1"/><c:plotArea><c:layout/>` +
    '<c:bubbleChart><c:varyColors val="0"/><c:ser><c:idx val="0"/><c:order val="0"/>' +
    `<c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${esc(seriesName)}</c:v></c:pt></c:strCache></c:strRef></c:tx>` +
    (color === null ? "" : `<c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></c:spPr>`) +
    '<c:invertIfNegative val="0"/>' +
    `<c:xVal>${num("Sheet1!$A$2", 5)}</c:xVal><c:yVal>${num("Sheet1!$B$2", 5)}</c:yVal><c:bubbleSize>${num("Sheet1!$C$2", 10)}</c:bubbleSize>` +
    '<c:bubble3D val="0"/></c:ser><c:bubbleScale val="100"/><c:axId val="111"/><c:axId val="222"/></c:bubbleChart>' +
    '<c:valAx><c:axId val="111"/><c:scaling><c:orientation val="minMax"/><c:max val="10"/><c:min val="0"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="222"/></c:valAx>' +
    '<c:valAx><c:axId val="222"/><c:scaling><c:orientation val="minMax"/><c:max val="10"/><c:min val="0"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:crossAx val="111"/></c:valAx>' +
    '</c:plotArea><c:plotVisOnly val="1"/></c:chart></c:chartSpace>'
  );
};

// ───────────────────────── 骨架部件 ─────────────────────────
const GRP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const clr = (n, hex) => `<a:${n}><a:srgbClr val="${hex}"/></a:${n}>`;
const FILL3 = "<a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill>".repeat(3);
const LN3 = [9525, 25400, 38100]
  .map((w) => `<a:ln w="${w}"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>`)
  .join("");

const DEFAULT_ACCENTS = ["4F81BD", "C0504D", "9BBB59", "8064A2", "4BACC6", "F79646"];
/**
 * 主题色槽位的一条（只做 XML 属性转义，值是**原串**）：
 *  - 字符串 → `<a:accentN><a:srgbClr val="…"/></a:accentN>`
 *  - `{ sysClr, val? }` → `<a:accentN><a:sysClr val="…" lastClr="…"/></a:accentN>`（引擎读取处的另一个分支）：
 *    sysClr 是 lastClr 的原串，**null = 不写 lastClr 属性**（引擎取 `lastClr ?? val`，不写才会落到 val 上——两条取值腿各要一份样本）；
 *    val 缺省 "windowText"（OOXML 里 sysClr@val 本来是个枚举，不可信样本才会往里夹别的）。
 */
const themeSlot = (name, v) =>
  typeof v === "string"
    ? clr(name, escAttr(v))
    : `<a:${name}><a:sysClr val="${escAttr(v.val ?? "windowText")}"${v.sysClr == null ? "" : ` lastClr="${escAttr(v.sysClr)}"`}/></a:${name}>`;
/**
 * 主题。accents 是 accent1..6 的色值**原串**（srgbClr 写法给字符串，sysClr 写法给对象，见 themeSlot）——不可信样本要往主题色槽位里夹带东西：
 * 图表的默认配色（echarts option.color）就取自这几个槽位，不经过形状 / 文字颜色的校验函数。
 */
const buildTheme = (accents = DEFAULT_ACCENTS) =>
  XML_HEAD +
  `<a:theme xmlns:a="${NS_A}" name="Office"><a:themeElements>` +
  `<a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
  clr("dk2", "1F497D") + clr("lt2", "EEECE1") +
  DEFAULT_ACCENTS.map((d, i) => themeSlot(`accent${i + 1}`, accents[i] ?? d)).join("") +
  clr("hlink", "0000FF") + clr("folHlink", "800080") + "</a:clrScheme>" +
  '<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
  `<a:fmtScheme name="Office"><a:fillStyleLst>${FILL3}</a:fillStyleLst><a:lnStyleLst>${LN3}</a:lnStyleLst>` +
  `<a:effectStyleLst>${"<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${FILL3}</a:bgFillStyleLst></a:fmtScheme>` +
  "</a:themeElements></a:theme>";
const THEME = buildTheme();

const MASTER =
  XML_HEAD +
  `<p:sldMaster ${NS_ALL}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GRP}</p:spTree></p:cSld>` +
  '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
  '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
  '<p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="4400"/></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:defRPr sz="2800"/></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>';

const LAYOUT =
  XML_HEAD +
  `<p:sldLayout ${NS_ALL} type="blank" preserve="1"><p:cSld name="空白"><p:spTree>${GRP}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;

/** items: [rid, type, target, external?]——external=true 写成 `TargetMode="External"`（目标是网络地址，不是包内部件） */
const rels = (items) =>
  XML_HEAD +
  `<Relationships xmlns="${REL_NS}">` +
  items
    .map(([rid, type, target, external]) => `<Relationship Id="${rid}" Type="${REL(type)}" Target="${escAttr(target)}"${external ? ' TargetMode="External"' : ""}/>`)
    .join("") +
  "</Relationships>";

/**
 * slides: [{ shapes: string[], bg?: RRGGBB, bgXml?: 背景填充片段（如 gradFill(...)，给了就替换 bg 的纯色）,
 *            externalRels?: [[rid, 类型(image / video …), 网络地址]]——写成 TargetMode="External" 的关系（外链媒体样本；rid 请用 rId90 以上，避开图片 / 图表的编号） }]；
 * media: [Buffer]（PNG，按顺序给 pic({ mediaIndex }) 引用）；
 * charts: [string]（图表 XML，按顺序给 chart({ chartIndex }) 引用，每页都挂上全部图表关系）
 * size: { w, h }（EMU）
 * accents: 主题 accent1..6 的色值原串（不给 = Office 默认色；字符串 = srgbClr 写法，`{ sysClr, val? }` = sysClr 写法；见 themeSlot / buildTheme）
 */
const makePptx = ({ slides, media = [], charts = [], size = { w: 9144000, h: 5143500 }, accents }) => {
  nextId = 2;
  const files = [];
  const slideOverrides = slides
    .map((_, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`)
    .join("");
  files.push({
    name: "[Content_Types].xml",
    data:
      XML_HEAD +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>' +
      '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
      '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
      '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
      '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
      slideOverrides +
      charts
        .map((_, i) => `<Override PartName="/ppt/charts/chart${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`)
        .join("") +
      "</Types>",
  });
  files.push({ name: "_rels/.rels", data: rels([["rId1", "officeDocument", "ppt/presentation.xml"]]) });
  files.push({
    name: "ppt/presentation.xml",
    data:
      XML_HEAD +
      `<p:presentation ${NS_ALL}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
      `<p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 3}"/>`).join("")}</p:sldIdLst>` +
      `<p:sldSz cx="${size.w}" cy="${size.h}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
  });
  files.push({
    name: "ppt/_rels/presentation.xml.rels",
    data: rels([
      ["rId1", "slideMaster", "slideMasters/slideMaster1.xml"],
      ["rId2", "theme", "theme/theme1.xml"],
      ...slides.map((_, i) => [`rId${i + 3}`, "slide", `slides/slide${i + 1}.xml`]),
    ]),
  });
  files.push({ name: "ppt/slideMasters/slideMaster1.xml", data: MASTER });
  files.push({
    name: "ppt/slideMasters/_rels/slideMaster1.xml.rels",
    data: rels([
      ["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"],
      ["rId2", "theme", "../theme/theme1.xml"],
    ]),
  });
  files.push({ name: "ppt/slideLayouts/slideLayout1.xml", data: LAYOUT });
  files.push({
    name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
    data: rels([["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"]]),
  });
  files.push({ name: "ppt/theme/theme1.xml", data: accents ? buildTheme(accents) : THEME });
  media.forEach((m, i) => files.push({ name: `ppt/media/image${i + 1}.png`, data: m }));
  charts.forEach((c, i) => files.push({ name: `ppt/charts/chart${i + 1}.xml`, data: c }));
  slides.forEach((s, i) => {
    const bg = s.bgXml
      ? `<p:bg><p:bgPr>${s.bgXml}<a:effectLst/></p:bgPr></p:bg>`
      : s.bg
        ? `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${s.bg}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`
        : "";
    files.push({
      name: `ppt/slides/slide${i + 1}.xml`,
      data:
        XML_HEAD +
        `<p:sld ${NS_ALL}><p:cSld>${bg}<p:spTree>${GRP}${s.shapes.join("")}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`,
    });
    files.push({
      name: `ppt/slides/_rels/slide${i + 1}.xml.rels`,
      data: rels([
        ["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"],
        ...media.map((_, k) => [`rId${k + 2}`, "image", `../media/image${k + 1}.png`]),
        ...charts.map((_, k) => [`rId${50 + k}`, "chart", `../charts/chart${k + 1}.xml`]),
        ...(s.externalRels ?? []).map(([rid, type, target]) => [rid, type, target, true]),
      ]),
    });
  });
  return zip(files);
};

module.exports = { makePptx, makePng, textBox, rect, pic, blipFill, table, chart, gradFill, bubbleChartXml, barChartXml, BAR_CHART_XML, zip };
