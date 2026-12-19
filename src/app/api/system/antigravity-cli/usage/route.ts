/**
 * Google Antigravity CLI（`agy usage --json`）账号剩余用量查询接口
 *
 * GET /api/system/antigravity-cli/usage[?refresh=1]
 *
 * 安全约束：binaryPath 仅从持久化 settings.antigravityPath 读取，不接受查询参数传入任意路径。
 */

import { NextResponse } from "next/server";

import { getAntigravityUsage } from "@/lib/server/antigravity-cli";
import { errorResponse } from "@/lib/server/route-helpers";
import { readSettingsFile } from "@/lib/server/settings-fs";

export const runtime = "nodejs";

const readConfiguredBinaryPath = async (): Promise<string | undefined> => {
  const res = await readSettingsFile();
  if (res.status !== "ok") return undefined;
  const raw = res.settings.antigravityPath;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
};

export const GET = async (req: Request) => {
  const url = new URL(req.url);
  const force = url.searchParams.get("refresh") === "1";
  const binaryPath = await readConfiguredBinaryPath();
  try {
    const usage = await getAntigravityUsage({ binaryPath, force });
    return NextResponse.json({ ok: true, usage });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "获取 Antigravity 用量失败";
    return errorResponse(message, 502);
  }
};
