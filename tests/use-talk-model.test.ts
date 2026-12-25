/**
 * useTalkModel：task「跟 AI 说」条的模型选择状态（粘住的手动覆盖）——第三十六轮 review P2-5「use-talk-model 没有测试」。
 *
 * 这个 hook 守着三件容易悄悄坏掉的事：
 *  - **粘住**：手动选了模型就一直用它（one-shot 问答不进 action 链，发完不能重置回会话模型），
 *    直到用户再手动切 / 推进换了 action 链 / 切了提供方才清掉；
 *  - **不串家**：切提供方必须把旧家的覆盖连同 storage 一起清掉，否则 forceModel 拿上一家的模型 id 往新家发；
 *  - **不多余地强制**：选的和会话模型相同就不传 forceModel（服务端见 forceModel 会不续活会话）。
 * 用槽位桩真跑 hook（见 tests/helpers/react-hook-stub），外部依赖（模型列表 / 切提供方 / 凭据）换成可控替身，
 * 覆盖的存取走真实的 talk-model-override（localStorage 换成内存桩）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelSelection, Task } from "@/lib/types";

import { createHookHarness } from "./helpers/react-hook-stub";

const h = vi.hoisted(() => ({
  models: [] as unknown[],
  fetchModels: vi.fn(),
  saving: false,
  switchProvider: vi.fn(async () => undefined),
  switchOpts: undefined as
    | { taskId: string; sessionAgentId?: string; onSwitched: (latest: unknown) => void }
    | undefined,
  providerId: "cursor",
  locked: false,
  hasCreds: true,
  setTaskModel: vi.fn<
    (id: string, model: ModelSelection, expectedProvider?: string) => Promise<Task | null>
  >(async () => null),
}));

vi.mock("@/hooks/use-models", () => ({
  useModels: () => ({ models: h.models, fetchModels: h.fetchModels }),
}));
vi.mock("@/hooks/use-provider-switch", () => ({
  useProviderSwitch: (options: typeof h.switchOpts) => {
    h.switchOpts = options;
    return { switchProvider: h.switchProvider, saving: h.saving };
  },
}));
vi.mock("@/lib/local-store", () => ({ getSettings: () => ({}) }));
vi.mock("@/lib/task-store", () => ({
  setTaskModel: (id: string, model: ModelSelection, expectedProvider?: string) =>
    h.setTaskModel(id, model, expectedProvider),
}));
vi.mock("@/lib/agent-provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-provider")>()),
  resolveTaskProviderForPicker: () => h.providerId,
  resolveTaskProvider: () => h.providerId,
  isProviderSwitchLocked: () => h.locked,
  hasModelCredsForProvider: () => h.hasCreds,
  getModelCredsForProvider: () => ({ apiKey: "k" }),
}));

// 最小浏览器环境：talk-model-override 读写 window.localStorage（node 下没有 window）
const store = new Map<string, string>();
(globalThis as unknown as { window: unknown }).window = {
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
};

import { useTalkModel } from "@/hooks/use-talk-model";
import { loadTalkOverride, saveTalkOverride, talkOverrideKey } from "@/lib/talk-model-override";

const SESSION: ModelSelection = { id: "session-model" };
const OTHER: ModelSelection = { id: "other-model" };

const taskOf = (id: string, over: Partial<Task> = {}): Task =>
  ({
    id,
    mode: "task",
    provider: "cursor",
    model: SESSION,
    actions: [{ id: "a1", n: 1, status: "done" }],
    currentActionId: "a1",
    events: [],
    ...over,
  }) as unknown as Task;

const setup = (initial: Task | null) => {
  const onTaskUpdate = vi.fn();
  const harness = createHookHarness({ memoCallbacks: true });
  let task = initial;
  const render = () => harness.render(() => useTalkModel({ task, onTaskUpdate }));
  // 与真 React 一致：渲染 → 跑 effect（effect 里 setState）→ 再渲染一次才看得到 effect 的结果
  const rerender = (next: Task | null) => {
    task = next;
    render();
    harness.flushEffects();
    return render();
  };
  const api = render();
  harness.flushEffects();
  return { api, render: () => rerender(task), rerender, onTaskUpdate };
};

beforeEach(() => {
  store.clear();
  h.models = [];
  h.fetchModels.mockReset();
  h.saving = false;
  h.switchProvider.mockReset();
  h.switchOpts = undefined;
  h.providerId = "cursor";
  h.locked = false;
  h.hasCreds = true;
  h.setTaskModel.mockReset();
  h.setTaskModel.mockResolvedValue(null);
});

describe("useTalkModel：展示模型与 forceModel", () => {
  it("没手动选过：展示会话模型，不强制（选的和会话相同就不传 forceModel）", () => {
    const { api } = setup(taskOf("t1"));
    expect(api.pickedModel).toEqual(SESSION);
    expect(api.getForceModel()).toBeUndefined();
  });

  it("手动选了别的模型：展示它、forceModel 带上它，覆盖落盘（粘住）", () => {
    const t = setup(taskOf("t1"));
    t.api.changeModel(OTHER);
    const next = t.render();
    expect(next.pickedModel).toEqual(OTHER);
    expect(next.getForceModel()).toEqual(OTHER);
    expect(loadTalkOverride("t1")).toEqual(OTHER);
  });

  it("选回会话模型 / 清空：回到干净态（覆盖清掉、不再强制）", () => {
    const t = setup(taskOf("t1"));
    t.api.changeModel(OTHER);
    t.render().changeModel(SESSION);
    const back = t.render();
    expect(back.pickedModel).toEqual(SESSION);
    expect(back.getForceModel()).toBeUndefined();
    expect(store.has(talkOverrideKey("t1"))).toBe(false);

    t.api.changeModel(OTHER);
    t.render().changeModel({ id: "  " });
    expect(t.render().pickedModel).toEqual(SESSION);
    expect(store.has(talkOverrideKey("t1"))).toBe(false);
  });

  it("切提供方进行中（saving）：模型下拉的快捷键等非点击入口被挡掉，覆盖不变", () => {
    h.saving = true;
    const t = setup(taskOf("t1"));
    t.api.changeModel(OTHER);
    expect(t.render().pickedModel).toEqual(SESSION);
    expect(store.has(talkOverrideKey("t1"))).toBe(false);
  });

  it("task 还没加载（null）：空转，不抛、不强制、不拉模型列表", () => {
    const t = setup(null);
    expect(t.api.pickedModel).toEqual({ id: "" });
    expect(t.api.getForceModel()).toBeUndefined();
    expect(t.api.providerId).toBe("");
    expect(() => t.api.changeModel(OTHER)).not.toThrow();
    expect(h.fetchModels).not.toHaveBeenCalled();
  });
});

describe("useTalkModel：什么时候清覆盖", () => {
  it("同一任务里只是多了事件（单纯问答）：覆盖保留——不然每条都要重选", () => {
    const t = setup(taskOf("t1"));
    t.api.changeModel(OTHER);
    t.render();
    const next = t.rerender(taskOf("t1", { events: [{ id: "e1", ts: 1, kind: "user_reply", text: "?" }] as never }));
    expect(next.pickedModel).toEqual(OTHER);
    expect(loadTalkOverride("t1")).toEqual(OTHER);
  });

  it("手动切模型会持久化到服务端（setTaskModel + expectedProvider），落盘后清本地覆盖并回调 onTaskUpdate", async () => {
    const updated = taskOf("t1", { model: OTHER, modelPinned: true });
    h.setTaskModel.mockResolvedValueOnce(updated);
    const t = setup(taskOf("t1"));
    t.api.changeModel(OTHER);
    expect(h.setTaskModel).toHaveBeenCalledWith("t1", OTHER, "cursor");
    await Promise.resolve();
    expect(t.onTaskUpdate).toHaveBeenCalledWith(updated);
    expect(store.has(talkOverrideKey("t1"))).toBe(false);
  });

  it("setTaskModel 在途时触发 switchProvider：旧提供方的迟到响应被作废，不会盖回前端状态", async () => {
    let resolveSave!: (v: Task | null) => void;
    h.setTaskModel.mockImplementationOnce(
      () => new Promise<Task | null>((r) => { resolveSave = r; }),
    );
    const t = setup(taskOf("t1"));
    t.api.changeModel(OTHER);
    expect(h.setTaskModel).toHaveBeenCalledWith("t1", OTHER, "cursor");

    // 飞行期间发起切提供方
    void t.api.switchProvider("gemini");
    const switched = taskOf("t1", { provider: "gemini", model: { id: "gemini-pro" } });
    h.switchOpts!.onSwitched(switched);
    expect(t.onTaskUpdate).toHaveBeenCalledTimes(1);
    expect(t.onTaskUpdate).toHaveBeenLastCalledWith(switched);

    // 旧 setTaskModel 迟到返回 → 必须被丢弃，不再调用 onTaskUpdate
    resolveSave(taskOf("t1", { provider: "cursor", model: OTHER, modelPinned: true }));
    await Promise.resolve();
    expect(t.onTaskUpdate).toHaveBeenCalledTimes(1);
  });

  it("setTaskModel 在途时 actionSig 变化（推进新 action）：旧响应被作废，不会盖回前端状态", async () => {
    let resolveSave!: (v: Task | null) => void;
    h.setTaskModel.mockImplementationOnce(
      () => new Promise<Task | null>((r) => { resolveSave = r; }),
    );
    const t = setup(taskOf("t1"));
    t.api.changeModel(OTHER);

    // 飞行期间推进到新 action
    t.rerender(
      taskOf("t1", {
        actions: [
          { id: "a1", n: 1, status: "done" },
          { id: "a2", n: 2, status: "running" },
        ] as never,
        currentActionId: "a2",
      }),
    );

    // 旧 setTaskModel 迟到返回 → 必须被丢弃
    resolveSave(taskOf("t1", { model: OTHER, modelPinned: true }));
    await Promise.resolve();
    expect(t.onTaskUpdate).not.toHaveBeenCalled();
  });

  it("保存完成后再次点选已与服务端同步的模型不发冗余 PATCH；在途期间切回才发覆盖 PATCH", async () => {
    let resolveFirst!: (v: Task | null) => void;
    h.setTaskModel.mockImplementationOnce(
      () => new Promise<Task | null>((r) => { resolveFirst = r; }),
    );
    const t = setup(taskOf("t1"));
    // 1) 切到 OTHER（在途）
    t.api.changeModel(OTHER);
    expect(h.setTaskModel).toHaveBeenCalledTimes(1);

    // 2) 在途期间切回 SESSION：必须发覆盖 PATCH（inFlightModelSavesRef > 0）
    const syncedBack = taskOf("t1", { model: SESSION, modelPinned: true });
    h.setTaskModel.mockResolvedValueOnce(syncedBack);
    t.render().changeModel(SESSION);
    expect(h.setTaskModel).toHaveBeenCalledTimes(2);

    // 等待两次请求全部完成（含 finally 递减计数）
    resolveFirst(taskOf("t1", { model: OTHER, modelPinned: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // 3) 已同步后再次点选 SESSION：不应触发冗余 PATCH
    t.rerender(syncedBack).changeModel(SESSION);
    expect(h.setTaskModel).toHaveBeenCalledTimes(2);
  });

  it("sessionAgentId 变化（如空闲回收/懒恢复）不会误清本地模型覆盖", () => {
    const t = setup(taskOf("t1", { sessionAgentId: "agent-1" }));
    t.api.changeModel(OTHER);
    t.render();
    const next = t.rerender(taskOf("t1", { sessionAgentId: undefined }));
    expect(next.pickedModel).toEqual(OTHER);
    expect(loadTalkOverride("t1")).toEqual(OTHER);
  });

  it("推进换了 action 链（新 action）：覆盖清掉、跟上新会话", () => {
    const t = setup(taskOf("t1"));
    t.api.changeModel(OTHER);
    t.render();
    const next = t.rerender(
      taskOf("t1", {
        actions: [
          { id: "a1", n: 1, status: "done" },
          { id: "a2", n: 2, status: "running" },
        ] as never,
        currentActionId: "a2",
      }),
    );
    expect(next.pickedModel).toEqual(SESSION);
    expect(store.has(talkOverrideKey("t1"))).toBe(false);
  });

  it("切提供方成功：本地覆盖连同 storage 一起清（不让旧家的模型 id 往新家发），并把新 task 交给容器", () => {
    const t = setup(taskOf("t1"));
    t.api.changeModel(OTHER);
    t.render();
    const latest = taskOf("t1", { provider: "gemini" });
    h.switchOpts!.onSwitched(latest);
    expect(t.onTaskUpdate).toHaveBeenCalledWith(latest);
    // 清 state（storage 由签名 effect / switch 入口清；这里 state 立刻回到会话模型）
    expect(t.render().pickedModel).toEqual(SESSION);
  });

  it("切任务：换载对应任务自己的覆盖，不带着上一个任务的", () => {
    saveTalkOverride("t2", OTHER);
    const t = setup(taskOf("t1"));
    expect(t.api.pickedModel).toEqual(SESSION);
    const next = t.rerender(taskOf("t2"));
    expect(next.pickedModel).toEqual(OTHER);
    expect(next.getForceModel()).toEqual(OTHER);
  });

  it("挂载时已有覆盖（刷新页面后）：直接按它展示", () => {
    saveTalkOverride("t1", OTHER);
    const t = setup(taskOf("t1"));
    expect(t.api.pickedModel).toEqual(OTHER);
  });
});

describe("useTalkModel：模型列表按当前提供方拉", () => {
  it("有凭据：挂载就按当前提供方拉一次；没凭据不拉", () => {
    setup(taskOf("t1"));
    expect(h.fetchModels).toHaveBeenCalledTimes(1);
    expect(h.fetchModels).toHaveBeenCalledWith({ apiKey: "k", provider: "cursor" });

    h.fetchModels.mockReset();
    h.hasCreds = false;
    setup(taskOf("t9"));
    expect(h.fetchModels).not.toHaveBeenCalled();
  });

  it("切了提供方必须重拉（不然下拉里还是上一家的）；同一提供方 task 引用变了不重拉", () => {
    const t = setup(taskOf("t1"));
    h.fetchModels.mockReset();
    t.rerender(taskOf("t1")); // 新引用、同值
    expect(h.fetchModels).not.toHaveBeenCalled();
    h.providerId = "gemini";
    t.rerender(taskOf("t1"));
    expect(h.fetchModels).toHaveBeenCalledTimes(1);
    expect(h.fetchModels).toHaveBeenCalledWith({ apiKey: "k", provider: "gemini" });
  });

  it("fetchModelsIfEmpty：列表空且凭据齐才拉；列表有内容就不拉", () => {
    const t = setup(taskOf("t1"));
    h.fetchModels.mockReset();
    t.api.fetchModelsIfEmpty();
    expect(h.fetchModels).toHaveBeenCalledTimes(1);

    h.fetchModels.mockReset();
    h.models = [{ id: "m1" }];
    t.render().fetchModelsIfEmpty();
    expect(h.fetchModels).not.toHaveBeenCalled();
  });
});
