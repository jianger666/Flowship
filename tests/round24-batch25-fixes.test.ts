import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TMP_ROOT = path.join(os.tmpdir(), `fe-round24-batch25-${Date.now()}`);
const DATA_DIR = path.join(TMP_ROOT, "data");
const CURSOR_DIR = path.join(TMP_ROOT, "cursor");
process.env.FLOWSHIP_DATA_DIR = DATA_DIR;

vi.mock("@/lib/server/cursor-config", () => ({
  getGlobalCursorDirs: () => [CURSOR_DIR],
}));

import {
  deleteSkillBySource,
  importSkillsFromCursor,
  sweepStaleSkillImportLeftovers,
  writeAppSkill,
} from "@/lib/server/app-skills";
import {
  FLOWSHIP_ACTION_JSON,
  getCustomAction,
  listCustomActions,
  parseFlowshipActionMeta,
  removeCustomAction,
  updateCustomAction,
} from "@/lib/server/custom-action-fs";
import { settingsFilePath } from "@/lib/server/settings-fs";
import { getAppSkillsDir, scanSkillsDir } from "@/lib/server/skills-loader";

const makeSkillMd = (name: string, desc = "test skill"): string =>
  `---\nname: ${name}\ndescription: ${desc}\n---\n\nbody of ${name}\n`;

beforeEach(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(CURSOR_DIR, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

describe("Round 24 Batch 25 — P2-1: scanSkillsDir 跳过根目录顶层隐藏目录", () => {
  it("跳过 .hidden / .git / .skill-import-*，仅返回可见目录中的 skill", async () => {
    const root = path.join(TMP_ROOT, "scan-hidden");
    for (const dir of [".hidden", ".git", ".skill-import-123", "visible"]) {
      const full = path.join(root, dir);
      await fs.mkdir(full, { recursive: true });
      await fs.writeFile(path.join(full, "SKILL.md"), makeSkillMd(dir), "utf-8");
    }

    const entries = await scanSkillsDir(root);
    expect(entries.map((e) => e.name)).toEqual(["visible"]);
  });
});

describe("Round 24 Batch 25 — P2-2: scanSkillsDir 目录内 self / parent 软链不重复扫描", () => {
  it("skill 目录内含指向自身(.)与上级(..)的软链时仅返回 1 条记录且不死循环", async () => {
    const root = path.join(TMP_ROOT, "scan-symlink-loop");
    const skillDir = path.join(root, "my-skill");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      makeSkillMd("my-skill"),
      "utf-8",
    );
    await fs.symlink(".", path.join(skillDir, "self"));
    await fs.symlink("..", path.join(skillDir, "up"));

    const entries = await scanSkillsDir(root);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.name).toBe("my-skill");
  });
});

describe("Round 24 Batch 25 — P2-3: writeAppSkill 与 replaceDirWithCopy 走 renameWithRetry", () => {
  it("首次 fs.rename 返回 EPERM 后，writeAppSkill 与 importSkillsFromCursor 均重试成功且不丢旧 skill", async () => {
    const realRename = fs.rename.bind(fs);
    let failCount = 1;
    vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
      if (failCount > 0) {
        failCount -= 1;
        const err = Object.assign(new Error("EPERM: operation not permitted"), {
          code: "EPERM",
        });
        throw err;
      }
      return realRename(oldPath, newPath);
    });

    const writeErr = await writeAppSkill("retry-skill", makeSkillMd("retry-skill", "v1"));
    expect(writeErr).toBeNull();
    const written = await fs.readFile(
      path.join(getAppSkillsDir(), "retry-skill", "SKILL.md"),
      "utf-8",
    );
    expect(written).toContain("v1");

    // 准备 Cursor 源目录与旧版 app skill，并在替换阶段注入一次 EPERM
    const cursorSkillDir = path.join(CURSOR_DIR, "skills", "retry-skill");
    await fs.mkdir(cursorSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(cursorSkillDir, "SKILL.md"),
      makeSkillMd("retry-skill", "v2-from-cursor"),
      "utf-8",
    );

    failCount = 1;
    const res = await importSkillsFromCursor(["retry-skill"]);
    expect(res.imported).toEqual(["retry-skill"]);
    expect(res.failed).toEqual([]);
    const replaced = await fs.readFile(
      path.join(getAppSkillsDir(), "retry-skill", "SKILL.md"),
      "utf-8",
    );
    expect(replaced).toContain("v2-from-cursor");
  });
});

