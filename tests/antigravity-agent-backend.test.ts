import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import {
  AgyRunAdapter,
  buildAgyAcpArgs,
  buildAgyPromptArgs,
  buildAgyStreamArgs,
  createAntigravityAgent,
  extractAcpToolOutput,
  extractAgyEffort,
  normalizeAcpToolArgs,
  normalizeAcpToolName,
  promptOnceAntigravity,
  resolveAgyModelAndEffort,
  resumeAntigravityAgent,
  type AntigravityBackendDeps,
} from "@/lib/server/antigravity-agent-backend";

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  autoCloseOnKill = true;
  killSignals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignals.push(signal);
    if (this.autoCloseOnKill) {
      queueMicrotask(() => {
        this.exitCode = 143;
        this.stdout.end();
        this.stderr.end();
        this.emit("close", 143, typeof signal === "string" ? signal : "SIGTERM");
      });
    }
    return true;
  }

  emitLine(obj: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  finish(code = 0): void {
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, null);
  }
}

const makeSpawnMock = (
  handler: (cmd: string, args: readonly string[]) => FakeChildProcess,
): typeof spawn =>
  vi.fn((cmd: string, args?: readonly string[]) =>
    handler(cmd, args ?? []) as unknown as ChildProcess,
  ) as unknown as typeof spawn;

/** 监听 FakeChildProcess.stdin 的 JSON-RPC 2.0 行并分发给回调 */
const attachJsonRpcServer = (
  child: FakeChildProcess,
  onMsg: (msg: Record<string, unknown>) => void,
): void => {
  let buf = "";
  child.stdin.on("data", (chunk: Buffer | string) => {
    buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      onMsg(JSON.parse(t) as Record<string, unknown>);
    }
  });
};

describe("antigravity-agent-backend arg builders", () => {
  it("extracts effort from model params including Flowship thinking param and ignores default", () => {
    expect(
      extractAgyEffort([{ id: "reasoning_effort", value: "high" }]),
    ).toBe("high");
    expect(extractAgyEffort([{ id: "effort", value: "low" }])).toBe("low");
    expect(extractAgyEffort([{ id: "thinking", value: "xhigh" }])).toBe("xhigh");
    expect(extractAgyEffort([{ id: "thinking", value: "default" }])).toBeUndefined();
    expect(extractAgyEffort(undefined)).toBeUndefined();
    expect(extractAgyEffort([])).toBeUndefined();
  });

  it("resolves both folded model+thinking params and legacy suffixed model slugs", () => {
    expect(
      resolveAgyModelAndEffort({
        id: "gemini-4-neon",
        params: [{ id: "thinking", value: "high" }],
      }),
    ).toEqual({
      baseModelId: "gemini-4-neon",
      rawModelId: "gemini-4-neon",
      effort: "high",
    });

    expect(
      resolveAgyModelAndEffort({
        id: "gemini-4-neon-high",
      }),
    ).toEqual({
      baseModelId: "gemini-4-neon",
      rawModelId: "gemini-4-neon-high",
      effort: "high",
    });

    expect(
      resolveAgyModelAndEffort({
        id: "gemini-4-neon",
        params: [{ id: "thinking", value: "default" }],
      }),
    ).toEqual({
      baseModelId: "gemini-4-neon",
      rawModelId: "gemini-4-neon",
      effort: undefined,
    });
  });

  it("builds ACP and stream-json args with permission/sandbox, model, effort, and conversation", () => {
    expect(buildAgyAcpArgs()).toEqual(["acp", "--dangerously-skip-permissions"]);
    expect(buildAgyAcpArgs({ readOnly: true })).toEqual(["acp", "--sandbox"]);

    expect(
      buildAgyStreamArgs({
        model: { id: "gemini-2.5-pro", params: [{ id: "effort", value: "high" }] },
        conversationId: "conv-1",
      }),
    ).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--conversation",
      "conv-1",
      "--model",
      "gemini-2.5-pro",
      "--effort",
      "high",
      "--dangerously-skip-permissions",
    ]);

    expect(buildAgyStreamArgs({ readOnly: true })).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--sandbox",
    ]);
  });

  it("builds single-shot prompt args", () => {
    expect(
      buildAgyPromptArgs("hello", { id: "gemini-2.5-flash" }),
    ).toEqual([
      "-p",
      "hello",
      "--output-format",
      "json",
      "--model",
      "gemini-2.5-flash",
    ]);
  });
});

