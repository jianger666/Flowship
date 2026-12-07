/**
 * task 排队消息「立即发送」的插话编排（task-talk-queue-send-now）
 *
 * 与 chat 对齐：能插话就插话（不停止、塞进正在跑的这一轮），不能才「打断重发」。这里钉编排层的口径：
 * - 只有 `app` 来源（属主自己输入条的话）、且没显式选模型（`forceModel`：换模型要另起 run）才带插话意愿；
 *   群属主的话回答要按这一轮的回群登记投群，仍是打断重发；
 * - 插话是异步落定的：HTTP 在 steer 发出、气泡落盘后就回 200（`steered: true`）；之后在后台收尾——
 *   `delivered` 没事；`followup` 先撤销「已送达」登记、再排回队首（至少一次，重放不写第二个气泡；注入时取走的
 *   浏览器摘要随条目带回；排回前再判一次用户是不是刚停了——停了就按作废处理）；
 *   `cancelled`（用户停了）作废、落一张「未送达」卡（气泡已经在对话里了，不能无声无息）；
 *   `timeout`（总期限内没落定）向用户说明、**不重发**；
 * - 注入没走插话（条件不满足回 busy）→ 老路径：停掉当前这一轮再发，且这一次**不再**带插话意愿；
 * - 其余排队消息在整个过程里被救出来、插话成功后原样放回（条数不跳变）。
 *
 * 全走注入的 deps（假 inject / stop），不碰真实 agent；队列本身是真的（task-talk-queue）。
 */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  SteerSettleInfo,
  TaskQuestionInjectOptions,
} from "@/lib/server/task-question-inject";
import type { TalkSendNowDeps } from "@/lib/server/task-talk-queue-send-now";
import type { SteerTaskResult } from "@/lib/server/task-steer";
import type { Task } from "@/lib/types";

const TMP_ROOT = mkdtempSync(path.join(os.tmpdir(), "fe-talk-send-now-steer-"));
process.env.FLOWSHIP_DATA_DIR = path.join(TMP_ROOT, "data");

const taskStream = await import("@/lib/server/task-stream");
const taskTalkQueue = await import("@/lib/server/task-talk-queue");
const {
  __resetTaskTalkQueueForTest,
  beginTalkQueueSendNow,
  buildTalkQueueSnapshot,
  endTalkQueueSendNow,
  enqueueTalkMessage,
  listTalkQueue,
} = taskTalkQueue;
const { sendQueuedTalkMessageNow } = await import("@/lib/server/task-talk-queue-send-now");

type InjectFn = TalkSendNowDeps["inject"];

const jsonRes = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status });
const BUSY = (): Response =>
  jsonRes(409, { error: "agent 正在跑、等它说完这轮再问", code: "task_busy" });
const OK = (): Response => jsonRes(200, { ok: true });

let seq = 0;
const freshTaskId = (): string => `send_now_steer_${++seq}_${Date.now()}`;

const enq = (
  taskId: string,
  text: string,
  source: "app" | "group_owner" = "app",
  clientItemId?: string,
  bodyExtra: Record<string, unknown> = {},
): { itemId: string; rawBody: Record<string, unknown> } => {
  const rawBody = { text, ...(clientItemId ? { clientItemId } : {}), ...bodyExtra };
  const r = enqueueTalkMessage(taskId, {
    source,
    rawBody,
    options: {},
    ...(clientItemId ? { clientItemId } : {}),
  });
  if (!r.ok) throw new Error("应入队");
  return { itemId: r.itemId, rawBody };
};

const previews = (taskId: string): string[] => listTalkQueue(taskId).map((i) => i.preview);

/** 一条会走插话分支的假注入：回 200 并把落定结果（和收尾要用的 info，缺省不给）经 onSettled 交出 */
const steeringInject = (settled: Promise<SteerTaskResult>, info?: SteerSettleInfo) =>
  vi.fn<InjectFn>(async (_id, _raw, options) => {
    options.steerIfBusy?.onSettled(settled, info);
    return jsonRes(200, { ok: true, steered: true });
  });

const mkDeps = (inject: InjectFn, over: Partial<TalkSendNowDeps> = {}) => {
  const stop = vi.fn<TalkSendNowDeps["stop"]>(async () => ({}));
  const forgetDelivered = vi.fn<NonNullable<TalkSendNowDeps["forgetDelivered"]>>();
  const requeueSteered = vi.fn<NonNullable<TalkSendNowDeps["requeueSteered"]>>(() => true);
  const noteSteerTimeout = vi.fn<NonNullable<TalkSendNowDeps["noteSteerTimeout"]>>(
    async () => {},
  );
  const noteSteerCancelled = vi.fn<NonNullable<TalkSendNowDeps["noteSteerCancelled"]>>(
    async () => {},
  );
  const deps: TalkSendNowDeps = {
    getTask: async (id) => ({ id, mode: "task" }) as unknown as Task,
    inject,
    stop,
    getLifecycle: () => null,
    sleep: async () => {},
    forgetDelivered,
    requeueSteered,
    noteSteerTimeout,
    noteSteerCancelled,
    ...over,
  };
  return { deps, stop, forgetDelivered, requeueSteered, noteSteerTimeout, noteSteerCancelled };
};

