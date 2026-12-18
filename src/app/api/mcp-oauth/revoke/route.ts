/**
 * POST /api/mcp-oauth/revoke
 *
 * 撤销某个 MCP server 的 OAuth 授权（删本地凭证文件）。撤销后起 agent 不再注入 token、
 * 需重新点授权。
 *
 * 入参：{ serverName }
 * 返回：{ ok } | { ok:false, error }
 */

import { withApiErrorHandler } from "@/lib/server/api-handler";
import { clearMcpOAuth } from "@/lib/server/mcp-oauth";

export const runtime = "nodejs";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export const POST = withApiErrorHandler(async (req: Request) => {
  let serverName: string;
  try {
    const body = (await req.json()) as unknown;
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      typeof (body as { serverName?: unknown }).serverName !== "string" ||
      !(body as { serverName: string }).serverName.trim()
    ) {
      return json({ ok: false, error: "缺 serverName" }, 400);
    }
    serverName = (body as { serverName: string }).serverName.trim();
  } catch {
    return json({ ok: false, error: "请求体解析失败" }, 400);
  }

  try {
    await clearMcpOAuth(serverName);
    return json({ ok: true });
  } catch (err) {
    return json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      500,
    );
  }
}, "mcp-oauth/revoke");
