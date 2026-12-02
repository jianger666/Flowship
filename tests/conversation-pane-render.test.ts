/**
 * ConversationPane 整树渲染（第三十六轮 review P2-5）：chat / task 的对话主体**唯一装配点**，用真组件 SSR 一遍，
 * 钉「装配对不对」——而不是各个零件自己的行为（那些有各自的测试）。
 *
 * 为什么要有这一层：之前装配层只有源码文本断言（`isRunning={live.mainRunActive}` 这类字符串还在不在），
 * 换个写法（对象字面量 / 先赋给变量再传）测试就瞎了，反过来改坏了值（传成裸 latch）字符串断言也可能还在。
 * 这里用 `renderToStaticMarkup` 渲真树、看**最终 DOM**：
 *  - 运行态：`live.mainRunActive` 一路到输入条的停止键、`live.isRunning` 一路到事件流（未闭合的工具块不被画成「已中断」）；
 *    首帧场景（latch 还是 false、live 已并入 runStatus）也在里面——Q5-05 / D9-03 的回归点；
 *  - 后台子代理：`live.backgroundSubagents` 同时进事件流（条）与输入条（只多一个停止键）；
 *  - 存储降级红条：`live.storageDegraded` → 事件流顶部 `role="alert"`，chat / task 同样有（P2-5 点名的「最后一跳」）；
 *  - 摆法：chat → island（队列条在输入岛内）、task → footer（队列条在输入条上方）；会话形态只认 `task.mode`；
 *  - 容器给的 `dock` 插槽（queue / hideComposer）确实流到 Dock。
 *
 * SSR 里真 Virtuoso 不渲染行（它要量视口），所以把它换成「把 data 全部按 itemContent 画出来」的替身——
 * 事件流自己的行渲染（工具块要不要画成在跑的行）因此能在 node 里观察到；其余部分全是真组件。
 */
import { createElement, Fragment, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-virtuoso", () => ({
  Virtuoso: (props: {
    data?: unknown[];
    firstItemIndex?: number;
    context?: unknown;
    itemContent: (index: number, item: unknown, context: unknown) => ReactNode;
    components?: {
      Header?: ComponentType<{ context?: unknown }>;
      Footer?: ComponentType<{ context?: unknown }>;
    };
  }) => {
    const first = props.firstItemIndex ?? 0;
    const { Header, Footer } = props.components ?? {};
    return createElement(
      "div",
      { "data-virtuoso": "1" },
      Header ? createElement(Header, { context: props.context }) : null,
      ...(props.data ?? []).map((item, i) =>
        createElement(Fragment, { key: i }, props.itemContent(first + i, item, props.context)),
      ),
      Footer ? createElement(Footer, { context: props.context }) : null,
    );
  },
}));

import { ConversationPane } from "@/components/conversation-pane";
import { DialogProvider } from "@/hooks/use-dialog";
import type { ConversationLive } from "@/hooks/use-conversation-live";
import type { ConversationKind } from "@/lib/conversation-capabilities";
import type { ConversationChannel } from "@/lib/conversation-channel";
import type { Task, TaskEvent } from "@/lib/types";

const events: TaskEvent[] = [
  { id: "e1", ts: 1000, kind: "user_reply", text: "跑一下测试" },
  {
    id: "e2",
    ts: 1001,
    kind: "tool_call",
    text: "shell",
    meta: { callId: "c1", name: "shell", args: JSON.stringify({ command: "pnpm test" }) },
  },
];

/** runStatus 固定为非运行：「在跑」的外观只能来自 live（Pane 若漏传 / 传成别的字段，这些用例就会变红） */
const taskOf = (kind: ConversationKind, over: Partial<Task> = {}): Task =>
  ({
    id: "t1",
    title: "测试会话",
    mode: kind,
    actions: [],
    repoPaths: [],
    repoStatus: "active",
    runStatus: "awaiting_user",
    events,
    ...over,
  }) as unknown as Task;

const liveOf = (over: Partial<ConversationLive> = {}): ConversationLive =>
  ({
    runActive: false,
    runActiveRef: { current: false },
    isRunning: false,
    mainRunActive: false,
    storageDegraded: null,
    backgroundSubagents: [],
    ...over,
  }) as ConversationLive;

const channel: ConversationChannel = {
  send: async () => true,
  submitting: false,
  stop: async () => {},
  stopping: false,
};

interface RenderOptions {
  task?: Task;
  live?: Partial<ConversationLive>;
  channel?: Partial<ConversationChannel>;
  dock?: Parameters<typeof ConversationPane>[0]["dock"];
}

const render = (kind: ConversationKind, opts: RenderOptions = {}): string =>
  renderToStaticMarkup(
    createElement(
      DialogProvider,
      null,
      createElement(ConversationPane, {
        task: opts.task ?? taskOf(kind),
        live: liveOf(opts.live),
        controlsRef: { current: null },
        streamActions: {} as never,
        channel: { ...channel, ...opts.channel },
        apiRef: { current: null },
        stream: {},
        dock: opts.dock,
      }),
    ),
  );

