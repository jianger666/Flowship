/**
 * TaskTalkLeading：task 输入条 footer 左侧的「提供方 + 模型」选择器（经 Dock 的 `leading` 插槽塞进去）。
 * 第三十六轮 review P2-5「TaskTalkLeading 没有测试」。
 *
 * 它的责任是**什么时候不让换**与**拦下来时怎么说**：
 *  - 提供方：AI 在忙 / 本地提交飞行 / 切换中 / 提供方被锁（已有会话锚点）时禁用；
 *  - 模型：忙 / 切提供方进行中时禁用（提供方被锁不影响选模型）；
 *  - 拦截文案按「主 run 真在跑」区分：「正在运行中」还是「当前步骤运行中」；切换中（saving）的连点静默返回、不打扰；
 *  - 选择同一个提供方 / 空值是空操作；放行才调 switchProvider。
 * 子组件（Picker / ModelSelect）用替身——它们的行为有各自的测试，这里只看 TaskTalkLeading 把什么交给它们、怎么响应它们的回调。
 */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TalkModelState } from "@/hooks/use-talk-model";
import type { Task } from "@/lib/types";

const h = vi.hoisted(() => ({
  picker: undefined as Record<string, unknown> | undefined,
  modelSelect: undefined as Record<string, unknown> | undefined,
  toastError: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { error: h.toastError } }));
