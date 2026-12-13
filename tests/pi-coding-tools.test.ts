import { describe, expect, it, vi } from "vitest";

import {
  ASK_WAIT_SHELL_TIMEOUT_MS,
  LOOP_WAIT_SHELL_TIMEOUT_MS,
  buildCodingToolDefs,
  formatShellFailureText,
  prepareEditPathArgs,
  prepareGlobArgs,
  prepareReadArgs,
  prepareShellArgs,
  prepareWriteArgs,
  resolveShellTimeoutMs,
  resolveShellTimeoutMsForCommand,
} from "../src/lib/server/pi-coding-tools";
import { SubagentUsageError } from "../src/lib/subagent-spec";

describe("resolveShellTimeoutMs", () => {
  it("未传 / 非法值用默认 60 秒", () => {
    expect(resolveShellTimeoutMs(undefined)).toBe(60_000);
    expect(resolveShellTimeoutMs(null)).toBe(60_000);
    expect(resolveShellTimeoutMs(0)).toBe(60_000);
    expect(resolveShellTimeoutMs(-1)).toBe(60_000);
    expect(resolveShellTimeoutMs(Number.NaN)).toBe(60_000);
  });

  it("小于 1000 当秒（模型常传 15 / 30 / 60）", () => {
    expect(resolveShellTimeoutMs(15)).toBe(15_000);
    expect(resolveShellTimeoutMs(30)).toBe(30_000);
    expect(resolveShellTimeoutMs(60)).toBe(60_000);
  });

  it("大于等于 1000 当毫秒", () => {
    expect(resolveShellTimeoutMs(15_000)).toBe(15_000);
    expect(resolveShellTimeoutMs(60_000)).toBe(60_000);
  });

  it("夹到 1 秒 ~ 10 分钟，避免再出现 15ms 秒杀", () => {
    expect(resolveShellTimeoutMs(1)).toBe(1_000);
    expect(resolveShellTimeoutMs(2)).toBe(2_000);
    expect(resolveShellTimeoutMs(999)).toBe(10 * 60 * 1000);
    expect(resolveShellTimeoutMs(20 * 60 * 1000)).toBe(10 * 60 * 1000);
  });

  it("ask-wait curl 无视模型 120s，按 24h 挂", () => {
    const cmd =
      'curl -NsS --no-buffer "http://127.0.0.1:8676/api/tasks/t1/ask-wait?token=abc"';
    expect(resolveShellTimeoutMsForCommand(cmd, 120_000)).toBe(
      ASK_WAIT_SHELL_TIMEOUT_MS,
    );
    expect(resolveShellTimeoutMsForCommand("ls", 120_000)).toBe(120_000);
  });

  it("保活 curl（答完保持连接）也不能被默认 60s 杀掉：给到 11 分钟（盖住接口侧的 10 分钟单次上限）", () => {
    const cmd =
      'curl -NsS --no-buffer "http://127.0.0.1:8676/api/tasks/t1/loop-wait?token=abc"';
    expect(resolveShellTimeoutMsForCommand(cmd, undefined)).toBe(
      LOOP_WAIT_SHELL_TIMEOUT_MS,
    );
    expect(LOOP_WAIT_SHELL_TIMEOUT_MS).toBeGreaterThan(10 * 60 * 1000);
    // 模型自己写小超时也盖掉（它习惯写 120s）
    expect(resolveShellTimeoutMsForCommand(cmd, 120_000)).toBe(
      LOOP_WAIT_SHELL_TIMEOUT_MS,
    );
  });
});

describe("formatShellFailureText", () => {
  it("超时被杀时明确说可以出网，避免模型误判环境隔离", () => {
    expect(
      formatShellFailureText({ timeoutMs: 15_000, killed: true }),
    ).toContain("可以访问外网");
    expect(
      formatShellFailureText({
        timeoutMs: 15_000,
        killed: true,
        stdout: "partial",
      }),
    ).toMatch(/可以访问外网[\s\S]*partial/);
  });

  it("普通失败仍优先 stdout/stderr", () => {
    expect(
      formatShellFailureText({
        timeoutMs: 60_000,
        stdout: "oops",
        message: "Command failed",
      }),
    ).toBe("oops");
  });
});

