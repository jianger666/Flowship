/**
 * 设置页「数据」卡的导入接口：
 * - POST：请求体就是 zip 文件本身（前端 fetch 直接发 File）——流式落盘后校验，返回包摘要给确认框
 * - GET：当前导入状态（staged / extracting / ready / 上次生效结果），设置页展示与轮询
 * - DELETE：取消还没生效的导入安排
 */

import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { cancelImport, getImportStatus, saveImportUpload } from "@/lib/server/data-transfer";

export const runtime = "nodejs";

export const GET = async () => {
  try {
    return NextResponse.json({ ok: true, status: await getImportStatus() });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
};

export const POST = async (req: Request) => {
  if (!req.body) {
    return NextResponse.json({ error: "没有收到文件" }, { status: 400 });
  }
  try {
    const summary = await saveImportUpload(Readable.fromWeb(req.body as never));
    return NextResponse.json({ ok: true, summary });
  } catch (err) {
    console.error("[data-import] 上传/校验失败", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
};

export const DELETE = async () => {
  try {
    await cancelImport();
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 409 },
    );
  }
};
