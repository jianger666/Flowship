import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { SectionErrorBoundary } from "@/components/ui/section-error-boundary";
import {
  cancelAntigravityLogin,
  startAntigravityLogin,
} from "@/lib/server/antigravity-cli";
import { createAntigravityAgent } from "@/lib/server/antigravity-agent-backend";

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  autoCloseOnKill = true;

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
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
}

describe("Batch 37 fixes", () => {
  it("[P2-1] settles spawnLoginAttempt on close so late stderr triggers agy acp --login fallback", async () => {
    const spawnedCalls: string[][] = [];
    let attemptIndex = 0;

    const fakeSpawn = vi.fn((_cmd: string, args?: readonly string[]) => {
      spawnedCalls.push([...(args ?? [])]);
      const child = new FakeChildProcess();
      const idx = attemptIndex++;
      if (idx === 0) {
        // 模拟 exit 先于最后一块 stderr data 到达，最后才发 close
        queueMicrotask(() => {
          child.exitCode = 2;
          child.emit("exit", 2, null);
          setTimeout(() => {
            child.stderr.write('error: unknown command "login"\n');
            child.stderr.end();
            child.stdout.end();
            child.emit("close", 2, null);
          }, 15);
        });
      } else {
        // 第二次应自动回退到 `agy acp --login`，并输出可信授权链接
        queueMicrotask(() => {
          child.stdout.write(
            "Open https://accounts.google.com/o/oauth2/auth?client_id=test\n",
          );
        });
      }
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    try {
      const res = await startAntigravityLogin({
        binaryPath: "/usr/local/bin/agy",
        resolveBinaryFn: async () => "/usr/local/bin/agy",
        spawnFn: fakeSpawn,
      });
      expect(res.ok).toBe(true);
      expect(spawnedCalls).toEqual([["login"], ["acp", "--login"]]);
    } finally {
      await cancelAntigravityLogin();
    }
  });

  it("[P2-2] rejects hanging pendingRpcs when ensureSession replaces a staleChild", async () => {
    const proc1 = new FakeChildProcess();
    proc1.autoCloseOnKill = false;
    const proc2 = new FakeChildProcess();
    let spawnCount = 0;

    // 仅 proc2 响应 JSON-RPC；proc1 故意悬挂在 initialize 且 kill 后不立即 close
    let buf2 = "";
    proc2.stdin.on("data", (chunk: Buffer | string) => {
      buf2 += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const lines = buf2.split(/\r?\n/);
      buf2 = lines.pop() ?? "";
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        const msg = JSON.parse(t) as { id?: number; method?: string };
        if (msg.method === "initialize") {
          proc2.emitLine({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: 1 },
          });
        } else if (msg.method === "session/new") {
          proc2.emitLine({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "acp_fresh_2", configOptions: [] },
          });
        } else if (msg.method === "session/prompt") {
          proc2.emitLine({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "acp_fresh_2",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Recovered after staleChild" },
              },
            },
          });
          proc2.emitLine({
            jsonrpc: "2.0",
            id: msg.id,
            result: { stopReason: "end_turn" },
          });
        }
      }
    });

    const agent = await createAntigravityAgent(
      { kind: "antigravity" },
      {
        resolveBinary: vi.fn(async () => "/usr/local/bin/agy"),
        spawnProcess: vi.fn(() => {
          spawnCount += 1;
          return (spawnCount === 1 ? proc1 : proc2) as unknown as ChildProcess;
        }) as unknown as typeof spawn,
        cancelGraceMs: 20,
      },
    );

    const run1 = await agent.send("first stuck init", {});
    await new Promise((r) => setTimeout(r, 10));
    await run1.cancel();
    expect((await run1.wait()).status).toBe("cancelled");
    expect(proc1.killed).toBe(true);

    // 第二轮进入 ensureSession 时 proc1 仍在且未 close，应拒绝旧 pendingRpcs 并成功切到 proc2
    const run2 = await agent.send("second fresh turn", {});
    const res2 = await run2.wait();
    expect(res2.status).toBe("finished");
    expect(spawnCount).toBe(2);
    expect(agent.agentId).toBe("agy:acp_fresh_2");
    agent.close();
  });

  it("[P2-3] imports ./globals.css in src/app/global-error.tsx", () => {
    const filePath = path.resolve(process.cwd(), "src/app/global-error.tsx");
    const source = readFileSync(filePath, "utf8");
    expect(source).toMatch(/^\s*import\s+["']\.\/globals\.css["'];/m);
  });

  it("[P3-1] guards NaN in usePolling and resets SectionErrorBoundary when resetKey changes from undefined to a value", () => {
    const pollingSource = readFileSync(
      path.resolve(process.cwd(), "src/hooks/use-polling.ts"),
      "utf8",
    );
    expect(pollingSource).toContain("!Number.isFinite(intervalMs)");

    // 直接验证 SectionErrorBoundary.componentDidUpdate 对 undefined -> concrete id 的复位行为
    const boundary = new SectionErrorBoundary({
      children: null,
      resetKey: "task-123",
    });
    boundary.state = { hasError: true, message: "boom" };
    const setStateSpy = vi.spyOn(boundary, "setState").mockImplementation(() => {});
    boundary.componentDidUpdate({ children: null, resetKey: undefined });
    expect(setStateSpy).toHaveBeenCalledWith({ hasError: false, message: "" });
  });
});
