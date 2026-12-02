/**
 * GET /api/system/local-file-bytes：PDF / PPTX 的二进制预览通道（真实文件 + 真实 zip，不 mock 守卫）
 *
 * pptx 的字节会交给浏览器里的渲染器（jszip）解包，所以这条路由是 zip bomb 的最后一道关：
 * 大小上限 → zip 魔数 → 与 docx / xlsx 同一套守卫（中央目录声明值 + 真实解压量）。
 * 以前 pptx 在 server 里解析（readLocalFileForPreview 里过守卫），现在解析搬到了浏览器，守卫必须跟着字节走。
 * UNC / 相对路径的拒绝见 unc-path-guard.test.ts，这里只测文件类型与内容。
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GET } from "@/app/api/system/local-file-bytes/route";
import { MAX_OFFICE_PREVIEW_BYTES } from "@/lib/server/local-file-read";
import { assertSafeOfficeZip } from "@/lib/server/office-zip-guard";

import { buildZip } from "./helpers/zip-builder";

const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

let TMP = "";
beforeAll(async () => {
  TMP = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "flowship-bytes-route-")));
});
afterAll(async () => {
  await fs.rm(TMP, { recursive: true, force: true });
});

const put = async (name: string, data: string | Buffer): Promise<string> => {
  const p = path.join(TMP, name);
  await fs.writeFile(p, data);
  return p;
};

/** 稀疏文件：只改 size、不真写那么多字节 */
const putSparse = async (name: string, size: number): Promise<string> => {
  const p = path.join(TMP, name);
  const fh = await fs.open(p, "w");
  await fh.truncate(size);
  await fh.close();
  return p;
};

/**
 * 把每个条目的「声明解压大小」（中央目录 + 本地头两处）改成 fake；deflate 数据流本身不动，真实解压量不变。
 * 只适用于 buildZip 的产物（没有 comment / extra / 数据描述符）。
 */
const lieAboutSizes = (zip: Buffer, fake: number): Buffer => {
  const out = Buffer.from(zip);
  const eocd = out.length - 22;
  const count = out.readUInt16LE(eocd + 10);
  let pos = out.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    out.writeUInt32LE(fake, pos + 24);
    out.writeUInt32LE(fake, out.readUInt32LE(pos + 42) + 22);
    pos += 46 + out.readUInt16LE(pos + 28) + out.readUInt16LE(pos + 30) + out.readUInt16LE(pos + 32);
  }
  return out;
};

const call = (p: string) => GET(new Request(`http://127.0.0.1/x?path=${encodeURIComponent(p)}`));
const errorOf = async (res: Response): Promise<string> => ((await res.json()) as { error: string }).error;

describe("pptx：守卫通过后原样放出字节", () => {
  it("合法 zip 的 .pptx：200 + pptx 的 MIME + no-cache，字节与磁盘一致", async () => {
    const buf = buildZip([
      { name: "[Content_Types].xml", data: "<Types/>", deflate: true },
      { name: "ppt/presentation.xml", data: "<p:presentation/>", deflate: true },
    ]);
    const res = await call(await put("ok.pptx", buf));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe(PPTX_MIME);
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    expect(Buffer.from(await res.arrayBuffer()).equals(buf)).toBe(true);
  });

  it("扩展名大小写不敏感（.PPTX）", async () => {
    const res = await call(await put("UP.PPTX", buildZip([{ name: "a.xml", data: "<a/>" }])));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe(PPTX_MIME);
  });
});