describe("Round 24 Batch 25 — P2-4: 目录名与 frontmatter name 不一致时 app action 全链路可用", () => {
  it("dir-a 下 SKILL.md(name: action-a) 的 list / get / update / remove 均命中真实目录", async () => {
    const realDir = path.join(getAppSkillsDir(), "dir-a");
    await fs.mkdir(realDir, { recursive: true });
    await fs.writeFile(
      path.join(realDir, "SKILL.md"),
      makeSkillMd("action-a"),
      "utf-8",
    );
    await fs.writeFile(
      path.join(realDir, FLOWSHIP_ACTION_JSON),
      JSON.stringify({ label: "Action A", exportedAt: 1000 }),
      "utf-8",
    );

    const list = await listCustomActions();
    expect(list.some((a) => a.id === "app:action-a" && a.label === "Action A")).toBe(true);

    const got = await getCustomAction("app:action-a");
    expect(got?.label).toBe("Action A");
    expect(got?.skill).toBe("action-a");

    const updated = await updateCustomAction("app:action-a", {
      label: "Action A v2",
    });
    expect(updated.label).toBe("Action A v2");
    const gotAfterUpdate = await getCustomAction("app:action-a");
    expect(gotAfterUpdate?.label).toBe("Action A v2");
    // 不应误建 <skills>/action-a 目录
    const wrongDirExists = await fs
      .stat(path.join(getAppSkillsDir(), "action-a"))
      .then(() => true)
      .catch(() => false);
    expect(wrongDirExists).toBe(false);

    await removeCustomAction("app:action-a");
    expect(await getCustomAction("app:action-a")).toBeNull();
    // SKILL.md 本身保留
    const skillStillThere = await fs
      .stat(path.join(realDir, "SKILL.md"))
      .then(() => true)
      .catch(() => false);
    expect(skillStillThere).toBe(true);
  });
});

describe("Round 24 Batch 25 — P3-1: deletionRootFor 脏项防御与残留清理不跟随软链", () => {
  it("settings.repos 含缺 path 脏项时拒绝 repoPath='undefined'", async () => {
    await fs.writeFile(
      settingsFilePath(),
      JSON.stringify({
        apiKey: "sk-test",
        defaultModel: { id: "composer-2" },
        repos: [{}],
      }),
      "utf-8",
    );

    const err = await deleteSkillBySource("demo", "project-std", {
      repoPath: "undefined",
    });
    expect(err).toContain("未在设置里登记");
  });

  it("sweepStaleSkillImportLeftovers 跳过指向外部目录的软链，仅清理真实过期目录", async () => {
    const sweepRoot = path.join(TMP_ROOT, "sweep-root");
    const outsideDir = path.join(TMP_ROOT, "outside-target");
    await fs.mkdir(sweepRoot, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, "keep.txt"), "important", "utf-8");

    const realStale = path.join(sweepRoot, ".skill-import-real-stale");
    await fs.mkdir(realStale, { recursive: true });

    const oldTime = new Date(Date.now() - 3 * 60 * 60 * 1000);
    await fs.utimes(outsideDir, oldTime, oldTime);
    await fs.utimes(realStale, oldTime, oldTime);

    const symLeftover = path.join(sweepRoot, ".skill-import-symlink");
    await fs.symlink(outsideDir, symLeftover);

    const removed = await sweepStaleSkillImportLeftovers(sweepRoot);
    expect(removed).toEqual([".skill-import-real-stale"]);
    // 软链和外部目标都未被删
    expect((await fs.lstat(symLeftover)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(path.join(outsideDir, "keep.txt"), "utf-8")).toBe(
      "important",
    );
  });
});

describe("Round 24 Batch 25 — P3-2: parseFlowshipActionMeta 兼容 UTF-8 BOM", () => {
  it("带 \\uFEFF 前缀的 .flowship-action.json 正常解析", () => {
    const raw = `\uFEFF${JSON.stringify({
      label: "BOM Action",
      output: "result.md",
      exportedAt: 12345,
    })}`;
    const meta = parseFlowshipActionMeta(raw);
    expect(meta).toEqual({
      label: "BOM Action",
      output: "result.md",
      exportedAt: 12345,
    });
  });
});