vi.mock("@/components/ui/picker", () => ({
  Picker: (props: Record<string, unknown>) => {
    h.picker = props;
    return createElement("i", { "data-picker": "1" });
  },
}));
vi.mock("@/components/ui/model-select", () => ({
  ModelSelect: (props: Record<string, unknown>) => {
    h.modelSelect = props;
    return createElement("i", { "data-model-select": "1" });
  },
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/lib/local-store", () => ({ getSettings: () => ({}) }));
vi.mock("@/lib/agent-provider", () => ({
  listProviderOptions: () => [
    { value: "cursor", label: "Cursor" },
    { value: "gemini", label: "Gemini" },
  ],
  resolveTaskProvider: () => "cursor",
}));

import { TaskTalkLeading } from "@/components/tasks/task-talk-leading";

const PICKED = { id: "picked-model" };

const talkModel = (over: Partial<TalkModelState> = {}): TalkModelState => ({
  pickedModel: PICKED,
  getForceModel: () => undefined,
  providerId: "cursor",
  providerLocked: false,
  savingProvider: false,
  models: [],
  switchProvider: vi.fn(async () => undefined),
  changeModel: vi.fn(),
  fetchModelsIfEmpty: vi.fn(),
  ...over,
});

const task = (over: Partial<Task> = {}): Task =>
  ({ id: "t1", mode: "task", runStatus: "awaiting_user", ...over }) as unknown as Task;

const render = (opts: {
  talk?: TalkModelState;
  busy?: boolean;
  isRunning?: boolean;
  task?: Task;
}) => {
  const talk = opts.talk ?? talkModel();
  renderToStaticMarkup(
    createElement(TaskTalkLeading, {
      task: opts.task ?? task(),
      talkModel: talk,
      busy: opts.busy ?? false,
      isRunning: opts.isRunning ?? false,
    }),
  );
  return talk;
};

const pickProvider = async (id: string) => (h.picker!.onChange as (id: string) => void)(id);
/** onChange 是 `void handleProviderChange(…)`：让出一轮微任务，等它里面的 await 落定 */
const settle = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  h.picker = undefined;
  h.modelSelect = undefined;
  h.toastError.mockReset();
});

describe("TaskTalkLeading：什么时候禁用", () => {
  it("空闲：提供方与模型都可选；展示的是 hook 给的提供方 / 模型", () => {
    render({});
    expect(h.picker!.disabled).toBe(false);
    expect(h.picker!.value).toBe("cursor");
    expect(h.modelSelect!.disabled).toBe(false);
    expect(h.modelSelect!.selection).toBe(PICKED);
    expect(h.modelSelect!.providerId).toBe("cursor");
  });

  it("提供方还没解析出来（空串）：选择器回落到 Cursor，不是空值", () => {
    render({ talk: talkModel({ providerId: "" }) });
    expect(h.picker!.value).toBe("cursor");
  });

  it("busy（AI 在忙 / 提交飞行中）：提供方与模型都禁用", () => {
    render({ busy: true });
    expect(h.picker!.disabled).toBe(true);
    expect(h.modelSelect!.disabled).toBe(true);
  });

  it("切提供方进行中：两者都禁用（模型列表还是旧家的）", () => {
    render({ talk: talkModel({ savingProvider: true }) });
    expect(h.picker!.disabled).toBe(true);
    expect(h.modelSelect!.disabled).toBe(true);
  });

  it("提供方被锁（已有会话锚点）：只锁提供方，模型仍可选", () => {
    render({ talk: talkModel({ providerLocked: true }) });
    expect(h.picker!.disabled).toBe(true);
    expect(h.modelSelect!.disabled).toBe(false);
  });
});

describe("TaskTalkLeading：换提供方的回调", () => {
  it("放行：真的调 switchProvider", async () => {
    const talk = render({});
    await pickProvider("gemini");
    await settle();
    expect(talk.switchProvider).toHaveBeenCalledWith("gemini");
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it("选当前提供方 / 空值：空操作，不提示、不切", async () => {
    const talk = render({});
    await pickProvider("cursor");
    await pickProvider("");
    await settle();
    expect(talk.switchProvider).not.toHaveBeenCalled();
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it("切换进行中的连点：静默返回，不再提示、不再切", async () => {
    const talk = render({ talk: talkModel({ savingProvider: true }), busy: true });
    await pickProvider("gemini");
    await settle();
    expect(talk.switchProvider).not.toHaveBeenCalled();
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it("忙且主 run 真在跑：拦下，文案说「正在运行中」", async () => {
    const talk = render({ busy: true, isRunning: true });
    await pickProvider("gemini");
    await settle();
    expect(talk.switchProvider).not.toHaveBeenCalled();
    expect(h.toastError).toHaveBeenCalledWith("正在运行中，不能切换提供方，等停下来再切");
  });

  it("忙但主 run 没在跑（提交飞行 / 流式尾巴）：文案说「当前步骤运行中」", async () => {
    render({ busy: true, isRunning: false });
    await pickProvider("gemini");
    await settle();
    expect(h.toastError).toHaveBeenCalledWith("当前步骤运行中，不能切换提供方，等停下来再切");
  });

  it("task.runStatus 已是 running（hook 的运行态还没跟上）也按「正在运行中」说", async () => {
    render({ busy: true, isRunning: false, task: task({ runStatus: "running" }) });
    await pickProvider("gemini");
    await settle();
    expect(h.toastError).toHaveBeenCalledWith("正在运行中，不能切换提供方，等停下来再切");
  });

  it("提供方被锁（空闲也一样）：拦下并提示，不切", async () => {
    const talk = render({ talk: talkModel({ providerLocked: true }) });
    await pickProvider("gemini");
    await settle();
    expect(talk.switchProvider).not.toHaveBeenCalled();
    expect(h.toastError).toHaveBeenCalledTimes(1);
  });
});

describe("TaskTalkLeading：模型下拉", () => {
  it("选模型 = hook 的 changeModel；打开下拉才补拉列表（关闭不拉）", () => {
    const talk = render({});
    expect(h.modelSelect!.onChange).toBe(talk.changeModel);
    const onOpenChange = h.modelSelect!.onOpenChange as (open: boolean) => void;
    onOpenChange(false);
    expect(talk.fetchModelsIfEmpty).not.toHaveBeenCalled();
    onOpenChange(true);
    expect(talk.fetchModelsIfEmpty).toHaveBeenCalledTimes(1);
  });
});
