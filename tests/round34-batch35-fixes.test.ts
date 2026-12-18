import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";

import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AgyRunAdapter,
  createAntigravityAgent,
  resumeAntigravityAgent,
  type AntigravityBackendDeps,
} from "@/lib/server/antigravity-agent-backend";

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 42424;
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
        this.emit("exit", 143, typeof signal === "string" ? signal : "SIGTERM");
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
    this.emit("exit", code, null);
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

describe("Round 34 / Batch 35 · Antigravity CLI 专项审计回归", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    const g = globalThis as unknown as {
      __agyCliLogin?: unknown;
      __agyCliLoginChild?: unknown;
    };
    g.__agyCliLogin = null;
    g.__agyCliLoginChild = null;
  });

  it("[P1-1] proc.stdin EPIPE error does not throw uncaught on ACP or stream-json, and async write errors reject RPC cleanly", async () => {
    // 1. ACP mode: stdin error listener + write callback error
    const acpChild = new FakeChildProcess();
    const origWrite = acpChild.stdin.write.bind(acpChild.stdin);
    let writeCount = 0;
    acpChild.stdin.write = ((
      chunk: unknown,
      encodingOrCb?: unknown,
      cb?: unknown,
    ) => {
      writeCount += 1;
      const callback =
        typeof encodingOrCb === "function"
          ? (encodingOrCb as (err?: Error | null) => void)
          : typeof cb === "function"
            ? (cb as (err?: Error | null) => void)
            : undefined;
      if (writeCount === 1) {
        const epipe = Object.assign(new Error("write EPIPE"), {
          code: "EPIPE",
        });
        queueMicrotask(() => {
          acpChild.stdin.emit("error", epipe);
          callback?.(epipe);
        });
        return false;
      }
      return origWrite(chunk as string);
    }) as typeof acpChild.stdin.write;

    const acpDeps: AntigravityBackendDeps = {
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
      spawnProcess: makeSpawnMock(() => acpChild),
    };
    const acpAgent = await createAntigravityAgent(
      { kind: "antigravity" },
      acpDeps,
    );
    const acpRun = await acpAgent.send("hello", {});
    const acpRes = await acpRun.wait();
    expect(acpRes.status).toBe("error");
    expect(acpRes.result).toMatch(/EPIPE/);
    expect(acpChild.stdin.listenerCount("error")).toBeGreaterThan(0);

    // 2. stream-json mode: stdin error listener prevents unhandled EventEmitter error
    const streamChild = new FakeChildProcess();
    const streamDeps: AntigravityBackendDeps = {
      transport: "stream-json",
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
      spawnProcess: makeSpawnMock(() => streamChild),
    };
    const streamAgent = await createAntigravityAgent(
      { kind: "antigravity" },
      streamDeps,
    );
    const streamRun = await streamAgent.send("hello stream", {});
    expect(streamChild.stdin.listenerCount("error")).toBeGreaterThan(0);
    expect(() => {
      streamChild.stdin.emit(
        "error",
        Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
      );
    }).not.toThrow();
    streamChild.finish(1);
    const streamRes = await streamRun.wait();
    expect(streamRes.status).toBe("error");
  });

  it("[P2-1a] AgyRunAdapter.cancel() is idempotent and does not invoke onCancel twice", async () => {
    const onCancel = vi.fn();
    const run = new AgyRunAdapter({ onCancel, cancelGraceMs: 50 });

    await run.cancel();
    await run.cancel();
    await run.cancel();

    expect(onCancel).toHaveBeenCalledTimes(1);
    const res = await run.wait();
    expect(res.status).toBe("cancelled");
  });

  it("[P2-1b] cancelling during ACP initialize handshake kills the handshake child, and next send cleans up stale unready child", async () => {
    const child1 = new FakeChildProcess();
    child1.autoCloseOnKill = false;
    const child2 = new FakeChildProcess();

    attachJsonRpcServer(child2, (msg) => {
      const id = msg.id as number | undefined;
      const method = msg.method as string | undefined;
      if (method === "initialize") {
        child2.emitLine({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
      } else if (method === "session/new") {
        child2.emitLine({
          jsonrpc: "2.0",
          id,
          result: { sessionId: "sess_fresh", configOptions: [] },
        });
      } else if (method === "session/prompt") {
        child2.emitLine({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess_fresh",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Second turn ok" },
            },
          },
        });
        child2.emitLine({
          jsonrpc: "2.0",
          id,
          result: { stopReason: "end_turn" },
        });
      }
    });

    let spawnCount = 0;
    const deps: AntigravityBackendDeps = {
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
      spawnProcess: makeSpawnMock(() => {
        spawnCount += 1;
        return spawnCount === 1 ? child1 : child2;
      }),
      cancelGraceMs: 30,
    };

    const agent = await createAntigravityAgent({ kind: "antigravity" }, deps);
    // child1 never answers initialize -> hangs in handshake
    const run1 = await agent.send("first turn", {});
    await new Promise((r) => setTimeout(r, 10));

    await run1.cancel();
    const res1 = await run1.wait();
    expect(res1.status).toBe("cancelled");
    expect(child1.killSignals).toContain("SIGTERM");

    // Next turn spawns child2 cleanly and succeeds
    const run2 = await agent.send("second turn", {});
    const res2 = await run2.wait();
    expect(res2.status).toBe("finished");
    expect(spawnCount).toBe(2);
    agent.close();
  });

  it("[P2-1c] cancelling outer run after ACP falls back to stream-json propagates cancel to fallbackRun and allows next send", async () => {
    const acpChild = new FakeChildProcess();
    const fallbackChild1 = new FakeChildProcess();
    const fallbackChild2 = new FakeChildProcess();
    let spawnCount = 0;

    const deps: AntigravityBackendDeps = {
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
      spawnProcess: makeSpawnMock((_cmd, args) => {
        spawnCount += 1;
        if (spawnCount === 1) {
          expect(args[0]).toBe("acp");
          queueMicrotask(() => {
            acpChild.stderr.write('Error: unexpected argument "acp"\n');
            acpChild.finish(2);
          });
          return acpChild;
        }
        if (spawnCount === 2) {
          return fallbackChild1;
        }
        queueMicrotask(() => {
          fallbackChild2.emitLine({
            event: "step_update",
            step_update: {
              step_type: "agent_response",
              text_delta: "Recovered on next turn",
            },
          });
          fallbackChild2.emitLine({
            event: "result",
            result: { status: "SUCCESS", conversation_id: "conv_fb_2" },
          });
          fallbackChild2.finish(0);
        });
        return fallbackChild2;
      }),
      cancelGraceMs: 40,
    };

    const agent = await createAntigravityAgent({ kind: "antigravity" }, deps);
    const run1 = await agent.send("fallback turn 1", {});

    // 等待降级到 stream-json 并拉起 fallbackChild1
    await new Promise((r) => setTimeout(r, 25));
    expect(spawnCount).toBe(2);

    await run1.cancel();
    const res1 = await run1.wait();
    expect(res1.status).toBe("cancelled");
    expect(fallbackChild1.killSignals).toContain("SIGTERM");

    // 下一轮 send 不会被残留 activeRun 阻塞
    const run2 = await agent.send("fallback turn 2", {});
    const res2 = await run2.wait();
    expect(res2.status).toBe("finished");
    expect(agent.agentId).toBe("agy:conv_fb_2");
    agent.close();
  });

  it("[P2-2] ACP session/load returning -32002 after session/resume -32601 surfaces E_SESSION_MISSING", async () => {
    const child = new FakeChildProcess();
    attachJsonRpcServer(child, (msg) => {
      const id = msg.id as number | undefined;
      const method = msg.method as string | undefined;
      if (method === "initialize") {
        child.emitLine({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
      } else if (method === "session/resume") {
        child.emitLine({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Method not found" },
        });
      } else if (method === "session/load") {
        child.emitLine({
          jsonrpc: "2.0",
          id,
          error: { code: -32002, message: "Session not found" },
        });
      }
    });

    const deps: AntigravityBackendDeps = {
      resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
      spawnProcess: makeSpawnMock(() => child),
    };

    const agent = await resumeAntigravityAgent(
      "agy:missing_sess_99",
      { kind: "antigravity" },
      deps,
    );
    const run = await agent.send("continue", {});
    const res = await run.wait();
    expect(res.status).toBe("error");
    expect(res.result).toContain("E_SESSION_MISSING");
    agent.close();
  });

  it("[P2-3 & P2-4] startAntigravityLogin prevents TOCTOU race, settles on childless cancel, and buffers split OAuth URLs across chunks", async () => {
    vi.resetModules();

    const spawnedChildren: FakeChildProcess[] = [];
    const openCalls: Array<{ cmd: string; args: string[] }> = [];
    let statDelayMs = 20;

    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      return {
        ...actual,
        promises: {
          ...actual.promises,
          stat: vi.fn(async () => {
            if (statDelayMs > 0) {
              await new Promise((r) => setTimeout(r, statDelayMs));
            }
            return { isFile: () => true };
          }),
          access: vi.fn(async () => undefined),
        },
      };
    });

    vi.doMock("node:child_process", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:child_process")>();
      return {
        ...actual,
        spawn: vi.fn((cmd: string, args: readonly string[] = []) => {
          if (cmd === "/mock/agy") {
            const c = new FakeChildProcess();
            spawnedChildren.push(c);
            return c as unknown as ChildProcess;
          }
          openCalls.push({ cmd, args: [...args] });
          const opener = new FakeChildProcess();
          return opener as unknown as ChildProcess;
        }),
      };
    });

    const cli = await import("@/lib/server/antigravity-cli");

    // 1. [P2-3] 并发调用两次 startAntigravityLogin，第二次被同步占位拦截
    const p1 = cli.startAntigravityLogin({ binaryPath: "/mock/agy" });
    const p2 = cli.startAntigravityLogin({ binaryPath: "/mock/agy" });
    const r2 = await p2;
    expect(r2).toEqual({ ok: false, error: "登录流程已在进行中" });

    // 等待 p1 spawn 登录子进程后，模拟长 Google OAuth URL 跨两个 stdout chunk 到达（[P2-4]）
    await new Promise((r) => setTimeout(r, 40));
    expect(spawnedChildren).toHaveLength(1);
    const loginChild = spawnedChildren[0];

    const oauthOrigin = ["https:", "", "accounts.google.com"].join("/");
    const expectedUrl = `${oauthOrigin}/o/oauth2/v2/auth?client_id=12345&scope=openid+email&state=xyz987&code_challenge=abc654`;
    const part1 = `Open this URL in your browser: ${oauthOrigin}/o/oauth2/v2/auth?client_id=12345`;
    const part2 = `&scope=openid+email&state=xyz987&code_challenge=abc654\n`;

    loginChild.stdout.write(part1);
    // 尚未遇到换行符，不应提前截断打开
    expect(cli.getAntigravityLoginState()?.authUrl).toBeUndefined();
    expect(openCalls).toHaveLength(0);

    loginChild.stdout.write(part2);
    const r1 = await p1;
    expect(r1).toEqual({ ok: true });
    expect(cli.getAntigravityLoginState()?.authUrl).toBe(expectedUrl);
    expect(openCalls).toHaveLength(1);
    expect(openCalls[0].args).toContain(expectedUrl);

    // 清理本次登录
    await cli.cancelAntigravityLogin();
    expect(cli.getAntigravityLoginState()?.running).toBe(false);

    // 2. [P2-3] 在 resolveAgyBinary 异步窗口（尚未有 child）期间调用 cancelAntigravityLogin，应正确收尾不卡死
    statDelayMs = 40;
    const p3 = cli.startAntigravityLogin({ binaryPath: "/mock/agy" });
    expect(cli.getAntigravityLoginState()?.running).toBe(true);
    const cancelRes = await cli.cancelAntigravityLogin();
    expect(cancelRes.cancelled).toBe(true);
    expect(cli.getAntigravityLoginState()?.running).toBe(false);
    const r3 = await p3;
    expect(r3.ok).toBe(false);

    vi.doUnmock("node:fs");
    vi.doUnmock("node:child_process");
  });

  it("[P3-1] /api/system/antigravity-cli and /api/models POST reject null and array JSON bodies with 400", async () => {
    const { POST: postAgy } = await import(
      "@/app/api/system/antigravity-cli/route"
    );
    const { POST: postModels } = await import("@/app/api/models/route");
    const localOrigin = ["http:", "", "localhost"].join("/");

    for (const rawBody of ["null", "[]", '"hello"', "123"]) {
      const agyRes = await postAgy(
        new NextRequest(`${localOrigin}/api/system/antigravity-cli`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: rawBody,
        }),
      );
      expect(agyRes.status).toBe(400);

      const modelsRes = await postModels(
        new NextRequest(`${localOrigin}/api/models`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: rawBody,
        }),
      );
      expect(modelsRes.status).toBe(400);
    }
  });
});
