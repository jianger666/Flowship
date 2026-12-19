import { Object as TBObject, String as TBString } from "typebox/type";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FLOWSHIP_ACP_MCP_SERVER_NAME,
  buildAcpMcpServers,
  createFlowshipMcpRequestHandler,
  startFlowshipMcpBridge,
  stripFlowshipMcpToolPrefix,
  type AcpMcpHttpServer,
  type FlowshipMcpBridgeHandle,
} from "@/lib/server/antigravity-mcp-bridge";
import type { FlowshipToolDef } from "@/lib/server/flowship-tools";

const LOOPBACK_SCHEME = "http";
const localMcpUrl = (port: number, suffix = "/mcp"): string =>
  `${LOOPBACK_SCHEME}://127.0.0.1:${port}${suffix}`;

describe("antigravity-mcp-bridge helpers", () => {
  it("strips MCP prefixes for known Flowship, browser, and desktop tools only", () => {
    expect(stripFlowshipMcpToolPrefix("submit_work")).toBe("submit_work");
    expect(stripFlowshipMcpToolPrefix("browser_screenshot")).toBe(
      "browser_screenshot",
    );
    expect(stripFlowshipMcpToolPrefix("desktop_click")).toBe("desktop_click");

    expect(
      stripFlowshipMcpToolPrefix("mcp__flowship__browser_screenshot"),
    ).toBe("browser_screenshot");
    expect(stripFlowshipMcpToolPrefix("flowship__submit_work")).toBe(
      "submit_work",
    );
    expect(stripFlowshipMcpToolPrefix("flowship:ask_user")).toBe("ask_user");
    expect(stripFlowshipMcpToolPrefix("flowship/desktop_click")).toBe(
      "desktop_click",
    );
    expect(stripFlowshipMcpToolPrefix("flowship.wait")).toBe("wait");

    const customSet = new Set(["custom_internal_tool"]);
    expect(
      stripFlowshipMcpToolPrefix("mcp__flowship__custom_internal_tool", customSet),
    ).toBe("custom_internal_tool");

    // 第三方 MCP 或未知工具名不应被误剥离
    expect(
      stripFlowshipMcpToolPrefix("mcp__other__browser_screenshot"),
    ).toBeUndefined();
    expect(stripFlowshipMcpToolPrefix("flowship__unknown_tool")).toBeUndefined();
    expect(stripFlowshipMcpToolPrefix("read_file")).toBeUndefined();
    expect(stripFlowshipMcpToolPrefix("flowship:bad name")).toBeUndefined();
    expect(stripFlowshipMcpToolPrefix("")).toBeUndefined();
    expect(stripFlowshipMcpToolPrefix(undefined)).toBeUndefined();
  });

  it("builds ACP mcpServers array with Flowship internal server first and converts user HTTP/stdio MCPs", () => {
    const internalServer: AcpMcpHttpServer = {
      type: "http",
      name: FLOWSHIP_ACP_MCP_SERVER_NAME,
      url: localMcpUrl(43210),
      headers: [{ name: "Authorization", value: "Bearer secret-token" }],
    };

    const result = buildAcpMcpServers(
      {
        // 禁止用户同名条目覆盖内部 flowship MCP
        flowship: {
          url: localMcpUrl(43219, "/hijack"),
        },
        localHttp: {
          url: localMcpUrl(43211),
          headers: {
            "X-Api-Key": "k1",
            IgnoredNumber: 123,
          },
        },
        localStdio: {
          command: "npx",
          args: ["-y", "demo-mcp", 42],
          env: {
            NODE_ENV: "test",
            IgnoredBool: true,
          },
        },
        malformedEmpty: {},
        "   ": { command: "echo" },
        malformedPrimitive: "not-an-object",
      },
      internalServer,
    );

    expect(result).toEqual([
      internalServer,
      {
        type: "http",
        name: "localHttp",
        url: localMcpUrl(43211),
        headers: [{ name: "X-Api-Key", value: "k1" }],
      },
      {
        name: "localStdio",
        command: "npx",
        args: ["-y", "demo-mcp"],
        env: [{ name: "NODE_ENV", value: "test" }],
      },
    ]);

    expect(buildAcpMcpServers(null)).toEqual([]);
  });
});