const json = async (res: Response) =>
  (await res.json()) as { ok?: boolean; itemId?: string; steered?: boolean; code?: string };

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

afterEach(() => {
  __resetTaskTalkQueueForTest();
  vi.restoreAllMocks();
});

describe("立即发送 → 插话（app 来源）", () => {
  it("注入走了插话分支：200 steered:true，不停止任何东西；带插话意愿 + 重放用的纯数据选项；目标条出队、其余排队原样放回", async () => {
    const taskId = freshTaskId();
    enq(taskId, "排在前面的");
    const target = enq(taskId, "我要立即发的", "app", "c-1");
    enq(taskId, "排在后面的");
    const settled = Promise.resolve<SteerTaskResult>("delivered");
    const inject = steeringInject(settled);
    const { deps, stop, forgetDelivered, requeueSteered, noteSteerTimeout } = mkDeps(inject);

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ok: true, itemId: target.itemId, steered: true });
    expect(stop).not.toHaveBeenCalled();
    expect(inject).toHaveBeenCalledTimes(1);
    const [id, raw, options] = inject.mock.calls[0]! as [string, unknown, TaskQuestionInjectOptions];
    expect(id).toBe(taskId);
    expect(raw).toEqual(target.rawBody);
    expect(options.steerIfBusy).toBeDefined();
    expect(options.queueIfBusy).toBeUndefined();
    expect(options.userReplyMetaExtra).toMatchObject({ fromQueue: true });
    // 目标条已送出；其余排队消息被救出又放回，顺序不变
    expect(previews(taskId)).toEqual(["排在前面的", "排在后面的"]);
    // 收下了：后台没有任何收尾动作
    await flush();
    expect(forgetDelivered).not.toHaveBeenCalled();
    expect(requeueSteered).not.toHaveBeenCalled();
    expect(noteSteerTimeout).not.toHaveBeenCalled();
  });

  it("没送达（followup）：先撤销「已送达」登记、再把这条原样排回队首（至少一次）", async () => {
    const taskId = freshTaskId();
    const target = enq(taskId, "没被收下的插话", "app", "c-2");
    enq(taskId, "后面那条");
    const inject = steeringInject(Promise.resolve<SteerTaskResult>("followup"));
    const { deps, forgetDelivered, requeueSteered, noteSteerTimeout } = mkDeps(inject);
    const order: string[] = [];
    forgetDelivered.mockImplementation(() => {
      order.push("forget");
    });
    requeueSteered.mockImplementation(() => {
      order.push("requeue");
      return true;
    });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);
    expect(res.status).toBe(200);

    await vi.waitFor(() => expect(requeueSteered).toHaveBeenCalledTimes(1));
    expect(order).toEqual(["forget", "requeue"]);
    expect(forgetDelivered).toHaveBeenCalledWith(taskId, target.rawBody);
    const [reTask, reItem] = requeueSteered.mock.calls[0]!;
    expect(reTask).toBe(taskId);
    expect(reItem.itemId).toBe(target.itemId);
    expect(reItem.rawBody).toEqual(target.rawBody);
    expect(noteSteerTimeout).not.toHaveBeenCalled();
  });

  it("没送达的真实排回：条目回到队首、重放不写第二个气泡（skipPersistUserReply）；发送时刻（createdAt）原样保留、TTL 从排回起重新计（ttlStartAt）", async () => {
    const taskId = freshTaskId();
    const target = enq(taskId, "没被收下的插话", "app", "c-3");
    enq(taskId, "后面那条");
    const sentAt = listTalkQueue(taskId).find((i) => i.id === target.itemId)!.createdAt;
    // 让「排回」发生在比两条入队都晚的时刻：createdAt 若被刷成现在，快照（按 createdAt 排）里这条就会掉到「后面那条」后面
    await new Promise((resolve) => setTimeout(resolve, 15));
    const before = Date.now();
    const inject = steeringInject(Promise.resolve<SteerTaskResult>("followup"));
    // 不传 requeueSteered：用真实实现（task-talk-queue.requeueSteeredTalkItem）
    const { deps } = mkDeps(inject, { requeueSteered: undefined });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);
    expect(res.status).toBe(200);

    await vi.waitFor(() => expect(previews(taskId)).toEqual(["没被收下的插话", "后面那条"]));
    // 用户看到的快照里它仍排第一、「几点发的」没变
    const head = buildTalkQueueSnapshot(taskId)[0]!;
    expect(head.id).toBe(target.itemId);
    expect(head.createdAt).toBe(sentAt);
    const begun = beginTalkQueueSendNow(taskId, target.itemId);
    expect(begun.ok).toBe(true);
    if (begun.ok) {
      expect(begun.item.options.skipPersistUserReply).toBe(true);
      expect(begun.item.createdAt).toBe(sentAt);
      expect(begun.item.ttlStartAt).toBeGreaterThanOrEqual(before);
      endTalkQueueSendNow(taskId, { putBack: begun.item, rest: begun.rest });
    }
  });

  it("没送达（followup）：注入时取走的浏览器摘要随条目带回（取走即标记已读，重放时不会再拿到）", async () => {
    const taskId = freshTaskId();
    const target = enq(taskId, "带摘要的插话", "app", "c-3b");
    const info: SteerSettleInfo = { browserNote: "[浏览器·用户刚才的操作]\n- 点了提交", isStale: () => false };
    const inject = steeringInject(Promise.resolve<SteerTaskResult>("followup"), info);
    const { deps, requeueSteered } = mkDeps(inject);

    await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    await vi.waitFor(() => expect(requeueSteered).toHaveBeenCalledTimes(1));
    expect(requeueSteered.mock.calls[0]![2]).toEqual({ browserNote: info.browserNote });
  });

  it("followup 落定后、排回前用户刚点了停止（info.isStale）：按作废处理——不撤销登记、不排回、落「未送达」卡，不能在停止之后把消息又重放出来", async () => {
    const taskId = freshTaskId();
    const target = enq(taskId, "刚好被停掉", "app", "c-3c");
    const info: SteerSettleInfo = { browserNote: null, isStale: () => true };
    const inject = steeringInject(Promise.resolve<SteerTaskResult>("followup"), info);
    const { deps, forgetDelivered, requeueSteered, noteSteerCancelled } = mkDeps(inject);

    await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    await vi.waitFor(() => expect(noteSteerCancelled).toHaveBeenCalledTimes(1));
    expect(noteSteerCancelled.mock.calls[0]![0]).toBe(taskId);
    expect(noteSteerCancelled.mock.calls[0]![1].itemId).toBe(target.itemId);
    expect(forgetDelivered).not.toHaveBeenCalled();
    expect(requeueSteered).not.toHaveBeenCalled();
    expect(previews(taskId)).toEqual([]);
  });

  it("总期限没落定（timeout）：向用户说明一句，不重发（稍后仍可能被收下、重发会变两条）", async () => {
    const taskId = freshTaskId();
    const target = enq(taskId, "迟迟没落定", "app", "c-4");
    const inject = steeringInject(Promise.resolve<SteerTaskResult>("timeout"));
    const { deps, forgetDelivered, requeueSteered, noteSteerTimeout } = mkDeps(inject);

    await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    await vi.waitFor(() => expect(noteSteerTimeout).toHaveBeenCalledTimes(1));
    expect(noteSteerTimeout).toHaveBeenCalledWith(taskId);
    expect(forgetDelivered).not.toHaveBeenCalled();
    expect(requeueSteered).not.toHaveBeenCalled();
    expect(previews(taskId)).toEqual([]);
  });

  it("用户停了（cancelled）：作废，不撤销登记、不排回；气泡已经在对话里了，所以落一张「未送达」卡（不是超时说明）", async () => {
    const taskId = freshTaskId();
    const target = enq(taskId, "停了就作废", "app", "c-5");
    const inject = steeringInject(Promise.resolve<SteerTaskResult>("cancelled"));
    const { deps, forgetDelivered, requeueSteered, noteSteerTimeout, noteSteerCancelled } =
      mkDeps(inject);

    await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    await vi.waitFor(() => expect(noteSteerCancelled).toHaveBeenCalledTimes(1));
    expect(noteSteerCancelled.mock.calls[0]![0]).toBe(taskId);
    // 交过去的是那条消息本身（卡片要带出原文、能「放回输入框」）
    expect(noteSteerCancelled.mock.calls[0]![1].itemId).toBe(target.itemId);
    expect(noteSteerCancelled.mock.calls[0]![1].rawBody).toEqual(target.rawBody);
    expect(forgetDelivered).not.toHaveBeenCalled();
    expect(requeueSteered).not.toHaveBeenCalled();
    expect(noteSteerTimeout).not.toHaveBeenCalled();
    expect(previews(taskId)).toEqual([]);
  });

  it("「未送达」卡的默认实现：落与 stop 清队同款的 info 卡（带出原文）", async () => {
    const write = vi
      .spyOn(taskStream, "writeEventAndPublish")
      .mockResolvedValue(null as never);
    const taskId = freshTaskId();
    const target = enq(taskId, "停了的那句话", "app", "c-5b");
    const inject = steeringInject(Promise.resolve<SteerTaskResult>("cancelled"));
    // 不传 noteSteerCancelled：用真实实现（noticeTalkQueueSendNowDropped）
    const { deps } = mkDeps(inject, { noteSteerCancelled: undefined });

    await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    const [wTask, ev] = write.mock.calls[0]! as unknown as [
      string,
      { kind: string; text: string; meta?: { droppedTexts?: unknown } },
    ];
    expect(wTask).toBe(taskId);
    expect(ev.kind).toBe("info");
    expect(ev.text).toContain("未送达");
    expect(JSON.stringify(ev.meta)).toContain("停了的那句话");
  });

  it("要排回时任务正在收尾（requeue 返回 false）：不抛、不影响已回的 200；排不回去也不能悄悄丢——落一张「未送达」卡", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const taskId = freshTaskId();
    const target = enq(taskId, "收尾中", "app", "c-6");
    const inject = steeringInject(Promise.resolve<SteerTaskResult>("followup"));
    const { deps, requeueSteered, noteSteerCancelled } = mkDeps(inject);
    requeueSteered.mockReturnValue(false);

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(requeueSteered).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(noteSteerCancelled).toHaveBeenCalledTimes(1));
    expect(noteSteerCancelled.mock.calls[0]![0]).toBe(taskId);
    expect(noteSteerCancelled.mock.calls[0]![1].itemId).toBe(target.itemId);
    expect(warn).toHaveBeenCalled();
  });

  it("后台收尾自己抛错（撤销登记失败）也不冒泡成未处理的 rejection", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const taskId = freshTaskId();
    const target = enq(taskId, "x", "app", "c-7");
    const inject = steeringInject(Promise.resolve<SteerTaskResult>("followup"));
    const { deps, forgetDelivered } = mkDeps(inject);
    forgetDelivered.mockImplementation(() => {
      throw new Error("撤销失败");
    });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
  });
});