describe("antigravity-agent-backend ACP real-time thinking & config", () => {
  it("streams real-time agent_thought_chunk, tool calls, and agent_message_chunk over agy acp", async () => {
    let spawnedArgs: string[] = [];
    const child = new FakeChildProcess();
    const receivedMethods: Array<{ method?: string; params?: Record<string, unknown> }> = [];
    const permissionResponses: Array<Record<string, unknown>> = [];

    attachJsonRpcServer(child, (msg) => {
      if (msg.result && typeof msg.id === "number" && msg.id === 9001) {
        permissionResponses.push(msg.result as Record<string, unknown>);
        return;
      }
      const id = msg.id as number | undefined;
      const method = msg.method as string | undefined;
      const params = msg.params as Record<string, unknown> | undefined;
      receivedMethods.push({ method, params });

      if (method === "initialize") {
        child.emitLine({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
      } else if (method === "session/new") {
        child.emitLine({
          jsonrpc: "2.0",
          id,
          result: {
            sessionId: "acp_sess_42",
            configOptions: [
              {
                id: "model",
                category: "model",
                options: [{ value: "gemini-4-neon" }],
              },
              {
                id: "thought_level",
                category: "thought_level",
                options: [
                  { value: "low" },
                  { value: "medium" },
                  { value: "high" },
                  { value: "extra" },
                ],
              },
            ],
          },
        });
      } else if (method === "session/set_config_option") {
        child.emitLine({
          jsonrpc: "2.0",
          id,
          result: {
            configOptions: [
              {
                id: "thought_level",
                category: "thought_level",
                options: [
                  { value: "low" },
                  { value: "medium" },
                  { value: "high" },
                  { value: "extra" },
                ],
              },
            ],
          },
        });
      } else if (method === "session/prompt") {
        // 1. 实时思考流
        child.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_sess_42",
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Let me inspect the repository first." },
            },
          },
        });
        // 2. 工具调用 + 权限询问
        child.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_sess_42",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-acp-1",
              title: "read_file",
              status: "in_progress",
              rawInput: { path: "README.md" },
            },
          },
        });
        child.emitLine({
          jsonrpc: "2.0",
          id: 9001,
          method: "session/request_permission",
          params: {
            sessionId: "acp_sess_42",
            options: [
              { optionId: "opt-allow", kind: "allow_once", name: "Allow" },
              { optionId: "opt-deny", kind: "reject_once", name: "Deny" },
            ],
          },
        });
        child.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_sess_42",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-acp-1",
              status: "completed",
              rawOutput: "# Flowship",
            },
          },
        });
        // 3. 正文流
        child.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_sess_42",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Done analyzing!" },
            },
          },
        });
        // 4. 回合结束
        child.emitLine({
          jsonrpc: "2.0",
          id,
          result: { stopReason: "end_turn" },
        });
      }
    });

    const deps: AntigravityBackendDeps = {
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
      spawnProcess: makeSpawnMock((_cmd, args) => {
        spawnedArgs = [...args];
        return child;
      }),
    };

    const resolvedIds: string[] = [];
    const agent = await createAntigravityAgent(
      {
        kind: "antigravity",
        model: {
          id: "gemini-4-neon",
          params: [{ id: "thinking", value: "xhigh" }],
        },
        onAgentIdResolved: (id) => resolvedIds.push(id),
      },
      deps,
    );

    const deltas: Array<{ type: string; text?: string }> = [];
    const run = await agent.send("Analyze README.md", {
      onDelta: ({ update }) =>
        deltas.push(update as unknown as { type: string; text?: string }),
    });

    const messages: Array<{
      type: string;
      text?: string;
      status?: string;
      message?: { content?: Array<{ type: string; text?: string }> };
    }> = [];
    for await (const msg of run.stream()) {
      messages.push(
        msg as unknown as {
          type: string;
          text?: string;
          status?: string;
          message?: { content?: Array<{ type: string; text?: string }> };
        },
      );
    }

    const res = await run.wait();
    expect(res.status).toBe("finished");
    expect(spawnedArgs).toEqual(["acp", "--dangerously-skip-permissions"]);
    expect(agent.agentId).toBe("agy:acp_sess_42");
    expect(resolvedIds).toEqual(["agy:acp_sess_42"]);

    // 验证 model 与 thought_level（xhigh → extra 别名匹配）分离设置
    expect(
      receivedMethods.some(
        (m) =>
          m.method === "session/set_config_option" &&
          m.params?.configId === "model" &&
          m.params?.value === "gemini-4-neon",
      ),
    ).toBe(true);
    expect(
      receivedMethods.some(
        (m) =>
          m.method === "session/set_config_option" &&
          m.params?.configId === "thought_level" &&
          m.params?.value === "extra",
      ),
    ).toBe(true);

    // 验证实时思考流与正文流
    expect(messages).toContainEqual({
      type: "thinking",
      text: "Let me inspect the repository first.",
    });
    expect(deltas).toContainEqual({
      type: "thinking-delta",
      text: "Let me inspect the repository first.",
    });
    expect(
      messages.some(
        (m) =>
          m.type === "assistant" &&
          m.message?.content?.some((c) => c.text === "Done analyzing!"),
      ),
    ).toBe(true);
    expect(messages.some((m) => m.type === "tool_call" && m.status === "completed")).toBe(
      true,
    );

    // 验证权限请求自动选择 allow_once
    expect(permissionResponses).toEqual([
      { outcome: { outcome: "selected", optionId: "opt-allow" } },
    ]);

    agent.close();
  });

  it("resumes ACP session, suppresses session/load replay, and sends session/cancel on cancel()", async () => {
    const child = new FakeChildProcess();
    const notifications: Array<{ method?: string; params?: Record<string, unknown> }> = [];
    let promptRpcId: number | undefined;

    attachJsonRpcServer(child, (msg) => {
      const id = msg.id as number | undefined;
      const method = msg.method as string | undefined;
      const params = msg.params as Record<string, unknown> | undefined;
      if (id === undefined) {
        notifications.push({ method, params });
        if (method === "session/cancel" && promptRpcId !== undefined) {
          child.emitLine({
            jsonrpc: "2.0",
            id: promptRpcId,
            result: { stopReason: "cancelled" },
          });
        }
        return;
      }

      if (method === "initialize") {
        child.emitLine({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
      } else if (method === "session/resume") {
        // 模拟不支持 session/resume，回落到 session/load
        child.emitLine({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Method not found" },
        });
      } else if (method === "session/load") {
        // 回放的历史消息不应污染新回合
        child.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "conv_saved_99",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "OLD_REPLAY_IGNORED" },
            },
          },
        });
        child.emitLine({
          jsonrpc: "2.0",
          id,
          result: { sessionId: "conv_saved_99", configOptions: [] },
        });
      } else if (method === "session/set_config_option") {
        child.emitLine({ jsonrpc: "2.0", id, result: { configOptions: [] } });
      } else if (method === "session/prompt") {
        promptRpcId = id;
        child.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "conv_saved_99",
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Thinking before cancel..." },
            },
          },
        });
      }
    });

    const deps: AntigravityBackendDeps = {
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
      spawnProcess: makeSpawnMock(() => child),
      cancelGraceMs: 50,
    };

    const agent = await resumeAntigravityAgent(
      "agy:conv_saved_99",
      {
        kind: "antigravity",
        model: { id: "gemini-4-neon-high" },
      },
      deps,
    );

    const deltas: Array<{ type: string; text?: string }> = [];
    const run = await agent.send("Continue task", {
      onDelta: ({ update }) =>
        deltas.push(update as unknown as { type: string; text?: string }),
    });

    // 等收到首条思考增量后取消
    const iter = run.stream()[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.value).toEqual({
      type: "thinking",
      text: "Thinking before cancel...",
    });

    await run.cancel();
    const res = await run.wait();
    expect(res.status).toBe("cancelled");
    expect(
      notifications.some(
        (n) =>
          n.method === "session/cancel" &&
          n.params?.sessionId === "conv_saved_99",
      ),
    ).toBe(true);
    expect(deltas.some((d) => d.text === "OLD_REPLAY_IGNORED")).toBe(false);
    agent.close();
  });

  it("normalizes ACP read/execute/edit/search tool names, args, and unwraps { output } payloads", async () => {
    expect(
      normalizeAcpToolName({
        kind: "read",
        title: "File src/lib/server/antigravity-agent-backend.ts",
      }),
    ).toBe("read");
    expect(
      normalizeAcpToolArgs("read", {
        kind: "read",
        title: "File src/lib/server/antigravity-agent-backend.ts",
      }),
    ).toEqual({ path: "src/lib/server/antigravity-agent-backend.ts" });

    expect(
      normalizeAcpToolName({
        kind: "execute",
        title: 'rg -n -i "antigravity" src --max-count 10',
      }),
    ).toBe("shell");
    expect(
      normalizeAcpToolArgs("shell", {
        kind: "execute",
        title: 'rg -n -i "antigravity" src --max-count 10',
      }),
    ).toEqual({ command: 'rg -n -i "antigravity" src --max-count 10' });

    expect(
      normalizeAcpToolName({
        kind: "edit",
        title: "Edit src/app.ts",
        locations: [{ path: "src/app.ts", line: 12 }],
      }),
    ).toBe("edit");
    expect(
      normalizeAcpToolArgs("edit", {
        kind: "edit",
        locations: [{ path: "src/app.ts", line: 12 }],
      }),
    ).toEqual({ path: "src/app.ts" });

    expect(
      normalizeAcpToolName({
        kind: "search",
        title: "Grep thinking_delta",
      }),
    ).toBe("grep");
    expect(
      normalizeAcpToolArgs("grep", {
        kind: "search",
        title: "Grep thinking_delta",
        locations: [{ path: "src/lib/server" }],
      }),
    ).toEqual({ path: "src/lib/server", pattern: "thinking_delta" });

    expect(
      extractAcpToolOutput({
        rawOutput: { output: "Command exited with code 0.\n\nCommand output: ok" },
      }),
    ).toBe("Command exited with code 0.\n\nCommand output: ok");
    expect(
      extractAcpToolOutput({
        rawOutput: { stdout: "line1", stderr: "warn1" },
      }),
    ).toBe("line1\nwarn1");

    // 端到端验证：ACP 流里发出真实 agy 形状的 read + execute 工具事件
    const child = new FakeChildProcess();
    attachJsonRpcServer(child, (msg) => {
      const id = msg.id as number | undefined;
      const method = msg.method as string | undefined;
      if (method === "initialize") {
        child.emitLine({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
      } else if (method === "session/new") {
        child.emitLine({
          jsonrpc: "2.0",
          id,
          result: { sessionId: "acp_tool_norm_1", configOptions: [] },
        });
      } else if (method === "session/prompt") {
        child.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_tool_norm_1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-read",
              kind: "read",
              title: "File src/lib/server/chat-runner.ts",
              status: "in_progress",
            },
          },
        });
        child.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_tool_norm_1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-read",
              status: "completed",
              rawOutput: { output: "Showing lines 1-180 of 5141" },
            },
          },
        });
        child.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_tool_norm_1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-exec",
              kind: "execute",
              title: "git status --short",
              status: "in_progress",
            },
          },
        });
        child.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_tool_norm_1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-exec",
              status: "completed",
              rawOutput: { output: "Command exited with code 0.\n\nM src/app.ts" },
            },
          },
        });
        child.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_tool_norm_1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Checked." },
            },
          },
        });
        child.emitLine({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }
    });

    const agent = await createAntigravityAgent(
      { kind: "antigravity" },
      {
        resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
        spawnProcess: makeSpawnMock(() => child),
      },
    );
    const run = await agent.send("Check", {});
    const toolMessages: Array<{
      type: string;
      call_id?: string;
      name?: string;
      args?: unknown;
      status?: string;
      result?: unknown;
    }> = [];
    for await (const msg of run.stream()) {
      const m = msg as unknown as {
        type: string;
        call_id?: string;
        name?: string;
        args?: unknown;
        status?: string;
        result?: unknown;
      };
      if (m.type === "tool_call") toolMessages.push(m);
    }
    expect((await run.wait()).status).toBe("finished");

    expect(toolMessages).toContainEqual({
      type: "tool_call",
      call_id: "tc-read",
      name: "read",
      args: { path: "src/lib/server/chat-runner.ts" },
      status: "completed",
      result: "Showing lines 1-180 of 5141",
    });
    expect(toolMessages).toContainEqual({
      type: "tool_call",
      call_id: "tc-exec",
      name: "shell",
      args: { command: "git status --short" },
      status: "completed",
      result: "Command exited with code 0.\n\nM src/app.ts",
    });
    agent.close();
  });
});

