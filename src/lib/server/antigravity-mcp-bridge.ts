/**
 * Antigravity CLI（`agy acp`）的本地 Loopback Streamable HTTP MCP 桥接与 MCP 配置转换。
 *
 * 目标：让 Antigravity 后端拥有与 Cursor / Custom (pi) 后端完全一致的能力：
 * 1. 通过进程内 `127.0.0.1:0` Streamable HTTP MCP 服务把 Flowship 全部自有工具
 *    （系统工具 `pickSystemTools` + 内置浏览器 `browser_*` + 桌面操作 `desktop_*`）暴露给 `agy acp`；
 * 2. 所有工具调用统一经 `invokeFlowshipTool` 咽喉，复用非属主轮守卫、同权恒拒清单、
 *    过期会话 callerToken 闸、`wait` 拆段/唤醒、`isError` 与图片块（`browser_screenshot`）透传；
 * 3. 每次会话生成 32 字节随机 Bearer token（`timingSafeEqual` fail-closed 鉴权），
 *    只绑定 `127.0.0.1`，会话关闭时立即停服；
 * 4. 把 Flowship 的用户 MCP 配置（`Record<string, McpServerConfig>`，支持 stdio 与 HTTP）
 *    转成 ACP `mcpServers` 数组并与内部 Flowship MCP 合并传给 `session/new` / `session/resume` / `session/load`。
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

import { getBrowserTools } from "./browser/tools";
import { COMPUTER_USE_TOOL_NAME, getComputerTools } from "./computer/tools";
import {
  flowShipTools,
  invokeFlowshipTool,
  pickSystemTools,
  typeBoxToJsonSchema,
  type FlowshipToolContext,
  type FlowshipToolDef,
} from "./flowship-tools";

/** 暴露给 `agy acp` 的内部 Flowship MCP 服务器名 */
export const FLOWSHIP_ACP_MCP_SERVER_NAME = "flowship";

const MCP_DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);
const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;
const MAX_BATCH_SIZE = 32;
const HEADER_UNSAFE_RE = /[\r\n\0]/;

export interface AcpMcpHttpHeader {
  name: string;
  value: string;
}

export interface AcpMcpEnvVar {
  name: string;
  value: string;
}

export interface AcpMcpHttpServer {
  type: "http" | "sse";
  name: string;
  url: string;
  headers: AcpMcpHttpHeader[];
}

export interface AcpMcpStdioServer {
  name: string;
  command: string;
  args: string[];
  env: AcpMcpEnvVar[];
}

export type AcpMcpServer = AcpMcpHttpServer | AcpMcpStdioServer;

export interface FlowshipMcpBridgeOptions {
  callerToken: string;
  taskId?: string;
  waitScope?: string;
  systemToolNames?: readonly string[];
  /** 仅用于测试注入工具清单；生产路径不传（自动收集系统 + 浏览器 + 桌面工具） */
  toolsOverride?: readonly FlowshipToolDef[];
}

