/**
 * useTaskChannel：task 会话的发送通道（ConversationChannel 的 task 实现）。
 *
 * task 的「把话交给服务端」是 submitTaskQuestion（统一 [USER_MESSAGE] 通道、run 在跑时 202 入待送达队列、
 * 发送幂等键防「入队了但响应丢了、原样再按回车」排两遍），跟 chat 的 sendChatReply + operation ledger 真不同——
 * 所以这是独立的适配器。输入框怎么清 / 失败怎么恢复 / 停止怎么兑现是共享层的事（见 use-conversation-composer / use-stop-control）。
 * 这里钉的是适配器自己的语义：守门、排队 vs 直发、乐观占位、幂等键、跨挂载认领。
 *
 * 用槽位桩真跑 hook（effect 也真跑）；submitTaskQuestion / 提供方检查 / toast 用 mock 顶替。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ComposerApi } from "@/lib/composer-api";
import { __resetTalkSendAttemptsForTest } from "@/lib/talk-send-attempt";
import type { Task, TaskEvent } from "@/lib/types";

import { createHookHarness } from "./helpers/react-hook-stub";

const h = vi.hoisted(() => ({
  submit: vi.fn(),
  getPending: vi.fn(),
  settingsLoaded: false,
  dangling: false,
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("@/lib/task-store", () => ({
  submitTaskQuestion: h.submit,
  getPendingQuestionSend: h.getPending,
}));
vi.mock("@/lib/local-store", () => ({
  getSettings: () => ({}),
  isSettingsLoaded: () => h.settingsLoaded,
}));
vi.mock("@/lib/agent-provider", () => ({
  DANGLING_TASK_PROVIDER_MESSAGE: "提供方已被删除",
  isTaskProviderDangling: () => h.dangling,
}));
vi.mock("sonner", () => ({
  toast: {
    error: h.toastError,
    success: h.toastSuccess,
    message: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

import { useTaskChannel, type UseTaskChannelOptions } from "@/hooks/use-task-channel";

const taskOf = (over: Partial<Task> = {}): Task =>
  ({ id: "t1", events: [] as TaskEvent[], repoStatus: "developing", runStatus: "idle", ...over }) as unknown as Task;

const askEvent = (): TaskEvent =>
  ({
    id: "ask1",
    kind: "ask_user_request",
    ts: 1,
    text: "要不要 X？",
    meta: { askId: "ask_1", questions: [{ id: "q1", question: "要不要 X？" }] },
  }) as unknown as TaskEvent;

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

const makeApi = (): ComposerApi => ({
  focus: vi.fn(),
  quote: vi.fn(),
  restore: vi.fn(),
  append: vi.fn(),
  addPick: vi.fn(() => "added" as const),
  restoreEdit: vi.fn(),
  clearIfDraftEquals: vi.fn(),
});

const setup = (over: Partial<UseTaskChannelOptions> = {}) => {
  const harness = createHookHarness({ memoCallbacks: true });
  const apiRef: { current: ComposerApi | null } = { current: makeApi() };
  const submittingRef = { current: false };
  const onTaskUpdate = vi.fn();
  const onSettled = vi.fn(async () => {});
  const world = { task: over.task === undefined ? taskOf() : over.task, isRunning: false };
  const render = () =>
    harness.render(() =>
      useTaskChannel({
        task: world.task,
        onTaskUpdate,
        isRunning: world.isRunning,
        getForceModel: () => undefined,
        apiRef,
        submittingRef,
        onSettled,
        ...over,
      }),
    );
  render();
  harness.flushEffects();
  return {
    world,
    apiRef,
    submittingRef,
    onTaskUpdate,
    onSettled,
    harness,
    get ch() {
      const c = render();
      harness.flushEffects();
      return c;
    },
  };
};

beforeEach(() => {
  h.submit.mockReset();
  h.getPending.mockReset();
  h.getPending.mockReturnValue(undefined);
  h.toastError.mockReset();
  h.toastSuccess.mockReset();
  h.settingsLoaded = false;
  h.dangling = false;
  __resetTalkSendAttemptsForTest();
});

const msg = (text: string) => ({ text, images: undefined, attachments: undefined, skillRefs: undefined });

describe("useTaskChannel.precheck：同步守门（拒绝时输入框原样保留，由共享层决定不清不发）", () => {
  it("没有任务：拒绝", () => {
    expect(setup({ task: null }).ch.precheck!()).toBe(false);
  });

  it("已合入 / 已放弃（终态）：toast 说明并拒绝", () => {
    for (const repoStatus of ["merged", "abandoned"] as const) {
      h.toastError.mockReset();
      const t = setup({ task: taskOf({ repoStatus }) });
      expect(t.ch.precheck!()).toBe(false);
      expect(h.toastError).toHaveBeenCalledWith("任务已终态，不能再发送");
    }
  });

  it("绑定的自定义提供方已被删除：拒发并说明，别落回 Cursor 凭据把对话送出域；设置没加载成功时不据此判", () => {
    h.dangling = true;
    h.settingsLoaded = false;
    expect(setup().ch.precheck!()).toBe(true);
    h.settingsLoaded = true;
    const t = setup();
    expect(t.ch.precheck!()).toBe(false);
    expect(h.toastError).toHaveBeenCalledWith("提供方已被删除");
  });

  it("上一条还在飞：轻提示后拒绝（跨挂载去重）", () => {
    h.getPending.mockReturnValue({ text: "x", startedAt: 1, promise: new Promise(() => {}) });
    const t = setup();
    expect(t.ch.precheck!()).toBe(false);
    expect(h.toastError).toHaveBeenCalledWith("上一条消息还在发送中、稍等它发完再发");
  });

  it("其余放行", () => {
    expect(setup().ch.precheck!()).toBe(true);
  });
});

describe("useTaskChannel.send：直发（run 没在跑）", () => {
  it("乐观占位 → 发送 → 并入最新 task → 撤占位 → 结算；返回 true", async () => {
    let resolve!: (v: unknown) => void;
    h.submit.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const t = setup();
    const sending = t.ch.send(msg("改一下标题"));
    await settle();
    // 飞行中：提交锁镜像为真、事件流有一条半透明占位
    expect(t.submittingRef.current).toBe(true);
    const inFlight = t.ch;
    expect(inFlight.submitting).toBe(true);
    expect(inFlight.pendingLocalReplies).toHaveLength(1);
    expect(inFlight.pendingLocalReplies[0]).toMatchObject({
      text: "改一下标题",
      displayText: "改一下标题",
      uncertain: false,
      // 与 chat 的「立即发送途中」同一分类：正式气泡 + 底部进度行（不再是虚线「发送中…」）
      mode: "inflight",
      local: true,
    });
    const next = taskOf({ id: "t1", title: "新标题" } as Partial<Task>);
    resolve({ task: next });
    expect(await sending).toBe(true);
    expect(t.onTaskUpdate).toHaveBeenCalledWith(next);
    expect(t.submittingRef.current).toBe(false);
    expect(t.ch.pendingLocalReplies).toHaveLength(0);
    expect(t.onSettled).toHaveBeenCalledWith(true);
    // 直发：照样声明「忙 / 前面有人排着就排队」（服务端判得比客户端准，见下方「服务端判成排队」）
    expect(h.submit.mock.calls[0]![6]).toMatchObject({ queueIfBusy: true });
    expect(h.toastSuccess).not.toHaveBeenCalled();
  });

  it("客户端以为空闲、服务端判成排队（202：SSE 滞后 / 前面已有人排着）：占位撤掉、不并 task、返回 true（排队条自己是反馈）", async () => {
    let resolve!: (v: unknown) => void;
    h.submit.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const t = setup();
    const sending = t.ch.send(msg("前面有人排着"));
    await settle();
    // 飞行中：空闲就先画占位（回车即时反馈）
    expect(t.ch.pendingLocalReplies).toHaveLength(1);
    resolve({ queued: true, itemId: "tq_1", position: 2 });
    expect(await sending).toBe(true);
    expect(t.ch.pendingLocalReplies).toHaveLength(0);
    expect(t.onTaskUpdate).not.toHaveBeenCalled();
    expect(t.onSettled).toHaveBeenCalledWith(true);
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it("把快照里的四件套原样交给 submitTaskQuestion，模型覆盖走 getForceModel", async () => {
    h.submit.mockResolvedValueOnce({ task: taskOf() });
    const forced = { id: "gpt-x" };
    const t = setup({ getForceModel: () => forced });
    const images = [{ data: "AAA", mimeType: "image/png" }];
    await t.ch.send({
      text: "看图",
      images,
      attachments: ["/a/b.md"],
      skillRefs: [{ name: "review", absPath: "/s/review/SKILL.md" }],
    });
    const call = h.submit.mock.calls[0]!;
    expect(call[1]).toBe("看图");
    expect(call[2]).toBe(images);
    expect(call[3]).toBe(forced);
    expect(call[4]).toEqual(["/a/b.md"]);
    expect(call[5]).toEqual([{ name: "review", absPath: "/s/review/SKILL.md" }]);
  });

  it("记录保存失败（persistWarning）：消息已送达，但不可忽略地提示", async () => {
    h.submit.mockResolvedValueOnce({ task: taskOf(), persistWarning: "磁盘满了" });
    const t = setup();
    expect(await t.ch.send(msg("x"))).toBe(true);
    expect(h.toastError).toHaveBeenCalledWith("消息已送达但记录保存失败：磁盘满了");
  });

  it("发送失败：reject 抛给共享层（它负责 toast + 把输入放回）；占位撤掉、锁释放、结算为未受理", async () => {
    h.submit.mockRejectedValueOnce(new Error("服务端 500"));
    const t = setup();
    await expect(t.ch.send(msg("x"))).rejects.toThrow("服务端 500");
    expect(t.submittingRef.current).toBe(false);
    expect(t.ch.pendingLocalReplies).toHaveLength(0);
    expect(t.onSettled).toHaveBeenCalledWith(false);
    expect(t.onTaskUpdate).not.toHaveBeenCalled();
  });
});

describe("useTaskChannel.send：排队（run 在跑）", () => {
  it("run 在跑：queueIfBusy、不做乐观占位（送达时才由 user_reply 事件出现）；202 入队返回 true、没有新 task 可并", async () => {
    h.submit.mockResolvedValueOnce({ queued: true, position: 1 });
    const t = setup();
    t.world.isRunning = true;
    // 重新 render 让 optsRef 拿到 isRunning=true
    const sending = t.ch.send(msg("跑完再说"));
    await settle();
    expect(t.ch.pendingLocalReplies).toHaveLength(0);
    expect(await sending).toBe(true);
    expect(h.submit.mock.calls[0]![6]).toMatchObject({ queueIfBusy: true });
    expect(t.onTaskUpdate).not.toHaveBeenCalled();
    expect(t.onSettled).toHaveBeenCalledWith(true);
    // 入队不弹成功 toast（排队条自己就是反馈，与 chat 一致）；也没有失败提示
    expect(h.toastSuccess).not.toHaveBeenCalled();
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it("run 在跑但有待答提问：回车是「隐式跳过那张卡」，不排队、照常占位直发", async () => {
    h.submit.mockResolvedValueOnce({ task: taskOf() });
    const t = setup({ task: taskOf({ events: [askEvent()] }) });
    t.world.isRunning = true;
    await t.ch.send(msg("先不管那个问题"));
    expect(h.submit.mock.calls[0]![6]).toMatchObject({ queueIfBusy: false });
  });
});

describe("useTaskChannel.send：发送幂等键（clientItemId）", () => {
  it("失败后原样重发复用同一个 id（服务端按它去重，不会同一句话排两遍）；成功后下一条换新 id", async () => {
    h.submit.mockRejectedValueOnce(new Error("网络断了"));
    h.submit.mockResolvedValueOnce({ task: taskOf() });
    h.submit.mockResolvedValueOnce({ task: taskOf() });
    const t = setup();
    await expect(t.ch.send(msg("同一句话"))).rejects.toThrow();
    await t.ch.send(msg("同一句话"));
    await t.ch.send(msg("同一句话"));
    const ids = h.submit.mock.calls.map((c) => (c[6] as { clientItemId: string }).clientItemId);
    expect(ids[1]).toBe(ids[0]); // 失败后的重试复用
    expect(ids[2]).not.toBe(ids[1]); // 成功后换新
  });

  it("改了内容就是另一条：换新 id", async () => {
    h.submit.mockRejectedValueOnce(new Error("网络断了"));
    h.submit.mockResolvedValueOnce({ task: taskOf() });
    const t = setup();
    await expect(t.ch.send(msg("第一句"))).rejects.toThrow();
    await t.ch.send(msg("第二句"));
    const ids = h.submit.mock.calls.map((c) => (c[6] as { clientItemId: string }).clientItemId);
    expect(ids[1]).not.toBe(ids[0]);
  });
});

describe("useTaskChannel：跨挂载认领（顶栏「工作台 / 对话」切换会卸载输入条、fetch 还在飞）", () => {
  it("挂载时认领在飞的发送：显示 submitting + 占位行；落定后并入 task、仅在草稿仍是原文时清输入框、撤占位", async () => {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => (resolve = r));
    h.getPending.mockReturnValue({ text: "在飞的那句", startedAt: 1, promise });
    const t = setup();
    // 认领 effect 已跑（setup 里 flushEffects）
    expect(t.submittingRef.current).toBe(true);
    expect(t.ch.submitting).toBe(true);
    expect(t.ch.pendingLocalReplies.map((r) => r.text)).toEqual(["在飞的那句"]);

    const next = taskOf({ id: "t1" });
    resolve({ task: next });
    await settle();
    expect(t.onTaskUpdate).toHaveBeenCalledWith(next);
    expect(t.apiRef.current!.clearIfDraftEquals).toHaveBeenCalledWith("在飞的那句");
    expect(t.submittingRef.current).toBe(false);
    expect(t.ch.pendingLocalReplies).toHaveLength(0);
  });

  it("认领到的是排队（202）：不并 task，但同样清输入框、收尾", async () => {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => (resolve = r));
    h.getPending.mockReturnValue({ text: "排队那句", startedAt: 1, promise });
    const t = setup();
    resolve({ queued: true, position: 1 });
    await settle();
    expect(t.onTaskUpdate).not.toHaveBeenCalled();
    expect(t.apiRef.current!.clearIfDraftEquals).toHaveBeenCalledWith("排队那句");
    expect(t.submittingRef.current).toBe(false);
  });

  it("认领到的发送失败：toast 报错，不清输入框（草稿还在、用户可重发）", async () => {
    let reject!: (e: unknown) => void;
    const promise = new Promise((_r, rej) => (reject = rej));
    h.getPending.mockReturnValue({ text: "失败那句", startedAt: 1, promise });
    const t = setup();
    reject(new Error("服务端 500"));
    await settle();
    expect(h.toastError).toHaveBeenCalledWith("服务端 500");
    expect(t.apiRef.current!.clearIfDraftEquals).not.toHaveBeenCalled();
    expect(t.submittingRef.current).toBe(false);
  });

  it("卸载后落定的认领不再动 UI（alive 守卫）：也不再去结算停止控制（它随页面 / 任务一起重置了）", async () => {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => (resolve = r));
    h.getPending.mockReturnValue({ text: "在飞的那句", startedAt: 1, promise });
    const t = setup();
    t.harness.unmount();
    resolve({ task: taskOf() });
    await settle();
    expect(t.onTaskUpdate).not.toHaveBeenCalled();
    expect(t.onSettled).not.toHaveBeenCalled();
  });

  it.each([
    { outcome: "受理", settle: "ok", expected: true },
    { outcome: "202 排队", settle: "queued", expected: true },
    { outcome: "失败", settle: "fail", expected: false },
  ] as const)(
    "认领期间点过停止（停止控制登记了「受理后再停」）：落定时结算给它——$outcome → onSettled($expected)，停止键不会一直转圈",
    async ({ settle: how, expected }) => {
      let resolve!: (v: unknown) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      h.getPending.mockReturnValue({ text: "在飞的那句", startedAt: 1, promise });
      const t = setup();
      // 认领期间：提交锁为真（useStopControl 据此把这次点停止判成「受理前点的」）、还没结算
      expect(t.submittingRef.current).toBe(true);
      expect(t.onSettled).not.toHaveBeenCalled();
      if (how === "ok") resolve({ task: taskOf() });
      else if (how === "queued") resolve({ queued: true, position: 1 });
      else reject(new Error("服务端 500"));
      await settle();
      expect(t.submittingRef.current).toBe(false);
      expect(t.onSettled).toHaveBeenCalledTimes(1);
      expect(t.onSettled).toHaveBeenCalledWith(expected);
    },
  );
});

describe("useTaskChannel：提交态 / 停止意图是页面当前任务的，切走后上一个任务的发送落定不能去碰它们", () => {
  it("A 的发送在飞时切到 B 并开始 B 自己的发送：A 落定后 B 的提交锁仍在、不提前结算 B 的停止意图；B 落定才结算一次", async () => {
    let resolveA!: (v: unknown) => void;
    let resolveB!: (v: unknown) => void;
    h.submit.mockImplementationOnce(() => new Promise((r) => (resolveA = r)));
    h.submit.mockImplementationOnce(() => new Promise((r) => (resolveB = r)));
    const t = setup(); // 当前任务 t1
    const sendingA = t.ch.send(msg("A 的话"));
    await settle();
    expect(t.submittingRef.current).toBe(true);

    // 切到 B：切任务的 effect 清掉 A 的提交态；B 随即开始自己的发送
    t.world.task = taskOf({ id: "t2" });
    void t.ch;
    expect(t.submittingRef.current).toBe(false);
    const sendingB = t.ch.send(msg("B 的话"));
    await settle();
    expect(t.submittingRef.current).toBe(true);

    resolveA({ task: taskOf({ id: "t1" }) });
    await sendingA;
    // A 落定：既不放 B 的提交锁，也不去结算 B 提交窗口里登记的停止（B 的消息还没被受理）
    expect(t.submittingRef.current).toBe(true);
    expect(t.onSettled).not.toHaveBeenCalled();

    resolveB({ task: taskOf({ id: "t2" }) });
    await sendingB;
    expect(t.submittingRef.current).toBe(false);
    expect(t.onSettled).toHaveBeenCalledTimes(1);
    expect(t.onSettled).toHaveBeenCalledWith(true);
  });

  it("A 的发送在飞时切到 B、B 没有发送：A 落定也不结算（停止控制已随切任务重置）；A 自己的占位行照常撤掉", async () => {
    let resolveA!: (v: unknown) => void;
    h.submit.mockImplementationOnce(() => new Promise((r) => (resolveA = r)));
    const t = setup();
    const sendingA = t.ch.send(msg("A 的话"));
    await settle();
    t.world.task = taskOf({ id: "t2" });
    void t.ch;
    resolveA({ task: taskOf({ id: "t1" }) });
    await sendingA;
    expect(t.onSettled).not.toHaveBeenCalled();
    expect(t.submittingRef.current).toBe(false);
    // 切回 A：占位行已撤（不会残留一条永远「发送中」的气泡）
    t.world.task = taskOf({ id: "t1" });
    expect(t.ch.pendingLocalReplies).toHaveLength(0);
  });
});

describe("useTaskChannel：effect 次序与开发期 StrictMode（hook 桩补齐「先全拆后全装」与双挂载之后才测得到）", () => {
  it("切到一个有在飞发送的任务：认领置位的 submitting 不会被「切任务」的 cleanup 盖掉（先拆后装）", async () => {
    let resolveB!: (v: unknown) => void;
    const promiseB = new Promise((r) => (resolveB = r));
    h.getPending.mockImplementation((id: string) =>
      id === "t2" ? { text: "B 在飞的话", startedAt: 1, promise: promiseB } : undefined,
    );
    const t = setup(); // t1 空闲
    expect(t.submittingRef.current).toBe(false);

    t.world.task = taskOf({ id: "t2" });
    void t.ch; // 切到 B：本次 render 之后跑 effect（认领 setSubmitting(true)；切任务的 cleanup setSubmitting(false)）
    // 真 React：所有 cleanup 先于所有 setup → 认领的 true 是最后一笔；逐个交错的桩会得到 false，
    // 用户就看不到「B 正在发送」、停止键也按空闲画
    expect(t.submittingRef.current).toBe(true);
    expect(t.ch.submitting).toBe(true);
    expect(t.ch.pendingLocalReplies.map((r) => r.text)).toEqual(["B 在飞的话"]);

    resolveB({ task: taskOf({ id: "t2" }) });
    await settle();
    expect(t.submittingRef.current).toBe(false);
    expect(t.onSettled).toHaveBeenCalledTimes(1);
  });

  it("StrictMode 双挂载（装 → 拆 → 再装）：在飞的认领只落一次 task、只结算一次，占位行不翻倍", async () => {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => (resolve = r));
    h.getPending.mockReturnValue({ text: "在飞的那句", startedAt: 1, promise });
    const t = setup();
    t.harness.strictRemount();
    expect(t.ch.pendingLocalReplies.map((r) => r.text)).toEqual(["在飞的那句"]);
    expect(t.submittingRef.current).toBe(true);

    const next = taskOf({ id: "t1" });
    resolve({ task: next });
    await settle();
    // 第一次挂载的认领已被拆掉（alive=false）：不重复并 task、不重复清输入框、不重复结算
    expect(t.onTaskUpdate).toHaveBeenCalledTimes(1);
    expect(t.onTaskUpdate).toHaveBeenCalledWith(next);
    expect(t.apiRef.current!.clearIfDraftEquals).toHaveBeenCalledTimes(1);
    expect(t.onSettled).toHaveBeenCalledTimes(1);
    expect(t.onSettled).toHaveBeenCalledWith(true);
    expect(t.submittingRef.current).toBe(false);
    expect(t.ch.pendingLocalReplies).toHaveLength(0);
  });

  it("本实例自己发的消息还在飞时切走又切回：认领不再叠第二条占位（同一句话只有一行）", async () => {
    let resolveA!: (v: unknown) => void;
    const promiseA = new Promise((r) => (resolveA = r));
    h.submit.mockImplementationOnce(() => promiseA);
    const t = setup(); // t1
    const sending = t.ch.send(msg("A 的话"));
    await settle();
    // submitTaskQuestion 在飞：task-store 里登记了这次发送，send 自己放了一条占位
    h.getPending.mockImplementation((id: string) =>
      id === "t1" ? { text: "A 的话", startedAt: 1, promise: promiseA } : undefined,
    );
    expect(t.ch.pendingLocalReplies.map((r) => r.text)).toEqual(["A 的话"]);

    t.world.task = taskOf({ id: "t2" });
    void t.ch;
    t.world.task = taskOf({ id: "t1" });
    void t.ch; // 切回 A：认领 effect 发现 A 有在飞发送
    expect(t.ch.pendingLocalReplies.map((r) => r.text)).toEqual(["A 的话"]);

    resolveA({ task: taskOf({ id: "t1" }) });
    await sending;
    await settle();
    expect(t.ch.pendingLocalReplies).toHaveLength(0);
  });
});
