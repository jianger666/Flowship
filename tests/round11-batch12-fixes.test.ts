import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildDeepLinkTaskPath } from "@/components/deep-link-handler";
import {
  buildSnippet,
  findFirstContentMatch,
  searchTasks,
  type TaskSearchDeps,
} from "@/lib/server/task-search";

const ROOT = path.resolve(import.meta.dirname, "..");
const TMP = path.join(os.tmpdir(), `fe-r11-b12-${Date.now()}`);

const eventLine = (kind: string, text: string): string =>
  JSON.stringify({ id: `e_${Math.random().toString(36).slice(2, 8)}`, ts: Date.now(), kind, text });

beforeAll(async () => {
  await fs.mkdir(TMP, { recursive: true });
  for (const [id, content] of [
    ["c1", `${eventLine("user_reply", "命中正文 alpha 1")}\n`],
    ["c2", `${eventLine("assistant_message", "命中正文 alpha 2")}\n`],
    ["c3", `${eventLine("user_reply", "命中正文 alpha 3")}\n`],
    ["c4", `${eventLine("user_reply", "命中正文 alpha 4")}\n`],
  ] as const) {
    await fs.mkdir(path.join(TMP, id), { recursive: true });
    await fs.writeFile(path.join(TMP, id, "events.jsonl"), content, "utf-8");
  }
});

afterAll(async () => {
  await fs.rm(TMP, { recursive: true, force: true });
});