export interface FlowshipMcpBridgeHandle {
  serverConfig: AcpMcpHttpServer;
  toolNames: ReadonlySet<string>;
  close(): Promise<void>;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

const KNOWN_SYSTEM_TOOL_NAMES = new Set(flowShipTools.map((t) => t.name));

const isKnownFlowshipToolName = (
  candidate: string,
  knownToolNames?: ReadonlySet<string>,
): boolean => {
  if (!candidate) return false;
  if (knownToolNames !== undefined) {
    return knownToolNames.has(candidate);
  }
  if (KNOWN_SYSTEM_TOOL_NAMES.has(candidate)) return true;
  if (candidate === COMPUTER_USE_TOOL_NAME || candidate.startsWith("browser_") || candidate.startsWith("desktop_")) {
    return true;
  }
  return false;
};

const FLOWSHIP_MCP_PREFIX_PATTERNS: readonly RegExp[] = [
  /^mcp__flowship__(.+)$/i,
  /^flowship__(.+)$/i,
  /^flowship:(.+)$/i,
  /^flowship\/(.+)$/i,
  /^flowship\.(.+)$/i,
];

/**
 * 剥离 `agy acp` / MCP 客户端可能给内部 Flowship 工具加的前缀
 * （如 `mcp__flowship__browser_screenshot`、`flowship__submit_work`、`flowship:ask_user`），
 * 还原成 Flowship 下游事件管线与 UI 认识的裸工具名。
 * 仅在剥离后的名字命中已知 Flowship/浏览器/桌面工具时才剥离，避免误伤第三方用户 MCP 工具。
 */
export const stripFlowshipMcpToolPrefix = (
  rawName: string | undefined,
  knownToolNames?: ReadonlySet<string>,
): string | undefined => {
  if (typeof rawName !== "string") return undefined;
  const trimmed = rawName.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  if (isKnownFlowshipToolName(trimmed, knownToolNames)) {
    return trimmed;
  }
  for (const pattern of FLOWSHIP_MCP_PREFIX_PATTERNS) {
    const m = trimmed.match(pattern);
    if (m && m[1]) {
      const candidate = m[1].trim();
      if (isKnownFlowshipToolName(candidate, knownToolNames)) {
        return candidate;
      }
    }
  }
  return undefined;
};

/**
 * 把 Flowship 的用户 MCP 配置（`Record<string, McpServerConfig>`）转换为 ACP `mcpServers` 数组，
 * 并在首位挂入 Flowship 内部 HTTP MCP 服务器（若有）。
 */
const isAllowedHttpMcpUrl = (raw: string): boolean => {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

const isLoopbackHostname = (host: string): boolean => {
  const lower = host.trim().toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
};

const isValidPortSuffix = (suffix: string): boolean => {
  if (suffix === "") return true;
  if (!/^:\d{1,5}$/.test(suffix)) return false;
  const port = Number(suffix.slice(1));
  return port >= 1 && port <= 65535;
};

const isAllowedLoopbackHostHeader = (hostHeader: string | string[] | undefined): boolean => {
  if (hostHeader === undefined) return true;
  const raw = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  if (typeof raw !== "string" || !raw.trim()) return false;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    const closeBracket = trimmed.indexOf("]");
    if (closeBracket < 0) return false;
    const hostPart = trimmed.slice(0, closeBracket + 1);
    const suffix = trimmed.slice(closeBracket + 1);
    return isLoopbackHostname(hostPart) && isValidPortSuffix(suffix);
  }
  const colonIdx = trimmed.indexOf(":");
  const hostPart = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
  const suffix = colonIdx >= 0 ? trimmed.slice(colonIdx) : "";
  return isLoopbackHostname(hostPart) && isValidPortSuffix(suffix);
};

const isAllowedLoopbackOrigin = (originHeader: string | string[] | undefined): boolean => {
  if (originHeader === undefined) return true;
  const raw = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
};

export const buildAcpMcpServers = (
  userMcpServers: unknown,
  flowshipServer?: AcpMcpHttpServer,
): AcpMcpServer[] => {
  const out: AcpMcpServer[] = [];
  const seenNames = new Set<string>();
  if (flowshipServer) {
    out.push(flowshipServer);
    seenNames.add(flowshipServer.name.toLowerCase());
  }
  if (!isPlainRecord(userMcpServers)) {
    return out;
  }
  for (const [rawName, rawCfg] of Object.entries(userMcpServers)) {
    const name = rawName.trim();
    if (!name) continue;
    const keyLower = name.toLowerCase();
    // 禁止用户条目覆盖内部 Flowship MCP 名（大小写不敏感）或彼此重名
    if (seenNames.has(keyLower)) continue;
    if (!isPlainRecord(rawCfg)) continue;

    if (typeof rawCfg.url === "string" && rawCfg.url.trim()) {
      const trimmedUrl = rawCfg.url.trim();
      if (!isAllowedHttpMcpUrl(trimmedUrl)) continue;
      const headers: AcpMcpHttpHeader[] = [];
      if (isPlainRecord(rawCfg.headers)) {
        for (const [hk, hv] of Object.entries(rawCfg.headers)) {
          const cleanKey = hk.trim();
          if (!cleanKey || typeof hv !== "string") continue;
          if (HEADER_UNSAFE_RE.test(cleanKey) || HEADER_UNSAFE_RE.test(hv)) continue;
          headers.push({ name: cleanKey, value: hv });
        }
      }
      seenNames.add(keyLower);
      out.push({
        type: rawCfg.type === "sse" ? "sse" : "http",
        name,
        url: trimmedUrl,
        headers,
      });
      continue;
    }

    if (typeof rawCfg.command === "string" && rawCfg.command.trim()) {
      const args = Array.isArray(rawCfg.args)
        ? rawCfg.args.filter((a): a is string => typeof a === "string")
        : [];
      const env: AcpMcpEnvVar[] = [];
      if (isPlainRecord(rawCfg.env)) {
        for (const [ek, ev] of Object.entries(rawCfg.env)) {
          const cleanKey = ek.trim();
          if (!cleanKey || typeof ev !== "string") continue;
          if (cleanKey.includes("\0") || ev.includes("\0")) continue;
          env.push({ name: cleanKey, value: ev });
        }
      }
      seenNames.add(keyLower);
      out.push({
        name,
        command: rawCfg.command.trim(),
        args,
        env,
      });
    }
  }
  return out;
};

const readBodyWithLimit = (
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: number }> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (
      res: { ok: true; text: string } | { ok: false; status: number },
    ): void => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        finish({ ok: false, status: 413 });
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") });
    });
    req.on("error", () => {
      finish({ ok: false, status: 400 });
    });
    req.on("close", () => {
      if (!req.complete) {
        finish({ ok: false, status: 400 });
      }
    });
  });

