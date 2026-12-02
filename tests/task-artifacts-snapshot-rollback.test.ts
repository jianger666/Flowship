/**
 * revision 快照：「先写新的、meta 成功后才删旧的」——中间 writeMeta 失败（磁盘满 / 被占用）必须能回到一致状态。
 *
 * 旧行为：超过上限时先 unlink 最老的 revision 文件、最后才 writeMeta；writeMeta 失败后 meta 仍记着已删的文件
 * （修订列表里点开 404），最老的历史版本也永久丢了。
 * 现在：新快照文件先落盘，meta 写成功之后才删被淘汰的旧文件；writeMeta 失败 → 旧文件原封不动、新快照文件被清掉（不留幽灵）。
 *
 * 来历：这组用例原在 task-artifacts-exclude-rollback.test.ts（随「划除 action」功能一起删了），但被测的
 * snapshotActionArtifact 仍在生产里，用例补回到这里。
 *
 * DATA_DIR 在 task-fs-core 模块加载时冻结：先钉 FLOWSHIP_DATA_DIR 再动态 import。只写临时目录。
 */
import { mkdtempSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ActionRecord, ArtifactRevision } from "@/lib/types";
import type { TaskMetaV06 } from "@/lib/server/task-fs-core";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-artifact-snapshot-rb-"));
process.env.FLOWSHIP_DATA_DIR = TMP_ROOT;

const { MAX_REVISIONS_PER_ACTION, readMetaRaw, taskDir, writeMeta } = await import("@/lib/server/task-fs-core");
const { snapshotActionArtifact } = await import("@/lib/server/task-artifacts");

if (!taskDir("probe").startsWith(TMP_ROOT)) {
  throw new Error(`artifact-snapshot-rollback DATA_DIR 未隔离到 TMP：${taskDir("probe")}`);
}

const TASK_ID = "t_snap_rb_1";
const ACTION_ID = "act_1";
const ARTIFACT_REL = "actions/1-plan.md";
const BODY = "# 方案正文（当前）\n";

const action = (patch: Partial<ActionRecord> = {}): ActionRecord => ({
  id: ACTION_ID,
  n: 1,
  type: "plan",
  status: "awaiting_ack",
  userInstruction: "写方案",
  artifactPath: ARTIFACT_REL,
  startedAt: 1_000,
  endedAt: null,
  ...patch,
});

const meta = (a: ActionRecord): TaskMetaV06 => ({
  id: TASK_ID,
  title: "快照回滚单测",
  repoStatus: "developing",
  runStatus: "idle",
  currentActionId: null,
  actions: [a],
  mrs: [],
  repoPaths: ["/tmp/fake-repo"],
  createdAt: 1_000,
  updatedAt: 1_000,
});

const abs = (rel: string): string => path.join(taskDir(TASK_ID), rel);
const exists = (p: string): Promise<boolean> => fs.access(p).then(() => true, () => false);

const metaAction = async (): Promise<ActionRecord> => {
  const raw = (await readMetaRaw(TASK_ID)) as TaskMetaV06;
  return raw.actions[0]!;
};

/** 让「写 meta.json」的最终 rename 失败（tmp → meta.json）；其它 rename 放行 */
const failMetaRename = () => {
  const real = fs.rename.bind(fs) as (...a: unknown[]) => Promise<void>;
  const ctl = { metaHits: 0 };
  vi.spyOn(fs, "rename").mockImplementation(((from: unknown, to: unknown, ...rest: unknown[]) => {
    if (String(to).endsWith(`${path.sep}meta.json`)) {
      ctl.metaHits += 1;
      return Promise.reject(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }));
    }
    return real(from, to, ...rest);
  }) as unknown as typeof fs.rename);
  return ctl;
};

/** 已满上限的 revision（ts 1..MAX），第 1 份是最老的；当前正文与它们都不同（否则会被「最新一份相同则跳过」拦掉） */
const seedFullRevisions = async (): Promise<ArtifactRevision[]> => {
  await fs.rm(taskDir(TASK_ID), { recursive: true, force: true });
  await fs.mkdir(path.dirname(abs(ARTIFACT_REL)), { recursive: true });
  await fs.writeFile(abs(ARTIFACT_REL), BODY, "utf-8");
  const revs: ArtifactRevision[] = [];
  for (let i = 1; i <= MAX_REVISIONS_PER_ACTION; i++) {
    const rel = `actions/.revisions/${ACTION_ID}/${i}.md`;
    await fs.mkdir(path.dirname(abs(rel)), { recursive: true });
    await fs.writeFile(abs(rel), `# 旧版本 ${i}\n`, "utf-8");
    revs.push({ timestamp: i, path: rel, size: Buffer.byteLength(`# 旧版本 ${i}\n`, "utf-8") });
  }
  await writeMeta(meta(action({ revisions: revs })));
  return revs;
};

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("snapshotActionArtifact：先写新的、meta 成功后才删旧的", () => {
  it("对照：满额时追加新快照 → 淘汰最老的（文件与 meta 一起）", async () => {
    const revs = await seedFullRevisions();
    const rev = await snapshotActionArtifact(TASK_ID, ACTION_ID);
    expect(rev).not.toBeNull();
    const a = await metaAction();
    expect(a.revisions).toHaveLength(MAX_REVISIONS_PER_ACTION);
    expect(a.revisions?.some((r) => r.timestamp === revs[0]!.timestamp)).toBe(false);
    expect(await exists(abs(revs[0]!.path))).toBe(false);
    expect(await exists(abs(rev!.path))).toBe(true);
  });

  it("满额时 writeMeta 失败：最老的 revision 文件还在、meta 不变、新快照文件被清掉（不留幽灵）", async () => {
    const revs = await seedFullRevisions();
    const ctl = failMetaRename();

    await expect(snapshotActionArtifact(TASK_ID, ACTION_ID)).rejects.toMatchObject({ code: "ENOSPC" });

    expect(ctl.metaHits).toBeGreaterThan(0);
    vi.restoreAllMocks();
    for (const r of revs) {
      expect(await exists(abs(r.path)), r.path).toBe(true); // 一份都没丢
    }
    const a = await metaAction();
    expect(a.revisions?.map((r) => r.timestamp)).toEqual(revs.map((r) => r.timestamp));
    const dir = path.join(taskDir(TASK_ID), "actions", ".revisions", ACTION_ID);
    expect((await fs.readdir(dir)).sort()).toEqual(revs.map((r) => `${r.timestamp}.md`).sort());
  });
});
