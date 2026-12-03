/**
 * task 排队条（TalkQueueBanner）的接线：它交给共用面板 QueueBanner 的 adapter / rows / 条数。
 *
 * 背景（第 36 轮评审 P3）：「立即发送」的文案由 `sendNowCopyFor({ provider, runActive, steerable, interrupts })` 统一给，
 * chat / task 两个适配器各自把「任务绑定的 provider」「agent 有没有在跑」「这一行能不能插话」接进去——
 * `tests/queue-banner.test.ts` 的接线契约只读了 queue-banner.tsx + chat-queue-banner.tsx，
 * task 这一份（talk-queue-banner.tsx）没人看：runActive 接成别的字段、或这一行的来源没传进去，
 * 都会让「会打断正在改代码的 agent」的那次点击不再先确认（或把明明会打断的群属主消息说成「插话」）。
 *
 * 面板本体用假的 QueueBanner 顶掉，只抓它收到的 props（没有 jsdom，SSR 一次就够拿到 adapter）。
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { sendNowCopy, sendNowCopyFor, taskSendNowCopy } from "@/lib/queue-banner";
import { TALK_QUEUE_GONE_CODE, type TalkQueueItem } from "@/lib/talk-queue";
import type { Task } from "@/lib/types";

interface CapturedRow {
  id: string;
  text: string;
  canEdit: boolean;
  canSendNow: boolean;
  sendNowSteerable: boolean;
  allowEmptyEdit: boolean;
  held: boolean;
}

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
    sendNowCopy: (row: CapturedRow) => ReturnType<typeof taskSendNowCopy>;
  };
  rows: CapturedRow[];
}

const h = vi.hoisted(() => ({
  captured: null as unknown,
  /** 设置里的自定义 provider 列表（resolveTaskProvider 据此认「任务绑定的 provider 还在不在」） */
  customProviders: [] as Array<Record<string, unknown>>,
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

// 任务绑定的自定义 provider 只有在设置里有这一条时才认（否则 resolveTaskProvider 落回 Cursor）
vi.mock("@/lib/local-store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/local-store")>();
  return {
    ...original,
    getSettings: () => ({ ...original.getSettings(), customProviders: h.customProviders }),
  };
});

vi.mock("@/lib/task-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/task-store")>()),
  fetchTalkQueueEditTexts: h.fetchTalkQueueEditTexts,
  updateTalkQueueItem: h.updateTalkQueueItem,
  removeTalkQueueItems: h.removeTalkQueueItems,
  sendTalkQueueItemNow: h.sendTalkQueueItemNow,
}));

const { TalkQueueBanner } = await import("@/components/tasks/talk-queue-banner");
const { ApiRequestError } = await import("@/lib/task-store");

const taskOf = (runStatus: Task["runStatus"], provider?: string): Task =>
  ({
    id: "t1",
    mode: "task",
    runStatus,
    repoStatus: "developing",
    events: [],
    ...(provider ? { provider } : {}),
  }) as unknown as Task;

const item = (over: Partial<TalkQueueItem> = {}): TalkQueueItem => ({
  id: "q1",
  source: "app",
  preview: "排着的那句",
  createdAt: 1,
  ...over,
});

const render = (
  runStatus: Task["runStatus"],
  talkQueue: TalkQueueItem[] = [item()],
  provider?: string,
): CapturedProps => {
  h.captured = null;
  renderToStaticMarkup(
    createElement(TalkQueueBanner, { task: taskOf(runStatus, provider), talkQueue }),
  );
  expect(h.captured, "TalkQueueBanner 应渲染共用面板 QueueBanner").not.toBeNull();
  return h.captured as CapturedProps;
};

