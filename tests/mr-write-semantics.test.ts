/**
 * MR 双投影的写侧语义（第 32 轮评审 P3：旧的 upsertMR 删掉后，`upsertMRWithActionSideEffect` 成了唯一写入口，
 * 但它的写入语义没有直接的写侧测试——之前只有 UI 读侧（task-mr-links）和 submit_mr 的接线测试间接盖着）。
 *
 * 用真实 task-fs（vitest 的 hermetic 数据目录）+ 真实 createTask / appendAction / patchAction，不 mock：
 * ① 首次：task.mrs 新增一条（version 1、createdAt 落地）+ 当前 action 的 sideEffects.mrs 同步一条（mrVersion 1）
 * ② 同仓同目标分支再来（再次提测）：不新开记录、version 累加、保留首次 createdAt、url / title / branch 覆盖；
 *    这次没传的 lastCommitHash / hasConflicts / mergeStatus 沿用旧值
 * ③ 同仓不同目标分支（提测 → test、联调 → dev）：各记各的、各自累计 version、互不串
 * ④ 老记录缺 targetBranch：按该仓测试分支兜底去重（目标等于测试分支 → 更新老记录；等于别的分支 → 另起一条）
 * ⑤ 跨 action：第二个 action 再提测同一目标 → task.mrs 的 version 接着累加，
 *    第一个 action 的 sideEffects 快照里的 mrVersion 不变（各 action 留各自当时的版本）
 * ⑥ 拒写：目标 action 不是 current、或不在 running、或 caller 闸（isOwner）为 false、或 task / action 不存在
 *    → 返回 null、磁盘零变化；`requireCurrentRunning:false` 是仅测试旁路
 *    （这几道闸在锁内「入口 + commit 前的 finalGuard」各查一次、互为冗余：单删一处行为不变，
 *    所以这里只断言「整体拒写」；变异验证时要两处一起删才杀得掉）
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  appendAction,
  createTask,
  getTask,
  patchAction,
  upsertMRWithActionSideEffect,
} from "@/lib/server/task-fs";
import { readMetaV06, writeMeta } from "@/lib/server/task-fs-core";

const ROOT = path.join(os.tmpdir(), `fe-mr-write-${Date.now()}`);
const REPO_A = path.join(ROOT, "web-app");
const REPO_B = path.join(ROOT, "server");

const URL_TEST = "https://gitlab.example.com/g/web-app/-/merge_requests/7";
const URL_DEV = "https://gitlab.example.com/g/web-app/-/merge_requests/8";

afterAll(async () => {
  await fs.rm(ROOT, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type MrInput = Parameters<typeof upsertMRWithActionSideEffect>[2];

const mrInput = (over: Partial<MrInput> = {}): MrInput => ({
  repoPath: REPO_A,
  targetBranch: "test",
  url: URL_TEST,
  title: "feat: 登录",
  branch: "feat/login",
  status: "open",
  lastCommitHash: "aaa111",
  hasConflicts: false,
  mergeStatus: "can_be_merged",
  ...over,
});

/** 新建一个带 running 的 ship action 的 task */
const mkTaskWithAction = async (type: "ship" | "dev" = "ship") => {
  await fs.mkdir(REPO_A, { recursive: true });
  await fs.mkdir(REPO_B, { recursive: true });
  const task = await createTask({
    title: "MR 写侧",
    mode: "task",
    workRole: "fe",
    repoPaths: [REPO_A, REPO_B],
    feishuStoryUrl: "https://project.feishu.cn/x/story/detail/840002",
  } as never);
  const started = await appendAction(task.id, {
    type,
    userInstruction: "提测",
  });
  if (!started) throw new Error("appendAction 失败（夹具坏了）");
  return { taskId: task.id, actionId: started.action.id };
};

const mrsOf = async (taskId: string) => (await getTask(taskId))!.mrs;
const actionMrsOf = async (taskId: string, actionId: string) =>
  (await getTask(taskId))!.actions.find((a) => a.id === actionId)?.sideEffects?.mrs;

