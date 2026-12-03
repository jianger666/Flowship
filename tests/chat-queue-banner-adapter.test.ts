/**
 * chat 排队条（ChatQueueBanner）的接线：它交给共用面板 QueueBanner 的 adapter。
 *
 * 背景（第 42 轮评审 P3-8）：chat 适配器给「立即发送」文案传 `runActive: true`——排队条本来就只在 run 进行中才出现
 * （`effectiveQueueCount` 按 chat-view 的 run latch 判定，与 `task.runStatus` 不是同一个量），所以它**不能**去读
 * `task.runStatus`：两者错开的瞬间（latch 还亮着、runStatus 已 idle）读 runStatus，会把「会打断」说成「立即发送、不用确认」。
 * 这条原来只靠 queue-banner.test 里读源码文本的钉子，换个写法就绕过去；这里改成真渲染、看 adapter 吐出来的文案。
 * （task 那一份的对照见 talk-queue-banner-adapter.test.ts：task 的排队条恰恰要按 runStatus 判。）
 *
 * 面板本体用假的 QueueBanner 顶掉，只抓它收到的 props（没有 jsdom，SSR 一次就够拿到 adapter）。
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { sendNowCopy } from "@/lib/queue-banner";
import type { Task } from "@/lib/types";

interface CapturedProps {
  adapter: {
    sendNowCopy: (row: { id: string }) => ReturnType<typeof sendNowCopy>;
  };
}

const h = vi.hoisted(() => ({
  captured: null as unknown,
  /** 设置里的自定义 provider 列表（resolveTaskProvider 据此认「会话绑定的 provider 还在不在」） */
  customProviders: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/components/tasks/queue-banner", () => ({
  QueueBanner: (props: unknown) => {
    h.captured = props;
    return null;
  },
}));

vi.mock("@/lib/local-store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/local-store")>();
  return {
    ...original,
    getSettings: () => ({ ...original.getSettings(), customProviders: h.customProviders }),
  };
});

const { ChatQueueBanner } = await import("@/components/tasks/chat-queue-banner");

const chatTask = (runStatus: Task["runStatus"], provider?: string): Task =>
  ({
    id: "c1",
    mode: "chat",
    runStatus,
    repoStatus: "developing",
    events: [],
    ...(provider ? { provider } : {}),
  }) as unknown as Task;

const render = (runStatus: Task["runStatus"], provider?: string): CapturedProps => {
  h.captured = null;
  renderToStaticMarkup(
    createElement(ChatQueueBanner, { task: chatTask(runStatus, provider), queuedCount: 2, autoOpenTick: 0 }),
  );
  expect(h.captured, "ChatQueueBanner 应渲染共用面板 QueueBanner").not.toBeNull();
  return h.captured as CapturedProps;
};

beforeEach(() => {
  h.customProviders = [];
});

describe("chat 排队条：「立即发送」文案只看会话绑定的 provider，不看 task.runStatus（排队条出现 = run 在进行）", () => {
  it.each(["running", "idle", "awaiting_user", "error"] as const)(
    "Cursor（含老会话缺省 provider）：不论 runStatus=%s，都是「插话、不中断」、不用确认",
    (runStatus) => {
      const { adapter } = render(runStatus);
      const copy = adapter.sendNowCopy({ id: "q1" });
      expect(copy).toEqual(sendNowCopy("steer"));
      expect(copy.confirm).toBeNull();
    },
  );

  it.each(["running", "idle", "awaiting_user", "error"] as const)(
    "自定义 provider（没有 steer）：不论 runStatus=%s，都如实说会停止当前回复、并先确认——runStatus 已 idle 也不能说成「立即发送、不用确认」",
    (runStatus) => {
      h.customProviders = [
        { id: "cp_x", name: "内网网关", baseUrl: "https://gw.example.com", apiKey: "", format: "auto" },
      ];
      const { adapter } = render(runStatus, "cp_x");
      const copy = adapter.sendNowCopy({ id: "q1" });
      expect(copy).toEqual(sendNowCopy("interrupt"));
      expect(copy.confirm).not.toBeNull();
      expect(copy.confirm?.description).toContain("当前模型不支持中途插话");
    },
  );

  it("会话绑定的 provider 条目已被删：落回 Cursor，按 Cursor 预判（与发送路径同一口径）", () => {
    h.customProviders = [];
    const { adapter } = render("running", "cp_deleted");
    expect(adapter.sendNowCopy({ id: "q1" })).toEqual(sendNowCopy("steer"));
  });
});
