/**
 * GET  /api/computer/control?taskId=...  获取当前电脑操作状态与锁状态
 * POST /api/computer/control             执行前端控制动作：接管 / 交还 / 停止 / 解锁确认
 */

import {
  getComputerUiState,
  handleComputerUiControl,
} from "@/lib/server/computer/controller";
import { ComputerError } from "@/lib/server/computer/bridge";

export const runtime = "nodejs";

export const GET = async (req: Request) => {
  const url = new URL(req.url);
  const taskId = url.searchParams.get("taskId") || undefined;
  try {
    const state = await getComputerUiState(taskId);
    return new Response(JSON.stringify({ ok: true, state }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return new Response(JSON.stringify({ ok: false, error: msg }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
};

export const POST = async (req: Request) => {
  try {
    const body = (await req.json()) as {
      taskId?: string;
      type?: string;
    };
    const taskId = typeof body.taskId === "string" ? body.taskId : "";
    const type = typeof body.type === "string" ? body.type : "";
    if (!taskId || !type) {
      return new Response(
        JSON.stringify({ ok: false, error: "缺少 taskId 或控制动作 type" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    let control: Parameters<typeof handleComputerUiControl>[1];
    if (
      type === "takeover" ||
      type === "handback" ||
      type === "stop" ||
      type === "resume_unlock"
    ) {
      control = { type };
    } else {
      return new Response(
        JSON.stringify({ ok: false, error: `不支持的控制动作：${type}` }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }

    const state = await handleComputerUiControl(taskId, control);
    return new Response(JSON.stringify({ ok: true, state }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (err) {
    const status = err instanceof ComputerError ? 409 : 500;
    const code = err instanceof ComputerError ? err.code : "INTERNAL_ERROR";
    const msg = err instanceof Error ? err.message : String(err);
    return new Response(JSON.stringify({ ok: false, code, error: msg }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }
};
