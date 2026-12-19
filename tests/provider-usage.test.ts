import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  formatResetCountdown,
  supportsProviderUsage,
  translateUsageBucketLabel,
  translateUsageGroupLabel,
} from "@/lib/provider-usage";
import {
  getAntigravityUsage,
  invalidateAntigravityStatusCache,
  parseAgyUsageOutput,
} from "@/lib/server/antigravity-cli";
import { ANTIGRAVITY_PROVIDER_ID, CURSOR_PROVIDER_ID } from "@/lib/types";

describe("provider-usage helpers", () => {
  it("enables usage popover only for providers that support quota query", () => {
    expect(supportsProviderUsage(ANTIGRAVITY_PROVIDER_ID)).toBe(true);
    expect(supportsProviderUsage(CURSOR_PROVIDER_ID)).toBe(false);
    expect(supportsProviderUsage("custom:my-llm")).toBe(false);
  });

  it("translates standard group and bucket labels to Chinese", () => {
    expect(translateUsageGroupLabel("Gemini Models")).toBe("Gemini 模型");
    expect(translateUsageGroupLabel("Claude and GPT models")).toBe("其它模型");
    expect(translateUsageGroupLabel("Custom Pool")).toBe("Custom Pool");

    expect(translateUsageBucketLabel("Weekly limit")).toBe("每周限额");
    expect(translateUsageBucketLabel("5h limit")).toBe("5 小时限额");
    expect(translateUsageBucketLabel("Daily limit")).toBe("每日限额");
  });

  it("formats reset countdown in Chinese from resetTime or resetInSeconds", () => {
    const now = Date.parse("2026-12-18T12:00:00Z");
    expect(
      formatResetCountdown(
        { resetTime: "2026-12-22T09:00:00Z" },
        now,
        now,
      ),
    ).toBe("3 天 21 小时后重置");

    expect(
      formatResetCountdown(
        { resetInSeconds: 3 * 3600 + 57 * 60 + 20 },
        now,
        now,
      ),
    ).toBe("3 小时 57 分钟后重置");

    expect(
      formatResetCountdown(
        { resetInSeconds: 30 },
        now,
        now,
      ),
    ).toBe("即将重置");
  });
});

