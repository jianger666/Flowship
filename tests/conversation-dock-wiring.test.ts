/**
 * ConversationDock 的「胶水」行为（第三十六轮 review P2-5）：chat / task 共用的输入区，两种摆法（island / footer）
 * 与 hideComposer 终态下，**把什么交给控制层、把什么交给渲染层、插槽摆在哪**。
 *
 * 为什么用 mock 子组件而不是整树 SSR：这些是 Dock 自己的决定（autoFocus 跟摆法走、visible 跟 hideComposer 走、
 * 队列条只在 island 交给输入岛、定时条两种摆法都在），不是 useConversationComposer / ConversationComposer 的行为——
 * 它们各自有测试（tests/use-conversation-composer.test.ts、tests/composer-submit-state.test.ts）。
 * 真实 DOM 里「队列条最终落在输入岛里还是输入条上方」由 tests/conversation-pane-render.test.ts 整树渲染钉住。
 *
 * 之前这一层是零覆盖：评审指出把 `autoFocus: layout === "island"` 写反、或把 `visible` 漏传（终态下 Cmd/Ctrl+J 还在拦、
 * 「引用到对话」假成功），全套 31 000 个用例照样绿。
 */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ConversationChannel } from "@/lib/conversation-channel";
import type { ComposerView } from "@/lib/conversation-composer";
import type { Task } from "@/lib/types";

const h = vi.hoisted(() => ({
  hookOptions: [] as Array<Record<string, unknown>>,
  composerProps: [] as Array<Record<string, unknown>>,
  chipProps: [] as Array<Record<string, unknown>>,
  view: null as unknown,
  awaitingAsk: false,
}));

vi.mock("@/hooks/use-conversation-composer", () => ({
  useConversationComposer: (options: Record<string, unknown>) => {
    h.hookOptions.push(options);
    return { composerProps: { fromHook: true }, view: h.view, awaitingAsk: h.awaitingAsk };
  },
}));
vi.mock("@/components/conversation-composer", () => ({
  ConversationComposer: (props: Record<string, unknown>) => {
    h.composerProps.push(props);
    return createElement(
      "section",
      { "data-composer": "1" },
      props.topRow as ReactNode,
      props.queueBanner as ReactNode,
      props.leading as ReactNode,
    );
  },
}));
vi.mock("@/components/tasks/schedule-chip", () => ({
  ScheduleChip: (props: Record<string, unknown>) => {
    h.chipProps.push(props);
    return createElement("i", { "data-chip": "1" });
  },
}));

import { ConversationDock, type ConversationDockProps } from "@/components/conversation-dock";

const view: ComposerView = {
  running: true,
  stopOnly: false,
  stopLabel: "停止（含 2 个后台子代理）",
  allowQueueWhileRunning: true,
  busy: true,
  submitting: false,
};

const task = {
  id: "t1",
  mode: "task",
  events: [{ id: "e1", ts: 1, kind: "info", text: "x" }],
} as unknown as Task;

const channel: ConversationChannel = {
  send: async () => true,
  submitting: false,
  stop: async () => {},
  stopping: false,
};

const marker = (name: string) => createElement("b", { "data-slot": name }, name);

const render = (over: Partial<ConversationDockProps> = {}) =>
  renderToStaticMarkup(
    createElement(ConversationDock, {
      kind: "task",
      layout: "footer",
      task,
      channel,
      isRunning: true,
      backgroundSubagentCount: 2,
      ...over,
    }),
  );

beforeEach(() => {
  h.hookOptions.length = 0;
  h.composerProps.length = 0;
  h.chipProps.length = 0;
  h.view = view;
  h.awaitingAsk = false;
});

describe("ConversationDock → useConversationComposer 的入参", () => {
  it("autoFocus 跟摆法走：island（chat 的主交互）自动聚焦；footer（task 的次要入口）不抢焦点", () => {
    render({ layout: "island" });
    render({ layout: "footer" });
    expect(h.hookOptions.map((o) => o.autoFocus)).toEqual([true, false]);
  });

  it("visible 跟 hideComposer 走：只读终态没有可交互输入框，不拦 Cmd/Ctrl+J、不接外部投递", () => {
    render({ layout: "island" });
    render({ layout: "island", hideComposer: true });
    render({ layout: "footer", hideComposer: true });
    expect(h.hookOptions.map((o) => o.visible)).toEqual([true, false, false]);
  });

  it("会话形态 / 运行态 / 后台子代理数 / 通道 / ComposerApi 槽原样交给控制层", () => {
    const apiRef = { current: null };
    render({ kind: "chat", layout: "island", isRunning: false, backgroundSubagentCount: 3, apiRef });
    const o = h.hookOptions[0];
    expect(o.kind).toBe("chat");
    expect(o.task).toBe(task);
    expect(o.channel).toBe(channel);
    expect(o.isRunning).toBe(false);
    expect(o.backgroundSubagentCount).toBe(3);
    expect(o.apiRef).toBe(apiRef);
  });

  it("hideComposer 时控制层仍然挂着（草稿不因终态而丢），只是不可见", () => {
    render({ layout: "footer", hideComposer: true });
    expect(h.hookOptions).toHaveLength(1);
  });
});