const KINDS: ConversationKind[] = ["chat", "task"];

const STOP_KEY = 'aria-label="停止"';
const TEXTBOX = 'role="textbox"';
const DRAG_HANDLE = 'aria-label="拖动调整输入框高度"';
/** 底部状态行（只看 mainRunActive）：「正在执行 shell」+ 回显当前命令 + 「AI 处理中」 */
const RUNNING_TOOL = "正在执行 shell";
const STATUS_LINE = "AI 处理中";
const COMMAND = "$ pnpm test";
/**
 * 事件流里「进行中的工具块」行数（只看 isRunning）：未闭合的 tool_call 在 isRunning=false 时被 coerce 成「已中断」折掉、
 * 不画成在跑的行。状态行也会回显一遍命令，所以要把它那一份扣掉。
 */
const toolRowCount = (html: string): number =>
  (html.match(/\$ pnpm test/g)?.length ?? 0) - (html.includes(STATUS_LINE) ? 1 : 0);
const queueMarker = createElement("b", { "data-slot": "queue" }, "排队条");

describe.each(KINDS)("ConversationPane（%s）：运行态一路接到输入条与事件流", (kind) => {
  it("空闲：没有停止键、没有状态行、工具块不画成在跑的行", () => {
    const html = render(kind);
    expect(html).toContain(TEXTBOX);
    expect(html).not.toContain(STOP_KEY);
    expect(html).not.toContain(RUNNING_TOOL);
    expect(html).not.toContain(COMMAND);
  });

  it("首帧（latch 还是 false、live 已并入 runStatus）：输入条画停止键、状态行在、工具块是在跑的行而不是「已中断」", () => {
    // useConversationLive 渲染期的返回值：runActive（裸 latch）= false，isRunning / mainRunActive 已是 true（D9-03 / Q5-05）
    const html = render(kind, {
      live: { runActive: false, isRunning: true, mainRunActive: true },
    });
    expect(html).toContain(STOP_KEY);
    expect(html).toContain(RUNNING_TOOL);
    expect(toolRowCount(html)).toBe(1);
  });

  it("输入条与状态行吃 mainRunActive、工具块吃 isRunning：各管各的，Pane / 事件流不能把两个字段接串", () => {
    // 两个字段在 hook 里同值（旁路群答疑不并入），但是两个入口：这里故意让它们不同，钉住「谁接谁」
    const onlyIsRunning = render(kind, { live: { isRunning: true, mainRunActive: false } });
    expect(onlyIsRunning).not.toContain(STOP_KEY);
    expect(onlyIsRunning).not.toContain(STATUS_LINE);
    expect(toolRowCount(onlyIsRunning)).toBe(1);

    const onlyMain = render(kind, { live: { isRunning: false, mainRunActive: true } });
    expect(onlyMain).toContain(STOP_KEY);
    expect(onlyMain).toContain(STATUS_LINE);
    expect(toolRowCount(onlyMain)).toBe(0);
  });

  it("只有后台子代理在跑（主 AI 空闲）：输入条多一个停止键，事件流画后台条", () => {
    const html = render(kind, {
      live: {
        backgroundSubagents: [
          { id: "bg_1", description: "整理构建日志", startedAt: 1, detached: false },
        ],
      },
    });
    expect(html).toContain(STOP_KEY);
    expect(html).toContain("整理构建日志");
    expect(render(kind)).not.toContain("整理构建日志");
  });

  it("本地提交飞行中（channel.submitting）：事件流预留状态行槽位，输入区不被顶一下", () => {
    // 槽位是事件流底部那条 h-7 ↔ h-0 的高度过渡容器；空闲且没在提交 = 收起（h-0）
    const slot = (html: string) => /transition-\[height\][^"]*\b(h-7|h-0)\b/.exec(html)?.[1];
    expect(slot(render(kind))).toBe("h-0");
    expect(slot(render(kind, { channel: { submitting: true } }))).toBe("h-7");
  });

  it("存储降级：事件流顶部常驻红条（role=alert）；恢复后没有", () => {
    const degraded = render(kind, { live: { storageDegraded: { code: "ENOSPC" } } });
    expect(degraded).toContain('role="alert"');
    expect(render(kind)).not.toContain('role="alert"');
  });
});

const START_LABEL = "正在启动…";
const TAIL_PROGRESS = /准备环境…|等待模型响应…/;

describe.each(KINDS)("ConversationPane（%s）：启动窗口里流尾进度行与状态行二选一（yieldStatusToTail 的真接线，r37）", (kind) => {
  // 此前这条接线只有源码文本断言（event-stream.tsx 里有没有 `yieldStatusToTail(status, tailHasProgressRow)` 这串字）：
  // 换个写法测试就瞎了，把第二个参数写死成 false / true 字符串断言也可能还在。这里渲真树、看最终 DOM。
  const now = Date.now();
  const boot = (kind: ConversationKind): TaskEvent[] => [
    kind === "task"
      ? { id: "s1", ts: now, kind: "action_start", text: "开始 build" }
      : { id: "u1", ts: now, kind: "user_reply", text: "你好" },
    {
      id: "b1",
      ts: now,
      kind: "info",
      text: "⚠️ 已跳过 1 个不可用的 MCP：figma-desktop（连接失败）——相关能力本次不可用",
      meta: { subkind: "boot" },
    },
  ];

  it("纯启动组 + 在跑：流尾挂了进度行，状态行让位——「正在启动…」不再上下各说一遍", () => {
    const html = render(kind, {
      task: taskOf(kind, { events: boot(kind) }),
      live: { isRunning: true, mainRunActive: true },
    });
    expect(html).toMatch(TAIL_PROGRESS);
    expect(html).not.toContain(START_LABEL);
  });

  it("没在跑：既没有进度行也没有状态行（让位判定不会凭空画出东西）", () => {
    const html = render(kind, { task: taskOf(kind, { events: boot(kind) }) });
    expect(html).not.toMatch(TAIL_PROGRESS);
    expect(html).not.toContain(START_LABEL);
  });
});

describe("ConversationPane：「流尾没有进度行」的窗口两种形态各断各的（r37；此前写成 `if (kind !== \"task\") return;`，chat 那一遍零断言就算通过，是空转）", () => {
  const now = Date.now();

  it("task：action_start 刚落盘、启动提示还没来——流尾没有进度行，状态行是唯一的「还在跑」信号、照常画", () => {
    const html = render("task", {
      task: taskOf("task", { events: [{ id: "s1", ts: now, kind: "action_start", text: "开始 build" }] }),
      live: { isRunning: true, mainRunActive: true },
    });
    expect(html).not.toMatch(TAIL_PROGRESS);
    expect(html).toContain(START_LABEL);
  });

  it("chat：user_reply 之后立刻就是进度行，没有「只有状态行」的窗口——进度行在、状态行让位、不重复说「正在启动…」", () => {
    const html = render("chat", {
      task: taskOf("chat", { events: [{ id: "u1", ts: now, kind: "user_reply", text: "你好" }] }),
      live: { isRunning: true, mainRunActive: true },
    });
    expect(html).toMatch(TAIL_PROGRESS);
    expect(html).not.toContain(START_LABEL);
  });
});

describe("ConversationPane：会话形态只认 task.mode（输入区的摆法）", () => {
  /** island：队列条随输入岛，在拖动把手（输入岛的第一个子节点）之后、编辑器之前；footer：队列条在整个输入条上方 */
  const positions = (html: string) => ({
    queue: html.indexOf('data-slot="queue"'),
    handle: html.indexOf(DRAG_HANDLE),
    textbox: html.indexOf(TEXTBOX),
  });

  it("chat → island：队列条在输入岛里（把手之后、编辑器之前）", () => {
    const html = render("chat", { dock: { queue: queueMarker } });
    const p = positions(html);
    expect(p.queue).toBeGreaterThan(-1);
    expect(p.handle).toBeGreaterThan(-1);
    expect(p.handle).toBeLessThan(p.queue);
    expect(p.queue).toBeLessThan(p.textbox);
    // island 是居中限宽的悬浮岛，task 的通栏条没有这个类
    expect(html).toContain("max-w-3xl");
  });

  it("task → footer：队列条在输入条之外的上方（先于把手与编辑器），通栏条带上边框", () => {
    const html = render("task", { dock: { queue: queueMarker } });
    const p = positions(html);
    expect(p.queue).toBeGreaterThan(-1);
    expect(p.queue).toBeLessThan(p.handle);
    expect(p.handle).toBeLessThan(p.textbox);
    expect(html.slice(p.queue, p.textbox)).toContain("border-t");
  });

  it("摆法由 task.mode 决定：没有 mode 的老任务按 task（footer）画", () => {
    const legacy = render("task", {
      task: taskOf("task", { mode: undefined } as Partial<Task>),
      dock: { queue: queueMarker },
    });
    const p = positions(legacy);
    expect(p.queue).toBeLessThan(p.handle);
  });
});

describe.each(KINDS)("ConversationPane（%s）：容器给的 dock 插槽流到 Dock", (kind) => {
  it("hideComposer：不画输入条（编辑器 / 停止键都没有），队列条照常显示", () => {
    const html = render(kind, {
      live: { mainRunActive: true, isRunning: true },
      dock: { queue: queueMarker, hideComposer: true },
    });
    expect(html).not.toContain(TEXTBOX);
    expect(html).not.toContain(STOP_KEY);
    expect(html).toContain('data-slot="queue"');
  });

  it("不传 dock：输入条照常画", () => {
    expect(render(kind)).toContain(TEXTBOX);
  });
});