describe("upsertMRWithActionSideEffect · 首次写入", () => {
  it("task.mrs 新增一条 version 1 + 当前 action 的 sideEffects.mrs 同步（mrVersion 1）", async () => {
    const { taskId, actionId } = await mkTaskWithAction();
    const t0 = Date.now();
    const r = await upsertMRWithActionSideEffect(taskId, actionId, mrInput());
    expect(r).not.toBeNull();
    expect(r!.mr).toMatchObject({
      repoPath: REPO_A,
      targetBranch: "test",
      version: 1,
      url: URL_TEST,
      title: "feat: 登录",
      branch: "feat/login",
      status: "open",
      lastCommitHash: "aaa111",
      hasConflicts: false,
      mergeStatus: "can_be_merged",
    });
    // createdAt 是首次写入时刻（不是 0 / 不是占位）
    expect(r!.mr.createdAt).toBeGreaterThanOrEqual(t0);
    expect(r!.mr.createdAt).toBeLessThanOrEqual(Date.now());

    const mrs = await mrsOf(taskId);
    expect(mrs).toHaveLength(1);
    expect(mrs[0]).toEqual(r!.mr);
    expect(await actionMrsOf(taskId, actionId)).toEqual([
      {
        repoPath: REPO_A,
        targetBranch: "test",
        mrUrl: URL_TEST,
        mrVersion: 1,
        branch: "feat/login",
        commitHash: "aaa111",
        hasConflicts: false,
      },
    ]);
  });
});

describe("upsertMRWithActionSideEffect · 同仓同目标分支再来（再次提测）", () => {
  it("不新开记录：version 累加、保留首次 createdAt、url / title / branch 覆盖", async () => {
    const { taskId, actionId } = await mkTaskWithAction();
    const first = await upsertMRWithActionSideEffect(taskId, actionId, mrInput());
    await sleep(15); // 让 Date.now() 一定走过：createdAt 被误重置时才会被抓到
    const second = await upsertMRWithActionSideEffect(
      taskId,
      actionId,
      mrInput({
        url: URL_DEV, // 故意换个地址：证明是覆盖而不是沿用
        title: "feat: 登录（再提）",
        branch: "feat/login-2",
        lastCommitHash: "bbb222",
      }),
    );
    expect(first!.mr.version).toBe(1);
    expect(second!.mr.version).toBe(2);
    expect(second!.task.updatedAt).toBeGreaterThan(first!.mr.createdAt);
    expect(second!.mr.createdAt).toBe(first!.mr.createdAt);
    expect(second!.mr).toMatchObject({
      url: URL_DEV,
      title: "feat: 登录（再提）",
      branch: "feat/login-2",
      lastCommitHash: "bbb222",
    });

    const mrs = await mrsOf(taskId);
    expect(mrs).toHaveLength(1);
    expect(mrs[0]).toEqual(second!.mr);
    // action 投影按 repoPath 去重覆盖（不是追加），mrVersion 用刚算出来的 version
    const proj = await actionMrsOf(taskId, actionId);
    expect(proj).toHaveLength(1);
    expect(proj![0]).toMatchObject({ mrUrl: URL_DEV, mrVersion: 2, commitHash: "bbb222" });
  });

  it("这次没传的 lastCommitHash / hasConflicts / mergeStatus 沿用旧值（task.mrs 侧）", async () => {
    const { taskId, actionId } = await mkTaskWithAction();
    await upsertMRWithActionSideEffect(taskId, actionId, mrInput());
    const second = await upsertMRWithActionSideEffect(
      taskId,
      actionId,
      mrInput({
        lastCommitHash: undefined,
        hasConflicts: undefined,
        mergeStatus: undefined,
      }),
    );
    expect(second!.mr).toMatchObject({
      version: 2,
      lastCommitHash: "aaa111",
      hasConflicts: false,
      mergeStatus: "can_be_merged",
    });
    // 传了就覆盖：冲突状态能从 false 变 true
    const third = await upsertMRWithActionSideEffect(
      taskId,
      actionId,
      mrInput({ hasConflicts: true, mergeStatus: "cannot_be_merged" }),
    );
    expect(third!.mr).toMatchObject({
      version: 3,
      hasConflicts: true,
      mergeStatus: "cannot_be_merged",
    });
  });

  it("不同仓互不影响：各自 version 从 1 起", async () => {
    const { taskId, actionId } = await mkTaskWithAction();
    await upsertMRWithActionSideEffect(taskId, actionId, mrInput());
    await upsertMRWithActionSideEffect(taskId, actionId, mrInput());
    const b = await upsertMRWithActionSideEffect(
      taskId,
      actionId,
      mrInput({ repoPath: REPO_B, url: URL_DEV, branch: "feat/api" }),
    );
    expect(b!.mr.version).toBe(1);
    const mrs = await mrsOf(taskId);
    expect(mrs.map((m) => [m.repoPath, m.version])).toEqual([
      [REPO_A, 2],
      [REPO_B, 1],
    ]);
  });
});

