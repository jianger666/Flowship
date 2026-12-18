/**
 * 飞书 CLI 集成状态 / 操作（V0.12）
 *
 * GET    → { larkCli, meegle, install, logins }（设置页轮询）
 * POST   → { action: "install" } 一键安装两个 CLI + 官方 skills
 *          { action: "login", tool: "lark-cli" | "meegle", meegleHost? } 发起登录
 *          { action: "cancel-login", tool: "lark-cli" | "meegle" } 取消进行中的登录（幂等；不点也会在 10 分钟后自动取消）
 * DELETE → 卸载（bin + skills + ~/.lark-cli / ~/.meegle 配置与登录态一并清理）
 */

import { NextResponse } from "next/server";

import { withApiErrorHandler } from "@/lib/server/api-handler";
import {
  cancelLogin,
  getFeishuCliStatus,
  getInstallState,
  getLoginState,
  startInstall,
  startLogin,
  uninstallFeishuTools,
} from "@/lib/server/feishu-cli";
import { errorResponse } from "@/lib/server/route-helpers";

export const runtime = "nodejs";

export const GET = withApiErrorHandler(async () => {
  const status = await getFeishuCliStatus();
  return NextResponse.json({
    ok: true,
    ...status,
    install: getInstallState(),
    logins: {
      larkCli: getLoginState("lark-cli"),
      meegle: getLoginState("meegle"),
    },
  });
}, "system/feishu-cli");

interface PostBody {
  action?: string;
  tool?: string;
  meegleHost?: string;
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
    const started = startInstall();
    return NextResponse.json({ ok: true, started });
  }

  if (body.action === "login") {
    if (body.tool !== "lark-cli" && body.tool !== "meegle") {
      return errorResponse("tool 必须是 lark-cli 或 meegle");
    }
    const result = await startLogin(body.tool, { meegleHost: body.meegleHost });
    if (!result.ok) return errorResponse(result.error ?? "登录发起失败", 409);
    return NextResponse.json({ ok: true });
  }

  if (body.action === "cancel-login") {
    if (body.tool !== "lark-cli" && body.tool !== "meegle") {
      return errorResponse("tool 必须是 lark-cli 或 meegle");
    }
    // 幂等：没在登录也返回 ok（cancelled: false）；有子进程时等它真的退出才返回（最长约 5 秒）
    const result = await cancelLogin(body.tool);
    return NextResponse.json({ ok: true, ...result });
  }

  return errorResponse("未知 action");
};

export const DELETE = async () => {
  try {
    await uninstallFeishuTools();
    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err instanceof Error ? err.message : String(err), 409);
  }
};