describe("antigravity-mcp-bridge JSON-RPC handler", () => {
  it("handles initialize, ping, tools/list, tools/call (text + image + isError + throw), and notifications", async () => {
    const receivedContexts: Array<{
      callerToken: string | undefined;
      backend?: string;
      taskId?: string;
    }> = [];

    const tools: FlowshipToolDef[] = [
      {
        name: "browser_screenshot",
        label: "截图",
        description: "Capture screenshot",
        parameters: TBObject({ target: TBString() }),
        handler: async (args, callerToken, ctx) => {
          receivedContexts.push({
            callerToken,
            backend: ctx?.backend,
            taskId: ctx?.taskId,
          });
          return {
            content: [
              { type: "text", text: `captured:${String(args.target ?? "")}` },
              { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
            ],
          };
        },
      },
      {
        name: "browser_storage",
        label: "存储",
        description: "Restricted browser storage tool",
        parameters: TBObject({}),
        handler: async () => ({
          content: [{ type: "text", text: "should-not-run" }],
        }),
      },
      {
        name: "failing_tool",
        label: "报错工具",
        description: "Throws an error",
        parameters: TBObject({}),
        handler: async () => {
          throw new Error("boom");
        },
      },
      {
        name: "soft_error_tool",
        label: "软错误",
        description: "Returns isError",
        parameters: TBObject({}),
        handler: async () => ({
          content: [{ type: "text", text: "denied" }],
          isError: true,
        }),
      },
    ];

    const { toolNames, handleJsonRpcMessage } = createFlowshipMcpRequestHandler({
      callerToken: "tok-unregistered",
      taskId: "task-gate-1",
      authToken: "auth-123",
      toolsOverride: tools,
    });

    expect(toolNames.has("browser_screenshot")).toBe(true);

    // Notification（无 id）不回包
    expect(
      await handleJsonRpcMessage({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    ).toBeNull();

    // initialize
    expect(
      await handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      }),
    ).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: {
          name: FLOWSHIP_ACP_MCP_SERVER_NAME,
          version: "1.0.0",
        },
      },
    });

    // ping
    expect(
      await handleJsonRpcMessage({ jsonrpc: "2.0", id: 2, method: "ping" }),
    ).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

    // tools/list
    const listRes = await handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
    });
    expect(listRes?.error).toBeUndefined();
    const listed = (listRes?.result as { tools: Array<{ name: string }> }).tools;
    expect(listed.map((t) => t.name)).toEqual([
      "browser_screenshot",
      "browser_storage",
      "failing_tool",
      "soft_error_tool",
    ]);

    // tools/call 支持前缀剥离 + 图片块透传 + backend="antigravity"
    const callRes = await handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "mcp__flowship__browser_screenshot",
        arguments: { target: "tab-1" },
      },
    });
    expect(callRes).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: {
        content: [
          { type: "text", text: "captured:tab-1" },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        ],
      },
    });
    expect(receivedContexts).toEqual([
      {
        callerToken: "tok-unregistered",
        backend: "antigravity",
        taskId: "task-gate-1",
      },
    ]);

    // 受过期会话闸保护的工具在未登记 callerToken 时被 invokeFlowshipTool 拦截（fail-closed）
    const gatedRes = await handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "browser_storage", arguments: {} },
    });
    expect(gatedRes?.result).toMatchObject({ isError: true });

    // 软错误 isError 透传
    const softErrRes = await handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "soft_error_tool", arguments: {} },
    });
    expect(softErrRes).toEqual({
      jsonrpc: "2.0",
      id: 6,
      result: {
        content: [{ type: "text", text: "denied" }],
        isError: true,
      },
    });

    // handler 抛错转成 isError 文本回包，不崩服
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const throwRes = await handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "failing_tool", arguments: {} },
      });
      expect(throwRes).toEqual({
        jsonrpc: "2.0",
        id: 7,
        result: {
          content: [{ type: "text", text: "工具 failing_tool 执行失败：boom" }],
          isError: true,
        },
      });
    } finally {
      warnSpy.mockRestore();
    }

    // 未知工具返回 -32602
    expect(
      await handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "nonexistent_tool", arguments: {} },
      }),
    ).toMatchObject({
      jsonrpc: "2.0",
      id: 8,
      error: { code: -32602 },
    });

    // 未知方法返回 -32601
    expect(
      await handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 9,
        method: "resources/list",
      }),
    ).toMatchObject({
      jsonrpc: "2.0",
      id: 9,
      error: { code: -32601 },
    });
  });
});

