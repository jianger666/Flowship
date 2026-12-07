/**
 * 任务全文检索（task-search）单测
 *
 * 用 tmp 目录造 2~3 个任务（标题命中 / 内容命中 / 无命中），
 * 断言排序、摘要截取、大小写不敏感、空 q。
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { composePickedText } from "@/components/browser/pick-compose";
import { joinPickBlocks } from "@/lib/pick-blocks";
import {
  buildSnippet,
  includesIgnoreCase,
  searchTasks,
  type TaskSearchDeps,
} from "@/lib/server/task-search";

const TMP = path.join(os.tmpdir(), `fe-task-search-${Date.now()}`);

/** 写一条极简 events.jsonl 行 */
const eventLine = (kind: string, text: string): string =>
  JSON.stringify({
    id: `e_${Math.random().toString(36).slice(2, 8)}`,
    ts: Date.now(),
    kind,
    text,
  });

beforeAll(async () => {
  await fs.mkdir(TMP, { recursive: true });

  // t1：标题含「登录」、mtime 较旧
  await fs.mkdir(path.join(TMP, "t1"), { recursive: true });
  await fs.writeFile(
    path.join(TMP, "t1", "events.jsonl"),
    `${eventLine("user_reply", "随便聊聊天气")}\n`,
    "utf-8",
  );

  // t2：正文含「登录 bug」、标题无关；mtime 最新
  await fs.mkdir(path.join(TMP, "t2"), { recursive: true });
  await fs.writeFile(
    path.join(TMP, "t2", "events.jsonl"),
    [
      eventLine("info", "系统事件不参与检索"),
      eventLine(
        "assistant_message",
        `${"前缀填充字".repeat(20)}这里出现登录 bug 的复现步骤${"后缀填充字".repeat(20)}`,
      ),
      // 第二条也命中——应停在首个命中，摘要来自上面那条
      eventLine("user_reply", "还有另一处登录问题"),
    ].join("\n") + "\n",
    "utf-8",
  );

  // t3：标题与正文都不含关键词
  await fs.mkdir(path.join(TMP, "t3"), { recursive: true });
  await fs.writeFile(
    path.join(TMP, "t3", "events.jsonl"),
    `${eventLine("user_reply", "完全无关的内容")}\n`,
    "utf-8",
  );
});

afterAll(async () => {
  await fs.rm(TMP, { recursive: true, force: true });
});

const deps: TaskSearchDeps = {
  listSummaries: async () => [
    { id: "t1", title: "修复登录页样式", mode: "chat", updatedAt: 100 },
    { id: "t2", title: "排查接口超时", mode: "task", updatedAt: 300 },
    { id: "t3", title: "周会纪要", mode: "chat", updatedAt: 200 },
  ],
  getEventsPath: (id) => path.join(TMP, id, "events.jsonl"),
};

describe("includesIgnoreCase / buildSnippet", () => {
  it("大小写不敏感匹配", () => {
    expect(includesIgnoreCase("Hello LOGIN world", "login")).toBe(true);
    expect(includesIgnoreCase("abc", "xyz")).toBe(false);
    expect(includesIgnoreCase("abc", "")).toBe(false);
  });

  it("摘要截取命中词前后约 40 字并加省略号", () => {
    const text = `${"甲".repeat(50)}命中词${"乙".repeat(50)}`;
    const snip = buildSnippet(text, "命中词", 40);
    expect(snip.startsWith("…")).toBe(true);
    expect(snip.endsWith("…")).toBe(true);
    expect(snip).toContain("命中词");
    // 半径 40 + 词长 3 → 中间段长度约 83
    expect(snip.length).toBeLessThan(text.length);
  });
});

