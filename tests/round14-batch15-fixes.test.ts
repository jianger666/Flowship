import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { shortenHomePath, writeAppSkill } from "@/lib/server/app-skills";
import {
  __resetGroupChatCacheForTest,
  __setGroupRouteDepsForTest,
  resolveGroupRoute,
} from "@/lib/server/feishu-bridge/group-route";
import type { Task, TaskSummary } from "@/lib/types";

const ROOT = process.cwd();

const makeTask = (
  id: string,
  overrides: Partial<Task> = {},
): Task => ({
  id,
  mode: "task",
  title: `Task ${id}`,
  repoStatus: "developing",
  runStatus: "idle",
  currentActionId: null,
  mrs: [],
  repoPaths: [],
  feishuGroupChatId: "oc_group_1",
  actions: [],
  events: [],
  createdAt: 1000,
  updatedAt: 2000,
  ...overrides,
});

const toSummary = (t: Task): TaskSummary => ({
  id: t.id,
  mode: t.mode,
  title: t.title,
  repoStatus: t.repoStatus,
  runStatus: t.runStatus,
  currentActionId: t.currentActionId,
  actionCount: t.actions.length,
  mrs: t.mrs,
  repoPaths: t.repoPaths,
  feishuGroupChatId: t.feishuGroupChatId,
  archived: t.archived,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
});

describe("Round 14 / Batch 15 fixes", () => {
  afterEach(() => {
    __setGroupRouteDepsForTest(null);
    __resetGroupChatCacheForTest();
    vi.restoreAllMocks();
  });

  it("P2-1: resolveGroupRoute 正缓存命中任务在归档/合并/放弃后立即失效并重扫", async () => {
    const taskA = makeTask("task-a", { updatedAt: 3000 });
    const taskB = makeTask("task-b", { updatedAt: 2000 });
    const tasks = new Map<string, Task>([
      [taskA.id, taskA],
      [taskB.id, taskB],
    ]);

    __resetGroupChatCacheForTest();
    __setGroupRouteDepsForTest({
      listTasks: async () => [...tasks.values()].map(toSummary),
      getTask: async (id) => tasks.get(id) ?? null,
      getBoundGroupChatId: async () => "oc_group_1",
    });

    // 首次命中 task-a 并写入正缓存
    const first = await resolveGroupRoute("oc_group_1");
    expect(first?.taskId).toBe("task-a");

    // 归档 task-a：即使仍绑定同一群，下一次查询必须失效缓存并切到活跃的 task-b
    tasks.set(taskA.id, { ...taskA, archived: true });
    const second = await resolveGroupRoute("oc_group_1");
    expect(second?.taskId).toBe("task-b");

    // 合并 task-b：无其他活跃候选，应返回 null
    tasks.set(taskB.id, { ...taskB, repoStatus: "merged" });
    const third = await resolveGroupRoute("oc_group_1");
    expect(third).toBeNull();
  });

  it("P2-3a: shortenHomePath 按路径分隔符边界匹配，不误截同前缀兄弟目录", () => {
    const spy = vi.spyOn(os, "homedir").mockReturnValue("/Users/chen");
    expect(shortenHomePath("/Users/chen")).toBe("~");
    expect(shortenHomePath("/Users/chen/projects/app")).toBe("~/projects/app");
    expect(shortenHomePath("/Users/chenlujiang/foo")).toBe("/Users/chenlujiang/foo");

    spy.mockReturnValue("/Users/chen/");
    expect(shortenHomePath("/Users/chen/bar")).toBe("~/bar");
    expect(shortenHomePath("/Users/chenlujiang/bar")).toBe("/Users/chenlujiang/bar");
  });

  it("P2-3b: writeAppSkill 同毫秒并发写入同一 skill 不碰撞且不遗留临时文件", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flowship-b15-skill-"));
    const prevDataDir = process.env.FLOWSHIP_DATA_DIR;
    process.env.FLOWSHIP_DATA_DIR = tmpRoot;
    try {
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          writeAppSkill(
            "concurrent-skill",
            `---\nname: concurrent-skill\ndescription: v${i}\n---\nbody ${i}\n`,
          ),
        ),
      );
      expect(results.every((r) => r === null)).toBe(true);
      const skillDir = path.join(tmpRoot, "skills", "concurrent-skill");
      const entries = await fs.readdir(skillDir);
      expect(entries).toEqual(["SKILL.md"]);
    } finally {
      if (prevDataDir === undefined) delete process.env.FLOWSHIP_DATA_DIR;
      else process.env.FLOWSHIP_DATA_DIR = prevDataDir;
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("P2-2 / P3-1 / P3-2: 侧栏置顶回滚与归档防重入、拖拽手柄兜底、顶栏路由编码", async () => {
    const sidebar = await fs.readFile(
      path.join(ROOT, "src/components/app-sidebar.tsx"),
      "utf-8",
    );
    expect(sidebar).toContain("archivingIdsRef = useRef<Set<string>>(new Set())");
    expect(sidebar).toContain("archivingIdsRef.current.has(task.id)");
    expect(sidebar).toContain("setPinnedOrder(prevOrder);");
    expect(sidebar).toContain("saveSidebarPinnedOrder(prevOrder);");

    const resizeHandle = await fs.readFile(
      path.join(ROOT, "src/components/sidebar-resize-handle.tsx"),
      "utf-8",
    );
    expect(resizeHandle).toMatch(
      /try\s*\{\s*e\.currentTarget\.setPointerCapture\(e\.pointerId\);\s*\}\s*catch/,
    );
    expect(resizeHandle).toContain("onResizingChangeRef.current(false)");

    const header = await fs.readFile(
      path.join(ROOT, "src/components/app-header.tsx"),
      "utf-8",
    );
    const encodedMatches = header.match(
      /router\.push\(`\/tasks\/\$\{encodeURIComponent\(lastId\)\}`\)/g,
    );
    expect(encodedMatches?.length).toBe(2);
    expect(header).not.toContain("router.push(`/tasks/${lastId}`)");
  });
});
