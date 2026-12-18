/**
 * Google Antigravity CLI（agy）状态与操作接口
 *
 * GET  → { ok: true, status, install, login }
 * POST → { action: "install" | "cancel-install" | "login" | "cancel-login" | "refresh" }
 *
 * 安全约束：不接受请求参数传入任意 binaryPath，一律从持久化 settings.antigravityPath 读取，
 * 避免通过 HTTP 参数探测或执行任意本地二进制。
 */

import { NextResponse } from "next/server";

import {
  cancelAntigravityInstall,
  cancelAntigravityLogin,
  getAntigravityCliStatus,
  getAntigravityInstallState,
  getAntigravityLoginState,
  invalidateAntigravityStatusCache,
  startAntigravityInstall,
  startAntigravityLogin,
} from "@/lib/server/antigravity-cli";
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
  const status = await getAntigravityCliStatus({ binaryPath, force });
  return NextResponse.json({
    ok: true,
    status,
    install: getAntigravityInstallState(),
    login: getAntigravityLoginState(),
  });
};

interface PostBody {
  action?: string;
}

export const POST = async (req: Request) => {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return errorResponse("body 不是合法 JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return errorResponse("body 必须是 JSON 对象");
  }
  const body = raw as PostBody;

  if (body.action === "install") {
    const started = startAntigravityInstall();
    return NextResponse.json({ ok: true, started });
  }

  if (body.action === "cancel-install") {
    const result = await cancelAntigravityInstall();
    return NextResponse.json({ ok: true, ...result });
  }

  if (body.action === "login") {
    const binaryPath = await readConfiguredBinaryPath();
    const result = await startAntigravityLogin({ binaryPath });
    if (!result.ok) return errorResponse(result.error ?? "登录发起失败", 409);
    return NextResponse.json({ ok: true });
  }

  if (body.action === "cancel-login") {
    const result = await cancelAntigravityLogin();
    return NextResponse.json({ ok: true, ...result });
  }

  if (body.action === "refresh") {
    invalidateAntigravityStatusCache();
    const binaryPath = await readConfiguredBinaryPath();
    const status = await getAntigravityCliStatus({ binaryPath, force: true });
    return NextResponse.json({
      ok: true,
      status,
      install: getAntigravityInstallState(),
      login: getAntigravityLoginState(),
    });
  }

  return errorResponse("未知 action");
};
