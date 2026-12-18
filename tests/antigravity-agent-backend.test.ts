import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import {
  buildAgyPromptArgs,
  buildAgyStreamArgs,
  createAntigravityAgent,
  extractAgyEffort,
  promptOnceAntigravity,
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

describe("antigravity-agent-backend arg builders", () => {
  it("extracts effort from model params", () => {
    expect(
      extractAgyEffort([{ id: "reasoning_effort", value: "high" }]),
    ).toBe("high");
    expect(
      extractAgyEffort([{ id: "effort", value: "low" }]),
    ).toBe("low");
    expect(extractAgyEffort(undefined)).toBeUndefined();
    expect(extractAgyEffort([])).toBeUndefined();
  });

  it("builds stream-json args with permission/sandbox, model, effort, and conversation", () => {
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

describe("antigravity-agent-backend streaming & lifecycle", () => {
  it("streams NDJSON events into SDKMessage and InteractionUpdate and binds agy: conversation id", async () => {
    let spawnedArgs: string[] = [];
    const child = new FakeChildProcess();

    const deps: AntigravityBackendDeps = {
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
      message?: { content?: Array<{ type: string; text?: string }> };
    }> = [];
    for await (const msg of run.stream()) {
      messages.push(
        msg as unknown as {
          type: string;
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