const sendJson = (
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void => {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store",
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
};

/**
 * 构造无状态 Streamable HTTP MCP 请求处理器（同时供真实 loopback HTTP server 与单元测试复用）。
 */
export const createFlowshipMcpRequestHandler = (
  opts: FlowshipMcpBridgeOptions & { authToken: string },
): {
  toolNames: ReadonlySet<string>;
  handleJsonRpcMessage: (
    msg: unknown,
    signal?: AbortSignal,
  ) => Promise<JsonRpcResponse | null>;
  httpHandler: (req: IncomingMessage, res: ServerResponse) => void;
  abortInFlight: () => void;
} => {
  const toolList: readonly FlowshipToolDef[] = opts.toolsOverride ?? [
    ...pickSystemTools(opts.systemToolNames),
    ...getComputerTools({ taskId: opts.taskId, readOnly: false }),
    ...getBrowserTools({ taskId: opts.taskId, readOnly: false }),
  ];

  const toolMap = new Map<string, FlowshipToolDef>();
  const mcpToolDefs: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }> = [];

  for (const t of toolList) {
    if (toolMap.has(t.name)) continue;
    toolMap.set(t.name, t);
    mcpToolDefs.push({
      name: t.name,
      description: t.description,
      inputSchema: typeBoxToJsonSchema(t.parameters),
    });
  }

  const toolNames = new Set(toolMap.keys());
  const toolCtx: FlowshipToolContext = {
    ...(opts.taskId ? { taskId: opts.taskId } : {}),
    ...(opts.waitScope ? { scope: opts.waitScope } : {}),
    backend: "antigravity",
  };

  const expectedAuthBuf = Buffer.from(`Bearer ${opts.authToken}`, "utf8");
  const isAuthorized = (authHeader: string | string[] | undefined): boolean => {
    const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    if (typeof raw !== "string") return false;
    const actual = Buffer.from(raw, "utf8");
    if (actual.length !== expectedAuthBuf.length) return false;
    return timingSafeEqual(actual, expectedAuthBuf);
  };

  const activeControllers = new Set<AbortController>();
  const abortInFlight = (): void => {
    for (const c of activeControllers) {
      c.abort();
    }
    activeControllers.clear();
  };

  const handleJsonRpcMessage = async (
    rawMsg: unknown,
    signal?: AbortSignal,
  ): Promise<JsonRpcResponse | null> => {
    if (!isPlainRecord(rawMsg)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const msg = rawMsg as JsonRpcRequest;
    // 严格区分 Notification（省略 id）与非法 id 类型
    if (msg.id === undefined) {
      return null;
    }
    const validId =
      typeof msg.id === "string" ||
      (typeof msg.id === "number" && Number.isFinite(msg.id)) ||
      msg.id === null;
    if (!validId) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request: invalid id" },
      };
    }
    const id: string | number | null = msg.id as string | number | null;
    const method = typeof msg.method === "string" ? msg.method : "";

    if (!method) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid Request: missing method" },
      };
    }

    if (method === "initialize") {
      const params = isPlainRecord(msg.params) ? msg.params : {};
      const rawClientVersion =
        typeof params.protocolVersion === "string" ? params.protocolVersion.trim() : "";
      const negotiatedVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.has(rawClientVersion)
        ? rawClientVersion
        : MCP_DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: FLOWSHIP_ACP_MCP_SERVER_NAME,
            version: "1.0.0",
          },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: mcpToolDefs },
      };
    }

    if (method === "tools/call") {
      const params = isPlainRecord(msg.params) ? msg.params : {};
      const rawToolName = typeof params.name === "string" ? params.name.trim() : "";
      const args = isPlainRecord(params.arguments) ? params.arguments : {};
      const resolvedName =
        (toolMap.has(rawToolName) ? rawToolName : undefined) ??
        stripFlowshipMcpToolPrefix(rawToolName, toolNames);
      const tool = resolvedName ? toolMap.get(resolvedName) : undefined;
      if (!tool) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${rawToolName}` },
        };
      }
      try {
        const callCtx: FlowshipToolContext = signal
          ? { ...toolCtx, signal }
          : toolCtx;
        const r = await invokeFlowshipTool(tool, args, opts.callerToken, callCtx);
        const content = r.content.map((block) =>
          block.type === "image"
            ? {
                type: "image" as const,
                data: block.data,
                mimeType: block.mimeType,
              }
            : { type: "text" as const, text: block.text },
        );
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content,
            ...(r.isError ? { isError: true } : {}),
          },
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[antigravity-mcp-bridge] 工具 ${tool.name} 执行抛错、已转成 isError 回包：`,
          errMsg,
        );
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `工具 ${tool.name} 执行失败：${errMsg}` }],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  };

  const httpHandler = (req: IncomingMessage, res: ServerResponse): void => {
    if (
      !isAllowedLoopbackHostHeader(req.headers.host) ||
      !isAllowedLoopbackOrigin(req.headers.origin)
    ) {
      sendJson(res, 403, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "Forbidden" },
      });
      return;
    }

    if (!isAuthorized(req.headers.authorization)) {
      sendJson(res, 401, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "Unauthorized" },
      });
      return;
    }

    if (req.method === "DELETE") {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        res.writeHead(204);
        res.end();
      }
      return;
    }

    if (req.method !== "POST") {
      sendJson(
        res,
        405,
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Method Not Allowed" },
        },
        { Allow: "POST, DELETE" },
      );
      return;
    }

    const contentLengthRaw = req.headers["content-length"];
    const contentLength = typeof contentLengthRaw === "string" ? Number(contentLengthRaw) : NaN;
    if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
      sendJson(
        res,
        413,
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Request body too large" },
        },
        { Connection: "close" },
      );
      return;
    }

    const controller = new AbortController();
    activeControllers.add(controller);
    const onResClose = (): void => {
      if (!res.writableEnded) {
        controller.abort();
      }
    };
    res.once("close", onResClose);

    void (async () => {
      try {
        const body = await readBodyWithLimit(req, MAX_REQUEST_BODY_BYTES);
        if (!body.ok) {
          sendJson(
            res,
            body.status,
            {
              jsonrpc: "2.0",
              id: null,
              error: {
                code: body.status === 413 ? -32600 : -32700,
                message:
                  body.status === 413 ? "Request body too large" : "Invalid body",
              },
            },
            body.status === 413 ? { Connection: "close" } : undefined,
          );
          if (body.status === 413) {
            res.once("finish", () => req.destroy());
          }
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(body.text);
        } catch {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          });
          return;
        }

        if (Array.isArray(parsed)) {
          if (parsed.length === 0) {
            sendJson(res, 400, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Empty batch" },
            });
            return;
          }
          if (parsed.length > MAX_BATCH_SIZE) {
            sendJson(res, 400, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Batch size exceeds limit" },
            });
            return;
          }
          const responses: JsonRpcResponse[] = [];
          for (const item of parsed) {
            if (controller.signal.aborted) break;
            const r = await handleJsonRpcMessage(item, controller.signal);
            if (r !== null) responses.push(r);
          }
          if (controller.signal.aborted) return;
          if (responses.length === 0) {
            if (!res.headersSent && !res.writableEnded && !res.destroyed) {
              res.writeHead(202);
              res.end();
            }
            return;
          }
          sendJson(res, 200, responses);
          return;
        }

        const response = await handleJsonRpcMessage(parsed, controller.signal);
        if (controller.signal.aborted) return;
        if (response === null) {
          if (!res.headersSent && !res.writableEnded && !res.destroyed) {
            res.writeHead(202);
            res.end();
          }
          return;
        }
        sendJson(res, 200, response);
      } catch (err) {
        console.warn("[antigravity-mcp-bridge] HTTP 请求处理异常：", err);
        sendJson(res, 500, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message: "Internal error" },
        });
      } finally {
        res.off("close", onResClose);
        activeControllers.delete(controller);
      }
    })();
  };

  return { toolNames, handleJsonRpcMessage, httpHandler, abortInFlight };
};

