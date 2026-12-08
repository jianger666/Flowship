/**
 * POST /api/system/data-import/apply
 *
 * 用户在确认框里确认后调用：开始把 staged 的数据包解压到待生效目录（后台进行、
 * 进度走 GET /api/system/data-import 轮询）。解压完成只写「待生效」标记——真正替换
 * 数据目录发生在下次 server 启动时（见 data-transfer 的 applyPendingImportOnBoot）。
 */

import { NextResponse } from "next/server";
import { beginImportExtract } from "@/lib/server/data-transfer";

export const runtime = "nodejs";

export const POST = async () => {
  try {
    await beginImportExtract();
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
};