describe("Round 11 / Batch 12 fixes", () => {
  it("P2-1: 标题命中已满 limit 时不再打开任何 events.jsonl，且按 updatedAt 降序返回", async () => {
    const opened: string[] = [];
    const deps: TaskSearchDeps = {
      listSummaries: async () => [
        { id: "t1", title: "alpha 旧", mode: "task", updatedAt: 100 },
        { id: "c1", title: "不命中标题", mode: "chat", updatedAt: 500 },
        { id: "t2", title: "alpha 新", mode: "chat", updatedAt: 300 },
        { id: "t3", title: "alpha 居中", mode: "task", updatedAt: 200 },
      ],
      getEventsPath: (id) => {
        opened.push(id);
        return path.join(TMP, id, "events.jsonl");
      },
    };

    const results = await searchTasks("alpha", deps, 2);
    expect(results.map((r) => r.taskId)).toEqual(["t2", "t3"]);
    expect(opened).toEqual([]);
  });

  it("P2-1: 标题未满 limit 时按 updatedAt 降序扫正文，凑满 limit 即提前止损", async () => {
    const opened: string[] = [];
    const deps: TaskSearchDeps = {
      listSummaries: async () => [
        { id: "c1", title: "无标题命中 1", mode: "chat", updatedAt: 100 },
        { id: "t1", title: "alpha 标题", mode: "task", updatedAt: 50 },
        { id: "c3", title: "无标题命中 3", mode: "chat", updatedAt: 300 },
        { id: "c2", title: "无标题命中 2", mode: "chat", updatedAt: 200 },
        { id: "c4", title: "无标题命中 4", mode: "chat", updatedAt: 400 },
      ],
      getEventsPath: (id) => {
        opened.push(id);
        return path.join(TMP, id, "events.jsonl");
      },
    };

    const results = await searchTasks("alpha", deps, 3);
    // 1 条标题命中 + 按 updatedAt 降序先扫 c4(400)、c3(300) 即满 3 条，不再碰 c2、c1
    expect(results.map((r) => r.taskId)).toEqual(["t1", "c4", "c3"]);
    expect(opened).toEqual(["c4", "c3"]);
  });

  it("P2-1: AbortSignal 已中止或扫描中途取消时立即停止后续文件读取", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const openedPre: string[] = [];
    const depsPre: TaskSearchDeps = {
      listSummaries: async () => [{ id: "c1", title: "无命中", mode: "chat", updatedAt: 100 }],
      getEventsPath: (id) => {
        openedPre.push(id);
        return path.join(TMP, id, "events.jsonl");
      },
    };
    expect(await searchTasks("alpha", depsPre, 30, preAborted.signal)).toEqual([]);
    expect(openedPre).toEqual([]);

    // 中途取消：扫描第 1 个正文文件后立即 abort，不再触碰后续任务
    const midController = new AbortController();
    const openedMid: string[] = [];
    const depsMid: TaskSearchDeps = {
      listSummaries: async () => [
        { id: "c4", title: "无命中 4", mode: "chat", updatedAt: 400 },
        { id: "c3", title: "无命中 3", mode: "chat", updatedAt: 300 },
        { id: "c2", title: "无命中 2", mode: "chat", updatedAt: 200 },
      ],
      getEventsPath: (id) => {
        openedMid.push(id);
        if (openedMid.length === 1) midController.abort();
        return path.join(TMP, id, "events.jsonl");
      },
    };
    expect(await searchTasks("alpha", depsMid, 30, midController.signal)).toEqual([]);
    expect(openedMid).toEqual(["c4"]);

    // findFirstContentMatch 直接收到已中止 signal 返回 null
    expect(
      await findFirstContentMatch(path.join(TMP, "c1", "events.jsonl"), "alpha", preAborted.signal),
    ).toBeNull();
  });

  it("P2-1: GET /api/search 透传 req.signal 给 searchTasks", async () => {
    const routeSrc = await fs.readFile(path.join(ROOT, "src/app/api/search/route.ts"), "utf-8");
    expect(routeSrc).toContain("req.signal");
  });

  it("P3-2: buildSnippet 复用 findOccurrenceRanges，遇到 Unicode 大小写长度变化（İ）不偏移", () => {
    // 20 个 İ（U+0130，toLowerCase 后长度翻倍为 40），旧实现用 lowerText.indexOf 下标直接切原文会严重右偏、切丢命中词
    const text = `${"İ".repeat(20)}TARGET_KEYWORD${"后".repeat(30)}`;
    const snippet = buildSnippet(text, "target_keyword", 5);
    expect(snippet).toContain("TARGET_KEYWORD");
    expect(snippet.startsWith("…İİİİİTARGET_KEYWORD")).toBe(true);
  });

  it("P2-2: SearchDialog 将 300ms 防抖等待态纳入 isPending，避免闪现空态", async () => {
    const src = await fs.readFile(path.join(ROOT, "src/components/search-dialog.tsx"), "utf-8");
    expect(src).toContain("trimmed !== debouncedQuery.trim()");
    expect(src).toContain("const showEmpty = !isPending && trimmed.length > 0 && items.length === 0;");
    expect(src).toContain("{isPending && trimmed.length > 0 && (");
  });

  it("P2-3: CloseConfirmHandler 具备 defaultFocus: cancel、inFlightRef 重入锁与 try/finally 兜底", async () => {
    const src = await fs.readFile(
      path.join(ROOT, "src/components/close-confirm-handler.tsx"),
      "utf-8",
    );
    expect(src).toContain('defaultFocus: "cancel"');
    expect(src).toContain("inFlightRef");
    expect(src).toContain("finally {");
    expect(src).toContain("window.__closeConfirm?.respond(ok)");
  });

  it("P3-1: buildDeepLinkTaskPath 拒绝路径穿越/分隔符/查询串并编码合法 taskId", () => {
    expect(buildDeepLinkTaskPath("t_123")).toBe("/tasks/t_123");
    expect(buildDeepLinkTaskPath("  task-abc  ")).toBe("/tasks/task-abc");
    expect(buildDeepLinkTaskPath("task with space")).toBe("/tasks/task%20with%20space");

    for (const bad of [
      "",
      "   ",
      ".",
      "..",
      "../settings",
      "a/b",
      "a\\b",
      "t_1?foo=bar",
      "t_1#section",
      null,
      undefined,
      123,
    ]) {
      expect(buildDeepLinkTaskPath(bad)).toBeNull();
    }
  });
});
