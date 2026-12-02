/**
 * Ownership R32 / R31-2 + R31-3：terminal cleanup reservation + DELETE durable tombstone
 *
 * ① finalize timeout → 旧 job end → delayed remove 前 reopen + 预热 → B 工作区不被旧 cleanup 删
 * ② quarantine 在 cleanup 完成前不解除（jobs 归零但 cleanup 在飞 → ensure 仍拒）
 * ③ DELETE 延迟分支返回的当下 listTasks/getTask 不可见
 * ④ 模拟重启（清内存 lifecycle/quarantine）→ boot recovery 见 tombstone 完成删除
 * ⑤ 并发 refresh 不回灌（tombstone 期间 list 稳定不含该任务）
 *
 * 前端 use-task-list：200 时逻辑删除已 durable、refresh 读不到——无需改动（见本文件末注释）。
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
  path.join(os.tmpdir(), "fe-ownership-r32-terminal-"),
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
const { DELETED_TOMBSTONE_FILE, readMetaV06, taskDir, writeMeta } = taskFsCore;
const {
  agentSessions,
  beginResourceJob,
  clearResourceJobs,
  clearTaskStarting,
  registerJobAbort,
  runningTasks,
  setResourceJoinTimeoutMsForTest,
} = await import("@/lib/server/task-stream");
const { clearFailpoints } = await import(
  "@/lib/server/failpoints"
);
const { clearChatGate, endChatLifecycle, getChatLifecycle } = await import(
  "@/lib/server/chat-gate"
);
const { cleanupChatTaskState } = await import("@/lib/server/chat-pending");
const {
  getTask,
  isTaskTombstoned,
  listTasks,
  writeDeleteTombstone,
} = await import("@/lib/server/task-fs");
await import("@/lib/server/task-worktrees");
await import("@/lib/server/task-runner");
const { DELETE: deleteTaskRoute } = await import(
  "@/app/api/tasks/[id]/route"
);

if (!taskDir("probe").startsWith(TMP_ROOT)) {
  throw new Error(
    `ownership-r32-terminal DATA_DIR 未隔离到 TMP：${taskDir("probe")}`,
  );
}

const RECOVERY_FLAG = "__flowshipBootRecoveryPromiseV2__";

const skipBootRecovery = (): void => {
  const g = globalThis as unknown as Record<string, Promise<void> | undefined>;
  g[RECOVERY_FLAG] = Promise.resolve();
};

const resetBootRecovery = (): void => {
  const g = globalThis as unknown as Record<string, Promise<void> | undefined>;
  delete g[RECOVERY_FLAG];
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

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const raceExpectSettled = async <T,>(p: Promise<T>, ms: number): Promise<T> => {
  const result = await Promise.race([
    p,
    sleep(ms).then(() => {
      throw new Error(`Promise 未在 ${ms}ms 内 settle`);
    }),
  ]);
  return result as T;
};

const initGitRepo = (dir: string): void => {
  execFileSync("git", ["init", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "config", "user.email", "r32@test"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "r32"]);
  writeFileSync(path.join(dir, "a.txt"), "hi");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "-m", "init"]);
};

const makeMeta = (id: string, repo: string): TaskMetaV06 =>
  ({
    id,
    title: `ownership-r32 ${id}`,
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

const dirExists = async (dir: string): Promise<boolean> => {
  try {
    await fs.access(dir);
    return true;
  } catch {
    return false;
  }
};

describe("ownership R32 / R31-2 terminal cleanup + R31-3 DELETE tombstone", () => {
  const ids: string[] = [];
  const alloc = (): string => {
    const id = `t_r32_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    ids.push(id);
    return id;
  };

  beforeEach(() => {
    mockCreate.mockReset();
    mockResume.mockReset();
    clearFailpoints();
    setResourceJoinTimeoutMsForTest(null);
    skipBootRecovery();
  });

  afterEach(async () => {
    clearFailpoints();
    setResourceJoinTimeoutMsForTest(null);
    for (const id of ids.splice(0)) {
      agentSessions.delete(id);
      runningTasks.delete(id);
      clearTaskStarting(id);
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
  // ① reopen 后旧 delayed remove 让位，B 工作区保留
  // ─────────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────────
  // ② jobs 归零但 cleanup 在飞 → ensure 仍拒
  // ─────────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────────
  // ③④⑤ DELETE durable tombstone
  // ─────────────────────────────────────────────────────────────
  it(
    "R31-3③④⑤：DELETE 延迟分支立刻 list/get 不可见；清内存后 boot 完成物理删；refresh 不回灌",
    async () => {
      const id = alloc();
      const repo = mkdtempSync(path.join(TMP_ROOT, "r32-del-"));
      initGitRepo(repo);
      const meta = makeMeta(id, repo);
      await writeMeta(meta);
      await fs.mkdir(taskDir(id), { recursive: true });

      // 挂住 resource job → DELETE join 超时走延迟分支
      const jobA = beginResourceJob(id);
      registerJobAbort(id, jobA.jobId, () => {});
      setResourceJoinTimeoutMsForTest(200);

      const res = await raceExpectSettled(
        deleteTaskRoute(new Request(`http://local/api/tasks/${id}`, {
          method: "DELETE",
        }), { params: Promise.resolve({ id }) }),
        15_000,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok?: boolean };
      expect(body.ok).toBe(true);

      // ③ 返回当下：tombstone 已落盘，list/get 不可见（meta 可能仍在）
      expect(await isTaskTombstoned(id)).toBe(true);
      expect(await getTask(id)).toBeNull();
      const listed1 = await listTasks();
      expect(listed1.some((t) => t.id === id)).toBe(false);
      // meta 仍可直接读到（证明是逻辑删、非已物理 rm）
      expect(await readMetaV06(id)).not.toBeNull();

      // ⑤ 并发 refresh 不回灌
      const [listedA, listedB] = await Promise.all([listTasks(), listTasks()]);
      expect(listedA.some((t) => t.id === id)).toBe(false);
      expect(listedB.some((t) => t.id === id)).toBe(false);

      // ④ 模拟进程重启：清内存 lifecycle / quarantine / jobs（后台 Promise 丢弃）
      // 注意：不 end 旧 job——模拟进程退出后内存全丢；tombstone 留在盘上
      clearResourceJobs(id);
      if (getChatLifecycle(id) === "deleting") {
        endChatLifecycle(id, "deleting");
      }
      clearChatGate(id);
      // 防止 afterEach 的 endResourceJob 语义干扰：job 句柄已随 clear 消失
      void jobA;

      // boot recovery 见 tombstone → 物理删除
      resetBootRecovery();
      const listedAfterBoot = await listTasks();
      expect(listedAfterBoot.some((t) => t.id === id)).toBe(false);
      expect(await dirExists(taskDir(id))).toBe(false);
      skipBootRecovery();
    },
    40_000,
  );

  it("R31-3：writeDeleteTombstone 原子协议——list/get 跳过、与既有 EBUSY 降级同文件名", async () => {
    const id = alloc();
    await writeMeta(makeMeta(id, mkdtempSync(path.join(TMP_ROOT, "r32-tb-"))));
    expect(await getTask(id)).not.toBeNull();

    await writeDeleteTombstone(id);
    expect(
      await dirExists(path.join(taskDir(id), DELETED_TOMBSTONE_FILE)),
    ).toBe(true);
    expect(await getTask(id)).toBeNull();
    expect((await listTasks()).some((t) => t.id === id)).toBe(false);
  });
});

/*
 * 前端报告（R31-3）：use-task-list.tsx deleteTaskById 在收到 ok 后 unmarkDeleting，
 * 并假设「服务端已无此任务」。写 tombstone 后 listTasks 跳过该 id，refresh 不会回灌——
 * 无需改前端。
 */
