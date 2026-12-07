/**
 * browser_save 的「任务目录」契约（评审 r54 P3-6）：主进程（`electron-app/browser/ops/read.mjs`）按
 * `<userData>/data/tasks/<taskId>/browser-saves` 拼落点、并要求任务目录**已存在**；server 侧的任务目录是
 * `dataRoot()/tasks/<id>`，桌面端主进程把 `FLOWSHIP_DATA_DIR` 设成 `<userData>/data`（electron-app/main.js）。
 * 两边各算各的路径、不共享代码，所以这里用真实的 `createTask` / `deleteTask`（临时数据目录）钉住：
 *  1. 建任务（chat / task 两种模式）之后任务目录就在——AI 第一次调 `browser_save` 时不会撞上「找不到任务目录」；
 *  2. 主进程算出的任务目录 = server 的 `taskDir(id)`（路径公式没漂）；
 *  3. 任务被删之后，预检立刻报「找不到本任务的数据目录」，且不会把目录复活。
 *
 * 诚实声明：Cursor SDK 被 mock；`FLOWSHIP_DATA_DIR = <userData>/data` 这条约定本身（main.js 里设环境变量）不在这里验证，
 * 只验证「按这个约定，两边算出的是同一个目录」。
 */
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-task-dir-contract-"));
const USER_DATA = path.join(TMP_ROOT, "userData");
process.env.FLOWSHIP_DATA_DIR = path.join(USER_DATA, "data");

vi.mock("@cursor/sdk", () => ({
  Agent: { create: vi.fn(), resume: vi.fn() },
}));
vi.mock("@/lib/server/kill-orphans", () => ({
  reapTaskOrphans: vi.fn(),
  registerManagedChild: vi.fn(),
}));

const taskFs = await import("@/lib/server/task-fs");
const core = await import("@/lib/server/task-fs-core");
const { assertTaskRootExists, ensureSaveDir, saveDirFor } = await import("../electron-app/browser/ops/read.mjs");

afterAll(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

const mk = (mode: "chat" | "task") =>
  taskFs.createTask({ title: `contract ${mode}`, repoPaths: [], mode, workRole: "other", provider: "cursor" });

describe("browser_save ↔ 任务目录契约（真实 createTask / deleteTask）", () => {
  it.each(["chat", "task"] as const)("建 %s 任务之后任务目录已经在；主进程算的任务目录 = server 的 taskDir(id)；保存目录能直接建出来", async (mode) => {
    const task = await mk(mode);
    const serverDir = core.taskDir(task.id);
    expect(statSync(serverDir).isDirectory()).toBe(true);
    expect(path.dirname(saveDirFor(USER_DATA, task.id)!)).toBe(serverDir);
    expect(task.taskDirPath).toBe(serverDir); // 页面「任务文件夹」按钮用的就是这个目录（createTask 返回 hydrateTask 的结果，计算字段必在；评审 r55 P3-6：去掉了对 undefined 恒真的 `?? serverDir`）
    expect(assertTaskRootExists({ userData: USER_DATA, taskId: task.id })).toBe(saveDirFor(USER_DATA, task.id));
    const saveDir = ensureSaveDir({ userData: USER_DATA, taskId: task.id });
    expect(saveDir).toBe(path.join(serverDir, "browser-saves"));
    expect(statSync(saveDir).isDirectory()).toBe(true);
  });

  it("任务被删之后：预检报「找不到本任务的数据目录」，ensureSaveDir 同样，且不会把任务目录复活", async () => {
    const task = await mk("chat");
    const serverDir = core.taskDir(task.id);
    expect(existsSync(serverDir)).toBe(true);
    expect(await taskFs.deleteTask(task.id)).toBe(true);
    expect(existsSync(serverDir)).toBe(false);
    expect(() => assertTaskRootExists({ userData: USER_DATA, taskId: task.id })).toThrow(/找不到本任务的数据目录/);
    expect(() => ensureSaveDir({ userData: USER_DATA, taskId: task.id })).toThrow(/找不到本任务的数据目录/);
    expect(existsSync(serverDir)).toBe(false);
  });
});
