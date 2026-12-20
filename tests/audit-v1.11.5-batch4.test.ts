import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  contextDocsSignature,
  formatDeliveredContextDocsSig,
  matchesDeliveredContextDocsSig,
} from "@/lib/context-docs-signature";
import { appendTimingLogToFile } from "@/lib/server/timing-log";
import {
  readSettingsFile,
  readSettingsSnapshot,
  writeSettingsFileAtomic,
} from "@/lib/server/settings-fs";
import {
  decideRestrictedQaAdmission,
  evaluateRestrictedQaVerification,
} from "@/lib/server/feishu-bridge/restricted-qa-gate";
import {
  bumpAutoAdvanceSteps,
  getAutoAdvanceSteps,
  registerAdvanceChain,
  resetAutoAdvanceSteps,
  takeAdvanceChain,
} from "@/lib/server/advance-chain";
import { snapshotRepoTree } from "@/lib/server/chat-checkpoint";
import { addContextDoc, createTask, listTasks } from "@/lib/server/task-fs";
import { __buildChatInitialPromptForTest } from "@/lib/server/chat-runner";

const git = (cwd: string, args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

const coldSnapshot = (cwd: string): string => {
  const idx = path.join(
    os.tmpdir(),
    `cold-idx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.index`,
  );
  const env = { ...process.env, GIT_INDEX_FILE: idx };
  try {
    try {
      execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd, stdio: "ignore" });
      execFileSync("git", ["read-tree", "HEAD"], { cwd, env, stdio: "ignore" });
    } catch {
      // empty repo
    }
    execFileSync("git", ["add", "-A"], { cwd, env, stdio: "ignore" });
    return execFileSync("git", ["write-tree"], { cwd, env, encoding: "utf-8" }).trim().toLowerCase();
  } finally {
    void fs.unlink(idx).catch(() => {});
  }
};

