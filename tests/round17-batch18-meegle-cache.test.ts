import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "flowship-r17-meegle-"));
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");
const BIN_DIR = path.join(TMP_ROOT, "data", "tools", "bin");
await fs.mkdir(BIN_DIR, { recursive: true });
await fs.writeFile(path.join(BIN_DIR, "meegle"), "#!/bin/sh\n");

type ExecCb = (
  err: Error | null,
  res?: { stdout: string; stderr: string },
) => void;

const mockExecFile = vi.fn();

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (
      file: string,
      args: string[],
      opts: unknown,
      cb?: ExecCb,
    ) => {
      const callback = typeof opts === "function" ? (opts as ExecCb) : cb;
      mockExecFile(file, args, opts, callback);
    },
  };
});

const {
  fetchProjects,
  invalidateMeegleIdentityCaches,
  resolveUserIdentityForPrompt,
} = await import("@/lib/server/meegle-cli");

describe("P2-3: invalidateMeegleIdentityCaches clears projectsCache & identityNegCachedAt", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateMeegleIdentityCaches();
  });

  it("re-fetches projects immediately after invalidateMeegleIdentityCaches()", async () => {
    let callCount = 0;
    mockExecFile.mockImplementation(
      (_file: string, args: string[], _opts: unknown, cb: ExecCb) => {
        if (args[0] === "project" && args[1] === "search") {
          callCount += 1;
          cb(null, {
            stdout: JSON.stringify({
              projects: [
                {
                  project_key: `pk-${callCount}`,
                  name: `Space ${callCount}`,
                  simple_name: `s${callCount}`,
                },
              ],
            }),
            stderr: "",
          });
          return;
        }
        cb(new Error("unexpected cmd"));
      },
    );

    const first = await fetchProjects();
    expect(first[0]?.key).toBe("pk-1");
    // Cached hit
    const second = await fetchProjects();
    expect(second[0]?.key).toBe("pk-1");
    expect(callCount).toBe(1);

    invalidateMeegleIdentityCaches();
    const third = await fetchProjects();
    expect(third[0]?.key).toBe("pk-2");
    expect(callCount).toBe(2);
  });

  it("clears identityNegCachedAt so resolveUserIdentityForPrompt retries CLI immediately after invalidation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let userMeCalls = 0;
      let releaseFirst: (() => void) | undefined;
      let markFirstStarted!: () => void;
      const firstStarted = new Promise<void>((r) => {
        markFirstStarted = r;
      });

      mockExecFile.mockImplementation(
        (_file: string, args: string[], _opts: unknown, cb: ExecCb) => {
          if (args[0] === "user" && args[1] === "me") {
            userMeCalls += 1;
            if (userMeCalls === 1) {
              // Hang past the 5s budget to trigger identityNegCachedAt
              releaseFirst = () => cb(new Error("late timeout"));
              markFirstStarted();
              return;
            }
            cb(null, {
              stdout: JSON.stringify({ user_key: "u-2", name_cn: "李四" }),
              stderr: "",
            });
            return;
          }
          cb(new Error("unexpected cmd"));
        },
      );

      const p1 = resolveUserIdentityForPrompt();
      await firstStarted;
      await vi.advanceTimersByTimeAsync(5_100);
      expect(await p1).toBe("");
      expect(userMeCalls).toBe(1);

      // Release hung first command so serial meegle queue is free
      releaseFirst?.();
      await new Promise<void>((r) => setImmediate(r));

      // While negative cache is hot, should not invoke CLI
      expect(await resolveUserIdentityForPrompt()).toBe("");
      expect(userMeCalls).toBe(1);

      // After invalidation, should invoke CLI immediately
      invalidateMeegleIdentityCaches();
      const line = await resolveUserIdentityForPrompt();
      expect(line).toBe("- 发起人：李四");
      expect(userMeCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