/**
 * 启动一个仅监听 `127.0.0.1:0` 的会话级 Streamable HTTP MCP 服务，
 * 返回给 `agy acp` 的 `AcpMcpHttpServer` 配置与幂等 `close()`。
 */
export const startFlowshipMcpBridge = async (
  opts: FlowshipMcpBridgeOptions,
): Promise<FlowshipMcpBridgeHandle> => {
  const authToken = randomBytes(32).toString("hex");
  const { toolNames, httpHandler, abortInFlight } = createFlowshipMcpRequestHandler({
    ...opts,
    authToken,
  });

  const server: Server = createServer(httpHandler);

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });

  server.unref();
  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr.port !== "number") {
    server.close();
    throw new Error("Flowship MCP bridge failed to bind loopback port");
  }

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    abortInFlight();
    closePromise = new Promise<void>((resolve) => {
      try {
        server.closeAllConnections?.();
      } catch {
        /* noop */
      }
      server.close(() => resolve());
    });
    return closePromise;
  };

  return {
    serverConfig: {
      type: "http",
      name: FLOWSHIP_ACP_MCP_SERVER_NAME,
      url: `http://127.0.0.1:${addr.port}/mcp`,
      headers: [{ name: "Authorization", value: `Bearer ${authToken}` }],
    },
    toolNames,
    close,
  };
};
