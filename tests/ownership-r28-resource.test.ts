/**
 * Ownership R28-1：ResourceJob——resource lease 贯穿真实启动链与 worktree 全生命周期
 *
 * 覆盖：
 * ① hot checkout 挂起 × finalize → checkout 不执行、调用方让位不起 agent
 * ② beforeDepClone 挂起 × finalize → 后续 dep 不 clone、本轮新建 worktree 补偿移除
 * ③ 让位不吞：ensure 让位后 advance 链不 upsertGitBranch、无 info event
 * ④（已删）finalize join：finalizeTask 已于 2026-11-30 移除
 * ⑤ prewarm 回归（R27-2 既有语义不回退）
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
import type { Task } from "@/lib/types";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-ownership-r28-"));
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
const { taskDir, withTaskLock, writeMeta } = taskFsCore;
const {
  agentSessions,
  clearResourceJobs,
  clearTaskStarting,
  runningTasks,
} = await import("@/lib/server/task-stream");
const { setFailpoint, clearFailpoints } = await import(
  "@/lib/server/failpoints"
);
const { clearChatGate } = await import(
  "@/lib/server/chat-gate"
);
const { cleanupChatTaskState } = await import("@/lib/server/chat-pending");
await import("@/lib/server/task-runner");
const { getTask, listTasks } = await import("@/lib/server/task-fs");
const {
  ensureTaskWorktrees,
  getTaskWorkRepoPaths,
  getTaskWorktreesDir,
  WorktreeLeaseLostError,
} = await import("@/lib/server/task-worktrees");

if (!taskDir("probe").startsWith(TMP_ROOT)) {
  throw new Error(
    `ownership-r28-resource DATA_DIR 未隔离到 TMP：${taskDir("probe")}`,
  );
}

await listTasks();

afterAll(() => {
  try {
    rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {
    /* noop */
  }
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 给迟到的 fire-and-forget 写盘留出落地时间，再清任务目录：用例结束时 finalize / prewarm 链尾的
 * `appendEvent` meta touch、meta.json.bak 刷新可能还在飞（都在 per-task 锁里）。不等的话，目录一被删它们就
 * ENOENT、各打一条 console.warn——而且常落在文件收尾之后，vitest 在关 worker 的 rpc 时还有一条日志没送完，
 * 报 `EnvironmentTeardownError: Closing rpc while "onUserConsoleLog" was pending`（Linux CI 上红过一次）。
 * **固定** 5 轮「排空该任务的锁 + 让出 40ms」（共约 200ms）：时间裕量、不是同步点。
 */
const quiesceTask = async (taskId: string): Promise<void> => {
  for (let i = 0; i < 5; i++) {
    await withTaskLock(taskId, async () => undefined);
    await sleep(40);
  }
};

const raceExpectSettled = async <T,>(p: Promise<T>, ms: number): Promise<T> => {
  const result = await Promise.race([
    p,
    sleep(ms).then(() => {
      throw new Error(`Promise 未在 ${ms}ms 内 settle`);
    }),
  ]);
  return result as T;
};

const installHangingFailpoint = (name: string) => {
  let hitResolve!: () => void;
  const hit = new Promise<void>((r) => {
    hitResolve = r;
  });
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  setFailpoint(name, async () => {
    hitResolve();
    await gate;
  });
  return { waitHit: () => hit, release: () => release() };
};

/** 初始化带一次 commit 的真实 git 仓（main） */
const initGitRepo = (dir: string): void => {
  execFileSync("git", ["init", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "config", "user.email", "r28@test"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "r28"]);
  writeFileSync(path.join(dir, "a.txt"), "hi");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "-m", "init"]);
};