describe("antigravity usage parsing & execution", () => {
  it("parses official agy usage --json (.command.data.groups[].buckets[]) payload", () => {
    const now = Date.parse("2026-12-18T12:00:00Z");
    const raw = JSON.stringify({
      command: {
        data: {
          groups: [
            {
              id: "gemini",
              description: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly limit",
                  remaining_fraction: 0.67,
                  reset_time: "2026-12-22T09:00:00Z",
                },
                {
                  id: "gemini-5h",
                  name: "5h limit",
                  remaining_fraction: 0.99,
                  reset_time: "2026-12-18T15:57:00Z",
                },
              ],
            },
            {
              id: "claude-gpt",
              description: "Claude and GPT models",
              buckets: [
                {
                  id: "cg-weekly",
                  name: "Weekly limit",
                  remaining_fraction: 1,
                  reset_in_seconds: 6 * 86400 + 23 * 3600,
                },
              ],
            },
          ],
        },
      },
    });

    const snap = parseAgyUsageOutput(raw, now);
    expect(snap.provider).toBe(ANTIGRAVITY_PROVIDER_ID);
    expect(snap.groups).toHaveLength(2);
    expect(snap.groups[0].label).toBe("Gemini 模型");
    expect(snap.groups[0].buckets[0]).toMatchObject({
      label: "每周限额",
      remainingPercent: 67,
    });
    expect(snap.groups[0].buckets[1]).toMatchObject({
      label: "5 小时限额",
      remainingPercent: 99,
    });
    expect(snap.groups[1].label).toBe("其它模型");
    expect(snap.groups[1].buckets[0].remainingPercent).toBe(100);
  });

  it("prefers concise group name over verbose description listing models", () => {
    const raw = JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              description:
                "Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium",
              buckets: [
                { id: "gemini-weekly", name: "Weekly limit", remaining_fraction: 0.42 },
              ],
            },
            {
              name: "Claude and GPT models",
              description:
                "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
              buckets: [
                { id: "3p-weekly", name: "Weekly limit", remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    });

    const snap = parseAgyUsageOutput(raw);
    expect(snap.groups.map((g) => g.label)).toEqual(["Gemini 模型", "其它模型"]);
  });

  it("falls back to agy -p /usage --output-format json on older CLI versions", async () => {
    const calls: string[][] = [];
    const execFileFn = vi.fn(async (_file: string, args: string[]) => {
      calls.push([...args]);
      if (args[0] === "usage") {
        throw Object.assign(new Error("unknown command"), {
          stderr: 'unknown command "usage"',
        });
      }
      return {
        stdout: JSON.stringify({
          groups: [
            {
              id: "gemini",
              description: "Gemini Models",
              buckets: [
                { id: "w", name: "Weekly limit", remaining_fraction: 0.8 },
              ],
            },
          ],
        }),
        stderr: "",
      };
    });

    const snap = await getAntigravityUsage({
      binaryPath: "/usr/local/bin/agy",
      execFileFn,
    });
    expect(calls).toEqual([
      ["usage", "--json"],
      ["-p", "/usage", "--output-format", "json"],
    ]);
    expect(snap.groups[0].buckets[0].remainingPercent).toBe(80);
  });

  it("returns friendly Chinese error for Gemini API Key mode", async () => {
    const execFileFn = vi.fn(async () => {
      throw Object.assign(new Error("exit 2"), {
        stderr: "agy usage is not available when signed in with GEMINI_API_KEY",
      });
    });

    await expect(
      getAntigravityUsage({ binaryPath: "/usr/local/bin/agy", execFileFn }),
    ).rejects.toThrow(/Gemini API Key/);
  });
});

