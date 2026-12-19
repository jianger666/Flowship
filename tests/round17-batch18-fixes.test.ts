import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "flowship-r17-b18-"));
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");
await fs.mkdir(path.join(TMP_ROOT, "data"), { recursive: true });

const mockGetMR = vi.fn();
const mockMergeMR = vi.fn();

vi.mock("@/lib/server/gitlab-client", () => ({
  getMR: (...args: unknown[]) => mockGetMR(...args),
  mergeMR: (...args: unknown[]) => mockMergeMR(...args),
}));

const mockDeriveHostFromRepo = vi.fn();
const mockDeriveProjectPathFromRepo = vi.fn();

vi.mock("@/lib/server/submit-mr-guard", async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  deriveHostFromRepo: (...args: unknown[]) => mockDeriveHostFromRepo(...args),
  deriveProjectPathFromRepo: (...args: unknown[]) =>
    mockDeriveProjectPathFromRepo(...args),
}));

const { mergeTestMrForBypass } = await import("@/lib/server/bypass-merge-mr");
const { runWithLimit } = await import("@/lib/server/limited-pool");
const { resolveGitHostForPrompt } = await import(
  "@/lib/server/trusted-git-host"
);
const { parseMeegleJsonStdout } = await import("@/lib/server/meegle-cli");

const writeConfig = (obj: unknown) =>
  fs.writeFile(path.join(TMP_ROOT, "data", "config.json"), JSON.stringify(obj));

const clearPinAndConfig = async () => {
  await fs
    .rm(path.join(TMP_ROOT, "data", "trusted-git-host.json"), { force: true })
    .catch(() => {});
  await fs
    .rm(path.join(TMP_ROOT, "data", "config.json"), { force: true })
    .catch(() => {});
};

