/**
 * 回归：「分享到需求群」有没有，只看**会话形态**（有没有需求群入口，lib/lightweight-task.hasRequirementGroupEntry），
 * 不看事件流的版式：
 *  - task：任务头恒有「需求群」入口 → 日常任务（无飞书链接）也出现；
 *  - chat：无飞书链接 → 不出现（没有建群入口、不能凭空给每个对话建群）；有飞书链接 → 出现（1.9.42 行为）。
 * 真渲染 EventRow（SSR），不是源码字符串；放到 tests/ 下即可跑。
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { EventRow } from "@/components/tasks/event-stream/rows";
import { DialogProvider } from "@/hooks/use-dialog";
import type { StreamLayout } from "@/lib/stream-layout";
import type { Task, TaskEvent } from "@/lib/types";

const STORY = "https://project.feishu.cn/x/story/detail/1";
const mk = (over: Partial<Task>): Task =>
  ({ id: "t1", title: "x", mode: "chat", actions: [], events: [], repoPaths: [], ...over }) as unknown as Task;
const ev = { id: "e1", ts: 1, kind: "assistant_message", text: "AI 的回复" } as unknown as TaskEvent;
const html = (task: Task, layout: StreamLayout) =>
  renderToStaticMarkup(
    createElement(DialogProvider, null, createElement(EventRow, { ev, taskId: task.id, task, layout })),
  );

describe("AI 回复的「分享到需求群」按会话形态出现", () => {
  it("对照：复制原文在所有形态都有（证明这里真渲染出了动作条）", () => {
    expect(html(mk({}), "centered")).toContain("复制原文");
    expect(html(mk({ mode: "task" }), "panel")).toContain("复制原文");
  });
  it("chat 没有飞书链接 → 不出现（没有需求群入口、不能凭空给每个对话建群）", () => {
    expect(html(mk({ feishuStoryUrl: undefined }), "centered")).not.toContain("分享到需求群");
  });
  it("chat 有飞书链接 → 出现（和 1.9.42 一致）", () => {
    expect(html(mk({ feishuStoryUrl: STORY }), "centered")).toContain("分享到需求群");
  });
  it("task 日常任务（没有飞书链接）→ 出现（任务头恒有需求群入口）", () => {
    expect(html(mk({ mode: "task", feishuStoryUrl: undefined }), "panel")).toContain("分享到需求群");
  });
  it("task 需求任务 → 出现", () => {
    expect(html(mk({ mode: "task", feishuStoryUrl: STORY }), "panel")).toContain("分享到需求群");
  });
  it("版式只管长相、不改这条规则：chat 换 panel 版式照旧不出现，task 换 centered 版式照旧出现（子代理抽屉就是 task + centered）", () => {
    expect(html(mk({ feishuStoryUrl: undefined }), "panel")).not.toContain("分享到需求群");
    expect(html(mk({ mode: "task", feishuStoryUrl: undefined }), "centered")).toContain("分享到需求群");
  });
});