describe("pptx：拒绝的情形（错误是 { error: 中文原因 }，浏览器里的查看器原样展示）", () => {
  it("不是 zip 容器 → 422", async () => {
    const res = await call(await put("fake.pptx", "this is not a zip"));
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatch(/不是有效的 pptx/);
  });

  it("zip bomb（60MB 的全零条目压成几十 KB，老实声明了 60MB）→ 422，字节没有放出去——这一例只证明「声明值」那一层在工作", async () => {
    const bomb = buildZip([{ name: "ppt/slides/slide1.xml", data: Buffer.alloc(60 * 1024 * 1024), deflate: true }]);
    expect(bomb.length).toBeLessThan(1024 * 1024);
    // 前提：中央目录里写的就是 60MB——同步层（只读声明值）自己就拒得掉，所以把守卫换成同步版本这条照样绿。
    // 真正区分「深层守卫在不在」的是下面两条谎报大小的用例。
    expect(() => assertSafeOfficeZip(bomb, "pptx")).toThrow(/炸弹/);
    const res = await call(await put("bomb.pptx", bomb));
    expect(res.status).toBe(422);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(await errorOf(res)).toMatch(/炸弹|拒绝|上限/);
  }, 60_000);

  it("谎报大小的 zip bomb（中央目录与本地头都写 300 字节，真实解压 60MB）→ 422：声明值层看不出来，只有「真解压」那一层拦得住（路由必须调 assertSafeOfficeZipDeep，不能是同步版）", async () => {
    const lying = lieAboutSizes(
      buildZip([{ name: "ppt/slides/slide1.xml", data: Buffer.alloc(60 * 1024 * 1024), deflate: true }]),
      300,
    );
    // 样本自检：声明值层确实放行了它（这条不成立，下面的断言就不再证明深层守卫在工作）
    expect(() => assertSafeOfficeZip(lying, "pptx")).not.toThrow();
    const res = await call(await put("lying-bomb.pptx", lying));
    expect(res.status).toBe(422);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(await errorOf(res)).toMatch(/按真实解压量统计/); // 深层的文案；声明值层的文案没有这句
  }, 60_000);

  it("谎报大小 + 总量超限（3 个各 40MB 的条目，每个都低于单条 50MB 上限，合计 120MB 超过 100MB 总量）→ 422", async () => {
    const entry = (n: number) => ({ name: `ppt/slides/slide${n}.xml`, data: Buffer.alloc(40 * 1024 * 1024), deflate: true });
    const lying = lieAboutSizes(buildZip([entry(1), entry(2), entry(3)]), 300);
    expect(() => assertSafeOfficeZip(lying, "pptx")).not.toThrow();
    const res = await call(await put("lying-total.pptx", lying));
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toMatch(/实际解压后总量超过/);
  }, 60_000);

  it("结构损坏（中央目录被截断）→ 422", async () => {
    const good = buildZip([{ name: "ppt/presentation.xml", data: "<p/>" }]);
    const res = await call(await put("broken.pptx", good.subarray(0, good.length - 8)));
    expect(res.status).toBe(422);
    expect(await errorOf(res)).toBeTruthy();
  });

  it("超过 20MB 上限 → 413，且在读文件内容之前就拒（稀疏文件里全是零，若读了会变成 422）", async () => {
    const res = await call(await putSparse("big.pptx", MAX_OFFICE_PREVIEW_BYTES + 1024));
    expect(res.status).toBe(413);
  });

  it("旧版 .ppt / 其它压缩包后缀：只认 .pptx，不当 pptx 放出去", async () => {
    const zip = buildZip([{ name: "a.xml", data: "<a/>" }]);
    for (const name of ["old.ppt", "a.zip", "a.docx"]) {
      const res = await call(await put(name, zip));
      expect(res.status, name).toBe(400);
      expect(await errorOf(res)).toMatch(/不支持的二进制类型/);
    }
  });

  it("不存在 → 404；目录 → 404", async () => {
    expect((await call(path.join(TMP, "nope.pptx"))).status).toBe(404);
    await fs.mkdir(path.join(TMP, "dir.pptx"), { recursive: true });
    const res = await call(path.join(TMP, "dir.pptx"));
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toMatch(/不是文件/);
  });

  it("相对路径 / 空 path → 400", async () => {
    expect((await call("deck.pptx")).status).toBe(400);
    expect((await GET(new Request("http://127.0.0.1/x"))).status).toBe(400);
  });
});

describe("pdf 通道不受影响", () => {
  it("合法 .pdf：200 + application/pdf（不过 zip 守卫）", async () => {
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
    const res = await call(await put("a.pdf", pdf));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(Buffer.from(await res.arrayBuffer()).equals(pdf)).toBe(true);
  });

  it("pdf 的上限仍是 30MB（比 pptx 宽）：25MB 放行、30MB+ 拒绝", async () => {
    const ok = await call(await putSparse("mid.pdf", 25 * 1024 * 1024));
    expect(ok.status).toBe(200);
    const big = await call(await putSparse("big.pdf", 30 * 1024 * 1024 + 1));
    expect(big.status).toBe(413);
  });
});