describe("立即发送 → 不插话时：老路径（先试注入、busy 才停）", () => {
  it("群属主在群里说的话（group_owner）：不带插话意愿——它的回答要按这一轮的回群登记投群", async () => {
    const taskId = freshTaskId();
    const target = enq(taskId, "群里说的", "group_owner");
    const inject = vi.fn<InjectFn>().mockResolvedValueOnce(BUSY()).mockResolvedValueOnce(OK());
    const { deps, stop } = mkDeps(inject);

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(res.status).toBe(200);
    expect((await json(res)).steered).toBeUndefined();
    // 两次注入都不带插话意愿；busy 之后停掉当前这一轮再发
    expect(inject).toHaveBeenCalledTimes(2);
    for (const call of inject.mock.calls) {
      expect((call[2] as TaskQuestionInjectOptions).steerIfBusy).toBeUndefined();
    }
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("app 的话但注入没走插话（条件不满足回 busy）：停掉当前这一轮再发，且这一次不再带插话意愿", async () => {
    const taskId = freshTaskId();
    enq(taskId, "其余排队");
    const target = enq(taskId, "我要立即发的", "app", "c-8");
    const inject = vi.fn<InjectFn>().mockResolvedValueOnce(BUSY()).mockResolvedValueOnce(OK());
    const { deps, stop, requeueSteered } = mkDeps(inject);

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ok: true, itemId: target.itemId });
    expect(inject).toHaveBeenCalledTimes(2);
    expect((inject.mock.calls[0]![2] as TaskQuestionInjectOptions).steerIfBusy).toBeDefined();
    expect((inject.mock.calls[1]![2] as TaskQuestionInjectOptions).steerIfBusy).toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(requeueSteered).not.toHaveBeenCalled();
    // stop 之前救出来的其余排队，送完后放回
    expect(previews(taskId)).toEqual(["其余排队"]);
  });

  it("app 的话但显式选了模型（forceModel.id）：不带插话意愿——换模型要另起 run，与客户端「会中断」的预判一致；busy 后停掉再发", async () => {
    const taskId = freshTaskId();
    const target = enq(taskId, "换个模型来答", "app", "c-fm", { forceModel: { id: "other-model" } });
    const inject = vi.fn<InjectFn>().mockResolvedValueOnce(BUSY()).mockResolvedValueOnce(OK());
    const { deps, stop } = mkDeps(inject);

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(res.status).toBe(200);
    expect((await json(res)).steered).toBeUndefined();
    expect(inject).toHaveBeenCalledTimes(2);
    for (const call of inject.mock.calls) {
      expect((call[2] as TaskQuestionInjectOptions).steerIfBusy).toBeUndefined();
    }
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("对照：forceModel 没带 id（不是真的指定了模型）不挡插话", async () => {
    const taskId = freshTaskId();
    const target = enq(taskId, "没指定模型", "app", "c-fm2", { forceModel: {} });
    const inject = steeringInject(Promise.resolve<SteerTaskResult>("delivered"));
    const { deps, stop } = mkDeps(inject);

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(await json(res)).toMatchObject({ steered: true });
    expect((inject.mock.calls[0]![2] as TaskQuestionInjectOptions).steerIfBusy).toBeDefined();
    expect(stop).not.toHaveBeenCalled();
  });

  it("空闲 / 在等收尾时第一次注入就成功（没走插话分支）：200 不带 steered，不停止，也没有后台收尾", async () => {
    const taskId = freshTaskId();
    const target = enq(taskId, "空闲时发", "app", "c-9");
    const inject = vi.fn<InjectFn>().mockResolvedValue(OK());
    const { deps, stop, forgetDelivered, requeueSteered } = mkDeps(inject);

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(res.status).toBe(200);
    expect((await json(res)).steered).toBeUndefined();
    expect(stop).not.toHaveBeenCalled();
    expect(inject).toHaveBeenCalledTimes(1);
    await flush();
    expect(forgetDelivered).not.toHaveBeenCalled();
    expect(requeueSteered).not.toHaveBeenCalled();
  });

  it("插话分支的注入失败（落盘失败等 5xx）：原样回给用户，目标条放回队首、其余放回", async () => {
    const taskId = freshTaskId();
    enq(taskId, "其余排队");
    const target = enq(taskId, "落盘失败那条", "app", "c-10");
    const inject = vi
      .fn<InjectFn>()
      .mockResolvedValue(jsonRes(500, { error: "消息保存失败、请重试" }));
    const { deps, stop } = mkDeps(inject);

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(res.status).toBe(500);
    expect(stop).not.toHaveBeenCalled();
    // 失败 = 全部放回；目标条回到队首
    expect(previews(taskId)).toEqual(["落盘失败那条", "其余排队"]);
  });
});

describe("编排期间别人点了停止：暂存区里 app 来源的条目躲过了那次 stop 的清队，收尾不能原样放回", () => {
  /** 取「未送达」卡的落盘调用（真实的 noticeTalkQueueSendNowDropped 经 writeEventAndPublish 写 info 卡） */
  const droppedCards = (write: { mock: { calls: unknown[][] } }) =>
    write.mock.calls.map((c) => c[1] as { kind: string; text: string; meta?: unknown });

  it("插话分支：注入返回前用户点了停止（steer 作废、HTTP 仍回 200）→ 其余 app 条目不放回、落一张「未送达」卡；群来源的照放回", async () => {
    const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
    const taskId = freshTaskId();
    enq(taskId, "排在前面的 app 消息");
    const target = enq(taskId, "我要立即发的", "app", "c-s1");
    enq(taskId, "群里属主的话", "group_owner");
    enq(taskId, "排在后面的 app 消息");
    let gen = 7;
    const inject = vi.fn<InjectFn>(async (_id, _raw, options) => {
      gen += 1; // 用户在这期间点了停止（stop 的第一步 revokeTaskOps；它的清队碰不到暂存区）
      options.steerIfBusy?.onSettled(Promise.resolve<SteerTaskResult>("cancelled"), {
        browserNote: null,
        isStale: () => true,
      });
      return jsonRes(200, { ok: true, steered: true });
    });
    // noteSteerCancelled 用真实实现（不 mock）：目标条自己那张「未送达」卡（watchSteer 里 cancelled）+ 其余 app 条目的那张（finally 里）
    // = 共两张、各带各的条目（第 44 轮评审：mock 掉它的话「共两张」钉不住）
    const { deps } = mkDeps(inject, { getOpGen: () => gen, noteSteerCancelled: undefined });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);
    await vi.waitFor(() => expect(droppedCards(write)).toHaveLength(2));

    expect(res.status).toBe(200);
    // stop 保留群来源：只剩那一条；两条 app 的其余消息没有放回（放回会在停止之后被 drain 重放成意外的新 run）
    expect(previews(taskId)).toEqual(["群里属主的话"]);
    const cards = droppedCards(write);
    expect(cards.every((c) => c.kind === "info")).toBe(true);
    const restCard = cards.find((c) => c.text.includes("2 条排队消息未送达"));
    const targetCard = cards.find((c) => c.text.includes("1 条排队消息未送达"));
    expect(restCard).toBeTruthy();
    expect(targetCard).toBeTruthy();
    const restMeta = JSON.stringify(restCard!.meta);
    expect(restMeta).toContain("排在前面的 app 消息");
    expect(restMeta).toContain("排在后面的 app 消息");
    expect(restMeta).not.toContain("群里属主的话");
    expect(restMeta).not.toContain("我要立即发的");
    expect(JSON.stringify(targetCard!.meta)).toContain("我要立即发的");
  });

  it("对照：世代号没变（没人点停止）→ 其余条目照常放回、不落卡", async () => {
    const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
    const taskId = freshTaskId();
    enq(taskId, "其余排队");
    const target = enq(taskId, "我要立即发的", "app", "c-s0");
    const inject = steeringInject(Promise.resolve<SteerTaskResult>("delivered"));
    const { deps } = mkDeps(inject, { getOpGen: () => 7 });

    await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(previews(taskId)).toEqual(["其余排队"]);
    expect(droppedCards(write)).toHaveLength(0);
  });

  it("打断重发路径里我们自己调的那次 stop 也会 bump 世代号，但不算「别人点了停止」：其余 app 条目照常放回、不落卡", async () => {
    const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
    const taskId = freshTaskId();
    enq(taskId, "其余排队");
    const target = enq(taskId, "我要立即发的", "app", "c-s2");
    let gen = 3;
    const inject = vi.fn<InjectFn>().mockResolvedValueOnce(BUSY()).mockResolvedValueOnce(OK());
    const { deps, stop } = mkDeps(inject, { getOpGen: () => gen });
    stop.mockImplementation(async () => {
      gen += 1; // stopTaskAgent 的第一步 revokeTaskOps
      return {};
    });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(res.status).toBe(200);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(previews(taskId)).toEqual(["其余排队"]);
    expect(droppedCards(write)).toHaveLength(0);
  });

  it("打断重发路径：我们的 stop 之后、再注入期间别人又点了停止（再注入失败）→ 目标条和其余 app 条目都按停止语义处理，不放回", async () => {
    const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
    const taskId = freshTaskId();
    enq(taskId, "其余排队");
    const target = enq(taskId, "我要立即发的", "app", "c-s3");
    let gen = 3;
    const inject = vi
      .fn<InjectFn>()
      .mockResolvedValueOnce(BUSY())
      .mockImplementationOnce(async () => {
        gen += 1; // 再注入期间别人点了停止
        return jsonRes(500, { error: "起会话失败" });
      });
    const { deps, stop } = mkDeps(inject, { getOpGen: () => gen });
    stop.mockImplementation(async () => {
      gen += 1;
      return {};
    });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(res.status).toBe(500);
    expect(previews(taskId)).toEqual([]);
    const cards = droppedCards(write);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.text).toContain("2 条排队消息未送达");
  });

  it("此刻正处在 stop 的收尾窗口（世代号还没来得及比出差异也一样）：群来源的目标条照放回，app 来源的其余条目不放回", async () => {
    const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
    const taskId = freshTaskId();
    enq(taskId, "其余 app 消息");
    const target = enq(taskId, "群里说的", "group_owner");
    let phase: "stopping" | null = null;
    const inject = vi.fn<InjectFn>(async () => {
      phase = "stopping"; // 别人点了停止、收尾还在进行
      return jsonRes(500, { error: "起会话失败" });
    });
    const { deps } = mkDeps(inject, { getLifecycle: () => phase });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(res.status).toBe(500);
    // 群来源的目标条保留（stop 保留群来源、结束后照常送达）；app 的其余消息按清队语义丢弃
    expect(previews(taskId)).toEqual(["群里说的"]);
    const cards = droppedCards(write);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.text).toContain("1 条排队消息未送达");
  });

  it("打断重发路径：我们自己调的 stop 抛错（世代号在抛错之前就已 bump）→ 不算「别人点了停止」：目标条与其余 app 条目全部放回、不落卡，错误照常往外抛", async () => {
    const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
    const taskId = freshTaskId();
    enq(taskId, "其余排队");
    const target = enq(taskId, "我要立即发的", "app", "c-s5");
    let gen = 3;
    const inject = vi.fn<InjectFn>().mockResolvedValueOnce(BUSY());
    const { deps, stop } = mkDeps(inject, { getOpGen: () => gen });
    stop.mockImplementation(async () => {
      gen += 1; // stopTaskAgent 的第一步 revokeTaskOps：在所有可能抛错的 await 之前
      throw new Error("落盘失败");
    });

    await expect(sendQueuedTalkMessageNow(taskId, target.itemId, deps)).rejects.toThrow("落盘失败");

    expect(inject).toHaveBeenCalledTimes(1);
    // 全部放回、目标条回队首；没人点过停止，一张「未送达」卡都不该落（第 44 轮评审 P2：这里曾把它们当清队丢掉）
    expect(previews(taskId)).toEqual(["我要立即发的", "其余排队"]);
    expect(droppedCards(write)).toHaveLength(0);
    // drain 锁释放了：之后还能再点
    expect(beginTalkQueueSendNow(taskId, target.itemId).ok).toBe(true);
  });

  it("打断重发路径：注入回 busy 之后、我们调 stop 之前别人已经点了停止（世代号变了）→ 不再自己调 stop、不再注入；app 来源的目标条与其余条目不放回、落一张卡，回「正在停止」", async () => {
    const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
    const taskId = freshTaskId();
    enq(taskId, "其余排队");
    const target = enq(taskId, "我要立即发的", "app", "c-s6");
    let gen = 3;
    const inject = vi.fn<InjectFn>(async () => {
      gen += 1; // 用户在这次注入还没回来时点了停止（revokeTaskOps 已 bump；那次 stop 的清队碰不到暂存区）
      return BUSY();
    });
    const { deps, stop } = mkDeps(inject, { getOpGen: () => gen });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    // 自己再调 stop 会与那次合并、把世代号重取成新值（「别人的停止」就被吞了），再注入还会在停止之后把这条当新消息发出去
    expect(stop).not.toHaveBeenCalled();
    expect(inject).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "task_busy", phase: "stopping" });
    expect(previews(taskId)).toEqual([]);
    const cards = droppedCards(write);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.text).toContain("2 条排队消息未送达");
  });

  it("打断重发路径：调 stop 之前任务已处在别人的停止收尾窗口（lifecycle=stopping，世代号没比出差异也一样）→ 不再自己调 stop；群来源的目标条照放回，app 来源的其余条目不放回", async () => {
    const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
    const taskId = freshTaskId();
    enq(taskId, "其余 app 消息");
    const target = enq(taskId, "群里说的", "group_owner");
    let phase: "stopping" | null = null;
    const inject = vi.fn<InjectFn>(async () => {
      phase = "stopping"; // 别人点了停止、收尾还在进行
      return BUSY();
    });
    const { deps, stop } = mkDeps(inject, { getLifecycle: () => phase });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(stop).not.toHaveBeenCalled();
    expect(inject).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(409);
    expect(previews(taskId)).toEqual(["群里说的"]);
    const cards = droppedCards(write);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.text).toContain("1 条排队消息未送达");
  });

  // 评审 r46 P3-1：预检的口径要和 finally / 开头那次检查一致——只有「别人点了停止（stopping / deleting / 归档 / 世代号变了）」才丢 app 条目、落卡；
  // 重开的收尾（reopening）不是停止：不自己调 stop，条目原样放回（重开既不 revoke 也不清队，放回的条目留在队里照常等下一轮）。
  it("打断重发路径：调 stop 之前任务进了重开（reopening）收尾（不是停止）→ 不自己调 stop、不再注入；目标条与其余 app 条目原样放回、不落「已停止」卡，回 409（不带 stopping 标）", async () => {
    const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
    const taskId = freshTaskId();
    enq(taskId, "其余排队");
    const target = enq(taskId, "我要立即发的", "app", "c-s7-reopening");
    let phase: "reopening" | null = null;
    const inject = vi.fn<InjectFn>(async () => {
      phase = "reopening"; // 注入回 busy 的同时，任务进了重开的收尾（世代号没动）
      return BUSY();
    });
    const { deps, stop } = mkDeps(inject, { getLifecycle: () => phase });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(stop).not.toHaveBeenCalled();
    expect(inject).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { phase?: string };
    expect(body.phase).toBeUndefined();
    expect(previews(taskId)).toEqual(["我要立即发的", "其余排队"]);
    expect(droppedCards(write)).toHaveLength(0);
    // 暂存已释放、drain 锁放开
    expect(beginTalkQueueSendNow(taskId, target.itemId).ok).toBe(true);
  });

  // 评审 r56 P3-1：归档（finalizing）按停止算——它的清队（task-runner clearTalkQueue，整队清、群来源也在内）是静默的、不落卡，而占住 finalizing 到 revokeTaskOps 之间
  // 还隔着一次取消定时的写盘 await：窗口内放回的 app 条目要么被它静默清掉、要么清队已跑完而残留到取消归档之后被重放。
  // 所以不论世代号抬没抬高（还没 revoke / 已经 revoke）都一样：不自己调 stop、不再注入；app 条目不放回、落一张卡；
  // 409 不带 stopping 标（lifecycleBlockedResponse 只给 stopping 打标）。这张卡是用户唯一能看到「有几条没发出去」的地方。
  it.each([
    ["还没 revoke，世代号没变", false],
    ["已经 revoke，世代号已抬高", true],
  ] as const)(
    "打断重发路径：调 stop 之前任务在归档收尾（finalizing，%s）→ 按「别人的停止」处理：不自己调 stop、不再注入；app 条目不放回、落一张卡；409 不带 stopping 标",
    async (_label, revoked) => {
      const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
      const taskId = freshTaskId();
      enq(taskId, "其余排队");
      const target = enq(taskId, "我要立即发的", "app", `c-s7-arch-${revoked ? "revoked" : "plain"}`);
      let gen = 3;
      let phase: "finalizing" | null = null;
      const inject = vi.fn<InjectFn>(async () => {
        phase = "finalizing"; // 注入回 busy 的同时归档占住了 finalizing……
        if (revoked) gen += 1; // ……（可能已经走完第一步 revokeTaskOps）
        return BUSY();
      });
      const { deps, stop } = mkDeps(inject, { getLifecycle: () => phase, getOpGen: () => gen });

      const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

      expect(stop).not.toHaveBeenCalled();
      expect(inject).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { phase?: string }).phase).toBeUndefined();
      expect(previews(taskId)).toEqual([]);
      const cards = droppedCards(write);
      expect(cards).toHaveLength(1);
      expect(cards[0]!.text).toContain("2 条排队消息未送达");
    },
  );

  it("编排收尾时发现任务正处在归档（finalizing）收尾窗口（世代号还没抬高也一样）：群来源的目标条照放回，app 来源的其余条目不放回、落卡（评审 r56 P3-1）", async () => {
    const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
    const taskId = freshTaskId();
    enq(taskId, "其余 app 消息");
    const target = enq(taskId, "群里说的", "group_owner");
    let phase: "finalizing" | null = null;
    const inject = vi.fn<InjectFn>(async () => {
      phase = "finalizing"; // 归档刚占住 finalizing、取消定时的写盘还在进行，revokeTaskOps 与清队都还没跑到
      return jsonRes(500, { error: "起会话失败" });
    });
    const { deps } = mkDeps(inject, { getLifecycle: () => phase });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(res.status).toBe(500);
    expect(previews(taskId)).toEqual(["群里说的"]);
    const cards = droppedCards(write);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.text).toContain("1 条排队消息未送达");
  });


  it("打断重发路径：调 stop 之前任务在被删除（lifecycle=deleting）→ 与别人点了停止同口径：不自己调 stop，app 来源的目标条与其余条目不放回、落一张卡", async () => {
    const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
    const taskId = freshTaskId();
    enq(taskId, "其余排队");
    const target = enq(taskId, "我要立即发的", "app", "c-s7-del");
    let phase: "deleting" | null = null;
    const inject = vi.fn<InjectFn>(async () => {
      phase = "deleting";
      return BUSY();
    });
    const { deps, stop } = mkDeps(inject, { getLifecycle: () => phase });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(stop).not.toHaveBeenCalled();
    expect(inject).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(409);
    expect(previews(taskId)).toEqual([]);
    const cards = droppedCards(write);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.text).toContain("2 条排队消息未送达");
  });

  it("等 drain 锁的轮询期间别人进了停止（开头那次 lifecycle 检查早过了）：拿到暂存后复查 → 不注入、不 stop，原样放回、回「正在停止」，让那次 stop 的清队去处理", async () => {
    const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
    const taskId = freshTaskId();
    const other = enq(taskId, "别的 drain 正在送的");
    enq(taskId, "其余排队");
    const target = enq(taskId, "我要立即发的", "app", "c-s8");
    // 另一个 drain / 立即发送占着 drain 锁（取出 other 即占锁）：我们的 begin 先回 drain_busy，真的走一遍轮询
    // （评审 r46 P3-5：之前靠 getLifecycle 的调用次数模拟，没走 drain_busy，用例名与实际不符）
    const held = beginTalkQueueSendNow(taskId, other.itemId);
    if (!held.ok) throw new Error("应取出");
    let phase: "stopping" | null = null;
    let sleeps = 0;
    const inject = vi.fn<InjectFn>(async () => OK());
    const { deps, stop } = mkDeps(inject, {
      getLifecycle: () => phase,
      // 轮询的第一次等待里：占锁方放开锁、同时别人点了停止（开头那次 lifecycle 检查早已通过）
      sleep: async () => {
        sleeps += 1;
        endTalkQueueSendNow(taskId, { putBack: held.item, rest: held.rest });
        phase = "stopping";
      },
    });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(sleeps).toBe(1);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "task_busy", phase: "stopping" });
    expect(inject).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    // 原样放回（目标条在队首）：它们由那次 stop 的清队去清、落它自己的「已停止，N 条未送达」卡；这里不替它落
    expect(previews(taskId)).toEqual(["我要立即发的", "别的 drain 正在送的", "其余排队"]);
    expect(droppedCards(write)).toHaveLength(0);
    // 暂存已释放、drain 锁放开
    expect(beginTalkQueueSendNow(taskId, target.itemId).ok).toBe(true);
  });

  it("等 drain 锁的轮询期间别人进了归档（finalizing；开头那次 lifecycle 检查早过了）：拿到暂存后复查 → 不注入、不 stop；app 条目不放回、落一张卡，群来源照放回（评审 r56 P3-1）", async () => {
    const write = vi.spyOn(taskStream, "writeEventAndPublish").mockResolvedValue(null as never);
    const taskId = freshTaskId();
    const other = enq(taskId, "别的 drain 正在送的");
    enq(taskId, "其余排队");
    const grp = enq(taskId, "群里排着的", "group_owner");
    const target = enq(taskId, "我要立即发的", "app", "c-s8-arch");
    const held = beginTalkQueueSendNow(taskId, other.itemId);
    if (!held.ok) throw new Error("应取出");
    let phase: "finalizing" | null = null;
    let sleeps = 0;
    const inject = vi.fn<InjectFn>(async () => OK());
    const { deps, stop } = mkDeps(inject, {
      getLifecycle: () => phase,
      // 轮询的第一次等待里：占锁方放开锁、同时别人点了归档（开头那次 lifecycle 检查早已通过）
      sleep: async () => {
        sleeps += 1;
        endTalkQueueSendNow(taskId, { putBack: held.item, rest: held.rest });
        phase = "finalizing";
      },
    });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(sleeps).toBe(1);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { phase?: string }).phase).toBeUndefined();
    expect(inject).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    // 归档的清队静默、不落卡：放回去的 app 条目要么被它静默清掉、要么残留——所以这里替它落卡；群来源照放回
    expect(previews(taskId)).toEqual(["群里排着的"]);
    const cards = droppedCards(write);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.text).toContain("3 条排队消息未送达");
    // 目标条已作废（不在队里了）；暂存已释放、drain 锁放开（能对留下的群来源条目再点）
    expect(beginTalkQueueSendNow(taskId, target.itemId)).toMatchObject({ ok: false, reason: "gone" });
    expect(beginTalkQueueSendNow(taskId, grp.itemId).ok).toBe(true);
  });

  it("「未送达」卡落盘抛错（兜底）：不把已经确定的结果变成抛错——请求照常回 200、队列已按停止语义处理，只留一条告警", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(taskTalkQueue, "noticeTalkQueueSendNowDropped").mockRejectedValue(new Error("磁盘满了"));
    const taskId = freshTaskId();
    enq(taskId, "其余排队");
    const target = enq(taskId, "我要立即发的", "app", "c-s9");
    let gen = 7;
    const inject = vi.fn<InjectFn>(async (_id, _raw, options) => {
      gen += 1; // 用户在这期间点了停止
      options.steerIfBusy?.onSettled(Promise.resolve<SteerTaskResult>("delivered"), {
        browserNote: null,
        isStale: () => false,
      });
      return jsonRes(200, { ok: true, steered: true });
    });
    const { deps } = mkDeps(inject, { getOpGen: () => gen });

    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, deps);

    expect(res.status).toBe(200);
    expect(previews(taskId)).toEqual([]); // 其余 app 条目按停止语义没放回
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("「未送达」卡落盘失败"),
      expect.anything(),
    );
  });
});

describe("旧的 deps（没有新增的可选项）仍然可用", () => {
  it("缺 forgetDelivered / requeueSteered / noteSteerTimeout / noteSteerCancelled 时用真实实现兜底，不抛", async () => {
    const taskId = freshTaskId();
    const target = enq(taskId, "旧 deps", "app", "c-11");
    const inject = vi.fn<InjectFn>().mockResolvedValue(OK());
    const res = await sendQueuedTalkMessageNow(taskId, target.itemId, {
      getTask: async (id) => ({ id, mode: "task" }) as unknown as Task,
      inject,
      stop: async () => ({}),
      getLifecycle: () => null,
      sleep: async () => {},
    });
    expect(res.status).toBe(200);
  });
});
