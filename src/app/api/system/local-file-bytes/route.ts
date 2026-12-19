/**
 * GET /api/system/local-file-bytes?path=<绝对路径>
 *
 * 预览用二进制通道（PDF / PPTX）：
 * - PDF：application/pdf 字节流，供 iframe / blob URL；
 * - PPTX：字节交给浏览器里的渲染器（slides-viewer）自己解 zip 渲染，所以这里要先过与 docx / xlsx 同一套 zip 守卫
 *   （大小上限 + 魔数 + 中央目录声明值 + 真实解压量），挡掉 zip bomb 与歧义目录，再把原始字节放出去。
 */

import { promises as fs } from "node:fs";
import path from "node:path";

import { detectLocalFileKind } from "@/lib/local-file-kind";
import { MAX_OFFICE_PREVIEW_BYTES } from "@/lib/server/local-file-read";
import { assertSafeOfficeZipDeep, looksLikeZip } from "@/lib/server/office-zip-guard";
import { nonLocalPathReason } from "@/lib/unc-path";

const MAX_PDF_BYTES = 30 * 1024 * 1024;
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

const errorJson = (message: string, status = 400) =>
  new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export const runtime = "nodejs";

export const GET = async (req: Request) => {
  const raw = new URL(req.url).searchParams.get("path")?.trim() ?? "";
  if (!raw) return errorJson("path 必填");
  // UNC 在碰文件系统之前拒绝（Windows 上 realpath 会触发 SMB / NTLM 外发，见 lib/unc-path）
  const nonLocal = nonLocalPathReason(raw);
  if (nonLocal) return errorJson(nonLocal);
  if (!path.isAbsolute(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) {
    return errorJson("path 必须是绝对路径");
  }

  try {
    const real = await fs.realpath(raw);
    const ext = path.extname(real).slice(1).toLowerCase();
    // pptx 只认 .pptx：旧版 .ppt 是二进制格式，渲染器读不了
    const isPptx = ext === "pptx";
    if (!isPptx && detectLocalFileKind(ext) !== "pdf") {
      return errorJson(`不支持的二进制类型：.${ext || "(无)"}`);
    }
    const stat = await fs.stat(real);
    if (!stat.isFile()) return errorJson("不是文件", 404);
    if (stat.size > (isPptx ? MAX_OFFICE_PREVIEW_BYTES : MAX_PDF_BYTES)) return errorJson("文件过大", 413);
    const buf = await fs.readFile(real);
    if (isPptx) {
      if (!looksLikeZip(buf)) return errorJson("文件不是有效的 pptx（不是 zip 容器）", 422);
      try {
        await assertSafeOfficeZipDeep(buf, "pptx");
      } catch (err) {
        // 守卫的错误文案本身就是给用户看的中文（炸弹 / 结构损坏 / 目录有歧义）
        return errorJson(err instanceof Error ? err.message : "pptx 校验失败", 422);
      }
    }
    return new Response(new Uint8Array(buf), {
      headers: {
        "Content-Type": isPptx ? PPTX_MIME : "application/pdf",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return errorJson("文件不存在", 404);
    return errorJson("读取失败", 500);
  }
};
