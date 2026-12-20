import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import {
  AgyRunAdapter,
  createAntigravityAgent,
  type AntigravityBackendDeps,
} from "@/lib/server/antigravity-agent-backend";
import { createCancelEscape } from "@/lib/server/run-wait";
import {
  createTask,
  deleteTask,
  setTaskModel,
  setTaskProvider,
  TaskFieldUpdateError,
} from "@/lib/server/task-fs";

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

describe("audit-v1.11.5 batch 3", () => {
  it("#23: ACP fallback to stream-json invokes onNotice when callerToken is set", async () => {
    const notices: string[] = [];
    let callCount = 0;
    const deps: AntigravityBackendDeps = {
      resolveBinary: async () => "/usr/local/bin/agy",
      spawnProcess: makeSpawnMock((_cmd, args) => {
        callCount += 1;
        const child = new FakeChildProcess();
        if (callCount === 1 && args[0] === "acp") {
          queueMicrotask(() => {
            child.stderr.write("error: unexpected argument 'acp'\n");
            child.finish(2);
          });
        } else {
          child.stdin.on("data", () => {
            child.emitLine({
              event: "step_update",
              step_update: {
                step_type: "agent_response",
                text_delta: "fallback ok",
              },
            });
            child.emitLine({ event: "result", result: { status: "SUCCESS" } });
            child.finish(0);
          });
        }
        return child;
      }),
    };

    const agent = await createAntigravityAgent(
      {
        kind: "antigravity",
        callerToken: "tok-chat",
        systemToolNames: ["ask_user"],
        onNotice: (msg) => notices.push(msg),
      },
      deps,
    );
    const run = await agent.send("hi", {});
    for await (const msg of run.stream()) {
      expect(msg).toBeDefined();
    }
    const res = await run.wait();
    expect(res).toEqual({ status: "finished" });
    expect(notices.some((n) => n.includes("降级到 stream-json"))).toBe(true);
    agent.close();
  });

  it("#24: ACP model switch failure throws error instead of silently running default model", async () => {
    const deps: AntigravityBackendDeps = {
      resolveBinary: async () => "/usr/local/bin/agy",
      spawnProcess: makeSpawnMock(() => {
        const child = new FakeChildProcess();
        attachJsonRpcServer(child, (msg) => {
          if (msg.method === "initialize") {
            child.emitLine({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "session/new") {
            child.emitLine({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                sessionId: "sid-24",
                configOptions: [
                  {
                    id: "model",
                    category: "model",
                    currentValue: "gemini-default",
                    options: [{ value: "gemini-default" }, { value: "gemini-pro" }],
                  },
                ],
              },
            });
          } else if (msg.method === "session/set_config_option") {
            child.emitLine({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32000, message: "model quota exceeded" },
            });
          }
        });
        return child;
      }),
    };

    const agent = await createAntigravityAgent(
      {
        kind: "antigravity",
        model: { id: "gemini-pro" },
      },
      deps,
    );
    const run = await agent.send("hello", {});
    const res = await run.wait();
    expect(res.status).toBe("error");
    expect(res.result).toContain("切换模型");
    expect(res.result).toContain("model quota exceeded");
    agent.close();
  });

  it("#24: ACP thought_level failure falls back to default and invokes onNotice", async () => {
    const notices: string[] = [];
    const deps: AntigravityBackendDeps = {
      resolveBinary: async () => "/usr/local/bin/agy",
      spawnProcess: makeSpawnMock(() => {
        const child = new FakeChildProcess();
        attachJsonRpcServer(child, (msg) => {
          if (msg.method === "initialize") {
            child.emitLine({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "session/new") {
            child.emitLine({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: "sid-24-thought", configOptions: [] },
            });
          } else if (msg.method === "session/set_config_option") {
            const params = msg.params as { configId?: string };
            if (params.configId === "thought_level") {
              child.emitLine({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: "unsupported level" },
              });
            } else {
              child.emitLine({ jsonrpc: "2.0", id: msg.id, result: {} });
            }
          } else if (msg.method === "session/prompt") {
            child.emitLine({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sid-24-thought",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "ok" },
                },
              },
            });
            child.emitLine({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" },
            });
          }
        });
        return child;
      }),
    };

    const agent = await createAntigravityAgent(
      {
        kind: "antigravity",
        model: { id: "gemini-pro", params: [{ id: "thinking", value: "xhigh" }] },
        onNotice: (msg) => notices.push(msg),
      },
      deps,
    );
    const run = await agent.send("hello", {});
    const res = await run.wait();
    expect(res).toEqual({ status: "finished" });
    expect(notices.some((n) => n.includes("思考档"))).toBe(true);
    agent.close();
  });

  it("#25: setTaskModel rejects with 409 when expectedProvider mismatches current provider", async () => {
    const task = await createTask({
      title: "provider race test",
      mode: "chat",
      repoPaths: [],
      provider: "cursor",
      model: { id: "claude-4.5-sonnet" },
    });
    try {
      await setTaskProvider(task.id, "antigravity", { id: "gemini-2.5-pro" });
      await expect(
        setTaskModel(task.id, { id: "gpt-5" }, "cursor"),
      ).rejects.toMatchObject({
        name: "TaskFieldUpdateError",
        httpStatus: 409,
      });
      // Confirm new provider's model was not overwritten
      const updated = await setTaskModel(
        task.id,
        { id: "gemini-2.5-flash" },
        "antigravity",
      );
      expect(updated?.model?.id).toBe("gemini-2.5-flash");
      expect(TaskFieldUpdateError).toBeDefined();
    } finally {
      await deleteTask(task.id);
    }
  });

  it("#29: ACP stdout decodes multi-byte UTF-8 characters split across buffer chunks cleanly", async () => {
    const received: string[] = [];
    const deps: AntigravityBackendDeps = {
      resolveBinary: async () => "/usr/local/bin/agy",
      spawnProcess: makeSpawnMock(() => {
        const child = new FakeChildProcess();
        attachJsonRpcServer(child, (msg) => {
          if (msg.method === "initialize") {
            child.emitLine({ jsonrpc: "2.0", id: msg.id, result: {} });
          } else if (msg.method === "session/new") {
            child.emitLine({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: "sid-utf8" },
            });
          } else if (msg.method === "session/prompt") {
            const payload = Buffer.from(
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "sid-utf8",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "你好世界🚀测试" },
                  },
                },
              })}\n`,
              "utf8",
            );
            // Split right inside a multi-byte UTF-8 sequence (the Chinese / emoji bytes)
            const splitAt = payload.indexOf(Buffer.from("你", "utf8")) + 1;
            child.stdout.write(payload.subarray(0, splitAt));
            child.stdout.write(payload.subarray(splitAt));
            child.emitLine({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" },
            });
          }
        });
        return child;
      }),
    };

    const agent = await createAntigravityAgent({ kind: "antigravity" }, deps);
    const run = await agent.send("utf8", {
      onDelta: ({ update }) => {
        if (update.type === "text-delta") received.push(update.text);
      },
    });
    const res = await run.wait();
    expect(res.status).toBe("finished");
    expect(received.join("")).toBe("你好世界🚀测试");
    expect(received.join("")).not.toContain("\uFFFD");
    agent.close();
  });

  it("#30: ACP premature exit with code 0 after partial output settles as error, not finished", async () => {
    const adapter = new AgyRunAdapter({
      onCancel: () => {},
      requireExplicitTerminal: true,
    });
    adapter.onAcpUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "partial..." },
    });
    adapter.onProcessExit(0, "");
    const res = await adapter.wait();
    expect(res.status).toBe("error");
    expect(res.result).toContain("意外退出");
  });

  it("#30: stream-json exit with code 0 while tools are still open settles as error", async () => {
    const adapter = new AgyRunAdapter({
      onCancel: () => {},
      requireExplicitTerminal: false,
    });
    adapter.onAgyEvent({
      event: "step_update",
      step_update: {
        step_type: "tool",
        state: "ACTIVE",
        tool_info: { call_id: "t-open", name: "bash", parameters: { command: "ls" } },
      },
    });
    adapter.onProcessExit(0, "");
    const res = await adapter.wait();
    expect(res.status).toBe("error");
    expect(res.result).toContain("工具调用未完成");
  });

  it("#31: ACP handshake RPC timeout kills hung child and settles run as error", async () => {
    let spawnedChild: FakeChildProcess | null = null;
    const deps: AntigravityBackendDeps = {
      resolveBinary: async () => "/usr/local/bin/agy",
      handshakeTimeoutMs: 40,
      spawnProcess: makeSpawnMock(() => {
        const child = new FakeChildProcess();
        spawnedChild = child;
        // Never reply to initialize
        return child;
      }),
    };

    const agent = await createAntigravityAgent({ kind: "antigravity" }, deps);
    const run = await agent.send("hello", {});
    const res = await run.wait();
    expect(res.status).toBe("error");
    expect(res.result).toContain("initialize 超时");
    expect((spawnedChild as FakeChildProcess | null)?.killed).toBe(true);
    agent.close();
  });

  it("#32: CancelEscape.stream breaks out of a hung async iterable after cancel grace", async () => {
    const escape = createCancelEscape(30);
    const hungIterable: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        let idx = 0;
        return {
          next() {
            if (idx === 0) {
              idx += 1;
              return Promise.resolve({ value: "first", done: false });
            }
            // Hang forever on second item
            return new Promise(() => {});
          },
        };
      },
    };

    const items: string[] = [];
    for await (const item of escape.stream(hungIterable)) {
      items.push(item);
      escape.arm();
    }
    expect(items).toEqual(["first"]);
    expect(escape.escaped).toBe(true);

    const result = await escape.wait({
      id: "run-hung",
      wait: () => new Promise(() => {}),
    });
    expect(result).toEqual({ id: "run-hung", status: "cancelled" });
    escape.dispose();
  });

  it("#33: AgyRunAdapter stream releases consumed messages and compacts buffer", async () => {
    const adapter = new AgyRunAdapter({ onCancel: () => {} });
    for (let i = 0; i < 300; i += 1) {
      adapter.onAcpUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `chunk-${i}` },
      });
    }
    adapter.onAcpPromptComplete({ stopReason: "end_turn" });

    let count = 0;
    for await (const msg of adapter.stream()) {
      expect(msg).toBeDefined();
      count += 1;
    }
    expect(count).toBe(300);
    // Internal buffer should be cleared after stream finishes
    const internalBuf = (adapter as unknown as { buffer: unknown[] }).buffer;
    expect(internalBuf.length).toBe(0);
  });
});
