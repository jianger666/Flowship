/**
 * 设置页「数据」卡的导出接口：
 * - GET：各范围的体积 / 文件数（导出框打开时展示，目录大时要走一遍盘）
 * - POST { scopes, appVersion? }：把选中范围打包成 zip 落到用户「下载」目录、返回落盘路径
 *
 * 打包可能要几分钟（任务目录几个 GB），但都在本机回环上，没有网关超时；前端有忙碌态即可。
 */

import { NextResponse } from "next/server";
import { exportDataPackage, listDataExportScopes } from "@/lib/server/data-transfer";

export const runtime = "nodejs";

export const GET = async () => {
  try {
    const scopes = await listDataExportScopes();
    return NextResponse.json({
      ok: true,
      scopes: scopes.map(({ scope, bytes, fileCount }) => ({
        id: scope.id,
        label: scope.label,
        hint: scope.hint,
        defaultChecked: scope.defaultChecked,
        containsSecrets: scope.containsSecrets === true,
        bytes,
        fileCount,
      })),
    });
  } catch (err) {
    console.error("[data-export] 列范围失败", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
};

export const POST = async (req: Request) => {
  let scopes: string[] = [];
  let appVersion: string | undefined;
  try {
    const body = (await req.json()) as { scopes?: unknown; appVersion?: unknown };
    if (Array.isArray(body.scopes)) {
      scopes = body.scopes.filter((s): s is string => typeof s === "string");
    }
    appVersion = typeof body.appVersion === "string" ? body.appVersion : undefined;
  } catch {
    // body 不合法走下面的 scopes 为空报错
  }
  if (scopes.length === 0) {
    return NextResponse.json({ error: "至少选择一项要导出的内容" }, { status: 400 });
  }
  try {
    const result = await exportDataPackage(scopes, appVersion);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    console.error("[data-export] 导出失败", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
};