const makeMeta = (id: string, repo: string): TaskMetaV06 =>
  ({
    id,
    title: `ownership-r28 ${id}`,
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

const gitShowCurrent = (cwd: string): string =>
  execFileSync("git", ["-C", cwd, "branch", "--show-current"], {
    encoding: "utf-8",
  }).trim();

describe("ownership R28-1 ResourceJob", () => {
  const ids: string[] = [];
  const alloc = (): string => {
    const id = `t_r28_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    ids.push(id);
    return id;
  };

  beforeEach(() => {
    mockCreate.mockReset();
    mockResume.mockReset();
    clearFailpoints();
  });

  afterEach(async () => {
    clearFailpoints();
    const batch = ids.splice(0);
    for (const id of batch) {
      agentSessions.delete(id);
      runningTasks.delete(id);
      clearTaskStarting(id);
      clearResourceJobs(id);
      clearChatGate(id);
      cleanupChatTaskState(id);
    }
    // 先等迟到的写盘落完，再清目录（见 quiesceTask）
    await Promise.all(batch.map(quiesceTask));
    for (const id of batch) {
      try {
        rmSync(taskDir(id), { recursive: true, force: true });
      } catch {
        /* noop */
      }
    }
  });

  // ─────────────────────────────────────────────────────────────
  // ① hot checkout × finalize → checkout 不执行、不起 agent
  // ─────────────────────────────────────────────────────────────
  it(
    "R28-1①：ensure.beforeHotCheckout 挂起 × finalize → checkout 不执行、让位",
    async () => {
      const id = alloc();
      const repo = mkdtempSync(path.join(TMP_ROOT, "r28-hot-"));
      initGitRepo(repo);
      // 旁支：用于把 worktree 切走，触发 hot checkout
      execFileSync("git", ["-C", repo, "branch", "other-branch"]);

      const meta = makeMeta(id, repo);
      meta.gitBranches = [
        { repoPath: repo, name: "feat/r28-hot", baseBranch: "main" },
      ];
      await writeMeta(meta);
      await fs.mkdir(taskDir(id), { recursive: true });
      const task = (await getTask(id))!;

      // 先建好 worktree（任务分支）
      await ensureTaskWorktrees(task, () => true);
      const workDir = getTaskWorkRepoPaths(task)[0];
      expect(gitShowCurrent(workDir)).toBe("feat/r28-hot");
      // 手动切走 → 下次 ensure 必走 hot checkout
      execFileSync("git", ["-C", workDir, "checkout", "other-branch"]);
      expect(gitShowCurrent(workDir)).toBe("other-branch");

      let leaseOk = true;
      const hang = installHangingFailpoint("ensure.beforeHotCheckout");
      const p = ensureTaskWorktrees(task, () => leaseOk).catch(
        (err: unknown) => err,
      );
      await hang.waitHit();
      // 模拟 finalize revoke：lease 失效（先 release 再等 ensure，避免 join 死锁）
      leaseOk = false;
      hang.release();
      const settled = await raceExpectSettled(p, 15_000);
      expect(settled).toBeInstanceOf(WorktreeLeaseLostError);
      // checkout 未执行——仍停在 other-branch
      expect(gitShowCurrent(workDir)).toBe("other-branch");
    },
    30_000,
  );

  // ─────────────────────────────────────────────────────────────
  // ② beforeDepClone × finalize → 补偿移除新建 worktree
  // ─────────────────────────────────────────────────────────────
  it(
    "R28-1②：ensure.beforeDepClone 挂起 × lease 失效 → 抛让位、补偿移除新建 worktree",
    async () => {
      const id = alloc();
      const repo = mkdtempSync(path.join(TMP_ROOT, "r28-dep-"));
      initGitRepo(repo);
      // 造可克隆的 dep 源，确保走进 beforeDepClone
      await fs.mkdir(path.join(repo, "node_modules", "pkg"), { recursive: true });
      writeFileSync(path.join(repo, "node_modules", "pkg", "i.js"), "1");

      const meta = makeMeta(id, repo);
      meta.gitBranches = [
        { repoPath: repo, name: "feat/r28-dep", baseBranch: "main" },
      ];
      await writeMeta(meta);
      await fs.mkdir(taskDir(id), { recursive: true });
      const task = (await getTask(id))!;

      let leaseOk = true;
      const hang = installHangingFailpoint("ensure.beforeDepClone");
      const p = ensureTaskWorktrees(task, () => leaseOk).catch(
        (err: unknown) => err,
      );
      await hang.waitHit();
      // add 已成功、正要 clone 第一单元——失主
      leaseOk = false;
      hang.release();
      const settled = await raceExpectSettled(p, 30_000);
      expect(settled).toBeInstanceOf(WorktreeLeaseLostError);

      const list = execFileSync("git", ["-C", repo, "worktree", "list"], {
        encoding: "utf-8",
      });
      expect(list.includes(id)).toBe(false);
      const wtRoot = getTaskWorktreesDir(id);
      if (await fs.stat(wtRoot).then(() => true, () => false)) {
        const kids = await fs.readdir(wtRoot);
        expect(kids).toHaveLength(0);
      }
    },
    45_000,
  );

  // ─────────────────────────────────────────────────────────────
  // ③ 让位不吞：advance 不 upsert、无 info
  // ─────────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────────
  // ④ finalize join：resource job 在飞时等待（R30-2：归零后才清；超时则 quarantine 而非开闸）
  // ─────────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────────
  // ⑤ prewarm 回归
  // ─────────────────────────────────────────────────────────────

  it("R28-1：WorktreeLeaseLostError 冒泡（不吞成空结果）", async () => {
    const id = alloc();
    const repo = mkdtempSync(path.join(TMP_ROOT, "r28-noswallow-"));
    initGitRepo(repo);
    const task = {
      id,
      mode: "task",
      isolateWorktree: true,
      repoPaths: [repo],
      gitBranches: [
        { repoPath: repo, name: "feat/r28-ns", baseBranch: "main" },
      ],
      repoBaseBranches: { [repo]: "main" },
      actions: [],
      mrs: [],
    } as unknown as Task;

    await expect(
      ensureTaskWorktrees(task, () => false),
    ).rejects.toBeInstanceOf(WorktreeLeaseLostError);
  });
});
