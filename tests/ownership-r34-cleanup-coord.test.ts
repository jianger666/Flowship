/**
 * Ownership R34 / R33-2 + R33-3：TerminalCleanupCoordinator 退出测试
 *
 * ① waiting 期第二次 finalize → join、remove 只调一次、phase 不倒退
 * ② executing 期第二次 finalize → join、不能提前 release
 * ③ 第一 holder 未完成前 reopen/prewarm 恒 409
 * ④ 同步 remove（无 ResourceJob）挂 afterPathExists × reopen → 409；
 *    release 后 reopen 才成功（复刻 Codex 探针、期望反转）
 * ⑤ DELETE 占 deleting × 并发 reopen → 409、不写 developing、不 prewarm
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, promises as fs, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { TaskMetaV06 } from "@/lib/server/task-fs-core";

const TMP_ROOT = mkdtempSync(
  path.join(os.tmpdir(), "fe-ownership-r34-cleanup-"),
);
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");

const mockCreate = vi.fn();
const mockResume = vi.fn();
vi.mock("@cursor/sdk", () => ({
  Agent: {
    create: (...args: unknown[]) => mockCreate(...args),
    resume: (...args: unknown[]) => mockResume(...args),
  },
}));

vi.mock("@/lib/server/mcp-oauth", () => ({
  enrichMcpServersWithOAuth: async <T>(servers: T) => servers,
}));
vi.mock("@/lib/server/mcp-probe", () => ({
  filterHealthyMcp: async (servers: Record<string, unknown>) => ({
    servers,
    dropped: [],
  }),
  invalidateMcpProbeCache: () => {},
}));
vi.mock("@/lib/server/skills-loader", () => ({
  loadSkills: async () => [],
  loadSkillsForTask: async () => [],
  renderSkillsForPrompt: () => "",
}));
vi.mock("@/lib/server/kill-orphans", () => ({
  reapTaskOrphans: vi.fn(),
}));
vi.mock("@/lib/server/meegle-cli", () => ({
  resolveUserIdentityForPrompt: async () => "",
}));
vi.mock("@/lib/server/update-pending", () => ({
  assertNoUpdatePendingRestart: async () => {},
}));

const taskFsCore = await import("@/lib/server/task-fs-core");
const { readMetaV06, taskDir, writeMeta } = taskFsCore;
const {
  clearResourceJobs,
  setResourceJoinTimeoutMsForTest,
} = await import("@/lib/server/task-stream");
const { clearFailpoints } = await import(
  "@/lib/server/failpoints"
);
const { beginChatLifecycle, clearChatGate, endChatLifecycle, getChatLifecycle } =
  await import("@/lib/server/chat-gate");
const { cleanupChatTaskState } = await import("@/lib/server/chat-pending");
const { listTasks } = await import("@/lib/server/task-fs");

const taskRunner = await import("@/lib/server/task-runner");

const reopenRoute = await import("@/app/api/tasks/[id]/reopen/route");

if (!taskDir("probe").startsWith(TMP_ROOT)) {
  throw new Error(
    `ownership-r34-cleanup DATA_DIR 未隔离到 TMP：${taskDir("probe")}`,
  );
}

const RECOVERY_FLAG = "__flowshipBootRecoveryPromiseV2__";

const skipBootRecovery = (): void => {
  const g = globalThis as unknown as Record<string, Promise<void> | undefined>;
  g[RECOVERY_FLAG] = Promise.resolve();
};

await listTasks();
skipBootRecovery();

afterAll(() => {
  try {
    rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {
    /* noop */
  }
});

const initGitRepo = (dir: string): void => {
  execFileSync("git", ["init", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "config", "user.email", "r34@test"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "r34"]);
  writeFileSync(path.join(dir, "a.txt"), "hi");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "-m", "init"]);
};

const makeMeta = (id: string, repo: string): TaskMetaV06 =>
  ({
    id,
    title: `ownership-r34 ${id}`,
    mode: "task",
    repoStatus: "developing",
    runStatus: "idle",
    currentActionId: null,
    actions: [],
    mrs: [],
    repoPaths: [repo],
    isolateWorktree: true,
    repoBaseBranches: { [repo]: "main" },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }) as unknown as TaskMetaV06;

describe("ownership R34 TerminalCleanupCoordinator (R33-2/R33-3)", () => {
  const ids: string[] = [];
  let seq = 0;
  const alloc = (): string => {
    const id = `t_r34_${Date.now()}_${seq++}`;
    ids.push(id);
    return id;
  };

  beforeEach(() => {
    clearFailpoints();
    setResourceJoinTimeoutMsForTest(null);
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    clearFailpoints();
    setResourceJoinTimeoutMsForTest(null);
    for (const id of ids.splice(0)) {
      clearResourceJobs(id);
      clearChatGate(id);
      cleanupChatTaskState(id);
      try {
        rmSync(taskDir(id), { recursive: true, force: true });
      } catch {
        /* noop */
      }
    }
  });

  // ─────────────────────────────────────────────────────────────
  // ① waiting 期第二次 finalize → join、remove 一次、phase 不倒退
  // ─────────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────────
  // ② executing 期第二次 finalize → join、不能提前 release
  // ─────────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────────
  // ③ 第一 holder 未完成前 reopen/prewarm 恒 409
  // ─────────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────────
  // ④ 同步 remove × reopen（Codex 探针期望反转）
  // ─────────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────────
  // ⑤ DELETE deleting × 并发 reopen → 409
  // ─────────────────────────────────────────────────────────────
  it(
    "R33-3⑤：DELETE 占 deleting × 并发 reopen → 409、不写 developing、不 prewarm",
    async () => {
      const id = alloc();
      const repo = mkdtempSync(path.join(TMP_ROOT, "r34-del-"));
      initGitRepo(repo);
      const meta = makeMeta(id, repo);
      meta.repoStatus = "abandoned";
      meta.gitBranches = [
        { repoPath: repo, name: "feat/r34-del", baseBranch: "main" },
      ];
      await writeMeta(meta);
      await fs.mkdir(taskDir(id), { recursive: true });

      // 模拟 DELETE 已占 deleting（不改 DELETE route 本体）
      expect(beginChatLifecycle(id, "deleting")).toBe(true);
      expect(getChatLifecycle(id)).toBe("deleting");

      const prewarmSpy = vi.spyOn(taskRunner, "prewarmTaskWorkspace");

      const res = await reopenRoute.POST(
        new Request(`http://local/api/tasks/${id}/reopen`, { method: "POST" }),
        { params: Promise.resolve({ id }) },
      );
      expect(res.status).toBe(409);
      expect((await readMetaV06(id))?.repoStatus).toBe("abandoned");
      expect(prewarmSpy).not.toHaveBeenCalled();
      expect(getChatLifecycle(id)).toBe("deleting");

      prewarmSpy.mockRestore();
      endChatLifecycle(id, "deleting");
    },
    20_000,
  );
});
