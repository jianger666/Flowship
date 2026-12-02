/**
 * task 排队条（TalkQueueBanner）的接线：它交给共用面板 QueueBanner 的 adapter / rows / 条数。
 *
 * 背景（第 36 轮评审 P3）：「立即发送」的文案现在由 `sendNowCopyFor({ kind, runActive })` 统一给，
 * chat / task 两个适配器各自把「形态」和「agent 有没有在跑」接进去——
 * `tests/queue-banner.test.ts` 的接线契约只读了 queue-banner.tsx + chat-queue-banner.tsx，
 * task 这一份（talk-queue-banner.tsx）没人看：形态写成 chat、或 runActive 接成别的字段，
 * 都会让「会打断正在改代码的 agent」的那次点击不再先确认。
 *
 * 面板本体用假的 QueueBanner 顶掉，只抓它收到的 props（没有 jsdom，SSR 一次就够拿到 adapter）。
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { sendNowCopyFor, taskSendNowCopy } from "@/lib/queue-banner";
import { TALK_QUEUE_GONE_CODE, type TalkQueueItem } from "@/lib/talk-queue";
import type { Task } from "@/lib/types";

interface CapturedProps {
  queuedCount: number;
  /** task 外壳吃 SSE 快照（rows），不另拉——所以不该有 fetchRows */
  fetchRows?: unknown;
  autoOpenTick: number;
  adapter: {
    loadEditText?: (row: { id: string }) => Promise<string | null>;
    save: (row: { id: string }, text: string) => Promise<{ text: string } | "gone">;
    remove: (row: { id: string }) => Promise<void>;
    prepareSendNow: (row: { id: string }) => (() => Promise<"sent" | "gone">) | null;
    sendNowCopy: () => ReturnType<typeof taskSendNowCopy>;
  };
  rows: Array<{
    id: string;
    text: string;
    canEdit: boolean;
    canSendNow: boolean;
    allowEmptyEdit: boolean;
    held: boolean;
  }>;
}

const h = vi.hoisted(() => ({
  captured: null as unknown,
  fetchTalkQueueEditTexts: vi.fn(),
  updateTalkQueueItem: vi.fn(),
  removeTalkQueueItems: vi.fn(),
  sendTalkQueueItemNow: vi.fn(),
}));

vi.mock("@/components/tasks/queue-banner", () => ({
  QueueBanner: (props: unknown) => {
    h.captured = props;
    return null;
  },
}));

vi.mock("@/lib/task-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/task-store")>()),
  fetchTalkQueueEditTexts: h.fetchTalkQueueEditTexts,
  updateTalkQueueItem: h.updateTalkQueueItem,
  removeTalkQueueItems: h.removeTalkQueueItems,
  sendTalkQueueItemNow: h.sendTalkQueueItemNow,
}));

const { TalkQueueBanner } = await import("@/components/tasks/talk-queue-banner");
const { ApiRequestError } = await import("@/lib/task-store");

const taskOf = (runStatus: Task["runStatus"]): Task =>
  ({ id: "t1", mode: "task", runStatus, repoStatus: "developing", events: [] }) as unknown as Task;

const item = (over: Partial<TalkQueueItem> = {}): TalkQueueItem => ({
  id: "q1",
  source: "app",
  preview: "排着的那句",
  createdAt: 1,
  ...over,
});

