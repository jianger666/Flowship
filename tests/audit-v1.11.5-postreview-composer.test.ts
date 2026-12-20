/**
 * 行为级回归测试（#6）：等待附件读取期间的用户继续输入与附件读取失败拦截。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ComposerApi } from "@/lib/composer-api";
import type { ConversationChannel } from "@/lib/conversation-channel";
import { joinPickBlocks } from "@/lib/pick-blocks";
import type { RichInputPayload } from "@/lib/rich-input-payload";
import type { Task } from "@/lib/types";

import { createHookHarness } from "./helpers/react-hook-stub";

const h = vi.hoisted(() => ({
  rich: null as unknown,
  toastError: vi.fn(),
  submitShortcut: "enter" as "mod-enter" | "enter",
}));

vi.mock("@/hooks/use-rich-input", () => ({
  useRichInput: () => h.rich,
}));
vi.mock("@/hooks/use-settings", () => ({
  useSubmitShortcut: () => h.submitShortcut,
}));
vi.mock("@/hooks/use-shell-platform", () => ({
  useShellPlatform: () => "darwin",
}));
vi.mock("sonner", () => ({
  toast: { error: h.toastError, message: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

import {
  useConversationComposer,
  type UseConversationComposerOptions,
} from "@/hooks/use-conversation-composer";

const realWindow = (globalThis as { window?: unknown }).window;
const realDocument = (globalThis as { document?: unknown }).document;
const realHTMLElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;
beforeAll(() => {
  (globalThis as { window?: unknown }).window = {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getSelection: () => null,
  };
  (globalThis as { document?: unknown }).document = { activeElement: null, body: {} };
  (globalThis as { HTMLElement?: unknown }).HTMLElement = class {};
});
afterAll(() => {
  (globalThis as { window?: unknown }).window = realWindow;
  (globalThis as { document?: unknown }).document = realDocument;
  (globalThis as { HTMLElement?: unknown }).HTMLElement = realHTMLElement;
});

const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

const makeRichWithPending = (
  initialText: string,
  waitImpl: () => Promise<boolean>,
  initialPicks: string[] = [],
) => {
  const rich = {
    value: initialText,
    pendingAttachments: true,
    get hasContent() {
      return rich.value.trim().length > 0 || rich.pickAttach.picks.length > 0;
    },
    setValue: vi.fn((next: string | ((prev: string) => string)) => {
      rich.value = typeof next === "function" ? next(rich.value) : next;
    }),
    focusRef: { current: null },
    focus: vi.fn(),
    slash: { references: [] as Array<{ name: string; absPath: string }> },
    attach: { images: [] as unknown[], replaceAll: vi.fn(), maxImages: 6 },
    pathAttach: { paths: [] as string[], replaceAll: vi.fn() },
    pickAttach: {
      picks: [...initialPicks],
      addPick: vi.fn((p: string) => {
        rich.pickAttach.picks = [...rich.pickAttach.picks, p];
      }),
      removePick: vi.fn(),
      replaceAll: vi.fn((next: string[]) => {
        rich.pickAttach.picks = [...next];
      }),
      reset: vi.fn(() => {
        rich.pickAttach.picks = [];
      }),
    },
    beginSubmitBatch: vi.fn(() => ({ imageBatchId: 0, pathBatchId: 0 })),
    waitForPendingAttachments: vi.fn(waitImpl),
    payload: vi.fn(
      (overrides?: {
        value?: string;
        picks?: string[];
        skillRefs?: Array<{ name: string; absPath: string }>;
        batch?: { imageBatchId: number; pathBatchId: number };
      }): RichInputPayload => {
        const val = overrides?.value ?? rich.value;
        const picks = overrides?.picks ?? rich.pickAttach.picks;
        return {
          text: joinPickBlocks(picks, val),
          images: undefined,
          attachments: undefined,
          skillRefs: overrides?.skillRefs,
        };
      },
    ),
    reset: vi.fn(() => {
      rich.value = "";
      rich.pickAttach.picks = [];
    }),
    restore: vi.fn(),
    bind: {
      value: initialText,
      onChange: vi.fn(),
      focusRef: { current: null },
      slash: {},
      attach: {},
      picks: [...initialPicks],
      onRemovePick: vi.fn(),
    },
  };
  return rich;
};

describe("#6 composer 等待附件期间的输入隔离与失败拦截", () => {
  beforeEach(() => {
    h.toastError.mockReset();
  });

  it("等待附件读取期间继续输入的文字与 pick 不会并入当前发送，且发送后保留在草稿中", async () => {
    let resolvePending!: (ok: boolean) => void;
    const rich = makeRichWithPending(
      "第一条消息",
      () =>
        new Promise<boolean>((r) => {
          resolvePending = r;
        }),
      ["pick-1"],
    );
    h.rich = rich;

    const sentPayloads: RichInputPayload[] = [];
    const channel: ConversationChannel = {
      send: vi.fn(async (payload: RichInputPayload) => {
        sentPayloads.push(payload);
        return true;
      }),
      submitting: false,
      stop: vi.fn(async () => {}),
      stopping: false,
    };

    const task = {
      id: "t-interleave",
      events: [],
      runStatus: "idle",
      actions: [],
      currentActionId: undefined,
    } as unknown as Task;
    const harness = createHookHarness({ memoCallbacks: true });
    const apiRef: { current: ComposerApi | null } = { current: null };
    const options: UseConversationComposerOptions = {
      kind: "chat",
      task,
      channel,
      isRunning: false,
      backgroundSubagentCount: 0,
      autoFocus: false,
      rootRef: { current: null },
      apiRef,
      visible: true,
    };
    const hook = harness.render(() => useConversationComposer(options));
    harness.flushEffects();

    hook.composerProps.onSubmit();
    // 回车后、附件尚未读完期间，用户继续输入了下一条草稿并新增了一个 pick
    rich.value = "第一条消息 下一条草稿";
    rich.pickAttach.picks = [...rich.pickAttach.picks, "pick-2"];

    resolvePending(true);
    await settle();

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0].text).toBe(joinPickBlocks(["pick-1"], "第一条消息"));
    expect(sentPayloads[0].text).not.toContain("下一条草稿");
    expect(sentPayloads[0].text).not.toContain("pick-2");
    // 应同步冻结批次，并把该批次透传给 waitForPendingAttachments / payload / reset
    expect(rich.beginSubmitBatch).toHaveBeenCalledTimes(1);
    expect(rich.waitForPendingAttachments).toHaveBeenCalledWith({
      imageBatchId: 0,
      pathBatchId: 0,
    });
    expect(rich.payload).toHaveBeenCalledWith(
      expect.objectContaining({
        batch: { imageBatchId: 0, pathBatchId: 0 },
      }),
    );
    expect(rich.reset).toHaveBeenCalledWith({
      batch: { imageBatchId: 0, pathBatchId: 0 },
    });
    // 发送后 reset 应保留回车之后新输入的文字和 pick
    expect(rich.value).toBe(" 下一条草稿");
    expect(rich.pickAttach.picks).toEqual(["pick-2"]);
  });

  it("附件读取/校验失败（waitForPendingAttachments 返回 false）时中止发送且不清空草稿", async () => {
    const rich = makeRichWithPending("附带坏图的消息", async () => false, ["pick-keep"]);
    h.rich = rich;

    const sendMock = vi.fn(async () => true);
    const channel: ConversationChannel = {
      send: sendMock,
      submitting: false,
      stop: vi.fn(async () => {}),
      stopping: false,
    };

    const task = {
      id: "t-attach-fail",
      events: [],
      runStatus: "idle",
      actions: [],
      currentActionId: undefined,
    } as unknown as Task;
    const harness = createHookHarness({ memoCallbacks: true });
    const apiRef: { current: ComposerApi | null } = { current: null };
    const options: UseConversationComposerOptions = {
      kind: "chat",
      task,
      channel,
      isRunning: false,
      backgroundSubagentCount: 0,
      autoFocus: false,
      rootRef: { current: null },
      apiRef,
      visible: true,
    };
    const hook = harness.render(() => useConversationComposer(options));
    harness.flushEffects();

    hook.composerProps.onSubmit();
    await settle();

    expect(sendMock).not.toHaveBeenCalled();
    expect(rich.reset).not.toHaveBeenCalled();
    expect(rich.value).toBe("附带坏图的消息");
    expect(rich.pickAttach.picks).toEqual(["pick-keep"]);
  });

  it("跨批次重试时附件超出上限（validateAttachmentLimits 返回 ok:false）→ 拦停发送、弹错误 toast 且保留草稿不清", async () => {
    h.toastError.mockClear();
    const rich = makeRichWithPending("超限重发", async () => true, ["pick-overflow"]);
    rich.pendingAttachments = false;
    (rich as unknown as Record<string, unknown>).hasPendingAttachments = () => false;
    (rich as unknown as Record<string, unknown>).validateAttachmentLimits = vi.fn(() => ({
      ok: false as const,
      message: "当前草稿共有 3 张图片，超出单次上限 2 张，请先移除 1 张后再发送",
    }));
    h.rich = rich;

    const sendMock = vi.fn(async () => true);
    const channel: ConversationChannel = {
      send: sendMock,
      submitting: false,
      stop: vi.fn(async () => {}),
      stopping: false,
    };

    const task = {
      id: "t-attach-overflow",
      events: [],
      runStatus: "idle",
      actions: [],
      currentActionId: undefined,
    } as unknown as Task;
    const harness = createHookHarness({ memoCallbacks: true });
    const apiRef: { current: ComposerApi | null } = { current: null };
    const options: UseConversationComposerOptions = {
      kind: "chat",
      task,
      channel,
      isRunning: false,
      backgroundSubagentCount: 0,
      autoFocus: false,
      rootRef: { current: null },
      apiRef,
      visible: true,
    };
    const hook = harness.render(() => useConversationComposer(options));
    harness.flushEffects();

    hook.composerProps.onSubmit();
    await settle();

    expect(sendMock).not.toHaveBeenCalled();
    expect(rich.reset).not.toHaveBeenCalled();
    expect(h.toastError).toHaveBeenCalledWith(
      "当前草稿共有 3 张图片，超出单次上限 2 张，请先移除 1 张后再发送",
    );
    expect(rich.value).toBe("超限重发");
    expect(rich.pickAttach.picks).toEqual(["pick-overflow"]);
  });
});