describe("upsertMRWithActionSideEffect · 同仓提测 + 联调（目标分支不同）", () => {
  it("各记各的、各自累计 version、互不串", async () => {
    const { taskId, actionId } = await mkTaskWithAction();
    const t1 = await upsertMRWithActionSideEffect(taskId, actionId, mrInput({ targetBranch: "test", url: URL_TEST }));
    const d1 = await upsertMRWithActionSideEffect(taskId, actionId, mrInput({ targetBranch: "dev", url: URL_DEV }));
    expect([t1!.mr.version, d1!.mr.version]).toEqual([1, 1]);

    const t2 = await upsertMRWithActionSideEffect(taskId, actionId, mrInput({ targetBranch: "test", url: URL_TEST }));
    const d2 = await upsertMRWithActionSideEffect(taskId, actionId, mrInput({ targetBranch: "dev", url: URL_DEV }));
    const d3 = await upsertMRWithActionSideEffect(taskId, actionId, mrInput({ targetBranch: "dev", url: URL_DEV }));
    expect([t2!.mr.version, d2!.mr.version, d3!.mr.version]).toEqual([2, 2, 3]);

    const mrs = await mrsOf(taskId);
    expect(mrs).toHaveLength(2);
    const byTarget = Object.fromEntries(mrs.map((m) => [m.targetBranch, m]));
    expect(byTarget.test).toMatchObject({ version: 2, url: URL_TEST });
    expect(byTarget.dev).toMatchObject({ version: 3, url: URL_DEV });
    // 各自保留自己的首次 createdAt（不会因为对方的更新被重置）
    expect(byTarget.test!.createdAt).toBe(t1!.mr.createdAt);
    expect(byTarget.dev!.createdAt).toBe(d1!.mr.createdAt);
  });
});

describe("upsertMRWithActionSideEffect · 老记录缺 targetBranch", () => {
  /** 造一条 v0.8.23 之前的老记录：没有 targetBranch，仓的测试分支配的是 release */
  const seedLegacy = async (taskId: string) => {
    const meta = await readMetaV06(taskId);
    if (!meta) throw new Error("读不到 meta（夹具坏了）");
    meta.repoTestBranches = { [REPO_A]: "release" };
    meta.mrs = [
      {
        repoPath: REPO_A,
        url: URL_TEST,
        title: "旧提测",
        branch: "feat/old",
        status: "open",
        version: 3,
        createdAt: 111,
      },
    ];
    await writeMeta(meta);
  };

  it("目标 = 该仓测试分支 → 更新老记录（version 接着累加、createdAt 保留、补上 targetBranch）", async () => {
    const { taskId, actionId } = await mkTaskWithAction();
    await seedLegacy(taskId);
    const r = await upsertMRWithActionSideEffect(taskId, actionId, mrInput({ targetBranch: "release" }));
    expect(r!.mr).toMatchObject({ version: 4, createdAt: 111, targetBranch: "release" });
    const mrs = await mrsOf(taskId);
    expect(mrs).toHaveLength(1);
    expect(mrs[0]!.targetBranch).toBe("release");
  });

  it("目标 ≠ 该仓测试分支（联调）→ 另起一条，老记录不动", async () => {
    const { taskId, actionId } = await mkTaskWithAction();
    await seedLegacy(taskId);
    const r = await upsertMRWithActionSideEffect(taskId, actionId, mrInput({ targetBranch: "dev", url: URL_DEV }));
    expect(r!.mr.version).toBe(1);
    const mrs = await mrsOf(taskId);
    expect(mrs).toHaveLength(2);
    expect(mrs[0]).toMatchObject({ title: "旧提测", version: 3, createdAt: 111 });
    expect(mrs[1]).toMatchObject({ targetBranch: "dev", version: 1 });
  });
});

