/**
 * 事件流内联搜索纯函数单测
 */
import { describe, expect, it } from "vitest";

import {
  extractSearchableFieldsFromEvent,
  findRenderIndexForEventId,
  normalizeEventStreamSearchQuery,
  searchEventStreamRenderOccurrences,
} from "@/lib/event-stream-search";
import type { TaskEvent } from "@/lib/types";

const ev = (
  partial: Partial<TaskEvent> & Pick<TaskEvent, "id" | "kind" | "text">,
): TaskEvent =>
  ({
    ts: 1,
    actionId: "a1",
    meta: {},
    ...partial,
  }) as TaskEvent;

describe("normalizeEventStreamSearchQuery", () => {
  it("trim + 小写", () => {
    expect(normalizeEventStreamSearchQuery("  Foo  ")).toBe("foo");
  });

  it("空白视为空查询", () => {
    expect(normalizeEventStreamSearchQuery("   ")).toBe("");
  });
});

const extractSearchableTextsFromEvent = (e: TaskEvent): string[] =>
  extractSearchableFieldsFromEvent(e).map((f) => f.text);

describe("extractSearchableFieldsFromEvent", () => {
  it("只索引 AI 回复正文", () => {
    const texts = extractSearchableTextsFromEvent(
      ev({ id: "1", kind: "assistant_message", text: "Hello World" }),
    );
    expect(texts.join(" ")).toContain("Hello World");
    expect(texts.join("\n").toLowerCase()).toContain("world");
    expect(
      extractSearchableTextsFromEvent(
        ev({ id: "user", kind: "user_reply", text: "Hello from user" }),
      ),
    ).toEqual([]);
    expect(
      extractSearchableTextsFromEvent(
        ev({ id: "thinking", kind: "thinking", text: "Hello in thought" }),
      ),
    ).toEqual([]);
  });

  it("不索引 tool_call / tool_result（渲染为 ToolBlock）", () => {
    expect(
      extractSearchableTextsFromEvent(
        ev({
          id: "2",
          kind: "tool_call",
          text: "读取文件",
          meta: {
            name: "read",
            args: '{"path":"/src/app/page.tsx"}',
          },
        }),
      ),
    ).toEqual([]);
    expect(
      extractSearchableTextsFromEvent(
        ev({
          id: "3",
          kind: "tool_result",
          text: "done",
          meta: { output: "secret MR path", name: "read" },
        }),
      ),
    ).toEqual([]);
  });

  it("不索引过程和状态正文", () => {
    expect(
      extractSearchableTextsFromEvent(
        ev({ id: "3", kind: "action_start", text: "开始 Build 阶段" }),
      ),
    ).toEqual([]);
  });

});

describe("searchEventStreamRenderOccurrences", () => {
  it("不索引合并后的思考过程", () => {
    const occurrences = searchEventStreamRenderOccurrences(
      [
        {
          id: "group-1",
          kind: "__work_group__",
          members: [
            {
              id: "thinking-1",
              kind: "thinking",
              text: "first fragment\nsecond target fragment",
            },
          ],
        },
      ],
      "target",
    );

    expect(occurrences).toHaveLength(0);
  });

  it("只索引正在生成的 AI 回复，不索引待发送用户消息", () => {
    const occurrences = searchEventStreamRenderOccurrences(
      [
        { id: "pending-1", kind: "__pending_local__", text: "queued target" },
        { id: "__streaming__", kind: "__streaming__", text: "live target" },
      ],
      "target",
    );
    expect(occurrences.map((item) => item.ownerId)).toEqual(["__streaming__"]);
  });
});

describe("findRenderIndexForEventId", () => {
  it("工作过程组内成员映射到组行", () => {
    const idx = findRenderIndexForEventId(
      [
        { id: "u1", kind: "user_reply" },
        {
          id: "g1",
          kind: "__work_group__",
          members: [{ id: "t1" }, { id: "t2" }],
        },
      ],
      "t2",
    );
    expect(idx).toBe(1);
  });
});