const render = (runStatus: Task["runStatus"], talkQueue: TalkQueueItem[] = [item()]): CapturedProps => {
  h.captured = null;
  renderToStaticMarkup(createElement(TalkQueueBanner, { task: taskOf(runStatus), talkQueue }));
  expect(h.captured, "TalkQueueBanner 应渲染共用面板 QueueBanner").not.toBeNull();
  return h.captured as CapturedProps;
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("task 排队条：外壳只是共用面板的适配器", () => {
  it("渲染结果就是共用面板：外壳自己不画任何 DOM（没有自造的 Popover / 旧文案）、不另拉服务端快照", () => {
    h.captured = null;
    const markup = renderToStaticMarkup(
      createElement(TalkQueueBanner, { task: taskOf("idle"), talkQueue: [item()] }),
    );
    expect(h.captured).not.toBeNull();
    // 面板被顶成 null：外壳多画一个字（自己的 Popover、「条消息排队中」之类的旧文案）这里都会冒出来
    expect(markup).toBe("");
    expect(h.captured as CapturedProps).not.toHaveProperty("fetchRows");
  });
});

describe("task 排队条：「立即发送」文案按 task 形态 + 此刻 agent 有没有在跑", () => {
  it("agent 在跑（runStatus=running）：先确认，并如实说明会中断这一轮（task 只有「打断重发」）", () => {
    const copy = render("running").adapter.sendNowCopy();
    expect(copy).toEqual(sendNowCopyFor({ kind: "task", runActive: true }));
    expect(copy).toEqual(taskSendNowCopy(true));
    expect(copy.confirm).not.toBeNull();
    expect(copy.confirm?.confirmLabel).toBe("停止并发送");
  });

  it.each(["idle", "awaiting_user", "error"] as const)(
    "agent 没在跑（runStatus=%s）：这条 1 秒内本来就会送出，不用确认",
    (runStatus) => {
      const copy = render(runStatus).adapter.sendNowCopy();
      expect(copy).toEqual(taskSendNowCopy(false));
      expect(copy.confirm).toBeNull();
    },
  );

  it("文案按点击那一刻的 task 算（adapter 每次渲染重建、读最新 runStatus；不是挂载时的快照）", () => {
    // 同一个 TalkQueueBanner 在 SSE 推来新 task 后重渲染：新的 adapter 看到新的运行态
    expect(render("idle").adapter.sendNowCopy().confirm).toBeNull();
    expect(render("running").adapter.sendNowCopy().confirm).not.toBeNull();
  });
});

describe("task 排队条：adapter 的动作都带本任务的 id，条目只认 SSE 快照", () => {
  it("rows / 条数来自传入的快照（整份、按来源决定能做什么）", () => {
    const props = render("idle", [
      item({ id: "a", source: "app", preview: "我排的" }),
      item({ id: "b", source: "group_reply", preview: "群回执", held: true }),
      item({ id: "c", source: "app", preview: "只有图", hasAttachments: true }),
    ]);
    expect(props.queuedCount).toBe(3);
    expect(props.rows.map((r) => r.id)).toEqual(["a", "b", "c"]);
    // 我自己输入条排的：可编辑 / 立即发送；群回执只能删
    expect(props.rows[0]).toMatchObject({ canEdit: true, canSendNow: true, allowEmptyEdit: false, held: false });
    expect(props.rows[1]).toMatchObject({ canEdit: false, canSendNow: false, held: true });
    // 带附件的条允许把文字清空
    expect(props.rows[2]).toMatchObject({ allowEmptyEdit: true });
  });

  it("删除：removeTalkQueueItems(本任务, [条目 id])", async () => {
    h.removeTalkQueueItems.mockResolvedValue(undefined);
    await render("idle").adapter.remove({ id: "q9" });
    expect(h.removeTalkQueueItems).toHaveBeenCalledWith("t1", ["q9"]);
  });

  it("立即发送：prepare 阶段不发请求；确认后调返回的闭包才真发（bootArgs 入队时已在服务端，不再传）", async () => {
    h.sendTalkQueueItemNow.mockResolvedValue("sent");
    const go = render("running").adapter.prepareSendNow({ id: "q9" });
    expect(go).not.toBeNull();
    expect(h.sendTalkQueueItemNow).not.toHaveBeenCalled();
    await expect(go!()).resolves.toBe("sent");
    expect(h.sendTalkQueueItemNow).toHaveBeenCalledWith("t1", "q9");
  });

  it("编辑起手要完整正文：按本任务取 ?full=1，没有这条 = null（已不在队里）", async () => {
    h.fetchTalkQueueEditTexts.mockResolvedValue({ q1: "完整的长消息" });
    const { adapter } = render("idle");
    await expect(adapter.loadEditText!({ id: "q1" })).resolves.toBe("完整的长消息");
    await expect(adapter.loadEditText!({ id: "q2" })).resolves.toBeNull();
    expect(h.fetchTalkQueueEditTexts).toHaveBeenCalledWith("t1");
  });

  it("保存编辑：成功回新文本；撞上「条目已不在队里」(409 queue_item_gone) 回 gone；其它错误照常抛", async () => {
    const { adapter } = render("idle");
    h.updateTalkQueueItem.mockResolvedValueOnce(item({ preview: "改好的" }));
    await expect(adapter.save({ id: "q1" }, "改好的")).resolves.toEqual({ text: "改好的" });
    expect(h.updateTalkQueueItem).toHaveBeenCalledWith("t1", "q1", "改好的");

    h.updateTalkQueueItem.mockRejectedValueOnce(
      new ApiRequestError("条目已不在队里", 409, { code: TALK_QUEUE_GONE_CODE }),
    );
    await expect(adapter.save({ id: "q1" }, "x")).resolves.toBe("gone");

    const boom = new ApiRequestError("服务端 500", 500);
    h.updateTalkQueueItem.mockRejectedValueOnce(boom);
    await expect(adapter.save({ id: "q1" }, "x")).rejects.toBe(boom);
  });
});