describe("Cursor 参数别名 → pi 规范字段", () => {
  it("write：fileText → content，已有 content 不覆盖", () => {
    expect(prepareWriteArgs({ path: "/a.md", fileText: "hello" })).toEqual({
      path: "/a.md",
      content: "hello",
    });
    expect(
      prepareWriteArgs({ path: "/a.md", content: "keep", fileText: "ignore" }),
    ).toEqual({ path: "/a.md", content: "keep" });
  });

  it("write：target_file / file_path → path", () => {
    expect(prepareWriteArgs({ target_file: "/b.md", contents: "x" })).toEqual({
      path: "/b.md",
      content: "x",
    });
  });

  it("glob：globPattern / targetDirectory → pattern / path", () => {
    expect(
      prepareGlobArgs({ globPattern: "**/*.ts", targetDirectory: "src" }),
    ).toEqual({ pattern: "**/*.ts", path: "src" });
    expect(prepareGlobArgs({ pattern: "*.md" })).toEqual({ pattern: "*.md" });
  });

  it("shell：working_directory / cwd → workingDirectory", () => {
    expect(prepareShellArgs({ command: "ls", cwd: "/tmp" })).toEqual({
      command: "ls",
      workingDirectory: "/tmp",
    });
    expect(
      prepareShellArgs({ command: "ls", workingDirectory: "/keep", cwd: "/no" }),
    ).toEqual({ command: "ls", workingDirectory: "/keep" });
  });

  it("read / edit：只收路径别名，不动其余字段", () => {
    expect(prepareReadArgs({ file_path: "/x.ts", offset: 2 })).toEqual({
      path: "/x.ts",
      offset: 2,
    });
    expect(
      prepareEditPathArgs({
        target_file: "/y.ts",
        oldText: "a",
        newText: "b",
      }),
    ).toEqual({ path: "/y.ts", oldText: "a", newText: "b" });
  });
});

describe("task（pi 子代理）：resume 只有 Cursor 路径的 subagent 支持", () => {
  const taskTool = (runner: (...a: never[]) => Promise<string>) => {
    const def = buildCodingToolDefs(process.cwd(), runner as never).find(
      (d) => (d as { name?: unknown }).name === "task",
    );
    if (!def) throw new Error("缺少 task 工具");
    return def as unknown as {
      parameters: { properties?: Record<string, unknown> };
      execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{
        content: Array<{ text: string }>;
      }>;
    };
  };

  it("带 resume：抛 SubagentUsageError（pi 标成工具错误）、一句话说清楚，不静默当成新任务跑", async () => {
    const runner = vi.fn(async () => "不该被调用");
    const err = await taskTool(runner)
      .execute("t1", { prompt: "接着做", resume: "agent-1" })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(SubagentUsageError);
    expect((err as Error).message).toContain("不支持 resume");
    expect(runner).not.toHaveBeenCalled();
  });

  it("带 run_in_background=true：抛 SubagentUsageError、不静默同步跑（pi 的子任务没有后台）", async () => {
    const runner = vi.fn(async () => "不该被调用");
    for (const flag of [true, "true"]) {
      const err = await taskTool(runner)
        .execute("t1", { prompt: "后台干", run_in_background: flag })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(SubagentUsageError);
      expect((err as Error).message).toContain("不支持 run_in_background");
    }
    expect(runner).not.toHaveBeenCalled();
  });

  it("run_in_background=false / 没填照常同步跑", async () => {
    const runner = vi.fn(async () => "同步结果");
    for (const extra of [{}, { run_in_background: false }]) {
      const out = await taskTool(runner).execute("t1", { prompt: "干活", ...extra });
      expect(out.content[0].text).toBe("同步结果");
    }
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("不带 resume（含空串 / 纯空白）照常跑，交给 runner 的请求里没有 resume", async () => {
    const runner = vi.fn(async (req: { resume?: string }) => {
      void req;
      return "子任务结果";
    });
    for (const resume of [undefined, "", "   "]) {
      const out = await taskTool(runner as never).execute("t1", {
        prompt: "干活",
        ...(resume === undefined ? {} : { resume }),
      });
      expect(out.content[0].text).toBe("子任务结果");
    }
    expect(runner).toHaveBeenCalledTimes(3);
    for (const call of runner.mock.calls) expect(call[0].resume).toBeUndefined();
  });

  it("pi 的入参 schema 不含 resume（不向模型宣传做不到的能力）", () => {
    const props = taskTool(vi.fn(async () => "")).parameters.properties ?? {};
    expect(Object.keys(props)).not.toContain("resume");
  });
});
