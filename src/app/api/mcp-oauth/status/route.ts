/**
 * GET /api/mcp-oauth/status
 *
 * 读自管 MCP 配置、探测各 http/sse server 是否要 OAuth + 合并落盘授权状态、
 * 给设置页 MCP 卡片决定「显示哪些 server + 已授权 / 未授权」。
 * 只返回「探测出要授权」或「已授权过」的 server（本地 / url 自带 token / 公开 MCP 不返回）。
 * 返回：{ ok, statuses: Record<serverName, McpOAuthStatus> }
 */

import { withApiErrorHandler } from "@/lib/server/api-handler";
import { readEffectiveMcpServers } from "@/lib/server/cursor-config";
import { evaluateMcpOAuthStatuses } from "@/lib/server/mcp-oauth";

export const runtime = "nodejs";

export const GET = withApiErrorHandler(async () => {
  const servers = await readEffectiveMcpServers();
  const statuses = await evaluateMcpOAuthStatuses(servers);
  return new Response(JSON.stringify({ ok: true, statuses }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}, "mcp-oauth/status");