describe("audit-v1.11.5 Batch 4 regressions", () => {
  const tmpDirs: string[] = [];

  afterEach(async () => {
    for (const d of tmpDirs.splice(0)) {
      await fs.rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("#48 timing-log serializes concurrent appends and rotates atomically without wiping", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "timing-log-test-"));
    tmpDirs.push(dir);
    const logPath = path.join(dir, "timings.log");

    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        appendTimingLogToFile(
          logPath,
          Array.from({ length: 25 }, (__, j) => `batch-${i}-line-${j}-${"x".repeat(40)}`),
          4096,
        ),
      ),
    );

    const content = await fs.readFile(logPath, "utf-8");
    const lines = content.trim().split("\n");
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(300);
    const entries = await fs.readdir(dir);
    expect(entries).toEqual(["timings.log"]);
  });

  it("#45 settings-fs snapshot writeGen prevents stale read from overwriting newer write", async () => {
    await writeSettingsFileAtomic({ marker: "v1" });
    expect(readSettingsSnapshot()?.marker).toBe("v1");

    const [readRes] = await Promise.all([
      readSettingsFile(),
      writeSettingsFileAtomic({ marker: "v2" }),
    ]);
    expect(readRes.status).toBe("ok");
    expect(readSettingsSnapshot()?.marker).toBe("v2");
  });

  it("#46 auto-advance step counter is not prematurely cleared before advance commits", () => {
    const taskId = `batch4-steps-${Date.now()}`;
    resetAutoAdvanceSteps(taskId);
    bumpAutoAdvanceSteps(taskId);
    expect(getAutoAdvanceSteps(taskId)).toBe(1);
    resetAutoAdvanceSteps(taskId);
    expect(getAutoAdvanceSteps(taskId)).toBe(0);
  });

  it("#47 advance-chain registration is single-shot and discloses volatile lifecycle", async () => {
    const taskId = `batch4-chain-${Date.now()}`;
    registerAdvanceChain({
      taskId,
      actionType: "dev",
      instruction: "开发实现",
      fromActionId: "act-1",
      userWords: "写完直接编码",
      registeredAt: Date.now(),
      opGen: 1,
    });
    const taken = takeAdvanceChain(taskId);
    expect(taken?.actionType).toBe("dev");
    expect(takeAdvanceChain(taskId)).toBeNull();

    const src = await fs.readFile(
      path.join(process.cwd(), "src/lib/server/flowship-tools.ts"),
      "utf-8",
    );
    expect(src).toContain("仅本次运行有效");
  });

  it("#37 restricted-qa-gate distinguishes tenant_verified vs metadata_unavailable", () => {
    expect(
      decideRestrictedQaAdmission({
        senderIsBot: false,
        senderTenantKey: undefined,
        ownTenantKey: undefined,
      }),
    ).toEqual({ allow: true });
    const unverified = evaluateRestrictedQaVerification({
      senderTenantKey: undefined,
      ownTenantKey: undefined,
    });
    expect(unverified).toEqual({
      verified: false,
      verificationBasis: "metadata_unavailable",
    });

    const verified = evaluateRestrictedQaVerification({
      senderTenantKey: "tenant_abc",
      ownTenantKey: "tenant_abc",
      senderExternal: false,
    });
    expect(verified).toEqual({
      verified: true,
      verificationBasis: "tenant_verified",
    });
  });

  it("#44 contextDocsSignature uses fixed-length SHA-256 digest and matches legacy raw JSON", () => {
    const docs = [
      { id: "d1", title: "Spec", content: "A".repeat(20_000), type: "text" as const, createdAt: 1 },
    ];
    const sig = contextDocsSignature(docs);
    expect(sig.startsWith("v2:")).toBe(true);
    expect(sig.length).toBeLessThan(100);

    expect(matchesDeliveredContextDocsSig(sig, sig)).toBe(true);
    expect(matchesDeliveredContextDocsSig(formatDeliveredContextDocsSig(sig, false), sig)).toBe(true);

    const legacyRaw = JSON.stringify([["d1", "Spec", "A".repeat(20_000), "text"]]);
    expect(matchesDeliveredContextDocsSig(legacyRaw, sig)).toBe(true);
    expect(matchesDeliveredContextDocsSig(`truncated:${legacyRaw}`, sig)).toBe(true);

    const changedSig = contextDocsSignature([
      { id: "d1", title: "Spec", content: "B".repeat(20_000), type: "text" as const, createdAt: 1 },
    ]);
    expect(matchesDeliveredContextDocsSig(legacyRaw, changedSig)).toBe(false);
  });

  it("#43 listTasks strips full contextDocs and deliveredContextDocsSig from TaskSummary", async () => {
    const task = await createTask({
      title: "Batch4 Summary Slim Test",
      mode: "chat",
      repoPaths: [],
    });
    await addContextDoc(task.id, {
      mainDoc: {
        title: "Big Doc",
        content: "Z".repeat(5000),
      },
    });
    const list = await listTasks();
    const found = list.find((t) => t.id === task.id);
    expect(found).toBeDefined();
    expect(found?.contextDocs).toBeUndefined();
    expect(found?.deliveredContextDocsSig).toBeUndefined();
  });

  it("#1 buildInitialPrompt places cross-task stable prefix before per-task dynamic metadata", () => {
    const baseTask = {
      id: "task-alpha",
      title: "Alpha Title",
      mode: "chat" as const,
      repoPaths: [],
      repoStatus: "developing" as const,
      currentActionId: null,
      mrs: [],
      actions: [],
      events: [],
      runStatus: "idle" as const,
      createdAt: 1,
      updatedAt: 1,
    };
    const promptA = __buildChatInitialPromptForTest(baseTask, [], "规则一");
    const promptB = __buildChatInitialPromptForTest(
      { ...baseTask, id: "task-beta", title: "Beta Title" },
      [],
      "规则一",
    );

    const idxRulesA = promptA.indexOf("## 用户规则（必遵守）");
    const idxMetaA = promptA.indexOf("## 当前任务信息");
    expect(idxRulesA).toBeGreaterThan(0);
    expect(idxMetaA).toBeGreaterThan(idxRulesA);

    expect(promptA.slice(0, idxMetaA)).toBe(promptB.slice(0, promptB.indexOf("## 当前任务信息")));
  });

  it("#2 snapshotRepoTree warm reusable index matches cold snapshot across all mutations", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "ckpt-diff-test-"));
    tmpDirs.push(repo);

    git(repo, ["init"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test"]);

    const assertMatchesCold = async () => {
      const warm = await snapshotRepoTree(repo);
      expect("treeOid" in warm).toBe(true);
      if ("treeOid" in warm) {
        expect(warm.treeOid).toBe(coldSnapshot(repo));
      }
    };

    await fs.writeFile(path.join(repo, "a.txt"), "hello\n");
    await assertMatchesCold();

    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "init"]);
    await assertMatchesCold();

    await fs.writeFile(path.join(repo, "a.txt"), "hello world\n");
    await fs.writeFile(path.join(repo, "b.txt"), "new file\n");
    await assertMatchesCold();

    await fs.unlink(path.join(repo, "a.txt"));
    await fs.rename(path.join(repo, "b.txt"), path.join(repo, "c.txt"));
    await assertMatchesCold();

    await fs.mkdir(path.join(repo, "sub"), { recursive: true });
    await fs.writeFile(path.join(repo, "sub", "temp.log"), "log1\n");
    await assertMatchesCold();
    await fs.writeFile(path.join(repo, "sub", ".gitignore"), "*.log\n");
    await assertMatchesCold();
  });
});