describe("Batch 39 fixes (第 38 轮 · 用量缓存/并发/脱敏)", () => {
  const validUsagePayload = (percent: number) =>
    JSON.stringify({
      groups: [
        {
          id: "gemini",
          description: "Gemini Models",
          buckets: [
            { id: "w", name: "Weekly limit", remaining_fraction: percent / 100 },
          ],
        },
      ],
    });

  beforeEach(() => {
    invalidateAntigravityStatusCache();
  });

  it("[P2-1a] does not pollute cache when invalidateAntigravityStatusCache runs mid-flight", async () => {
    let releaseOld!: () => void;
    const oldStarted = new Promise<void>((r) => {
      releaseOld = r;
    });
    let resolveFirstExec!: (v: { stdout: string; stderr: string }) => void;

    const exec1 = vi.fn(
      () =>
        new Promise<{ stdout: string; stderr: string }>((resolve) => {
          resolveFirstExec = resolve;
          releaseOld();
        }),
    );

    const pOld = getAntigravityUsage({
      binaryPath: "/usr/local/bin/agy",
      useCache: true,
      execFileFn: exec1,
    });
    await oldStarted;

    // 查询在途期间切换账号 / 重装 CLI 触发缓存失效
    invalidateAntigravityStatusCache();
    resolveFirstExec({ stdout: validUsagePayload(12), stderr: "" });
    const oldSnap = await pOld;
    expect(oldSnap.groups[0].buckets[0].remainingPercent).toBe(12);

    // 紧接着新请求不应命中旧快照缓存，必须重新执行子进程
    const exec2 = vi.fn(async () => ({
      stdout: validUsagePayload(88),
      stderr: "",
    }));
    const freshSnap = await getAntigravityUsage({
      binaryPath: "/usr/local/bin/agy",
      useCache: true,
      execFileFn: exec2,
    });
    expect(exec2).toHaveBeenCalledTimes(1);
    expect(freshSnap.groups[0].buckets[0].remainingPercent).toBe(88);
  });

  it("[P2-1b] deduplicates concurrent getAntigravityUsage calls for the same key (single-flight)", async () => {
    let resolveExec!: (v: { stdout: string; stderr: string }) => void;
    const execFileFn = vi.fn(
      () =>
        new Promise<{ stdout: string; stderr: string }>((resolve) => {
          resolveExec = resolve;
        }),
    );

    const p1 = getAntigravityUsage({
      binaryPath: "/usr/local/bin/agy",
      useCache: true,
      execFileFn,
    });
    const p2 = getAntigravityUsage({
      binaryPath: "/usr/local/bin/agy",
      useCache: true,
      execFileFn,
    });

    resolveExec({ stdout: validUsagePayload(65), stderr: "" });
    const [s1, s2] = await Promise.all([p1, p2]);
    expect(execFileFn).toHaveBeenCalledTimes(1);
    expect(s1.groups[0].buckets[0].remainingPercent).toBe(65);
    expect(s2.groups[0].buckets[0].remainingPercent).toBe(65);
  });

  it("[P2-1c] does not cache empty or unparseable usage snapshots for 60s", async () => {
    const execEmpty = vi.fn(async () => ({
      stdout: "not valid json noise",
      stderr: "",
    }));
    const badSnap = await getAntigravityUsage({
      binaryPath: "/usr/local/bin/agy",
      useCache: true,
      execFileFn: execEmpty,
    });
    expect(badSnap.groups).toHaveLength(0);

    // 下一次调用应直接重查，而不是命中失败降级结果的 60s 缓存
    const execGood = vi.fn(async () => ({
      stdout: validUsagePayload(75),
      stderr: "",
    }));
    const goodSnap = await getAntigravityUsage({
      binaryPath: "/usr/local/bin/agy",
      useCache: true,
      execFileFn: execGood,
    });
    expect(execGood).toHaveBeenCalledTimes(1);
    expect(goodSnap.groups[0].buckets[0].remainingPercent).toBe(75);
  });

  it("[P2-2] redacts secrets, strips ANSI codes, and truncates long errors from stderr and JSON error fields", async () => {
    const bearer = "Bearer ya29.superSecretTokenValue1234567890";
    const googleKey = "AIzaSyD1234567890abcdefghijklmnopqrstuvwx";

    // 1. CLI stderr 报错路径
    const execErr = vi.fn(async () => {
      throw Object.assign(new Error("exit 1"), {
        stderr: `\u001b[31mnetwork failed\u001b[0m with ${bearer} and key=${googleKey} ${"x".repeat(400)}`,
      });
    });

    let stderrMsg = "";
    try {
      await getAntigravityUsage({
        binaryPath: "/usr/local/bin/agy",
        execFileFn: execErr,
      });
    } catch (err) {
      stderrMsg = err instanceof Error ? err.message : String(err);
    }
    expect(stderrMsg).toContain("获取 Antigravity 用量失败：");
    expect(stderrMsg).not.toContain("ya29.superSecretTokenValue");
    expect(stderrMsg).not.toContain("AIzaSyD1234567890");
    expect(stderrMsg).not.toContain("\u001b[");
    expect(stderrMsg.length).toBeLessThanOrEqual(190);

    // 2. JSON error 字段路径
    let jsonErrMsg = "";
    try {
      parseAgyUsageOutput(
        JSON.stringify({
          error: `\u001b[33mupstream error\u001b[0m ${bearer} ${googleKey} ${"y".repeat(400)}`,
        }),
      );
    } catch (err) {
      jsonErrMsg = err instanceof Error ? err.message : String(err);
    }
    expect(jsonErrMsg).not.toContain("ya29.superSecretTokenValue");
    expect(jsonErrMsg).not.toContain("AIzaSyD1234567890");
    expect(jsonErrMsg).not.toContain("\u001b[");
    expect(jsonErrMsg.length).toBeLessThanOrEqual(165);
  });
});
