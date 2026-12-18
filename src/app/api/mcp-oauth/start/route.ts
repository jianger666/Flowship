/**
 * POST /api/mcp-oauth/start
 *
 * 发起某个 MCP server 的 OAuth 授权：读自管配置拿该 server 的 url、跑 SDK 的发现 +
 * DCR 注册 + 生成 PKCE 授权 URL、把授权 URL 返给前端（前端开浏览器让用户登录授权）。
 *
 * 入参：{ serverName }（settings.mcpServers 里的 key）
 * 返回：{ ok, authorizationUrl } | { ok, alreadyAuthorized } | { ok:false, error }
 */

import { withApiErrorHandler } from "@/lib/server/api-handler";
import { readEffectiveMcpServers } from "@/lib/server/cursor-config";
import { startMcpOAuth } from "@/lib/server/mcp-oauth";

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
    // 从 Cursor mcp.json 拿这个 server 的 url（只有 http/sse 类能走 oauth）
    const servers = await readEffectiveMcpServers();
    const cfg = Object.prototype.hasOwnProperty.call(servers, serverName)
      ? servers[serverName]
      : undefined;
    if (!cfg || !("url" in cfg)) {
      return json(
        { ok: false, error: `MCP server「${serverName}」不存在或不是 http 类` },
        404,
      );
    }

    const authorizationUrl = await startMcpOAuth(serverName, cfg.url);
    if (!authorizationUrl) {
      return json({ ok: true, alreadyAuthorized: true });
    }
    return json({ ok: true, authorizationUrl });
  } catch (err) {
    return json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      500,
    );
  }
}, "mcp-oauth/start");