describe("antigravity-agent-backend stream-json fallback & lifecycle", () => {
  it("streams NDJSON events (including thinking_delta) into SDKMessage and InteractionUpdate", async () => {
    let spawnedArgs: string[] = [];
    const child = new FakeChildProcess();

    const deps: AntigravityBackendDeps = {
      transport: "stream-json",
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
      spawnProcess: makeSpawnMock((_cmd, args) => {
        spawnedArgs = [...args];
        queueMicrotask(() => {
          child.emitLine({
            event: "init",
            conversation_id: "conv_999",
          });
          child.emitLine({
            event: "step_update",
            step_update: {
              step_type: "thinking",
              text_delta: "Step-by-step reasoning",
            },
          });
          child.emitLine({
            event: "step_update",
            step_update: {
              step_type: "tool",
              step_index: 1,
              state: "ACTIVE",
              tool_name: "read_file",
              tool_info: {
                call_id: "tc-1",
                name: "read_file",
                parameters: { path: "README.md" },
              },
            },
          });
          child.emitLine({
            event: "step_update",
            step_update: {
              step_type: "tool",
              step_index: 1,
              state: "DONE",
              tool_name: "read_file",
              tool_info: {
                call_id: "tc-1",
                name: "read_file",
                output: "# Flowship",
              },
            },
          });
          child.emitLine({
            event: "step_update",
            step_update: {
              step_type: "agent_response",
              text_delta: "Hello from Antigravity!",
            },
          });
          child.emitLine({
            event: "result",
            result: {
              status: "SUCCESS",
              conversation_id: "conv_999",
              response: "Hello from Antigravity!",
            },
          });
          child.finish(0);
        });
        return child;
      }),
    };

    const resolvedIds: string[] = [];
    const agent = await createAntigravityAgent(
      {
        kind: "antigravity",
        model: { id: "gemini-2.5-pro" },
        onAgentIdResolved: (id) => resolvedIds.push(id),
      },
      deps,
    );
    expect(agent.agentId.startsWith("agy:pending-")).toBe(true);
    expect(resolvedIds).toEqual([]);

    const updates: Array<{ type: string; text?: string }> = [];
    const steps: Array<{ type: string }> = [];
    const run = await agent.send("Explain README.md", {
      onDelta: ({ update }) =>
        updates.push(update as unknown as { type: string; text?: string }),
      onStep: ({ step }) => steps.push(step as unknown as { type: string }),
    });

    const messages: Array<{
      type: string;
      text?: string;
      message?: { content?: Array<{ type: string; text?: string }> };
    }> = [];
    for await (const msg of run.stream()) {
      messages.push(
        msg as unknown as {
          type: string;
          text?: string;
          message?: { content?: Array<{ type: string; text?: string }> };
        },
      );
    }

    const res = await run.wait();
    expect(res.status).toBe("finished");
    expect(agent.agentId).toBe("agy:conv_999");
    expect(resolvedIds).toEqual(["agy:conv_999"]);
    expect(spawnedArgs).toContain("--model");
    expect(spawnedArgs).toContain("gemini-2.5-pro");
    expect(messages).toContainEqual({
      type: "thinking",
      text: "Step-by-step reasoning",
    });
    expect(messages.some((m) => m.type === "tool_call")).toBe(true);
    expect(
      messages.some(
        (m) =>
          m.type === "assistant" &&
          m.message?.content?.some((c) => c.text === "Hello from Antigravity!"),
      ),
    ).toBe(true);
    expect(
      updates.some(
        (u) => u.type === "text-delta" && u.text === "Hello from Antigravity!",
      ),
    ).toBe(true);
    expect(updates.some((u) => u.type === "tool-call-started")).toBe(true);
    expect(updates.some((u) => u.type === "tool-call-completed")).toBe(true);
    expect(steps.some((s) => s.type === "tool")).toBe(true);
  });

  it("rejects concurrent send() while a run is active and settles active run as cancelled on close()", async () => {
    const child = new FakeChildProcess();
    const deps: AntigravityBackendDeps = {
      transport: "stream-json",
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
      spawnProcess: makeSpawnMock(() => child),
      cancelGraceMs: 20,
    };

    const agent = await createAntigravityAgent({ kind: "antigravity" }, deps);
    const firstRun = await agent.send("first turn", {});

    await expect(agent.send("overlapping turn", {})).rejects.toThrow(
      /仍在运行/,
    );

    agent.close();
    const res = await firstRun.wait();
    expect(res.status).toBe("cancelled");
  });

  it("rejects resume on invalid or pending session ids with E_SESSION_MISSING", async () => {
    const deps: AntigravityBackendDeps = {
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
    };

    await expect(
      resumeAntigravityAgent("pi:not-agy", { kind: "antigravity" }, deps),
    ).rejects.toMatchObject({ code: "E_SESSION_MISSING" });

    await expect(
      resumeAntigravityAgent("agy:pending-1234", { kind: "antigravity" }, deps),
    ).rejects.toMatchObject({ code: "E_SESSION_MISSING" });
  });

  it("passes --conversation when resuming a valid agy: session and supports cancel()", async () => {
    let spawnedArgs: string[] = [];
    const child = new FakeChildProcess();

    const deps: AntigravityBackendDeps = {
      transport: "stream-json",
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
      spawnProcess: makeSpawnMock((_cmd, args) => {
        spawnedArgs = [...args];
        return child;
      }),
      cancelGraceMs: 20,
    };

    const agent = await resumeAntigravityAgent(
      "agy:conv_saved_42",
      { kind: "antigravity" },
      deps,
    );
    expect(agent.agentId).toBe("agy:conv_saved_42");

    const run = await agent.send("Continue", {});
    expect(spawnedArgs).toContain("--conversation");
    expect(spawnedArgs).toContain("conv_saved_42");

    await run.cancel();
    const res = await run.wait();
    expect(res.status).toBe("cancelled");
    expect(child.killSignals).toContain("SIGTERM");
  });

  it("executes single-shot promptOnceAntigravity and parses JSON output", async () => {
    const deps: AntigravityBackendDeps = {
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
      execFileAsync: vi.fn(async () => ({
        stdout: JSON.stringify({
          conversation_id: "conv_once",
          status: "SUCCESS",
          response: "Short summary",
        }),
        stderr: "",
      })),
    };

    const res = await promptOnceAntigravity(
      "Summarize this",
      { kind: "antigravity", model: { id: "gemini-2.5-flash" } },
      deps,
    );
    expect(res.result).toBe("Short summary");
  });

  it("emits text-delta when CLI only returns result.response without streaming text_delta", async () => {
    const child = new FakeChildProcess();
    const deps: AntigravityBackendDeps = {
      transport: "stream-json",
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
      spawnProcess: makeSpawnMock(() => {
        queueMicrotask(() => {
          child.emitLine({
            event: "result",
            result: {
              status: "SUCCESS",
              conversation_id: "conv_fallback",
              response: "Final-only answer",
            },
          });
          child.finish(0);
        });
        return child;
      }),
    };

    const agent = await createAntigravityAgent({ kind: "antigravity" }, deps);
    const deltas: Array<{ type: string; text?: string }> = [];
    const run = await agent.send("Hi", {
      onDelta: ({ update }) =>
        deltas.push(update as unknown as { type: string; text?: string }),
    });
    const res = await run.wait();
    expect(res.status).toBe("finished");
    expect(deltas).toContainEqual({
      type: "text-delta",
      text: "Final-only answer",
    });
  });

  it("ignores delayed stdout/error/close events from a superseded child process", async () => {
    const proc1 = new FakeChildProcess();
    proc1.autoCloseOnKill = false;
    const proc2 = new FakeChildProcess();
    let spawnCount = 0;

    const deps: AntigravityBackendDeps = {
      transport: "stream-json",
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
      spawnProcess: makeSpawnMock(() => {
        spawnCount += 1;
        return spawnCount === 1 ? proc1 : proc2;
      }),
      cancelGraceMs: 15,
    };

    const agent = await createAntigravityAgent({ kind: "antigravity" }, deps);
    const run1 = await agent.send("turn 1", {});
    await run1.cancel();
    expect((await run1.wait()).status).toBe("cancelled");

    const deltas: Array<{ type: string; text?: string }> = [];
    const run2 = await agent.send("turn 2", {
      onDelta: ({ update }) =>
        deltas.push(update as unknown as { type: string; text?: string }),
    });
    expect(spawnCount).toBe(2);

    proc1.emitLine({
      event: "step_update",
      step_update: { step_type: "agent_response", text_delta: "STALE" },
    });
    proc1.emit("error", new Error("stale proc1 error"));
    proc1.finish(1);

    proc2.emitLine({
      event: "step_update",
      step_update: { step_type: "agent_response", text_delta: "FRESH" },
    });
    proc2.emitLine({
      event: "result",
      result: { status: "SUCCESS", conversation_id: "conv_2" },
    });
    proc2.finish(0);

    const res2 = await run2.wait();
    expect(res2.status).toBe("finished");
    expect(agent.agentId).toBe("agy:conv_2");
    expect(deltas).toEqual([{ type: "text-delta", text: "FRESH" }]);
  });

  it("sends SIGKILL after timeout when child ignores SIGTERM", async () => {
    vi.useFakeTimers();
    try {
      const proc = new FakeChildProcess();
      proc.autoCloseOnKill = false;
      const deps: AntigravityBackendDeps = {
        transport: "stream-json",
        resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
        spawnProcess: makeSpawnMock(() => proc),
        cancelGraceMs: 15,
      };

      const agent = await createAntigravityAgent({ kind: "antigravity" }, deps);
      const run = await agent.send("stuck turn", {});
      const cancelPromise = run.cancel();
      await vi.advanceTimersByTimeAsync(20);
      await cancelPromise;
      expect(proc.killSignals).toEqual(["SIGTERM"]);

      await vi.advanceTimersByTimeAsync(3_100);
      expect(proc.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("antigravity-agent-backend Flowship MCP bridge & user MCP parity", () => {
  const localMcpUrl = (port: number): string =>
    `${"http"}://127.0.0.1:${port}/mcp`;

  it("starts Flowship MCP bridge when callerToken is provided, merges user mcpServers into session/new, and closes bridge on agent.close()", async () => {
    const child = new FakeChildProcess();
    let sessionNewParams: Record<string, unknown> | undefined;

    attachJsonRpcServer(child, (msg) => {
      const id = msg.id as number | undefined;
      const method = msg.method as string | undefined;
      if (method === "initialize") {
        child.emitLine({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
      } else if (method === "session/new") {
        sessionNewParams = msg.params as Record<string, unknown>;
        child.emitLine({
          jsonrpc: "2.0",
          id,
          result: { sessionId: "acp_mcp_1", configOptions: [] },
        });
      } else if (method === "session/prompt") {
        child.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_mcp_1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "MCP wired." },
            },
          },
        });
        child.emitLine({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }
    });

    const closeBridge = vi.fn(async () => {});
    const startMcpBridge = vi.fn(async () => ({
      serverConfig: {
        type: "http" as const,
        name: "flowship",
        url: localMcpUrl(43210),
        headers: [{ name: "Authorization", value: "Bearer fake-token" }],
      },
      toolNames: new Set(["browser_screenshot", "submit_work"]),
      close: closeBridge,
    }));

    const agent = await createAntigravityAgent(
      {
        kind: "antigravity",
        callerToken: "caller-tok-1",
        taskId: "task-1",
        systemToolNames: ["submit_work"],
        mcpServers: {
          userStdio: { command: "node", args: ["server.js"], env: { A: "1" } },
          userHttp: {
            url: localMcpUrl(43211),
            headers: { "X-Token": "abc" },
          },
        },
      },
      {
        resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
        spawnProcess: makeSpawnMock(() => child),
        startMcpBridge,
      },
    );

    const run = await agent.send("Open Flowship browser", {});
    expect((await run.wait()).status).toBe("finished");

    expect(startMcpBridge).toHaveBeenCalledTimes(1);
    expect(startMcpBridge).toHaveBeenCalledWith(
      expect.objectContaining({
        callerToken: "caller-tok-1",
        taskId: "task-1",
        systemToolNames: ["submit_work"],
      }),
    );
    expect(sessionNewParams?.mcpServers).toEqual([
      {
        type: "http",
        name: "flowship",
        url: localMcpUrl(43210),
        headers: [{ name: "Authorization", value: "Bearer fake-token" }],
      },
      {
        name: "userStdio",
        command: "node",
        args: ["server.js"],
        env: [{ name: "A", value: "1" }],
      },
      {
        type: "http",
        name: "userHttp",
        url: localMcpUrl(43211),
        headers: [{ name: "X-Token", value: "abc" }],
      },
    ]);

    agent.close();
    expect(closeBridge).toHaveBeenCalledTimes(1);
  });

  it("passes merged mcpServers into session/resume and fallback session/load on resumeAntigravityAgent", async () => {
    const child = new FakeChildProcess();
    let resumeMcpServers: unknown;
    let loadMcpServers: unknown;

    attachJsonRpcServer(child, (msg) => {
      const id = msg.id as number | undefined;
      const method = msg.method as string | undefined;
      const params = msg.params as Record<string, unknown> | undefined;
      if (method === "initialize") {
        child.emitLine({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
      } else if (method === "session/resume") {
        resumeMcpServers = params?.mcpServers;
        child.emitLine({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Method not found" },
        });
      } else if (method === "session/load") {
        loadMcpServers = params?.mcpServers;
        child.emitLine({
          jsonrpc: "2.0",
          id,
          result: { sessionId: "acp_resume_mcp", configOptions: [] },
        });
      } else if (method === "session/prompt") {
        child.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp_resume_mcp",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Resumed with MCP." },
            },
          },
        });
        child.emitLine({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }
    });

    const startMcpBridge = vi.fn(async () => ({
      serverConfig: {
        type: "http" as const,
        name: "flowship",
        url: localMcpUrl(43212),
        headers: [{ name: "Authorization", value: "Bearer resume-tok" }],
      },
      toolNames: new Set(["browser_navigate"]),
      close: vi.fn(async () => {}),
    }));

    const agent = await resumeAntigravityAgent(
      "agy:acp_resume_mcp",
      {
        kind: "antigravity",
        callerToken: "caller-tok-resume",
        mcpServers: {
          extra: { command: "npx", args: ["-y", "extra-mcp"] },
        },
      },
      {
        resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
        spawnProcess: makeSpawnMock(() => child),
        startMcpBridge,
      },
    );

    const run = await agent.send("Continue", {});
    expect((await run.wait()).status).toBe("finished");

    const expected = [
      {
        type: "http",
        name: "flowship",
        url: localMcpUrl(43212),
        headers: [{ name: "Authorization", value: "Bearer resume-tok" }],
      },
      {
        name: "extra",
        command: "npx",
        args: ["-y", "extra-mcp"],
        env: [],
      },
    ];
    expect(resumeMcpServers).toEqual(expected);
    expect(loadMcpServers).toEqual(expected);
    agent.close();
  });

  it("does not start Flowship MCP bridge when readOnly is true or callerToken is absent", async () => {
    const runCase = async (input: { readOnly?: boolean; callerToken?: string }) => {
      const child = new FakeChildProcess();
      let seenMcpServers: unknown;
      attachJsonRpcServer(child, (msg) => {
        const id = msg.id as number | undefined;
        const method = msg.method as string | undefined;
        if (method === "initialize") {
          child.emitLine({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
        } else if (method === "session/new") {
          seenMcpServers = (msg.params as Record<string, unknown>)?.mcpServers;
          child.emitLine({
            jsonrpc: "2.0",
            id,
            result: { sessionId: "acp_ro_1", configOptions: [] },
          });
        } else if (method === "session/set_config_option") {
          child.emitLine({ jsonrpc: "2.0", id, result: { configOptions: [] } });
        } else if (method === "session/prompt") {
          child.emitLine({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "acp_ro_1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "ok" },
              },
            },
          });
          child.emitLine({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        }
      });

      const startMcpBridge = vi.fn(async () => ({
        serverConfig: {
          type: "http" as const,
          name: "flowship",
          url: localMcpUrl(43213),
          headers: [],
        },
        toolNames: new Set<string>(),
        close: vi.fn(async () => {}),
      }));

      const agent = await createAntigravityAgent(
        {
          kind: "antigravity",
          readOnly: input.readOnly,
          callerToken: input.callerToken,
        },
        {
          resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
          spawnProcess: makeSpawnMock(() => child),
          startMcpBridge,
        },
      );
      const run = await agent.send("hi", {});
      expect((await run.wait()).status).toBe("finished");
      agent.close();
      expect(startMcpBridge).not.toHaveBeenCalled();
      expect(seenMcpServers).toEqual([]);
    };

    await runCase({ readOnly: true, callerToken: "tok-ro" });
    await runCase({ readOnly: false, callerToken: undefined });
  });

  it("strips MCP prefixes for Flowship tools in normalizeAcpToolName", () => {
    expect(
      normalizeAcpToolName({ name: "mcp__flowship__browser_screenshot" }),
    ).toBe("browser_screenshot");
    expect(
      normalizeAcpToolName({ title: "flowship__submit_work" }),
    ).toBe("submit_work");
    expect(
      normalizeAcpToolName({ name: "flowship:ask_user" }),
    ).toBe("ask_user");
    expect(
      normalizeAcpToolName({ title: "flowship/desktop_click" }),
    ).toBe("desktop_click");
    // 已有精确工具名时，不被后续 update 的泛化 kind 覆盖
    expect(
      normalizeAcpToolName({ kind: "execute", title: "running" }, "submit_work"),
    ).toBe("submit_work");
    expect(
      normalizeAcpToolName({ kind: "read" }, "browser_navigate"),
    ).toBe("browser_navigate");
  });

  it("marks MCP isError and cancelled tool updates as error and pairs missing toolCallId cleanly", async () => {
    const deltas: unknown[] = [];
    const run = new AgyRunAdapter({
      onCancel: () => {},
      onDelta: ({ update }) => deltas.push(update),
    });

    // 无 toolCallId 的 start + update 应配对成同一个 callId，且 isError: true 标为 error
    run.onAcpUpdate({
      sessionUpdate: "tool_call",
      name: "mcp__flowship__browser_click",
      rawInput: { selector: "#btn" },
      status: "in_progress",
    });
    run.onAcpUpdate({
      sessionUpdate: "tool_call_update",
      kind: "execute",
      status: "completed",
      rawOutput: { isError: true, content: [{ type: "text", text: "element not found" }] },
    });

    // cancelled 工具调用不能伪装成 completed
    run.onAcpUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-cancel",
      name: "mcp__flowship__wait",
      status: "cancelled",
    });

    run.onAcpPromptComplete({ stopReason: "end_turn" });

    const msgs: Array<{ type: string; call_id?: string; name?: string; status?: string; result?: unknown }> = [];
    for await (const m of run.stream()) {
      msgs.push(m as unknown as { type: string; call_id?: string; name?: string; status?: string; result?: unknown });
    }
    const clickEvents = msgs.filter((m) => m.name === "browser_click");
    expect(clickEvents).toHaveLength(2);
    expect(clickEvents[0]!.call_id).toBe(clickEvents[1]!.call_id);
    expect(clickEvents[0]!.status).toBe("running");
    expect(clickEvents[1]!.status).toBe("error");

    const cancelEvents = msgs.filter((m) => m.call_id === "tc-cancel");
    expect(cancelEvents).toHaveLength(2);
    expect(cancelEvents[1]!.status).toBe("error");
    expect(cancelEvents[1]!.result).toBe("已取消");
    expect(
      deltas.some(
        (d) =>
          (d as { type?: string; callId?: string }).type === "tool-call-started" &&
          (d as { callId?: string }).callId === "tc-cancel",
      ),
    ).toBe(true);
  });
});
