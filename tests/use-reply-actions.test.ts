/**
 * useReplyActions：事件流行内「回复类」动作（重发 / 重新生成 / 错误卡重试 / 引用 / 放回输入框 / 原地编辑）。
 *
 * 此前这些动作住在 EventStream 里，且只有 chat 有（`isChat &&` 一刀切）；task 要么没有、要么另写一份缩水的内联实现
 * （没有幂等键、没有排队、没有停止结算）。现在动作的实现只此一份，「发送」一律经 ConversationChannel、
 * 「碰输入框」一律经 ComposerApi——同一组用例对两种会话形态通道各跑一遍，证明差异只在通道、不在动作。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ResendPayload } from "@/components/tasks/event-stream/resend-payload";
import type { ComposerApi } from "@/lib/composer-api";
import type { ConversationChannel } from "@/lib/conversation-channel";
import type { TaskEvent } from "@/lib/types";

import { createHookHarness } from "./helpers/react-hook-stub";

const h = vi.hoisted(() => ({
  buildResendPayload: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
}));

vi.mock("@/components/tasks/event-stream/resend-payload", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/components/tasks/event-stream/resend-payload")>();
  return { ...orig, buildResendPayload: h.buildResendPayload };
});
vi.mock("sonner", () => ({
  toast: { error: h.toastError, warning: h.toastWarning, message: vi.fn(), info: vi.fn() },
}));

import { useReplyActions, type UseReplyActionsOptions } from "@/hooks/use-reply-actions";

const ev = (over: Partial<TaskEvent> & { id: string }): TaskEvent =>
  ({ kind: "user_reply", ts: 1, text: "原话", ...over }) as TaskEvent;

const payloadOf = (text: string, over: Partial<ResendPayload> = {}): ResendPayload => ({
  text,
  images: undefined,
  attachments: undefined,
  skillRefs: undefined,
  imagesPartial: false,
  ...over,
});

const makeApi = (): ComposerApi => ({
  focus: vi.fn(),
  quote: vi.fn(),
  restore: vi.fn(),
  append: vi.fn(),
  addPick: vi.fn(() => "added" as const),
  restoreEdit: vi.fn(),
  clearIfDraftEquals: vi.fn(),
});

const makeChannel = (over: Partial<ConversationChannel> = {}): ConversationChannel => ({
  send: vi.fn(async () => true),
  submitting: false,
  stop: vi.fn(async () => {}),
  stopping: false,
  ...over,
});

const setup = (over: Partial<UseReplyActionsOptions> = {}) => {
  const harness = createHookHarness({ memoCallbacks: true });
  const apiRef: { current: ComposerApi | null } = { current: makeApi() };
  const channel = over.channel ?? makeChannel();
  const render = () =>
    harness.render(() =>
      useReplyActions({
        kind: "chat",
        taskId: "t1",
        events: [],
        available: true,
        channel,
        apiRef,
        ...over,
      }),
    );
  return { channel, apiRef, render, harness };
};

beforeEach(() => {
  h.buildResendPayload.mockReset();
  h.buildResendPayload.mockImplementation(async (_taskId: string, e: { text: string }) =>
    payloadOf(e.text),
  );
  h.toastError.mockReset();
  h.toastWarning.mockReset();
});

describe("useReplyActions：enabled = 输入区在 && 通道没在提交", () => {
  it.each([
    { available: true, submitting: false, enabled: true },
    { available: true, submitting: true, enabled: false },
    { available: false, submitting: false, enabled: false },
    { available: false, submitting: true, enabled: false },
  ])("available=$available submitting=$submitting → enabled=$enabled", ({ available, submitting, enabled }) => {
    const t = setup({ available, channel: makeChannel({ submitting }) });
    const r = t.render();
    expect(r.available).toBe(available);
    expect(r.enabled).toBe(enabled);
  });
});

describe("useReplyActions：resend / regenerate / retry 都经通道发送", () => {
  it("resend：用原文 + 原消息 meta 复建载荷，交给通道；返回通道的结果", async () => {
    const t = setup();
    const source = ev({ id: "u1", meta: { images: [{ absPath: "/x.png", mimeType: "image/png" }] } });
    const ok = await t.render().resend("改过的字", source);
    expect(ok).toBe(true);
    expect(h.buildResendPayload).toHaveBeenCalledWith("t1", { text: "改过的字", meta: source.meta }, undefined);
    expect(t.channel.send).toHaveBeenCalledWith({
      text: "改过的字",
      images: undefined,
      attachments: undefined,
      skillRefs: undefined,
    });
  });

  it("resend 带了编辑后的图：不再回读原图（以编辑框里看到的为准）", async () => {
    const t = setup();
    const imgs = [{ data: "AAA", mimeType: "image/png" }];
    await t.render().resend("文字", ev({ id: "u1" }), imgs);
    expect(h.buildResendPayload).toHaveBeenCalledWith("t1", { text: "文字", meta: undefined }, { images: imgs });
  });

  it("有附图没能回读：弹警告、但照发（重发一半图比整条发不出去强）", async () => {
    h.buildResendPayload.mockResolvedValueOnce(payloadOf("文字", { imagesPartial: true }));
    const t = setup();
    await t.render().resend("文字", ev({ id: "u1" }));
    expect(h.toastWarning).toHaveBeenCalledWith("部分附图未能重发");
    expect(t.channel.send).toHaveBeenCalledTimes(1);
  });

  it("通道同步守门拒绝（precheck=false）：不发送、返回 false（通道自己已 toast）", async () => {
    const channel = makeChannel({ precheck: vi.fn(() => false) });
    const t = setup({ channel });
    expect(await t.render().resend("文字", ev({ id: "u1" }))).toBe(false);
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("通道发送抛错：转成 toast + false，调用方不会收到异常", async () => {
    const channel = makeChannel({
      send: vi.fn(async () => {
        throw new Error("网络断了");
      }),
    });
    const t = setup({ channel });
    expect(await t.render().resend("文字", ev({ id: "u1" }))).toBe(false);
    expect(h.toastError).toHaveBeenCalledWith("网络断了");
  });

  it("单飞：一条重发在飞时（回读图是异步的），连点第二条被拒，只发出一条", async () => {
    let release!: () => void;
    h.buildResendPayload.mockImplementationOnce(
      () => new Promise<ResendPayload>((r) => (release = () => r(payloadOf("A")))),
    );
    const t = setup();
    const r = t.render();
    const first = r.resend("A", ev({ id: "u1" }));
    expect(await r.resend("B", ev({ id: "u2" }))).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(t.channel.send).toHaveBeenCalledTimes(1);
    // 落定后锁释放
    expect(await r.resend("C", ev({ id: "u3" }))).toBe(true);
  });

  it("regenerate：把最后一条用户消息原样再发；定时到点发的（不是用户说的话）不重发", async () => {
    const t = setup();
    const r = t.render();
    await r.regenerate(ev({ id: "u1", text: "用户说的话" }));
    expect(vi.mocked(t.channel.send).mock.calls[0]![0].text).toBe("用户说的话");

    await r.regenerate(ev({ id: "u2", text: "[SCHEDULE_FIRED …]", meta: { source: "schedule" } }));
    expect(t.channel.send).toHaveBeenCalledTimes(1);
  });

  it("retry：错误卡给了触发消息就用它；没给退回最后一条用户消息；一条都没有就什么都不做", async () => {
    const events = [ev({ id: "u1", text: "第一句" }), ev({ id: "a1", kind: "assistant_message", text: "回复" }), ev({ id: "u2", text: "第二句" })];
    const t = setup({ events });
    const r = t.render();
    await r.retry(ev({ id: "u1", text: "第一句" }));
    expect(vi.mocked(t.channel.send).mock.calls[0]![0].text).toBe("第一句");
    await r.retry();
    expect(vi.mocked(t.channel.send).mock.calls[1]![0].text).toBe("第二句");

    const empty = setup({ events: [] });
    await empty.render().retry();
    expect(empty.channel.send).not.toHaveBeenCalled();
  });
});

describe("useReplyActions：碰输入框走 ComposerApi", () => {
  it("quote / restoreToInput 转给 apiRef 里的输入条", () => {
    const t = setup();
    const r = t.render();
    r.quote("AI 说的话");
    r.restoreToInput("没送达的话");
    expect(t.apiRef.current!.quote).toHaveBeenCalledWith("AI 说的话");
    expect(t.apiRef.current!.restore).toHaveBeenCalledWith("没送达的话");
  });

  it("输入条还没挂载（apiRef 为空）时静默，不炸", () => {
    const t = setup();
    t.apiRef.current = null;
    const r = t.render();
    expect(() => r.quote("x")).not.toThrow();
    expect(() => r.restoreToInput("x")).not.toThrow();
  });
});

describe("useReplyActions.editInPlace：会话形态有 rewind 能力（chat）且容器给了 editRewind 才有", () => {
  it("没给 editRewind：没有原地编辑，事件流退回「只能编辑最后一条、编辑后追加」", () => {
    expect(setup().render().editInPlace).toBeUndefined();
  });

  it("task 形态：容器误传了 editRewind 也没有原地编辑（登记表 rewind 对 task 为 false，不越权）", () => {
    const editRewind = vi.fn(async () => "ok" as const);
    const t = setup({ kind: "task", editRewind });
    expect(t.render().editInPlace).toBeUndefined();
    expect(editRewind).not.toHaveBeenCalled();
  });

  it("回退成功后把编辑后的内容作为新消息发出", async () => {
    const editRewind = vi.fn(async () => "ok" as const);
    const t = setup({ editRewind });
    const source = ev({ id: "u1" });
    const ok = await t.render().editInPlace!("编辑后的字", source);
    expect(ok).toBe(true);
    expect(editRewind).toHaveBeenCalledWith(source);
    expect(vi.mocked(t.channel.send).mock.calls[0]![0].text).toBe("编辑后的字");
  });

  it("先回读图再回退：回退会删事件，图要在删之前取", async () => {
    const order: string[] = [];
    h.buildResendPayload.mockImplementation(async (_id: string, e: { text: string }) => {
      order.push("payload");
      return payloadOf(e.text);
    });
    const editRewind = vi.fn(async () => {
      order.push("rewind");
      return "ok" as const;
    });
    const t = setup({ editRewind });
    await t.render().editInPlace!("字", ev({ id: "u1" }));
    expect(order).toEqual(["payload", "rewind"]);
  });

  it.each(["cancelled", "failed"] as const)("回退 %s：什么都没删，不发送，编辑态保持（返回 false）", async (result) => {
    const editRewind = vi.fn(async () => result);
    const t = setup({ editRewind });
    expect(await t.render().editInPlace!("字", ev({ id: "u1" }))).toBe(false);
    expect(t.channel.send).not.toHaveBeenCalled();
  });

  it("回退成功但新消息没发出去：旧消息已删，把字和图放回输入框并提示，别让它丢", async () => {
    const imgs = [{ data: "AAA", mimeType: "image/png" }];
    h.buildResendPayload.mockResolvedValueOnce(payloadOf("编辑后的字", { images: imgs }));
    const channel = makeChannel({ send: vi.fn(async () => false) });
    const editRewind = vi.fn(async () => "ok" as const);
    const t = setup({ editRewind, channel });
    const ok = await t.render().editInPlace!("编辑后的字", ev({ id: "u1" }), imgs);
    expect(ok).toBe(true); // 回退已发生，编辑框该收起
    expect(t.apiRef.current!.restoreEdit).toHaveBeenCalledWith("编辑后的字", imgs);
    expect(h.toastWarning).toHaveBeenCalledWith(expect.stringContaining("内容已放回输入框"));
  });

  it("没有来源事件：不动（既不回退也不发）", async () => {
    const editRewind = vi.fn(async () => "ok" as const);
    const t = setup({ editRewind });
    expect(await t.render().editInPlace!("字", undefined)).toBe(false);
    expect(editRewind).not.toHaveBeenCalled();
  });

  it("回退把 task 快照换掉了：让出一拍（定时器，不用 rAF——窗口在后台时 rAF 不触发）再发新消息", async () => {
    vi.useFakeTimers();
    try {
      const editRewind = vi.fn(async () => "ok" as const);
      const t = setup({ editRewind });
      const done = t.render().editInPlace!("字", ev({ id: "u1" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(editRewind).toHaveBeenCalledTimes(1);
      expect(t.channel.send).not.toHaveBeenCalled(); // 回退完了，还在让这一拍
      await vi.advanceTimersByTimeAsync(50);
      expect(await done).toBe(true);
      expect(t.channel.send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("useReplyActions：单飞锁（回读图 / 回退都是异步的，连点不能发出两条）", () => {
  it("编辑在飞时，重发 / 重新生成 / 重试 / 再编辑都被挡；落定后锁释放、下一次照常", async () => {
    let releaseRewind!: (r: "ok") => void;
    const editRewind = vi.fn(() => new Promise<"ok">((r) => (releaseRewind = r)));
    const t = setup({ editRewind, events: [ev({ id: "u0", text: "最后一句" })] });
    const r = t.render();
    const first = r.editInPlace!("改一改", ev({ id: "u1" }));
    await Promise.resolve();
    await Promise.resolve();
    // 在飞：别的入口一律不动
    expect(await r.resend("x", ev({ id: "u1" }))).toBe(false);
    await r.regenerate(ev({ id: "u1" }));
    await r.retry();
    expect(await r.editInPlace!("再改", ev({ id: "u2" }))).toBe(false);
    expect(t.channel.send).not.toHaveBeenCalled();
    expect(editRewind).toHaveBeenCalledTimes(1);

    releaseRewind("ok");
    expect(await first).toBe(true);
    expect(t.channel.send).toHaveBeenCalledTimes(1);

    // 落定后锁释放
    expect(await r.resend("again", ev({ id: "u1" }))).toBe(true);
    expect(t.channel.send).toHaveBeenCalledTimes(2);
  });
});