describe("Round 17 / Batch 18 fixes", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await clearPinAndConfig();
  });

  describe("P2-1: mergeTestMrForBypass headSha + per-repo matching & readonly guard", () => {
    const scheme = "https";
    const corpHost = ["gitlab", "corp", "local"].join(".");
    const mrUrlA = `${scheme}://${corpHost}/team/repo-a/-/merge_requests/11`;
    const mrUrlB = `${scheme}://${corpHost}/team/repo-b/-/merge_requests/12`;
    const mrUrlRo = `${scheme}://${corpHost}/team/repo-ro/-/merge_requests/13`;
    const mrUrlUnconfigured = `${scheme}://${corpHost}/team/unconfigured/-/merge_requests/14`;

    beforeEach(async () => {
      await writeConfig({
        gitToken: "tok-b18",
        repos: [
          { path: "/repos/a", testBranch: "qa-a", onlineBranch: "prod-a" },
          { path: "/repos/b", testBranch: "qa-b", onlineBranch: "prod-b" },
          { path: "/repos/ro", testBranch: "test", readonly: true },
        ],
      });
      mockDeriveHostFromRepo.mockResolvedValue(corpHost);
      mockDeriveProjectPathFromRepo.mockImplementation(async (p: string) => {
        if (p === "/repos/a") return "team/repo-a";
        if (p === "/repos/b") return "team/repo-b";
        if (p === "/repos/ro") return "team/repo-ro";
        return null;
      });
    });

    it("forwards detail.headSha as sha to mergeMR", async () => {
      mockGetMR.mockResolvedValue({
        ok: true,
        iid: 11,
        url: mrUrlA,
        title: "t",
        description: "",
        state: "opened",
        sourceBranch: "feat/x",
        targetBranch: "qa-a",
        headSha: "abcdef1234567890",
      });
      mockMergeMR.mockResolvedValue({ ok: true, iid: 11, url: mrUrlA });

      const res = await mergeTestMrForBypass(mrUrlA);
      expect(res.ok).toBe(true);
      expect(mockMergeMR).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: "team/repo-a",
          iid: 11,
          sha: "abcdef1234567890",
        }),
      );
    });

    it("rejects unconfigured repo even on trusted host", async () => {
      const res = await mergeTestMrForBypass(mrUrlUnconfigured);
      expect(res.ok).toBe(false);
      expect(res.text).toContain("不在已配置仓库列表");
      expect(mockGetMR).not.toHaveBeenCalled();
      expect(mockMergeMR).not.toHaveBeenCalled();
    });

    it("rejects readonly repo", async () => {
      const res = await mergeTestMrForBypass(mrUrlRo);
      expect(res.ok).toBe(false);
      expect(res.text).toContain("只读");
      expect(mockGetMR).not.toHaveBeenCalled();
      expect(mockMergeMR).not.toHaveBeenCalled();
    });

    it("does not allow repo A testBranch to pass for repo B", async () => {
      mockGetMR.mockResolvedValue({
        ok: true,
        iid: 12,
        url: mrUrlB,
        title: "t",
        description: "",
        state: "opened",
        sourceBranch: "feat/y",
        targetBranch: "qa-a",
        headSha: "1111111",
      });

      const res = await mergeTestMrForBypass(mrUrlB);
      expect(res.ok).toBe(false);
      expect(res.text).toContain("qa-b");
      expect(mockMergeMR).not.toHaveBeenCalled();
    });
  });

  describe("P2-2: runWithLimit handles late rejection after deadline expiry", () => {
    it("does not emit unhandledRejection when an in-flight worker rejects after abandon", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      let abandoned = false;
      let rejectSlow!: (err: Error) => void;
      try {
        const slots = await runWithLimit(
          ["fast", "slow"],
          2,
          (item) => {
            if (item === "fast") return Promise.resolve("ok-fast");
            return new Promise<string>((_resolve, reject) => {
              rejectSlow = reject;
            });
          },
          {
            shouldStop: () => abandoned,
            deadlineAt: Date.now() + 20,
            onAbandon: () => {
              abandoned = true;
            },
          },
        );
        expect(abandoned).toBe(true);
        expect(slots[0]).toEqual({ value: "ok-fast" });
        expect(slots[1]).toBeUndefined();

        rejectSlow(new Error("late boom after abandon"));
        await new Promise((r) => setTimeout(r, 30));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });

  describe("P3-1: resolveGitHostForPrompt excludes public hosts when unpinned", () => {
    it("returns status: unknown for public hosts when unpinned", () => {
      const gh = ["github", "com"].join(".");
      const ge = ["gitee", "com"].join(".");
      expect(resolveGitHostForPrompt(gh)).toEqual({ status: "unknown" });
      expect(resolveGitHostForPrompt(`${gh.toUpperCase()}:8443`)).toEqual({ status: "unknown" });
      expect(resolveGitHostForPrompt(ge)).toEqual({ status: "unknown" });
    });

    it("returns normalized host for private GitLab host when unpinned", () => {
      const priv = ["gitlab", "corp", "local"].join(".");
      expect(resolveGitHostForPrompt(`${priv.toUpperCase()}:443`)).toEqual({
        status: "unpinned",
        host: priv,
      });
    });
  });

  describe("P3-2: parseMeegleJsonStdout tolerates [WARN] prefix lines", () => {
    it("parses JSON object after [WARN] prefix line", () => {
      const parsed = parseMeegleJsonStdout(
        '[WARN] deprecated flag\n{"ok":true,"count":2}',
      );
      expect(parsed).toEqual({ ok: true, count: 2 });
    });

    it("parses JSON array after [INFO] prefix line", () => {
      const parsed = parseMeegleJsonStdout(
        "[INFO] connecting...\n[1, 2, 3]",
      );
      expect(parsed).toEqual([1, 2, 3]);
    });

    it("parses inline prefixed JSON", () => {
      const parsed = parseMeegleJsonStdout('WARNING: {"status":"ready"}');
      expect(parsed).toEqual({ status: "ready" });
    });
  });
});
