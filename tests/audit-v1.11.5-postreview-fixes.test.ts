/**
 * GPT-6.3 复核发现项的行为级回归测试：
 * - #39：多仓中某仓离线或丢失 .git 时禁止 partial 回退；仅显式 nonGitRepoPaths 允许跳过
 * - #2：HEAD 已跟踪 ignored 文件的仓库保持快路径复用（不重复全量重建）；新出现的 ignored 路径仍触发干净重建
 * - #42：edit-rewind 在正常路径与 refreshRequired 路径均透出 cleanupSkippedRepos 告警
 * - #27：computeCurrentActiveMcpConfigSig 支持显式 settingsOverride，resumeChatSession 写入 mcpConfigSig
 * - #40：persistCheckpointForReply 返回 false 时各调用方打告警并清除 replyEvent.meta.checkpointed
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { editRewindConfirmCopy } from "@/lib/edit-rewind";
import { runEditRewind, type EditRewindFlowDeps } from "@/lib/edit-rewind-flow";
import {
  MAX_REWIND_POINTS,
  buildCheckpointRefManifest,
  captureChatCheckpoint,
  cleanupCheckpointRefsForTask,
  commitStagedCheckpoint,
  discardStagedCheckpoint,
  executeChatRewind,
  filterCheckpointRepoPaths,
  persistCheckpointForReply,
  readRewindPoints,
  snapshotRepoTree,
  stageCheckpointForReply,
  trimCommittedRewindPoints,
} from "@/lib/server/chat-checkpoint";
import { computeCurrentActiveMcpConfigSig } from "@/lib/server/chat-runner";
import {
  createTask,
  readDeletionJournal,
  recoverDeletedTaskArtifacts,
  writeDeletionJournal,
} from "@/lib/server/task-fs";
import { getEventsLogPath, newEventId, readEventIdsForReconcile } from "@/lib/server/task-fs-core";
import {
  subscribeTaskStream,
  writeUserEventAndPublishStrict,
  type TaskStreamEvent,
} from "@/lib/server/task-stream";
import type { Task, TaskEvent } from "@/lib/types";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const initGitRepo = (dir: string): void => {
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@flowship.local"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Flowship Test"], { cwd: dir, stdio: "pipe" });
  writeFileSync(path.join(dir, "README.md"), "hello\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("#39 多仓离线/非 Git 仓的 checkpoint 失败语义", () => {
  it("多仓中某个目录不存在/离线时，captureChatCheckpoint 必须失败并标记 failedRepos（不降级为可回退）", async () => {
    const repoA = makeTempDir("flowship-ckpt-a-");
    initGitRepo(repoA);
    const offlineRepoB = path.join(os.tmpdir(), `flowship-offline-${Date.now()}-${Math.random().toString(36).slice(2)}`);

    const res = await captureChatCheckpoint([repoA, offlineRepoB], { nonGitRepoPaths: [] });
    expect(res.ok).toBe(false);
    expect(res.partial).toBe(true);
    expect(res.repoSnapshots).toHaveLength(1);
    expect(res.failedRepos).toHaveLength(1);
    expect(res.failedRepos?.[0].repoPath).toBe(offlineRepoB);
    expect(res.failedRepos?.[0].error).toContain("离线");
  });

  it("未传 nonGitRepoPaths 的旧调用方遇到不存在目录时同样视为离线失败", async () => {
    const repoA = makeTempDir("flowship-ckpt-legacy-");
    initGitRepo(repoA);
    const offlineRepoB = path.join(os.tmpdir(), `flowship-offline-legacy-${Date.now()}`);

    const res = await captureChatCheckpoint([repoA, offlineRepoB]);
    expect(res.ok).toBe(false);
    expect(res.failedRepos?.map((f) => f.repoPath)).toEqual([offlineRepoB]);
  });

  it("显式位于 nonGitRepoPaths（含尾部斜杠差异）的普通目录允许跳过，其余 git 仓成功时 ok=true", async () => {
    const repoA = makeTempDir("flowship-ckpt-git-");
    initGitRepo(repoA);
    const nonGitDir = makeTempDir("flowship-ckpt-nongit-");

    const res = await captureChatCheckpoint([repoA, `${nonGitDir}/`], {
      nonGitRepoPaths: [nonGitDir],
    });
    expect(res.ok).toBe(true);
    expect(res.failedRepos).toBeUndefined();
    expect(res.repoSnapshots).toHaveLength(1);
    expect(res.repoSnapshots[0].repoPath).toBe(repoA);
  });

  it("原绑定为 git 仓（不在 nonGitRepoPaths）但 .git 丢失时仍判 failedRepos", async () => {
    const repoA = makeTempDir("flowship-ckpt-ok-");
    initGitRepo(repoA);
    const lostGitDir = makeTempDir("flowship-ckpt-lostgit-");

    const res = await captureChatCheckpoint([repoA, lostGitDir], {
      nonGitRepoPaths: [],
    });
    expect(res.ok).toBe(false);
    expect(res.partial).toBe(true);
    expect(res.failedRepos?.map((f) => f.repoPath)).toEqual([lostGitDir]);
  });

  it("真实全 Git 多仓任务（createTask 后 task.nonGitRepoPaths === undefined）丢失 .git 时禁止 partial 回退", async () => {
    const repoA = makeTempDir("flowship-ckpt-real-a-");
    const repoB = makeTempDir("flowship-ckpt-real-b-");
    initGitRepo(repoA);
    initGitRepo(repoB);

    const task = await createTask({
      title: "双 Git 仓测试",
      mode: "chat",
      repoPaths: [repoA, repoB],
    } as never);
    expect(task.nonGitRepoPaths).toBeUndefined();

    // 删除 repoB 的 .git，模拟运行中某仓丢失 .git
    rmSync(path.join(repoB, ".git"), { recursive: true, force: true });

    // 1) 调用方规范化传 task.nonGitRepoPaths ?? []
    const resNormalized = await captureChatCheckpoint(task.repoPaths, {
      nonGitRepoPaths: task.nonGitRepoPaths ?? [],
    });
    expect(resNormalized.ok).toBe(false);
    expect(resNormalized.partial).toBe(true);
    expect(resNormalized.failedRepos?.map((f) => f.repoPath)).toEqual([repoB]);

    // 2) 即使调用方直接传 { nonGitRepoPaths: task.nonGitRepoPaths }（值为 undefined），captureChatCheckpoint 仍按显式空集严格校验
    const resUndefinedProp = await captureChatCheckpoint(task.repoPaths, {
      nonGitRepoPaths: task.nonGitRepoPaths,
    });
    expect(resUndefinedProp.ok).toBe(false);
    expect(resUndefinedProp.partial).toBe(true);
    expect(resUndefinedProp.failedRepos?.map((f) => f.repoPath)).toEqual([repoB]);
  });
});

describe("#2 HEAD 已跟踪 ignored 文件的仓库快照快路径复用", () => {
  it("含 HEAD-tracked ignored 文件的仓库第二次快照走快路径（不触发干净重建），新出现深层 ignored 文件时才退回干净重建", async () => {
    const repo = makeTempDir("flowship-ckpt-ignored-");
    initGitRepo(repo);

    // 构造 HEAD 已跟踪但命中 .gitignore 的经典场景（如 .env / tracked.log）
    writeFileSync(path.join(repo, ".gitignore"), "*.log\n", "utf8");
    writeFileSync(path.join(repo, "tracked.log"), "initial-log\n", "utf8");
    execFileSync("git", ["add", ".gitignore"], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["add", "-f", "tracked.log"], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "track ignored log"], { cwd: repo, stdio: "pipe" });

    const realRepo = realpathSync(repo);
    const getCacheEntry = () =>
      (globalThis as unknown as Record<string, Map<string, unknown> | undefined>)
        .__flowshipCkptIndexCacheV1__?.get(realRepo);

    // 1) 冷建快照
    const snap1 = await snapshotRepoTree(repo);
    expect("treeOid" in snap1).toBe(true);
    if (!("treeOid" in snap1)) return;
    const entry1 = getCacheEntry();
    expect(entry1).toBeDefined();

    // 2) 第二次快照（无新 ignore 变化）：必须命中快路径，缓存条目保持同一引用（未走 runCleanBuild）
    const snap2 = await snapshotRepoTree(repo);
    expect("treeOid" in snap2).toBe(true);
    if (!("treeOid" in snap2)) return;
    expect(snap2.treeOid).toBe(snap1.treeOid);
    const entry2 = getCacheEntry();
    expect(entry2).toBe(entry1);

    // 3) 先加入 sub/temp.tmp 让其进私有索引，再加 sub/.gitignore 忽略 *.tmp：
    //    由于 ignored 集合发生变化，必须退回干净重建（缓存条目更新为新引用），且最终 tree 不含 sub/temp.tmp
    mkdirSync(path.join(repo, "sub"), { recursive: true });
    writeFileSync(path.join(repo, "sub", "temp.tmp"), "scratch\n", "utf8");
    const snapWithTmp = await snapshotRepoTree(repo);
    expect("treeOid" in snapWithTmp).toBe(true);

    writeFileSync(path.join(repo, "sub", ".gitignore"), "*.tmp\n", "utf8");
    const snapAfterIgnore = await snapshotRepoTree(repo);
    expect("treeOid" in snapAfterIgnore).toBe(true);
    if (!("treeOid" in snapAfterIgnore)) return;
    const entry3 = getCacheEntry();
    expect(entry3).not.toBe(entry1);

    const filesInTree = execFileSync(
      "git",
      ["ls-tree", "-r", "--name-only", snapAfterIgnore.treeOid],
      { cwd: repo, encoding: "utf8" },
    )
      .split("\n")
      .filter(Boolean);
    expect(filesInTree).toContain("tracked.log");
    expect(filesInTree).toContain("sub/.gitignore");
    expect(filesInTree).not.toContain("sub/temp.tmp");

    // 4) 删除 HEAD-tracked ignored 文件（tracked.log）后再重新创建同名文件：
    //    重建后的快照必须包含新的 tracked.log 内容，与冷快照等价（防止快路径永久丢文件）
    rmSync(path.join(repo, "tracked.log"));
    const snapDeleted = await snapshotRepoTree(repo);
    expect("treeOid" in snapDeleted).toBe(true);
    writeFileSync(path.join(repo, "tracked.log"), "recreated-v2\n", "utf8");
    const snapRecreated = await snapshotRepoTree(repo);
    expect("treeOid" in snapRecreated).toBe(true);
    if (!("treeOid" in snapRecreated)) return;
    const recreatedFiles = execFileSync(
      "git",
      ["ls-tree", "-r", "--name-only", snapRecreated.treeOid],
      { cwd: repo, encoding: "utf8" },
    )
      .split("\n")
      .filter(Boolean);
    expect(recreatedFiles).toContain("tracked.log");
    const recreatedBlob = execFileSync(
      "git",
      ["show", `${snapRecreated.treeOid}:tracked.log`],
      { cwd: repo, encoding: "utf8" },
    );
    expect(recreatedBlob).toBe("recreated-v2\n");
  });

  it("差分验证：HEAD 已跟踪文件删除并快照后，新增深层 .gitignore 并重建同名文件，热快照与冷快照 treeOid 必须完全一致", async () => {
    const repo = makeTempDir("flowship-ckpt-diff-del-");
    initGitRepo(repo);

    mkdirSync(path.join(repo, "sub"), { recursive: true });
    writeFileSync(path.join(repo, "sub", "a.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "sub/a.ts"], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "track sub/a.ts"], { cwd: repo, stdio: "pipe" });

    const realRepo = realpathSync(repo);
    const cacheMap = (
      globalThis as unknown as Record<string, Map<string, unknown> | undefined>
    ).__flowshipCkptIndexCacheV1__;

    // Case B：先热建缓存 -> 删除 sub/a.ts 并快照（触发热路径后淘汰缓存）-> 新增深层 .gitignore 忽略 a.ts -> 重建 sub/a.ts
    const snapInit = await snapshotRepoTree(repo);
    expect("treeOid" in snapInit).toBe(true);
    expect(cacheMap?.has(realRepo)).toBe(true);

    rmSync(path.join(repo, "sub", "a.ts"));
    const snapDeleted = await snapshotRepoTree(repo);
    expect("treeOid" in snapDeleted).toBe(true);
    expect(cacheMap?.has(realRepo)).toBe(false);

    writeFileSync(path.join(repo, "sub", ".gitignore"), "a.ts\n", "utf8");
    writeFileSync(path.join(repo, "sub", "a.ts"), "export const v = 2;\n", "utf8");

    const snapWarm = await snapshotRepoTree(repo);
    expect("treeOid" in snapWarm).toBe(true);
    if (!("treeOid" in snapWarm)) return;

    // 强制清缓存后做冷快照差分对比
    cacheMap?.delete(realRepo);
    const snapCold = await snapshotRepoTree(repo);
    expect("treeOid" in snapCold).toBe(true);
    if (!("treeOid" in snapCold)) return;

    expect(snapWarm.treeOid).toBe(snapCold.treeOid);
    const content = execFileSync("git", ["show", `${snapWarm.treeOid}:sub/a.ts`], {
      cwd: repo,
      encoding: "utf8",
    });
    expect(content).toBe("export const v = 2;\n");
  });

  it("差分验证：冷建时 HEAD 已跟踪文件已处于删除态，后续新增深层 .gitignore 并重建同名文件，热/冷快照 treeOid 一致", async () => {
    const repo = makeTempDir("flowship-ckpt-diff-colddel-");
    initGitRepo(repo);

    mkdirSync(path.join(repo, "deep"), { recursive: true });
    writeFileSync(path.join(repo, "deep", "target.txt"), "v1\n", "utf8");
    execFileSync("git", ["add", "deep/target.txt"], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "track deep/target.txt"], { cwd: repo, stdio: "pipe" });

    // 首次冷建前已删除
    rmSync(path.join(repo, "deep", "target.txt"));
    const snap1 = await snapshotRepoTree(repo);
    expect("treeOid" in snap1).toBe(true);

    const realRepo = realpathSync(repo);
    const cacheMap = (
      globalThis as unknown as Record<string, Map<string, unknown> | undefined>
    ).__flowshipCkptIndexCacheV1__;
    expect(cacheMap?.has(realRepo)).toBe(false);

    writeFileSync(path.join(repo, "deep", ".gitignore"), "target.txt\n", "utf8");
    writeFileSync(path.join(repo, "deep", "target.txt"), "v2-recreated\n", "utf8");

    const snap2 = await snapshotRepoTree(repo);
    expect("treeOid" in snap2).toBe(true);
    if (!("treeOid" in snap2)) return;

    cacheMap?.delete(realRepo);
    const snapCold = await snapshotRepoTree(repo);
    expect("treeOid" in snapCold).toBe(true);
    if (!("treeOid" in snapCold)) return;

    expect(snap2.treeOid).toBe(snapCold.treeOid);
    const content = execFileSync("git", ["show", `${snap2.treeOid}:deep/target.txt`], {
      cwd: repo,
      encoding: "utf8",
    });
    expect(content).toBe("v2-recreated\n");
  });
});

describe("#42 edit-rewind 透出 cleanupSkippedRepos 告警", () => {
  const makeEv = (id: string, kind: TaskEvent["kind"], text: string): TaskEvent =>
    ({ id, ts: 1, kind, text }) as TaskEvent;

  const makeBaseDeps = (task: Task): EditRewindFlowDeps & {
    warnSpy: ReturnType<typeof vi.fn>;
    errSpy: ReturnType<typeof vi.fn>;
  } => {
    const warnSpy = vi.fn();
    const errSpy = vi.fn();
    return {
      warnSpy,
      errSpy,
      getTask: () => task,
      getTaskId: () => task.id,
      isRunActive: () => false,
      lockHeld: () => false,
      runExclusive: async (_id, fn) => ({ ran: true, value: await fn() }),
      confirm: vi.fn(async () => true),
      stopNow: vi.fn(async () => true),
      rewind: vi.fn(async () => ({ ok: true, task })),
      isConflict: () => false,
      sleep: async () => {},
      onRewound: vi.fn(),
      onTaskUpdate: vi.fn(),
      notify: { info: vi.fn(), success: vi.fn(), error: errSpy, warning: warnSpy },
    };
  };

  it("正常回退路径返回 cleanupSkippedRepos 时弹出 warning", async () => {
    const u1 = makeEv("u1", "user_reply", "你好");
    const a1 = makeEv("a1", "assistant_message", "收到");
    const task = { id: "t-er-1", events: [u1, a1], runStatus: "idle", repoPaths: [] } as unknown as Task;
    const deps = makeBaseDeps(task);
    deps.rewind = vi.fn(async () => ({
      ok: true,
      task: { ...task, events: [] },
      cleanupSkippedRepos: ["/tmp/repo-a"],
    }));

    const out = await runEditRewind(u1, deps);
    expect(out).toBe("ok");
    expect(deps.warnSpy).toHaveBeenCalledTimes(1);
    expect(String(deps.warnSpy.mock.calls[0][0])).toContain("1 个仓库跳过新建文件清理");
  });

  it("refreshRequired 路径返回 cleanupSkippedRepos 时同样弹出 warning", async () => {
    const u1 = makeEv("u1", "user_reply", "你好");
    const a1 = makeEv("a1", "assistant_message", "收到");
    const task = { id: "t-er-2", events: [u1, a1], runStatus: "idle", repoPaths: [] } as unknown as Task;
    const deps = makeBaseDeps(task);
    deps.rewind = vi.fn(async () => ({
      ok: true,
      task: null,
      refreshRequired: true,
      cleanupSkippedRepos: ["/tmp/repo-b"],
    }));

    const out = await runEditRewind(u1, deps);
    expect(out).toBe("ok");
    expect(deps.warnSpy).toHaveBeenCalledTimes(1);
    expect(String(deps.warnSpy.mock.calls[0][0])).toContain("1 个仓库跳过新建文件清理");
  });
});

describe("#27 恢复后的热会话 MCP 配置签名感知", () => {
  it("computeCurrentActiveMcpConfigSig 支持显式 settingsOverride 并精确感知启用的 MCP 变更", () => {
    const s1 = {
      mcpServers: {
        alpha: { url: "https://a.example/mcp" },
        beta: { command: "npx", args: ["-y", "beta@1"] },
      },
    };
    const s2 = {
      mcpServers: {
        alpha: { url: "https://a.example/mcp" },
        beta: { command: "npx", args: ["-y", "beta@2"] },
      },
    };

    const sig1 = computeCurrentActiveMcpConfigSig([], s1);
    const sig2 = computeCurrentActiveMcpConfigSig([], s2);
    expect(sig1).not.toBeNull();
    expect(sig2).not.toBeNull();
    expect(sig1).not.toBe(sig2);

    // 若 beta 被禁用，则 beta 的变更不影响签名
    expect(computeCurrentActiveMcpConfigSig(["beta"], s1)).toBe(
      computeCurrentActiveMcpConfigSig(["beta"], s2),
    );

    // headers / env / cwd 变更也必须反映在摘要签名中，且签名不含明文凭证
    const sAuth1 = {
      mcpServers: {
        alpha: { url: "https://a.example/mcp", headers: { Authorization: "Bearer tok-1" }, env: { API_KEY: "k1" } },
      },
    };
    const sAuth2 = {
      mcpServers: {
        alpha: { url: "https://a.example/mcp", headers: { Authorization: "Bearer tok-2" }, env: { API_KEY: "k1" } },
      },
    };
    const sigAuth1 = computeCurrentActiveMcpConfigSig([], sAuth1);
    const sigAuth2 = computeCurrentActiveMcpConfigSig([], sAuth2);
    expect(sigAuth1).not.toBe(sigAuth2);
    expect(sigAuth1).not.toContain("tok-1");
    expect(sigAuth1).not.toContain("k1");
  });

  it("resumeChatSession 在挂载热会话时写入 mcpConfigSig", () => {
    const runnerSrc = readFileSync(
      path.join(process.cwd(), "src/lib/server/chat-runner.ts"),
      "utf8",
    );
    const resumeIdx = runnerSrc.indexOf("export const resumeChatSession");
    expect(resumeIdx).toBeGreaterThan(-1);
    const resumeSlice = runnerSrc.slice(resumeIdx, resumeIdx + 8000);
    expect(resumeSlice).toContain("mcpConfigSig:");
    expect(resumeSlice).toContain("computeCurrentActiveMcpConfigSig(");
  });
});

describe("#40 persistCheckpointForReply 先落盘再写 user_reply（避免假 checkpointed）", () => {
  it("capture.ok 为 false 时 persistCheckpointForReply 返回 false", async () => {
    const ok = await persistCheckpointForReply("nonexistent-task", "ev-1", {
      ok: false,
      repoSnapshots: [],
      elapsedMsByRepo: {},
      warnings: [],
    });
    expect(ok).toBe(false);
  });

  it("chat-inject / chat-queue-send-now / chat-runner 所有入口均先预生成 eventId 并落盘 checkpoint，不再事后 delete meta.checkpointed", () => {
    for (const rel of [
      "src/lib/server/chat-inject.ts",
      "src/lib/server/chat-queue-send-now.ts",
      "src/lib/server/chat-runner.ts",
    ]) {
      const src = readFileSync(path.join(process.cwd(), rel), "utf8");
      const matches = [...src.matchAll(/stageCheckpointForReply\(/g)];
      expect(matches.length).toBeGreaterThan(0);
      expect(src).toContain("commitStagedCheckpoint(");
      expect(src).toContain("discardStagedCheckpoint(");
      expect(src).toContain("newEventId()");
      expect(src).toContain("if (!checkpointPersisted)");
      expect(src).not.toContain("delete replyEvent.meta.checkpointed");
    }
  });

  it("行为级验证：checkpoints 目录不可写导致 persistCheckpointForReply 失败时，SSE 与 events.jsonl 均不带 checkpointed:true", async () => {
    const repo = makeTempDir("flowship-ckpt-40-");
    initGitRepo(repo);
    const task = await createTask({
      title: "回退点落盘失败测试",
      mode: "chat",
      repoPaths: [repo],
    } as never);

    // 把 checkpoints 路径占成普通文件，强制 persistCheckpointForReply 写 checkpoints/rewind_points.jsonl 失败
    const taskDir = path.dirname(getEventsLogPath(task.id));
    writeFileSync(path.join(taskDir, "checkpoints"), "block-dir", "utf8");

    const capture = await captureChatCheckpoint(task.repoPaths, {
      nonGitRepoPaths: task.nonGitRepoPaths ?? [],
    });
    expect(capture.ok).toBe(true);

    const sseEvents: TaskStreamEvent[] = [];
    const unsubscribe = subscribeTaskStream(task.id, (ev) => {
      sseEvents.push(ev);
    });
    try {
      const preEventId = newEventId();
      const checkpointPersisted = await persistCheckpointForReply(task.id, preEventId, capture);
      expect(checkpointPersisted).toBe(false);

      const meta: Record<string, unknown> = {};
      if (checkpointPersisted) meta.checkpointed = true;
      const ev = await writeUserEventAndPublishStrict(task.id, {
        id: preEventId,
        kind: "user_reply",
        text: "测试消息",
        meta: Object.keys(meta).length > 0 ? meta : undefined,
      });
      expect(ev?.id).toBe(preEventId);
      expect(ev?.meta?.checkpointed).toBeUndefined();

      // 1) SSE 推送帧不含 checkpointed:true
      const sseReply = sseEvents.find(
        (e) => e.kind === "event" && e.event.id === preEventId,
      );
      expect(sseReply).toBeDefined();
      if (sseReply && sseReply.kind === "event") {
        expect(sseReply.event.meta?.checkpointed).toBeUndefined();
      }

      // 2) events.jsonl 落盘行不含 checkpointed:true
      const lines = readFileSync(getEventsLogPath(task.id), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as TaskEvent);
      const persistedReply = lines.find((e) => e.id === preEventId);
      expect(persistedReply).toBeDefined();
      expect(persistedReply?.meta?.checkpointed).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  it("两阶段回退点（第三轮 P2）：已有 20 个有效回退点时，预写第 21 个后因 lease 失效或落盘失败撤销，绝不挤掉任何旧有效点及其 Git ref；仅正式 commit 后才裁剪", async () => {
    const repo = makeTempDir("flowship-r3-p2-repo-");
    initGitRepo(repo);

    const task = await createTask({
      title: "r3-p2-staged-checkpoint",
      mode: "chat",
      repoPaths: [repo],
    } as never);
    tempDirs.push(path.dirname(getEventsLogPath(task.id)));

    const listCheckpointRefs = (): string[] => {
      const out = execFileSync(
        "git",
        ["for-each-ref", "--format=%(refname)", `refs/ai-flow/checkpoints/${task.id}`],
        { cwd: repo, encoding: "utf8" },
      );
      return out.trim() ? out.trim().split("\n").sort() : [];
    };

    // 先写入 MAX_REWIND_POINTS (20) 个已提交的有效回退点，每个点对应不同文件内容与 treeOid
    const committedIds: string[] = [];
    const committedTreeOids: string[] = [];
    for (let i = 1; i <= MAX_REWIND_POINTS; i++) {
      writeFileSync(path.join(repo, "counter.txt"), `v${i}\n`, "utf8");
      const cap = await captureChatCheckpoint([repo]);
      expect(cap.ok).toBe(true);
      const id = `ev_committed_${String(i).padStart(2, "0")}`;
      committedIds.push(id);
      committedTreeOids.push(cap.repoSnapshots[0]!.treeOid);
      expect(await persistCheckpointForReply(task.id, id, cap)).toBe(true);
    }
    expect((await readRewindPoints(task.id)).map((p) => p.eventId)).toEqual(committedIds);
    const baselineRefs = listCheckpointRefs();
    expect(baselineRefs.length).toBe(MAX_REWIND_POINTS);

    // 1) 预写第 21 个点，模拟 lease 失效后调用 discardStagedCheckpoint
    writeFileSync(path.join(repo, "counter.txt"), "v21_lease_lost\n", "utf8");
    const cap21a = await captureChatCheckpoint([repo]);
    expect(cap21a.ok).toBe(true);
    const abortedId1 = "ev_aborted_lease";
    expect(await stageCheckpointForReply(task.id, abortedId1, cap21a)).toBe(true);
    // 预写阶段尚未裁剪：20 个旧点 + 1 个 pending 点都在，且第 1 个旧点的 ref 未被删除
    const duringStage = await readRewindPoints(task.id);
    expect(duringStage.length).toBe(MAX_REWIND_POINTS + 1);
    expect(duringStage.find((p) => p.eventId === abortedId1)?.pending).toBe(true);
    expect(listCheckpointRefs()).toContain(
      `refs/ai-flow/checkpoints/${task.id}/${committedTreeOids[0]}`,
    );

    await discardStagedCheckpoint(task.id, abortedId1);
    expect((await readRewindPoints(task.id)).map((p) => p.eventId)).toEqual(committedIds);
    expect(listCheckpointRefs()).toEqual(baselineRefs);

    // 2) 再次预写第 21 个点，模拟 writeUserEventAndPublishStrict 抛错后调用 discardStagedCheckpoint
    writeFileSync(path.join(repo, "counter.txt"), "v21_persist_fail\n", "utf8");
    const cap21b = await captureChatCheckpoint([repo]);
    expect(cap21b.ok).toBe(true);
    const abortedId2 = "ev_aborted_persist_fail";
    expect(await stageCheckpointForReply(task.id, abortedId2, cap21b)).toBe(true);
    await discardStagedCheckpoint(task.id, abortedId2);
    expect((await readRewindPoints(task.id)).map((p) => p.eventId)).toEqual(committedIds);
    expect(listCheckpointRefs()).toEqual(baselineRefs);

    // 3) 真正重试成功：stage -> commit 后才正式转正并恰好裁剪最旧的第 1 个点
    writeFileSync(path.join(repo, "counter.txt"), "v21_committed\n", "utf8");
    const cap21c = await captureChatCheckpoint([repo]);
    expect(cap21c.ok).toBe(true);
    const finalId = "ev_committed_21";
    const finalTreeOid = cap21c.repoSnapshots[0]!.treeOid;
    expect(await stageCheckpointForReply(task.id, finalId, cap21c)).toBe(true);
    await commitStagedCheckpoint(task.id, finalId);

    const afterCommit = await readRewindPoints(task.id);
    expect(afterCommit.map((p) => p.eventId)).toEqual([...committedIds.slice(1), finalId]);
    expect(afterCommit.find((p) => p.eventId === finalId)?.pending).toBeUndefined();
    const finalRefs = listCheckpointRefs();
    expect(finalRefs.length).toBe(MAX_REWIND_POINTS);
    expect(finalRefs).not.toContain(`refs/ai-flow/checkpoints/${task.id}/${committedTreeOids[0]}`);
    expect(finalRefs).toContain(`refs/ai-flow/checkpoints/${task.id}/${finalTreeOid}`);
  }, 30_000);

  it("第四轮 P2：trimCommittedRewindPoints 严格保持原时间顺序；A 转正写盘失败后提交 B 并回退到 B，仍完整保留更早消息 A 的事件、检查点索引与 Git ref（并清理无事件孤儿）", async () => {
    // 1) 纯函数顺序不变式：[A(pending), B(committed)] 绝不重排成 [B, A]
    const ordered = trimCommittedRewindPoints([
      { eventId: "ev_A", createdAt: 1, repoSnapshots: [], pending: true },
      { eventId: "ev_B", createdAt: 2, repoSnapshots: [] },
    ]);
    expect(ordered.kept.map((p) => p.eventId)).toEqual(["ev_A", "ev_B"]);
    expect(ordered.discarded).toEqual([]);

    // 2) 真实任务 + 真实 Git 仓端到端故障恢复验证
    const repo = makeTempDir("flowship-r4-p2-repo-");
    initGitRepo(repo);
    const task = await createTask({
      title: "r4-p2-commit-failure-order",
      mode: "chat",
      repoPaths: [repo],
    } as never);
    const taskDir = path.dirname(getEventsLogPath(task.id));
    tempDirs.push(taskDir);

    const listCheckpointRefs = (): string[] => {
      const out = execFileSync(
        "git",
        ["for-each-ref", "--format=%(refname)", `refs/ai-flow/checkpoints/${task.id}`],
        { cwd: repo, encoding: "utf8" },
      );
      return out.trim() ? out.trim().split("\n").sort() : [];
    };

    // 消息 A：快照并 stage，随后写入 user_reply 事件到 events.jsonl
    writeFileSync(path.join(repo, "file.txt"), "state_before_A\n", "utf8");
    const capA = await captureChatCheckpoint([repo]);
    expect(capA.ok).toBe(true);
    const treeA = capA.repoSnapshots[0]!.treeOid;
    const eventIdA = newEventId();
    expect(await stageCheckpointForReply(task.id, eventIdA, capA)).toBe(true);
    const evA = await writeUserEventAndPublishStrict(task.id, {
      id: eventIdA,
      kind: "user_reply",
      text: "消息 A",
      meta: { checkpointed: true },
    });
    expect(evA?.id).toBe(eventIdA);

    // 注入 A 的转正写盘失败：临时把 checkpoints/rewind_points.jsonl 所在目录设为只读（或模拟 commit 失败后清理 active 状态）
    const { chmodSync } = await import("node:fs");
    const ckptDir = path.join(taskDir, "checkpoints");
    chmodSync(ckptDir, 0o555);
    try {
      await commitStagedCheckpoint(task.id, eventIdA);
    } finally {
      chmodSync(ckptDir, 0o755);
    }
    // 确认 A 确实仍为 pending: true（转正写盘失败）
    const afterAFail = await readRewindPoints(task.id);
    expect(afterAFail.find((p) => p.eventId === eventIdA)?.pending).toBe(true);

    // 额外注入一条无对应事件的残留孤儿 pending 点（模拟此前崩溃遗留）
    writeFileSync(path.join(repo, "file.txt"), "state_orphan\n", "utf8");
    const capOrphan = await captureChatCheckpoint([repo]);
    expect(capOrphan.ok).toBe(true);
    const treeOrphan = capOrphan.repoSnapshots[0]!.treeOid;
    const orphanId = "ev_orphan_crash";
    expect(await stageCheckpointForReply(task.id, orphanId, capOrphan)).toBe(true);
    // 模拟崩溃后孤儿不在 active 集合：直接让一次无效 discard/重启态——用只读目录让 discard 失败但不影响 active 清理
    chmodSync(ckptDir, 0o555);
    try {
      await discardStagedCheckpoint(task.id, orphanId);
    } finally {
      chmodSync(ckptDir, 0o755);
    }
    expect((await readRewindPoints(task.id)).some((p) => p.eventId === orphanId)).toBe(true);

    // 恢复后提交消息 B：stage -> 写 user_reply -> commitStagedCheckpoint
    writeFileSync(path.join(repo, "file.txt"), "state_before_B\n", "utf8");
    const capB = await captureChatCheckpoint([repo]);
    expect(capB.ok).toBe(true);
    const eventIdB = newEventId();
    expect(await stageCheckpointForReply(task.id, eventIdB, capB)).toBe(true);
    const evB = await writeUserEventAndPublishStrict(task.id, {
      id: eventIdB,
      kind: "user_reply",
      text: "消息 B",
      meta: { checkpointed: true },
    });
    expect(evB?.id).toBe(eventIdB);
    await commitStagedCheckpoint(task.id, eventIdB);

    // 验证：A 已原地补转正且位于 B 之前，无事件孤儿点已被清理且其 Git ref 已被 prune
    const pointsBeforeRewind = await readRewindPoints(task.id);
    expect(pointsBeforeRewind.map((p) => p.eventId)).toEqual([eventIdA, eventIdB]);
    expect(pointsBeforeRewind[0]?.pending).toBeUndefined();
    expect(pointsBeforeRewind[1]?.pending).toBeUndefined();
    expect(listCheckpointRefs()).not.toContain(`refs/ai-flow/checkpoints/${task.id}/${treeOrphan}`);

    // 修改工作区文件，再回退到消息 B
    writeFileSync(path.join(repo, "file.txt"), "state_after_B\n", "utf8");
    const rewindRes = await executeChatRewind(task.id, eventIdB, {
      closeSession: () => {},
      isRunActive: () => false,
      isQueueDraining: () => false,
      appendInfoEvent: async () => null,
      getTask: async () => task,
    });
    expect(rewindRes.ok).toBe(true);

    // 关键断言：回退到 B 后，更早的消息 A 的事件、检查点索引与 Git ref 全部完好保留
    const remainingEvents = readFileSync(getEventsLogPath(task.id), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as TaskEvent);
    expect(remainingEvents.some((e) => e.id === eventIdA)).toBe(true);
    expect(remainingEvents.some((e) => e.id === eventIdB)).toBe(false);

    const remainingPoints = await readRewindPoints(task.id);
    expect(remainingPoints.some((p) => p.eventId === eventIdA)).toBe(true);
    expect(remainingPoints.some((p) => p.eventId === eventIdB)).toBe(false);
    expect(listCheckpointRefs()).toContain(`refs/ai-flow/checkpoints/${task.id}/${treeA}`);
  });

  it("第五轮 P2：events.jsonl 存在损坏 JSON 行或未闭合尾行时，对账仅转正确认存在的事件，绝不误删未知 pending 暂存点及其 Git ref", async () => {
    const repo = makeTempDir("flowship-r5-p2-corrupt-");
    initGitRepo(repo);
    const task = await createTask({
      title: "r5-p2-incomplete-events",
      mode: "chat",
      repoPaths: [repo],
    } as never);
    const eventsPath = getEventsLogPath(task.id);
    const taskDir = path.dirname(eventsPath);
    tempDirs.push(taskDir);

    const listCheckpointRefs = (): string[] => {
      const out = execFileSync(
        "git",
        ["for-each-ref", "--format=%(refname)", `refs/ai-flow/checkpoints/${task.id}`],
        { cwd: repo, encoding: "utf8" },
      );
      return out.trim() ? out.trim().split("\n").sort() : [];
    };

    // 1) 构造两个残留的 stale pending 点：evConfirmed（日志里有有效行）与 evUnknown（日志里该行损坏）
    writeFileSync(path.join(repo, "doc.txt"), "state_confirmed\n", "utf8");
    const capConfirmed = await captureChatCheckpoint([repo]);
    expect(capConfirmed.ok).toBe(true);
    const treeConfirmed = capConfirmed.repoSnapshots[0]!.treeOid;
    const evConfirmedId = newEventId();
    expect(await stageCheckpointForReply(task.id, evConfirmedId, capConfirmed)).toBe(true);
    await writeUserEventAndPublishStrict(task.id, {
      id: evConfirmedId,
      kind: "user_reply",
      text: "已确认消息",
      meta: { checkpointed: true },
    });

    writeFileSync(path.join(repo, "doc.txt"), "state_unknown\n", "utf8");
    const capUnknown = await captureChatCheckpoint([repo]);
    expect(capUnknown.ok).toBe(true);
    const treeUnknown = capUnknown.repoSnapshots[0]!.treeOid;
    const evUnknownId = newEventId();
    expect(await stageCheckpointForReply(task.id, evUnknownId, capUnknown)).toBe(true);

    // 通过只读 checkpoints 目录让两次 commit 落盘失败，留下两个不在 active 集合中的 stale pending 点
    const ckptDir = path.join(taskDir, "checkpoints");
    chmodSync(ckptDir, 0o555);
    try {
      await commitStagedCheckpoint(task.id, evConfirmedId);
      await commitStagedCheckpoint(task.id, evUnknownId);
    } finally {
      chmodSync(ckptDir, 0o755);
    }

    // 场景 A：向 events.jsonl 写入损坏 JSON 行
    const validEventsPrefix = readFileSync(eventsPath, "utf8");
    appendFileSync(eventsPath, "{corrupt-json-line\n", "utf8");
    const snapCorrupt = await readEventIdsForReconcile(task.id);
    expect(snapCorrupt.complete).toBe(false);
    expect(snapCorrupt.eventIds.has(evConfirmedId)).toBe(true);

    // 触发一次新的 stage + commit，驱动对账
    writeFileSync(path.join(repo, "doc.txt"), "state_next_1\n", "utf8");
    const capNext1 = await captureChatCheckpoint([repo]);
    expect(capNext1.ok).toBe(true);
    const evNext1 = newEventId();
    expect(await stageCheckpointForReply(task.id, evNext1, capNext1)).toBe(true);
    await commitStagedCheckpoint(task.id, evNext1);

    const pointsAfterCorrupt = await readRewindPoints(task.id);
    // 已确认的 evConfirmed 被原地转正
    const ptConfirmed = pointsAfterCorrupt.find((p) => p.eventId === evConfirmedId);
    expect(ptConfirmed).toBeDefined();
    expect(ptConfirmed?.pending).toBeUndefined();
    // 未知的 evUnknown 仍保留 pending，索引与 Git ref 均未被删除
    const ptUnknownAfterCorrupt = pointsAfterCorrupt.find((p) => p.eventId === evUnknownId);
    expect(ptUnknownAfterCorrupt?.pending).toBe(true);
    expect(listCheckpointRefs()).toContain(`refs/ai-flow/checkpoints/${task.id}/${treeConfirmed}`);
    expect(listCheckpointRefs()).toContain(`refs/ai-flow/checkpoints/${task.id}/${treeUnknown}`);

    // 场景 B：events.jsonl 末尾是未闭合半行（无换行符）
    writeFileSync(
      eventsPath,
      `${validEventsPrefix}{"id":"${evUnknownId}","kind":"user_`,
      "utf8",
    );
    const snapTrunc = await readEventIdsForReconcile(task.id);
    expect(snapTrunc.complete).toBe(false);

    writeFileSync(path.join(repo, "doc.txt"), "state_next_2\n", "utf8");
    const capNext2 = await captureChatCheckpoint([repo]);
    expect(capNext2.ok).toBe(true);
    const evNext2 = newEventId();
    expect(await stageCheckpointForReply(task.id, evNext2, capNext2)).toBe(true);
    await commitStagedCheckpoint(task.id, evNext2);

    const pointsAfterTrunc = await readRewindPoints(task.id);
    expect(pointsAfterTrunc.find((p) => p.eventId === evUnknownId)?.pending).toBe(true);
    expect(listCheckpointRefs()).toContain(`refs/ai-flow/checkpoints/${task.id}/${treeUnknown}`);
  });

  it("第五轮 P2：events.jsonl 发生 EACCES 权限不可读时不误删有效 pending 点与 Git ref，恢复可读后正常转正并清理真正孤儿", async () => {
    const repo = makeTempDir("flowship-r5-p2-eacces-");
    initGitRepo(repo);
    const task = await createTask({
      title: "r5-p2-eacces",
      mode: "chat",
      repoPaths: [repo],
    } as never);
    const eventsPath = getEventsLogPath(task.id);
    const taskDir = path.dirname(eventsPath);
    tempDirs.push(taskDir);

    const listCheckpointRefs = (): string[] => {
      const out = execFileSync(
        "git",
        ["for-each-ref", "--format=%(refname)", `refs/ai-flow/checkpoints/${task.id}`],
        { cwd: repo, encoding: "utf8" },
      );
      return out.trim() ? out.trim().split("\n").sort() : [];
    };

    // 写入一条已落盘的 stale pending 点（evValid）+ 一条真正无事件的孤儿 pending 点（evOrphan）
    writeFileSync(path.join(repo, "a.txt"), "valid\n", "utf8");
    const capValid = await captureChatCheckpoint([repo]);
    expect(capValid.ok).toBe(true);
    const treeValid = capValid.repoSnapshots[0]!.treeOid;
    const evValidId = newEventId();
    expect(await stageCheckpointForReply(task.id, evValidId, capValid)).toBe(true);
    await writeUserEventAndPublishStrict(task.id, {
      id: evValidId,
      kind: "user_reply",
      text: "有效消息",
      meta: { checkpointed: true },
    });

    writeFileSync(path.join(repo, "a.txt"), "orphan\n", "utf8");
    const capOrphan = await captureChatCheckpoint([repo]);
    expect(capOrphan.ok).toBe(true);
    const treeOrphan = capOrphan.repoSnapshots[0]!.treeOid;
    const evOrphanId = "ev_real_orphan_r5";
    expect(await stageCheckpointForReply(task.id, evOrphanId, capOrphan)).toBe(true);

    const ckptDir = path.join(taskDir, "checkpoints");
    chmodSync(ckptDir, 0o555);
    try {
      await commitStagedCheckpoint(task.id, evValidId);
      await discardStagedCheckpoint(task.id, evOrphanId);
    } finally {
      chmodSync(ckptDir, 0o755);
    }

    // 把 events.jsonl 设为不可读（EACCES）
    chmodSync(eventsPath, 0o000);
    try {
      const snapDenied = await readEventIdsForReconcile(task.id);
      expect(snapDenied.complete).toBe(false);
      expect(snapDenied.eventIds.size).toBe(0);

      // EACCES 期间触发对账：两个 pending 点和它们的 Git ref 均必须完好保留
      writeFileSync(path.join(repo, "a.txt"), "during_eacces\n", "utf8");
      const capDuring = await captureChatCheckpoint([repo]);
      expect(capDuring.ok).toBe(true);
      const evDuringId = newEventId();
      expect(await stageCheckpointForReply(task.id, evDuringId, capDuring)).toBe(true);
      await commitStagedCheckpoint(task.id, evDuringId);

      const pointsDuring = await readRewindPoints(task.id);
      expect(pointsDuring.find((p) => p.eventId === evValidId)?.pending).toBe(true);
      expect(pointsDuring.find((p) => p.eventId === evOrphanId)?.pending).toBe(true);
      const refsDuring = listCheckpointRefs();
      expect(refsDuring).toContain(`refs/ai-flow/checkpoints/${task.id}/${treeValid}`);
      expect(refsDuring).toContain(`refs/ai-flow/checkpoints/${task.id}/${treeOrphan}`);
    } finally {
      chmodSync(eventsPath, 0o644);
    }

    // 恢复可读后再次触发对账：evValid 转正并保留 ref，evOrphan 确认孤儿被清理且 prune ref
    writeFileSync(path.join(repo, "a.txt"), "after_recover\n", "utf8");
    const capAfter = await captureChatCheckpoint([repo]);
    expect(capAfter.ok).toBe(true);
    const evAfterId = newEventId();
    expect(await stageCheckpointForReply(task.id, evAfterId, capAfter)).toBe(true);
    await commitStagedCheckpoint(task.id, evAfterId);

    const pointsAfter = await readRewindPoints(task.id);
    const ptValid = pointsAfter.find((p) => p.eventId === evValidId);
    expect(ptValid).toBeDefined();
    expect(ptValid?.pending).toBeUndefined();
    expect(pointsAfter.some((p) => p.eventId === evOrphanId)).toBe(false);

    const refsAfter = listCheckpointRefs();
    expect(refsAfter).toContain(`refs/ai-flow/checkpoints/${task.id}/${treeValid}`);
    expect(refsAfter).not.toContain(`refs/ai-flow/checkpoints/${task.id}/${treeOrphan}`);
  });

  it("第六轮 P1（#39）：Git 仓与普通目录混合绑定时，完整生命周期 createTask → 打点 → 修改文件 → executeChatRewind 恢复 Git 仓且保留普通目录，且删除任务清理 ref 成功；原 Git 仓丢失 .git 仍阻断回退", async () => {
    const gitRepo = makeTempDir("flowship-r6-p1-git-");
    initGitRepo(gitRepo);
    const normalDir = makeTempDir("flowship-r6-p1-normal-");
    writeFileSync(path.join(gitRepo, "code.txt"), "git-v1\n", "utf8");
    writeFileSync(path.join(normalDir, "notes.txt"), "normal-v1\n", "utf8");

    const task = await createTask({
      title: "r6-p1-mixed-git-nongit",
      mode: "chat",
      repoPaths: [gitRepo, normalDir],
    } as never);
    tempDirs.push(path.dirname(getEventsLogPath(task.id)));
    expect(task.nonGitRepoPaths).toEqual([normalDir]);

    // 1) 打点并提交消息
    const cap = await captureChatCheckpoint(task.repoPaths, {
      nonGitRepoPaths: task.nonGitRepoPaths ?? [],
    });
    expect(cap.ok).toBe(true);
    expect(cap.repoSnapshots.map((s) => s.repoPath)).toEqual([gitRepo]);

    const evId = newEventId();
    expect(await stageCheckpointForReply(task.id, evId, cap)).toBe(true);
    await writeUserEventAndPublishStrict(task.id, {
      id: evId,
      kind: "user_reply",
      text: "修改代码",
      meta: { checkpointed: true },
    });
    await commitStagedCheckpoint(task.id, evId);

    // 2) 同时修改 Git 仓与普通目录
    writeFileSync(path.join(gitRepo, "code.txt"), "git-v2-dirty\n", "utf8");
    writeFileSync(path.join(normalDir, "notes.txt"), "normal-v2-untouched\n", "utf8");

    // 3) 执行真实 executeChatRewind：不得因普通目录报「不是 git 仓」失败
    const rewindRes = await executeChatRewind(task.id, evId, {
      closeSession: () => {},
      isRunActive: () => false,
      isQueueDraining: () => false,
      appendInfoEvent: async () => null,
      getTask: async () => task,
    });
    expect(rewindRes.ok).toBe(true);
    expect(readFileSync(path.join(gitRepo, "code.txt"), "utf8")).toBe("git-v1\n");
    expect(readFileSync(path.join(normalDir, "notes.txt"), "utf8")).toBe("normal-v2-untouched\n");
    const pointsAfter = await readRewindPoints(task.id);
    const safetyPt = pointsAfter.find((p) => p.kind === "pre_rewind");
    expect(safetyPt?.repoSnapshots.map((s) => s.repoPath)).toEqual([gitRepo]);

    // 4) 任务删除路径：buildCheckpointRefManifest / cleanupCheckpointRefsForTask 也必须跳过普通目录并全部成功
    const manifestRes = await buildCheckpointRefManifest(task.id);
    expect(manifestRes.ok).toBe(true);
    if (manifestRes.ok) {
      expect(manifestRes.manifest.checkpointRefs.map((e) => e.repoPath)).toEqual([gitRepo]);
      const cleaned = await cleanupCheckpointRefsForTask(task.id, manifestRes.manifest);
      expect(cleaned.allSucceeded).toBe(true);
    }

    // 5) 反向守卫：原本是双 Git 仓（nonGitRepoPaths 为空）若其中一仓丢失 .git，executeChatRewind 必须阻断
    const gitA = makeTempDir("flowship-r6-p1-dual-a-");
    const gitB = makeTempDir("flowship-r6-p1-dual-b-");
    initGitRepo(gitA);
    initGitRepo(gitB);
    const dualTask = await createTask({
      title: "r6-p1-dual-git-lost",
      mode: "chat",
      repoPaths: [gitA, gitB],
    } as never);
    tempDirs.push(path.dirname(getEventsLogPath(dualTask.id)));
    const dualCap = await captureChatCheckpoint(dualTask.repoPaths, {
      nonGitRepoPaths: dualTask.nonGitRepoPaths ?? [],
    });
    expect(dualCap.ok).toBe(true);
    const dualEvId = newEventId();
    expect(await stageCheckpointForReply(dualTask.id, dualEvId, dualCap)).toBe(true);
    await writeUserEventAndPublishStrict(dualTask.id, {
      id: dualEvId,
      kind: "user_reply",
      text: "双仓消息",
      meta: { checkpointed: true },
    });
    await commitStagedCheckpoint(dualTask.id, dualEvId);

    // 运行中删除 gitB 的 .git（不在 nonGitRepoPaths 中）
    rmSync(path.join(gitB, ".git"), { recursive: true, force: true });
    await expect(
      executeChatRewind(dualTask.id, dualEvId, {
        closeSession: () => {},
        isRunActive: () => false,
        isQueueDraining: () => false,
        appendInfoEvent: async () => null,
        getTask: async () => dualTask,
      }),
    ).rejects.toMatchObject({ code: "restore_failed" });

    // 6) 确认文案：混合绑定时提示普通目录不参与文件回退，纯 Git 仓不附加该说明
    const copyWithNonGit = editRewindConfirmCopy(
      {
        eventId: evId,
        restoresFiles: true,
        laterUserTurns: 0,
        removedEventCount: 1,
        needsStop: false,
        needsConfirm: true,
      },
      { repoBound: true, hasNonGitRepos: true },
    );
    expect(copyWithNonGit.description).toContain("已绑定的普通目录不参与文件回退，保持原样");
    const copyGitOnly = editRewindConfirmCopy(
      {
        eventId: evId,
        restoresFiles: true,
        laterUserTurns: 0,
        removedEventCount: 1,
        needsStop: false,
        needsConfirm: true,
      },
      { repoBound: true, hasNonGitRepos: false },
    );
    expect(copyGitOnly.description).not.toContain("普通目录");
  });

  it("第六轮 P2（#40）：events.jsonl 不完整且回退点已满额（20 条已提交 + 1 条未知 pending 分别在下标 0 和下标 1）时，执行 executeChatRewind 绝不误删未知 pending 或最旧有效历史点及其 Git ref", async () => {
    const runFullQuotaIncompleteRewindCase = async (pendingPosition: "index0" | "index1") => {
      const repo = makeTempDir(`flowship-r6-p2-${pendingPosition}-`);
      initGitRepo(repo);
      const task = await createTask({
        title: `r6-p2-full-quota-${pendingPosition}`,
        mode: "chat",
        repoPaths: [repo],
      } as never);
      const eventsPath = getEventsLogPath(task.id);
      const taskDir = path.dirname(eventsPath);
      tempDirs.push(taskDir);

      const listCheckpointRefs = (): string[] => {
        const out = execFileSync(
          "git",
          ["for-each-ref", "--format=%(refname)", `refs/ai-flow/checkpoints/${task.id}`],
          { cwd: repo, encoding: "utf8" },
        );
        return out.trim() ? out.trim().split("\n").sort() : [];
      };

      const committedIds: string[] = [];
      const committedTrees: string[] = [];

      const addCommitted = async (idx: number) => {
        writeFileSync(path.join(repo, "seq.txt"), `committed-${idx}\n`, "utf8");
        const cap = await captureChatCheckpoint([repo]);
        expect(cap.ok).toBe(true);
        const evId = `ev_r6_${pendingPosition}_c${String(idx).padStart(2, "0")}`;
        expect(await stageCheckpointForReply(task.id, evId, cap)).toBe(true);
        await writeUserEventAndPublishStrict(task.id, {
          id: evId,
          kind: "user_reply",
          text: `msg-${idx}`,
          meta: { checkpointed: true },
        });
        await commitStagedCheckpoint(task.id, evId);
        committedIds.push(evId);
        committedTrees.push(cap.repoSnapshots[0]!.treeOid);
      };

      let unknownPendingId = "";
      let unknownPendingTree = "";
      const addUnknownPending = async () => {
        writeFileSync(path.join(repo, "seq.txt"), `unknown-pending-${pendingPosition}\n`, "utf8");
        const cap = await captureChatCheckpoint([repo]);
        expect(cap.ok).toBe(true);
        unknownPendingId = `ev_r6_${pendingPosition}_pending_unknown`;
        unknownPendingTree = cap.repoSnapshots[0]!.treeOid;
        expect(await stageCheckpointForReply(task.id, unknownPendingId, cap)).toBe(true);
        // 模拟转正失败留下 stale pending
        const ckptDir = path.join(taskDir, "checkpoints");
        chmodSync(ckptDir, 0o555);
        try {
          await commitStagedCheckpoint(task.id, unknownPendingId);
        } finally {
          chmodSync(ckptDir, 0o755);
        }
      };

      // 先在 events.jsonl 里放入一条坏行，保证后续添加过程中对账不会清掉 unknownPending
      appendFileSync(eventsPath, "{corrupt-r6-line\n", "utf8");

      if (pendingPosition === "index0") {
        await addUnknownPending();
        for (let i = 1; i <= MAX_REWIND_POINTS; i++) {
          await addCommitted(i);
        }
      } else {
        await addCommitted(1);
        await addUnknownPending();
        for (let i = 2; i <= MAX_REWIND_POINTS; i++) {
          await addCommitted(i);
        }
      }

      const beforeRewind = await readRewindPoints(task.id);
      expect(beforeRewind).toHaveLength(MAX_REWIND_POINTS + 1);
      expect(beforeRewind[pendingPosition === "index0" ? 0 : 1]?.eventId).toBe(unknownPendingId);
      expect(beforeRewind[pendingPosition === "index0" ? 0 : 1]?.pending).toBe(true);

      // 回退到第 20 条已提交检查点（keptPoints = 19 条历史已提交 + 1 条未知 pending + 1 条 pre_rewind = 21 条，其中已提交恰好 20 条）
      const targetId = committedIds[MAX_REWIND_POINTS - 1]!;
      writeFileSync(path.join(repo, "seq.txt"), "dirty-after-20\n", "utf8");
      const res = await executeChatRewind(task.id, targetId, {
        closeSession: () => {},
        isRunActive: () => false,
        isQueueDraining: () => false,
        appendInfoEvent: async () => null,
        getTask: async () => task,
      });
      expect(res.ok).toBe(true);

      const afterRewind = await readRewindPoints(task.id);
      const afterIds = afterRewind.map((p) => p.eventId);
      // 19 条历史已提交 + 1 条未知 pending + 1 条 safety 点 = 21 条，一个都不能少
      expect(afterRewind).toHaveLength(MAX_REWIND_POINTS + 1);
      expect(afterIds).toContain(unknownPendingId);
      expect(afterIds).toContain(committedIds[0]!);
      expect(afterRewind.some((p) => p.kind === "pre_rewind")).toBe(true);
      expect(afterIds).not.toContain(targetId);

      // Git ref 同样全部保留（未知 pending 与最旧有效点 committedIds[0] 均未被 prune）
      const refsAfter = listCheckpointRefs();
      expect(refsAfter).toContain(`refs/ai-flow/checkpoints/${task.id}/${unknownPendingTree}`);
      expect(refsAfter).toContain(`refs/ai-flow/checkpoints/${task.id}/${committedTrees[0]}`);
    };

    await runFullQuotaIncompleteRewindCase("index0");
    await runFullQuotaIncompleteRewindCase("index1");
  }, 30_000);

  it("第六轮 P1 加固（#39）：filterCheckpointRepoPaths 排除 nonGitRepoPaths（含尾斜杠归一），混合绑定任务的 manifestPending 删除日志重启恢复不被普通目录阻塞", async () => {
    const gitRepo = makeTempDir("flowship-r6-dj-git-");
    initGitRepo(gitRepo);
    const normalDir = makeTempDir("flowship-r6-dj-normal-");

    // 1) filterCheckpointRepoPaths 精确剔除 nonGitRepoPaths（容忍尾斜杠差异）
    const filtered = await filterCheckpointRepoPaths([gitRepo, `${normalDir}/`], [normalDir]);
    expect(filtered).toEqual([gitRepo]);

    // 2) 真实混合绑定任务 + manifestPending deletion journal：仅含 Git 仓快照时 boot 恢复可清完 ref 并移除 journal
    const task = await createTask({
      title: "r6-dj-mixed-recovery",
      mode: "chat",
      repoPaths: [gitRepo, normalDir],
    } as never);
    const taskDir = path.dirname(getEventsLogPath(task.id));
    tempDirs.push(taskDir);

    const cap = await captureChatCheckpoint(task.repoPaths, {
      nonGitRepoPaths: task.nonGitRepoPaths ?? [],
    });
    expect(cap.ok).toBe(true);
    const evId = newEventId();
    expect(await stageCheckpointForReply(task.id, evId, cap)).toBe(true);
    await commitStagedCheckpoint(task.id, evId);

    // 模拟删除过程中 taskDir 已删、journal 留下 manifestPending + 过滤后的 repoPaths
    rmSync(taskDir, { recursive: true, force: true });
    await writeDeletionJournal(task.id, {
      deletedAt: Date.now(),
      checkpointRefs: [],
      phase: "committed",
      manifestPending: true,
      repoPaths: await filterCheckpointRepoPaths(task.repoPaths, task.nonGitRepoPaths),
    });

    await recoverDeletedTaskArtifacts(task.id);
    const journalAfter = await readDeletionJournal(task.id);
    expect(journalAfter.kind).toBe("absent");
  });
});