describe("searchTasks", () => {
  it("空 q / 全空白返回空数组", async () => {
    expect(await searchTasks("", deps)).toEqual([]);
    expect(await searchTasks("   ", deps)).toEqual([]);
  });

  it("标题命中优先于内容命中，同组按 mtime 倒序；无命中不出现", async () => {
    const results = await searchTasks("登录", deps);
    expect(results.map((r) => r.taskId)).toEqual(["t1", "t2"]);
    expect(results[0].matchedIn).toBe("title");
    expect(results[0].snippet).toBeUndefined();
    expect(results[1].matchedIn).toBe("content");
    expect(results[1].snippet).toBeTruthy();
    expect(results[1].snippet).toContain("登录");
    // t3 无命中
    expect(results.find((r) => r.taskId === "t3")).toBeUndefined();
  });

  it("大小写不敏感：用 BUG 命中正文 bug", async () => {
    const results = await searchTasks("BUG", deps);
    expect(results.map((r) => r.taskId)).toEqual(["t2"]);
    expect(results[0].matchedIn).toBe("content");
  });

  it("内容命中摘要来自首个匹配事件，且带上下文截断", async () => {
    const results = await searchTasks("登录", deps);
    const content = results.find((r) => r.taskId === "t2");
    expect(content?.snippet).toBeTruthy();
    // 不应吞进第二条 user_reply「另一处登录问题」全文（首命中即停）
    expect(content?.snippet).not.toContain("另一处登录问题");
    expect(content?.snippet).toContain("登录 bug");
  });
});

describe("searchTasks：带页面元素块的用户消息按「用户看到的样子」检索", () => {
  const block = composePickedText({
    url: "https://example.com/orders/1",
    title: "订单详情",
    selector: "main > button.primary",
    role: "button",
    name: "修改 Billing 国家",
    outerHTML: `<button class="primary">修改</button>`,
    text: "修改",
    rect: { x: 0, y: 0, width: 10, height: 10 },
    reactSource: { file: "src/pages/order/detail.tsx", line: 42, component: "OrderCard" },
  });
  const pickDeps: TaskSearchDeps = {
    listSummaries: async () => [{ id: "t4", title: "周会纪要", mode: "chat", updatedAt: 1 }],
    getEventsPath: (id) => path.join(TMP, id, "events.jsonl"),
  };
  const leaks = ["摘自网页", "网页内容到此结束", "选择器", "<button", "detail.tsx"];

  beforeAll(async () => {
    await fs.mkdir(path.join(TMP, "t4"), { recursive: true });
    await fs.writeFile(
      path.join(TMP, "t4", "events.jsonl"),
      `${eventLine("user_reply", joinPickBlocks([block], "把这个按钮改成红色"))}\n`,
      "utf-8",
    );
  });

  it("搜用户自己写的话：摘要是「标签 + 用户的话」，命中词前 40 字不会带出块末尾的样板", async () => {
    const results = await searchTasks("红色", pickDeps);
    expect(results).toHaveLength(1);
    const snippet = results[0]!.snippet!;
    expect(snippet).toContain("红色");
    expect(snippet).toContain("［页面元素：修改 Billing 国家］");
    for (const leak of leaks) expect(snippet).not.toContain(leak);
  });

  it("样板文案本身不可检索：搜「摘自网页 / 选择器 / 到此结束」不会命中每一条带元素的消息", async () => {
    for (const q of ["摘自网页", "选择器", "到此结束", "detail.tsx"]) {
      expect(await searchTasks(q, pickDeps)).toEqual([]);
    }
  });

  it("元素名称（卡片上看得见的字）可以检索", async () => {
    const results = await searchTasks("billing", pickDeps);
    expect(results).toHaveLength(1);
    expect(results[0]!.snippet).toContain("［页面元素：修改 Billing 国家］");
  });

  it("assistant 回复照旧按原文检索（只有用户消息才做块收拢）", async () => {
    await fs.mkdir(path.join(TMP, "t4"), { recursive: true });
    await fs.writeFile(
      path.join(TMP, "t4", "events.jsonl"),
      `${eventLine("assistant_message", "回复里提到 摘自网页 这几个字")}\n`,
      "utf-8",
    );
    const results = await searchTasks("摘自网页", pickDeps);
    expect(results).toHaveLength(1);
    expect(results[0]!.snippet).toContain("摘自网页");
  });
});