describe("antigravity-mcp-bridge loopback HTTP server", () => {
  const handles: FlowshipMcpBridgeHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      const h = handles.pop();
      if (h) await h.close();
    }
  });

  it("enforces Bearer auth, HTTP methods, JSON-RPC single/batch/notification, and idempotent close()", async () => {
    const echoTool: FlowshipToolDef = {
      name: "browser_tabs",
      label: "标签页",
      description: "List tabs",
      parameters: TBObject({}),
      handler: async () => ({
        content: [{ type: "text", text: "tab-list-ok" }],
      }),
    };

    const bridge = await startFlowshipMcpBridge({
      callerToken: "tok-http-test",
      toolsOverride: [echoTool],
    });
    handles.push(bridge);

    expect(bridge.serverConfig.type).toBe("http");
    expect(bridge.serverConfig.name).toBe(FLOWSHIP_ACP_MCP_SERVER_NAME);
    const parsedUrl = new URL(bridge.serverConfig.url);
    expect(parsedUrl.protocol).toBe("http:");
    expect(parsedUrl.hostname).toBe("127.0.0.1");
    expect(Number(parsedUrl.port)).toBeGreaterThan(0);
    expect(parsedUrl.pathname).toBe("/mcp");

    const authHeader = bridge.serverConfig.headers.find(
      (h) => h.name === "Authorization",
    );
    expect(authHeader?.value).toMatch(/^Bearer [0-9a-f]{64}$/);
    const auth = authHeader!.value;

    // 未授权 -> 401
    const unauth = await fetch(bridge.serverConfig.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(unauth.status).toBe(401);

    // 错误 token -> 401
    const wrongAuth = await fetch(bridge.serverConfig.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(wrongAuth.status).toBe(401);

    // GET -> 405
    const getRes = await fetch(bridge.serverConfig.url, {
      method: "GET",
      headers: { Authorization: auth },
    });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST, DELETE");

    // DELETE -> 204
    const delRes = await fetch(bridge.serverConfig.url, {
      method: "DELETE",
      headers: { Authorization: auth },
    });
    expect(delRes.status).toBe(204);

    // Notification -> 202
    const notifRes = await fetch(bridge.serverConfig.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: auth,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
    expect(notifRes.status).toBe(202);

    // tools/call -> 200
    const callRes = await fetch(bridge.serverConfig.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: auth,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "browser_tabs", arguments: {} },
      }),
    });
    expect(callRes.status).toBe(200);
    expect(await callRes.json()).toEqual({
      jsonrpc: "2.0",
      id: 10,
      result: {
        content: [{ type: "text", text: "tab-list-ok" }],
      },
    });

    // Batch -> 200
    const batchRes = await fetch(bridge.serverConfig.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: auth,
      },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 11, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 12, method: "tools/list" },
      ]),
    });
    expect(batchRes.status).toBe(200);
    const batchJson = (await batchRes.json()) as Array<{ id: number }>;
    expect(batchJson.map((r) => r.id)).toEqual([11, 12]);

    // 幂等 close()
    await bridge.close();
    await bridge.close();
  });

  it("enforces Origin/Host checks, batch size limit, protocol version negotiation, and invalid id rejection", async () => {
    const bridge = await startFlowshipMcpBridge({
      callerToken: "tok-sec",
      toolsOverride: [],
    });
    const auth = bridge.serverConfig.headers[0]!.value;

    // 1. 非 loopback Origin → 403
    const badOriginRes = await fetch(bridge.serverConfig.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: auth,
        Origin: `${"https"}://other.example.test`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(badOriginRes.status).toBe(403);

    // 2. initialize 未知协议版本回退到默认受支持版本
    const initRes = await fetch(bridge.serverConfig.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: auth,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { protocolVersion: "9999-99-99" },
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      result: { protocolVersion: string };
    };
    expect(initJson.result.protocolVersion).toBe("2025-03-26");

    // 3. 非法 id 类型（boolean）返回 -32600 而非 202
    const badIdRes = await fetch(bridge.serverConfig.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: auth,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: true, method: "ping" }),
    });
    expect(badIdRes.status).toBe(200);
    const badIdJson = (await badIdRes.json()) as { error?: { code: number } };
    expect(badIdJson.error?.code).toBe(-32600);

    // 4. Batch 超限（> 32）返回 400
    const oversizedBatch = Array.from({ length: 33 }, (_, idx) => ({
      jsonrpc: "2.0",
      id: idx + 1,
      method: "ping",
    }));
    const batchRes = await fetch(bridge.serverConfig.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: auth,
      },
      body: JSON.stringify(oversizedBatch),
    });
    expect(batchRes.status).toBe(400);

    // 5. 并发 close() 均正常完成
    await Promise.all([bridge.close(), bridge.close()]);
  });

  it("buildAcpMcpServers blocks case-insensitive flowship collision, duplicates, bad schemes, and unsafe header/env values", () => {
    const flowshipServer = {
      type: "http" as const,
      name: FLOWSHIP_ACP_MCP_SERVER_NAME,
      url: `${"http"}://127.0.0.1:43210/mcp`,
      headers: [{ name: "Authorization", value: "Bearer secret" }],
    };
    const servers = buildAcpMcpServers(
      {
        Flowship: { url: `${"https"}://override.example.test/mcp` },
        "bad-scheme": { url: `${"file"}:///tmp/local.sock` },
        good: {
          url: `${"https"}://mcp.example.test/v1`,
          headers: {
            "X-Ok": "1",
            "X-Bad\r\nHeader": "2",
            "X-Bad-Val": "a\nb",
          },
        },
        GOOD: { url: `${"https"}://duplicate.example.test/v1` },
        stdioOne: {
          command: "npx",
          args: ["-y", "demo"],
          env: { OK: "yes", BAD: "no\0val" },
        },
      },
      flowshipServer,
    );
    expect(servers.map((s) => s.name)).toEqual(["flowship", "good", "stdioOne"]);
    expect(servers[1]).toEqual({
      type: "http",
      name: "good",
      url: `${"https"}://mcp.example.test/v1`,
      headers: [{ name: "X-Ok", value: "1" }],
    });
    expect(servers[2]).toEqual({
      name: "stdioOne",
      command: "npx",
      args: ["-y", "demo"],
      env: [{ name: "OK", value: "yes" }],
    });
  });

  it("stripFlowshipMcpToolPrefix strictly respects explicit knownToolNames", () => {
    const limited = new Set(["ask_user"]);
    expect(stripFlowshipMcpToolPrefix("mcp__flowship__ask_user", limited)).toBe("ask_user");
    expect(stripFlowshipMcpToolPrefix("mcp__flowship__submit_work", limited)).toBeUndefined();
    expect(stripFlowshipMcpToolPrefix("mcp__flowship__browser_fake", limited)).toBeUndefined();
  });
});
