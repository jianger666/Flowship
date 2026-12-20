import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  captureChatCheckpoint,
  executeChatEditRewind,
  restoreRepoTree,
  snapshotRepoTree,
} from "@/lib/server/chat-checkpoint";
import {
  __resetDesktopOpenSessionsForTest,
  hasOpenDesktopSession,
  markDesktopSessionOpen,
} from "@/lib/server/desktop/open-sessions";
import { endDesktopSessionForTaskIfOpen } from "@/lib/server/desktop/tools";
import { appendEvent, createTask, deleteTask, getTask } from "@/lib/server/task-fs";

const REPO_ROOT = path.resolve(__dirname, "..");
const readSrc = (rel: string) => readFileSync(path.join(REPO_ROOT, rel), "utf-8");

const initGitRepo = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@flowship.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Flowship Test"], { cwd: dir });
  writeFileSync(path.join(dir, "base.txt"), "base\n", "utf-8");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
};

describe("audit v1.11.5 Batch 2 回归测试", () => {
  describe("#41 带前导空白的文件名在 checkpoint 回退清理时不被 trim 破坏", () => {
    it("首个新增未跟踪文件名前带空格时，回退后精确清理且不误伤同名无空格文件", async () => {
      const tmp = mkdtempSync(path.join(os.tmpdir(), "flowship-ckpt-leadspace-"));
      try {
        initGitRepo(tmp);
        writeFileSync(path.join(tmp, "note.txt"), "keep-me\n", "utf-8");
        const snapBefore = await snapshotRepoTree(tmp);
        expect("treeOid" in snapBefore).toBe(true);
        if (!("treeOid" in snapBefore)) return;

        // 模拟回合中新建了一个前导空格文件名（ASCII 排序在字母之前，会成为 -z 输出的第一项）
        writeFileSync(path.join(tmp, " note.txt"), "temp-file\n", "utf-8");
        expect(existsSync(path.join(tmp, " note.txt"))).toBe(true);

        const restored = await restoreRepoTree(tmp, snapBefore.treeOid);
        expect(restored.ok).toBe(true);
        expect(restored.removedUntracked).toContain(" note.txt");
        expect(existsSync(path.join(tmp, " note.txt"))).toBe(false);
        expect(existsSync(path.join(tmp, "note.txt"))).toBe(true);
        expect(readFileSync(path.join(tmp, "note.txt"), "utf-8")).toBe("keep-me\n");
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  });

  describe("#38 / #39 / #40 / #42 Checkpoint 事务、完整性、投影与降级透传", () => {
    it("#38 executeChatRewind 在改动任何仓库之前读取 events 原文备份", () => {
      const src = readSrc("src/lib/server/chat-checkpoint.ts");
      const backupIdx = src.indexOf("const eventsRawBackup = await readEventsRawBytes(taskId);");
      const restoreLoopIdx = src.indexOf("const detail = await restoreRepoTree(s.repoPath, s.treeOid");
      expect(backupIdx).toBeGreaterThan(0);
      expect(restoreLoopIdx).toBeGreaterThan(0);
      expect(backupIdx).toBeLessThan(restoreLoopIdx);
    });

    it("#39 多仓捕获时，非 git 目录进 warnings，但真正的 git 仓快照失败不标为完整 ok", async () => {
      const tmp = mkdtempSync(path.join(os.tmpdir(), "flowship-ckpt-multi-"));
      const repo1 = path.join(tmp, "repo1");
      const brokenGit = path.join(tmp, "broken-git");
      try {
        initGitRepo(repo1);
        // 构造一个被识别为 git 仓（含 .git 目录）但损坏无法快照的目录
        mkdirSync(path.join(brokenGit, ".git"), { recursive: true });
        writeFileSync(path.join(brokenGit, ".git", "HEAD"), "corrupt-head-ref\n", "utf-8");

        const res = await captureChatCheckpoint([repo1, brokenGit]);
        expect(res.repoSnapshots.length).toBe(1);
        expect(res.failedRepos?.length).toBe(1);
        expect(res.ok).toBe(false);
        expect(res.partial).toBe(true);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("#40 过期或未持久化的 checkpointed 标记在 getTask 读取时投影为 false，且编辑回退不静默降级", async () => {
      const task = await createTask({
        mode: "chat",
        title: "checkpoint-projection-test",
        repoPaths: [],
      });
      try {
        const ev = await appendEvent(task.id, {
          kind: "user_reply",
          text: "hello",
          meta: { checkpointed: true },
        });
        expect(ev).not.toBeNull();
        if (!ev) return;
        // rewind_points.jsonl 里没有该 eventId：getTask 投影后 checkpointed 应为 false
        const hydrated = await getTask(task.id);
        const found = hydrated?.events.find((e) => e.id === ev.id);
        expect(found?.meta?.checkpointed).toBe(false);

        // 前端若按「会恢复文件」确认后提交，服务端发现检查点不存在时必须拒接而非静默改为仅删对话
        await expect(
          executeChatEditRewind(
            task.id,
            ev.id,
            {
              closeSession: () => {},
              isRunActive: () => false,
              isQueueDraining: () => false,
              appendInfoEvent: async () => null,
              getTask,
            },
            { expectedRestoreFiles: true },
          ),
        ).rejects.toThrow(/检查点已过期或不可用/);
      } finally {
        await deleteTask(task.id).catch(() => {});
      }
    });

    it("#42 ls-files 失败时透传 cleanupSkipped 与告警文案", () => {
      const src = readSrc("src/lib/server/chat-checkpoint.ts");
      expect(src).toContain("cleanupSkipped = true");
      expect(src).toContain("已跳过新建文件清理");
      const view = readSrc("src/components/tasks/chat-view.tsx");
      expect(view).toContain("cleanupSkippedRepos");
    });
  });

  describe("#35 普通 Chat 结束时幂等回收桌面会话", () => {
    it("未开过桌面会话或已失主时短路不发起请求", async () => {
      __resetDesktopOpenSessionsForTest();
      const r1 = await endDesktopSessionForTaskIfOpen("task_no_desktop");
      expect(r1).toEqual({ attempted: false, ok: true });

      markDesktopSessionOpen("task_owned_elsewhere");
      expect(hasOpenDesktopSession("task_owned_elsewhere")).toBe(true);
      const r2 = await endDesktopSessionForTaskIfOpen("task_owned_elsewhere", {
        isStillOwner: () => false,
      });
      expect(r2).toEqual({ attempted: false, ok: true });
      __resetDesktopOpenSessionsForTest();
    });

    it("chat-runner 在 finalizeChatRunIfCurrent 中接入 endDesktopSessionForTaskIfOpen", () => {
      const src = readSrc("src/lib/server/chat-runner.ts");
      expect(src).toContain("endDesktopSessionForTaskIfOpen(taskId");
    });
  });

  describe("#6 粘贴附件批次隔离与发送前等待契约", () => {
    it("图片、路径、富输入与发送入口具备提交批次与 waitForPendingAttachments", () => {
      expect(readSrc("src/hooks/use-image-attach.ts")).toContain("beginSubmitBatch");
      expect(readSrc("src/hooks/use-image-attach.ts")).toContain("waitForPending");
      expect(readSrc("src/hooks/use-path-attach.ts")).toContain("beginSubmitBatch");
      expect(readSrc("src/hooks/use-path-attach.ts")).toContain("getLatestPaths");
      expect(readSrc("src/hooks/use-rich-input.ts")).toContain("waitForPendingAttachments");
      expect(readSrc("src/hooks/use-conversation-composer.ts")).toContain(
        "await richRef.current.waitForPendingAttachments(submitBatch)",
      );
    });
  });
});
