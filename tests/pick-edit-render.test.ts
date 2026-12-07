/**
 * 页面元素卡片 × 「发出去之后」的渲染行为（评审 r53 P2-B：以前这几处只有 `toContain("pick.finalText")` 这类源码字面断言，
 * 改回旧写法也可能是绿的）。这里用服务端渲染真跑组件，看最终 HTML：
 *   1. 气泡「编辑」表单（UserEditForm，经 EventRow 的编辑态）：textarea 里只有用户的话、块是可移除的卡片、没有样板；
 *   2. 等待中的占位气泡（PendingLocalReplyRow 的 inflight / 排队中两种外观）：只读卡片 + 用户的话，没有样板。
 * 排队横幅的编辑态（queue-banner）要真点击才进得去，它与上面共用 usePickAwareDraft，行为见 tests/use-pick-aware-draft.test.ts。
 *
 * 弹层（卡片点开的详情）关闭时 DOM 里没有内容，所以「不含样板」类断言只对卡片 / 正文 / textarea 有意义，弹层内容见
 * tests/pick-blocks.test.ts 的 describePickBlockDetail。
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { composePickedText } from "@/components/browser/pick-compose";
import { EventRow, PendingLocalReplyRow } from "@/components/tasks/event-stream/rows";
import { ImagePreviewProvider } from "@/components/ui/image-preview";
import { DialogProvider } from "@/hooks/use-dialog";
import { rowViewStateStore } from "@/lib/event-row-view-state";
import { joinPickBlocks } from "@/lib/pick-blocks";
import { userEditViewKeys } from "@/lib/row-view-keys";
import type { Task, TaskEvent } from "@/lib/types";

const TASK_ID = "t_pick_edit";
const task = {
  id: TASK_ID,
  title: "x",
  mode: "chat",
  actions: [],
  events: [],
  repoPaths: [],
} as unknown as Task;

const block = (name: string): string =>
  composePickedText({
    url: "https://example.com/orders/1",
    title: "订单详情",
    selector: "main > button.primary",
    role: "button",
    name,
    outerHTML: `<button class="primary">改</button>`,
    text: "改",
    rect: { x: 0, y: 0, width: 10, height: 10 },
    reactSource: { file: "src/pages/order/detail.tsx", line: 42, component: "OrderCard" },
  });
const B1 = block("修改 Billing 国家");
const B2 = block("取消");

/** 任何一处都不该出现的样板 / 块里的字段（弹层关着，所以出现了就是画在了卡片 / 正文 / textarea 里） */
const LEAKS = ["摘自网页", "网页内容到此结束", "引用页面元素（", "main &gt; button.primary", "&lt;button", "detail.tsx"];
const expectNoLeak = (html: string): void => {
  for (const leak of LEAKS) expect(html, leak).not.toContain(leak);
};

const textareaValue = (html: string): string => {
  const m = /<textarea[^>]*>([\s\S]*?)<\/textarea>/.exec(html);
  if (!m) throw new Error(`没有 textarea：${html.slice(0, 300)}`);
  return m[1]!;
};

const userEv = (id: string, text: string): TaskEvent =>
  ({ id, ts: 1, kind: "user_reply", text }) as unknown as TaskEvent;

const renderRow = (ev: TaskEvent): string =>
  renderToStaticMarkup(
    createElement(
      DialogProvider,
      null,
      createElement(
        ImagePreviewProvider,
        null,
        createElement(EventRow, {
          ev,
          taskId: TASK_ID,
          task,
          layout: "centered",
          onEditInPlace: vi.fn(async () => true),
        } as never),
      ),
    ),
  );

const startEditing = (ev: TaskEvent, draft: string): void => {
  const k = userEditViewKeys(TASK_ID, ev.id);
  rowViewStateStore.set(k.editing, true);
  rowViewStateStore.set(k.draft, draft);
};

beforeEach(() => rowViewStateStore.clear());
afterEach(() => {
  rowViewStateStore.clear();
  vi.unstubAllGlobals();
});

describe("气泡原地编辑（UserEditForm）：textarea 只放用户的话，块是可移除的卡片", () => {
  it("带块 + 文字：textarea 里是那句话；两张卡片都带 ✕；没有任何样板", () => {
    const text = joinPickBlocks([B1, B2], "这里为什么不对");
    const ev = userEv("u1", text);
    startEditing(ev, text);
    const html = renderRow(ev);
    expect(textareaValue(html)).toBe("这里为什么不对");
    expect(html).toContain("移除页面元素：修改 Billing 国家");
    expect(html).toContain("移除页面元素：取消");
    expectNoLeak(html);
  });

  it("只发了卡片、没写字：textarea 是空的、卡片还在，也不渲出样板", () => {
    const text = joinPickBlocks([B1], "");
    const ev = userEv("u2", text);
    startEditing(ev, text);
    const html = renderRow(ev);
    expect(textareaValue(html)).toBe("");
    expect(html).toContain("移除页面元素：修改 Billing 国家");
    expectNoLeak(html);
  });

  it("没有块的消息：textarea 就是原文，没有卡片（纯透传）", () => {
    const ev = userEv("u3", "帮我看下这个 MR\n第二行");
    startEditing(ev, "帮我看下这个 MR\n第二行");
    const html = renderRow(ev);
    expect(textareaValue(html)).toBe("帮我看下这个 MR\n第二行");
    expect(html).not.toContain("移除页面元素");
  });

  it("草稿被虚拟列表持久化过（用户删掉了一张卡片）：重挂回来的编辑框只剩另一张", () => {
    const original = joinPickBlocks([B1, B2], "话");
    const ev = userEv("u4", original);
    startEditing(ev, joinPickBlocks([B2], "话改了"));
    const html = renderRow(ev);
    expect(textareaValue(html)).toBe("话改了");
    expect(html).toContain("移除页面元素：取消");
    expect(html).not.toContain("移除页面元素：修改 Billing 国家");
  });
});

describe("等待中的占位气泡（PendingLocalReplyRow）：只读卡片 + 用户的话", () => {
  const renderPending = (mode: "inflight" | "queued", text: string): string =>
    renderToStaticMarkup(
      createElement(DialogProvider, null, createElement(PendingLocalReplyRow, { text, mode, ownerId: "o1" })),
    );

  it("刚发出（inflight）：卡片 + 话，没有 ✕、没有样板；只发卡片时不留空文字块", () => {
    const html = renderPending("inflight", joinPickBlocks([B1], "接着说"));
    expect(html).toContain("查看引用的页面元素：修改 Billing 国家");
    expect(html).toContain("接着说");
    expect(html).not.toContain("移除页面元素");
    expectNoLeak(html);

    const cardOnly = renderPending("inflight", joinPickBlocks([B1], ""));
    expect(cardOnly).toContain("查看引用的页面元素：修改 Billing 国家");
    expectNoLeak(cardOnly);
  });

  it("排队中（虚线框）：同样是卡片 + 话；没有块的原样", () => {
    const html = renderPending("queued", joinPickBlocks([B1, B2], "排着队"));
    expect(html).toContain("排队中");
    expect(html).toContain("查看引用的页面元素：修改 Billing 国家");
    expect(html).toContain("查看引用的页面元素：取消");
    expect(html).toContain("排着队");
    expectNoLeak(html);

    const plain = renderPending("queued", "普通一句");
    expect(plain).toContain("普通一句");
    expect(plain).not.toContain("查看引用的页面元素");
  });
});