describe("ConversationDock → ConversationComposer 的 props", () => {
  it("island：队列条交给输入岛（queueBanner），容器居中限宽；hook 返回的 composerProps 铺进去", () => {
    const queue = marker("queue");
    render({ layout: "island", queue });
    const p = h.composerProps[0];
    expect(p.fromHook).toBe(true);
    expect(p.queueBanner).toBe(queue);
    expect(p.className).toBe("mx-auto w-full max-w-3xl");
  });

  it("footer：队列条不交给输入条（它摆在输入条外面的上方），也没有居中限宽", () => {
    render({ layout: "footer", queue: marker("queue") });
    const p = h.composerProps[0];
    expect(p.queueBanner).toBeUndefined();
    expect(p.className).toBeUndefined();
  });

  it("topRow 原样交给输入条；leading 给节点就原样、给函数就带着输入条此刻的状态调用", () => {
    const topRow = marker("top");
    const leadingNode = marker("lead");
    render({ layout: "island", topRow, leading: leadingNode });
    expect(h.composerProps[0].topRow).toBe(topRow);
    expect(h.composerProps[0].leading).toBe(leadingNode);

    h.composerProps.length = 0;
    h.awaitingAsk = true;
    const seen: unknown[] = [];
    render({
      layout: "footer",
      leading: (ctx) => {
        seen.push(ctx);
        return marker("lead-fn");
      },
    });
    // 插槽据此决定禁用 / 文案，不必自己再推一遍：ComposerView 全部字段 + awaitingAsk
    expect(seen).toEqual([{ ...view, awaitingAsk: true }]);
  });
});

describe("ConversationDock：队列条 / 定时条 / 输入条的位置（两种摆法 × 是否 hideComposer）", () => {
  const order = (html: string, ...needles: string[]) => needles.map((n) => html.indexOf(n));

  it("footer：队列条 → 定时条 → 输入条（队列条在定时条之前、都在输入条之外的上方）", () => {
    const html = render({ layout: "footer", queue: marker("queue") });
    const [q, chip, composer] = order(html, 'data-slot="queue"', 'data-chip="1"', 'data-composer="1"');
    expect(q).toBeGreaterThanOrEqual(0);
    expect(q).toBeLessThan(chip);
    expect(chip).toBeLessThan(composer);
    // 输入条包在一条带上边框的容器里（通栏条），队列条不在它里面
    expect(html.slice(0, composer)).toContain("border-t");
    expect(html.slice(0, q)).not.toContain("border-t");
  });

  it("island：定时条在岛外上方、队列条随输入岛（在输入条内部渲染，不在岛外）", () => {
    const html = render({ layout: "island", queue: marker("queue") });
    const [chip, composer, q] = order(html, 'data-chip="1"', 'data-composer="1"', 'data-slot="queue"');
    expect(chip).toBeLessThan(composer);
    // mock 的输入条把 queueBanner 渲染在自己里面：它出现在 composer 开标签之后
    expect(q).toBeGreaterThan(composer);
    // 岛外没有第二份队列条
    expect(html.match(/data-slot="queue"/g)).toHaveLength(1);
  });

  it("island + hideComposer：不画输入条；队列条退到岛外照常显示，定时条照常显示", () => {
    const html = render({ layout: "island", hideComposer: true, queue: marker("queue") });
    expect(html).not.toContain('data-composer="1"');
    expect(html).toContain('data-slot="queue"');
    expect(html).toContain('data-chip="1"');
    expect(html.match(/data-slot="queue"/g)).toHaveLength(1);
    expect(order(html, 'data-slot="queue"', 'data-chip="1"')[0]).toBeLessThan(
      html.indexOf('data-chip="1"'),
    );
  });

  it("footer + hideComposer：不画输入条（连带它的容器）；队列条、定时条照常显示", () => {
    const html = render({ layout: "footer", hideComposer: true, queue: marker("queue") });
    expect(html).not.toContain('data-composer="1"');
    expect(html).not.toContain("border-t");
    expect(html).toContain('data-slot="queue"');
    expect(html).toContain('data-chip="1"');
  });

  it("定时条：两种摆法都在，拿到本会话的 taskId / events；inset 只有 footer（自带左右留白）", () => {
    render({ layout: "island" });
    render({ layout: "footer" });
    expect(h.chipProps.map((p) => p.taskId)).toEqual(["t1", "t1"]);
    expect(h.chipProps.map((p) => p.events)).toEqual([task.events, task.events]);
    expect(h.chipProps.map((p) => p.inset)).toEqual([undefined, true]);
  });
});