describe("upsertMRWithActionSideEffect · 跨 action", () => {
  it("第二个 action 再提测：task.mrs 的 version 接着累加，第一个 action 的快照停在当时的版本", async () => {
    const { taskId, actionId: act1 } = await mkTaskWithAction();
    await upsertMRWithActionSideEffect(taskId, act1, mrInput());
    await patchAction(taskId, act1, { status: "completed" });

    const started = await appendAction(taskId, { type: "ship", userInstruction: "再次提测" });
    const act2 = started!.action.id;
    expect(act2).not.toBe(act1);
    const r = await upsertMRWithActionSideEffect(taskId, act2, mrInput({ lastCommitHash: "ccc333" }));
    expect(r!.mr.version).toBe(2);

    const mrs = await mrsOf(taskId);
    expect(mrs).toHaveLength(1);
    expect(mrs[0]!.version).toBe(2);
    expect((await actionMrsOf(taskId, act1))![0]).toMatchObject({ mrVersion: 1, commitHash: "aaa111" });
    expect((await actionMrsOf(taskId, act2))![0]).toMatchObject({ mrVersion: 2, commitHash: "ccc333" });
  });
});

describe("upsertMRWithActionSideEffect · 拒写（返回 null、磁盘零变化）", () => {
  const snapshot = async (taskId: string, actionId: string) =>
    JSON.stringify({
      mrs: await mrsOf(taskId),
      proj: await actionMrsOf(taskId, actionId) ?? null,
    });

  it("目标 action 已不是 current（迟到写）→ null", async () => {
    const { taskId, actionId: act1 } = await mkTaskWithAction();
    await upsertMRWithActionSideEffect(taskId, act1, mrInput());
    await appendAction(taskId, { type: "ship", userInstruction: "第二个" }); // current 切到 act_2
    const before = await snapshot(taskId, act1);
    const late = await upsertMRWithActionSideEffect(taskId, act1, mrInput({ title: "迟到的" }));
    expect(late).toBeNull();
    expect(await snapshot(taskId, act1)).toBe(before);
  });

  it("current 但不在 running（已完成 / 等 ack）→ null；requireCurrentRunning:false 旁路才放行", async () => {
    const { taskId, actionId } = await mkTaskWithAction();
    await patchAction(taskId, actionId, { status: "awaiting_ack" });
    const before = await snapshot(taskId, actionId);
    expect(await upsertMRWithActionSideEffect(taskId, actionId, mrInput())).toBeNull();
    expect(await snapshot(taskId, actionId)).toBe(before);

    const bypass = await upsertMRWithActionSideEffect(taskId, actionId, mrInput(), undefined, {
      requireCurrentRunning: false,
    });
    expect(bypass).not.toBeNull();
    expect((await mrsOf(taskId))).toHaveLength(1);
  });

  it("caller 闸 isOwner() 为 false → null（锁内复查，不写）", async () => {
    const { taskId, actionId } = await mkTaskWithAction();
    const before = await snapshot(taskId, actionId);
    expect(await upsertMRWithActionSideEffect(taskId, actionId, mrInput(), () => false)).toBeNull();
    expect(await snapshot(taskId, actionId)).toBe(before);
    // 闸放行才写
    expect(await upsertMRWithActionSideEffect(taskId, actionId, mrInput(), () => true)).not.toBeNull();
  });

  it("task 不存在 / action 不存在 → null", async () => {
    const { taskId, actionId } = await mkTaskWithAction();
    expect(await upsertMRWithActionSideEffect("t_not_exist_xyz", actionId, mrInput())).toBeNull();
    expect(await upsertMRWithActionSideEffect(taskId, "act_999", mrInput())).toBeNull();
    expect(await mrsOf(taskId)).toHaveLength(0);
  });
});