beforeEach(() => {
  vi.clearAllMocks();
  h.customProviders = [];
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

describe("task 排队条：「立即发送」文案按这一行的来源 + 任务绑定的 provider + 此刻 agent 有没有在跑", () => {
  const owner = item({ id: "g", source: "group_owner", preview: "群里说的" });

  it("agent 在跑 + Cursor + 我自己排的（app）：插话、不确认（不再停止这一轮）", () => {
    const props = render("running", [item({ id: "a" })]);
    const copy = props.adapter.sendNowCopy(props.rows[0]!);
    expect(copy).toEqual(sendNowCopy("steer"));
    expect(copy).toEqual(
      sendNowCopyFor({ provider: "cursor", runActive: true, steerable: true, interrupts: "action" }),
    );
    expect(copy.confirm).toBeNull();
  });

  it("agent 在跑 + 群属主在群里说的话：仍是打断重发——先确认，并如实说明会中断这一轮（回答要按这一轮的回群登记投群，插不进去）", () => {
    const props = render("running", [item({ id: "a" }), owner]);
    const row = props.rows.find((r) => r.id === "g")!;
    expect(row.sendNowSteerable).toBe(false);
    const copy = props.adapter.sendNowCopy(row);
    expect(copy).toEqual(taskSendNowCopy(true));
    expect(copy.confirm?.confirmLabel).toBe("停止并发送");
    expect(copy.confirm?.description).toContain("半成品");
    // 同一个面板里两行文案不同：app 行仍是插话
    expect(props.adapter.sendNowCopy(props.rows.find((r) => r.id === "a")!).confirm).toBeNull();
  });

  it("agent 在跑 + 这一条显式选了模型（快照 hasForceModel）：换模型要另起 run、不插话——先确认并如实说明会中断（不能说「不中断」却把正在改代码的 action 停了）", () => {
    const props = render("running", [
      item({ id: "a" }),
      item({ id: "fm", hasForceModel: true, preview: "换个模型答" }),
    ]);
    const row = props.rows.find((r) => r.id === "fm")!;
    expect(row.sendNowSteerable).toBe(false);
    const copy = props.adapter.sendNowCopy(row);
    expect(copy).toEqual(taskSendNowCopy(true));
    expect(copy.confirm?.description).toContain("半成品");
    // 同一个面板里没换模型的那行仍是插话
    const plain = props.rows.find((r) => r.id === "a")!;
    expect(plain.sendNowSteerable).toBe(true);
    expect(props.adapter.sendNowCopy(plain).confirm).toBeNull();
  });

  it("agent 在跑 + 任务绑定的是自定义 provider（没有 steer）：app 的行也只能打断重发", () => {
    h.customProviders = [
      { id: "cp_x", name: "内网网关", baseUrl: "https://gw.example.com", apiKey: "", format: "auto" },
    ];
    const props = render("running", [item({ id: "a" })], "cp_x");
    const copy = props.adapter.sendNowCopy(props.rows[0]!);
    expect(copy).toEqual(taskSendNowCopy(true));
    expect(copy.confirm).not.toBeNull();
  });

  it("任务绑定的 provider 条目已被删：resolveTaskProvider 落回 Cursor，按 Cursor 预判（与发送路径同一口径）", () => {
    h.customProviders = [];
    const props = render("running", [item({ id: "a" })], "cp_deleted");
    expect(props.adapter.sendNowCopy(props.rows[0]!)).toEqual(sendNowCopy("steer"));
  });

  it.each(["idle", "awaiting_user", "error"] as const)(
    "agent 没在跑（runStatus=%s）：这条 1 秒内本来就会送出，不插话也不打断、不用确认（群属主的行也一样）",
    (runStatus) => {
      const props = render(runStatus, [item({ id: "a" }), owner]);
      for (const row of props.rows) {
        const copy = props.adapter.sendNowCopy(row);
        expect(copy).toEqual(taskSendNowCopy(false));
        expect(copy.confirm).toBeNull();
      }
    },
  );

  it("文案按点击那一刻的 task 算（adapter 每次渲染重建、读最新 runStatus；不是挂载时的快照）", () => {
    // 同一个 TalkQueueBanner 在 SSE 推来新 task 后重渲染：新的 adapter 看到新的运行态
    const idle = render("idle", [owner]);
    expect(idle.adapter.sendNowCopy(idle.rows[0]!).confirm).toBeNull();
    const running = render("running", [owner]);
    expect(running.adapter.sendNowCopy(running.rows[0]!).confirm).not.toBeNull();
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
    expect(props.rows[0]).toMatchObject({
      canEdit: true,
      canSendNow: true,
      sendNowSteerable: true,
      allowEmptyEdit: false,
      held: false,
    });
    expect(props.rows[1]).toMatchObject({
      canEdit: false,
      canSendNow: false,
      sendNowSteerable: false,
      held: true,
    });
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
